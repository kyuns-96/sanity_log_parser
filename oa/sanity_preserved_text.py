"""OA reads only published, authorized report references to masked source text."""
from common.sanity_common import ReviewError, canonical_json
from common.sanity_privacy import SecretGuard
from common.sanity_submission import check
from common.sanity_preserved_text import (
    iter_verified_segments, sha, validate_extraction, validate_part, verify_parts,
)
from oa.sanity_source_reader import SourceReader


def _find_source_file(report, source_id):
    file = next((f for f in report.get('preserved_sources', []) if f['id'] == source_id), None)
    check(file is not None, 'NOT_FOUND')
    check(file.get('content_available_to_ai') is True, 'PRESERVED_TEXT_NOT_AVAILABLE')
    return file, validate_extraction(file)


def read(db, report, source_id):
    file, meta = _find_source_file(report, source_id)
    refs = meta['parts']
    try:
        # Batched SQL fetch (64 parts/query + verified LRU cache) instead of N individual queries.
        body_iter = iter(SourceReader(db).parts(report, refs))
        def part(ref):
            verified = next(body_iter, None)
            check(verified is not None and verified.sha256 == ref['sha256'], 'PRESERVED_TEXT_CORRUPT')
            return verified.decode()
        return file, verify_parts(file, part)
    except ReviewError as exc:
        if exc.code == 'STATE_CORRUPT':
            raise ReviewError('PRESERVED_TEXT_CORRUPT', 'Cannot restore preserved source text') from exc
        raise


def read_page(db, report, source_id, *, offset=0, limit=10):
    """Fetch and verify ONLY the 1-2 parts covering [offset, offset + limit) for low-RAM OA paging."""
    file, meta = _find_source_file(report, source_id)
    refs = meta['parts']
    total = sum(ref['count'] for ref in refs)
    if offset >= total or limit <= 0 or not refs:
        return file, [], total
    end = min(total, offset + limit)
    needed = []  # (part_index, seg_start_idx, ref)
    cursor = 0
    for idx, ref in enumerate(refs):
        cnt = ref['count']
        if cursor + cnt > offset and cursor < end:
            needed.append((idx, cursor, ref))
        cursor += cnt
        if cursor >= end:
            break
    try:
        guard = SecretGuard()
        verified_list = SourceReader(db).parts(report, [item[2] for item in needed])
        items = []
        for (part_idx, part_start, ref), verified in zip(needed, verified_list):
            check(verified is not None and verified.sha256 == ref['sha256'], 'PRESERVED_TEXT_CORRUPT')
            raw_body = verified.decode()
            body_bytes = canonical_json(raw_body)
            body = validate_part(raw_body, guard=guard, _pre_encoded_len=len(body_bytes))
            check(sha(body_bytes) == ref['sha256'] and body['source_id'] == file['id']
                  and body['part_index'] == part_idx and len(body['segments']) == ref['count'],
                  'PRESERVED_TEXT_CORRUPT')
            local_lo = max(0, offset - part_start)
            local_hi = min(len(body['segments']), end - part_start)
            items.extend(body['segments'][local_lo:local_hi])
        return file, items, total
    except ReviewError as exc:
        if exc.code == 'STATE_CORRUPT':
            raise ReviewError('PRESERVED_TEXT_CORRUPT', 'Cannot restore preserved source text') from exc
        raise


def iter_segments(db, report, source_id, *, batch_size=4):
    """Stream verified segments in small part batches (~8 MiB in flight) for 120MB+ SDCs."""
    file, meta = _find_source_file(report, source_id)
    refs = meta['parts']
    reader = SourceReader(db)

    def _batch_bodies():
        for i in range(0, len(refs), batch_size):
            for verified in reader.parts(report, refs[i : i + batch_size]):
                yield verified

    body_iter = _batch_bodies()

    def get_part(ref):
        verified = next(body_iter, None)
        check(verified is not None and verified.sha256 == ref['sha256'], 'PRESERVED_TEXT_CORRUPT')
        return verified.decode()

    try:
        yield from iter_verified_segments(file, get_part)
    except ReviewError as exc:
        if exc.code == 'STATE_CORRUPT':
            raise ReviewError('PRESERVED_TEXT_CORRUPT', 'Cannot restore preserved source text') from exc
        raise


def stream_preserved_evidence(db, report):
    """Return streaming preserved_evidence descriptors (zero 120MB RAM spike on OA)."""
    files = report.get('preserved_sources', [])
    return [
        {'source_id': f['id'], 'segments': iter_segments(db, report, f['id'])}
        for f in files if f.get('content_available_to_ai')
    ]


def enrich(db, context):
    files = context['report'].get('preserved_sources', [])
    if any(f.get('content_available_to_ai') for f in files):
        context['preserved_evidence'] = [{'source_id': f['id'], 'segments': read(db, context['report'], f['id'])[1]}
                                         for f in files if f.get('content_available_to_ai')]
    return context
