"""Native Rust-accelerated 512x512 Routing Density / Congestion extractor (DEF `+ ROUTED` + EDA congestion dump).

Runs strictly locally on VWP. Parses DEF header `TRACKS` pitches, streams DEF `NETS` (`+ ROUTED`/`+ FIXED`)
in parallel via `_floorplan_rs.accumulate_def_routing_nets_rs`, normalizes by exact per-layer `TRACKS`
pitch capacity via `_floorplan_rs.normalize_and_aggregate_routing_grids_rs`, and emits an anonymized
`DAFPRTG1` v1/v2 pack (`<= 3.5 MiB`/part).

SECURITY BOUNDARY:
- Raw DEF/LEF/EDA congestion dumps remain local on VWP and are NEVER uploaded.
- `SPECIALNETS` (PG stripes/mesh) are never scanned.
- Signal net names, std-cell instance names, and library masters are never stored.
"""
from __future__ import annotations

from array import array
import gzip
import math
import os
from pathlib import Path
import re
import sys
from typing import Literal

from ._rust_accel import require_rust_accel
from .models import FloorplanScene
from .routing_pack import (
    BuiltRoutingPack,
    DEFAULT_ROUTING_GRID_SIZE,
    MAX_ROUTING_GRID_SIZE,
    MIN_ROUTING_GRID_SIZE,
    RawRoutingLayerGrid,
    build_routing_pack_artifacts,
    compute_adaptive_routing_dims,
)

ROUTING_CHUNK_BYTES = 8 * 1024 * 1024

_UNITS_B_RE = re.compile(rb"(?im)^[ \t]*UNITS\s+DISTANCE\s+MICRONS\s+(\d+(?:\.\d+)?)\s*;")
# DEF 5.8 TRACKS syntax:
#   TRACKS {X | Y} start DO numtracks STEP space [MASK maskNum [SAMEMASK]] [LAYER layerName ...] ;
_TRACKS_B_RE = re.compile(
    rb"(?im)(?:(?<=[\r\n;])|^)[ \t]*TRACKS\s+([XY])\s+([+-]?\d+(?:\.\d+)?)\s+DO\s+(\d+)\s+STEP\s+(\d+(?:\.\d+)?)"
    rb"(?:\s+MASK\s+\d+(?:\s+SAMEMASK)?)?"
    rb"\s+LAYER\s+([^;]+);"
)
_NETS_START_B_RE = re.compile(rb"(?im)^[ \t]*NETS\b[^;]*;")
_END_NETS_B_RE = re.compile(rb"(?im)^[ \t]*END[ \t]+NETS\b")
_PROPDEF_SEC_B_RE = re.compile(
    rb"(?ims)^[ \t]*PROPERTYDEFINITIONS\b.*?^[ \t]*END[ \t]+PROPERTYDEFINITIONS\b[^\r\n]*",
)
_BEGINEXT_SEC_B_RE = re.compile(
    rb"(?ims)^[ \t]*BEGINEXT\b.*?^[ \t]*ENDEXT\b[^\r\n]*",
)
_HDR_SKIP_START_B_RE = re.compile(
    rb"(?im)^[ \t]*(COMPONENTS|SPECIALNETS|PROPERTYDEFINITIONS|BEGINEXT)\b",
)
_HDR_SKIP_END_B_RES: dict[bytes, re.Pattern[bytes]] = {
    b"COMPONENTS": re.compile(rb"(?im)^[ \t]*END[ \t]+COMPONENTS\b[^\r\n]*"),
    b"SPECIALNETS": re.compile(rb"(?im)^[ \t]*END[ \t]+SPECIALNETS\b[^\r\n]*"),
    b"PROPERTYDEFINITIONS": re.compile(rb"(?im)^[ \t]*END[ \t]+PROPERTYDEFINITIONS\b[^\r\n]*"),
    b"BEGINEXT": re.compile(rb"(?im)^[ \t]*ENDEXT\b[^\r\n]*"),
}
_METAL_NUM_RE = re.compile(r"(\d+)")
_ASCII_WS_BYTES = frozenset({9, 10, 11, 12, 13, 32})


def _count_preceding_backslashes(data: bytes, idx: int) -> int:
    cnt = 0
    k = idx - 1
    while k >= 0 and data[k] == 92:  # '\\'
        cnt += 1
        k -= 1
    return cnt


def _strip_def_comments_and_quotes(data: bytes) -> bytes:
    """Strip DEF `#...` line comments and mask `"..."` string interiors in O(N) via C `bytes.find`."""
    if b'"' not in data and b"#" not in data:
        return data
    n = len(data)
    out: list[bytes] | None = None
    pos = 0
    next_q = data.find(b'"', 0)
    next_h = data.find(b"#", 0)
    while True:
        if next_q != -1 and next_q < pos:
            next_q = data.find(b'"', pos)
        if next_h != -1 and next_h < pos:
            next_h = data.find(b"#", pos)

        if next_q == -1 and next_h == -1:
            if out is not None and pos < n:
                out.append(data[pos:])
            break

        if next_h != -1 and (next_q == -1 or next_h < next_q):
            h = next_h
            if h > 0 and data[h - 1] not in _ASCII_WS_BYTES:
                next_h = data.find(b"#", h + 1)
                continue
            if out is None:
                out = []
            if h > pos:
                out.append(data[pos:h])
            nl = data.find(b"\n", h + 1)
            if nl == -1:
                pos = n
                break
            pos = nl
        else:
            q = next_q
            if _count_preceding_backslashes(data, q) & 1:
                next_q = data.find(b'"', q + 1)
                continue
            if out is None:
                out = []
            if q > pos:
                out.append(data[pos:q])
            out.append(b'""')
            scan = q + 1
            while True:
                end_q = data.find(b'"', scan)
                if end_q == -1:
                    pos = n
                    break
                if _count_preceding_backslashes(data, end_q) & 1:
                    scan = end_q + 1
                    continue
                pos = end_q + 1
                break
            if pos >= n:
                break
    return data if out is None else b"".join(out)


def _sanitize_def_header_bytes(hb: bytes) -> bytes:
    """Neutralize DEF header comments, quoted strings, and `PROPERTYDEFINITIONS`/`BEGINEXT` blocks."""
    if not hb:
        return hb
    clean = _strip_def_comments_and_quotes(hb)
    clean_low = clean.lower()
    if b"roperty" in clean_low:
        clean = _PROPDEF_SEC_B_RE.sub(b"", clean)
    if b"eginext" in clean_low:
        clean = _BEGINEXT_SEC_B_RE.sub(b"", clean)
    return clean


def _advance_def_quote_state(data: bytes, start: int, end: int, in_quote: bool) -> bool:
    """Fast O(quotes+comments) scanner updating DEF double-quote state across `data[start:end]`."""
    pos = start
    while pos < end:
        if in_quote:
            q = data.find(b'"', pos, end)
            if q == -1:
                return True
            if _count_preceding_backslashes(data, q) & 1:
                pos = q + 1
                continue
            in_quote = False
            pos = q + 1
        else:
            q = data.find(b'"', pos, end)
            h = data.find(b"#", pos, end)
            if q == -1 and h == -1:
                return False
            if h != -1 and (q == -1 or h < q):
                if h > 0 and data[h - 1] not in _ASCII_WS_BYTES:
                    pos = h + 1
                    continue
                nl = data.find(b"\n", h + 1, end)
                if nl == -1:
                    return False
                pos = nl + 1
            else:
                if _count_preceding_backslashes(data, q) & 1:
                    pos = q + 1
                    continue
                in_quote = True
                pos = q + 1
    return in_quote


def _append_def_header_piece_until_nets(
    piece: bytes,
    header_parts: list[bytes],
    header_len: int,
    header_cap: int,
    skip_tag: bytes | None,
    skip_in_quote: bool = False,
) -> tuple[int, bytes | None, bool, int | None]:
    """Append DEF header bytes up to `NETS`, skipping `COMPONENTS`/`SPECIALNETS`/`PROPERTYDEFINITIONS`/`BEGINEXT`."""
    pos = 0
    n = len(piece)
    while pos < n:
        if skip_tag is not None:
            if skip_tag in (b"PROPERTYDEFINITIONS", b"BEGINEXT"):
                end_re = _HDR_SKIP_END_B_RES[skip_tag]
                scan = pos
                found_end = None
                while scan < n:
                    m_end = end_re.search(piece, scan)
                    if m_end is None:
                        skip_in_quote = _advance_def_quote_state(piece, pos, n, skip_in_quote)
                        return header_len, skip_tag, skip_in_quote, None
                    skip_in_quote = _advance_def_quote_state(piece, pos, m_end.start(), skip_in_quote)
                    if not skip_in_quote:
                        found_end = m_end
                        break
                    pos = m_end.start()
                    scan = m_end.end()
                if found_end is None:
                    skip_in_quote = _advance_def_quote_state(piece, pos, n, skip_in_quote)
                    return header_len, skip_tag, skip_in_quote, None
                skip_tag = None
                skip_in_quote = False
                pos = found_end.end()
                continue
            m_end = _HDR_SKIP_END_B_RES[skip_tag].search(piece, pos)
            if m_end is None:
                return header_len, skip_tag, False, None
            skip_tag = None
            skip_in_quote = False
            pos = m_end.end()
            continue
        m_skip = _HDR_SKIP_START_B_RE.search(piece, pos)
        m_nets = _NETS_START_B_RE.search(piece, pos)
        if m_nets is not None and (m_skip is None or m_nets.start() < m_skip.start()):
            end_pos = m_nets.start()
            if end_pos > pos and header_len < header_cap:
                seg = piece[pos:end_pos]
                rem = header_cap - header_len
                if len(seg) > rem:
                    seg = seg[:rem]
                header_parts.append(seg)
                header_len += len(seg)
            return header_len, None, False, m_nets.end()
        end_pos = m_skip.start() if m_skip is not None else n
        if end_pos > pos and header_len < header_cap:
            seg = piece[pos:end_pos]
            rem = header_cap - header_len
            if len(seg) > rem:
                seg = seg[:rem]
            header_parts.append(seg)
            header_len += len(seg)
        if m_skip is None:
            break
        skip_tag = m_skip.group(1).upper()
        skip_in_quote = False
        pos = m_skip.end()
    return header_len, skip_tag, skip_in_quote, None


def _natural_metal_sort_key(name: str) -> tuple[int, int, str]:
    up = name.upper()
    m = _METAL_NUM_RE.search(up)
    if m:
        prefix = up[: m.start()]
        tier = 0 if prefix in ("M", "MET", "METAL", "ML") else 1
        return (tier, int(m.group(1)), up)
    return (2, 0, up)


def _compute_effective_pitch_dbu(entries: list[tuple[float, int, float]]) -> float | None:
    """Compute effective routing track pitch (in DBU) from all DEF `TRACKS` lines on one `(axis, layer)`."""
    dedup = list(dict.fromkeys(entries))
    series = [(s, n, p) for s, n, p in dedup if n >= 2 and p > 0]
    if not series:
        singles = sorted({round(s * 100.0) for s, n, _ in dedup if n >= 1})
        if len(singles) >= 2:
            diffs = [(singles[i + 1] - singles[i]) / 100.0 for i in range(len(singles) - 1) if singles[i + 1] > singles[i]]
            return (sum(diffs) / len(diffs)) if diffs else None
        return None
    if len(series) == 1:
        return series[0][2]

    intervals = sorted((s, s + n * p) for s, n, p in series)
    merged: list[tuple[float, float]] = []
    cur_lo, cur_hi = intervals[0]
    for lo, hi in intervals[1:]:
        if lo <= cur_hi:
            if hi > cur_hi:
                cur_hi = hi
        else:
            merged.append((cur_lo, cur_hi))
            cur_lo, cur_hi = lo, hi
    merged.append((cur_lo, cur_hi))

    u_lo, u_hi = max(merged, key=lambda iv: iv[1] - iv[0])
    span = u_hi - u_lo
    if span <= 0:
        return min(p for _, _, p in series)

    active = [(s, n, p) for s, n, p in series if s <= u_hi and s + n * p >= u_lo]
    est_total = sum(n for _, n, _ in active)
    if est_total <= 25_000:
        w_lo, w_hi = u_lo, u_hi
    else:
        mid = 0.5 * (u_lo + u_hi)
        covering = [e for e in active if e[0] <= mid <= e[0] + e[1] * e[2]] or active
        rho = sum(1.0 / p for _, _, p in covering)
        p_max_cov = max(p for _, _, p in covering)
        target_w = max(20.0 * p_max_cov, 8_000.0 / max(rho, 1e-12))
        w = min(span, target_w, 25_000.0 / max(rho, 1e-12))
        w_lo = max(u_lo, mid - 0.5 * w)
        w_hi = min(u_hi, mid + 0.5 * w)

    coords: set[int] = set()
    used_max_step = 0.0
    for s, n, p in active:
        if s > w_hi or s + (n - 1) * p < w_lo:
            continue
        k0 = max(0, math.ceil((w_lo - s) / p - 1e-12))
        k1 = min(n - 1, math.floor((w_hi - s) / p + 1e-12))
        if k1 < k0:
            continue
        if p > used_max_step:
            used_max_step = p
        for k in range(k0, k1 + 1):
            coords.add(int(round((s + k * p) * 100.0)))

    if len(coords) < 2:
        return min(p for _, _, p in active)

    pts = sorted(coords)
    max_gap = (used_max_step if used_max_step > 0 else max(p for _, _, p in active)) * 1.001
    valid_gaps = [
        (pts[i + 1] - pts[i]) / 100.0
        for i in range(len(pts) - 1)
        if 0 < (pts[i + 1] - pts[i]) / 100.0 <= max_gap
    ]
    if valid_gaps:
        return sum(valid_gaps) / len(valid_gaps)
    return min(p for _, _, p in active)


def _parse_def_header_tracks_and_nets_span(
    def_path: Path,
    default_dbu: float,
) -> tuple[float, dict[str, float], dict[str, float], tuple[int, int] | None]:
    """Read DEF header up to `NETS` for DBU and `TRACKS` pitches, and locate uncompressed `NETS` byte span."""
    dbu = default_dbu
    raw_tracks_h: dict[str, list[tuple[float, int, float]]] = {}  # from TRACKS Y -> horizontal tracks
    raw_tracks_v: dict[str, list[tuple[float, int, float]]] = {}  # from TRACKS X -> vertical tracks

    def _consume_tracks(chunk_bytes: bytes) -> None:
        for tm in _TRACKS_B_RE.finditer(chunk_bytes):
            axis = tm.group(1).upper()
            start_dbu = float(tm.group(2))
            count = int(tm.group(3))
            step_dbu = float(tm.group(4))
            if count <= 0 or (count >= 2 and step_dbu <= 0):
                continue
            raw_layers = tm.group(5).split()
            target = raw_tracks_v if axis == b"X" else raw_tracks_h
            entry = (start_dbu, count, step_dbu)
            for lb in raw_layers:
                lname = lb.replace(b"\\", b"").decode("utf-8", "replace").strip()
                if not lname:
                    continue
                target.setdefault(lname, []).append(entry)

    def _finalize_tracks(cur_dbu: float) -> tuple[dict[str, float], dict[str, float]]:
        inv = 1.0 / max(cur_dbu, 1.0)
        out_h: dict[str, float] = {}
        out_v: dict[str, float] = {}
        for lname, entries in raw_tracks_h.items():
            eff = _compute_effective_pitch_dbu(entries)
            if eff is not None and eff > 0:
                out_h[lname] = eff * inv
        for lname, entries in raw_tracks_v.items():
            eff = _compute_effective_pitch_dbu(entries)
            if eff is not None and eff > 0:
                out_v[lname] = eff * inv
        return out_h, out_v

    is_gz = def_path.name.lower().endswith(".gz")
    header_parts: list[bytes] = []
    header_cap = 32 * 1024 * 1024
    header_len = 0
    skip_tag: bytes | None = None
    skip_in_quote = False

    if is_gz:
        raw_read = 0
        tail = b""
        with gzip.open(def_path, "rb") as f:
            while True:
                chunk = f.read(2 * 1024 * 1024)
                if not chunk:
                    if tail:
                        header_len, skip_tag, skip_in_quote, _ = _append_def_header_piece_until_nets(
                            tail, header_parts, header_len, header_cap, skip_tag, skip_in_quote
                        )
                    break
                raw_read += len(chunk)
                work = tail + chunk
                last_nl = work.rfind(b"\n")
                if last_nl >= 0:
                    lines_blk = work[: last_nl + 1]
                    tail = work[last_nl + 1 :]
                else:
                    tail = work
                    continue
                header_len, skip_tag, skip_in_quote, nets_rel = _append_def_header_piece_until_nets(
                    lines_blk, header_parts, header_len, header_cap, skip_tag, skip_in_quote
                )
                if nets_rel is not None:
                    break
                if raw_read >= 16 * 1024 * 1024 and skip_tag in (b"COMPONENTS", b"SPECIALNETS"):
                    break
        hb = _sanitize_def_header_bytes(b"".join(header_parts))
        um = _UNITS_B_RE.search(hb)
        if um:
            dbu = float(um.group(1))
        _consume_tracks(hb)
        tracks_h, tracks_v = _finalize_tracks(dbu)
        return dbu, tracks_h, tracks_v, None

    file_size = def_path.stat().st_size
    nets_start: int | None = None
    nets_end: int | None = None
    in_header = True
    tail = b""
    block_off = 0
    with def_path.open("rb") as f:
        while True:
            chunk = f.read(ROUTING_CHUNK_BYTES)
            if not chunk:
                if tail:
                    if in_header:
                        header_len, skip_tag, skip_in_quote, nets_rel = _append_def_header_piece_until_nets(
                            tail, header_parts, header_len, header_cap, skip_tag, skip_in_quote
                        )
                        if nets_rel is not None:
                            nets_start = block_off + nets_rel
                            in_header = False
                            m_ne = _END_NETS_B_RE.search(tail, nets_rel)
                            if m_ne:
                                nets_end = block_off + m_ne.start()
                    else:
                        m_ne = _END_NETS_B_RE.search(tail)
                        if m_ne:
                            nets_end = block_off + m_ne.start()
                break
            work = tail + chunk
            last_nl = work.rfind(b"\n")
            if last_nl >= 0:
                lines_blk = work[: last_nl + 1]
                tail = work[last_nl + 1 :]
            else:
                tail = work
                continue
            if in_header:
                header_len, skip_tag, skip_in_quote, nets_rel = _append_def_header_piece_until_nets(
                    lines_blk, header_parts, header_len, header_cap, skip_tag, skip_in_quote
                )
                if nets_rel is not None:
                    nets_start = block_off + nets_rel
                    in_header = False
                    m_ne = _END_NETS_B_RE.search(lines_blk, nets_rel)
                    if m_ne:
                        nets_end = block_off + m_ne.start()
                        break
            else:
                m_ne = _END_NETS_B_RE.search(lines_blk)
                if m_ne:
                    nets_end = block_off + m_ne.start()
                    break
            block_off += len(lines_blk)

    hb = _sanitize_def_header_bytes(b"".join(header_parts))
    um = _UNITS_B_RE.search(hb)
    if um:
        dbu = float(um.group(1))
    _consume_tracks(hb)

    if nets_start is not None and nets_end is None:
        nets_end = file_size
    span = (nets_start, nets_end) if (nets_start is not None and nets_end is not None and nets_end > nets_start) else None
    tracks_h, tracks_v = _finalize_tracks(dbu)
    return dbu, tracks_h, tracks_v, span


def extract_routing_density_from_def(
    def_path: Path,
    scene: FloorplanScene,
    *,
    fp_ver: str,
    design_stage: str | None = None,
    grid_size: int | Literal["auto"] | None = None,
    workers: int | None = None,
) -> BuiltRoutingPack | None:
    """Stream DEF `TRACKS` + `NETS` routing via native Rust into an anonymized `DAFPRTG1` v1/v2 pack."""
    if not def_path.is_file():
        return None
    rs_mod_def = require_rust_accel()
    cols, rows = compute_adaptive_routing_dims(scene.die_bbox, grid_size)

    default_dbu = float(scene.stats.get("dbu") or 1000.0)
    dbu, tracks_h, tracks_v, nets_span = _parse_def_header_tracks_and_nets_span(def_path, default_dbu)

    die_x0, die_y0, die_x1, die_y1 = scene.die_bbox
    x0_dbu = die_x0 * dbu
    y0_dbu = die_y0 * dbu
    x1_dbu = die_x1 * dbu
    y1_dbu = die_y1 * dbu
    bin_w_dbu = max(1e-6, (x1_dbu - x0_dbu) / cols)
    bin_h_dbu = max(1e-6, (y1_dbu - y0_dbu) / rows)
    inv_bin_w = cols / max(1e-6, x1_dbu - x0_dbu)
    inv_bin_h = rows / max(1e-6, y1_dbu - y0_dbu)

    layer_grids: dict[str, array] = {}
    layer_stats: dict[str, list[int]] = {}

    is_gz = def_path.name.lower().endswith(".gz")
    if is_gz or nets_span is not None:
        n_workers = min(workers if workers is not None else (os.cpu_count() or 4), 16)
        ns_start, ns_end = nets_span if (not is_gz and nets_span is not None) else (0, 0)
        rs_grids, rs_stats = rs_mod_def.accumulate_def_routing_nets_rs(
            str(def_path),
            int(ns_start),
            int(ns_end),
            int(cols),
            int(rows),
            float(x0_dbu),
            float(y0_dbu),
            float(x1_dbu),
            float(y1_dbu),
            float(bin_w_dbu),
            float(bin_h_dbu),
            float(inv_bin_w),
            float(inv_bin_h),
            int(n_workers),
        )
        for lname, raw_b in rs_grids.items():
            arr = array("Q")
            arr.frombytes(raw_b)
            if sys.byteorder != "little":
                arr.byteswap()
            layer_grids[lname] = arr
        for lname, st in rs_stats.items():
            layer_stats[lname] = [int(st[0]), int(st[1]), int(st[2])]

    return _finalize_routing_pack_from_grids(
        layer_grids=layer_grids,
        layer_stats=layer_stats,
        tracks_h=tracks_h,
        tracks_v=tracks_v,
        dbu=dbu,
        scene=scene,
        fp_ver=fp_ver,
        design_stage=design_stage,
        cols=cols,
        rows=rows,
    )


def _finalize_routing_pack_from_grids(
    *,
    layer_grids: dict[str, array],
    layer_stats: dict[str, list[int]],
    tracks_h: dict[str, float],
    tracks_v: dict[str, float],
    dbu: float,
    scene: FloorplanScene,
    fp_ver: str,
    design_stage: str | None,
    cols: int,
    rows: int,
) -> BuiltRoutingPack | None:
    """Normalize accumulated DBU length grids into a `DAFPRTG1` v1/v2 pack (shared by single-pass dual extractor)."""
    rs_mod = require_rust_accel()
    n_bins = cols * rows
    die_x0, die_y0, die_x1, die_y1 = scene.die_bbox
    dw_um = max(1e-6, die_x1 - die_x0)
    dh_um = max(1e-6, die_y1 - die_y0)
    bin_um_w = dw_um / cols
    bin_um_h = dh_um / rows

    active_layers = [
        lname for lname in layer_grids
        if layer_stats.get(lname, [0, 0, 0])[0] > 0
    ]
    if not active_layers:
        return None
    active_layers.sort(key=_natural_metal_sort_key)

    inv_dbu = 1.0 / max(dbu, 1.0)
    bin_area_um2 = bin_um_w * bin_um_h

    per_layer_meta: list[tuple[str, Literal["H", "V"], float | None, float | None, int, float]] = []
    for lname in active_layers[:60]:
        segs, h_len, v_len = layer_stats[lname]
        ph = tracks_h.get(lname)
        pv = tracks_v.get(lname)
        if ph is not None and pv is None:
            if segs >= 100 and v_len > 4 * h_len:
                direction: Literal["H", "V"] = "V"
                pitch_um: float | None = None
            else:
                direction = "H"
                pitch_um = ph
        elif pv is not None and ph is None:
            if segs >= 100 and h_len > 4 * v_len:
                direction = "H"
                pitch_um = None
            else:
                direction = "V"
                pitch_um = pv
        elif ph is not None and pv is not None:
            if h_len >= v_len:
                direction = "H"
                pitch_um = ph
            else:
                direction = "V"
                pitch_um = pv
        else:
            direction = "H" if h_len >= v_len else "V"
            pitch_um = None
        bin_cap_dbu = (bin_area_um2 / pitch_um) * dbu if (pitch_um is not None and pitch_um > 0) else None
        wl_um = (h_len + v_len) * inv_dbu
        per_layer_meta.append((lname, direction, pitch_um, bin_cap_dbu, segs, wl_um))

    grid_bytes_list: list[bytes] = []
    bin_caps_list: list[float | None] = []
    dirs_list: list[int] = []
    for lname, direction, _pitch, bin_cap_dbu, _segs, _wl in per_layer_meta:
        g = layer_grids[lname]
        if g.typecode in ("I", "Q") and g.itemsize in (4, 8):
            if sys.byteorder != "little":
                g_le = array(g.typecode, g)
                g_le.byteswap()
                grid_bytes_list.append(g_le.tobytes())
            else:
                grid_bytes_list.append(g.tobytes())
        else:
            g_le = array("Q", g)
            if sys.byteorder != "little":
                g_le.byteswap()
            grid_bytes_list.append(g_le.tobytes())
        bin_caps_list.append(bin_cap_dbu)
        dirs_list.append(0 if direction == "H" else 1)

    rs_metals, rs_all, rs_h, rs_v = rs_mod.normalize_and_aggregate_routing_grids_rs(
        grid_bytes_list, bin_caps_list, dirs_list, n_bins, 0
    )
    metal_u8_by_name = {
        lname: bytearray(m_bytes)
        for (lname, *_), m_bytes in zip(per_layer_meta, rs_metals)
    }
    all_u8 = bytearray(rs_all)
    h_u8 = bytearray(rs_h)
    v_u8 = bytearray(rs_v)

    raw_layers: list[RawRoutingLayerGrid] = [
        RawRoutingLayerGrid(
            name="ALL",
            kind="all",
            direction="BOTH",
            grid_u8=all_u8,
            segment_count=sum(it[4] for it in per_layer_meta),
            wirelength_um=sum(it[5] for it in per_layer_meta),
        )
    ]
    h_subset = [it for it in per_layer_meta if it[1] == "H"]
    if h_subset:
        raw_layers.append(RawRoutingLayerGrid(
            name="H",
            kind="horizontal",
            direction="H",
            grid_u8=h_u8,
            segment_count=sum(it[4] for it in h_subset),
            wirelength_um=sum(it[5] for it in h_subset),
        ))
    v_subset = [it for it in per_layer_meta if it[1] == "V"]
    if v_subset:
        raw_layers.append(RawRoutingLayerGrid(
            name="V",
            kind="vertical",
            direction="V",
            grid_u8=v_u8,
            segment_count=sum(it[4] for it in v_subset),
            wirelength_um=sum(it[5] for it in v_subset),
        ))
    for lname, direction, pitch_um, _cap, segs, wl_um in per_layer_meta:
        raw_layers.append(RawRoutingLayerGrid(
            name=lname,
            kind="metal",
            direction=direction,
            grid_u8=metal_u8_by_name[lname],
            pitch_um=pitch_um,
            segment_count=segs,
            wirelength_um=wl_um,
        ))

    return build_routing_pack_artifacts(
        fp_ver=fp_ver,
        design_name=scene.design_name,
        source_tool="def",
        metric_kind="track_util_pct",
        die_bbox_um=scene.die_bbox,
        grid_cols=cols,
        grid_rows=rows,
        raw_layers=raw_layers,
        design_stage=design_stage,
    )


def extract_routing_density_from_dump(
    dump_path: Path,
    scene: FloorplanScene,
    *,
    fp_ver: str,
    design_stage: str | None = None,
    grid_size: int | Literal["auto"] | None = None,
) -> BuiltRoutingPack | None:
    """Parse EDA GCell congestion dump (JSON/TSV/.gz from ICC2/FC or Innovus) via native Rust onto `DAFPRTG1`."""
    if not dump_path.is_file():
        return None
    rs_mod_dump = require_rust_accel()
    cols, rows = compute_adaptive_routing_dims(scene.die_bbox, grid_size)
    rs_res = rs_mod_dump.parse_routing_dump_rs(
        str(dump_path),
        (
            float(scene.die_bbox[0]),
            float(scene.die_bbox[1]),
            float(scene.die_bbox[2]),
            float(scene.die_bbox[3]),
        ),
        int(cols),
        int(rows),
        int(MIN_ROUTING_GRID_SIZE),
        int(MAX_ROUTING_GRID_SIZE),
    )
    if rs_res is None:
        return None
    raw_layers_rs = [
        RawRoutingLayerGrid(
            name=lname,
            kind=lkind,
            direction=ldir,
            grid_u8=bytearray(gbytes),
            pitch_um=lpitch,
        )
        for lname, lkind, ldir, lpitch, gbytes in rs_res["layers"]
    ]
    return build_routing_pack_artifacts(
        fp_ver=fp_ver,
        design_name=scene.design_name,
        source_tool=rs_res["source_tool"],
        metric_kind="congestion_pct",
        die_bbox_um=scene.die_bbox,
        grid_cols=int(rs_res["cols"]),
        grid_rows=int(rs_res["rows"]),
        raw_layers=raw_layers_rs,
        design_stage=design_stage,
    )


def extract_and_build_routing_pack(
    *,
    def_path: Path | None,
    scene: FloorplanScene,
    fp_ver: str,
    design_stage: str | None = None,
    routing_dump_path: Path | None = None,
    grid_size: int | Literal["auto"] | None = None,
    workers: int | None = None,
) -> BuiltRoutingPack | None:
    """High-level VWP orchestrator producing an anonymized `DAFPRTG1` v1/v2 pack."""
    if routing_dump_path is not None and routing_dump_path.is_file():
        return extract_routing_density_from_dump(
            routing_dump_path,
            scene,
            fp_ver=fp_ver,
            design_stage=design_stage,
            grid_size=grid_size,
        )
    if def_path is not None and def_path.is_file():
        return extract_routing_density_from_def(
            def_path,
            scene,
            fp_ver=fp_ver,
            design_stage=design_stage,
            grid_size=grid_size,
            workers=workers,
        )
    return None
