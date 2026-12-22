"""Immutable source page access; no source files or VWP private DB access on OA."""
from common.sanity_db import json_value
from common.sanity_submission import check
from oa.sanity_source_reader import SourceReader

MAX_CONTEXT_BYTES = 256 * 1024 * 1024
MAX_CONTEXT_RECORDS = 1000000

# New submissions are distinct runs ordered by their VWP acceptance time.
# Legacy reports retain their verified execution/analysis ordering.
CURRENT_SOURCES_SQL = """(payload->>'source_storage' IS DISTINCT FROM 'PARTS_V2' OR record_id IN (
    SELECT DISTINCT ON (payload->>'source_unit_key') record_id FROM {oa}
    WHERE record_type='WS_REPORT' AND payload->>'source_storage'='PARTS_V2'
    ORDER BY payload->>'source_unit_key',payload->>'submitted_at' DESC NULLS LAST,
             (payload->'source'->>'execution_order')::bigint DESC,
             payload->>'analysis_created_at' DESC,created_at DESC,workspace_key))"""


def scoped_current_sources_sql(version_predicate):
    """Version-scoped variant of CURRENT_SOURCES_SQL (source_unit_key includes version)."""
    return (
        "(payload->>'source_storage' IS DISTINCT FROM 'PARTS_V2' OR record_id IN ("
        "SELECT DISTINCT ON (payload->>'source_unit_key') record_id FROM {oa} "
        "WHERE record_type='WS_REPORT' AND payload->>'source_storage'='PARTS_V2' AND "
        + version_predicate
        + " ORDER BY payload->>'source_unit_key',payload->>'submitted_at' DESC NULLS LAST,"
        "(payload->'source'->>'execution_order')::bigint DESC,"
        "payload->>'analysis_created_at' DESC,created_at DESC,workspace_key))"
    )


def delivery_status(db, header):
    value = db.execute("SELECT state->'collection_blockers' AS blockers FROM {oa} WHERE record_type='WS_SUBMISSION' "
        "AND state->>'delivery_state'='OA_STORED' AND state->'reports' @> %s",
        (json_value([header['id']]),)).fetchall()
    ready = bool(value) and any(not row['blockers'] for row in value)
    blockers = [] if ready else sorted({code for row in value for code in (row['blockers'] or [])}) or ['SOURCE_NOT_PUBLISHED']
    return {'delivery_ready':ready,'delivery_blockers':blockers}


def delivery_statuses(db, report_ids):
    """Batched delivery_status lookup for multiple PARTS_V2 report IDs in 1 SQL query."""
    ids = list(dict.fromkeys(report_ids))
    if not ids:
        return {}
    rows = db.execute(
        "SELECT state->'collection_blockers' AS blockers, state->'reports' AS reports "
        "FROM {oa} WHERE record_type='WS_SUBMISSION' AND state->>'delivery_state'='OA_STORED' "
        "AND state->'reports' ?| %s",
        (ids,),
    ).fetchall()
    wanted = set(ids)
    by_report = {rid: [] for rid in ids}
    for row in rows:
        blockers = row['blockers']
        for rid in row['reports'] or ():
            if rid in wanted:
                by_report[rid].append(blockers)
    result = {}
    for rid, entries in by_report.items():
        ready = bool(entries) and any(not b for b in entries)
        blockers = [] if ready else sorted({code for b in entries for code in (b or [])}) or ['SOURCE_NOT_PUBLISHED']
        result[rid] = {'delivery_ready': ready, 'delivery_blockers': blockers}
    return result


def _records(value, header, index):
    check(value.owner == header['id'] and value.index == index and value.records_bytes is not None, 'STATE_CORRUPT')
    return value.decode()['records']


def _records_readonly(value, header, index):
    check(value.owner == header['id'] and value.index == index and value.records_bytes is not None, 'STATE_CORRUPT')
    return value.records_readonly()


def part(db, header, ref, index):
    value = next(SourceReader(db).parts(header, [ref]))
    return _records(value, header, index)


def hydrate(db, header):
    check(header['record_count'] <= MAX_CONTEXT_RECORDS and header['source_bytes'] <= MAX_CONTEXT_BYTES,
          'SOURCE_CONTEXT_LIMIT','Complete review input exceeds the explicit context budget')
    records, size = [], 0
    reader = SourceReader(db)
    for index, value in enumerate(reader.parts(header, header['source_parts'])):
        values = _records(value, header, index)
        size += value.records_bytes
        records.extend(values)
    check(len(records)==header['record_count'] and size==header['source_bytes'],'STATE_CORRUPT')
    return {**header,'records':records}


def hydrate_readonly(db, header):
    """Hydrate PARTS_V2 records using the verified read-only decoded cache (no JSON re-parse)."""
    check(header['record_count'] <= MAX_CONTEXT_RECORDS and header['source_bytes'] <= MAX_CONTEXT_BYTES,
          'SOURCE_CONTEXT_LIMIT','Complete review input exceeds the explicit context budget')
    records, size = [], 0
    reader = SourceReader(db)
    for index, value in enumerate(reader.parts(header, header['source_parts'])):
        values, _, _ = _records_readonly(value, header, index)
        size += value.records_bytes
        records.extend(values)
    check(len(records)==header['record_count'] and size==header['source_bytes'],'STATE_CORRUPT')
    return {**header,'records':records}


def records_by_ids(db, header, wanted_ids):
    """Fetch only the requested record IDs in manifest order using per-part ID indexes."""
    if not wanted_ids:
        return []
    wanted = set(wanted_ids)
    found = []
    reader = SourceReader(db)
    for index, value in enumerate(reader.parts(header, header['source_parts'])):
        values, by_id, id_pos = _records_readonly(value, header, index)
        if len(wanted) * 4 < len(values):
            matched = [(id_pos[rid], by_id[rid]) for rid in wanted if rid in by_id]
            if matched:
                matched.sort(key=lambda pair: pair[0])
                found.extend(rec for _, rec in matched)
        else:
            found.extend(rec for rec in values if rec['id'] in wanted)
        if len(found) == len(wanted):
            break
    return found


def records_page(db, header, *, offset=0, limit=50, search='', member_ids=None,
                 code='', mode='', severity='', check_status=''):
    check(type(offset) is int and offset>=0 and type(limit) is int and 1<=limit<=100,'INVALID_REQUEST')
    needle, found, items, visited = search.casefold(), 0, [], 0
    code_f, mode_f, sev_f, status_f = code.casefold(), mode.casefold(), severity.upper(), check_status.upper()
    filtered = bool(needle or member_ids is not None or code_f or mode_f or sev_f or status_f)
    counts = {'PASS':0,'FAIL':0,'UNKNOWN':0}
    selected, indexes, positions = [], [], []
    for index, ref in enumerate(header['source_parts']):
        if filtered or visited + ref['count'] > offset and visited < offset + limit:
            selected.append(ref); indexes.append(index); positions.append(visited)
        visited += ref['count']
    visited = 0
    for index, position, value in zip(indexes, positions, SourceReader(db).parts(header, selected)):
        if not filtered: visited = position
        values, by_id, id_pos = _records_readonly(value, header, index)
        if member_ids is not None and len(member_ids) * 4 < len(values):
            matched = [(id_pos[rid], by_id[rid]) for rid in member_ids if rid in by_id]
            matched.sort(key=lambda pair: pair[0])
            candidates = (rec for _, rec in matched)
        else:
            candidates = values
        for record in candidates:
            if member_ids is not None and record['id'] not in member_ids:
                continue
            fields = record.get('fields') or {}
            if code_f and str(fields.get('code') or fields.get('check_point') or '').casefold() != code_f:
                continue
            if mode_f and str(fields.get('mode') or fields.get('scenario') or '').casefold() != mode_f:
                continue
            if sev_f and str(fields.get('severity') or '').upper() != sev_f:
                continue
            if status_f and str(record.get('check_status') or '').upper() != status_f:
                continue
            if needle and needle not in (record['id']+' '+record['raw']+' '+str(fields)).casefold():
                continue
            counts[record['check_status']] += 1
            position = visited if not filtered else found
            if offset<=position<offset+limit:
                items.append({**record,'raw':record['raw'][:4096],'raw_display_truncated':len(record['raw'])>4096})
            found += 1
            visited += 1
    total = header['record_count'] if not filtered else found
    return {'items':items,'total':total,'offset':offset,'limit':limit,'counts':counts}
