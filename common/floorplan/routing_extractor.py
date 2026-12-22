"""Fast local 512x512 Routing Density / Congestion extractor (DEF `+ ROUTED` streaming + EDA congestion dump).

Runs strictly locally on VWP. Streams DEF `TRACKS` + `NETS` (`+ ROUTED`/`+ FIXED`) in parallel
across `fork` workers (for large uncompressed DEFs) into compact uint64 DBU length grids, normalizes
by exact per-layer `TRACKS` pitch capacity, and emits an anonymized `DAFPRTG1` v1 pack (`<= 3.5 MiB`/part).

SECURITY BOUNDARY:
- Raw DEF/LEF/EDA congestion dumps remain local on VWP and are NEVER uploaded.
- `SPECIALNETS` (PG stripes/mesh) are never scanned.
- Signal net names, std-cell instance names, and library masters are never stored.
"""
from __future__ import annotations

from array import array
import gzip
import json
import math
import multiprocessing
import os
from pathlib import Path
import re
import sys
from typing import Any, Literal

from ._rust_accel import get_rust_accel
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

PARALLEL_ROUTING_NETS_MIN_BYTES = 8 * 1024 * 1024  # 8 MiB NETS section triggers fork workers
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
    """Strip DEF `#...` line comments and mask `"..."` string interiors in O(N) via C `bytes.find`.

    - Outside quotes: `#` at start-of-buffer or preceded by ASCII whitespace strips to right before `\\n`
      (identifiers such as `gen#0` or escaped `\\#` are preserved intact).
    - Outside comments: unescaped `"` masks the string body through the matching unescaped `"` (or EOF
      if truncated) to `""`, preventing tokens inside quoted strings (e.g. Innovus
      `DESIGN TRACKPROPERTIES STRING " TRACKS ... LAYER M1 WIDTH 70 ;" ;` or `+ PROPERTY ... "..."`)
      from being misparsed as DEF statements, keywords, or metal layer names.
    """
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
    """Append DEF header bytes up to `NETS`, skipping `COMPONENTS`/`SPECIALNETS`/`PROPERTYDEFINITIONS`/`BEGINEXT`.

    Returns `(new_header_len, new_skip_tag, new_skip_in_quote, nets_body_rel_offset_or_None)`.
    """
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

# Single-pass C-level tokenizer for DEF `NETS` routed geometry:
# - group 1: `+ ROUTED|FIXED|COVER <layer>` (enters routed clause, resets polyline cursor)
# - group 2: `NEW <layer>` (switches layer inside routed clause, resets polyline cursor)
# - group 3, 4: `( <x|*> <y|*> [ext] )` (polyline point)
# - group 5: `VIRTUAL` (breaks polyline continuity without exiting routed clause)
# - `RECT ( ... )` (patch shape; consumed without disturbing polyline cursor)
# - `+ USE|SOURCE|...` or `;` (exits routed clause)
_NETS_ROUTE_TOK_B_RE = re.compile(
    rb"\+\s*(?:ROUTED|FIXED|COVER)\s+([A-Za-z0-9_./\\-]+)"
    rb"|\bNEW\s+([A-Za-z0-9_./\\-]+)"
    rb"|\bRECT\s+(?:MASK\s+\d+\s+)?\(\s*[+-]?\d+\s+[+-]?\d+\s*\)\s*\([^)]*\)"
    rb"|\bRECT\s+(?:MASK\s+\d+\s+)?\([^)]*\)"
    rb"|(\bVIRTUAL\b)"
    rb"|\(\s*([+-]?\d+|\*)\s+([+-]?\d+|\*)(?:\s+[+-]?\d+)?\s*\)"
    rb"|\+\s*(?:USE|SOURCE|WEIGHT|PROPERTY|NONDEFAULTRULE|SHIELDNET|ORIGINAL|PATTERN|ESTCAP|XTALK|FIXEDBUMP|SUBNET|VPIN|NOSHIELD)\b"
    rb"|;",
    re.IGNORECASE,
)


def _open_text_maybe_gz(path: Path) -> str:
    if path.name.lower().endswith(".gz"):
        with gzip.open(path, "rt", encoding="utf-8-sig", errors="replace") as f:
            return f.read()
    return path.read_text(encoding="utf-8-sig", errors="replace")


def _natural_metal_sort_key(name: str) -> tuple[int, int, str]:
    up = name.upper()
    m = _METAL_NUM_RE.search(up)
    if m:
        prefix = up[: m.start()]
        # Standard metal names (M1/MET1/METAL1) come before special/unknown layers
        tier = 0 if prefix in ("M", "MET", "METAL", "ML") else 1
        return (tier, int(m.group(1)), up)
    return (2, 0, up)


def _compute_effective_pitch_dbu(entries: list[tuple[float, int, float]]) -> float | None:
    """Compute effective routing track pitch (in DBU) from all DEF `TRACKS` lines on one `(axis, layer)`.

    Handles:
    - Single uniform `TRACKS` line (O(1) fast path -> `step_dbu`).
    - Multi-patterning `MASK <n> SAMEMASK` interleaved series (e.g. 2x or 3x `STEP`).
    - Non-uniform repeating track patterns (e.g. 14–16 interleaved lines with cell-row period `STEP 1344`).
    - Disjoint spatial regions / macro cutouts and coincident duplicate track definitions.
    """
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

    # Merge covered intervals `[start, start + count * step]` to find the dominant contiguous span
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
    # Raw TRACKS series in DBU: (start_dbu, count, step_dbu) per layer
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
        # For gzipped DEF, read header up to NETS (or stop once bulky COMPONENTS exceeds 16 MiB)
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

    # Uncompressed DEF: collect clean header before NETS + exact [nets_start, nets_end] byte offsets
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


def _split_semicolon_slices(def_path: Path, start: int, end: int, n_workers: int) -> list[tuple[int, int]]:
    """Split uncompressed DEF `[start, end)` byte range along `;` net boundaries for parallel workers."""
    total = end - start
    if n_workers <= 1 or total < PARALLEL_ROUTING_NETS_MIN_BYTES:
        return [(start, end)]
    actual_w = max(1, min(n_workers, total // (4 * 1024 * 1024) or 1))
    if actual_w <= 1:
        return [(start, end)]
    step = total // actual_w
    slices: list[tuple[int, int]] = []
    cur = start
    with def_path.open("rb") as f:
        for wi in range(1, actual_w):
            probe = start + wi * step
            if probe <= cur or probe >= end:
                continue
            f.seek(probe)
            # Advance to next semicolon so no DEF net statement is split across workers
            found_off: int | None = None
            pos = probe
            while pos < end:
                blk = f.read(min(65536, end - pos))
                if not blk:
                    break
                si = blk.find(b";")
                if si >= 0:
                    found_off = pos + si + 1
                    break
                pos += len(blk)
            if found_off is not None and found_off > cur and found_off < end:
                slices.append((cur, found_off))
                cur = found_off
    if cur < end:
        slices.append((cur, end))
    return slices


def _accumulate_nets_bytes(
    data: bytes,
    *,
    cols: int,
    rows: int,
    x0_dbu: float,
    y0_dbu: float,
    x1_dbu: float,
    y1_dbu: float,
    bin_w_dbu: float,
    bin_h_dbu: float,
    inv_bin_w: float,
    inv_bin_h: float,
    layer_grids: dict[str, array],
    layer_stats: dict[str, list[int]],  # [seg_count, h_len_dbu, v_len_dbu]
) -> None:
    """Scan a semicolon-aligned DEF `NETS` chunk and accumulate exact DBU wirelengths into 512x512 bins."""
    n_bins = cols * rows
    int_bin_w = max(1, int(round(bin_w_dbu)))
    int_bin_h = max(1, int(round(bin_h_dbu)))
    max_gx = cols - 1
    max_gy = rows - 1

    in_routed = False
    cur_grid: array | None = None
    cur_stat: list[int] | None = None
    cur_x: int | None = None
    cur_y: int | None = None
    layer_cache: dict[bytes, tuple[array, list[int]]] = {}

    def _select_layer(raw_lb: bytes) -> tuple[array, list[int]]:
        cached = layer_cache.get(raw_lb)
        if cached is not None:
            return cached
        lname = raw_lb.replace(b"\\", b"").decode("utf-8", "replace")
        g = layer_grids.get(lname)
        if g is None:
            g = array("Q", [0]) * n_bins
            layer_grids[lname] = g
            st = [0, 0, 0]
            layer_stats[lname] = st
        else:
            st = layer_stats[lname]
        pair = (g, st)
        layer_cache[raw_lb] = pair
        return pair

    if b'"' in data or b"#" in data:
        data = _strip_def_comments_and_quotes(data)
    for m in _NETS_ROUTE_TOK_B_RE.finditer(data):
        g1 = m.group(1)
        if g1 is not None:
            in_routed = True
            cur_grid, cur_stat = _select_layer(g1)
            cur_x = None
            cur_y = None
            continue
        g2 = m.group(2)
        if g2 is not None:
            if in_routed:
                cur_grid, cur_stat = _select_layer(g2)
                cur_x = None
                cur_y = None
            continue
        gx_tok = m.group(4)
        if gx_tok is not None:
            if not in_routed or cur_grid is None or cur_stat is None:
                continue
            gy_tok = m.group(5)
            nx = cur_x if gx_tok == b"*" else int(gx_tok)
            ny = cur_y if gy_tok == b"*" else int(gy_tok)
            if nx is None or ny is None:
                continue
            if cur_x is not None and cur_y is not None:
                ax, ay = cur_x, cur_y
                if ay == ny:
                    if ax != nx and y0_dbu <= ay <= y1_dbu:
                        lo = ax if ax < nx else nx
                        hi = nx if ax < nx else ax
                        if hi > x0_dbu and lo < x1_dbu:
                            if lo < x0_dbu:
                                lo = int(x0_dbu)
                            if hi > x1_dbu:
                                hi = int(x1_dbu)
                            seg_len = hi - lo
                            if seg_len > 0:
                                cur_stat[0] += 1
                                cur_stat[1] += seg_len
                                gy = int((ay - y0_dbu) * inv_bin_h)
                                if gy > max_gy:
                                    gy = max_gy
                                elif gy < 0:
                                    gy = 0
                                gx0 = int((lo - x0_dbu) * inv_bin_w)
                                gx1 = int((hi - x0_dbu) * inv_bin_w)
                                if gx0 < 0:
                                    gx0 = 0
                                elif gx0 > max_gx:
                                    gx0 = max_gx
                                if gx1 < 0:
                                    gx1 = 0
                                elif gx1 > max_gx:
                                    gx1 = max_gx
                                roff = gy * cols
                                if gx0 == gx1:
                                    cur_grid[roff + gx0] += seg_len
                                else:
                                    e0 = int(x0_dbu + (gx0 + 1) * bin_w_dbu) - lo
                                    if e0 > 0:
                                        cur_grid[roff + gx0] += e0
                                    e1 = hi - int(x0_dbu + gx1 * bin_w_dbu)
                                    if e1 > 0:
                                        cur_grid[roff + gx1] += e1
                                    for gx in range(gx0 + 1, gx1):
                                        cur_grid[roff + gx] += int_bin_w
                elif ax == nx:
                    if x0_dbu <= ax <= x1_dbu:
                        lo = ay if ay < ny else ny
                        hi = ny if ay < ny else ay
                        if hi > y0_dbu and lo < y1_dbu:
                            if lo < y0_dbu:
                                lo = int(y0_dbu)
                            if hi > y1_dbu:
                                hi = int(y1_dbu)
                            seg_len = hi - lo
                            if seg_len > 0:
                                cur_stat[0] += 1
                                cur_stat[2] += seg_len
                                gx = int((ax - x0_dbu) * inv_bin_w)
                                if gx > max_gx:
                                    gx = max_gx
                                elif gx < 0:
                                    gx = 0
                                gy0 = int((lo - y0_dbu) * inv_bin_h)
                                gy1 = int((hi - y0_dbu) * inv_bin_h)
                                if gy0 < 0:
                                    gy0 = 0
                                elif gy0 > max_gy:
                                    gy0 = max_gy
                                if gy1 < 0:
                                    gy1 = 0
                                elif gy1 > max_gy:
                                    gy1 = max_gy
                                if gy0 == gy1:
                                    cur_grid[gy0 * cols + gx] += seg_len
                                else:
                                    e0 = int(y0_dbu + (gy0 + 1) * bin_h_dbu) - lo
                                    if e0 > 0:
                                        cur_grid[gy0 * cols + gx] += e0
                                    e1 = hi - int(y0_dbu + gy1 * bin_h_dbu)
                                    if e1 > 0:
                                        cur_grid[gy1 * cols + gx] += e1
                                    for gy in range(gy0 + 1, gy1):
                                        cur_grid[gy * cols + gx] += int_bin_h
                else:
                    # Rare 45-degree / diagonal wire segment
                    dx = nx - ax
                    dy = ny - ay
                    seg_len_f = math.hypot(dx, dy)
                    seg_len = int(round(seg_len_f))
                    if seg_len > 0:
                        cur_stat[0] += 1
                        if abs(dx) >= abs(dy):
                            cur_stat[1] += seg_len
                        else:
                            cur_stat[2] += seg_len
                        steps = max(1, min(64, int(max(abs(dx) * inv_bin_w, abs(dy) * inv_bin_h)) + 1))
                        part_len = max(1, seg_len // steps)
                        for s_i in range(steps):
                            t = (s_i + 0.5) / steps
                            sx = ax + dx * t
                            sy = ay + dy * t
                            if x0_dbu <= sx <= x1_dbu and y0_dbu <= sy <= y1_dbu:
                                gx = int((sx - x0_dbu) * inv_bin_w)
                                gy = int((sy - y0_dbu) * inv_bin_h)
                                if 0 <= gx <= max_gx and 0 <= gy <= max_gy:
                                    cur_grid[gy * cols + gx] += part_len
            cur_x = nx
            cur_y = ny
            continue
        if m.group(3) is not None:
            # VIRTUAL breaks polyline continuity without closing the routed clause
            cur_x = None
            cur_y = None
            continue
        # Either RECT(...) or end of routed clause (`+ USE/...` or `;`)
        tok0 = data[m.start()]
        if tok0 in (43, 59):  # '+' or ';'
            in_routed = False
            cur_x = None
            cur_y = None


_ROUTING_FORK_CTX: dict[str, Any] = {}


def _routing_slice_worker(slice_bounds: tuple[int, int]) -> tuple[dict[str, bytes], dict[str, list[int]]]:
    ctx = _ROUTING_FORK_CTX
    def_path: Path = ctx["def_path"]
    cols: int = ctx["cols"]
    rows: int = ctx["rows"]
    x0_dbu: float = ctx["x0_dbu"]
    y0_dbu: float = ctx["y0_dbu"]
    x1_dbu: float = ctx["x1_dbu"]
    y1_dbu: float = ctx["y1_dbu"]
    bin_w_dbu: float = ctx["bin_w_dbu"]
    bin_h_dbu: float = ctx["bin_h_dbu"]
    inv_bin_w: float = ctx["inv_bin_w"]
    inv_bin_h: float = ctx["inv_bin_h"]

    layer_grids: dict[str, array] = {}
    layer_stats: dict[str, list[int]] = {}
    start, end = slice_bounds
    rem = end - start
    buf = bytearray()
    with def_path.open("rb") as f:
        f.seek(start)
        while rem > 0:
            chunk = f.read(min(ROUTING_CHUNK_BYTES, rem))
            if not chunk:
                break
            rem -= len(chunk)
            buf.extend(chunk)
            if rem > 0:
                last_semi = buf.rfind(b";")
                if last_semi < 0:
                    continue
                work = bytes(buf[: last_semi + 1])
                del buf[: last_semi + 1]
            else:
                work = bytes(buf)
                buf.clear()
            if b"ROUTED" in work or b"FIXED" in work or b"COVER" in work or b"routed" in work:
                _accumulate_nets_bytes(
                    work,
                    cols=cols,
                    rows=rows,
                    x0_dbu=x0_dbu,
                    y0_dbu=y0_dbu,
                    x1_dbu=x1_dbu,
                    y1_dbu=y1_dbu,
                    bin_w_dbu=bin_w_dbu,
                    bin_h_dbu=bin_h_dbu,
                    inv_bin_w=inv_bin_w,
                    inv_bin_h=inv_bin_h,
                    layer_grids=layer_grids,
                    layer_stats=layer_stats,
                )
    return {k: g.tobytes() for k, g in layer_grids.items()}, layer_stats


def _normalize_length_grid_to_u8(
    grid_dbu: array,
    *,
    bin_cap_dbu: float | None,
) -> bytearray:
    """Convert uint64 DBU length grid to `u8` (0..255%) utilization."""
    n = len(grid_dbu)
    out = bytearray(n)
    if bin_cap_dbu is not None and bin_cap_dbu > 0:
        scale = 100.0 / bin_cap_dbu
        for i in range(n):
            v = grid_dbu[i]
            if v:
                pct = int(v * scale + 0.5)
                out[i] = 255 if pct > 255 else (1 if pct == 0 else pct)
        return out

    # Fallback when TRACKS pitch is missing: map P99 non-zero bin length to 90%
    nz = [v for v in grid_dbu if v]
    if not nz:
        return out
    nz.sort()
    p99 = nz[min(len(nz) - 1, int(len(nz) * 0.99))]
    if p99 <= 0:
        return out
    scale = 90.0 / float(p99)
    for i in range(n):
        v = grid_dbu[i]
        if v:
            pct = int(v * scale + 0.5)
            out[i] = 255 if pct > 255 else (1 if pct == 0 else pct)
    return out


def extract_routing_density_from_def(
    def_path: Path,
    scene: FloorplanScene,
    *,
    fp_ver: str,
    design_stage: str | None = None,
    grid_size: int | Literal["auto"] | None = None,
    workers: int | None = None,
) -> BuiltRoutingPack | None:
    """Stream DEF `TRACKS` + `NETS` routing into an anonymized `DAFPRTG1` v1/v2 pack."""
    if not def_path.is_file():
        return None
    cols, rows = compute_adaptive_routing_dims(scene.die_bbox, grid_size)
    n_bins = cols * rows

    default_dbu = float(scene.stats.get("dbu") or 1000.0)
    dbu, tracks_h, tracks_v, nets_span = _parse_def_header_tracks_and_nets_span(def_path, default_dbu)

    die_x0, die_y0, die_x1, die_y1 = scene.die_bbox
    dw_um = max(1e-6, die_x1 - die_x0)
    dh_um = max(1e-6, die_y1 - die_y0)
    bin_um_w = dw_um / cols
    bin_um_h = dh_um / rows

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
    n_workers = min(workers if workers is not None else (os.cpu_count() or 4), 16)
    used_rust_nets = False
    rs_mod_def = get_rust_accel()
    if rs_mod_def is not None and hasattr(rs_mod_def, "accumulate_def_routing_nets_rs"):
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
        used_rust_nets = True

    can_fork = hasattr(os, "fork") and "fork" in multiprocessing.get_all_start_methods()

    if not used_rust_nets and not is_gz and nets_span is not None:
        n_start, n_end = nets_span
        slices = _split_semicolon_slices(def_path, n_start, n_end, n_workers if can_fork else 1)
        ctx = {
            "def_path": def_path,
            "cols": cols,
            "rows": rows,
            "x0_dbu": x0_dbu,
            "y0_dbu": y0_dbu,
            "x1_dbu": x1_dbu,
            "y1_dbu": y1_dbu,
            "bin_w_dbu": bin_w_dbu,
            "bin_h_dbu": bin_h_dbu,
            "inv_bin_w": inv_bin_w,
            "inv_bin_h": inv_bin_h,
        }
        if len(slices) >= 2 and can_fork:
            _ROUTING_FORK_CTX.clear()
            _ROUTING_FORK_CTX.update(ctx)
            try:
                mp_ctx = multiprocessing.get_context("fork")
                with mp_ctx.Pool(processes=min(len(slices), n_workers)) as pool:
                    results = pool.map(_routing_slice_worker, slices)
            finally:
                _ROUTING_FORK_CTX.clear()
            for part_grids_b, part_stats in results:
                for lname, raw_b in part_grids_b.items():
                    arr = array("Q")
                    arr.frombytes(raw_b)
                    dst = layer_grids.get(lname)
                    if dst is None:
                        layer_grids[lname] = arr
                    else:
                        for i in range(n_bins):
                            v = arr[i]
                            if v:
                                dst[i] += v
                for lname, st in part_stats.items():
                    dst_s = layer_stats.get(lname)
                    if dst_s is None:
                        layer_stats[lname] = [st[0], st[1], st[2]]
                    else:
                        dst_s[0] += st[0]
                        dst_s[1] += st[1]
                        dst_s[2] += st[2]
        else:
            _ROUTING_FORK_CTX.clear()
            _ROUTING_FORK_CTX.update(ctx)
            try:
                part_grids_b, part_stats = _routing_slice_worker((n_start, n_end))
            finally:
                _ROUTING_FORK_CTX.clear()
            for lname, raw_b in part_grids_b.items():
                arr = array("Q")
                arr.frombytes(raw_b)
                layer_grids[lname] = arr
            layer_stats = part_stats
    elif not used_rust_nets:
        # Streaming `.def.gz` (or fallback if NETS span wasn't found in header scan)
        in_nets = False
        buf = bytearray()
        opener = gzip.open if is_gz else open
        with opener(def_path, "rb") as f:
            while True:
                chunk = f.read(ROUTING_CHUNK_BYTES)
                if not chunk:
                    break
                if not in_nets:
                    scan = bytes(buf[-128:]) + chunk
                    m_start = _NETS_START_B_RE.search(scan)
                    if m_start:
                        in_nets = True
                        buf = bytearray(scan[m_start.end() :])
                    else:
                        buf = bytearray(scan[-128:])
                        continue
                else:
                    buf.extend(chunk)
                m_end = _END_NETS_B_RE.search(buf)
                if m_end:
                    work = bytes(buf[: m_end.start()])
                    in_nets = False
                else:
                    last_semi = buf.rfind(b";")
                    if last_semi < 0:
                        continue
                    work = bytes(buf[: last_semi + 1])
                    del buf[: last_semi + 1]
                if b"ROUTED" in work or b"FIXED" in work or b"COVER" in work or b"routed" in work:
                    _accumulate_nets_bytes(
                        work,
                        cols=cols,
                        rows=rows,
                        x0_dbu=x0_dbu,
                        y0_dbu=y0_dbu,
                        x1_dbu=x1_dbu,
                        y1_dbu=y1_dbu,
                        bin_w_dbu=bin_w_dbu,
                        bin_h_dbu=bin_h_dbu,
                        inv_bin_w=inv_bin_w,
                        inv_bin_h=inv_bin_h,
                        layer_grids=layer_grids,
                        layer_stats=layer_stats,
                    )
                if not in_nets:
                    break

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
    """Normalize accumulated DBU length grids into a `DAFPRTG1` v1 pack (shared by single-pass dual extractor)."""
    n_bins = cols * rows
    die_x0, die_y0, die_x1, die_y1 = scene.die_bbox
    dw_um = max(1e-6, die_x1 - die_x0)
    dh_um = max(1e-6, die_y1 - die_y0)
    bin_um_w = dw_um / cols
    bin_um_h = dh_um / rows

    # Filter out layers with zero wire segments
    active_layers = [
        lname for lname in layer_grids
        if layer_stats.get(lname, [0, 0, 0])[0] > 0
    ]
    if not active_layers:
        return None
    active_layers.sort(key=_natural_metal_sort_key)

    inv_dbu = 1.0 / max(dbu, 1.0)
    bin_area_um2 = bin_um_w * bin_um_h

    # Resolve per-layer preferred direction and track capacity
    per_layer_meta: list[tuple[str, Literal["H", "V"], float | None, float | None, int, float]] = []
    for lname in active_layers[:60]:
        segs, h_len, v_len = layer_stats[lname]
        ph = tracks_h.get(lname)
        pv = tracks_v.get(lname)
        if ph is not None and pv is None:
            # Guard against DEFs that only emitted coarse non-preferred tracks on one axis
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

    # Build aggregate ALL / H / V grids (Rayon Rust fast path with pure-Python fallback)
    all_u8 = bytearray(n_bins)
    h_u8 = bytearray(n_bins)
    v_u8 = bytearray(n_bins)
    metal_u8_by_name: dict[str, bytearray] = {}

    rs_mod = get_rust_accel()
    if rs_mod is not None and hasattr(rs_mod, "normalize_and_aggregate_routing_grids_rs") and per_layer_meta:
        grid_bytes_list: list[bytes] = []
        bin_caps_list: list[float | None] = []
        dirs_list: list[int] = []
        for lname, direction, _pitch, bin_cap_dbu, _segs, _wl in per_layer_meta:
            g = layer_grids[lname]
            # Rust supports both 4-byte unsigned (u32, e.g. from RsNetRouteStore) and 8-byte unsigned (u64) LE grids.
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
        for (lname, *_), m_bytes in zip(per_layer_meta, rs_metals):
            metal_u8_by_name[lname] = bytearray(m_bytes)
        all_u8 = bytearray(rs_all)
        h_u8 = bytearray(rs_h)
        v_u8 = bytearray(rs_v)

        def _build_aggregate(subset: list[tuple[str, Literal["H", "V"], float | None, float | None, int, float]], target: bytearray) -> tuple[int, float]:
            if not subset:
                return (0, 0.0)
            return (sum(it[4] for it in subset), sum(it[5] for it in subset))
    else:
        for lname, _dir, _pitch, bin_cap_dbu, _segs, _wl in per_layer_meta:
            metal_u8_by_name[lname] = _normalize_length_grid_to_u8(layer_grids[lname], bin_cap_dbu=bin_cap_dbu)

        def _build_aggregate(subset: list[tuple[str, Literal["H", "V"], float | None, float | None, int, float]], target: bytearray) -> tuple[int, float]:
            if not subset:
                return (0, 0.0)
            tot_segs = sum(it[4] for it in subset)
            tot_wl = sum(it[5] for it in subset)
            with_cap = [it for it in subset if it[3] is not None and it[3] > 0]
            if len(with_cap) == len(subset):
                total_cap = sum(it[3] for it in with_cap if it[3] is not None)
                scale = 100.0 / max(1e-6, total_cap)
                grids = [layer_grids[it[0]] for it in subset]
                for i in range(n_bins):
                    s_dbu = 0
                    for g in grids:
                        s_dbu += g[i]
                    if s_dbu:
                        pct = int(s_dbu * scale + 0.5)
                        target[i] = 255 if pct > 255 else (1 if pct == 0 else pct)
            else:
                grids_u8 = [metal_u8_by_name[it[0]] for it in subset]
                n_g = len(grids_u8)
                for i in range(n_bins):
                    s_pct = 0
                    for g in grids_u8:
                        s_pct += g[i]
                    if s_pct:
                        target[i] = min(255, int(s_pct / n_g + 0.5))
            return (tot_segs, tot_wl)

    raw_layers: list[RawRoutingLayerGrid] = []
    all_segs, all_wl = _build_aggregate(per_layer_meta, all_u8)
    raw_layers.append(RawRoutingLayerGrid(
        name="ALL",
        kind="all",
        direction="BOTH",
        grid_u8=all_u8,
        segment_count=all_segs,
        wirelength_um=all_wl,
    ))
    h_subset = [it for it in per_layer_meta if it[1] == "H"]
    if h_subset:
        h_segs, h_wl = _build_aggregate(h_subset, h_u8)
        raw_layers.append(RawRoutingLayerGrid(
            name="H",
            kind="horizontal",
            direction="H",
            grid_u8=h_u8,
            segment_count=h_segs,
            wirelength_um=h_wl,
        ))
    v_subset = [it for it in per_layer_meta if it[1] == "V"]
    if v_subset:
        v_segs, v_wl = _build_aggregate(v_subset, v_u8)
        raw_layers.append(RawRoutingLayerGrid(
            name="V",
            kind="vertical",
            direction="V",
            grid_u8=v_u8,
            segment_count=v_segs,
            wirelength_um=v_wl,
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
    """Parse EDA GCell congestion dump (JSON/TSV/.gz from ICC2/FC or Innovus) onto a `DAFPRTG1` v1/v2 pack.

    Supported TSV formats:
      # TOOL=icc2|fc|innovus
      LAYER   <name> <H|V|BOTH> [pitch_um]
      GCELL   <layer> <x_um> <y_um> <demand> <capacity>
      BIN     <layer> <gx> <gy> <pct>

    Supported JSON format:
      { "tool": "icc2", "grid_cols": 512, "grid_rows": 512,
        "layers": [{ "name": "M2", "direction": "H", "pitch_um": 0.12, "values": [0..255, ...] }] }
      or { "tool": "icc2", "cells": [{ "layer": "M2", "x": 120.5, "y": 40.0, "demand": 8, "capacity": 10 }] }
    """
    if not dump_path.is_file():
        return None
    cols, rows = compute_adaptive_routing_dims(scene.die_bbox, grid_size)
    rs_mod_dump = get_rust_accel()
    if rs_mod_dump is not None and hasattr(rs_mod_dump, "parse_routing_dump_rs"):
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
    text = _open_text_maybe_gz(dump_path)
    die_x0, die_y0, die_x1, die_y1 = scene.die_bbox
    inv_w = cols / max(1e-6, die_x1 - die_x0)
    inv_h = rows / max(1e-6, die_y1 - die_y0)

    source_tool: Literal["def", "icc2", "fc", "innovus", "mixed"] = "icc2"
    layer_dirs: dict[str, Literal["H", "V", "BOTH"]] = {}
    layer_pitches: dict[str, float] = {}
    layer_dem: dict[str, array] = {}
    layer_cap: dict[str, array] = {}
    direct_u8: dict[str, bytearray] = {}

    def _ensure_dc(lname: str) -> tuple[array, array]:
        d = layer_dem.get(lname)
        if d is None:
            d = array("f", [0.0]) * (cols * rows)
            c = array("f", [0.0]) * (cols * rows)
            layer_dem[lname] = d
            layer_cap[lname] = c
            return d, c
        return d, layer_cap[lname]

    lower = dump_path.name.lower()
    if lower.endswith((".json", ".json.gz")):
        raw = json.loads(text)
        t_raw = str(raw.get("tool") or raw.get("source_tool") or "icc2").strip().lower()
        if t_raw in ("def", "icc2", "fc", "innovus", "mixed"):
            source_tool = t_raw  # type: ignore[assignment]
        if raw.get("grid_cols") and raw.get("grid_rows"):
            cols = max(MIN_ROUTING_GRID_SIZE, min(MAX_ROUTING_GRID_SIZE, int(raw["grid_cols"])))
            rows = max(MIN_ROUTING_GRID_SIZE, min(MAX_ROUTING_GRID_SIZE, int(raw["grid_rows"])))
            inv_w = cols / max(1e-6, die_x1 - die_x0)
            inv_h = rows / max(1e-6, die_y1 - die_y0)
        for item in raw.get("layers") or []:
            if not isinstance(item, dict) or not item.get("name"):
                continue
            lname = str(item["name"]).strip()[:64]
            d_raw = str(item.get("direction") or "BOTH").strip().upper()
            layer_dirs[lname] = d_raw if d_raw in ("H", "V", "BOTH") else "BOTH"  # type: ignore[assignment]
            if item.get("pitch_um"):
                layer_pitches[lname] = float(item["pitch_um"])
            vals = item.get("values")
            if isinstance(vals, list) and len(vals) == cols * rows:
                direct_u8[lname] = bytearray(max(0, min(255, int(round(float(v))))) for v in vals)
        for cell in raw.get("cells") or []:
            if not isinstance(cell, dict) or not cell.get("layer"):
                continue
            lname = str(cell["layer"]).strip()[:64]
            gx = int((float(cell["x"]) - die_x0) * inv_w)
            gy = int((float(cell["y"]) - die_y0) * inv_h)
            if 0 <= gx < cols and 0 <= gy < rows:
                d_arr, c_arr = _ensure_dc(lname)
                bi = gy * cols + gx
                d_arr[bi] += max(0.0, float(cell.get("demand") or 0.0))
                c_arr[bi] += max(0.0, float(cell.get("capacity") or 0.0))
    else:
        for line in text.splitlines():
            s = line.strip()
            if not s:
                continue
            if s.startswith("#"):
                mt = re.search(r"TOOL\s*=\s*(\S+)", s, re.IGNORECASE)
                if mt and mt.group(1).lower() in ("def", "icc2", "fc", "innovus", "mixed"):
                    source_tool = mt.group(1).lower()  # type: ignore[assignment]
                continue
            parts = s.split("\t")
            tag = parts[0].upper()
            if tag == "LAYER" and len(parts) >= 3:
                lname = parts[1].strip()[:64]
                d_raw = parts[2].strip().upper()
                layer_dirs[lname] = d_raw if d_raw in ("H", "V", "BOTH") else "BOTH"  # type: ignore[assignment]
                if len(parts) > 3 and parts[3].strip():
                    try:
                        layer_pitches[lname] = float(parts[3])
                    except ValueError:
                        pass
            elif tag == "GCELL" and len(parts) >= 6:
                lname = parts[1].strip()[:64]
                gx = int((float(parts[2]) - die_x0) * inv_w)
                gy = int((float(parts[3]) - die_y0) * inv_h)
                if 0 <= gx < cols and 0 <= gy < rows:
                    d_arr, c_arr = _ensure_dc(lname)
                    bi = gy * cols + gx
                    d_arr[bi] += max(0.0, float(parts[4]))
                    c_arr[bi] += max(0.0, float(parts[5]))
            elif tag == "BIN" and len(parts) >= 5:
                lname = parts[1].strip()[:64]
                gx = int(parts[2])
                gy = int(parts[3])
                if 0 <= gx < cols and 0 <= gy < rows:
                    arr = direct_u8.get(lname)
                    if arr is None:
                        arr = bytearray(cols * rows)
                        direct_u8[lname] = arr
                    arr[gy * cols + gx] = max(0, min(255, int(round(float(parts[4])))))

    n_bins = cols * rows
    for lname, d_arr in layer_dem.items():
        if lname in direct_u8:
            continue
        c_arr = layer_cap[lname]
        out = bytearray(n_bins)
        for i in range(n_bins):
            d_val = d_arr[i]
            if d_val <= 0:
                continue
            c_val = c_arr[i]
            if c_val > 0:
                pct = int(d_val / c_val * 100.0 + 0.5)
            else:
                pct = 255
            out[i] = 255 if pct > 255 else (1 if pct == 0 else pct)
        direct_u8[lname] = out

    if not direct_u8:
        return None

    # Sort metal layers naturally; build ALL/H/V if not explicitly supplied
    agg_names = {"ALL", "H", "V"}
    metal_names = sorted((n for n in direct_u8 if n.upper() not in agg_names), key=_natural_metal_sort_key)

    raw_layers: list[RawRoutingLayerGrid] = []
    if "ALL" in direct_u8:
        raw_layers.append(RawRoutingLayerGrid(name="ALL", kind="all", direction="BOTH", grid_u8=direct_u8["ALL"]))
    elif metal_names:
        all_u8 = bytearray(n_bins)
        src_list = [direct_u8[n] for n in metal_names]
        n_m = len(src_list)
        for i in range(n_bins):
            tot = 0
            for g in src_list:
                tot += g[i]
            if tot:
                all_u8[i] = min(255, int(tot / n_m + 0.5))
        raw_layers.append(RawRoutingLayerGrid(name="ALL", kind="all", direction="BOTH", grid_u8=all_u8))

    if "H" in direct_u8:
        raw_layers.append(RawRoutingLayerGrid(name="H", kind="horizontal", direction="H", grid_u8=direct_u8["H"]))
    else:
        h_names = [n for n in metal_names if layer_dirs.get(n) == "H"]
        if h_names:
            h_u8 = bytearray(n_bins)
            src_h = [direct_u8[n] for n in h_names]
            for i in range(n_bins):
                tot = sum(g[i] for g in src_h)
                if tot:
                    h_u8[i] = min(255, int(tot / len(src_h) + 0.5))
            raw_layers.append(RawRoutingLayerGrid(name="H", kind="horizontal", direction="H", grid_u8=h_u8))

    if "V" in direct_u8:
        raw_layers.append(RawRoutingLayerGrid(name="V", kind="vertical", direction="V", grid_u8=direct_u8["V"]))
    else:
        v_names = [n for n in metal_names if layer_dirs.get(n) == "V"]
        if v_names:
            v_u8 = bytearray(n_bins)
            src_v = [direct_u8[n] for n in v_names]
            for i in range(n_bins):
                tot = sum(g[i] for g in src_v)
                if tot:
                    v_u8[i] = min(255, int(tot / len(src_v) + 0.5))
            raw_layers.append(RawRoutingLayerGrid(name="V", kind="vertical", direction="V", grid_u8=v_u8))

    for lname in metal_names[:60]:
        raw_layers.append(RawRoutingLayerGrid(
            name=lname,
            kind="metal",
            direction=layer_dirs.get(lname, "BOTH"),
            grid_u8=direct_u8[lname],
            pitch_um=layer_pitches.get(lname),
        ))

    return build_routing_pack_artifacts(
        fp_ver=fp_ver,
        design_name=scene.design_name,
        source_tool=source_tool,
        metric_kind="congestion_pct",
        die_bbox_um=scene.die_bbox,
        grid_cols=cols,
        grid_rows=rows,
        raw_layers=raw_layers,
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
