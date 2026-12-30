"""Metric aggregation, comparability evaluation, and policy threshold checking."""
from __future__ import annotations

from common.area_power.csv_input import UNKNOWN_METADATA_TOKENS
from common.design_steps import design_stages_match
from .groups import (
    D,
    DISTRIBUTIONS,
    DRIVE,
    DRIVE_GROUP_MEMBERS,
    LEGACY_DRIVE,
    POWER,
    QUALITY,
    STD_UTIL_METRICS,
    SUB1X_DRIVES,
    VT,
    VTH_GROUP_MEMBERS,
    nonoverlap,
)

COMPOSITE_PCT_MEMBERS = {**VTH_GROUP_MEMBERS, **DRIVE_GROUP_MEMBERS}


def total(rows: dict, paths: list[str], metric: str):
    if not paths or any(p not in rows for p in paths):
        return None
    values = []
    for path in paths:
        row = rows[path]
        if metric in QUALITY:
            prefixes = VT if metric.startswith('vth') else tuple(v for v in DRIVE if f'{v}_cnt' in row)
            value = D(row['logic_cells']) - sum((D(row[f'{v}_cnt']) for v in prefixes), D(0))
        else:
            value = row.get(metric)
        if value is None:
            return None
        values.append(D(value))
    return sum(values, D(0))


def metric_value(rows, paths, metric):
    if metric.endswith('_pct'):
        if metric in ('cts_area_pct', 'comb_area_pct', 'seq_area_pct'):
            d = total(rows, paths, 'logic_area')
            num_key = metric[:-4]  # cts_area / comb_area / seq_area
            n = total(rows, paths, num_key)
            return (D(100) * n / d if n is not None and d else None), n, d
        if metric.startswith(('comb_vt_', 'comb_drv_')):
            den_key = 'comb_area'
        elif metric.startswith(('seq_vt_', 'seq_drv_')):
            den_key = 'seq_area'
        else:
            den_key = 'logic_area'
        d = total(rows, paths, den_key)
        if d is None:
            n = None
        elif metric in COMPOSITE_PCT_MEMBERS:
            members = COMPOSITE_PCT_MEMBERS[metric]
            contributions = []
            missing = False
            for path in paths:
                raw_area = rows[path].get(den_key)
                if raw_area is None:
                    missing = True
                    break
                area = D(raw_area)
                if area == 0:
                    continue
                member_values = [rows[path].get(member) for member in members]
                if any(value is None for value in member_values):
                    missing = True
                    break
                contributions.append(sum((D(value) for value in member_values), D(0)) * area / D(100))
            n = None if missing else sum(contributions, D(0))
        else:
            contributions = []
            missing = False
            for path in paths:
                raw_area = rows[path].get(den_key)
                if raw_area is None:
                    missing = True
                    break
                area = D(raw_area)
                if area == 0:
                    continue
                val = rows[path].get(metric)
                if val is None:
                    missing = True
                    break
                contributions.append(D(val) * area / D(100))
            n = None if missing else sum(contributions, D(0))
        return (D(100) * n / d if n is not None and d else None), n, d
    return total(rows, paths, metric), None, None


def known_metadata(value):
    if value is None or value == '' or value == {}:
        return False
    if isinstance(value, str):
        return value.strip().lower() not in UNKNOWN_METADATA_TOKENS
    return True


def comparability(metric, group, cm, bm, current, baseline, cu, bu, *, current_util=None, baseline_util=None):
    if group.reason:
        return 'unavailable', group.reason
    if not group.baseline_paths or not group.current_paths:
        return 'unavailable', 'declared_' + (group.declared_kind or 'missing_side')
    if baseline is None or bu is None:
        return 'unavailable', 'baseline_missing'
    if metric in STD_UTIL_METRICS:
        if current_util is None or baseline_util is None:
            return 'unavailable', 'floorplan_not_linked'
        if current_util.source != baseline_util.source:
            return 'contextual', 'floorplan_source_different'
        c_stage = current_util.design_stage or (cm.design_stage if known_metadata(cm.design_stage) else None)
        b_stage = baseline_util.design_stage or (bm.design_stage if bm and known_metadata(bm.design_stage) else None)
        if c_stage and b_stage and not design_stages_match(c_stage, b_stage):
            return 'contextual', 'structural_metadata_unknown_or_different'
        return 'comparable', None
    if metric in POWER:
        if not getattr(current, 'has_power', True) or not getattr(baseline, 'has_power', True):
            return 'unavailable', 'area_only_no_power'
        if not current.conditions_complete or not baseline.conditions_complete:
            return 'contextual', 'power_conditions_incomplete'
        if bytes(current.condition_key) != bytes(baseline.condition_key):
            return 'contextual', 'power_conditions_different'
        return 'comparable', None
    if metric.startswith(('vt_', 'drv_', 'vth_', 'drive_', 'comb_vt_', 'seq_vt_', 'comb_drv_', 'seq_drv_')):
        if not known_metadata(cm.library) or not known_metadata(bm.library) or cm.library != bm.library or not known_metadata(cm.classification) or not known_metadata(bm.classification) or cm.classification != bm.classification:
            return 'contextual', 'library_or_classification_mapping_unconfirmed'
    checks = ('design_stage', 'constraint_context', 'classification', 'library')
    if '_area' in metric or metric.endswith('_pct') or metric in DISTRIBUTIONS:
        checks += ('area_unit', 'area_basis')
    if any(
        not known_metadata(getattr(cm, k))
        or not known_metadata(getattr(bm, k))
        or (not design_stages_match(getattr(cm, k), getattr(bm, k)) if k == 'design_stage' else getattr(cm, k) != getattr(bm, k))
        for k in checks
    ):
        return 'contextual', 'structural_metadata_unknown_or_different'
    return 'comparable', None


def expected_bounds(extractions, group, metric):
    for extraction in extractions:
        if extraction.get('applicability_reason') or extraction.get('unresolved'):
            continue
        for item in extraction.get('expected', []):
            if item.get('metric') != metric or item.get('unresolved'):
                continue
            paths = item.get('resolved_paths', extraction.get('resolved_paths', []))
            tids = [str(v) for v in (item.get('target_ids') or extraction.get('target_ids', []))]
            if not paths and not tids:
                continue
            if (paths and set(paths) != set(group.current_paths)) or (tids and group.target_id is not None and str(group.target_id) not in tids) or (not paths and tids and group.target_id is None):
                continue
            yield item


def evaluate_metric(metric, group, current, baseline, cm, bm, cu, bu, policy, pair=None, *, current_util=None, baseline_util=None):
    b_rows = baseline.rows if baseline else {}
    state, reason = comparability(
        metric, group, cm, bm, current, baseline, cu, bu,
        current_util=current_util, baseline_util=baseline_util,
    )
    baseline_paths = group.baseline_paths if not bm or nonoverlap(group.baseline_paths, bm.hierarchy_separator) else []
    current_paths = group.current_paths if nonoverlap(group.current_paths, cm.hierarchy_separator) else []
    bn = bd = cn = cd = None
    if metric in STD_UTIL_METRICS:
        b_meas = (
            baseline_util.get(baseline_paths, baseline.root_path, bm.hierarchy_separator)
            if (baseline_util is not None and baseline is not None and bm is not None and baseline_paths)
            else None
        )
        c_meas = (
            current_util.get(current_paths, current.root_path, cm.hierarchy_separator)
            if (current_util is not None and current_paths)
            else None
        )
        def _pick_fp_metric(meas, mkey):
            if meas is None:
                return None, None, None
            if mkey == 'std_util_pct':
                return meas.total_util_pct, meas.total_std_area_um2, meas.placeable_area_um2
            if mkey == 'std_self_util_pct':
                return meas.self_util_pct, meas.self_std_area_um2, meas.placeable_area_um2
            if mkey == 'fp_comb_util_pct':
                return meas.comb_util_pct, meas.comb_area_um2, meas.placeable_area_um2
            if mkey == 'fp_ff_util_pct':
                return meas.ff_util_pct, meas.ff_area_um2, meas.placeable_area_um2
            if mkey == 'fp_comb_area':
                return meas.comb_area_um2, None, None
            if mkey == 'fp_ff_area':
                return meas.ff_area_um2, None, None
            if mkey == 'fp_ff_area_pct':
                return meas.ff_area_share_pct, meas.ff_area_um2, meas.self_std_area_um2
            return None, None, None

        b, bn, bd = _pick_fp_metric(b_meas, metric)
        c, cn, cd = _pick_fp_metric(c_meas, metric)
        delta = c - b if c is not None and b is not None else None
        relative = delta / abs(b) * D(100) if delta is not None and b else None
        pp = delta if metric.endswith('_pct') else None
    elif metric in DISTRIBUTIONS:
        if metric.startswith('vth'):
            prefixes = VT
        else:
            has_sub1x = any(
                rows[path].get(f'{name}_pct') is not None
                for rows, paths in ((b_rows, baseline_paths), (current.rows, current_paths))
                for path in paths if path in rows
                for name in SUB1X_DRIVES
            )
            prefixes = DRIVE if has_sub1x else LEGACY_DRIVE
        bd, cd = total(b_rows, baseline_paths, 'logic_area'), total(current.rows, current_paths, 'logic_area')
        b, c = None, None
        if bd and cd:
            before_raw = [metric_value(b_rows, baseline_paths, p + '_pct')[0] for p in prefixes]
            after_raw = [metric_value(current.rows, current_paths, p + '_pct')[0] for p in prefixes]
            if not metric.startswith('vth') and prefixes is DRIVE:
                # 81-col legacy CSV omits SUB1X_DRIVES; treat absent sub-1x columns as 0% when legacy drives are present.
                sub1x_set = set(SUB1X_DRIVES)
                before = [D(0) if (val is None and p in sub1x_set) else val for p, val in zip(prefixes, before_raw)]
                after = [D(0) if (val is None and p in sub1x_set) else val for p, val in zip(prefixes, after_raw)]
            else:
                before, after = before_raw, after_raw
            if all(value is not None for value in before + after):
                differences = [abs(cv - bv) for bv, cv in zip(before, after)]
                differences.append(abs(max(D(0), D(100) - sum(after)) - max(D(0), D(100) - sum(before))))
                c = sum(differences, D(0)) / D(200)
        delta = c
        relative = pp = None
    else:
        b, bn, bd = metric_value(b_rows, baseline_paths, metric)
        c, cn, cd = metric_value(current.rows, current_paths, metric)
        delta = c - b if c is not None and b is not None else None
        relative = delta / abs(b) * D(100) if delta is not None and b else None
        pp = delta if metric.endswith('_pct') else None
    if c is None or (b is None and metric not in DISTRIBUTIONS):
        if metric in STD_UTIL_METRICS:
            default_missing_reason = 'floorplan_not_linked' if (current_util is None or baseline_util is None) else 'module_not_in_floorplan'
        else:
            default_missing_reason = 'zero_or_missing_denominator' if metric.endswith('_pct') else 'metric_or_path_missing'
        state, reason = 'unavailable', reason or default_missing_reason
    if metric in DISTRIBUTIONS and c is None:
        state, reason = 'unavailable', reason or 'zero_or_missing_denominator'
    if state == 'unavailable':
        delta = relative = pp = None
    evidence = {'mapping_ids': group.mapping_ids, 'declared_kind': group.declared_kind, 'threshold_exceeded': [], 'operating_limit_exceeded': [], 'expected_range_exceeded': [], 'policy_unconfigured': not bool(policy.metrics or policy.operating_limits)}
    evidence['hierarchy_separator'] = cm.hierarchy_separator
    if metric in STD_UTIL_METRICS:
        evidence['floorplan_source'] = {
            'current': current_util.source if current_util is not None else None,
            'baseline': baseline_util.source if baseline_util is not None else None,
        }
    threshold = policy.metrics.get(metric)
    tiny = False
    if threshold:
        if threshold.min_denominator is not None:
            denominators = [v for v in (bd, cd) if v is not None] or [v for v in (b, c) if v is not None]
            tiny = any(abs(v) < threshold.min_denominator for v in denominators)
        for key, value in (('absolute_change', delta), ('relative_change_pct', relative), ('pct_point_change', pp)):
            bound = getattr(threshold, key)
            if bound is not None and value is not None and abs(value) > bound and not (tiny and key == 'relative_change_pct'):
                evidence['threshold_exceeded'].append(key)
    evidence['tiny_denominator'] = tiny
    limits = policy.operating_limits.get(metric, {})
    for key, violation in (('lower', c is not None and limits.get('lower') is not None and c < D(limits['lower'])), ('upper', c is not None and limits.get('upper') is not None and c > D(limits['upper'])), ('min_denominator', limits.get('min_denominator') is not None and any(x is not None and x < D(limits['min_denominator']) for x in (bd, cd)))):
        if violation:
            evidence['operating_limit_exceeded'].append(key)
    evidence['data_quality'] = metric in QUALITY and ((b is not None and b > 0) or (c is not None and c > 0))
    evidence['new_nonzero_value'] = b == 0 and c is not None and c != 0
    candidate = state != 'comparable' or tiny or evidence['data_quality'] or evidence['new_nonzero_value'] or any(evidence[k] for k in ('threshold_exceeded', 'operating_limit_exceeded'))
    if metric in DISTRIBUTIONS and state == 'comparable' and not any(evidence[k] for k in ('threshold_exceeded', 'operating_limit_exceeded')):
        candidate = False
    unit = 'mW' if metric in POWER else ('%' if metric.endswith('_pct') else ((cm.area_unit or 'um2') if metric.endswith('_area') else ('ratio' if metric in DISTRIBUTIONS else 'cells')))
    return {'group_id': group.id, 'target_id': group.target_id, 'baseline_paths': group.baseline_paths, 'current_paths': group.current_paths, 'hier_name': ' + '.join(group.current_paths or group.baseline_paths) or 'Unresolved target', 'metric': metric, 'unit': unit, 'baseline': b, 'current': c, 'delta': delta, 'relative_change_pct': relative, 'pct_point_change': pp, 'baseline_numerator': bn, 'baseline_denominator': bd, 'current_numerator': cn, 'current_denominator': cd, 'comparability': state, 'reason': reason, 'is_candidate': bool(candidate), 'evidence': evidence, 'power_pair': pair}
