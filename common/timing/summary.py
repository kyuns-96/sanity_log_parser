"""QoR KPI aggregation, slack histogram bucketing, and target spec evaluation for Timing."""
from __future__ import annotations

from typing import Any, Sequence

from common.timing.models import (
    SLACK_HISTOGRAM_LABELS,
    TimingDrvSummary,
    TimingEndpointRow,
    TimingPathGroupQor,
    TimingSpecInput,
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


def aggregate_timing_kpis(
    qor_rows: Sequence[TimingPathGroupQor | dict[str, Any]],
    drv_rows: Sequence[TimingDrvSummary | dict[str, Any]] = (),
    endpoints: Sequence[TimingEndpointRow | dict[str, Any]] = (),
) -> dict[str, Any]:
    """Compute compact version-level Timing KPIs for Version Inventory, Trend Charts, and Spec Checks."""
    q_list = [r if isinstance(r, TimingPathGroupQor) else TimingPathGroupQor.model_validate(r) for r in qor_rows]
    d_list = [r if isinstance(r, TimingDrvSummary) else TimingDrvSummary.model_validate(r) for r in drv_rows]
    e_list = [r if isinstance(r, TimingEndpointRow) else TimingEndpointRow.model_validate(r) for r in endpoints]

    setup_rows = [r for r in q_list if r.check_type == "setup"]
    hold_rows = [r for r in q_list if r.check_type == "hold"]

    setup_wns = min((r.wns_ps for r in setup_rows), default=None)
    setup_tns = round(sum(r.tns_ps for r in setup_rows), 3) if setup_rows else None
    setup_nvp = sum(r.nvp for r in setup_rows) if setup_rows else 0

    hold_wns = min((r.wns_ps for r in hold_rows), default=None)
    hold_tns = round(sum(r.tns_ps for r in hold_rows), 3) if hold_rows else None
    hold_nvp = sum(r.nvp for r in hold_rows) if hold_rows else 0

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
            if ep.check_type == "setup":
                setup_hist[bi] += 1
            elif ep.check_type == "hold":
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

    scenarios = sorted({r.scenario for r in q_list} | {r.scenario for r in d_list})
    path_groups = sorted({r.path_group for r in q_list})
    drv_tran_total = sum(d.max_tran_count for d in d_list)
    drv_cap_total = sum(d.max_cap_count for d in d_list)
    drv_fanout_total = sum(d.max_fanout_count for d in d_list)
    mpw_total = sum(d.mpw_count for d in d_list)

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
        "drv_total_count": drv_tran_total + drv_cap_total + drv_fanout_total + mpw_total,
        "histogram_labels": list(SLACK_HISTOGRAM_LABELS),
        "setup_histogram": setup_hist,
        "hold_histogram": hold_hist,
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
