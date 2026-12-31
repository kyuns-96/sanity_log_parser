"""Tool-agnostic canonical CSV/JSONL and native PrimeTime / Tempus / Innovus STA parsers.

Runs on the VWP client/bridge (never on the resource-constrained OA server) to convert
raw STA reports or canonical exports into validated Tier 1 QoR + Tier 2/3 `DATIM1` inputs.
"""
from __future__ import annotations

from contextlib import contextmanager
import csv
import gzip
import io
import json
import os
import re
from typing import Any, Iterable, Iterator, Sequence
import zlib

from common.area_power.errors import DomainError
from common.floorplan._rust_accel import get_rust_accel
from common.timing.models import (
    ALLOWED_CHECK_TYPES,
    SIGNOFF_CATEGORY_DEFAULT_UNITS,
    SIGNOFF_CATEGORY_KEYS,
    SignoffCategoryKey,
    SignoffCellMetric,
    SignoffRow,
    SignoffSummaryTable,
    TimingDrvSummary,
    TimingEndpointRow,
    TimingPathGroupQor,
    TimingPathStage,
    TimingPathTrace,
    TimingViolatorPoint,
)
from common.timing.summary import (
    bucket_slack_ps,
    build_signoff_summary,
    normalize_signoff_category,
)


DEFAULT_MAX_STA_REPORT_BYTES = 8 * 1024 * 1024 * 1024  # 8 GiB streaming per-report ceiling


def _format_sta_size_limit_msg(is_gz: bool, max_bytes: int) -> str:
    prefix = "Decompressed" if is_gz else "Input"
    mib = max_bytes // (1024 * 1024)
    if mib > 0:
        return f"{prefix} STA report exceeds size limit ({mib} MiB)."
    return f"{prefix} STA report exceeds size limit ({max_bytes} bytes)."


class _BoundedRawStream(io.RawIOBase):
    def __init__(self, inner: Any, max_bytes: int, *, is_gz: bool) -> None:
        super().__init__()
        self._inner = inner
        self._max_bytes = max_bytes
        self._is_gz = is_gz
        self._read_bytes = 0

    def readable(self) -> bool:
        return True

    def read(self, size: int = -1) -> bytes:
        want = 65536 if size is None or size < 0 else max(1, min(size, 65536))
        cap = min(want, max(1, self._max_bytes - self._read_bytes + 1))
        try:
            chunk = self._inner.read(cap)
        except (OSError, EOFError, zlib.error) as exc:
            if self._is_gz:
                raise DomainError(f"gzip decode error: {exc}", code="invalid_timing_input", status_code=422) from exc
            raise DomainError(f"STA report read error: {exc}", code="invalid_timing_input", status_code=422) from exc
        if not chunk:
            return b""
        self._read_bytes += len(chunk)
        if self._read_bytes > self._max_bytes:
            raise DomainError(
                _format_sta_size_limit_msg(self._is_gz, self._max_bytes),
                code="file_too_large",
                status_code=413,
            )
        return chunk

    def readinto(self, b: Any) -> int:
        data = self.read(len(b))
        n = len(data)
        b[:n] = data
        return n


@contextmanager
def _open_sta_report_lines(
    source: bytes | bytearray | str | os.PathLike[str],
    *,
    max_bytes: int = DEFAULT_MAX_STA_REPORT_BYTES,
) -> Iterator[Iterator[str]]:
    raw_handle: Any = None
    gz_handle: Any = None
    text_handle: Any = None
    try:
        if isinstance(source, (bytes, bytearray)):
            raw_bytes = bytes(source)
            is_gz = len(raw_bytes) >= 2 and raw_bytes[0] == 0x1F and raw_bytes[1] == 0x8B
            if not is_gz and len(raw_bytes) > max_bytes:
                raise DomainError(
                    _format_sta_size_limit_msg(False, max_bytes),
                    code="file_too_large",
                    status_code=413,
                )
            raw_handle = io.BytesIO(raw_bytes)
        else:
            path_str = os.fspath(source)
            raw_handle = open(path_str, "rb")
            head = raw_handle.read(2)
            raw_handle.seek(0)
            is_gz = head == b"\x1f\x8b"
            if not is_gz:
                try:
                    file_size = os.fstat(raw_handle.fileno()).st_size
                except OSError:
                    file_size = -1
                if file_size > max_bytes:
                    raise DomainError(
                        _format_sta_size_limit_msg(False, max_bytes),
                        code="file_too_large",
                        status_code=413,
                    )
        inner: Any
        if is_gz:
            gz_handle = gzip.GzipFile(fileobj=raw_handle, mode="rb")
            inner = gz_handle
        else:
            inner = raw_handle
        bounded = _BoundedRawStream(inner, max_bytes, is_gz=is_gz)
        buf_reader = io.BufferedReader(bounded, buffer_size=65536)
        text_handle = io.TextIOWrapper(buf_reader, encoding="utf-8-sig", errors="replace", newline="\n")
        yield (line[:-2] if line.endswith("\r\n") else (line[:-1] if line.endswith("\n") else line) for line in text_handle)
    finally:
        if text_handle is not None:
            try:
                text_handle.close()
            except Exception:
                pass
        if gz_handle is not None:
            try:
                gz_handle.close()
            except Exception:
                pass
        if raw_handle is not None:
            try:
                raw_handle.close()
            except Exception:
                pass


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


def _to_canonical_metric(
    value: float,
    category: str,
    unit: str,
    *,
    cap_unit: str = "ff",
    volt_unit: str = "mv",
) -> float:
    u = (unit or "").strip().lower()
    if category == "max_cap":
        eff = u if u in ("ff", "pf") else cap_unit.lower()
        return round(value * 1000.0, 3) if eff == "pf" else round(value, 3)
    if category == "gnoise":
        eff = u if u in ("v", "mv") else volt_unit.lower()
        return round(value * 1000.0, 3) if eff == "v" else round(value, 3)
    return _to_ps(value, u)


def _parse_float(raw: Any, default: float = 0.0) -> float:
    if raw is None or str(raw).strip() in ("", "-", "—", "N/A", "na", "null", "None"):
        return default
    return float(str(raw).strip().replace(",", ""))


def _parse_opt_float(raw: Any) -> float | None:
    if raw is None or str(raw).strip() in ("", "-", "—", "N/A", "na", "null", "None"):
        return None
    return float(str(raw).strip().replace(",", ""))


def _parse_int(raw: Any, default: int = 0) -> int:
    if raw is None or str(raw).strip() in ("", "-", "—", "N/A", "na", "null", "None"):
        return default
    return int(round(float(str(raw).strip().replace(",", ""))))


def _parse_opt_int(raw: Any) -> int | None:
    if raw is None or str(raw).strip() in ("", "-", "—", "N/A", "na", "null", "None"):
        return None
    return int(round(float(str(raw).strip().replace(",", ""))))


def _norm_check_type(raw: str) -> str:
    v = re.sub(r"\s+", " ", (raw or "setup").strip().lower())
    aliases = {
        "max": "setup",
        "min": "hold",
        "late": "setup",
        "early": "hold",
        "setup(io)": "setup_io",
        "setup-io": "setup_io",
        "setup io": "setup_io",
        "setup(r2r)": "setup_r2r",
        "setup-r2r": "setup_r2r",
        "setup r2r": "setup_r2r",
        "hold(io)": "hold_io",
        "hold-io": "hold_io",
        "hold io": "hold_io",
        "hold(r2r)": "hold_r2r",
        "hold-r2r": "hold_r2r",
        "hold r2r": "hold_r2r",
        "clock_mttv": "clk_mttv",
        "clk_max_tran": "clk_mttv",
        "clock_max_tran": "clk_mttv",
        "data_max_tran": "data_mttv",
        "max_transition": "drv_tran",
        "max_tran": "drv_tran",
        "max_capacitance": "drv_cap",
        "max_fanout": "drv_fanout",
        "min_pulse_width": "min_pulse",
        "min-pulse": "min_pulse",
        "min pulse": "min_pulse",
        "min_pw": "min_pulse",
        "pulse_width": "min_pulse",
        "clock_pulse_check": "cpc",
        "clock_period_check": "cpc",
        "min_period": "cpc",
        "glitch": "gnoise",
        "glitch_noise": "gnoise",
        "noise": "gnoise",
        "si_noise": "gnoise",
    }
    mapped = aliases.get(v, v)
    return mapped if mapped in ALLOWED_CHECK_TYPES else "setup"


_SIGNOFF_EXTENDED_CATS = frozenset({"clk_mttv", "data_mttv", "max_cap", "cpc", "gnoise", "min_pulse"})
_RE_WIDE_COL = re.compile(
    r"^(?P<cat>.+?)[\s_./:-]+(?P<metric>wns|tns|nvp)(?:_(?:ps|ns|ff|pf|mv|v))?(?:\s*\((?P<unit>ps|ns|ff|pf|mv|v)\))?$",
    re.IGNORECASE,
)
_RE_HDR_UNIT = re.compile(r"\(\s*(ps|ns|ff|pf|mv|v)\s*\)", re.IGNORECASE)
_RE_TOTAL_ROW = re.compile(r"^(?:total|sum|total\s*\(\s*sum\s*\)|total_sum)$", re.IGNORECASE)
_RE_TOTAL_UNIQ_ROW = re.compile(
    r"^(?:total\s*\(\s*uniq(?:ue|uify)?\s*\)|total[\s_-]+uniq(?:ue|uify)?|uniq(?:ue|uify)?)$",
    re.IGNORECASE,
)


def _split_csv_lines_and_meta(raw: str) -> tuple[dict[str, str], list[str], str]:
    meta_kv: dict[str, str] = {}
    body_lines: list[str] = []
    for line in raw.splitlines():
        s = line.strip()
        if not s:
            continue
        if s.startswith("#"):
            for tok in s[1:].split():
                if "=" in tok:
                    k, v = tok.split("=", 1)
                    meta_kv[k.strip().lower()] = v.strip()
            continue
        body_lines.append(line)
    delimiter = "\t" if (body_lines and "\t" in body_lines[0]) else ","
    return meta_kv, body_lines, delimiter


def _parse_wide_signoff_headers(
    header_rows: list[list[str]],
) -> tuple[int, dict[str, int], list[tuple[int, SignoffCategoryKey, str, str | None]]]:
    """Resolve either a 2-row grouped header or a 1-row wide header into column specs.

    Returns `(data_start_row_idx, id_cols, metric_cols)` where `metric_cols` holds
    `(col_idx, category_key, metric_name['wns'|'tns'|'nvp'], explicit_unit_or_none)`.
    """
    if not header_rows:
        return 0, {}, []
    row0 = [c.strip() for c in header_rows[0]]
    row1 = [c.strip() for c in header_rows[1]] if len(header_rows) >= 2 else []

    # Check 2-row grouped header: row1 has >= 3 cells in {wns, tns, nvp}
    sub_hits = sum(1 for c in row1 if c.lower() in ("wns", "tns", "nvp"))
    if sub_hits >= 3:
        id_cols: dict[str, int] = {}
        metric_cols: list[tuple[int, SignoffCategoryKey, str, str | None]] = []
        width = max(len(row0), len(row1))
        cur_cat: SignoffCategoryKey | None = None
        cur_unit: str | None = None
        for i in range(width):
            h0 = row0[i] if i < len(row0) else ""
            h1 = row1[i] if i < len(row1) else ""
            h0_low = h0.lower()
            h1_low = h1.lower()
            if h0:
                maybe_cat = normalize_signoff_category(h0)
                if maybe_cat is not None:
                    cur_cat = maybe_cat
                    um = _RE_HDR_UNIT.search(h0)
                    cur_unit = um.group(1).lower() if um else None
                elif h1_low not in ("wns", "tns", "nvp"):
                    cur_cat = None
                    cur_unit = None
            id_tok = h1_low or h0_low
            if id_tok in ("mode", "corner", "scenario", "view", "row_kind", "kind", "pvt", "rc", "unit", "time_unit"):
                id_cols[id_tok] = i
                continue
            if h1_low in ("wns", "tns", "nvp") and cur_cat is not None:
                um1 = _RE_HDR_UNIT.search(h1)
                metric_cols.append((i, cur_cat, h1_low, um1.group(1).lower() if um1 else cur_unit))
        if metric_cols:
            return 2, id_cols, metric_cols

    # Single-row wide header: e.g. mode, corner, setup(io)_wns, setup(io)_tns, setup(io)_nvp, ...
    id_cols = {}
    metric_cols = []
    for i, h0 in enumerate(row0):
        low = h0.lower()
        if low in ("mode", "corner", "scenario", "view", "row_kind", "kind", "pvt", "rc", "unit", "time_unit"):
            id_cols[low] = i
            continue
        m = _RE_WIDE_COL.match(h0)
        if not m:
            continue
        cat = normalize_signoff_category(m.group("cat"))
        if cat is None:
            continue
        metric = m.group("metric").lower()
        unit = m.group("unit").lower() if m.group("unit") else None
        if unit is None:
            um = _RE_HDR_UNIT.search(m.group("cat"))
            if um:
                unit = um.group(1).lower()
            elif low.endswith("_ps"):
                unit = "ps"
            elif low.endswith("_ns"):
                unit = "ns"
            elif low.endswith("_ff"):
                unit = "ff"
            elif low.endswith("_pf"):
                unit = "pf"
            elif low.endswith("_mv"):
                unit = "mv"
            elif low.endswith("_v"):
                unit = "v"
        metric_cols.append((i, cat, metric, unit))
    if metric_cols:
        return 1, id_cols, metric_cols
    return 0, {}, []


def is_wide_signoff_csv(data: bytes) -> bool:
    """Return True when CSV/TSV input matches the 9-category wide Signoff Summary layout."""
    try:
        raw = _maybe_gunzip(data).decode("utf-8-sig", errors="replace")
    except Exception:
        return False
    _, body_lines, delimiter = _split_csv_lines_and_meta(raw)
    if not body_lines:
        return False
    sample_rows = list(csv.reader(io.StringIO("\n".join(body_lines[:3]), newline=""), delimiter=delimiter))
    _, _, metric_cols = _parse_wide_signoff_headers(sample_rows)
    return len(metric_cols) >= 3


def parse_signoff_summary_csv(
    data: bytes,
    *,
    default_unit: str = "ps",
    default_cap_unit: str = "",
    default_volt_unit: str = "mV",
) -> SignoffSummaryTable:
    """Parse a wide 9-category Signoff Summary CSV/TSV (1-row or 2-row grouped headers, incl. Total & Total(uniq))."""
    raw = _maybe_gunzip(data).decode("utf-8-sig")
    meta_kv, body_lines, delimiter = _split_csv_lines_and_meta(raw)
    if not body_lines:
        raise DomainError("Empty timing signoff summary CSV.", code="invalid_timing_input", status_code=422)

    all_rows = list(csv.reader(io.StringIO("\n".join(body_lines), newline=""), delimiter=delimiter))
    start_idx, id_cols, metric_cols = _parse_wide_signoff_headers(all_rows[:2])
    if not metric_cols:
        raise DomainError(
            "Signoff summary CSV must contain category WNS/TNS/NVP columns (e.g. setup(io), setup(r2r), hold(io), hold(r2r), clk_mttv, data_mttv, max_cap, cpc, gnoise, min_pulse).",
            code="invalid_timing_input",
            status_code=422,
        )

    eff_time_unit = (meta_kv.get("time_unit") or default_unit or "ps").lower()
    eff_cap_unit = (meta_kv.get("cap_unit") or default_cap_unit or ("pf" if eff_time_unit == "ns" else "ff")).lower()
    eff_volt_unit = (meta_kv.get("volt_unit") or default_volt_unit or "mv").lower()

    signoff_rows: list[SignoffRow] = []
    explicit_total: dict[SignoffCategoryKey, SignoffCellMetric] = {}
    explicit_total_uniq: dict[SignoffCategoryKey, SignoffCellMetric] = {}

    for raw_row in all_rows[start_idx:]:
        if not raw_row or all(not c.strip() for c in raw_row):
            continue

        def _col(name: str) -> str:
            idx = id_cols.get(name)
            return raw_row[idx].strip() if (idx is not None and idx < len(raw_row)) else ""

        mode_raw = _col("mode")
        corner_raw = _col("corner")
        sc_raw = _col("scenario") or _col("view")
        row_kind = _col("row_kind") or _col("kind")
        row_unit = (_col("unit") or _col("time_unit") or eff_time_unit).lower()

        # Detect Total / Total(uniq) footer rows
        rk_low = row_kind.lower()
        tag_probe = mode_raw or sc_raw or corner_raw
        is_uniq_row = rk_low in ("total_uniq", "uniq", "unique") or bool(_RE_TOTAL_UNIQ_ROW.match(tag_probe)) or bool(_RE_TOTAL_UNIQ_ROW.match(corner_raw))
        is_total_row = (not is_uniq_row) and (
            rk_low in ("total", "sum")
            or (
                bool(_RE_TOTAL_ROW.match(tag_probe))
                and (not corner_raw or corner_raw in ("-", "—") or bool(_RE_TOTAL_ROW.match(corner_raw)))
            )
        )

        # Build per-category cells for this row
        row_metrics: dict[SignoffCategoryKey, dict[str, Any]] = {}
        for col_i, cat, metric_name, col_unit in metric_cols:
            if col_i >= len(raw_row):
                continue
            cell_raw = raw_row[col_i].strip()
            if not cell_raw or cell_raw in ("-", "—", "N/A", "na", "null", "None"):
                continue
            slot = row_metrics.setdefault(cat, {})
            if metric_name == "nvp":
                nv = _parse_opt_int(cell_raw)
                if nv is not None:
                    slot["nvp"] = max(0, nv)
            else:
                fv = _parse_opt_float(cell_raw)
                if fv is not None:
                    use_u = col_unit or row_unit
                    slot[metric_name] = _to_canonical_metric(
                        fv,
                        cat,
                        use_u,
                        cap_unit=eff_cap_unit,
                        volt_unit=eff_volt_unit,
                    )

        validated_cells: dict[SignoffCategoryKey, SignoffCellMetric] = {
            cat: SignoffCellMetric(**vals) for cat, vals in row_metrics.items() if vals
        }
        if not validated_cells:
            continue

        if is_uniq_row:
            explicit_total_uniq.update(validated_cells)
            continue
        if is_total_row:
            explicit_total.update(validated_cells)
            continue

        if mode_raw and corner_raw:
            mode, corner = mode_raw, corner_raw
            scenario = sc_raw or f"{mode}__{corner}"
            _, _, pvt_i, rc_i = infer_mode_corner_from_scenario(scenario)
        elif sc_raw:
            scenario = sc_raw
            inf_m, inf_c, pvt_i, rc_i = infer_mode_corner_from_scenario(scenario)
            mode = mode_raw or inf_m
            corner = corner_raw or inf_c
        else:
            mode = mode_raw or "default"
            corner = corner_raw or "default"
            scenario = f"{mode}__{corner}"
            _, _, pvt_i, rc_i = infer_mode_corner_from_scenario(scenario)

        signoff_rows.append(
            SignoffRow(
                scenario=scenario,
                mode=mode,
                corner=corner,
                pvt=_col("pvt") or pvt_i or None,
                rc=_col("rc") or rc_i or None,
                metrics=validated_cells,
            )
        )

    if not signoff_rows and not explicit_total and not explicit_total_uniq:
        raise DomainError("No valid rows found in signoff summary CSV.", code="invalid_timing_input", status_code=422)

    tbl = SignoffSummaryTable(
        rows=signoff_rows,
        total=explicit_total,
        total_uniq=explicit_total_uniq,
        uniq_source="explicit" if explicit_total_uniq else "unavailable",
        units={k: SIGNOFF_CATEGORY_DEFAULT_UNITS[k] for k in SIGNOFF_CATEGORY_KEYS},
    )
    return build_signoff_summary(explicit_signoff=tbl)


def parse_violators_tsv(
    data: bytes,
    *,
    default_scenario: str = "default",
    default_time_unit: str = "ns",
    default_cap_unit: str = "pF",
    default_volt_unit: str = "V",
) -> list[TimingViolatorPoint]:
    """Parse `# ATLAS_STA_VIOLATORS_V1` TSV (`scenario, category, endpoint, slack, unit`) for cross-scenario Total(uniq)."""
    raw = _maybe_gunzip(data).decode("utf-8-sig", errors="replace")
    meta_kv, body_lines, delimiter = _split_csv_lines_and_meta(raw)
    if not body_lines:
        return []
    hdr_sc = meta_kv.get("scenario") or default_scenario
    hdr_tu = (meta_kv.get("time_unit") or default_time_unit).lower()
    hdr_cu = (meta_kv.get("cap_unit") or default_cap_unit).lower()
    hdr_vu = (meta_kv.get("volt_unit") or default_volt_unit).lower()

    reader = csv.DictReader(io.StringIO("\n".join(body_lines), newline=""), delimiter=delimiter)
    if not reader.fieldnames:
        return []
    out: list[TimingViolatorPoint] = []
    for row in reader:
        norm = {str(k).strip().lower(): (v.strip() if isinstance(v, str) else v) for k, v in row.items() if k}
        ep = norm.get("endpoint") or norm.get("pin") or norm.get("net") or norm.get("object")
        if not ep:
            continue
        cat = normalize_signoff_category(norm.get("category") or norm.get("check_type") or norm.get("type"))
        if cat is None:
            continue
        sl = _parse_opt_float(norm.get("slack") if "slack" in norm else norm.get("slack_ps") or norm.get("value"))
        if sl is None:
            continue
        unit = (norm.get("unit") or hdr_tu).lower()
        canon_sl = _to_canonical_metric(sl, cat, unit, cap_unit=hdr_cu, volt_unit=hdr_vu)
        out.append(
            TimingViolatorPoint(
                scenario=norm.get("scenario") or hdr_sc or "default",
                category=cat,
                endpoint=ep[:1024],
                slack=canon_sl,
            )
        )
    return out


_RE_HDR_TIME_UNIT = re.compile(r"^\s*Time[\s_]+Unit\s*[:=]\s*(.+)$", re.IGNORECASE)
_RE_HDR_CAP_UNIT = re.compile(r"^\s*Capacitance[\s_]+Unit\s*[:=]\s*(.+)$", re.IGNORECASE)
_RE_UNIT_PS = re.compile(r"(?:\bps\b|1\s*ps|\(1?ps\)|e-12\b)", re.IGNORECASE)
_RE_UNIT_NS = re.compile(r"(?:\bns\b|1\s*ns|\(1?ns\)|e-0?9\b)", re.IGNORECASE)
_RE_UNIT_FF = re.compile(r"(?:\bff\b|1\s*ff|\(1?ff\)|e-15\b)", re.IGNORECASE)
_RE_UNIT_PF = re.compile(r"(?:\bpf\b|1\s*pf|\(1?pf\)|e-12\b)", re.IGNORECASE)


def _detect_report_time_unit_line(line: str) -> str | None:
    m = _RE_HDR_TIME_UNIT.match(line)
    if not m:
        return None
    rhs = m.group(1)
    if _RE_UNIT_PS.search(rhs):
        return "ps"
    if _RE_UNIT_NS.search(rhs):
        return "ns"
    return None


def _detect_report_cap_unit_line(line: str) -> str | None:
    m = _RE_HDR_CAP_UNIT.match(line)
    if not m:
        return None
    rhs = m.group(1)
    if _RE_UNIT_FF.search(rhs):
        return "fF"
    if _RE_UNIT_PF.search(rhs):
        return "pF"
    return None


def _pick_metric_and_unit(
    norm: dict[str, Any],
    ps_key: str,
    ns_key: str,
    generic_keys: tuple[str, ...],
    fallback_unit: str,
) -> tuple[Any, str]:
    if ps_key in norm:
        return norm.get(ps_key), "ps"
    if ns_key in norm:
        return norm.get(ns_key), "ns"
    for gk in generic_keys:
        if gk in norm and norm.get(gk) not in (None, ""):
            return norm.get(gk), fallback_unit
    return None, fallback_unit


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
        ct = _norm_check_type(norm.get("check_type") or norm.get("category") or norm.get("type") or "setup")
        if ct in ("drv_tran", "drv_cap", "drv_fanout", "mpw"):
            drv = drv_by_sc.get(scenario) or TimingDrvSummary(scenario=scenario)
            cnt = _parse_int(norm.get("nvp") or norm.get("count") or norm.get("violations"), 0)
            worst_val, worst_unit = _pick_metric_and_unit(norm, "wns_ps", "wns_ns", ("wns", "worst"), unit)
            worst = _parse_opt_float(worst_val)
            tns_raw_v, tns_unit_v = _pick_metric_and_unit(norm, "tns_ps", "tns_ns", ("tns",), unit)
            tns_v = _parse_opt_float(tns_raw_v)
            if ct == "drv_tran":
                drv.max_tran_count += cnt
                if worst is not None:
                    drv.max_tran_worst_ps = _to_ps(worst, worst_unit)
                if tns_v is not None:
                    drv.max_tran_tns_ps = round((drv.max_tran_tns_ps or 0.0) + _to_ps(tns_v, tns_unit_v), 3)
            elif ct == "drv_cap":
                drv.max_cap_count += cnt
                if worst is not None:
                    drv.max_cap_worst_ff = round(worst * 1000.0, 3) if unit == "pf" else round(worst, 3)
            elif ct == "drv_fanout":
                drv.max_fanout_count += cnt
                if worst is not None:
                    drv.max_fanout_worst = int(round(worst))
            elif ct == "mpw":
                drv.mpw_count += cnt
                if worst is not None:
                    drv.mpw_worst_ps = _to_ps(worst, worst_unit)
            drv_by_sc[scenario] = drv
            continue

        wns_raw_v, wns_unit = _pick_metric_and_unit(norm, "wns_ps", "wns_ns", ("wns",), unit)
        tns_raw_v, tns_unit = _pick_metric_and_unit(norm, "tns_ps", "tns_ns", ("tns",), unit)
        tp_raw_v, tp_unit = _pick_metric_and_unit(norm, "target_period_ps", "target_period_ns", ("target_period", "period"), unit)
        wns_raw = _parse_float(wns_raw_v, 0.0)
        tns_raw = _parse_float(tns_raw_v, 0.0)
        tp_raw = _parse_opt_float(tp_raw_v)
        cap_u = "pf" if wns_unit == "pf" else ("pf" if default_unit == "ns" else "ff")
        volt_u = "v" if wns_unit == "v" else "mv"
        wns_val = _to_canonical_metric(wns_raw, ct, wns_unit, cap_unit=cap_u, volt_unit=volt_u)
        tns_val = _to_canonical_metric(tns_raw, ct, tns_unit, cap_unit=cap_u, volt_unit=volt_u)
        nvp_val = _parse_int(norm.get("nvp") or norm.get("violating_paths") or norm.get("count"), 0)
        qor_rows.append(
            TimingPathGroupQor(
                scenario=scenario,
                mode=norm.get("mode") or None,
                corner=norm.get("corner") or None,
                check_type=ct,  # type: ignore[arg-type]
                path_group=norm.get("path_group") or norm.get("group") or ("DRV" if ct in _SIGNOFF_EXTENDED_CATS else "ALL"),
                clock_name=norm.get("clock") or norm.get("clock_name") or None,
                target_period_ps=_to_ps(tp_raw, tp_unit) if tp_raw is not None and tp_raw > 0 else None,
                wns_ps=wns_val,
                tns_ps=tns_val,
                nvp=nvp_val,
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
        unit = "ps" if "slack_ps" in norm else ("ns" if "slack_ns" in norm else (norm.get("unit") or default_unit).lower())
        slack_v, slack_u = _pick_metric_and_unit(norm, "slack_ps", "slack_ns", ("slack",), unit)
        arr_v, arr_u = _pick_metric_and_unit(norm, "arrival_ps", "arrival_ns", ("arrival",), unit)
        req_v, req_u = _pick_metric_and_unit(norm, "required_ps", "required_ns", ("required",), unit)
        cdly_v, cdly_u = _pick_metric_and_unit(norm, "cell_delay_ps", "cell_delay_ns", ("cell_delay",), unit)
        ndly_v, ndly_u = _pick_metric_and_unit(norm, "net_delay_ps", "net_delay_ns", ("net_delay",), unit)
        skew_v, skew_u = _pick_metric_and_unit(norm, "skew_ps", "skew_ns", ("skew",), unit)
        unc_v, unc_u = _pick_metric_and_unit(norm, "uncertainty_ps", "uncertainty_ns", ("uncertainty",), unit)
        crpr_v, crpr_u = _pick_metric_and_unit(norm, "crpr_ps", "crpr_ns", ("crpr",), unit)
        out.append(
            TimingEndpointRow(
                scenario=norm.get("scenario") or norm.get("view") or "default",
                check_type=_norm_check_type(norm.get("check_type") or norm.get("type") or "setup"),  # type: ignore[arg-type]
                path_group=norm.get("path_group") or norm.get("group") or "reg2reg",
                startpoint=sp,
                endpoint=ep,
                launch_clock=norm.get("launch_clock") or norm.get("start_clock") or "",
                capture_clock=norm.get("capture_clock") or norm.get("end_clock") or "",
                slack_ps=_to_ps(_parse_float(slack_v, 0.0), slack_u),
                arrival_ps=_to_ps(_parse_float(arr_v, 0.0), arr_u),
                required_ps=_to_ps(_parse_float(req_v, 0.0), req_u),
                cell_delay_ps=_to_ps(_parse_float(cdly_v, 0.0), cdly_u),
                net_delay_ps=_to_ps(_parse_float(ndly_v, 0.0), ndly_u),
                skew_ps=_to_ps(_parse_float(skew_v, 0.0), skew_u),
                uncertainty_ps=_to_ps(_parse_float(unc_v, 0.0), unc_u),
                crpr_ps=_to_ps(_parse_float(crpr_v, 0.0), crpr_u),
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
    eff_time_unit = time_unit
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
                    wns_ps=_to_ps(float(cur_setup.get("wns", 0.0)), eff_time_unit),
                    tns_ps=_to_ps(float(cur_setup.get("tns", 0.0)), eff_time_unit),
                    nvp=int(cur_setup.get("nvp", 0)),
                )
            )
        if cur_hold:
            qor_rows.append(
                TimingPathGroupQor(
                    scenario=cur_sc,
                    check_type="hold",
                    path_group=cur_group,
                    wns_ps=_to_ps(float(cur_hold.get("wns", 0.0)), eff_time_unit),
                    tns_ps=_to_ps(float(cur_hold.get("tns", 0.0)), eff_time_unit),
                    nvp=int(cur_hold.get("nvp", 0)),
                )
            )
        cur_group = None
        cur_setup = {}
        cur_hold = {}

    for line in text.splitlines():
        if cur_group is None:
            det_tu = _detect_report_time_unit_line(line)
            if det_tu is not None:
                eff_time_unit = det_tu
                continue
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


def infer_mode_corner_from_scenario(scenario: str) -> tuple[str, str, str, str]:
    """Infer `(mode, corner, pvt, rc)` from common MCMM scenario naming conventions.

    Examples:
      - `func__ss_0p67v_m40c_rcworst` -> (`func`, `ss_0p67v_m40c_rcworst`, `ss_0p67v_m40c`, `rcworst`)
      - `scan_shift_ff_0p82v_125c_cbest` -> (`scan_shift`, `ff_0p82v_125c_cbest`, `ff_0p82v_125c`, `cbest`)
    """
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
            m_pvt = re.search(r"[_.-]((?:ss|ff|tt|sf|fs)[a-z0-9]*_(?:[0-9]+p[0-9]+v|m?[0-9]+c)[a-z0-9_.-]*)$", sc, re.IGNORECASE)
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


def parse_atlas_qor_tsv(
    data: bytes,
    *,
    default_scenario: str = "default",
    default_unit: str = "ns",
) -> tuple[list[TimingPathGroupQor], list[TimingDrvSummary], dict[str, dict[str, str]]]:
    """Parse `ATLAS_STA_QOR_V1` TSV (or tab-delimited QoR export) emitted by `export_atlas_sta.tcl`."""
    raw = _maybe_gunzip(data).decode("utf-8-sig", errors="replace")
    meta_kv: dict[str, str] = {}
    body_lines: list[str] = []
    for line in raw.splitlines():
        s = line.strip()
        if not s:
            continue
        if s.startswith("#"):
            for tok in s[1:].split():
                if "=" in tok:
                    k, v = tok.split("=", 1)
                    meta_kv[k.strip().lower()] = v.strip()
            continue
        body_lines.append(line)
    if not body_lines:
        return [], [], {}

    delimiter = "\t" if "\t" in body_lines[0] else ","
    reader = csv.DictReader(io.StringIO("\n".join(body_lines), newline=""), delimiter=delimiter)
    if not reader.fieldnames:
        return [], [], {}

    hdr_sc = meta_kv.get("scenario") or default_scenario
    hdr_mode = meta_kv.get("mode") or ""
    hdr_corner = meta_kv.get("corner") or ""
    hdr_pvt = meta_kv.get("pvt") or ""
    hdr_rc = meta_kv.get("rc") or ""
    hdr_unit = (meta_kv.get("time_unit") or default_unit).lower()
    hdr_cap_unit = (meta_kv.get("cap_unit") or ("pF" if hdr_unit == "ns" else "fF")).lower()
    hdr_volt_unit = (meta_kv.get("volt_unit") or "v").lower()

    qor_rows: list[TimingPathGroupQor] = []
    drv_by_sc: dict[str, TimingDrvSummary] = {}
    scenario_meta: dict[str, dict[str, str]] = {}

    for row in reader:
        norm = {str(k).strip().lower(): (v.strip() if isinstance(v, str) else v) for k, v in row.items() if k}
        scenario = norm.get("scenario") or hdr_sc or "default"
        mode = norm.get("mode") or hdr_mode
        corner = norm.get("corner") or hdr_corner
        inf_m, inf_c, inf_pvt, inf_rc = infer_mode_corner_from_scenario(scenario)
        if not mode:
            mode = inf_m
        if not corner:
            corner = inf_c
        pvt = hdr_pvt or inf_pvt
        rc = hdr_rc or inf_rc
        scenario_meta.setdefault(scenario, {"mode": mode, "corner": corner, "pvt": pvt, "rc": rc})

        unit = (norm.get("unit") or norm.get("time_unit") or hdr_unit).lower()
        ct = _norm_check_type(norm.get("check_type") or norm.get("category") or norm.get("type") or "setup")
        if ct in ("drv_tran", "drv_cap", "drv_fanout", "mpw"):
            drv = drv_by_sc.get(scenario) or TimingDrvSummary(scenario=scenario)
            cnt = _parse_int(norm.get("nvp") or norm.get("count") or norm.get("violations"), 0)
            worst_val, worst_unit = _pick_metric_and_unit(norm, "wns_ps", "wns_ns", ("wns", "worst"), unit)
            worst = _parse_opt_float(worst_val)
            tns_raw_v, tns_unit_v = _pick_metric_and_unit(norm, "tns_ps", "tns_ns", ("tns",), unit)
            tns_v = _parse_opt_float(tns_raw_v)
            if ct == "drv_tran":
                drv.max_tran_count += cnt
                if worst is not None:
                    drv.max_tran_worst_ps = _to_ps(worst, worst_unit)
                if tns_v is not None:
                    drv.max_tran_tns_ps = round((drv.max_tran_tns_ps or 0.0) + _to_ps(tns_v, tns_unit_v), 3)
            elif ct == "drv_cap":
                drv.max_cap_count += cnt
                if worst is not None:
                    cap_is_pf = unit == "pf" or (unit not in ("ff", "pf") and hdr_cap_unit == "pf")
                    drv.max_cap_worst_ff = round(worst * 1000.0, 3) if cap_is_pf else round(worst, 3)
            elif ct == "drv_fanout":
                drv.max_fanout_count += cnt
                if worst is not None:
                    drv.max_fanout_worst = int(round(worst))
            elif ct == "mpw":
                drv.mpw_count += cnt
                if worst is not None:
                    drv.mpw_worst_ps = _to_ps(worst, worst_unit)
            drv_by_sc[scenario] = drv
            continue

        wns_raw_v, wns_unit = _pick_metric_and_unit(norm, "wns_ps", "wns_ns", ("wns",), unit)
        tns_raw_v, tns_unit = _pick_metric_and_unit(norm, "tns_ps", "tns_ns", ("tns",), unit)
        tp_raw_v, tp_unit = _pick_metric_and_unit(norm, "target_period_ps", "target_period_ns", ("target_period", "period"), unit)
        wns_opt = _parse_opt_float(wns_raw_v)
        tns_opt = _parse_opt_float(tns_raw_v)
        nvp_val = _parse_int(norm.get("nvp") or norm.get("violating_paths") or norm.get("count"), 0)
        tp_raw = _parse_opt_float(tp_raw_v)
        wns_val = _to_canonical_metric(wns_opt or 0.0, ct, wns_unit, cap_unit=hdr_cap_unit, volt_unit=hdr_volt_unit)
        tns_val = _to_canonical_metric(tns_opt or 0.0, ct, tns_unit, cap_unit=hdr_cap_unit, volt_unit=hdr_volt_unit)

        # Mirror signoff DRV categories into legacy TimingDrvSummary for backward compatibility
        if ct in ("clk_mttv", "data_mttv", "max_cap", "min_pulse"):
            drv = drv_by_sc.get(scenario) or TimingDrvSummary(scenario=scenario)
            if ct in ("clk_mttv", "data_mttv"):
                drv.max_tran_count += nvp_val
                if wns_opt is not None:
                    drv.max_tran_worst_ps = min(drv.max_tran_worst_ps, wns_val) if drv.max_tran_worst_ps is not None else wns_val
                if tns_opt is not None:
                    drv.max_tran_tns_ps = round((drv.max_tran_tns_ps or 0.0) + tns_val, 3)
            elif ct == "max_cap":
                drv.max_cap_count += nvp_val
                if wns_opt is not None:
                    drv.max_cap_worst_ff = min(drv.max_cap_worst_ff, wns_val) if drv.max_cap_worst_ff is not None else wns_val
            elif ct == "min_pulse":
                drv.mpw_count += nvp_val
                if wns_opt is not None:
                    drv.mpw_worst_ps = min(drv.mpw_worst_ps, wns_val) if drv.mpw_worst_ps is not None else wns_val
            drv_by_sc[scenario] = drv

        qor_rows.append(
            TimingPathGroupQor(
                scenario=scenario,
                mode=mode or None,
                corner=corner or None,
                check_type=ct,  # type: ignore[arg-type]
                path_group=norm.get("path_group") or norm.get("group") or ("DRV" if ct in _SIGNOFF_EXTENDED_CATS else "ALL"),
                clock_name=norm.get("clock") or norm.get("clock_name") or None,
                target_period_ps=_to_ps(tp_raw, tp_unit) if tp_raw is not None and tp_raw > 0 else None,
                wns_ps=wns_val,
                tns_ps=tns_val,
                nvp=nvp_val,
                total_endpoints=_parse_int(norm["total_endpoints"], 0) if norm.get("total_endpoints") else None,
            )
        )
    return qor_rows, list(drv_by_sc.values()), scenario_meta


def _stage_from_rs_tuple(st: Any) -> TimingPathStage:
    return TimingPathStage.model_construct(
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
        is_capture_clock=bool(st[12]) if len(st) > 12 else False,
        is_common_point=bool(st[13]) if len(st) > 13 else False,
    )


def _endpoint_from_rs_tuple(r: Any) -> TimingEndpointRow:
    return TimingEndpointRow.model_construct(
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


def _parse_native_report_timing_lines(
    lines: Iterable[str],
    *,
    scenario: str = "default",
    time_unit: str = "ns",
    cap_unit: str = "",
    default_check_type: str = "",
    max_traces: int = 50000,
) -> tuple[list[TimingEndpointRow], list[TimingPathTrace]]:
    eff_max_traces = max(0, int(max_traces))
    endpoints: list[TimingEndpointRow] = []
    traces: list[TimingPathTrace] = []
    eff_time_unit = time_unit
    explicit_cap_unit = bool(cap_unit)
    cap_is_pf = (cap_unit.lower() == "pf") if cap_unit else (eff_time_unit.lower() == "ns")

    cur: dict[str, Any] | None = None
    cur_stages: list[TimingPathStage] = []
    section = "none"  # none | launch | data | capture
    seen_sp_ck = False
    saw_clock_hdr = False
    expect_start_cont = False
    expect_end_cont = False
    launch_edge_ps: float | None = None
    capture_edge_ps: float | None = None
    launch_ck_arr: float | None = None
    capture_ck_arr: float | None = None
    launch_net_dly: float | None = None
    capture_net_dly: float | None = None

    def _matches_inst(pin: str, inst: str) -> bool:
        return bool(inst) and (pin == inst or pin.startswith(inst + "/"))

    def _is_clk_leaf(pin: str) -> bool:
        leaf = pin.rsplit("/", 1)[-1].lower()
        return leaf in {"ck", "cp", "clk", "clkb", "clkn", "clk_n", "ckn", "cpn", "c", "g", "gn", "e", "en"}

    def _inst_of(pin: str) -> str:
        return pin.rsplit("/", 1)[0] if "/" in pin else pin

    def _finish() -> None:
        nonlocal cur, cur_stages, section, seen_sp_ck, saw_clock_hdr
        nonlocal expect_start_cont, expect_end_cont
        nonlocal launch_edge_ps, capture_edge_ps, launch_ck_arr, capture_ck_arr, launch_net_dly, capture_net_dly
        if cur is None or not cur.get("endpoint") or "slack_ps" not in cur:
            cur = None
            cur_stages = []
            section = "none"
            return
        if not any(not s.is_clock_path for s in cur_stages) and not saw_clock_hdr:
            for s in cur_stages:
                if not s.is_capture_clock:
                    s.is_clock_path = False
        # Attribute interconnect delay on input pins in `-input_pins` reports
        has_pairs = False
        has_nets = any((not s.is_clock_path and not s.cell_ref) for s in cur_stages)
        for i in range(len(cur_stages) - 1):
            a, b = cur_stages[i], cur_stages[i + 1]
            if not a.is_clock_path and not b.is_clock_path and a.cell_ref and b.cell_ref and _inst_of(a.pin) == _inst_of(b.pin):
                has_pairs = True
                if a.cell_delay_ps != 0.0 and a.net_delay_ps == 0.0:
                    a.net_delay_ps = a.cell_delay_ps
                    a.cell_delay_ps = 0.0
        if has_pairs or has_nets:
            data_cell_idxs = [i for i, s in enumerate(cur_stages) if not s.is_clock_path and s.cell_ref]
            if data_cell_idxs:
                li = data_cell_idxs[-1]
                if _matches_inst(cur_stages[li].pin, cur["endpoint"]) and li > 0 and _inst_of(cur_stages[li - 1].pin) != _inst_of(cur_stages[li].pin):
                    if cur_stages[li].cell_delay_ps != 0.0 and cur_stages[li].net_delay_ps == 0.0:
                        cur_stages[li].net_delay_ps = cur_stages[li].cell_delay_ps
                        cur_stages[li].cell_delay_ps = 0.0

        cell_sum = round(sum(s.cell_delay_ps for s in cur_stages if not s.is_clock_path), 3)
        net_sum = round(sum(s.net_delay_ps for s in cur_stages if not s.is_clock_path), 3)
        distinct_cells: set[str] = set()
        for s in cur_stages:
            if not s.is_clock_path and s.cell_ref:
                if not (_matches_inst(s.pin, cur["endpoint"]) and len(distinct_cells) >= 1):
                    distinct_cells.add(_inst_of(s.pin))
        depth = len(distinct_cells)

        l_idxs = [i for i, s in enumerate(cur_stages) if s.is_clock_path and not s.is_capture_clock]
        c_idxs = [i for i, s in enumerate(cur_stages) if s.is_clock_path and s.is_capture_clock]
        common_any = None
        common_cell = None
        for li, ci in zip(l_idxs, c_idxs):
            if cur_stages[li].pin == cur_stages[ci].pin:
                common_any = (li, ci)
                if cur_stages[li].cell_ref:
                    common_cell = (li, ci)
            else:
                break
        chosen = common_cell or common_any
        if chosen is not None:
            cur_stages[chosen[0]].is_common_point = True
            cur_stages[chosen[1]].is_common_point = True

        l_lat = (launch_ck_arr - launch_edge_ps) if (launch_ck_arr is not None and launch_edge_ps is not None) else launch_net_dly
        c_lat = (capture_ck_arr - capture_edge_ps) if (capture_ck_arr is not None and capture_edge_ps is not None) else capture_net_dly
        skew_ps = round(c_lat - l_lat, 3) if (l_lat is not None and c_lat is not None) else 0.0

        ep_idx = len(endpoints)
        endpoints.append(
            TimingEndpointRow(
                scenario=cur.get("scenario") or scenario,
                check_type=_norm_check_type(cur.get("check_type") or default_check_type or "setup"),  # type: ignore[arg-type]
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
                skew_ps=skew_ps,
                uncertainty_ps=cur.get("uncertainty_ps", 0.0),
                crpr_ps=cur.get("crpr_ps", 0.0),
                logic_depth=depth,
            )
        )
        if cur_stages and len(traces) < eff_max_traces:
            traces.append(TimingPathTrace(endpoint_index=ep_idx, stages=list(cur_stages[:4096])))
        cur = None
        cur_stages = []
        section = "none"
        seen_sp_ck = False
        saw_clock_hdr = False
        expect_start_cont = False
        expect_end_cont = False
        launch_edge_ps = capture_edge_ps = launch_ck_arr = capture_ck_arr = launch_net_dly = capture_net_dly = None

    for line in lines:
        st = line.strip()
        if (m := _RE_PT_START.match(line)):
            _finish()
            lclk = (m.group(2) or "").strip()
            cur = {"scenario": scenario, "startpoint": m.group(1).strip(), "launch_clock": lclk}
            expect_start_cont = not lclk
            expect_end_cont = False
            continue
        if cur is None:
            det_tu = _detect_report_time_unit_line(line)
            if det_tu is not None:
                eff_time_unit = det_tu
                if not explicit_cap_unit:
                    cap_is_pf = eff_time_unit.lower() == "ns"
                continue
            if not explicit_cap_unit:
                det_cu = _detect_report_cap_unit_line(line)
                if det_cu is not None:
                    cap_is_pf = det_cu.lower() == "pf"
            continue
        if expect_start_cont and st.startswith("("):
            cm = re.search(r"clocked by\s+([^\)\s]+)", st, re.IGNORECASE)
            if cm:
                cur["launch_clock"] = cm.group(1).strip()
            expect_start_cont = False
            continue
        if expect_end_cont and st.startswith("("):
            cm = re.search(r"clocked by\s+([^\)\s]+)", st, re.IGNORECASE)
            if cm:
                cur["capture_clock"] = cm.group(1).strip()
            expect_end_cont = False
            continue
        expect_start_cont = False
        expect_end_cont = False

        if (m := _RE_PT_END.match(line)):
            cclk = (m.group(2) or "").strip()
            cur["endpoint"] = m.group(1).strip()
            cur["capture_clock"] = cclk
            expect_end_cont = not cclk
        elif (m := _RE_PT_SCENARIO.match(line)):
            cur["scenario"] = m.group(1).strip()
        elif (m := _RE_PT_GROUP.match(line)):
            cur["path_group"] = m.group(1).strip()
        elif (m := _RE_PT_TYPE.match(line)):
            cur["check_type"] = m.group(1).strip()
        elif (m := _RE_PT_UNCERT.match(line)):
            cur["uncertainty_ps"] = _to_ps(float(m.group(1)), eff_time_unit)
        elif (m := _RE_PT_CRPR.match(line)):
            cur["crpr_ps"] = _to_ps(float(m.group(1)), eff_time_unit)
        elif (m := _RE_PT_ARRIVAL.match(line)):
            if "arrival_ps" not in cur:
                cur["arrival_ps"] = _to_ps(float(m.group(1)), eff_time_unit)
                section = "capture"
        elif (m := _RE_PT_REQUIRED.match(line)):
            cur["required_ps"] = _to_ps(float(m.group(1)), eff_time_unit)
            section = "none"
        elif (m := _RE_PT_SLACK.match(line)):
            cur["slack_ps"] = _to_ps(float(m.group(1)), eff_time_unit)
            _finish()
        elif "Point" in line and "Incr" in line and "Path" in line:
            section = "launch"
        elif section != "none":
            low = st.lower()
            if low.startswith("clock ") and ("(rise edge)" in low or "(fall edge)" in low):
                nums = re.findall(r"[+-]?[0-9]+\.[0-9]+|[+-]?[0-9]+", st)
                if nums:
                    v = _to_ps(float(nums[-1]), eff_time_unit)
                    if section == "launch":
                        launch_edge_ps = v
                        saw_clock_hdr = True
                    elif section == "capture":
                        capture_edge_ps = v
                continue
            if low.startswith("clock network delay"):
                nums = re.findall(r"[+-]?[0-9]+\.[0-9]+|[+-]?[0-9]+", st)
                if nums:
                    v = _to_ps(float(nums[0]), eff_time_unit)
                    if section == "launch":
                        launch_net_dly = v
                        saw_clock_hdr = True
                    elif section == "capture":
                        capture_net_dly = v
                continue
            if low.startswith("input external delay") and section == "launch":
                section = "data"
                continue
            if (m := _RE_PT_STAGE.match(line)):
                pin = m.group(1).strip()
                ref_raw = m.group(2).strip()
                is_net = ref_raw.lower() == "net"
                tran_v = _to_ps(float(m.group(3)), eff_time_unit) if (m.group(3) and not is_net) else 0.0
                cap_v = (round(float(m.group(3)) * 1000.0, 3) if cap_is_pf else round(float(m.group(3)), 3)) if (m.group(3) and is_net) else 0.0
                incr_ps = _to_ps(float(m.group(4)), eff_time_unit)
                arr_ps = _to_ps(float(m.group(5)), eff_time_unit)
                edge = (m.group(6) or "r").lower()
                is_clk = False
                is_cap_clk = False
                if section == "launch":
                    if _matches_inst(pin, cur.get("startpoint", "")):
                        if not seen_sp_ck and _is_clk_leaf(pin):
                            seen_sp_ck = True
                            launch_ck_arr = arr_ps
                            is_clk = True
                        else:
                            section = "data"
                    elif seen_sp_ck:
                        section = "data"
                    else:
                        is_clk = True
                elif section == "capture":
                    is_clk = True
                    is_cap_clk = True
                    if not is_net:
                        capture_ck_arr = arr_ps
                cur_stages.append(
                    TimingPathStage(
                        pin=pin,
                        cell_ref="" if is_net else ref_raw,
                        cell_delay_ps=0.0 if is_net else incr_ps,
                        net_delay_ps=incr_ps if is_net else 0.0,
                        arrival_ps=arr_ps,
                        tran_ps=max(0.0, tran_v),
                        cap_ff=max(0.0, cap_v),
                        is_clock_path=is_clk,
                        is_rising=(edge != "f"),
                        is_capture_clock=is_cap_clk,
                        is_common_point=False,
                    )
                )
    _finish()
    return endpoints, traces


def parse_native_report_timing(
    text: str,
    *,
    scenario: str = "default",
    time_unit: str = "ns",
    cap_unit: str = "",
    default_check_type: str = "",
    max_traces: int = 50000,
) -> tuple[list[TimingEndpointRow], list[TimingPathTrace]]:
    """Parse PrimeTime / ICC2 / Tempus `report_timing` (incl. `full_clock_expanded`) into Endpoints + Traces."""
    eff_max_traces = max(0, int(max_traces))
    rs_mod = get_rust_accel()
    if rs_mod is not None and hasattr(rs_mod, "parse_native_report_timing_rs"):
        try:
            rs_eps, rs_trs = rs_mod.parse_native_report_timing_rs(
                text, scenario, time_unit, eff_max_traces, cap_unit, default_check_type
            )
        except TypeError:
            rs_eps, rs_trs = rs_mod.parse_native_report_timing_rs(text, scenario, time_unit, eff_max_traces)
        endpoints_rs = [_endpoint_from_rs_tuple(r) for r in rs_eps]
        traces_rs = [
            TimingPathTrace.model_construct(
                endpoint_index=int(ep_i),
                stages=[_stage_from_rs_tuple(st) for st in stages[:4096]],
            )
            for ep_i, stages in rs_trs
        ]
        return endpoints_rs, traces_rs

    return _parse_native_report_timing_lines(
        text.splitlines(),
        scenario=scenario,
        time_unit=time_unit,
        cap_unit=cap_unit,
        default_check_type=default_check_type,
        max_traces=eff_max_traces,
    )


def parse_atlas_sta_batch(
    items: Sequence[tuple[str, str, str, str, bytes | bytearray | str | os.PathLike[str]]],
    *,
    max_traces_per_file: int = 50000,
    workers: int | None = None,
    max_report_bytes: int = DEFAULT_MAX_STA_REPORT_BYTES,
) -> tuple[list[TimingEndpointRow], list[TimingPathTrace]]:
    """Parse multiple MCMM STA `.rpt`/`.rpt.gz` files in parallel via Rust Rayon streaming (with Python fallback).

    Each item is `(scenario, default_check_type, time_unit, cap_unit, raw_or_gzip_bytes_or_path)`.
    """
    if not items:
        return [], []
    eff_max_bytes = max(0, int(max_report_bytes))
    eff_limit = eff_max_bytes if eff_max_bytes > 0 else DEFAULT_MAX_STA_REPORT_BYTES
    rs_mod = get_rust_accel()
    if rs_mod is not None and hasattr(rs_mod, "parse_atlas_sta_batch_rs"):
        eff_workers = int(workers or 0)
        rs_items = [
            (sc, ct, tu, cu, bytes(payload) if isinstance(payload, (bytes, bytearray)) else os.fspath(payload))
            for sc, ct, tu, cu, payload in items
        ]
        rs_eps = None
        rs_trs = None
        try:
            rs_eps, rs_trs = rs_mod.parse_atlas_sta_batch_rs(
                rs_items,
                max(0, int(max_traces_per_file)),
                eff_workers,
                eff_limit,
            )
        except TypeError:
            # Older `_floorplan_rs.abi3.so` (3-arg bytes-only signature / 256 MiB cap):
            # fall through to streaming Python fallback so large reports still succeed cleanly.
            rs_eps = None
            rs_trs = None
        except ValueError as exc:
            msg = str(exc)
            if "size limit" in msg.lower():
                raise DomainError(msg, code="file_too_large", status_code=413) from exc
            raise DomainError(msg, code="invalid_timing_input", status_code=422) from exc
        if rs_eps is not None and rs_trs is not None:
            endpoints_rs = [_endpoint_from_rs_tuple(r) for r in rs_eps]
            traces_rs = [
                TimingPathTrace.model_construct(
                    endpoint_index=int(ep_i),
                    stages=[_stage_from_rs_tuple(st) for st in stages[:4096]],
                )
                for ep_i, stages in rs_trs
            ]
            return endpoints_rs, traces_rs

    all_eps: list[TimingEndpointRow] = []
    all_trs: list[TimingPathTrace] = []
    for sc, ct, tu, cu, payload in items:
        base_off = len(all_eps)
        with _open_sta_report_lines(payload, max_bytes=eff_limit) as lines:
            eps, trs = _parse_native_report_timing_lines(
                lines,
                scenario=sc,
                time_unit=tu,
                cap_unit=cu,
                default_check_type=ct,
                max_traces=max_traces_per_file,
            )
        all_eps.extend(eps)
        for t in trs:
            all_trs.append(TimingPathTrace.model_construct(endpoint_index=base_off + t.endpoint_index, stages=t.stages))
    return all_eps, all_trs


def load_atlas_sta_directory(
    sta_dir: Any,
    *,
    default_time_unit: str = "ns",
    max_traces_per_file: int = 50000,
    workers: int | None = None,
    max_report_bytes: int = DEFAULT_MAX_STA_REPORT_BYTES,
) -> dict[str, Any]:
    """Auto-discover and parse an `ATLAS_STA_V1` directory tree (e.g. 5 modes x 10 corners).

    Discovers `<sta_dir>/**/meta.json` emitted by `vwp/timing/export_atlas_sta.tcl`, or falls back
    to scanning `<sta_dir>/<mode>/<corner>/{qor.tsv,qor.rpt,setup.rpt*,hold.rpt*}`.
    """
    from pathlib import Path

    root = Path(sta_dir)
    if not root.is_dir():
        raise DomainError(f"STA directory not found: {root}", code="invalid_timing_input", status_code=400)

    qor_rows: list[TimingPathGroupQor] = []
    drv_rows: list[TimingDrvSummary] = []
    violators: list[TimingViolatorPoint] = []
    scenario_meta: dict[str, dict[str, str]] = {}
    batch_items: list[tuple[str, str, str, str, str]] = []
    detected_tool_version: str | None = None

    meta_files = sorted(root.rglob("meta.json"))
    if meta_files:
        for mf in meta_files:
            try:
                mobj = json.loads(mf.read_text(encoding="utf-8-sig"))
            except Exception:
                continue
            if not isinstance(mobj, dict):
                continue
            sc_dir = mf.parent
            mode = str(mobj.get("mode") or "").strip()
            corner = str(mobj.get("corner") or "").strip()
            sc = str(mobj.get("scenario") or (f"{mode}__{corner}" if mode and corner else sc_dir.name)).strip()
            inf_m, inf_c, inf_pvt, inf_rc = infer_mode_corner_from_scenario(sc)
            mode = mode or inf_m
            corner = corner or inf_c
            pvt = str(mobj.get("pvt") or inf_pvt).strip()
            rc = str(mobj.get("rc") or inf_rc).strip()
            tu = str(mobj.get("time_unit") or default_time_unit).strip().lower()
            cu = str(mobj.get("cap_unit") or ("pF" if tu == "ns" else "fF")).strip()
            vu = str(mobj.get("volt_unit") or "V").strip()
            tv = str(mobj.get("tool_version") or "").strip()
            if tv and tv != "unknown" and not detected_tool_version:
                detected_tool_version = tv
            scenario_meta[sc] = {"mode": mode, "corner": corner, "pvt": pvt, "rc": rc}

            qor_file = str(mobj.get("qor_file") or "").strip()
            qor_rpt = str(mobj.get("qor_report") or "").strip()
            if qor_file and (sc_dir / qor_file).is_file():
                q, d, sm = parse_atlas_qor_tsv((sc_dir / qor_file).read_bytes(), default_scenario=sc, default_unit=tu)
                qor_rows.extend(q)
                drv_rows.extend(d)
                scenario_meta.update(sm)
            elif qor_rpt and (sc_dir / qor_rpt).is_file():
                q, d = parse_native_report_qor((sc_dir / qor_rpt).read_text(encoding="utf-8-sig", errors="replace"), scenario=sc, time_unit=tu)
                for row in q:
                    row.mode = row.mode or mode
                    row.corner = row.corner or corner
                qor_rows.extend(q)
                drv_rows.extend(d)

            viol_file = str(mobj.get("violators_file") or "").strip()
            if viol_file and (sc_dir / viol_file).is_file():
                violators.extend(
                    parse_violators_tsv(
                        (sc_dir / viol_file).read_bytes(),
                        default_scenario=sc,
                        default_time_unit=tu,
                        default_cap_unit=cu,
                        default_volt_unit=vu,
                    )
                )

            for key, ct_hint in (
                ("setup_file", "setup"),
                ("hold_file", "hold"),
                ("recovery_file", "recovery"),
                ("removal_file", "removal"),
            ):
                fn = str(mobj.get(key) or "").strip()
                if fn and (sc_dir / fn).is_file():
                    batch_items.append((sc, ct_hint, tu, cu, str(sc_dir / fn)))
    else:
        # Fallback: scan `<root>/<mode>/<corner>/` or `<root>/<scenario>/`
        cand_dirs = sorted({p.parent for p in root.rglob("*") if p.is_file() and p.suffix in (".rpt", ".gz", ".tsv", ".csv")})
        for sc_dir in cand_dirs:
            rel = sc_dir.relative_to(root).parts
            if len(rel) >= 2:
                mode, corner = rel[-2], rel[-1]
                sc = f"{mode}__{corner}"
            elif len(rel) == 1:
                sc = rel[0]
                mode, corner, _, _ = infer_mode_corner_from_scenario(sc)
            else:
                sc = "default"
                mode, corner = "default", "default"
            _, _, pvt, rc = infer_mode_corner_from_scenario(sc)
            scenario_meta[sc] = {"mode": mode, "corner": corner, "pvt": pvt, "rc": rc}
            for qf in ("qor.tsv", "qor.tsv.gz", "qor.csv", "qor.csv.gz"):
                if (sc_dir / qf).is_file():
                    q, d, sm = parse_atlas_qor_tsv((sc_dir / qf).read_bytes(), default_scenario=sc, default_unit=default_time_unit)
                    qor_rows.extend(q)
                    drv_rows.extend(d)
                    scenario_meta.update(sm)
                    break
            else:
                if (sc_dir / "qor.rpt").is_file():
                    q, d = parse_native_report_qor((sc_dir / "qor.rpt").read_text(encoding="utf-8-sig", errors="replace"), scenario=sc, time_unit=default_time_unit)
                    for row in q:
                        row.mode = row.mode or mode
                        row.corner = row.corner or corner
                    qor_rows.extend(q)
                    drv_rows.extend(d)
            for vf in ("violators.tsv.gz", "violators.tsv"):
                if (sc_dir / vf).is_file():
                    cu = "pF" if default_time_unit == "ns" else "fF"
                    violators.extend(
                        parse_violators_tsv(
                            (sc_dir / vf).read_bytes(),
                            default_scenario=sc,
                            default_time_unit=default_time_unit,
                            default_cap_unit=cu,
                            default_volt_unit="V",
                        )
                    )
                    break
            for fname, ct_hint in (
                ("setup.rpt.gz", "setup"),
                ("setup.rpt", "setup"),
                ("hold.rpt.gz", "hold"),
                ("hold.rpt", "hold"),
                ("recovery.rpt.gz", "recovery"),
                ("removal.rpt.gz", "removal"),
            ):
                if (sc_dir / fname).is_file():
                    cu = "pF" if default_time_unit == "ns" else "fF"
                    batch_items.append((sc, ct_hint, default_time_unit, cu, str(sc_dir / fname)))

    endpoints, traces = parse_atlas_sta_batch(
        batch_items,
        max_traces_per_file=max_traces_per_file,
        workers=workers,
        max_report_bytes=max_report_bytes,
    )
    if not qor_rows and endpoints:
        qor_rows = build_qor_from_endpoints(endpoints)
        for r in qor_rows:
            sm = scenario_meta.get(r.scenario)
            if sm:
                r.mode = r.mode or sm.get("mode")
                r.corner = r.corner or sm.get("corner")

    signoff_summary = build_signoff_summary(
        qor_rows,
        drv_rows,
        endpoints,
        violators,
        scenario_meta=scenario_meta,
    )

    return {
        "qor_rows": qor_rows,
        "drv_rows": drv_rows,
        "endpoints": endpoints,
        "traces": traces,
        "violators": violators,
        "signoff_summary": signoff_summary,
        "scenario_meta": scenario_meta,
        "tool_version": detected_tool_version,
        "file_count": len(batch_items),
    }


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
