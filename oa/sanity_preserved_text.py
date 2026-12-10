"""OA reads only published, authorized report references to masked source text."""
from common.sanity_common import ReviewError
from common.sanity_submission import check
from common.sanity_preserved_text import validate_extraction, verify_parts
from oa.sanity_source_reader import SourceReader


def read(db, report, source_id):
    file = next((f for f in report.get('preserved_sources', []) if f['id'] == source_id), None)
    check(file is not None, 'NOT_FOUND')
    check(file.get('content_available_to_ai') is True, 'PRESERVED_TEXT_NOT_AVAILABLE')
    meta = validate_extraction(file)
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


def enrich(db, context):
    files = context['report'].get('preserved_sources', [])
    if any(f.get('content_available_to_ai') for f in files):
        context['preserved_evidence'] = [{'source_id': f['id'], 'segments': read(db, context['report'], f['id'])[1]}
                                         for f in files if f.get('content_available_to_ai')]
    return context
