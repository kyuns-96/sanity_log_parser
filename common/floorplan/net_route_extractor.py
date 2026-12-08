"""Single-pass DEF Data-Route (`DAFPNET1`) + Routing Density (`DAFPRTG1`) extractor.

Runs strictly locally on VWP:
- Reads DEF header (`UNITS`, `TRACKS`, `VIAS`, `NONDEFAULTRULES`) once.
- Streams DEF `NETS` once (supports both uncompressed `.def` and `.def.gz`, skips `SPECIALNETS`):
  - Produces canonical CDC-chunked `DAFPNET1` v1 data routes (collinear-merged, net-level NDR,
    implicit adjacent-layer default corner vias + lossless via exceptions, rare taper exceptions).
  - Simultaneously accumulates `DAFPRTG1` v1 512x512 routing utilization grids in the SAME pass
    so large DEFs (~1.7 GB) are never scanned twice.
"""
from __future__ import annotations

from array import array
from collections import Counter
import gzip
import logging
import math
from pathlib import Path
import re
from typing import Any, Literal

from .models import FloorplanScene
from .net_route_pack import (
    BuiltNetRoutePack,
    DEFAULT_CDC_AVG_RAW_BYTES,
    DEFAULT_CDC_MAX_RAW_BYTES,
    DEFAULT_CDC_MIN_RAW_BYTES,
    NetRouteNdrRule,
    RawNetRoute,
    build_net_route_pack_artifacts,
    calibrate_default_via_map,
    canonicalize_net_route,
)
from .routing_extractor import (
    ROUTING_CHUNK_BYTES,
    _END_NETS_B_RE,
    _NETS_START_B_RE,
    _TRACKS_B_RE,
    _UNITS_B_RE,
    _compute_effective_pitch_dbu,
    _finalize_routing_pack_from_grids,
    _natural_metal_sort_key,
)
from .routing_pack import BuiltRoutingPack, DEFAULT_ROUTING_GRID_SIZE, MAX_ROUTING_GRID_SIZE, MIN_ROUTING_GRID_SIZE
from .via_resolver import ViaLayerResolver, normalize_via_resolution

logger = logging.getLogger(__name__)
ViaResolutionSource = Literal["resolver", "def_vias", "context", "hint", "cur_layer"]

_NDR_SECTION_RE = re.compile(rb"(?ims)^[ \t]*NONDEFAULTRULES\b[^;]*;(.*?)^[ \t]*END[ \t]+NONDEFAULTRULES\b")
_VIAS_SECTION_RE = re.compile(rb"(?ims)^[ \t]*VIAS\b[^;]*;(.*?)^[ \t]*END[ \t]+VIAS\b")
_NDR_LAYER_WIDTH_RE = re.compile(
    rb"\+\s*LAYER\s+([A-Za-z0-9_./\\-]+)\s+WIDTH\s+([+-]?\d+(?:\.\d+)?)",
    re.IGNORECASE,
)
_VIA_LAYERS_RE = re.compile(
    rb"\+\s*LAYERS\s+([A-Za-z0-9_./\\-]+)\s+([A-Za-z0-9_./\\-]+)\s+([A-Za-z0-9_./\\-]+)",
    re.IGNORECASE,
)
_VIA_RECT_LAYER_RE = re.compile(
    rb"\+\s*(?:RECT|POLYGON)\s+([A-Za-z0-9_./\\-]+)\b",
    re.IGNORECASE,
)
_METAL_LAYER_NAME_RE = re.compile(r"^(?:M|MET|METAL|ML)\s*(\d+)$", re.IGNORECASE)
_VIA_PAIR_HINT_RE = re.compile(r"(?:VIA|V|M)(\d+)[_-]?(?:M)?(\d+)", re.IGNORECASE)
_VIA_SINGLE_LAYER_HINT_RE = re.compile(r"^(?:VIA|V)(\d+)(?:[^0-9]|$)", re.IGNORECASE)
_SKIP_SEC_START_RE = re.compile(rb"(?im)^[ \t]*(COMPONENTS|SPECIALNETS)\b")
_SKIP_SEC_END_RE = re.compile(rb"(?im)^[ \t]*END[ \t]+(COMPONENTS|SPECIALNETS)\b")

# Fast net-record splitter inside DEF NETS section:
# Each net starts with `- <netName>` and ends at `;`.
_NET_USE_RE = re.compile(rb"\+\s*USE\s+([A-Za-z0-9_]+)", re.IGNORECASE)
_NET_NDR_RE = re.compile(rb"\+\s*NONDEFAULTRULE\s+([A-Za-z0-9_./\\-]+)", re.IGNORECASE)

# Route clause tokenizer for one net statement:
# - group 1: `+ ROUTED|FIXED|COVER <layer>`
# - group 2: `NEW <layer>`
# - group 3: `TAPERRULE <rule>`
# - group 4: `TAPER`
# - group 5: `VIRTUAL`
# - group 6, 7: `( <x|*> <y|*> [ext] )`
# - group 8: bare identifier (potential via name or keyword)
# - `RECT ( ... )` / `MASK <n>` / `STYLE <n>` / `SHAPE <tok>` / `DO <n> BY <n> STEP <n> <n>` skipped cleanly
_NET_ROUTE_DETAIL_RE = re.compile(
    rb"\+\s*(?:ROUTED|FIXED|COVER)\s+([A-Za-z0-9_./\\-]+)"
    rb"|\bNEW\s+([A-Za-z0-9_./\\-]+)"
    rb"|\bTAPERRULE\s+([A-Za-z0-9_./\\-]+)"
    rb"|(\bTAPER\b)"
    rb"|(\bVIRTUAL\b)"
    rb"|\bRECT\s*\([^)]*\)(?:\s*\([^)]*\))?"
    rb"|\bMASK\s+\d+"
    rb"|\bSTYLE\s+\d+"
    rb"|\bSHAPE\s+[A-Za-z0-9_]+"
    rb"|\bDO\s+\d+\s+BY\s+\d+(?:\s+STEP\s+[+-]?\d+\s+[+-]?\d+)?"
    rb"|\(\s*([+-]?\d+|\*)\s+([+-]?\d+|\*)(?:\s+[+-]?\d+)?\s*\)"
    rb"|\+\s*(?:USE|SOURCE|WEIGHT|PROPERTY|NONDEFAULTRULE|SHIELDNET|ORIGINAL|PATTERN|ESTCAP|XTALK|FIXEDBUMP|SUBNET|VPIN|NOSHIELD)\b"
    rb"|;"
    rb"|([A-Za-z_\\][A-Za-z0-9_./\\$-]*)",
    re.IGNORECASE,
)

_VIA_SKIP_KEYWORDS = frozenset({
    b"N", b"S", b"E", b"W", b"FN", b"FS", b"FE", b"FW",
    b"ROUTED", b"FIXED", b"COVER", b"NEW", b"TAPER", b"TAPERRULE",
    b"VIRTUAL", b"RECT", b"MASK", b"STYLE", b"SHAPE", b"DO", b"BY", b"STEP",
    b"MUSTJOIN", b"ORIGINAL", b"USE", b"SOURCE", b"WEIGHT", b"PROPERTY",
    b"NONDEFAULTRULE", b"SHIELDNET", b"PATTERN", b"ESTCAP", b"XTALK",
    b"FIXEDBUMP", b"SUBNET", b"VPIN", b"NOSHIELD", b"PIN",
})


def _unescape_def_name(raw: bytes) -> str:
    return raw.replace(b"\\", b"").decode("utf-8", "replace").strip()


def _append_header_piece(
    piece: bytes,
    header_parts: list[bytes],
    header_len: int,
    header_cap: int,
    skip_tag: bytes | None,
) -> tuple[int, bytes | None]:
    """Append DEF header bytes while skipping bulky `COMPONENTS`/`SPECIALNETS` sections."""
    pos = 0
    n = len(piece)
    while pos < n:
        if skip_tag is not None:
            m_end = _SKIP_SEC_END_RE.search(piece, pos)
            if not m_end:
                return header_len, skip_tag
            if m_end.group(1).upper() == skip_tag:
                skip_tag = None
            pos = m_end.end()
            continue
        m_start = _SKIP_SEC_START_RE.search(piece, pos)
        end_pos = m_start.start() if m_start else n
        if end_pos > pos and header_len < header_cap:
            seg = piece[pos:end_pos]
            rem = header_cap - header_len
            if len(seg) > rem:
                seg = seg[:rem]
            header_parts.append(seg)
            header_len += len(seg)
        if m_start is None:
            break
        skip_tag = m_start.group(1).upper()
        pos = m_start.end()
    return header_len, skip_tag


def _parse_def_header_full(
    def_path: Path,
    default_dbu: float,
) -> tuple[
    float,
    dict[str, float],
    dict[str, float],
    dict[str, dict[str, float]],
    dict[str, tuple[str, str]],
    int | None,
]:
    """Read DEF header up to `NETS` for DBU, `TRACKS`, `NONDEFAULTRULES`, `VIAS`, and uncompressed `NETS` start offset."""
    dbu = default_dbu
    raw_tracks_h: dict[str, list[tuple[float, int, float]]] = {}
    raw_tracks_v: dict[str, list[tuple[float, int, float]]] = {}
    header_parts: list[bytes] = []
    header_cap = 64 * 1024 * 1024
    header_len = 0
    skip_tag: bytes | None = None

    is_gz = def_path.name.lower().endswith(".gz")
    nets_start: int | None = None

    if is_gz:
        tail = b""
        with gzip.open(def_path, "rb") as f:
            while True:
                chunk = f.read(2 * 1024 * 1024)
                if not chunk:
                    if tail:
                        m_ns = _NETS_START_B_RE.search(tail)
                        pre = tail[: m_ns.start()] if m_ns else tail
                        header_len, skip_tag = _append_header_piece(pre, header_parts, header_len, header_cap, skip_tag)
                    break
                work = tail + chunk
                last_nl = work.rfind(b"\n")
                if last_nl >= 0:
                    lines_blk = work[: last_nl + 1]
                    tail = work[last_nl + 1 :]
                else:
                    lines_blk = b""
                    tail = work
                    continue
                m_ns = _NETS_START_B_RE.search(lines_blk)
                if m_ns:
                    header_len, skip_tag = _append_header_piece(
                        lines_blk[: m_ns.start()], header_parts, header_len, header_cap, skip_tag
                    )
                    break
                header_len, skip_tag = _append_header_piece(lines_blk, header_parts, header_len, header_cap, skip_tag)
    else:
        tail = b""
        block_off = 0
        with def_path.open("rb") as f:
            while True:
                chunk = f.read(ROUTING_CHUNK_BYTES)
                if not chunk:
                    if tail:
                        m_ns = _NETS_START_B_RE.search(tail)
                        if m_ns:
                            header_len, skip_tag = _append_header_piece(
                                tail[: m_ns.start()], header_parts, header_len, header_cap, skip_tag
                            )
                            nets_start = block_off + m_ns.end()
                        else:
                            header_len, skip_tag = _append_header_piece(tail, header_parts, header_len, header_cap, skip_tag)
                    break
                work = tail + chunk
                last_nl = work.rfind(b"\n")
                if last_nl >= 0:
                    lines_blk = work[: last_nl + 1]
                    tail = work[last_nl + 1 :]
                else:
                    tail = work
                    continue
                m_ns = _NETS_START_B_RE.search(lines_blk)
                if m_ns:
                    header_len, skip_tag = _append_header_piece(
                        lines_blk[: m_ns.start()], header_parts, header_len, header_cap, skip_tag
                    )
                    nets_start = block_off + m_ns.end()
                    break
                header_len, skip_tag = _append_header_piece(lines_blk, header_parts, header_len, header_cap, skip_tag)
                block_off += len(lines_blk)

    hb = b"".join(header_parts)
    um = _UNITS_B_RE.search(hb)
    if um:
        dbu = float(um.group(1))
    inv_dbu = 1.0 / max(dbu, 1.0)

    # 1. TRACKS
    for tm in _TRACKS_B_RE.finditer(hb):
        axis = tm.group(1).upper()
        start_dbu = float(tm.group(2))
        count = int(tm.group(3))
        step_dbu = float(tm.group(4))
        if count <= 0 or (count >= 2 and step_dbu <= 0):
            continue
        target = raw_tracks_v if axis == b"X" else raw_tracks_h
        entry = (start_dbu, count, step_dbu)
        for lb in tm.group(5).split():
            lname = _unescape_def_name(lb)
            if lname:
                target.setdefault(lname, []).append(entry)

    tracks_h: dict[str, float] = {}
    tracks_v: dict[str, float] = {}
    for lname, entries in raw_tracks_h.items():
        eff = _compute_effective_pitch_dbu(entries)
        if eff is not None and eff > 0:
            tracks_h[lname] = eff * inv_dbu
    for lname, entries in raw_tracks_v.items():
        eff = _compute_effective_pitch_dbu(entries)
        if eff is not None and eff > 0:
            tracks_v[lname] = eff * inv_dbu

    # 2. NONDEFAULTRULES
    ndr_widths_um: dict[str, dict[str, float]] = {}
    for sec in _NDR_SECTION_RE.finditer(hb):
        body = sec.group(1)
        for stmt in body.split(b";"):
            s = stmt.strip()
            if not s.startswith(b"-"):
                continue
            toks = s[1:].lstrip().split(None, 1)
            if not toks:
                continue
            rname = _unescape_def_name(toks[0])
            if not rname:
                continue
            lw: dict[str, float] = {}
            for lm in _NDR_LAYER_WIDTH_RE.finditer(s):
                lname = _unescape_def_name(lm.group(1))
                w_um = round(float(lm.group(2)) * inv_dbu, 5)
                if lname and w_um > 0:
                    lw[lname] = w_um
            ndr_widths_um[rname] = lw

    # 3. VIAS (map via master -> (bottom_metal, top_metal))
    via_layer_pairs: dict[str, tuple[str, str]] = {}
    known_metals = set(tracks_h.keys()) | set(tracks_v.keys())
    for sec in _VIAS_SECTION_RE.finditer(hb):
        body = sec.group(1)
        for stmt in body.split(b";"):
            s = stmt.strip()
            if not s.startswith(b"-"):
                continue
            toks = s[1:].lstrip().split(None, 1)
            if not toks:
                continue
            vname = _unescape_def_name(toks[0])
            if not vname:
                continue
            lm = _VIA_LAYERS_RE.search(s)
            if lm:
                l_bot = _unescape_def_name(lm.group(1))
                l_top = _unescape_def_name(lm.group(3))
                if l_bot and l_top:
                    pair = tuple(sorted((l_bot, l_top), key=_natural_metal_sort_key))
                    via_layer_pairs[vname] = (pair[0], pair[1])
                    continue
            rect_layers: list[str] = []
            for rm in _VIA_RECT_LAYER_RE.finditer(s):
                rl = _unescape_def_name(rm.group(1))
                if not rl:
                    continue
                if rl in known_metals or _METAL_LAYER_NAME_RE.match(rl):
                    if rl not in rect_layers:
                        rect_layers.append(rl)
            if len(rect_layers) >= 2:
                rect_layers.sort(key=_natural_metal_sort_key)
                via_layer_pairs[vname] = (rect_layers[0], rect_layers[-1])

    return dbu, tracks_h, tracks_v, ndr_widths_um, via_layer_pairs, nets_start


def _resolve_metal_layer_idx(
    lname: str,
    *,
    layer_idx_by_name: dict[str, int],
    layer_idx_by_upper: dict[str, int],
    layer_idx_by_num: dict[int, int],
) -> int | None:
    idx = layer_idx_by_name.get(lname)
    if idx is not None:
        return idx
    idx = layer_idx_by_upper.get(lname.upper())
    if idx is not None:
        return idx
    mm = _METAL_LAYER_NAME_RE.match(lname)
    if mm:
        return layer_idx_by_num.get(int(mm.group(1)))
    return None


def _infer_via_pair_from_builtin_hint(
    via_name: str,
    *,
    layer_idx_by_num: dict[int, int],
) -> tuple[int, int] | None:
    hm = _VIA_PAIR_HINT_RE.search(via_name)
    if hm:
        n1 = int(hm.group(1))
        n2 = int(hm.group(2))
        a = layer_idx_by_num.get(n1)
        b = layer_idx_by_num.get(n2)
        if a is not None and b is not None and a != b:
            return (a, b) if a < b else (b, a)
    sm = _VIA_SINGLE_LAYER_HINT_RE.match(via_name)
    if sm:
        n1 = int(sm.group(1))
        a = layer_idx_by_num.get(n1)
        b = layer_idx_by_num.get(n1 + 1)
        if a is not None and b is not None and a != b:
            return (a, b) if a < b else (b, a)
    return None


def _resolve_via_entries(
    via_name: str,
    *,
    cur_layer_idx: int,
    next_layer_idx: int | None,
    resolver_entries: tuple[tuple[int, int, str | None, str | None], ...] | tuple[tuple[int, int, str | None], ...] | None,
    via_layer_pairs: dict[str, tuple[str, str]],
    layer_idx_by_name: dict[str, int],
    layer_idx_by_upper: dict[str, int],
    layer_idx_by_num: dict[int, int],
    metal_count: int,
    builtin_hint_pair: tuple[int, int] | None = None,
    builtin_hint_checked: bool = False,
) -> tuple[tuple[tuple[int, int, str | None, str | None], ...], ViaResolutionSource]:
    """Resolve via master layer pair(s) with priority: resolver -> DEF VIAS -> context -> built-in hint -> cur_layer."""
    if resolver_entries:
        if len(resolver_entries[0]) == 3:
            return tuple((e[0], e[1], e[2], None) for e in resolver_entries), "resolver"  # type: ignore[misc]
        return resolver_entries, "resolver"  # type: ignore[return-value]
    pair = via_layer_pairs.get(via_name)
    if pair is not None:
        a = _resolve_metal_layer_idx(
            pair[0],
            layer_idx_by_name=layer_idx_by_name,
            layer_idx_by_upper=layer_idx_by_upper,
            layer_idx_by_num=layer_idx_by_num,
        )
        b = _resolve_metal_layer_idx(
            pair[1],
            layer_idx_by_name=layer_idx_by_name,
            layer_idx_by_upper=layer_idx_by_upper,
            layer_idx_by_num=layer_idx_by_num,
        )
        if a is not None and b is not None and a != b:
            return (((a, b, None, None) if a < b else (b, a, None, None)),), "def_vias"
    if next_layer_idx is not None and next_layer_idx != cur_layer_idx:
        lo, hi = (cur_layer_idx, next_layer_idx) if cur_layer_idx < next_layer_idx else (next_layer_idx, cur_layer_idx)
        return ((lo, hi, None, None),), "context"
    hint_pair = (
        builtin_hint_pair
        if builtin_hint_checked
        else _infer_via_pair_from_builtin_hint(via_name, layer_idx_by_num=layer_idx_by_num)
    )
    if hint_pair is not None:
        return ((hint_pair[0], hint_pair[1], None, None),), "hint"
    if cur_layer_idx + 1 < metal_count:
        return ((cur_layer_idx, cur_layer_idx + 1, None, None),), "cur_layer"
    if cur_layer_idx > 0:
        return ((cur_layer_idx - 1, cur_layer_idx, None, None),), "cur_layer"
    return ((cur_layer_idx, cur_layer_idx, None, None),), "cur_layer"


def _infer_via_pair_indices(
    via_name: str,
    *,
    cur_layer_idx: int,
    next_layer_idx: int | None,
    via_layer_pairs: dict[str, tuple[str, str]],
    layer_idx_by_name: dict[str, int],
    layer_idx_by_num: dict[int, int],
    metal_count: int,
) -> tuple[int, int]:
    """Resolve a via master's `(from_layer_idx, to_layer_idx)` with DEF VIAS -> context -> built-in hint -> cur_layer."""
    layer_idx_by_upper = {nm.upper(): i for nm, i in layer_idx_by_name.items()}
    entries, _ = _resolve_via_entries(
        via_name,
        cur_layer_idx=cur_layer_idx,
        next_layer_idx=next_layer_idx,
        resolver_entries=None,
        via_layer_pairs=via_layer_pairs,
        layer_idx_by_name=layer_idx_by_name,
        layer_idx_by_upper=layer_idx_by_upper,
        layer_idx_by_num=layer_idx_by_num,
        metal_count=metal_count,
    )
    return entries[0][0], entries[0][1]


def format_via_resolution_log(stats: dict[str, int]) -> str:
    """Format a compact, non-sensitive comparison summary of via layer resolution paths."""
    total = max(0, int(stats.get("total", 0)))
    denom = total if total > 0 else 1

    def _fmt(key: str) -> str:
        cnt = int(stats.get(key, 0))
        pct = (100.0 * cnt / denom) if total > 0 else 0.0
        return f"{key}={cnt:,} ({pct:.1f}%)"

    msg = (
        f"[net_route] via layer resolution (total={total:,}, unique={int(stats.get('unique_via_masters', 0)):,}): "
        f"{_fmt('resolver')}, {_fmt('def_vias')}, {_fmt('context')}, {_fmt('hint')}, {_fmt('cur_layer')}"
        f" | oriented={int(stats.get('oriented', 0)):,}, stacked={int(stats.get('stacked', 0)):,}"
    )
    ctx_cmp = int(stats.get("resolver_vs_context_compared", 0))
    if ctx_cmp > 0:
        ctx_diff = int(stats.get("resolver_vs_context_diff", 0))
        msg += f" | resolver_vs_context_diff={ctx_diff:,}/{ctx_cmp:,} ({100.0 * ctx_diff / ctx_cmp:.1f}%)"
    hint_cmp = int(stats.get("resolver_vs_hint_compared", 0))
    if hint_cmp > 0:
        hint_diff = int(stats.get("resolver_vs_hint_diff", 0))
        msg += f" | resolver_vs_hint_diff={hint_diff:,}/{hint_cmp:,} ({100.0 * hint_diff / hint_cmp:.1f}%)"
    return msg


def _rasterize_segment_to_grid(
    *,
    grid: array,
    stat: list[int],
    ax: int,
    ay: int,
    nx: int,
    ny: int,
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
    int_bin_w: int,
    int_bin_h: int,
) -> None:
    """Exact same DBU length rasterization as `routing_extractor._accumulate_nets_bytes`."""
    max_gx = cols - 1
    max_gy = rows - 1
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
                    stat[0] += 1
                    stat[1] += seg_len
                    gy = int((ay - y0_dbu) * inv_bin_h)
                    gy = max_gy if gy > max_gy else (0 if gy < 0 else gy)
                    gx0 = int((lo - x0_dbu) * inv_bin_w)
                    gx1 = int((hi - x0_dbu) * inv_bin_w)
                    gx0 = max_gx if gx0 > max_gx else (0 if gx0 < 0 else gx0)
                    gx1 = max_gx if gx1 > max_gx else (0 if gx1 < 0 else gx1)
                    roff = gy * cols
                    if gx0 == gx1:
                        grid[roff + gx0] += seg_len
                    else:
                        e0 = int(x0_dbu + (gx0 + 1) * bin_w_dbu) - lo
                        if e0 > 0:
                            grid[roff + gx0] += e0
                        e1 = hi - int(x0_dbu + gx1 * bin_w_dbu)
                        if e1 > 0:
                            grid[roff + gx1] += e1
                        for gx in range(gx0 + 1, gx1):
                            grid[roff + gx] += int_bin_w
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
                    stat[0] += 1
                    stat[2] += seg_len
                    gx = int((ax - x0_dbu) * inv_bin_w)
                    gx = max_gx if gx > max_gx else (0 if gx < 0 else gx)
                    gy0 = int((lo - y0_dbu) * inv_bin_h)
                    gy1 = int((hi - y0_dbu) * inv_bin_h)
                    gy0 = max_gy if gy0 > max_gy else (0 if gy0 < 0 else gy0)
                    gy1 = max_gy if gy1 > max_gy else (0 if gy1 < 0 else gy1)
                    if gy0 == gy1:
                        grid[gy0 * cols + gx] += seg_len
                    else:
                        e0 = int(y0_dbu + (gy0 + 1) * bin_h_dbu) - lo
                        if e0 > 0:
                            grid[gy0 * cols + gx] += e0
                        e1 = hi - int(y0_dbu + gy1 * bin_h_dbu)
                        if e1 > 0:
                            grid[gy1 * cols + gx] += e1
                        for gy in range(gy0 + 1, gy1):
                            grid[gy * cols + gx] += int_bin_h
    else:
        dx = nx - ax
        dy = ny - ay
        seg_len = int(round(math.hypot(dx, dy)))
        if seg_len > 0:
            stat[0] += 1
            if abs(dx) >= abs(dy):
                stat[1] += seg_len
            else:
                stat[2] += seg_len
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
                        grid[gy * cols + gx] += part_len


def extract_def_net_routes_and_routing_pack(
    def_path: Path,
    scene: FloorplanScene,
    *,
    fp_ver: str,
    design_stage: str | None = None,
    include_clock_nets: bool = False,
    build_routing_pack: bool = True,
    grid_size: int = DEFAULT_ROUTING_GRID_SIZE,
    codec: Literal["raw", "zlib", "lzma"] = "zlib",
    chunk_order: Literal["name", "spatial"] = "spatial",
    lzma_preset: int = 6,
    cdc_min_raw_bytes: int = DEFAULT_CDC_MIN_RAW_BYTES,
    cdc_avg_raw_bytes: int = DEFAULT_CDC_AVG_RAW_BYTES,
    cdc_max_raw_bytes: int = DEFAULT_CDC_MAX_RAW_BYTES,
    compress_workers: int | None = None,
    canonicalize_adjacent_vias: bool = True,
    default_widths_by_layer_um: dict[str, float] | None = None,
    extra_ndr_widths_by_rule_um: dict[str, dict[str, float]] | None = None,
    via_resolver: ViaLayerResolver | None = None,
) -> tuple[BuiltNetRoutePack | None, BuiltRoutingPack | None]:
    """Single-pass DEF `NETS` extractor returning `(BuiltNetRoutePack, BuiltRoutingPack | None)`."""
    if not def_path.is_file():
        return None, None

    default_dbu = float(scene.stats.get("dbu") or 1000.0)
    dbu, tracks_h, tracks_v, ndr_widths_um, via_layer_pairs, nets_start = _parse_def_header_full(def_path, default_dbu)

    def_widths_exact: dict[str, float] = {k: float(v) for k, v in (default_widths_by_layer_um or {}).items() if v and v > 0}
    def_widths_upper: dict[str, float] = {k.upper(): v for k, v in def_widths_exact.items()}

    def _lookup_default_width(lname: str) -> float | None:
        w = def_widths_exact.get(lname)
        if w is not None:
            return w
        return def_widths_upper.get(lname.upper())

    extra_ndr_exact: dict[str, dict[str, float]] = {}
    extra_ndr_upper: dict[str, dict[str, float]] = {}
    if extra_ndr_widths_by_rule_um:
        for rname, lmap in extra_ndr_widths_by_rule_um.items():
            clean_map = {lk: float(lv) for lk, lv in lmap.items() if lv and lv > 0}
            if clean_map:
                extra_ndr_exact[rname] = clean_map
                extra_ndr_upper[rname] = {lk.upper(): lv for lk, lv in clean_map.items()}
                # Fill any layer gaps for rules already declared in DEF NONDEFAULTRULES (DEF wins on overlap)
                if rname in ndr_widths_um:
                    def_lmap = ndr_widths_um[rname]
                    def_upper_keys = {k.upper() for k in def_lmap}
                    for lk, lv in clean_map.items():
                        if lk not in def_lmap and lk.upper() not in def_upper_keys:
                            def_lmap[lk] = lv

    def _lookup_ndr_layer_width(rname: str, lname: str) -> float | None:
        lmap = ndr_widths_um.get(rname)
        if lmap:
            w = lmap.get(lname)
            if w is not None and w > 0:
                return w
            lu = lname.upper()
            for k, v in lmap.items():
                if k.upper() == lu and v > 0:
                    return v
        emap = extra_ndr_exact.get(rname)
        if emap:
            w = emap.get(lname)
            if w is not None and w > 0:
                return w
            return extra_ndr_upper[rname].get(lname.upper())
        return None

    # Seed metal layer order from TRACKS (canonical stack order) so layer indices stay consistent across ECOs
    metal_layers: list[str] = sorted(set(tracks_h.keys()) | set(tracks_v.keys()), key=_natural_metal_sort_key)
    layer_idx_by_name: dict[str, int] = {nm: i for i, nm in enumerate(metal_layers)}
    layer_idx_by_num: dict[int, int] = {}

    def _register_metal(lname: str) -> int:
        idx = layer_idx_by_name.get(lname)
        if idx is not None:
            return idx
        idx = len(metal_layers)
        metal_layers.append(lname)
        layer_idx_by_name[lname] = idx
        mm = _METAL_LAYER_NAME_RE.match(lname)
        if mm:
            layer_idx_by_num.setdefault(int(mm.group(1)), idx)
        return idx

    for nm, idx in list(layer_idx_by_name.items()):
        mm = _METAL_LAYER_NAME_RE.match(nm)
        if mm:
            layer_idx_by_num.setdefault(int(mm.group(1)), idx)

    # Deterministic NDR ID map (sorted by rule name; 1-based; 0 = default rule)
    ndr_names_sorted = sorted(ndr_widths_um.keys())
    ndr_id_by_name: dict[str, int] = {nm: i + 1 for i, nm in enumerate(ndr_names_sorted)}

    # Taper width registry (populated only if rare TAPER / TAPERRULE occurs inside ROUTED)
    taper_widths_um: list[float] = []
    taper_idx_by_val: dict[float, int] = {}

    def _get_taper_idx(width_um: float) -> int:
        w = round(float(width_um), 5)
        idx = taper_idx_by_val.get(w)
        if idx is None:
            idx = len(taper_widths_um)
            taper_widths_um.append(w)
            taper_idx_by_val[w] = idx
        return idx

    # Routing grid setup (DAFPRTG1 in same pass!)
    gsize = max(MIN_ROUTING_GRID_SIZE, min(MAX_ROUTING_GRID_SIZE, int(grid_size)))
    cols = gsize
    rows = gsize
    n_bins = cols * rows
    die_x0, die_y0, die_x1, die_y1 = scene.die_bbox
    dw_um = max(1e-6, die_x1 - die_x0)
    dh_um = max(1e-6, die_y1 - die_y0)
    bin_w_dbu = (dw_um / cols) * dbu
    bin_h_dbu = (dh_um / rows) * dbu
    inv_bin_w = 1.0 / max(1e-6, bin_w_dbu)
    inv_bin_h = 1.0 / max(1e-6, bin_h_dbu)
    int_bin_w = max(1, int(round(bin_w_dbu)))
    int_bin_h = max(1, int(round(bin_h_dbu)))
    x0_dbu = die_x0 * dbu
    y0_dbu = die_y0 * dbu
    x1_dbu = die_x1 * dbu
    y1_dbu = die_y1 * dbu

    layer_grids: dict[str, array] = {}
    layer_stats: dict[str, list[int]] = {}

    def _get_grid_pair(lname: str) -> tuple[array, list[int]]:
        g = layer_grids.get(lname)
        if g is None:
            g = array("Q", [0]) * n_bins
            layer_grids[lname] = g
            st = [0, 0, 0]
            layer_stats[lname] = st
            return g, st
        return g, layer_stats[lname]

    # Collect parsed nets (vias keep raw `(via_name, x, y, cur_lidx, next_lidx)` until final via table is sorted)
    parsed_nets_staging: list[
        tuple[
            str,
            int,
            list[tuple[int, int, int, int, int]],
            list[tuple[int, int, int, int, int]],
            list[tuple[int, int, int, int, int, int]],
            list[tuple[str, int, int, int, int | None]],
        ]
    ] = []

    def _process_nets_block(block: bytes) -> None:
        # Split on `;` — each net statement begins with `- <net_name>`
        for stmt in block.split(b";"):
            s = stmt.strip()
            if not s or not s.startswith(b"-"):
                continue
            # Fast check: does this net have any routed geometry at all?
            has_route = (
                b"ROUTED" in s
                or b"FIXED" in s
                or b"COVER" in s
                or b"routed" in s
                or b"fixed" in s
                or b"cover" in s
            )
            if not has_route:
                continue
            rest = s[1:].lstrip()
            parts = rest.split(None, 1)
            if not parts:
                continue
            net_name = _unescape_def_name(parts[0])
            if not net_name:
                continue

            use_m = _NET_USE_RE.search(s)
            use_val = use_m.group(1).upper() if use_m else b"SIGNAL"
            keep_for_net_pack = True
            if use_val in (b"POWER", b"GROUND"):
                keep_for_net_pack = False
            elif use_val == b"CLOCK" and not include_clock_nets:
                keep_for_net_pack = False

            ndr_id = 0
            if keep_for_net_pack:
                ndr_m = _NET_NDR_RE.search(s)
                if ndr_m:
                    rname = _unescape_def_name(ndr_m.group(1))
                    if rname:
                        if rname not in ndr_id_by_name:
                            ndr_id_by_name[rname] = len(ndr_id_by_name) + 1
                            if rname not in ndr_widths_um:
                                ndr_widths_um[rname] = dict(extra_ndr_exact.get(rname, {}))
                        ndr_id = ndr_id_by_name[rname]

            h_segs: list[tuple[int, int, int, int, int]] = []
            v_segs: list[tuple[int, int, int, int, int]] = []
            d_segs: list[tuple[int, int, int, int, int, int]] = []
            raw_vias: list[tuple[str, int, int, int, int | None]] = []

            in_routed = False
            cur_lname = ""
            cur_lidx = 0
            cur_grid: array | None = None
            cur_stat: list[int] | None = None
            cur_x: int | None = None
            cur_y: int | None = None
            cur_taper_idx = -1
            # Track pending via emitted just before `NEW <layer>`; attach `next_lidx` only when first NEW coord matches `(vx, vy)`
            last_via_pending_next: int | None = None
            pending_via_next_layer: tuple[int, int] | None = None

            for m in _NET_ROUTE_DETAIL_RE.finditer(s):
                g1 = m.group(1)
                if g1 is not None:
                    in_routed = True
                    cur_lname = _unescape_def_name(g1)
                    cur_lidx = _register_metal(cur_lname)
                    if build_routing_pack:
                        cur_grid, cur_stat = _get_grid_pair(cur_lname)
                    cur_x = None
                    cur_y = None
                    cur_taper_idx = -1
                    last_via_pending_next = None
                    pending_via_next_layer = None
                    continue
                g2 = m.group(2)
                if g2 is not None:
                    if in_routed:
                        cur_lname = _unescape_def_name(g2)
                        cur_lidx = _register_metal(cur_lname)
                        if last_via_pending_next is not None:
                            pending_via_next_layer = (last_via_pending_next, cur_lidx)
                            last_via_pending_next = None
                        else:
                            pending_via_next_layer = None
                        if build_routing_pack:
                            cur_grid, cur_stat = _get_grid_pair(cur_lname)
                        cur_x = None
                        cur_y = None
                        cur_taper_idx = -1
                    continue
                g3 = m.group(3)
                if g3 is not None:
                    # TAPERRULE <rule>
                    if in_routed and keep_for_net_pack:
                        tr_name = _unescape_def_name(g3)
                        tr_w = _lookup_ndr_layer_width(tr_name, cur_lname)
                        if tr_w is not None and tr_w > 0:
                            cur_taper_idx = _get_taper_idx(tr_w)
                    continue
                if m.group(4) is not None:
                    # TAPER (back to default layer width on an NDR net)
                    if in_routed and keep_for_net_pack and ndr_id > 0:
                        def_w = _lookup_default_width(cur_lname)
                        if def_w is None:
                            p = tracks_h.get(cur_lname) or tracks_v.get(cur_lname)
                            def_w = round(0.5 * p, 5) if p else 0.05
                        cur_taper_idx = _get_taper_idx(def_w)
                    continue
                if m.group(5) is not None:
                    # VIRTUAL breaks polyline continuity
                    cur_x = None
                    cur_y = None
                    last_via_pending_next = None
                    pending_via_next_layer = None
                    continue
                gx_tok = m.group(6)
                if gx_tok is not None:
                    if not in_routed:
                        continue
                    last_via_pending_next = None
                    gy_tok = m.group(7)
                    nx = cur_x if gx_tok == b"*" else int(gx_tok)
                    ny = cur_y if gy_tok == b"*" else int(gy_tok)
                    if nx is None or ny is None:
                        pending_via_next_layer = None
                        continue
                    if pending_via_next_layer is not None:
                        p_idx, p_nl = pending_via_next_layer
                        pending_via_next_layer = None
                        vn, vx, vy, vl, _ = raw_vias[p_idx]
                        if nx == vx and ny == vy:
                            raw_vias[p_idx] = (vn, vx, vy, vl, p_nl)
                    if cur_x is not None and cur_y is not None:
                        ax, ay = cur_x, cur_y
                        if build_routing_pack and cur_grid is not None and cur_stat is not None:
                            _rasterize_segment_to_grid(
                                grid=cur_grid,
                                stat=cur_stat,
                                ax=ax,
                                ay=ay,
                                nx=nx,
                                ny=ny,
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
                                int_bin_w=int_bin_w,
                                int_bin_h=int_bin_h,
                            )
                        if keep_for_net_pack:
                            if ay == ny and ax != nx:
                                lo = ax if ax < nx else nx
                                hi = nx if ax < nx else ax
                                h_segs.append((cur_lidx, ay, lo, hi - lo, cur_taper_idx))
                            elif ax == nx and ay != ny:
                                lo = ay if ay < ny else ny
                                hi = ny if ay < ny else ay
                                v_segs.append((cur_lidx, ax, lo, hi - lo, cur_taper_idx))
                            elif ax != nx and ay != ny:
                                d_segs.append((cur_lidx, ax, ay, nx, ny, cur_taper_idx))
                    cur_x = nx
                    cur_y = ny
                    continue
                g8 = m.group(8)
                if g8 is not None:
                    if in_routed and keep_for_net_pack and cur_x is not None and cur_y is not None:
                        if g8.upper() not in _VIA_SKIP_KEYWORDS:
                            vname = _unescape_def_name(g8)
                            if vname:
                                last_via_pending_next = len(raw_vias)
                                raw_vias.append((vname, cur_x, cur_y, cur_lidx, None))
                    continue
                # '+' clause or ';' exits routed block
                tok0 = s[m.start()]
                if tok0 in (43, 59):
                    in_routed = False
                    cur_x = None
                    cur_y = None
                    cur_taper_idx = -1
                    last_via_pending_next = None
                    pending_via_next_layer = None

            if keep_for_net_pack and (h_segs or v_segs or d_segs or raw_vias):
                parsed_nets_staging.append((net_name, ndr_id, h_segs, v_segs, d_segs, raw_vias))

    # Stream NETS section once in 8 MiB semicolon-aligned chunks (no double scan of NETS body)
    is_gz = def_path.name.lower().endswith(".gz")
    if not is_gz and nets_start is not None:
        buf = bytearray()
        with def_path.open("rb") as f:
            f.seek(nets_start)
            while True:
                chunk = f.read(ROUTING_CHUNK_BYTES)
                if not chunk:
                    if buf:
                        _process_nets_block(bytes(buf))
                    break
                buf.extend(chunk)
                m_ne = _END_NETS_B_RE.search(buf)
                if m_ne:
                    work = bytes(buf[: m_ne.start()])
                    buf.clear()
                    if work:
                        _process_nets_block(work)
                    break
                last_semi = buf.rfind(b";")
                if last_semi >= 0:
                    work = bytes(buf[: last_semi + 1])
                    del buf[: last_semi + 1]
                    _process_nets_block(work)
    else:
        opener = (lambda p: gzip.open(p, "rb")) if is_gz else (lambda p: p.open("rb"))
        in_nets = False
        buf = bytearray()
        with opener(def_path) as f:
            while True:
                chunk = f.read(ROUTING_CHUNK_BYTES)
                if not chunk:
                    if in_nets and buf:
                        _process_nets_block(bytes(buf))
                    break
                buf.extend(chunk)
                if not in_nets:
                    m_ns = _NETS_START_B_RE.search(buf)
                    if not m_ns:
                        if len(buf) > 512:
                            del buf[:-256]
                        continue
                    del buf[: m_ns.end()]
                    in_nets = True
                m_ne = _END_NETS_B_RE.search(buf)
                if m_ne:
                    work = bytes(buf[: m_ne.start()])
                    buf.clear()
                    in_nets = False
                    if work:
                        _process_nets_block(work)
                    break
                last_semi = buf.rfind(b";")
                if last_semi >= 0:
                    work = bytes(buf[: last_semi + 1])
                    del buf[: last_semi + 1]
                    _process_nets_block(work)

    # 1. Finalize derived DAFPRTG1 routing density pack (if requested)
    built_routing: BuiltRoutingPack | None = None
    if build_routing_pack and layer_grids:
        built_routing = _finalize_routing_pack_from_grids(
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

    if not parsed_nets_staging:
        return None, built_routing

    # 2. Build canonical metal layer ordering, via master table, and default via per adjacent pair (or (pair, orientation))
    sorted_metals = sorted(metal_layers, key=_natural_metal_sort_key)
    old_to_new_layer = {layer_idx_by_name[nm]: i for i, nm in enumerate(sorted_metals)}
    new_layer_idx_by_name = {nm: i for i, nm in enumerate(sorted_metals)}
    new_layer_idx_by_upper = {nm.upper(): i for nm, i in new_layer_idx_by_name.items()}
    new_layer_idx_by_num: dict[int, int] = {}
    for nm, i in new_layer_idx_by_name.items():
        mm = _METAL_LAYER_NAME_RE.match(nm)
        if mm:
            new_layer_idx_by_num.setdefault(int(mm.group(1)), i)

    via_master_names_set: set[str] = set()
    pair_via_freq_names: dict[tuple[int, int], Counter[str]] = {}
    resolved_nets_vias: list[list[tuple[int, int, int, int, str]]] = []
    metal_count = len(sorted_metals)
    canonical_pair_names: dict[tuple[int, int], str] = (
        {(i, i + 1): f"VIA_{sorted_metals[i]}_{sorted_metals[i + 1]}" for i in range(max(0, metal_count - 1))}
        if canonicalize_adjacent_vias
        else {}
    )

    resolver_cache: dict[str, tuple[tuple[int, int, str | None, str | None], ...] | None] = {}
    hint_cache: dict[str, tuple[int, int] | None] = {}
    seen_raw_via_masters: set[str] = set()
    via_resolution_stats: dict[str, int] = {
        "total": 0,
        "unique_via_masters": 0,
        "resolver": 0,
        "def_vias": 0,
        "context": 0,
        "hint": 0,
        "cur_layer": 0,
        "oriented": 0,
        "stacked": 0,
        "resolver_vs_context_compared": 0,
        "resolver_vs_context_diff": 0,
        "resolver_vs_hint_compared": 0,
        "resolver_vs_hint_diff": 0,
    }

    def _get_resolver_entries(vname: str) -> tuple[tuple[int, int, str | None, str | None], ...] | None:
        if via_resolver is None:
            return None
        if vname in resolver_cache:
            return resolver_cache[vname]
        norm = normalize_via_resolution(via_resolver.resolve(vname))
        mapped: list[tuple[int, int, str | None, str | None]] = []
        if norm:
            for entry in norm:
                a = _resolve_metal_layer_idx(
                    entry.from_layer,
                    layer_idx_by_name=new_layer_idx_by_name,
                    layer_idx_by_upper=new_layer_idx_by_upper,
                    layer_idx_by_num=new_layer_idx_by_num,
                )
                b = _resolve_metal_layer_idx(
                    entry.to_layer,
                    layer_idx_by_name=new_layer_idx_by_name,
                    layer_idx_by_upper=new_layer_idx_by_upper,
                    layer_idx_by_num=new_layer_idx_by_num,
                )
                if a is not None and b is not None and a != b:
                    lo, hi = (a, b) if a < b else (b, a)
                    mapped.append((lo, hi, entry.orientation, entry.cut))
        res_tuple = tuple(mapped) if mapped else None
        resolver_cache[vname] = res_tuple
        return res_tuple

    def _get_builtin_hint(vname: str) -> tuple[int, int] | None:
        if vname in hint_cache:
            return hint_cache[vname]
        hp = _infer_via_pair_from_builtin_hint(vname, layer_idx_by_num=new_layer_idx_by_num)
        hint_cache[vname] = hp
        return hp

    # Memoize per unique `(vname, cl, nl)` tuple so 9M+ via instances pay O(unique masters) resolution overhead
    # Entry: (eff_entries, source, is_stacked, is_oriented, ctx_cmp, ctx_diff, hint_cmp, hint_diff)
    via_ctx_cache: dict[
        tuple[str, int, int | None],
        tuple[tuple[tuple[int, int, str], ...], ViaResolutionSource, bool, bool, bool, bool, bool, bool],
    ] = {}
    via_ctx_counts: dict[tuple[str, int, int | None], int] = {}

    for _, _, _, _, _, raw_vias in parsed_nets_staging:
        rv_list: list[tuple[int, int, int, int, str]] = []
        rv_append = rv_list.append
        for vname, vx, vy, old_cl, old_nl in raw_vias:
            cl = old_to_new_layer[old_cl]
            nl = old_to_new_layer[old_nl] if old_nl is not None else None
            ckey = (vname, cl, nl)
            cached = via_ctx_cache.get(ckey)
            if cached is None:
                seen_raw_via_masters.add(vname)
                res_entries = _get_resolver_entries(vname)
                hint_pair = _get_builtin_hint(vname)
                entries, source = _resolve_via_entries(
                    vname,
                    cur_layer_idx=cl,
                    next_layer_idx=nl,
                    resolver_entries=res_entries,
                    via_layer_pairs=via_layer_pairs,
                    layer_idx_by_name=new_layer_idx_by_name,
                    layer_idx_by_upper=new_layer_idx_by_upper,
                    layer_idx_by_num=new_layer_idx_by_num,
                    metal_count=metal_count,
                    builtin_hint_pair=hint_pair,
                    builtin_hint_checked=True,
                )
                is_stacked = len(entries) > 1
                is_oriented = any(orient is not None for _, _, orient, _ in entries)
                ctx_cmp = False
                ctx_diff = False
                hint_cmp = False
                hint_diff = False
                if source == "resolver" and len(entries) == 1:
                    r_pair = (entries[0][0], entries[0][1])
                    if nl is not None and nl != cl:
                        ctx_pair = (cl, nl) if cl < nl else (nl, cl)
                        ctx_cmp = True
                        ctx_diff = ctx_pair != r_pair
                    if hint_pair is not None:
                        hint_cmp = True
                        hint_diff = hint_pair != r_pair
                eff_entries_l: list[tuple[int, int, str]] = []
                for fl, tl, orient, cut in entries:
                    if canonicalize_adjacent_vias and tl == fl + 1:
                        if orient and cut:
                            eff_name = f"VIA_{sorted_metals[fl]}_{sorted_metals[tl]}_{orient}_{cut}"
                        elif orient:
                            eff_name = f"VIA_{sorted_metals[fl]}_{sorted_metals[tl]}_{orient}"
                        elif cut:
                            eff_name = f"VIA_{sorted_metals[fl]}_{sorted_metals[tl]}_{cut}"
                        else:
                            eff_name = canonical_pair_names[(fl, tl)]
                    else:
                        eff_name = vname
                    via_master_names_set.add(eff_name)
                    eff_entries_l.append((fl, tl, eff_name))
                cached = (
                    tuple(eff_entries_l),
                    source,
                    is_stacked,
                    is_oriented,
                    ctx_cmp,
                    ctx_diff,
                    hint_cmp,
                    hint_diff,
                )
                via_ctx_cache[ckey] = cached
                via_ctx_counts[ckey] = 1
            else:
                via_ctx_counts[ckey] += 1
            for fl, tl, eff_name in cached[0]:
                rv_append((fl, tl, vx, vy, eff_name))
        resolved_nets_vias.append(rv_list)

    # Fold per-unique-(vname, cl, nl) counts into stats and fallback pair frequencies in O(unique keys)
    for ckey, cnt in via_ctx_counts.items():
        eff_entries, source, is_stacked, is_oriented, ctx_cmp, ctx_diff, hint_cmp, hint_diff = via_ctx_cache[ckey]
        via_resolution_stats["total"] += cnt
        via_resolution_stats[source] += cnt
        if is_stacked:
            via_resolution_stats["stacked"] += cnt
        if is_oriented:
            via_resolution_stats["oriented"] += cnt
        if ctx_cmp:
            via_resolution_stats["resolver_vs_context_compared"] += cnt
            if ctx_diff:
                via_resolution_stats["resolver_vs_context_diff"] += cnt
        if hint_cmp:
            via_resolution_stats["resolver_vs_hint_compared"] += cnt
            if hint_diff:
                via_resolution_stats["resolver_vs_hint_diff"] += cnt
        for fl, tl, eff_name in eff_entries:
            if tl == fl + 1:
                pair_via_freq_names.setdefault((fl, tl), Counter())[eff_name] += cnt

    via_resolution_stats["unique_via_masters"] = len(seen_raw_via_masters)
    if via_resolution_stats["total"] > 0:
        logger.info("%s", format_via_resolution_log(via_resolution_stats))

    via_masters = sorted(via_master_names_set)
    via_id_by_name = {nm: i for i, nm in enumerate(via_masters)}

    # 3. Canonicalize & collinear-merge every net (exact raw DBU integers -> coord_gcd_dbu = 1)
    canonical_nets: list[RawNetRoute] = []
    for (net_name, ndr_id, h_segs, v_segs, d_segs, _), rv_list in zip(parsed_nets_staging, resolved_nets_vias):
        remapped_h = [(old_to_new_layer[l], y, x0, ln, tw) for l, y, x0, ln, tw in h_segs]
        remapped_v = [(old_to_new_layer[l], x, y0, ln, tw) for l, x, y0, ln, tw in v_segs]
        remapped_d = [(old_to_new_layer[l], x0, y0, x1, y1, tw) for l, x0, y0, x1, y1, tw in d_segs]
        remapped_vias = [(fl, tl, vx, vy, via_id_by_name[vn]) for fl, tl, vx, vy, vn in rv_list]
        canonical_nets.append(
            canonicalize_net_route(
                net_name,
                ndr_id=ndr_id,
                h_segs=remapped_h,
                v_segs=remapped_v,
                diag_segs=remapped_d,
                vias=remapped_vias,
            )
        )
    parsed_nets_staging.clear()
    resolved_nets_vias.clear()

    # 4. Build layer default widths and NDR rule table before via calibration so width-class defaults can be calibrated
    layer_default_widths_um: list[float] = []
    metal_canon_by_upper: dict[str, str] = {lname.upper(): lname for lname in sorted_metals}
    for lname in sorted_metals:
        w = _lookup_default_width(lname)
        if w is None or w <= 0:
            pitch = tracks_h.get(lname) or tracks_v.get(lname)
            w = round(0.5 * pitch, 5) if (pitch is not None and pitch > 0) else 0.05
        layer_default_widths_um.append(round(float(w), 5))

    ndr_rules: list[NetRouteNdrRule] = []
    for rname, rid in sorted(ndr_id_by_name.items(), key=lambda kv: kv[1]):
        raw_lmap = ndr_widths_um.get(rname, {})
        norm_lmap: dict[str, float] = {}
        for lk, lv in raw_lmap.items():
            if lv and lv > 0:
                canon_k = metal_canon_by_upper.get(lk.upper(), lk)
                norm_lmap[canon_k] = round(float(lv), 5)
        ndr_rules.append(
            NetRouteNdrRule(
                id=rid,
                name=rname,
                layer_widths_um=norm_lmap,
                default_width_um=(
                    round(sum(norm_lmap.values()) / len(norm_lmap), 5)
                    if norm_lmap
                    else None
                ),
            )
        )

    # Calibrate default via map against actual geometric junctions ((fl, tl), geom_orient, width_class)
    fallback_pair_freq: dict[tuple[int, int], Counter[int]] = {
        pair: Counter({via_id_by_name[nm]: cnt for nm, cnt in ctr.items()})
        for pair, ctr in pair_via_freq_names.items()
    }
    default_via_by_layer_pair = calibrate_default_via_map(
        canonical_nets,
        fallback_pair_freq=fallback_pair_freq,
        metal_layers=sorted_metals,
        layer_default_widths_um=layer_default_widths_um,
        ndr_rules=ndr_rules,
        taper_widths_um=taper_widths_um,
        workers=compress_workers,
    )

    built_net_pack = build_net_route_pack_artifacts(
        fp_ver=fp_ver,
        design_name=scene.design_name,
        die_bbox_um=scene.die_bbox,
        dbu_per_micron=dbu,
        coord_gcd_dbu=1,  # Fixed at 1 DBU so ECO grid additions never break cross-version CAS dedup
        metal_layers=sorted_metals,
        layer_default_widths_um=layer_default_widths_um,
        ndr_rules=ndr_rules,
        taper_widths_um=taper_widths_um,
        via_masters=via_masters,
        default_via_by_layer_pair=default_via_by_layer_pair,
        nets=canonical_nets,
        source_tool="def",
        design_stage=design_stage,
        includes_clock_nets=include_clock_nets,
        codec=codec,
        chunk_order=chunk_order,
        lzma_preset=lzma_preset,
        cdc_min_raw_bytes=cdc_min_raw_bytes,
        cdc_avg_raw_bytes=cdc_avg_raw_bytes,
        cdc_max_raw_bytes=cdc_max_raw_bytes,
        compress_workers=compress_workers,
        via_resolution_stats=via_resolution_stats,
    )

    return built_net_pack, built_routing
