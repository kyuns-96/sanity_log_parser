"""Bounded, non-content diagnostics for model rationale and partition validation failures."""
import re

from common.sanity_common import ReviewError

VERSION = 1
MAX_NUMBER = 1000000
MAX_FEEDBACK_IDS = 20
_LOCAL_ALIAS_RE = re.compile(r'^[prg]\d{1,6}$')
CODE_FIELDS = {
    'RATIONALE_MISSING': 'group_rationales',
    'RATIONALE_COUNT': 'group_rationales',
    'RATIONALE_ENTRY_SHAPE': 'group_rationales',
    'RATIONALE_GROUP_ID': 'group_id',
    'RATIONALE_REASON': 'reason',
    'RATIONALE_SUMMARY': 'summary',
    'RATIONALE_EVIDENCE_TYPE': 'evidence_ids',
    'RATIONALE_EVIDENCE_COUNT': 'evidence_ids',
    'RATIONALE_EVIDENCE_ITEM_TYPE': 'evidence_ids',
    'RATIONALE_EVIDENCE_DUPLICATE': 'evidence_ids',
    'RATIONALE_EVIDENCE_OUTSIDE_GROUP': 'evidence_ids',
    'RATIONALE_REFERENCE_TYPE': 'reference_groups',
    'RATIONALE_REFERENCE_COUNT': 'reference_groups',
    'RATIONALE_REFERENCE_ENTRY_SHAPE': 'reference_groups',
    'RATIONALE_REFERENCE_ENTRY_VALUE': 'reference_groups',
    'RATIONALE_REFERENCE_CASE_UNKNOWN': 'reference_groups',
    'RATIONALE_REFERENCE_GROUP_UNKNOWN': 'reference_groups',
    'RATIONALE_REFERENCE_DUPLICATE': 'reference_groups',
    'RATIONALE_REFERENCES_MISMATCH': 'reference_ids',
    'PARTITION_GROUPS_TYPE': 'groups',
    'PARTITION_GROUPS_COUNT': 'groups',
    'PARTITION_GROUP_SHAPE': 'groups',
    'PARTITION_GROUP_ID': 'id',
    'PARTITION_GROUP_ID_DUPLICATE': 'id',
    'PARTITION_LABEL': 'label',
    'PARTITION_RECORD_IDS_TYPE': 'record_ids',
    'PARTITION_RECORD_IDS_EMPTY': 'record_ids',
    'PARTITION_RECORD_ID_TYPE': 'record_ids',
    'PARTITION_DUPLICATE_IDS': 'record_ids',
    'PARTITION_MISSING_IDS': 'record_ids',
    'PARTITION_UNKNOWN_IDS': 'record_ids',
}
DIAGNOSTIC_ERRORS = frozenset(('INVALID_RATIONALE', 'INVALID_PARTITION'))
_REQUIRED = frozenset(('schema_version', 'code', 'field'))
_OPTIONAL = frozenset((
    'group_index', 'actual_count', 'actual_length',
    'expected_count', 'missing_count', 'duplicate_count', 'unknown_count',
))
_OPTIONAL_ORDER = (
    'group_index', 'actual_count', 'actual_length',
    'expected_count', 'missing_count', 'duplicate_count', 'unknown_count',
)
_FEEDBACK_REQUIRED = frozenset(('schema_version', 'error'))
_FEEDBACK_OPTIONAL = frozenset((
    'code', 'field', 'group_index', 'actual_count', 'actual_length',
    'expected_count', 'missing_count', 'duplicate_count', 'unknown_count',
    'missing', 'duplicates',
))
_FEEDBACK_ERRORS = frozenset((
    'INVALID_PARTITION', 'INVALID_RATIONALE', 'INVALID_ADVICE',
    'RULE_CODE_CONFLICT', 'INVALID_JSON', 'INVALID_AI_RESPONSE',
    'INVALID_PRESERVED_CITATION',
))


def sanitize_validation_failure(value):
    """Return a safe copy of an exact known diagnostic, otherwise None."""
    if not isinstance(value, dict) or not _REQUIRED <= set(value) <= _REQUIRED | _OPTIONAL:
        return None
    code, field = value.get('code'), value.get('field')
    if (type(value.get('schema_version')) is not int or value['schema_version'] != VERSION
            or not isinstance(code, str) or code not in CODE_FIELDS
            or not isinstance(field, str) or CODE_FIELDS[code] != field):
        return None
    if any(type(value[key]) is not int or not 0 <= value[key] <= MAX_NUMBER
           for key in _OPTIONAL if key in value):
        return None
    return {key: value[key] for key in ('schema_version', 'code', 'field', *_OPTIONAL_ORDER)
            if key in value}


def valid_validation_failure(error_code, value):
    """Verify a diagnostic matches its parent ReviewError code."""
    clean = sanitize_validation_failure(value)
    if clean is None or error_code not in DIAGNOSTIC_ERRORS:
        return False
    prefix = 'RATIONALE_' if error_code == 'INVALID_RATIONALE' else 'PARTITION_'
    return clean == value and clean['code'].startswith(prefix)


def sanitize_retry_feedback(value):
    """Allowlist bounded, non-content feedback (counts + short local aliases only)."""
    if not isinstance(value, dict) or not _FEEDBACK_REQUIRED <= set(value) <= _FEEDBACK_REQUIRED | _FEEDBACK_OPTIONAL:
        return None
    if (type(value.get('schema_version')) is not int or value['schema_version'] != VERSION
            or not isinstance(value.get('error'), str) or value['error'] not in _FEEDBACK_ERRORS):
        return None
    result = {'schema_version': VERSION, 'error': value['error']}
    if 'code' in value or 'field' in value:
        code, field = value.get('code'), value.get('field')
        if (not isinstance(code, str) or code not in CODE_FIELDS
                or not isinstance(field, str) or CODE_FIELDS[code] != field):
            return None
        result['code'] = code
        result['field'] = field
    for key in _OPTIONAL_ORDER:
        if key in value:
            num = value[key]
            if type(num) is not int or not 0 <= num <= MAX_NUMBER:
                return None
            result[key] = num
    for key in ('missing', 'duplicates'):
        if key in value:
            items = value[key]
            if (not isinstance(items, list) or not items or len(items) > MAX_FEEDBACK_IDS
                    or any(not isinstance(item, str) or not _LOCAL_ALIAS_RE.fullmatch(item) for item in items)
                    or len(set(items)) != len(items)):
                return None
            result[key] = list(items)
    return result


def build_retry_feedback(error):
    """Extract safe, non-content retry guidance from a proven model validation failure."""
    if not isinstance(error, ReviewError) or error.code not in _FEEDBACK_ERRORS:
        return None
    feedback = {'schema_version': VERSION, 'error': error.code}
    diag = sanitize_validation_failure(getattr(error, 'validation_failure', None))
    if diag is not None and valid_validation_failure(error.code, diag):
        for key in ('code', 'field', *_OPTIONAL_ORDER):
            if key in diag:
                feedback[key] = diag[key]
    mismatch = getattr(error, 'partition_mismatch', None)
    if isinstance(mismatch, dict):
        for key in ('missing', 'duplicates'):
            raw = mismatch.get(key)
            if isinstance(raw, list):
                safe = []
                for item in raw:
                    if isinstance(item, str) and _LOCAL_ALIAS_RE.fullmatch(item) and item not in safe:
                        safe.append(item)
                        if len(safe) >= MAX_FEEDBACK_IDS:
                            break
                if safe:
                    feedback[key] = safe
    return sanitize_retry_feedback(feedback)


def raise_rationale(code, field, *, group_index=None, actual_count=None, actual_length=None):
    detail = {'schema_version': VERSION, 'code': code, 'field': field}
    for key, value in (('group_index', group_index), ('actual_count', actual_count), ('actual_length', actual_length)):
        if value is not None:
            detail[key] = value
    messages = {'RATIONALE_EVIDENCE_TYPE': 'Representative IDs must belong to this group',
                'RATIONALE_EVIDENCE_COUNT': 'Representative IDs must belong to this group',
                'RATIONALE_EVIDENCE_ITEM_TYPE': 'Representative IDs must belong to this group',
                'RATIONALE_EVIDENCE_DUPLICATE': 'Representative IDs must belong to this group',
                'RATIONALE_EVIDENCE_OUTSIDE_GROUP': 'Representative IDs must belong to this group',
                'RATIONALE_REFERENCE_CASE_UNKNOWN': 'Historical group must be an available confirmed example',
                'RATIONALE_REFERENCE_GROUP_UNKNOWN': 'Historical group must be an available confirmed example',
                'RATIONALE_REFERENCE_DUPLICATE': 'Historical group must be an available confirmed example',
                'RATIONALE_REFERENCES_MISMATCH': 'Global references must equal the per-group references'}
    error = ReviewError('INVALID_RATIONALE', messages.get(code, 'Invalid classification contract'))
    error.validation_failure = detail
    raise error


def raise_partition(code, field, *, group_index=None, actual_count=None, actual_length=None,
                    expected_count=None, missing_count=None, duplicate_count=None, unknown_count=None,
                    mismatch=None, message='Every original evidence must occur in exactly one group'):
    detail = {'schema_version': VERSION, 'code': code, 'field': field}
    for key, value in (
        ('group_index', group_index), ('actual_count', actual_count), ('actual_length', actual_length),
        ('expected_count', expected_count), ('missing_count', missing_count),
        ('duplicate_count', duplicate_count), ('unknown_count', unknown_count),
    ):
        if value is not None:
            detail[key] = min(MAX_NUMBER, max(0, int(value)))
    error = ReviewError('INVALID_PARTITION', message)
    error.validation_failure = detail
    if isinstance(mismatch, dict):
        error.partition_mismatch = mismatch
    raise error
