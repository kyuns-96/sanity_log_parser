"""Rule codes and modes are hard grouping boundaries, independent of semantic similarity."""
from common.sanity_clustering import check
from common.sanity_common import digest

VERSION = 'rule-code-v1'


def rule_code(record, report):
    value = record.get('fields', {}).get('code')
    if value is None:
        value = report.get('rule_codes', {}).get(record['id'])
    # Old workspace snapshots represented a single rule at report level.
    # Transferred, parsed reports must supply the actual per-record code.
    if value is None and report.get('source_storage') != 'PARTS_V2':
        value = report.get('rule')
    check(isinstance(value, str) and value.strip(), 'RULE_CODE_REQUIRED',
          'A real rule code is required for every grouped record')
    value = value.strip()
    check(len(value) <= 110 and not any(ord(c) < 32 or ord(c) == 127 for c in value),
          'RULE_CODE_INVALID', 'Rule code cannot be represented in a group label')
    return value


def group_code(ids, index, report):
    codes = {rule_code(index[key], report) for key in ids}
    check(len(codes) == 1, 'RULE_CODE_CONFLICT',
          'Records from different rule codes cannot belong to one group')
    return next(iter(codes))


def label_for(code, label):
    text = label.strip()
    if text == code:
        text = '로그 그룹'
    else:
        for separator in (' · ', ' - ', ': ', ' '):
            if text.startswith(code + separator):
                text = text[len(code + separator):].strip()
                break
    text = text or '로그 그룹'
    prefix = code + ' · '
    return prefix + text[:120-len(prefix)].rstrip()


def record_mode(record):
    fields = record.get('fields') or {}
    return str(fields.get('mode') or fields.get('scenario') or '').strip()


def split_modes(groups, rationales, records):
    """Automatic proposals never mix modes: split such a group into one group per mode.

    The largest mode keeps the original id; each split rationale keeps only its own
    representative logs (or the subgroup's first log when none remain)."""
    index = {row['id']: row for row in records}
    used = {group['id'] for group in groups}
    result, renamed = [], {}
    for group in groups:
        by_mode = {}
        for key in group['record_ids']:
            by_mode.setdefault(record_mode(index[key]) if key in index else '', []).append(key)
        if len(by_mode) < 2:
            result.append(group)
            continue
        parts = sorted(by_mode.items(), key=lambda item: (-len(item[1]), item[0]))
        renamed[group['id']] = []
        for position, (mode, ids) in enumerate(parts):
            gid = group['id']
            if position:
                gid = f"{group['id'][:88]}-m{digest([mode])[:8]}"
                while gid in used:
                    gid = f"{gid[:92]}-{digest([gid])[:6]}"
                used.add(gid)
            suffix = f" [{mode or '모드 없음'}]"
            label = group['label'][:120 - len(suffix)].rstrip() + suffix
            result.append({**group, 'id': gid, 'label': label, 'record_ids': ids})
            renamed[group['id']].append((gid, set(ids)))
    if not renamed or not isinstance(rationales, list):
        return result, rationales
    split_rationales = []
    for value in rationales:
        parts = renamed.get(value.get('group_id')) if isinstance(value, dict) else None
        if not parts:
            split_rationales.append(value)
            continue
        for gid, members in parts:
            ids = value.get('evidence_ids')
            if isinstance(ids, list):
                ids = [key for key in ids if key in members] or sorted(members)[:1]
            split_rationales.append({**value, 'group_id': gid, 'evidence_ids': ids})
    return result, split_rationales


def enforce(groups, records, report, previous=None):
    """Reject any group that mixes rule codes or modes.

    ``previous`` lists the partition an edit started from; groups it already held
    unchanged are not re-checked for modes, so stored legacy groups stay editable."""
    index = {row['id']: row for row in records}
    codes = {group['id']:group_code(group['record_ids'], index, report) for group in groups}
    kept = {(group['id'], tuple(sorted(group['record_ids']))) for group in previous or []}
    for group in groups:
        if (group['id'], tuple(sorted(group['record_ids']))) in kept:
            continue
        check(len({record_mode(index[key]) for key in group['record_ids']}) == 1, 'MODE_CONFLICT',
              'Records from different modes cannot belong to one group')
    return [{**group, 'label': label_for(codes[group['id']], group['label'])}
            for group in sorted(groups,key=lambda group:(codes[group['id']],group['id']))]


def model_context(context, original):
    """Expose only structural codes even when ai_fields omits code or raw."""
    rows = context['report']['records']
    check(len(rows) == len(original), 'INVALID_PARTITION')
    codes = {visible['id']: rule_code(source, context['report'])
             for visible, source in zip(rows, original)}
    return {**context, 'report': {**context['report'], 'rule_codes': codes},
            'grouping_policy': VERSION}
