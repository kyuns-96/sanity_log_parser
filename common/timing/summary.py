"""QoR KPI aggregation, 9-category Signoff Matrix (`Total` + `Total(uniq)`), histogram bucketing, and spec checks."""
from __future__ import annotations

import re
from typing import Any, Mapping, Sequence

from common.timing.models import (
    SIGNOFF_CATEGORY_DEFAULT_UNITS,
    SIGNOFF_CATEGORY_KEYS,
    SLACK_HISTOGRAM_LABELS,
    SignoffCategoryKey,
    SignoffCellMetric,
    SignoffRow,
    SignoffSummaryTable,
    TimingDrvSummary,
    TimingEndpointRow,
    TimingPathGroupQor,
    TimingSpecInput,
    TimingViolatorPoint,
)

_RE_R2R_GROUP = re.compile(
    r"(?:^|[^a-z0-9])(reg2reg|r2r|reg2mem|mem2reg|mem2mem|reg2macro|macro2reg|core|internal)(?:[^a-z0-9]|$)",
    re.IGNORECASE,
)
_RE_IO_GROUP = re.compile(
    r"(?:^|[^a-z0-9])(io|in2reg|reg2out|in2out|i2r|r2o|i2o|input|inputs|output|outputs|feedthrough|ft|pad|port)(?:[^a-z0-9]|$)",
    re.IGNORECASE,
)


def _infer_mc(scenario: str) -> tuple[str, str, str, str]:
    # Local lightweight mirror of infer_mode_corner_from_scenario to avoid circular imports with parsers.py.
    sc = (scenario or "default").strip()
    mode = ""
    corner = sc
    if "__" in sc:
        m_part, c_part = sc.split("__", 1)
        if m_part and c_part:
            mode, corner = m_part, c_part
    elif ":" in sc:
        m_part, c_part = sc.split(":", 1)
        if m_part and c_part:
            mode, corner = m_part, c_part
    elif "/" in sc:
        m_part, c_part = sc.split("/", 1)
        if m_part and c_part:
            mode, corner = m_part, c_part
    else:
        m_pat = re.match(
            r"^(func(?:_[a-z0-9]+)?|mission(?:_[a-z0-9]+)?|scan(?:_shift|_capture|_atpg)?|mbist|bist|jtag|test|sleep|idle|low_power|turbo|od|nom)[_.-]((?:ss|ff|tt|sf|fs)[a-z0-9_.-]+)$",
            sc,
            re.IGNORECASE,
        )
        if m_pat:
            mode, corner = m_pat.group(1), m_pat.group(2)
        else:
            m_pvt = re.search(
                r"[_.-]((?:ss|ff|tt|sf|fs)[a-z0-9]*_(?:[0-9]+p[0-9]+v|m?[0-9]+c)[a-z0-9_.-]*)$",
                sc,
                re.IGNORECASE,
            )
            if m_pvt and m_pvt.start() > 0:
                mode = sc[: m_pvt.start()]
                corner = m_pvt.group(1)
    if not mode:
        mode = "default"
    rc = ""
    pvt = corner
    rc_match = re.search(r"[_.-]((?:rc|c)(?:worst|best|typ|min|max)[a-z0-9]*)$", corner, re.IGNORECASE)
    if rc_match:
        rc = rc_match.group(1)
        pvt = corner[: rc_match.start()]
    return mode, corner, pvt, rc


def is_io_path_group(
    path_group: str | None,
    *,
    startpoint: str | None = None,
    endpoint: str | None = None,
) -> bool:
    """Return True when a path group or endpoint pair represents an I/O path (`in2reg`/`reg2out`/`in2out`)."""
    pg = (path_group or "").strip()
    if pg:
        if _RE_R2R_GROUP.search(pg):
            return False
        if _RE_IO_GROUP.search(pg):
            return True
    sp = (startpoint or "").strip()
    ep = (endpoint or "").strip()
    if sp and (sp == "(input)" or "/" not in sp):
        return True
    if ep and "/" not in ep:
        return True
    return False


_DIRECT_CATEGORY_ALIASES: dict[str, SignoffCategoryKey] = {
    "setup_io": "setup_io",
    "setup(io)": "setup_io",
    "setup-io": "setup_io",
    "setup io": "setup_io",
    "max_io": "setup_io",
    "max(io)": "setup_io",
    "setup_r2r": "setup_r2r",
    "setup(r2r)": "setup_r2r",
    "setup-r2r": "setup_r2r",
    "setup r2r": "setup_r2r",
    "setup_reg2reg": "setup_r2r",
    "setup(reg2reg)": "setup_r2r",
    "max_r2r": "setup_r2r",
    "max(r2r)": "setup_r2r",
    "hold_io": "hold_io",
    "hold(io)": "hold_io",
    "hold-io": "hold_io",
    "hold io": "hold_io",
    "min_io": "hold_io",
    "min(io)": "hold_io",
    "hold_r2r": "hold_r2r",
    "hold(r2r)": "hold_r2r",
    "hold-r2r": "hold_r2r",
    "hold r2r": "hold_r2r",
    "hold_reg2reg": "hold_r2r",
    "hold(reg2reg)": "hold_r2r",
    "min_r2r": "hold_r2r",
    "min(r2r)": "hold_r2r",
    "clk_mttv": "clk_mttv",
    "clk-mttv": "clk_mttv",
    "clk mttv": "clk_mttv",
    "clock_mttv": "clk_mttv",
    "clk_max_tran": "clk_mttv",
    "clock_max_tran": "clk_mttv",
    "clk_tran": "clk_mttv",
    "clock_tran": "clk_mttv",
    "drv_clk_tran": "clk_mttv",
    "data_mttv": "data_mttv",
    "data-mttv": "data_mttv",
    "data mttv": "data_mttv",
    "data_max_tran": "data_mttv",
    "data_tran": "data_mttv",
    "mttv": "data_mttv",
    "drv_tran": "data_mttv",
    "max_tran": "data_mttv",
    "max_transition": "data_mttv",
    "max_cap": "max_cap",
    "max-cap": "max_cap",
    "max cap": "max_cap",
    "drv_cap": "max_cap",
    "max_capacitance": "max_cap",
    "cpc": "cpc",
    "clock_pulse_check": "cpc",
    "clock_period_check": "cpc",
    "min_period": "cpc",
    "double_switching": "cpc",
    "gnoise": "gnoise",
    "g_noise": "gnoise",
    "glitch_noise": "gnoise",
    "glitch": "gnoise",
    "noise": "gnoise",
    "si_noise": "gnoise",
    "min_pulse": "min_pulse",
    "min-pulse": "min_pulse",
    "min pulse": "min_pulse",
    "min_pulse_width": "min_pulse",
    "min_pw": "min_pulse",
    "mpw": "min_pulse",
    "pulse_width": "min_pulse",
}


def normalize_signoff_category(raw: str | None) -> SignoffCategoryKey | None:
    """Resolve an explicit category string/header token into one of the 9 canonical signoff keys."""
    if not raw:
        return None
    cleaned = re.sub(r"\s+", " ", str(raw).strip().lower())
    hit = _DIRECT_CATEGORY_ALIASES.get(cleaned)
    if hit is not None:
        return hit
    # Strip trailing unit annotations such as "setup(io) (ns)" or "max_cap [pF]"
    stripped = re.sub(r"\s*(?:\([^)]*(?:ps|ns|ff|pf|mv|v)\)|\[[^\]]+\])\s*$", "", cleaned).strip()
    return _DIRECT_CATEGORY_ALIASES.get(stripped)


def classify_signoff_category(
    check_type: str | None,
    path_group: str | None = None,
    *,
    startpoint: str | None = None,
    endpoint: str | None = None,
) -> SignoffCategoryKey | None:
    """Classify a check_type + path_group (+ optional endpoints) into one of the 9 signoff categories."""
    direct = normalize_signoff_category(check_type)
    if direct is not None:
        return direct
    ct = (check_type or "setup").strip().lower()
    if ct in ("setup", "max", "late", "recovery"):
        return "setup_io" if is_io_path_group(path_group, startpoint=startpoint, endpoint=endpoint) else "setup_r2r"
    if ct in ("hold", "min", "early", "removal"):
        return "hold_io" if is_io_path_group(path_group, startpoint=startpoint, endpoint=endpoint) else "hold_r2r"
    return None


def _has_metric(cell: SignoffCellMetric | None) -> bool:
    return cell is not None and (cell.wns is not None or cell.tns is not None or cell.nvp is not None)


def _merge_cell(
    prev: SignoffCellMetric | None,
    *,
    wns: float | None,
    tns: float | None,
    nvp: int | None,
) -> SignoffCellMetric:
    if prev is None:
        return SignoffCellMetric(wns=wns, tns=tns, nvp=nvp)
    merged_wns = (
        min(prev.wns, wns)
        if (prev.wns is not None and wns is not None)
        else (prev.wns if prev.wns is not None else wns)
    )
    merged_tns = (
        round(prev.tns + tns, 3)
        if (prev.tns is not None and tns is not None)
        else (prev.tns if prev.tns is not None else tns)
    )
    merged_nvp = (
        prev.nvp + nvp
        if (prev.nvp is not None and nvp is not None)
        else (prev.nvp if prev.nvp is not None else nvp)
    )
    return SignoffCellMetric(wns=merged_wns, tns=merged_tns, nvp=merged_nvp)


def compute_signoff_total(rows: Sequence[SignoffRow]) -> dict[SignoffCategoryKey, SignoffCellMetric]:
    """Compute the bottom `Total` row across all (mode, corner) rows (worst WNS, summed TNS & NVP)."""
    out: dict[SignoffCategoryKey, SignoffCellMetric] = {}
    for cat in SIGNOFF_CATEGORY_KEYS:
        cells = [r.metrics[cat] for r in rows if cat in r.metrics and _has_metric(r.metrics[cat])]
        if not cells:
            continue
        wns_vals = [c.wns for c in cells if c.wns is not None]
        tns_vals = [c.tns for c in cells if c.tns is not None]
        nvp_vals = [c.nvp for c in cells if c.nvp is not None]
        out[cat] = SignoffCellMetric(
            wns=round(min(wns_vals), 3) if wns_vals else None,
            tns=round(sum(tns_vals), 3) if tns_vals else None,
            nvp=sum(nvp_vals) if nvp_vals else None,
        )
    return out


def compute_signoff_total_uniq(
    endpoints: Sequence[TimingEndpointRow | dict[str, Any]] = (),
    violators: Sequence[TimingViolatorPoint | dict[str, Any]] = (),
    *,
    total_summary: Mapping[SignoffCategoryKey, SignoffCellMetric] | None = None,
) -> tuple[dict[SignoffCategoryKey, SignoffCellMetric], str]:
    """Compute `Total(uniq)`: per category, uniquify by endpoint keeping worst slack across all scenarios."""
    worst_by_cat_ep: dict[SignoffCategoryKey, dict[str, float]] = {}

    for raw_ep in endpoints:
        ep = raw_ep if isinstance(raw_ep, TimingEndpointRow) else TimingEndpointRow.model_validate(raw_ep)
        cat = classify_signoff_category(
            ep.check_type,
            ep.path_group,
            startpoint=ep.startpoint,
            endpoint=ep.endpoint,
        )
        if cat is None:
            continue
        ep_map = worst_by_cat_ep.setdefault(cat, {})
        prev = ep_map.get(ep.endpoint)
        if prev is None or ep.slack_ps < prev:
            ep_map[ep.endpoint] = ep.slack_ps

    for raw_v in violators:
        vp = raw_v if isinstance(raw_v, TimingViolatorPoint) else TimingViolatorPoint.model_validate(raw_v)
        ep_map = worst_by_cat_ep.setdefault(vp.category, {})
        prev = ep_map.get(vp.endpoint)
        if prev is None or vp.slack < prev:
            ep_map[vp.endpoint] = vp.slack

    out: dict[SignoffCategoryKey, SignoffCellMetric] = {}
    has_computed = False
    for cat in SIGNOFF_CATEGORY_KEYS:
        ep_map = worst_by_cat_ep.get(cat)
        if ep_map:
            has_computed = True
            viol_slacks = [sl for sl in ep_map.values() if sl < 0]
            if viol_slacks:
                out[cat] = SignoffCellMetric(
                    wns=round(min(viol_slacks), 3),
                    tns=round(sum(viol_slacks), 3),
                    nvp=len(viol_slacks),
                )
            else:
                out[cat] = SignoffCellMetric(
                    wns=round(min(ep_map.values()), 3),
                    tns=0.0,
                    nvp=0,
                )
        elif total_summary and cat in total_summary:
            tot = total_summary[cat]
            if tot.nvp == 0 and (tot.wns is None or tot.wns >= 0):
                out[cat] = SignoffCellMetric(
                    wns=tot.wns if tot.wns is not None else 0.0,
                    tns=0.0,
                    nvp=0,
                )
            elif tot.wns is not None:
                # Mathematical identity: min across unique endpoints == global min WNS across scenarios.
                # TNS and NVP require endpoint-level uniquification, so keep None unless observed.
                out[cat] = SignoffCellMetric(wns=tot.wns, tns=None, nvp=None)

    source = "computed_endpoints" if has_computed else "unavailable"
    return out, source


def build_signoff_summary(
    qor_rows: Sequence[TimingPathGroupQor | dict[str, Any]] = (),
    drv_rows: Sequence[TimingDrvSummary | dict[str, Any]] = (),
    endpoints: Sequence[TimingEndpointRow | dict[str, Any]] = (),
    violators: Sequence[TimingViolatorPoint | dict[str, Any]] = (),
    *,
    scenario_meta: Mapping[str, Mapping[str, Any]] | None = None,
    explicit_signoff: SignoffSummaryTable | dict[str, Any] | None = None,
) -> SignoffSummaryTable:
    """Build or normalize the canonical 9-category SignoffSummaryTable (`rows`, `total`, `total_uniq`)."""
    default_units: dict[SignoffCategoryKey, str] = {
        k: SIGNOFF_CATEGORY_DEFAULT_UNITS[k] for k in SIGNOFF_CATEGORY_KEYS
    }

    if explicit_signoff is not None:
        tbl = (
            explicit_signoff
            if isinstance(explicit_signoff, SignoffSummaryTable)
            else SignoffSummaryTable.model_validate(explicit_signoff)
        )
        sorted_rows = sorted(tbl.rows, key=lambda r: (r.mode, r.corner, r.scenario))
        total = dict(tbl.total) if tbl.total else compute_signoff_total(sorted_rows)
        units: dict[SignoffCategoryKey, str] = {**default_units, **tbl.units}
        if tbl.total_uniq:
            total_uniq = dict(tbl.total_uniq)
            uniq_source = tbl.uniq_source if tbl.uniq_source != "unavailable" else "explicit"
            # Fill zero-violation categories cleanly if omitted in partial explicit total_uniq
            for cat, tot_cell in total.items():
                if cat not in total_uniq and tot_cell.nvp == 0 and (tot_cell.wns is None or tot_cell.wns >= 0):
                    total_uniq[cat] = SignoffCellMetric(
                        wns=tot_cell.wns if tot_cell.wns is not None else 0.0,
                        tns=0.0,
                        nvp=0,
                    )
        else:
            total_uniq, uniq_source = compute_signoff_total_uniq(endpoints, violators, total_summary=total)
        return SignoffSummaryTable(
            rows=sorted_rows,
            total=total,
            total_uniq=total_uniq,
            uniq_source=uniq_source,  # type: ignore[arg-type]
            units=units,
        )

    q_list = [r if isinstance(r, TimingPathGroupQor) else TimingPathGroupQor.model_validate(r) for r in qor_rows]
    d_list = [r if isinstance(r, TimingDrvSummary) else TimingDrvSummary.model_validate(r) for r in drv_rows]

    rows_by_key: dict[tuple[str, str], SignoffRow] = {}
    qor_cats_by_key: dict[tuple[str, str], set[SignoffCategoryKey]] = {}

    def _get_or_create_row(scenario: str, mode_hint: str | None = None, corner_hint: str | None = None) -> tuple[tuple[str, str], SignoffRow]:
        sm = (scenario_meta or {}).get(scenario) or {}
        inf_m, inf_c, inf_pvt, inf_rc = _infer_mc(scenario)
        mode = str(mode_hint or sm.get("mode") or inf_m or "default").strip()
        corner = str(corner_hint or sm.get("corner") or inf_c or scenario).strip()
        pvt = str(sm.get("pvt") or inf_pvt or "").strip() or None
        rc = str(sm.get("rc") or inf_rc or "").strip() or None
        rk = (mode, corner)
        row = rows_by_key.get(rk)
        if row is None:
            row = SignoffRow(scenario=scenario, mode=mode, corner=corner, pvt=pvt, rc=rc, metrics={})
            rows_by_key[rk] = row
        return rk, row

    for r in q_list:
        rk, row = _get_or_create_row(r.scenario, r.mode, r.corner)
        cat = classify_signoff_category(r.check_type, r.path_group)
        if cat is None:
            continue
        row.metrics[cat] = _merge_cell(
            row.metrics.get(cat),
            wns=r.wns_ps,
            tns=r.tns_ps,
            nvp=r.nvp,
        )
        qor_cats_by_key.setdefault(rk, set()).add(cat)

    for d in d_list:
        rk, row = _get_or_create_row(d.scenario)
        seen_cats = qor_cats_by_key.get(rk, set())
        if "data_mttv" not in seen_cats and "clk_mttv" not in seen_cats:
            if d.max_tran_worst_ps is not None or d.max_tran_tns_ps is not None or d.max_tran_count > 0:
                row.metrics["data_mttv"] = _merge_cell(
                    row.metrics.get("data_mttv"),
                    wns=d.max_tran_worst_ps,
                    tns=d.max_tran_tns_ps,
                    nvp=d.max_tran_count,
                )
        if "max_cap" not in seen_cats:
            if d.max_cap_worst_ff is not None or d.max_cap_count > 0:
                row.metrics["max_cap"] = _merge_cell(
                    row.metrics.get("max_cap"),
                    wns=d.max_cap_worst_ff,
                    tns=None,
                    nvp=d.max_cap_count,
                )
        if "min_pulse" not in seen_cats:
            if d.mpw_worst_ps is not None or d.mpw_count > 0:
                row.metrics["min_pulse"] = _merge_cell(
                    row.metrics.get("min_pulse"),
                    wns=d.mpw_worst_ps,
                    tns=None,
                    nvp=d.mpw_count,
                )

    sorted_rows = sorted(rows_by_key.values(), key=lambda r: (r.mode, r.corner, r.scenario))
    total = compute_signoff_total(sorted_rows)
    total_uniq, uniq_source = compute_signoff_total_uniq(endpoints, violators, total_summary=total)

    return SignoffSummaryTable(
        rows=sorted_rows,
        total=total,
        total_uniq=total_uniq,
        uniq_source=uniq_source,  # type: ignore[arg-type]
        units=default_units,
    )


def normalize_histogram_labels(labels: Sequence[str] | None) -> list[str]:
    """Ensure Slack histogram labels always use canonical ns labels (including legacy ps DB rows)."""
    if not labels or len(labels) != len(SLACK_HISTOGRAM_LABELS):
        return list(SLACK_HISTOGRAM_LABELS)
    if any("ps" in str(lbl).lower() for lbl in labels):
        return list(SLACK_HISTOGRAM_LABELS)
    return [str(lbl) for lbl in labels]


def bucket_slack_ps(slack_ps: float) -> int | None:
    """Map violating slack (< 0 ps) to one of the 6 standard histogram buckets."""
    if slack_ps >= 0:
        return None
    if slack_ps >= -10.0:
        return 0
    if slack_ps >= -25.0:
        return 1
    if slack_ps >= -50.0:
        return 2
    if slack_ps >= -100.0:
        return 3
    if slack_ps >= -250.0:
        return 4
    return 5


def _dump_metric_map(m: Mapping[SignoffCategoryKey, SignoffCellMetric]) -> dict[str, dict[str, Any]]:
    return {
        cat: cell.model_dump(mode="python")
        for cat, cell in m.items()
        if _has_metric(cell)
    }


def aggregate_timing_kpis(
    qor_rows: Sequence[TimingPathGroupQor | dict[str, Any]],
    drv_rows: Sequence[TimingDrvSummary | dict[str, Any]] = (),
    endpoints: Sequence[TimingEndpointRow | dict[str, Any]] = (),
    *,
    violators: Sequence[TimingViolatorPoint | dict[str, Any]] = (),
    scenario_meta: Mapping[str, Mapping[str, Any]] | None = None,
    signoff_summary: SignoffSummaryTable | dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Compute compact version-level Timing KPIs (including Signoff `Total` and `Total(uniq)` for trends)."""
    q_list = [r if isinstance(r, TimingPathGroupQor) else TimingPathGroupQor.model_validate(r) for r in qor_rows]
    d_list = [r if isinstance(r, TimingDrvSummary) else TimingDrvSummary.model_validate(r) for r in drv_rows]
    e_list = [r if isinstance(r, TimingEndpointRow) else TimingEndpointRow.model_validate(r) for r in endpoints]

    signoff = build_signoff_summary(
        q_list,
        d_list,
        e_list,
        violators,
        scenario_meta=scenario_meta,
        explicit_signoff=signoff_summary,
    )

    setup_rows = [r for r in q_list if r.check_type in ("setup", "setup_io", "setup_r2r")]
    hold_rows = [r for r in q_list if r.check_type in ("hold", "hold_io", "hold_r2r")]

    setup_wns = min((r.wns_ps for r in setup_rows), default=None)
    setup_tns = round(sum(r.tns_ps for r in setup_rows), 3) if setup_rows else None
    setup_nvp = sum(r.nvp for r in setup_rows) if setup_rows else 0

    hold_wns = min((r.wns_ps for r in hold_rows), default=None)
    hold_tns = round(sum(r.tns_ps for r in hold_rows), 3) if hold_rows else None
    hold_nvp = sum(r.nvp for r in hold_rows) if hold_rows else 0

    # Derive Setup/Hold KPIs from signoff_summary when ingested via wide summary CSV without raw qor_rows
    if not setup_rows:
        s_cells = [signoff.total[k] for k in ("setup_io", "setup_r2r") if k in signoff.total and _has_metric(signoff.total[k])]
        if s_cells:
            wns_v = [c.wns for c in s_cells if c.wns is not None]
            tns_v = [c.tns for c in s_cells if c.tns is not None]
            nvp_v = [c.nvp for c in s_cells if c.nvp is not None]
            setup_wns = round(min(wns_v), 3) if wns_v else None
            setup_tns = round(sum(tns_v), 3) if tns_v else None
            setup_nvp = sum(nvp_v) if nvp_v else 0
    if not hold_rows:
        h_cells = [signoff.total[k] for k in ("hold_io", "hold_r2r") if k in signoff.total and _has_metric(signoff.total[k])]
        if h_cells:
            wns_v = [c.wns for c in h_cells if c.wns is not None]
            tns_v = [c.tns for c in h_cells if c.tns is not None]
            nvp_v = [c.nvp for c in h_cells if c.nvp is not None]
            hold_wns = round(min(wns_v), 3) if wns_v else None
            hold_tns = round(sum(tns_v), 3) if tns_v else None
            hold_nvp = sum(nvp_v) if nvp_v else 0

    # Derive effective worst frequency from rows with target_period_ps
    target_periods = [r.target_period_ps for r in setup_rows if r.target_period_ps]
    min_target_period = min(target_periods) if target_periods else None
    effective_freq_mhz: float | None = None
    target_freq_mhz: float | None = None
    if min_target_period is not None and min_target_period > 0:
        target_freq_mhz = round(1_000_000.0 / min_target_period, 2)
        worst_eff_period = max(
            (r.target_period_ps - min(0.0, r.wns_ps))
            for r in setup_rows
            if r.target_period_ps
        )
        if worst_eff_period > 0:
            effective_freq_mhz = round(1_000_000.0 / worst_eff_period, 2)

    # Aggregate global setup/hold histograms from endpoints or QoR rows
    setup_hist = [0, 0, 0, 0, 0, 0]
    hold_hist = [0, 0, 0, 0, 0, 0]
    if e_list:
        for ep in e_list:
            bi = bucket_slack_ps(ep.slack_ps)
            if bi is None:
                continue
            if ep.check_type in ("setup", "setup_io", "setup_r2r"):
                setup_hist[bi] += 1
            elif ep.check_type in ("hold", "hold_io", "hold_r2r"):
                hold_hist[bi] += 1
    else:
        for r in setup_rows:
            if r.histogram:
                for i in range(6):
                    setup_hist[i] += r.histogram[i]
        for r in hold_rows:
            if r.histogram:
                for i in range(6):
                    hold_hist[i] += r.histogram[i]

    scenarios = sorted(
        {r.scenario for r in q_list}
        | {r.scenario for r in d_list}
        | {r.scenario for r in signoff.rows}
    )
    path_groups = sorted({r.path_group for r in q_list})

    # DRV / Noise totals: prefer signoff_total when populated, fallback to legacy drv_rows
    sig_tot = signoff.total
    clk_mttv_nvp = int((sig_tot.get("clk_mttv").nvp if sig_tot.get("clk_mttv") and sig_tot["clk_mttv"].nvp is not None else 0))
    data_mttv_nvp = int((sig_tot.get("data_mttv").nvp if sig_tot.get("data_mttv") and sig_tot["data_mttv"].nvp is not None else 0))
    drv_tran_total = (
        clk_mttv_nvp + data_mttv_nvp
        if ("clk_mttv" in sig_tot or "data_mttv" in sig_tot)
        else sum(d.max_tran_count for d in d_list)
    )
    drv_cap_total = (
        int(sig_tot["max_cap"].nvp or 0)
        if ("max_cap" in sig_tot and sig_tot["max_cap"].nvp is not None)
        else sum(d.max_cap_count for d in d_list)
    )
    drv_fanout_total = sum(d.max_fanout_count for d in d_list)
    mpw_total = (
        int(sig_tot["min_pulse"].nvp or 0)
        if ("min_pulse" in sig_tot and sig_tot["min_pulse"].nvp is not None)
        else sum(d.mpw_count for d in d_list)
    )
    cpc_total = int(sig_tot["cpc"].nvp or 0) if ("cpc" in sig_tot and sig_tot["cpc"].nvp is not None) else 0
    gnoise_total = int(sig_tot["gnoise"].nvp or 0) if ("gnoise" in sig_tot and sig_tot["gnoise"].nvp is not None) else 0

    worst_setup_row = min(setup_rows, key=lambda r: r.wns_ps, default=None)
    worst_hold_row = min(hold_rows, key=lambda r: r.wns_ps, default=None)

    return {
        "scenario_count": len(scenarios),
        "scenarios": scenarios,
        "path_group_count": len(path_groups),
        "path_groups": path_groups,
        "setup_wns_ps": setup_wns,
        "setup_tns_ps": setup_tns,
        "setup_nvp": setup_nvp,
        "worst_setup_scenario": worst_setup_row.scenario if worst_setup_row else None,
        "worst_setup_group": worst_setup_row.path_group if worst_setup_row else None,
        "hold_wns_ps": hold_wns,
        "hold_tns_ps": hold_tns,
        "hold_nvp": hold_nvp,
        "worst_hold_scenario": worst_hold_row.scenario if worst_hold_row else None,
        "worst_hold_group": worst_hold_row.path_group if worst_hold_row else None,
        "target_freq_mhz": target_freq_mhz,
        "effective_freq_mhz": effective_freq_mhz,
        "drv_tran_count": drv_tran_total,
        "drv_cap_count": drv_cap_total,
        "drv_fanout_count": drv_fanout_total,
        "mpw_count": mpw_total,
        "cpc_count": cpc_total,
        "gnoise_count": gnoise_total,
        "drv_total_count": drv_tran_total + drv_cap_total + drv_fanout_total + mpw_total + cpc_total + gnoise_total,
        "histogram_labels": list(SLACK_HISTOGRAM_LABELS),
        "setup_histogram": setup_hist,
        "hold_histogram": hold_hist,
        "signoff_total": _dump_metric_map(signoff.total),
        "signoff_total_uniq": _dump_metric_map(signoff.total_uniq),
        "signoff_uniq_source": signoff.uniq_source,
        "signoff_units": dict(signoff.units),
    }


def evaluate_timing_spec(kpi: dict[str, Any], spec: TimingSpecInput | dict[str, Any] | None) -> dict[str, Any]:
    """Compare version Timing KPIs against block target spec and return structured PASS/WARN/FAIL status."""
    if not spec:
        s_wns = kpi.get("setup_wns_ps")
        h_wns = kpi.get("hold_wns_ps")
        drv = int(kpi.get("drv_total_count") or 0)
        if (s_wns is not None and s_wns < 0) or (h_wns is not None and h_wns < 0) or drv > 0:
            return {"status": "FAIL", "violations": [], "has_spec": False}
        return {"status": "PASS", "violations": [], "has_spec": False}

    sp = spec if isinstance(spec, TimingSpecInput) else TimingSpecInput.model_validate(spec)
    violations: list[dict[str, Any]] = []

    def _chk_min_ns(metric: str, actual_ps: float | None, limit_ps: float) -> None:
        if actual_ps is not None and actual_ps < limit_ps:
            violations.append({
                "metric": metric,
                "actual": round(actual_ps / 1000.0, 4),
                "limit": round(limit_ps / 1000.0, 4),
                "unit": "ns",
            })

    def _chk_max(metric: str, actual: int | None, limit: int, unit: str) -> None:
        if actual is not None and actual > limit:
            violations.append({"metric": metric, "actual": actual, "limit": limit, "unit": unit})

    _chk_min_ns("setup_wns_ns", kpi.get("setup_wns_ps"), sp.setup_wns_limit_ps)
    _chk_min_ns("setup_tns_ns", kpi.get("setup_tns_ps"), sp.setup_tns_limit_ps)
    _chk_max("setup_nvp", kpi.get("setup_nvp"), sp.setup_nvp_limit, "paths")
    _chk_min_ns("hold_wns_ns", kpi.get("hold_wns_ps"), sp.hold_wns_limit_ps)
    _chk_min_ns("hold_tns_ns", kpi.get("hold_tns_ps"), sp.hold_tns_limit_ps)
    _chk_max("hold_nvp", kpi.get("hold_nvp"), sp.hold_nvp_limit, "paths")
    _chk_max("drv_tran_count", kpi.get("drv_tran_count"), sp.max_tran_limit_count, "nets")
    _chk_max("drv_cap_count", kpi.get("drv_cap_count"), sp.max_cap_limit_count, "nets")
    _chk_max("drv_fanout_count", kpi.get("drv_fanout_count"), sp.max_fanout_limit_count, "nets")
    _chk_max("mpw_count", kpi.get("mpw_count"), sp.mpw_limit_count, "pins")
    if sp.target_freq_mhz is not None and kpi.get("effective_freq_mhz") is not None:
        if float(kpi["effective_freq_mhz"]) < sp.target_freq_mhz:
            violations.append({
                "metric": "effective_freq_mhz",
                "actual": kpi["effective_freq_mhz"],
                "limit": sp.target_freq_mhz,
                "unit": "MHz",
            })

    return {
        "status": "FAIL" if violations else "PASS",
        "violations": violations,
        "has_spec": True,
    }
