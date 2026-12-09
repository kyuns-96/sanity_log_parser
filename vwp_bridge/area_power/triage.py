"""Central VWP execution of one instance triage run.

Reads the frozen comparison, selects candidates, calls the requester's pinned
project-comparison connection in batches and stores one judgement per instance. A missing
or failing model never becomes a success: affected instances stay
``needs_review`` and the run is marked failed.
"""
from __future__ import annotations

from datetime import datetime, timedelta, timezone
from decimal import Decimal
from time import monotonic

from common.area_power.analysis import advisory_lock, existing_dedupe, observation_view
from common.area_power.errors import ConfigurationError, DomainError
from common.area_power.jsonutil import digest
from common.area_power.tracking import match_approved_expectations
from common.area_power.triage import (BATCH_SIZE, PROMPT_VERSION, Thresholds, batch_request, build_card, select_items,
                                      side_context, validate_batch)
from common.design_steps import catalog_series_key, design_stages_match, design_step_order, normalize_eco_stage
from common.sanity_common import ReviewError
from .ai_runtime import (
    ACTOR,
    RetryableValidationError,
    aborts_ai_context,
    failure_detail,
    runtime_for,
)
from .tracking.dispatch import on_triage_finished

FINISHED = ('completed', 'failed')
_OBSERVED_SUB_PHASES = {'SENDING': 'sending', 'SERVER_RESPONDED': 'server_responded',
                        'RESPONSE_RECEIVED': 'response_received', 'VALIDATING': 'validating'}


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _now_iso() -> str:
    return _now().isoformat()


_PHYSICAL_KPI_KEYS = (
    'std_cell_count',
    'macro_count',
    'sram_count',
    'density_peak_pct',
    'density_mean_pct',
    'density_hotspot_bins',
    'cts_node_count',
    'cts_worst_skew_ps',
    'cts_out_of_bound_sinks',
)


def _compact_step_kpi(step: str, raw_kpi: dict) -> dict:
    entry: dict = {'step': step}
    for key in _PHYSICAL_KPI_KEYS:
        val = raw_kpi.get(key)
        if val is not None:
            entry[key] = val
    return entry


def _side_physical_steps(db, conn, upload: dict | None) -> dict | None:
    if not upload or not upload.get('project_id') or not upload.get('block_id') or not upload.get('version_id'):
        return None
    rows = db.records(
        conn, 'fp_version',
        project_id=upload['project_id'],
        block_id=upload['block_id'],
        latest=True,
        limit=200,
    )
    active_rows = [r for r in rows if r.get('state') == 'active']
    target_vid = str(upload['version_id'])
    direct_rows = [r for r in active_rows if str(r.get('version_id') or '') == target_vid]
    meta = ((upload.get('input_contract') or {}).get('metadata') or {})
    raw_stage = meta.get('design_stage')
    raw_eco = meta.get('eco_num')

    series = None
    if direct_rows:
        dp = direct_rows[0].get('payload') or {}
        series = catalog_series_key(
            net_ver=dp.get('net_ver') or dp.get('linked_net_ver'),
            revision=dp.get('revision') or dp.get('linked_revision'),
            layout=dp.get('layout') or dp.get('linked_layout'),
        )

    # Prefer legacy multi-step isolation if target_vid has multiple fp_version rows; else gather full (net_ver, revision, layout) eco_num series.
    if len(direct_rows) > 1 or series is None:
        candidate_rows = direct_rows
    else:
        candidate_rows = [
            r for r in active_rows
            if catalog_series_key(
                net_ver=(r.get('payload') or {}).get('net_ver') or (r.get('payload') or {}).get('linked_net_ver'),
                revision=(r.get('payload') or {}).get('revision') or (r.get('payload') or {}).get('linked_revision'),
                layout=(r.get('payload') or {}).get('layout') or (r.get('payload') or {}).get('linked_layout'),
            ) == series
        ]

    by_step: dict[str, dict] = {}
    matched_entry: dict | None = None
    for row in candidate_rows:
        payload = row.get('payload') or {}
        stage = normalize_eco_stage(
            payload.get('design_stage') or payload.get('step') or payload.get('eco_num') or payload.get('linked_eco_num')
        )
        if not stage:
            continue
        raw_kpi = payload.get('step_kpi')
        if not isinstance(raw_kpi, dict) or not raw_kpi:
            continue
        compact = _compact_step_kpi(stage, raw_kpi)
        if stage not in by_step:
            by_step[stage] = compact
        if str(row.get('version_id') or '') == target_vid:
            if matched_entry is None or (raw_stage and design_stages_match(raw_stage, stage)):
                matched_entry = compact

    if not by_step:
        return None
    ordered = [by_step[st] for st in sorted(by_step, key=design_step_order)]
    upload_step = normalize_eco_stage(raw_eco or raw_stage)
    matched = matched_entry or (by_step.get(upload_step) if upload_step else None)
    out: dict = {'steps': ordered}
    if upload_step:
        out['upload_step'] = upload_step
    if matched:
        out['matched_step'] = matched
    return out


def _load_physical_step_context(db, view) -> dict | None:
    """Attach compact per-stage physical PnR/ECO KPIs (syn..chip_finish, eco00..eco99) for current/baseline when present."""
    try:
        with db.connect() as conn:
            cur = _side_physical_steps(db, conn, getattr(view, 'cu', None))
            base = _side_physical_steps(db, conn, getattr(view, 'bu', None))
    except (DomainError, KeyError, TypeError, ValueError):
        return None
    if not cur and not base:
        return None
    ctx: dict = {}
    if cur:
        ctx['current'] = cur
    if base:
        ctx['baseline'] = base
    cur_ref = (cur.get('matched_step') or cur['steps'][-1]) if cur else None
    base_ref = (base.get('matched_step') or base['steps'][-1]) if base else None
    if cur_ref and base_ref:
        delta: dict = {'current_step': cur_ref['step'], 'baseline_step': base_ref['step']}
        for src_key, dst_key, digits in (
            ('std_cell_count', 'std_cell_delta', 0),
            ('density_peak_pct', 'density_peak_delta_pp', 1),
            ('density_mean_pct', 'density_mean_delta_pp', 1),
            ('cts_node_count', 'cts_node_delta', 0),
            ('cts_worst_skew_ps', 'cts_worst_skew_delta_ps', 1),
        ):
            cv, bv = cur_ref.get(src_key), base_ref.get(src_key)
            if (
                isinstance(cv, (int, float, Decimal)) and not isinstance(cv, bool)
                and isinstance(bv, (int, float, Decimal)) and not isinstance(bv, bool)
            ):
                diff = float(cv) - float(bv)
                delta[dst_key] = int(round(diff)) if digits == 0 else round(diff, digits)
        if len(delta) > 2:
            ctx['matched_delta'] = delta
    return ctx


def _load_instance_spatial_index(db, view) -> dict[str, dict]:
    """Build per-hierarchy physical context from linked current/baseline Floorplan scenes & review pins (Phase 3)."""
    try:
        with db.connect() as conn:
            cur_fps = db.all_records(
                conn, 'fp_version',
                project_id=view.cu['project_id'], block_id=view.cu['block_id'], version_id=view.cu['version_id'],
            )
            if not cur_fps:
                return {}
            cur_fps.sort(key=lambda r: str(r.get('created_at') or ''), reverse=True)
            cur_fp = cur_fps[0]
            cur_scene = (cur_fp.get('payload') or {}).get('scene') or {}
            base_scene = {}
            if view.bu:
                base_fps = db.all_records(
                    conn, 'fp_version',
                    project_id=view.bu['project_id'], block_id=view.bu['block_id'], version_id=view.bu['version_id'],
                )
                if base_fps:
                    base_fps.sort(key=lambda r: str(r.get('created_at') or ''), reverse=True)
                    base_scene = (base_fps[0].get('payload') or {}).get('scene') or {}
            reviews = db.all_records(conn, 'fp_review', parent_id=cur_fp['id'])
            reviews.sort(key=lambda r: str(r.get('created_at') or ''), reverse=True)
            pins = ((reviews[0].get('payload') or {}).get('review_pins') or []) if reviews else []
    except Exception:
        return {}

    base_macros = {
        str(m.get('inst_name') or ''): m
        for m in (base_scene.get('macros') or [])
        if m.get('inst_name')
    }
    moved_macros: dict[str, int] = {}
    for m in (cur_scene.get('macros') or []):
        name = str(m.get('inst_name') or '')
        bm = base_macros.get(name)
        if bm:
            dx = abs(float(m.get('llx') or 0) - float(bm.get('llx') or 0))
            dy = abs(float(m.get('lly') or 0) - float(bm.get('lly') or 0))
            if dx + dy >= 1.0:
                prefix = str(m.get('hier_prefix') or (name.rsplit('/', 1)[0] if '/' in name else ''))
                if prefix:
                    moved_macros[prefix] = moved_macros.get(prefix, 0) + 1

    out: dict[str, dict] = {}
    for mr in (cur_scene.get('module_regions') or []):
        hp = str(mr.get('hier_path') or '').strip('/')
        if not hp:
            continue
        entry: dict = {}
        bins = mr.get('bins') or []
        if bins:
            occs = [float(b[2]) for b in bins if isinstance(b, (list, tuple)) and len(b) >= 3]
            if occs:
                entry['module_peak_occ_pct'] = round(max(occs) * 100.0, 1)
        if hp in moved_macros:
            entry['moved_macros_count'] = moved_macros[hp]
        p10x, p90x = mr.get('p10_x'), mr.get('p90_x')
        p10y, p90y = mr.get('p10_y'), mr.get('p90_y')
        if all(isinstance(v, (int, float)) for v in (p10x, p90x, p10y, p90y)):
            local_pins = [
                str(pin.get('title') or '')[:80]
                for pin in pins
                if not pin.get('resolved')
                and isinstance(pin.get('x'), (int, float)) and isinstance(pin.get('y'), (int, float))
                and p10x <= pin['x'] <= p90x and p10y <= pin['y'] <= p90y
            ]
            if local_pins:
                entry['unresolved_fp_pins'] = local_pins[:3]
        if entry:
            out[hp] = entry
    return out


def _attach_spatial_and_timing_context(
    card: dict,
    spatial_index: dict[str, dict],
    timing_index: dict[str, dict],
    root_prefix: str,
    sep: str,
) -> None:
    raw = card.get('current_path') or ''
    if not raw:
        return
    first = raw.split(' + ')[0].strip()
    if root_prefix and first.startswith(root_prefix + sep):
        first = first[len(root_prefix) + len(sep):]
    norm = ('/'.join(first.split(sep)) if sep and sep != '/' else first).strip('/')
    if not norm:
        return
    probe = norm
    while probe:
        if probe in spatial_index and 'spatial_context' not in card:
            card['spatial_context'] = {'matched_module': probe, **spatial_index[probe]}
        if probe in timing_index and 'timing_context' not in card:
            card['timing_context'] = timing_index[probe]
        if 'spatial_context' in card and 'timing_context' in card:
            break
        idx = probe.rfind('/')
        if idx <= 0:
            break
        probe = probe[:idx]


def judge(
    runtime, cards, notes, context, same_rtl, kind, task, retry_limit, coverage,
    *, on_progress=None, attribution=None, physical_context=None,
):
    """Retry this batch only after a confirmed, retryable failure."""
    evidence, instructions = batch_request(
        cards, notes, context, same_rtl, kind, attribution=attribution, physical_context=physical_context,
    )
    state = {'attempt': 1, 'max_attempts': retry_limit + 1}

    def report(**fields):
        if on_progress is not None:
            on_progress(**fields)

    def on_attempt(attempt: int, max_attempts: int):
        state['attempt'] = attempt
        state['max_attempts'] = max_attempts
        report(phase='calling_model', sub_phase='preparing', attempt=attempt, max_attempts=max_attempts,
               retry_wait_seconds=None, retry_at=None)

    def observe(step):
        mapped = _OBSERVED_SUB_PHASES.get(str(step))
        if mapped is not None:
            report(phase='calling_model', sub_phase=mapped, attempt=state['attempt'],
                   max_attempts=state['max_attempts'], retry_wait_seconds=None, retry_at=None)

    def parse_reply(response):
        results = validate_batch(cards, notes, response)
        if any(item['failed'] for item in results):
            last_error = next((item.get('failure') for item in results if item.get('failed')), 'ai_invalid_response')
            raise RetryableValidationError(last_error, fallback=results, has_fallback=True)
        return results

    def on_retry(attempt: int, max_attempts: int, last_error: str, last_http_status: int | None, delay: float):
        retry_at = (_now() + timedelta(seconds=delay)).isoformat()
        report(phase='retrying', sub_phase=None, attempt=attempt, max_attempts=max_attempts,
               last_error=last_error, last_http_status=last_http_status,
               retry_wait_seconds=round(float(delay), 1), retry_at=retry_at)

    def on_waited():
        coverage['retry_calls'] += 1

    try:
        return runtime.infer_with_retry(
            task, evidence, instructions, PROMPT_VERSION,
            retry_limit=retry_limit, parse=parse_reply, observer=observe,
            on_attempt=on_attempt, on_retry=on_retry, on_retry_waited=on_waited,
        )
    except ReviewError as exc:
        if aborts_ai_context(exc.code) or exc.code == 'AI_INPUT_LIMIT':
            raise
        return validate_batch(cards, notes, None, exc.code)
    except (ValueError, KeyError, IndexError, TypeError):
        return validate_batch(cards, notes, None, 'ai_invalid_response')


def _update(db, run_id, *, state=None, error=None, **payload):
    with db.connect() as conn:
        row = db.record(conn, run_id, lock=True, kind='ai_run')
        fields = {'payload': {**row['payload'], **payload}}
        if state:
            fields.update(state=state, error_detail=error)
        return db.update_record(conn, run_id, ACTOR, **fields)


def _store(db, run, results):
    scope = {key: run[key] for key in ('project_id', 'version_id', 'block_id', 'snapshot_id') if run.get(key) is not None}
    for result in results:
        key = digest({'run': run['id'], 'group': result['group_id']})
        with db.connect() as conn:
            advisory_lock(conn, key)
            if existing_dedupe(db, conn, 'judgement', key) is None:
                db.insert_record(conn, 'judgement', result, ACTOR, parent_id=run['id'], state=result['verdict'], dedupe_key=key,
                                 error_detail={'code': result['failure']} if result['failed'] else None, **scope)


def run_triage(db, settings, run_id):
    with db.connect() as conn:
        run = db.record(conn, run_id, kind='ai_run')
        comparison = db.record(conn, run['parent_id'], kind='comparison')
    if run['state'] in FINISHED:
        return run
    try:
        final = _run(db, settings, run, comparison)
    except ConfigurationError:
        raise
    except Exception as exc:
        if isinstance(exc, DomainError) and exc.code in ('not_found', 'analysis_deleted'):
            raise
        # Never leave a run that looks like it is still working.
        detail = failure_detail(exc)
        now = _now_iso()
        with db.connect() as conn:
            latest = db.record(conn, run_id, lock=True, kind='ai_run')
            merged_progress = {
                **(latest['payload'].get('progress') or {}),
                'phase': 'failed', 'sub_phase': None, 'last_error': detail.get('code'),
                'retry_wait_seconds': None, 'retry_at': None, 'phase_started_at': now, 'updated_at': now,
            }
            failed_run = db.update_record(conn, run_id, ACTOR, state='failed', error_detail=detail,
                                          payload={**latest['payload'], 'progress': merged_progress})
        on_triage_finished(db, settings, failed_run)
        raise
    on_triage_finished(db, settings, final)
    return final


def _run(db, settings, run, comparison):
    payload = run['payload']
    thresholds = Thresholds.model_validate(payload['thresholds'])
    notes, process = payload.get('notes', []), payload.get('process') or {}
    runtime = runtime_for(db, run, comparison)
    # Old runs keep their pinned REVIEW choice, including explicit reruns.
    task = 'AREA_TRIAGE' if 'AREA_TRIAGE' in runtime.context else 'REVIEW'
    started_at = _now_iso()
    verdict_counts = {'unexpected': 0, 'needs_review': 0, 'expected': 0, 'minor': 0, 'failed': 0}
    progress = {
        'phase': 'validating', 'sub_phase': None,
        'started_at': started_at, 'phase_started_at': started_at, 'updated_at': started_at,
        'current_batch': None, 'total_batches': (payload.get('coverage') or {}).get('batches'),
        'batch_items': None, 'split_remaining': 0,
        'attempt': None, 'max_attempts': payload.get('retry_limit', 0) + 1,
        'last_error': None, 'last_http_status': None,
        'retry_wait_seconds': None, 'retry_at': None,
        'timeout_seconds': None, 'avg_batch_seconds': None, 'last_batch_seconds': None,
        'verdict_counts': dict(verdict_counts),
    }

    def publish_progress(*, state=None, error=None, coverage=None, best_effort=False, extra=None, **changes):
        now = _now_iso()
        prev_phase = progress.get('phase')
        prev_batch = progress.get('current_batch')
        prev_attempt = progress.get('attempt')
        progress.update(changes)
        progress['updated_at'] = now
        if (progress.get('phase') != prev_phase or progress.get('current_batch') != prev_batch
                or progress.get('attempt') != prev_attempt):
            progress['phase_started_at'] = now
        if runtime.timeout_seconds is not None:
            progress['timeout_seconds'] = runtime.timeout_seconds
        progress['verdict_counts'] = dict(verdict_counts)
        updates = {'progress': dict(progress)}
        if coverage is not None:
            updates['coverage'] = dict(coverage)
        if extra:
            updates.update(extra)
        try:
            return _update(db, run['id'], state=state, error=error, **updates)
        except Exception:
            if best_effort:
                return None
            raise

    publish_progress(state='running', error=None, phase='validating')
    abort = None
    try:
        runtime.validate(tasks=(task,))
    except ConfigurationError:
        raise
    except Exception as exc:
        abort = failure_detail(exc)
    publish_progress(phase='loading_comparison', sub_phase=None, last_error=abort['code'] if abort else None)
    view = observation_view(db, settings, comparison)
    context = side_context(view, process.get('current'), process.get('baseline'))
    physical_context = _load_physical_step_context(db, view)
    selection = select_items(view, thresholds, payload.get('watched_paths', []), context)
    if selection.over_limit:
        fail_coverage = {'expected_items': selection.counts['total'], 'processed_items': 0, 'failed_items': 0,
                         'batches': 0, 'processed_batches': 0, 'retry_calls': 0}
        return publish_progress(
            state='failed', error={'code': 'triage_candidate_limit'}, coverage=fail_coverage,
            phase='failed', sub_phase=None, total_batches=0, last_error='triage_candidate_limit',
            extra={'side_context': context, 'counts': selection.counts, 'missing_watched': selection.missing_watched},
        )
    cards = [build_card(view, item, context, thresholds) for item in selection.items]
    spatial_index = _load_instance_spatial_index(db, view)
    timing_index = {
        str(t.get('hier_path') or '').strip('/'): {
            'worst_slack_ns': t.get('worst_slack_ns'),
            'violated_path_count': t.get('violated_path_count', 0),
        }
        for t in (payload.get('timing_summary') or [])
        if isinstance(t, dict) and t.get('hier_path')
    }
    if spatial_index or timing_index:
        root_paths = [p for pos in view.children.get(None, []) for p in view.groups[pos].current_paths]
        root_prefix = root_paths[0] if root_paths else ''
        sep = view.cm.hierarchy_separator or '/'
        for card in cards:
            _attach_spatial_and_timing_context(card, spatial_index, timing_index, root_prefix, sep)
    approved_expectations = payload.get('approved_expectations') or []
    comparison_condition = payload.get('comparison_condition') or 'same_condition'
    if approved_expectations:
        publish_progress(phase='evaluating_expectations', sub_phase=None)
    code_explained_results = []
    ai_cards = []
    for card in cards:
        if approved_expectations:
            matched = match_approved_expectations(
                card, approved_expectations, comparison_condition=comparison_condition,
                separator=view.cm.hierarchy_separator,
            )
            card['expectation_matches'] = matched['matches']
            if matched['fully_explained']:
                quotes = [ev['quote'] for ev in matched['evidence'] if ev.get('quote')]
                code_explained_results.append({
                    'group_id': card['id'], 'card': card, 'verdict': 'expected', 'cause': 'note',
                    'explanation': '승인된 예상 변화 범위와 일치하는 변화입니다.',
                    'note_ids': [], 'quotes': quotes[:3], 'failed': False, 'failure': None,
                    'adjusted': [], 'code_explained': True, 'expectation_matches': matched['matches'],
                })
                continue
        ai_cards.append(card)
    batches = [ai_cards[start:start + BATCH_SIZE] for start in range(0, len(ai_cards), BATCH_SIZE)]
    coverage = {
        'expected_items': len(cards), 'processed_items': 0, 'failed_items': 0,
        'code_explained_items': len(code_explained_results),
        'batches': len(batches), 'processed_batches': 0, 'retry_calls': 0,
    }
    extra_run_meta = {
        'prompt_version': PROMPT_VERSION, 'side_context': context,
        'counts': selection.counts, 'attribution': selection.attribution,
        'missing_watched': selection.missing_watched,
    }
    if physical_context:
        extra_run_meta['physical_step_context'] = physical_context
    publish_progress(
        state='running', error=None, coverage=coverage,
        phase='saving_batch' if code_explained_results and not batches else ('calling_model' if batches else 'saving_batch'),
        sub_phase='preparing' if batches else None,
        total_batches=len(batches),
        extra=extra_run_meta,
    )
    if code_explained_results:
        _store(db, run, code_explained_results)
        coverage['processed_items'] += len(code_explained_results)
        verdict_counts['expected'] += len(code_explained_results)
        publish_progress(coverage=coverage, phase='saving_batch', sub_phase=None)
    call_durations: list[float] = []

    def tally(results):
        for result in results:
            verdict = result.get('verdict')
            if verdict in verdict_counts:
                verdict_counts[verdict] += 1
            if result.get('failed'):
                verdict_counts['failed'] += 1

    for batch_index, batch in enumerate(batches, start=1):
        pending = [batch]
        while pending:
            part = pending.pop()
            if abort is None:
                call_started = monotonic()

                def on_call_progress(**fields):
                    publish_progress(
                        coverage=coverage, best_effort=True,
                        current_batch=batch_index, total_batches=len(batches),
                        batch_items=len(part), split_remaining=len(pending),
                        **fields,
                    )

                try:
                    results = judge(runtime, part, notes, context, payload.get('same_rtl', False),
                                    payload.get('comparison_kind'), task, payload.get('retry_limit', 0),
                                    coverage, on_progress=on_call_progress, attribution=selection.attribution,
                                    physical_context=physical_context)
                except ReviewError as exc:
                    if exc.code == 'AI_INPUT_LIMIT':
                        if len(part) > 1:
                            middle = len(part) // 2
                            pending.extend((part[middle:], part[:middle]))
                            publish_progress(
                                coverage=coverage, best_effort=True,
                                phase='splitting_batch', sub_phase=None,
                                current_batch=batch_index, total_batches=len(batches),
                                batch_items=middle, split_remaining=len(pending),
                                last_error='AI_INPUT_LIMIT', last_http_status=None,
                                retry_wait_seconds=None, retry_at=None,
                            )
                            continue
                        results = validate_batch(part, notes, None, 'ai_context_limit')
                    else:
                        abort = failure_detail(exc)
                else:
                    elapsed = round(max(0.0, monotonic() - call_started), 1)
                    call_durations.append(elapsed)
                    progress['last_batch_seconds'] = elapsed
                    progress['avg_batch_seconds'] = round(sum(call_durations) / len(call_durations), 1)
            if abort is not None:
                results = validate_batch(part, notes, None, abort['code'])
            _store(db, run, results)
            tally(results)
            coverage['processed_items'] += len(results)
            coverage['failed_items'] += sum(result['failed'] for result in results)
            if pending:
                publish_progress(
                    coverage=coverage, phase='saving_batch', sub_phase=None,
                    current_batch=batch_index, total_batches=len(batches),
                    batch_items=len(part), split_remaining=len(pending),
                    retry_wait_seconds=None, retry_at=None,
                )
        coverage['processed_batches'] += 1
        publish_progress(
            coverage=coverage, phase='saving_batch', sub_phase=None,
            current_batch=batch_index, total_batches=len(batches),
            batch_items=len(batch), split_remaining=0,
            retry_wait_seconds=None, retry_at=None,
        )
    failed = coverage['failed_items'] > 0
    error = {**(abort or {'code': 'ai_incomplete'}), 'failed_items': coverage['failed_items']} if failed else None
    return publish_progress(
        state='failed' if failed else 'completed', error=error, coverage=coverage,
        phase='failed' if failed else 'completed', sub_phase=None,
        last_error=error['code'] if error else None,
        retry_wait_seconds=None, retry_at=None,
        extra={'provider_metadata': runtime.receipts},
    )
