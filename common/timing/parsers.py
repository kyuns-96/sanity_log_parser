"""Tool-agnostic canonical CSV/JSONL and native PrimeTime / Tempus / Innovus STA parsers.

Runs on the VWP client/bridge (never on the resource-constrained OA server) to convert
raw STA reports or canonical exports into validated Tier 1 QoR + Tier 2/3 `DATIM1` inputs.
"""
from __future__ import annotations

import csv
import gzip
import io
import json
import re
from typing import Any

from common.area_power.errors import DomainError
from common.floorplan._rust_accel import get_rust_accel
from common.timing.models import (
    ALLOWED_CHECK_TYPES,
    TimingDrvSummary,
    TimingEndpointRow,
    TimingPathGroupQor,
    TimingPathStage,
    TimingPathTrace,
)
from common.timing.summary import bucket_slack_ps


def _maybe_gunzip(data: bytes, max_bytes: int = 128 * 1024 * 1024) -> bytes:
    if not data.startswith(b"\x1f\x8b"):
        if len(data) > max_bytes:
            raise DomainError("Timing input exceeds size limit.", code="file_too_large", status_code=413)
        return data
    out = bytearray()
    with gzip.GzipFile(fileobj=io.BytesIO(data), mode="rb") as gz:
        while True:
            chunk = gz.read(min(65536, max_bytes - len(out) + 1))
            if not chunk:
                break
            out.extend(chunk)
            if len(out) > max_bytes:
                raise DomainError("Decompressed timing input exceeds size limit.", code="file_too_large", status_code=413)
    return bytes(out)


def _to_ps(value: float, unit: str) -> float:
    return round(value * 1000.0, 3) if unit == "ns" else round(value, 3)


def _parse_float(raw: Any, default: float = 0.0) -> float:
    if raw is None or str(raw).strip() in ("", "-", "N/A", "na", "null", "None"):
        return default
    return float(str(raw).strip())


def _parse_opt_float(raw: Any) -> float | None:
    if raw is None or str(raw).strip() in ("", "-", "N/A", "na", "null", "None"):
        return None
    return float(str(raw).strip())


def _parse_int(raw: Any, default: int = 0) -> int:
    if raw is None or str(raw).strip() in ("", "-", "N/A", "na", "null", "None"):
        return default
    return int(round(float(str(raw).strip())))


def _norm_check_type(raw: str) -> str:
    v = (raw or "setup").strip().lower()
    aliases = {
        "max": "setup",
        "min": "hold",
        "late": "setup",
        "early": "hold",
        "max_transition": "drv_tran",
        "max_tran": "drv_tran",
        "max_capacitance": "drv_cap",
        "max_cap": "drv_cap",
        "max_fanout": "drv_fanout",
        "min_pulse_width": "mpw",
    }
    mapped = aliases.get(v, v)
    return mapped if mapped in ALLOWED_CHECK_TYPES else "setup"


def parse_qor_csv(data: bytes, *, default_unit: str = "ps") -> tuple[list[TimingPathGroupQor], list[TimingDrvSummary]]:
    """Parse canonical `timing_qor.csv` into QoR & optional DRV summary rows."""
    raw = _maybe_gunzip(data).decode("utf-8-sig")
    reader = csv.DictReader(io.StringIO(raw, newline=""))
    if not reader.fieldnames:
        raise DomainError("Empty timing QoR CSV.", code="invalid_timing_input", status_code=422)
    qor_rows: list[TimingPathGroupQor] = []
    drv_by_sc: dict[str, TimingDrvSummary] = {}

    for row in reader:
        norm = {str(k).strip().lower(): (v.strip() if isinstance(v, str) else v) for k, v in row.items() if k}
        scenario = norm.get("scenario") or norm.get("view") or norm.get("corner") or "default"
        unit = (norm.get("unit") or norm.get("time_unit") or default_unit).lower()
        ct = _norm_check_type(norm.get("check_type") or norm.get("type") or "setup")
        if ct in ("drv_tran", "drv_cap", "drv_fanout", "mpw"):
            drv = drv_by_sc.get(scenario) or TimingDrvSummary(scenario=scenario)
            cnt = _parse_int(norm.get("nvp") or norm.get("count") or norm.get("violations"), 0)
            worst = _parse_opt_float(norm.get("wns_ps") or norm.get("wns") or norm.get("worst"))
            if ct == "drv_tran":
                drv.max_tran_count += cnt
                if worst is not None:
                    drv.max_tran_worst_ps = _to_ps(worst, unit)
            elif ct == "drv_cap":
                drv.max_cap_count += cnt
                if worst is not None:
                    drv.max_cap_worst_ff = worst
            elif ct == "drv_fanout":
                drv.max_fanout_count += cnt
                if worst is not None:
                    drv.max_fanout_worst = int(round(worst))
            elif ct == "mpw":
                drv.mpw_count += cnt
                if worst is not None:
                    drv.mpw_worst_ps = _to_ps(worst, unit)
            drv_by_sc[scenario] = drv
            continue

        wns_raw = _parse_float(norm.get("wns_ps") if "wns_ps" in norm else norm.get("wns"), 0.0)
        tns_raw = _parse_float(norm.get("tns_ps") if "tns_ps" in norm else norm.get("tns"), 0.0)
        tp_raw = _parse_opt_float(norm.get("target_period_ps") if "target_period_ps" in norm else norm.get("period"))
        use_unit = "ps" if "wns_ps" in norm else unit
        tp_unit = "ps" if "target_period_ps" in norm else unit
        qor_rows.append(
            TimingPathGroupQor(
                scenario=scenario,
                mode=norm.get("mode") or None,
                corner=norm.get("corner") or None,
                check_type=ct,  # type: ignore[arg-type]
                path_group=norm.get("path_group") or norm.get("group") or "ALL",
                clock_name=norm.get("clock") or norm.get("clock_name") or None,
                target_period_ps=_to_ps(tp_raw, tp_unit) if tp_raw is not None and tp_raw > 0 else None,
                wns_ps=_to_ps(wns_raw, use_unit),
                tns_ps=_to_ps(tns_raw, use_unit),
                nvp=_parse_int(norm.get("nvp") or norm.get("violating_paths") or norm.get("count"), 0),
                total_endpoints=_parse_int(norm["total_endpoints"], 0) if norm.get("total_endpoints") else None,
            )
        )
    return qor_rows, list(drv_by_sc.values())


def parse_endpoints_csv(data: bytes, *, default_unit: str = "ps", max_rows: int = 200_000) -> list[TimingEndpointRow]:
    """Parse canonical `timing_endpoints.csv[.gz]` into Tier 2 endpoint rows."""
    eff_max_rows = max(0, int(max_rows))
    rs_mod = get_rust_accel()
    if rs_mod is not None and hasattr(rs_mod, "parse_timing_endpoints_csv_rs"):
        try:
            raw_rows = rs_mod.parse_timing_endpoints_csv_rs(data, default_unit, eff_max_rows)
        except ValueError as exc:
            msg = str(exc)
            if "size limit" in msg.lower():
                raise DomainError(msg, code="file_too_large", status_code=413) from exc
            raise DomainError(msg, code="invalid_timing_input", status_code=422) from exc
        return [
            TimingEndpointRow.model_construct(
                scenario=str(r[0])[:200] or "default",
                check_type=r[1] if r[1] in ALLOWED_CHECK_TYPES else "setup",
                path_group=str(r[2])[:160] or "reg2reg",
                startpoint=str(r[3])[:1024] or "(input)",
                endpoint=str(r[4])[:1024],
                launch_clock=str(r[5])[:160],
                capture_clock=str(r[6])[:160],
                slack_ps=float(r[7]),
                arrival_ps=float(r[8]),
                required_ps=float(r[9]),
                cell_delay_ps=float(r[10]),
                net_delay_ps=float(r[11]),
                skew_ps=float(r[12]),
                uncertainty_ps=float(r[13]),
                crpr_ps=float(r[14]),
                logic_depth=min(65535, max(0, int(r[15]))),
            )
            for r in raw_rows
        ]

    raw = _maybe_gunzip(data).decode("utf-8-sig")
    reader = csv.DictReader(io.StringIO(raw, newline=""))
    if not reader.fieldnames:
        raise DomainError("Empty timing endpoints CSV.", code="invalid_timing_input", status_code=422)
    out: list[TimingEndpointRow] = []
    for row in reader:
        if len(out) >= max_rows:
            break
        norm = {str(k).strip().lower(): (v.strip() if isinstance(v, str) else v) for k, v in row.items() if k}
        ep = norm.get("endpoint") or norm.get("end_pin") or norm.get("to")
        sp = norm.get("startpoint") or norm.get("start_pin") or norm.get("from") or "(input)"
        if not ep:
            continue
        unit = "ps" if "slack_ps" in norm else (norm.get("unit") or default_unit).lower()
        out.append(
            TimingEndpointRow(
                scenario=norm.get("scenario") or norm.get("view") or "default",
                check_type=_norm_check_type(norm.get("check_type") or norm.get("type") or "setup"),  # type: ignore[arg-type]
                path_group=norm.get("path_group") or norm.get("group") or "reg2reg",
                startpoint=sp,
                endpoint=ep,
                launch_clock=norm.get("launch_clock") or norm.get("start_clock") or "",
                capture_clock=norm.get("capture_clock") or norm.get("end_clock") or "",
                slack_ps=_to_ps(_parse_float(norm.get("slack_ps") if "slack_ps" in norm else norm.get("slack"), 0.0), unit),
                arrival_ps=_to_ps(_parse_float(norm.get("arrival_ps") if "arrival_ps" in norm else norm.get("arrival"), 0.0), unit),
                required_ps=_to_ps(_parse_float(norm.get("required_ps") if "required_ps" in norm else norm.get("required"), 0.0), unit),
                cell_delay_ps=_to_ps(_parse_float(norm.get("cell_delay_ps") if "cell_delay_ps" in norm else norm.get("cell_delay"), 0.0), unit),
                net_delay_ps=_to_ps(_parse_float(norm.get("net_delay_ps") if "net_delay_ps" in norm else norm.get("net_delay"), 0.0), unit),
                skew_ps=_to_ps(_parse_float(norm.get("skew_ps") if "skew_ps" in norm else norm.get("skew"), 0.0), unit),
                uncertainty_ps=_to_ps(_parse_float(norm.get("uncertainty_ps") if "uncertainty_ps" in norm else norm.get("uncertainty"), 0.0), unit),
                crpr_ps=_to_ps(_parse_float(norm.get("crpr_ps") if "crpr_ps" in norm else norm.get("crpr"), 0.0), unit),
                logic_depth=_parse_int(norm.get("logic_depth") or norm.get("stages") or norm.get("levels"), 0),
            )
        )
    return out


def parse_paths_jsonl(data: bytes, *, max_traces: int = 2000) -> list[TimingPathTrace]:
    """Parse canonical `timing_paths.jsonl[.gz]` into Tier 3 detailed path traces."""
    raw = _maybe_gunzip(data).decode("utf-8-sig")
    traces: list[TimingPathTrace] = []
    for line in raw.splitlines():
        s = line.strip()
        if not s:
            continue
        if len(traces) >= max_traces:
            break
        obj = json.loads(s)
        traces.append(TimingPathTrace.model_validate(obj))
    return traces


# ── Native PrimeTime / Tempus / Innovus Text Report Parsers ──────────────────

_RE_QOR_SCENARIO = re.compile(r"^\s*Scenario\s+'([^']+)'", re.IGNORECASE)
_RE_QOR_GROUP = re.compile(r"^\s*Timing Path Group\s+'([^']+)'", re.IGNORECASE)
_RE_QOR_CRIT_SLACK = re.compile(r"Critical Path Slack\s*:\s*([+-]?[0-9.]+)", re.IGNORECASE)
_RE_QOR_TNS = re.compile(r"Total Negative Slack\s*:\s*([+-]?[0-9.]+)", re.IGNORECASE)
_RE_QOR_NVP = re.compile(r"No\. of Violating Paths\s*:\s*(\d+)", re.IGNORECASE)
_RE_QOR_HOLD_WNS = re.compile(r"Worst Hold Violation\s*:\s*([+-]?[0-9.]+)", re.IGNORECASE)
_RE_QOR_HOLD_TNS = re.compile(r"Total Hold Violation\s*:\s*([+-]?[0-9.]+)", re.IGNORECASE)
_RE_QOR_HOLD_NVP = re.compile(r"No\. of Hold Violations\s*:\s*(\d+)", re.IGNORECASE)
_RE_DRV_TRAN = re.compile(r"Max Trans Violations\s*:\s*(\d+)", re.IGNORECASE)
_RE_DRV_CAP = re.compile(r"Max Cap Violations\s*:\s*(\d+)", re.IGNORECASE)
_RE_DRV_FANOUT = re.compile(r"Max Fanout Violations\s*:\s*(\d+)", re.IGNORECASE)


def parse_native_report_qor(
    text: str,
    *,
    scenario: str = "default",
    time_unit: str = "ns",
) -> tuple[list[TimingPathGroupQor], list[TimingDrvSummary]]:
    """Parse standard PrimeTime / ICC2 / Tempus `report_qor` output into canonical QoR & DRV rows."""
    qor_rows: list[TimingPathGroupQor] = []
    drv_by_sc: dict[str, TimingDrvSummary] = {}

    cur_sc = scenario
    cur_group: str | None = None
    cur_setup: dict[str, float | int] = {}
    cur_hold: dict[str, float | int] = {}

    def _flush_group() -> None:
        nonlocal cur_group, cur_setup, cur_hold
        if cur_group is None:
            return
        if cur_setup:
            qor_rows.append(
                TimingPathGroupQor(
                    scenario=cur_sc,
                    check_type="setup",
                    path_group=cur_group,
                    wns_ps=_to_ps(float(cur_setup.get("wns", 0.0)), time_unit),
                    tns_ps=_to_ps(float(cur_setup.get("tns", 0.0)), time_unit),
                    nvp=int(cur_setup.get("nvp", 0)),
                )
            )
        if cur_hold:
            qor_rows.append(
                TimingPathGroupQor(
                    scenario=cur_sc,
                    check_type="hold",
                    path_group=cur_group,
                    wns_ps=_to_ps(float(cur_hold.get("wns", 0.0)), time_unit),
                    tns_ps=_to_ps(float(cur_hold.get("tns", 0.0)), time_unit),
                    nvp=int(cur_hold.get("nvp", 0)),
                )
            )
        cur_group = None
        cur_setup = {}
        cur_hold = {}

    for line in text.splitlines():
        m = _RE_QOR_SCENARIO.search(line)
        if m:
            _flush_group()
            cur_sc = m.group(1).strip()
            continue
        m = _RE_QOR_GROUP.search(line)
        if m:
            _flush_group()
            cur_group = m.group(1).strip()
            continue
        if cur_group is not None:
            if (m := _RE_QOR_CRIT_SLACK.search(line)):
                cur_setup["wns"] = float(m.group(1))
            elif (m := _RE_QOR_TNS.search(line)):
                cur_setup["tns"] = float(m.group(1))
            elif (m := _RE_QOR_NVP.search(line)):
                cur_setup["nvp"] = int(m.group(1))
            elif (m := _RE_QOR_HOLD_WNS.search(line)):
                cur_hold["wns"] = float(m.group(1))
            elif (m := _RE_QOR_HOLD_TNS.search(line)):
                cur_hold["tns"] = float(m.group(1))
            elif (m := _RE_QOR_HOLD_NVP.search(line)):
                cur_hold["nvp"] = int(m.group(1))
        if (m := _RE_DRV_TRAN.search(line)):
            drv = drv_by_sc.setdefault(cur_sc, TimingDrvSummary(scenario=cur_sc))
            drv.max_tran_count = int(m.group(1))
        elif (m := _RE_DRV_CAP.search(line)):
            drv = drv_by_sc.setdefault(cur_sc, TimingDrvSummary(scenario=cur_sc))
            drv.max_cap_count = int(m.group(1))
        elif (m := _RE_DRV_FANOUT.search(line)):
            drv = drv_by_sc.setdefault(cur_sc, TimingDrvSummary(scenario=cur_sc))
            drv.max_fanout_count = int(m.group(1))

    _flush_group()
    return qor_rows, list(drv_by_sc.values())


_RE_PT_START = re.compile(r"^\s*Startpoint:\s*(\S+)(?:.*clocked by\s+([^\)\s]+))?", re.IGNORECASE)
_RE_PT_END = re.compile(r"^\s*Endpoint:\s*(\S+)(?:.*clocked by\s+([^\)\s]+))?", re.IGNORECASE)
_RE_PT_SCENARIO = re.compile(r"^\s*Scenario:\s*(\S+)", re.IGNORECASE)
_RE_PT_GROUP = re.compile(r"^\s*Path Group:\s*(\S+)", re.IGNORECASE)
_RE_PT_TYPE = re.compile(r"^\s*Path Type:\s*(\S+)", re.IGNORECASE)
_RE_PT_ARRIVAL = re.compile(r"^\s*data arrival time\s+([+-]?[0-9.]+)", re.IGNORECASE)
_RE_PT_REQUIRED = re.compile(r"^\s*data required time\s+([+-]?[0-9.]+)", re.IGNORECASE)
_RE_PT_SLACK = re.compile(r"^\s*slack\s+\((?:VIOLATED|MET)[^)]*\)\s+([+-]?[0-9.]+)", re.IGNORECASE)
_RE_PT_UNCERT = re.compile(r"^\s*clock uncertainty\s+([+-]?[0-9.]+)", re.IGNORECASE)
_RE_PT_CRPR = re.compile(r"^\s*clock reconvergence pessimism\s+([+-]?[0-9.]+)", re.IGNORECASE)
_RE_PT_STAGE = re.compile(
    r"^\s*([A-Za-z0-9_$/.\[\]-]+)\s+\(([^)]+)\)\s+(?:([0-9.]+)\s+)?([+-]?[0-9.]+)\s+([+-]?[0-9.]+)\s*([rfRF])?"
)


def parse_native_report_timing(
    text: str,
    *,
    scenario: str = "default",
    time_unit: str = "ns",
    max_traces: int = 500,
) -> tuple[list[TimingEndpointRow], list[TimingPathTrace]]:
    """Parse standard PrimeTime / ICC2 / Tempus `report_timing` output into Endpoints + Top-N Traces."""
    eff_max_traces = max(0, int(max_traces))
    rs_mod = get_rust_accel()
    if rs_mod is not None and hasattr(rs_mod, "parse_native_report_timing_rs"):
        rs_eps, rs_trs = rs_mod.parse_native_report_timing_rs(text, scenario, time_unit, eff_max_traces)
        endpoints_rs = [
            TimingEndpointRow.model_construct(
                scenario=str(r[0])[:200] or "default",
                check_type=r[1] if r[1] in ALLOWED_CHECK_TYPES else "setup",
                path_group=str(r[2])[:160] or "reg2reg",
                startpoint=str(r[3])[:1024] or "(input)",
                endpoint=str(r[4])[:1024],
                launch_clock=str(r[5])[:160],
                capture_clock=str(r[6])[:160],
                slack_ps=float(r[7]),
                arrival_ps=float(r[8]),
                required_ps=float(r[9]),
                cell_delay_ps=float(r[10]),
                net_delay_ps=float(r[11]),
                skew_ps=float(r[12]),
                uncertainty_ps=float(r[13]),
                crpr_ps=float(r[14]),
                logic_depth=min(65535, max(0, int(r[15]))),
            )
            for r in rs_eps
        ]
        traces_rs = [
            TimingPathTrace.model_construct(
                endpoint_index=int(ep_i),
                stages=[
                    TimingPathStage.model_construct(
                        pin=str(st[0])[:1024],
                        cell_ref=str(st[1])[:200],
                        cell_delay_ps=float(st[2]),
                        net_delay_ps=float(st[3]),
                        arrival_ps=float(st[4]),
                        tran_ps=float(st[5]),
                        cap_ff=float(st[6]),
                        fanout=min(65535, max(0, int(st[7]))),
                        is_clock_path=bool(st[8]),
                        is_rising=bool(st[9]),
                        x_um=float(st[10]) if st[10] is not None else None,
                        y_um=float(st[11]) if st[11] is not None else None,
                    )
                    for st in stages[:4096]
                ],
            )
            for ep_i, stages in rs_trs
        ]
        return endpoints_rs, traces_rs

    endpoints: list[TimingEndpointRow] = []
    traces: list[TimingPathTrace] = []

    cur: dict[str, Any] | None = None
    cur_stages: list[TimingPathStage] = []
    in_data = False

    def _finish() -> None:
        nonlocal cur, cur_stages, in_data
        if cur is None or not cur.get("endpoint") or "slack_ps" not in cur:
            cur = None
            cur_stages = []
            in_data = False
            return
        cell_sum = round(sum(s.cell_delay_ps for s in cur_stages if not s.is_clock_path), 3)
        net_sum = round(sum(s.net_delay_ps for s in cur_stages if not s.is_clock_path), 3)
        depth = sum(1 for s in cur_stages if not s.is_clock_path and s.cell_ref)
        ep_idx = len(endpoints)
        endpoints.append(
            TimingEndpointRow(
                scenario=cur.get("scenario") or scenario,
                check_type=_norm_check_type(cur.get("check_type") or "setup"),  # type: ignore[arg-type]
                path_group=cur.get("path_group") or "reg2reg",
                startpoint=cur.get("startpoint") or "(input)",
                endpoint=cur["endpoint"],
                launch_clock=cur.get("launch_clock") or "",
                capture_clock=cur.get("capture_clock") or "",
                slack_ps=cur["slack_ps"],
                arrival_ps=cur.get("arrival_ps", 0.0),
                required_ps=cur.get("required_ps", 0.0),
                cell_delay_ps=cell_sum,
                net_delay_ps=net_sum,
                uncertainty_ps=cur.get("uncertainty_ps", 0.0),
                crpr_ps=cur.get("crpr_ps", 0.0),
                logic_depth=depth,
            )
        )
        if cur_stages and len(traces) < max_traces:
            traces.append(TimingPathTrace(endpoint_index=ep_idx, stages=list(cur_stages)))
        cur = None
        cur_stages = []
        in_data = False

    for line in text.splitlines():
        if (m := _RE_PT_START.match(line)):
            _finish()
            cur = {
                "scenario": scenario,
                "startpoint": m.group(1).strip(),
                "launch_clock": (m.group(2) or "").strip(),
            }
            cur_stages = []
            in_data = False
            continue
        if cur is None:
            continue
        if (m := _RE_PT_END.match(line)):
            cur["endpoint"] = m.group(1).strip()
            cur["capture_clock"] = (m.group(2) or "").strip()
        elif (m := _RE_PT_SCENARIO.match(line)):
            cur["scenario"] = m.group(1).strip()
        elif (m := _RE_PT_GROUP.match(line)):
            cur["path_group"] = m.group(1).strip()
        elif (m := _RE_PT_TYPE.match(line)):
            cur["check_type"] = m.group(1).strip()
        elif (m := _RE_PT_UNCERT.match(line)):
            cur["uncertainty_ps"] = _to_ps(float(m.group(1)), time_unit)
        elif (m := _RE_PT_CRPR.match(line)):
            cur["crpr_ps"] = _to_ps(float(m.group(1)), time_unit)
        elif (m := _RE_PT_ARRIVAL.match(line)):
            cur["arrival_ps"] = _to_ps(float(m.group(1)), time_unit)
            in_data = False
        elif (m := _RE_PT_REQUIRED.match(line)):
            cur["required_ps"] = _to_ps(float(m.group(1)), time_unit)
        elif (m := _RE_PT_SLACK.match(line)):
            cur["slack_ps"] = _to_ps(float(m.group(1)), time_unit)
            _finish()
        elif "Point" in line and "Incr" in line and "Path" in line:
            in_data = True
        elif in_data and (m := _RE_PT_STAGE.match(line)):
            pin = m.group(1).strip()
            ref_raw = m.group(2).strip()
            tran_v = _to_ps(float(m.group(3)), time_unit) if m.group(3) else 0.0
            incr_ps = _to_ps(float(m.group(4)), time_unit)
            arr_ps = _to_ps(float(m.group(5)), time_unit)
            edge = (m.group(6) or "r").lower()
            is_net = ref_raw.lower() == "net"
            cur_stages.append(
                TimingPathStage(
                    pin=pin,
                    cell_ref="" if is_net else ref_raw,
                    cell_delay_ps=0.0 if is_net else incr_ps,
                    net_delay_ps=incr_ps if is_net else 0.0,
                    arrival_ps=arr_ps,
                    tran_ps=max(0.0, tran_v),
                    is_clock_path=False,
                    is_rising=(edge != "f"),
                )
            )
    _finish()
    return endpoints, traces


def build_qor_from_endpoints(endpoints: list[TimingEndpointRow]) -> list[TimingPathGroupQor]:
    """Synthesize QoR rows directly from an Endpoint list when only `report_timing` was provided."""
    grouped: dict[tuple[str, str, str], list[TimingEndpointRow]] = {}
    for ep in endpoints:
        grouped.setdefault((ep.scenario, ep.check_type, ep.path_group), []).append(ep)
    rows: list[TimingPathGroupQor] = []
    for (sc, ct, pg), eps in sorted(grouped.items()):
        wns = min(e.slack_ps for e in eps)
        tns = round(sum(e.slack_ps for e in eps if e.slack_ps < 0), 3)
        nvp = sum(1 for e in eps if e.slack_ps < 0)
        hist = [0, 0, 0, 0, 0, 0]
        for e in eps:
            bi = bucket_slack_ps(e.slack_ps)
            if bi is not None:
                hist[bi] += 1
        rows.append(
            TimingPathGroupQor(
                scenario=sc,
                check_type=ct,  # type: ignore[arg-type]
                path_group=pg,
                wns_ps=wns,
                tns_ps=tns,
                nvp=nvp,
                total_endpoints=len(eps),
                histogram=hist,
            )
        )
    return rows
