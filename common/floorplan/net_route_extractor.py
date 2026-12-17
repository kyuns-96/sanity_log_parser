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
from dataclasses import dataclass
from hashlib import sha256
import logging
import multiprocessing as mp
import os
from pathlib import Path
import re
import sys
import time
from typing import Any, Callable, Literal, Sequence

from ._rust_accel import get_rust_accel
from .def_mbist_extractor import _split_semicolon_ranges
from .lef_parser import _iter_raw_chunks
from .models import FloorplanScene
from .net_route_pack import (
    BuiltNetRouteChunk,
    BuiltNetRoutePack,
    DEFAULT_CDC_AVG_RAW_BYTES,
    DEFAULT_CDC_MAX_RAW_BYTES,
    DEFAULT_CDC_MIN_RAW_BYTES,
    NET_ROUTE_ARTIFACT_TYPE_CHUNK,
    NET_ROUTE_CHECKPOINT_MAX_RATIO,
    NET_ROUTE_L0_PROMOTE_RATIO,
    NET_ROUTE_LEAF_REANCHOR_RATIO,
    NET_ROUTE_MAX_OVERLAY_DEPTH,
    NetRouteNdrRule,
    NetRouteOverlayRef,
    _build_width_lookup_tables,
    _can_use_fork_pool,
    _compress_payload,
    _fold_calibration_frequencies,
    build_net_route_pack_from_shards,
    calibrate_default_via_map_from_shards,
    finalize_net_route_pack,
    pack_net_route_frame,
)
from .net_route_worker import (
    _METAL_LAYER_NAME_RE,
    _VIA_PAIR_HINT_RE,
    _VIA_SINGLE_LAYER_HINT_RE,
    build_metal_name_by_num,
    parse_def_nets_into_shards,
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
from .routing_pack import (
    BuiltRoutingPack,
    DEFAULT_ROUTING_GRID_SIZE,
    MAX_ROUTING_GRID_SIZE,
    MIN_ROUTING_GRID_SIZE,
    compute_adaptive_routing_dims,
)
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
_SKIP_SEC_START_RE = re.compile(rb"(?im)^[ \t]*(COMPONENTS|SPECIALNETS)\b")
_SKIP_SEC_END_RE = re.compile(rb"(?im)^[ \t]*END[ \t]+(COMPONENTS|SPECIALNETS)\b")
_GZ_NETS_BLOCK_BYTES = 4 * 1024 * 1024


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


def _parse_def_header_bytes(
    hb: bytes,
    default_dbu: float,
) -> tuple[
    float,
    dict[str, float],
    dict[str, float],
    dict[str, dict[str, float]],
    dict[str, tuple[str, str]],
]:
    """Parse DBU, `TRACKS`, `NONDEFAULTRULES`, and `VIAS` from pre-extracted DEF header bytes."""
    dbu = default_dbu
    raw_tracks_h: dict[str, list[tuple[float, int, float]]] = {}
    raw_tracks_v: dict[str, list[tuple[float, int, float]]] = {}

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

    return dbu, tracks_h, tracks_v, ndr_widths_um, via_layer_pairs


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
    header_parts: list[bytes] = []
    header_cap = 64 * 1024 * 1024
    header_len = 0
    skip_tag: bytes | None = None

    is_gz = def_path.name.lower().endswith(".gz")
    nets_start: int | None = None

    if is_gz:
        tail = b""
        for chunk in _iter_raw_chunks(def_path, 4 * 1024 * 1024):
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
                tail = b""
                break
            header_len, skip_tag = _append_header_piece(lines_blk, header_parts, header_len, header_cap, skip_tag)
        if tail:
            m_ns = _NETS_START_B_RE.search(tail)
            pre = tail[: m_ns.start()] if m_ns else tail
            header_len, skip_tag = _append_header_piece(pre, header_parts, header_len, header_cap, skip_tag)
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

    dbu, tracks_h, tracks_v, ndr_widths_um, via_layer_pairs = _parse_def_header_bytes(
        b"".join(header_parts), default_dbu
    )
    return dbu, tracks_h, tracks_v, ndr_widths_um, via_layer_pairs, nets_start


def _find_nets_end_offset(def_path: Path, nets_start: int) -> int:
    """Locate byte offset of `END NETS` for uncompressed DEF (checks tail first in <1ms, falls back to forward scan)."""
    fsize = def_path.stat().st_size
    if nets_start >= fsize:
        return fsize
    tail_win = min(fsize - nets_start, 8 * 1024 * 1024)
    tail_off = fsize - tail_win
    with def_path.open("rb") as f:
        f.seek(tail_off)
        tail_buf = f.read(tail_win)
        m_tail = _END_NETS_B_RE.search(tail_buf)
        if m_tail:
            return tail_off + m_tail.start()
        f.seek(nets_start)
        pos_abs = nets_start
        overlap = b""
        while True:
            chunk = f.read(16 * 1024 * 1024)
            if not chunk:
                return fsize
            work = overlap + chunk
            ep = work.find(b"END NETS")
            if ep >= 0:
                m_en = _END_NETS_B_RE.search(work, max(0, ep - 16), min(len(work), ep + 32))
                if m_en:
                    return pos_abs - len(overlap) + m_en.start()
            elif b"end nets" in work or b"END\tNETS" in work or b"END  NETS" in work:
                m_en = _END_NETS_B_RE.search(work)
                if m_en:
                    return pos_abs - len(overlap) + m_en.start()
            pos_abs += len(chunk)
            overlap = work[-64:] if len(work) > 64 else work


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
    cont_sw = int(stats.get("continuation_switched", 0))
    cont_un = int(stats.get("continuation_unresolved", 0))
    if cont_sw or cont_un:
        msg += f" | via_continuation layer_switched={cont_sw:,}, unresolved={cont_un:,}"
    return msg


def extract_def_net_routes_and_routing_pack(
    def_path: Path,
    scene: FloorplanScene,
    *,
    fp_ver: str,
    design_stage: str | None = None,
    include_clock_nets: bool = False,
    build_routing_pack: bool = True,
    grid_size: int | Literal["auto"] | None = None,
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
    lef_via_layer_pairs: dict[str, tuple[str, str]] | None = None,
    def_section_index: Any | None = None,
    clock_stmts_out: list[bytes] | None = None,
    timing_out: dict[str, float] | None = None,
    overlay_anchors: Sequence[dict[str, Any]] | None = None,
    fetch_digest_shards: Callable[[Sequence[str]], list[bytes] | None] | None = None,
    build_digest: bool = False,
    max_overlay_depth: int = NET_ROUTE_MAX_OVERLAY_DEPTH,
    l0_promote_ratio: float = NET_ROUTE_L0_PROMOTE_RATIO,
    seed_via_masters: Sequence[str] | None = None,
    seed_taper_widths_um: Sequence[float] | None = None,
    seed_ndr_names: Sequence[str] | None = None,
) -> tuple[BuiltNetRoutePack | None, BuiltRoutingPack | None]:
    """Single-pass parallel DEF `NETS` extractor returning `(BuiltNetRoutePack, BuiltRoutingPack | None)`."""
    if not def_path.is_file():
        return None, None

    t_hdr0 = time.perf_counter()
    default_dbu = float(scene.stats.get("dbu") or 1000.0)
    is_gz = def_path.name.lower().endswith(".gz")
    net_ranges: list[tuple[int, int]] | None = None

    if def_section_index is not None and getattr(def_section_index, "header_bytes", None) is not None:
        dbu, tracks_h, tracks_v, ndr_widths_um, via_layer_pairs = _parse_def_header_bytes(
            def_section_index.header_bytes, default_dbu
        )
        raw_ranges = getattr(def_section_index, "net_ranges", None)
        if not is_gz and raw_ranges:
            net_ranges = list(raw_ranges)
    else:
        dbu, tracks_h, tracks_v, ndr_widths_um, via_layer_pairs, nets_start = _parse_def_header_full(
            def_path, default_dbu
        )
        if not is_gz and nets_start is not None:
            nets_end = _find_nets_end_offset(def_path, nets_start)
            if nets_end > nets_start:
                net_ranges = [(nets_start, nets_end)]
    t_hdr_sec = time.perf_counter() - t_hdr0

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
                if rname in ndr_widths_um:
                    def_lmap = ndr_widths_um[rname]
                    def_upper_keys = {k.upper() for k in def_lmap}
                    for lk, lv in clean_map.items():
                        if lk not in def_lmap and lk.upper() not in def_upper_keys:
                            def_lmap[lk] = lv

    # Seed metal layer order from TRACKS (canonical stack order) so layer indices stay consistent
    seed_metals: list[str] = sorted(set(tracks_h.keys()) | set(tracks_v.keys()), key=_natural_metal_sort_key)
    seed_ndrs: list[str] = sorted(ndr_widths_um.keys())

    # DEF: a via inside a routing path switches the following points to the via's other layer.
    # Parsers resolve it from DEF `VIAS` (wins) + Tech LEF `VIA` definitions, then the built-in name hint.
    parse_via_pairs: dict[str, tuple[str, str]] = {
        **{k: (v[0], v[1]) for k, v in (lef_via_layer_pairs or {}).items()},
        **via_layer_pairs,
    }
    hint_layer_names: set[str] = set(seed_metals) | set(def_widths_exact)
    for pa, pb in parse_via_pairs.values():
        hint_layer_names.add(pa)
        hint_layer_names.add(pb)
    metal_name_by_num = build_metal_name_by_num(hint_layer_names)

    # Routing grid & spatial bucket parameters
    cols, rows = compute_adaptive_routing_dims(scene.die_bbox, grid_size)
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

    die_w_q = max(1.0, (die_x1 - die_x0) * dbu)
    die_h_q = max(1.0, (die_y1 - die_y0) * dbu)
    max_abs_dbu = max(abs(x0_dbu), abs(y0_dbu), abs(x1_dbu), abs(y1_dbu))
    coord_typecode = "i" if max_abs_dbu < 1_000_000_000 else "q"

    eff_workers = (
        max(1, int(compress_workers))
        if compress_workers is not None
        else min(16, max(2, os.cpu_count() or 4))
    )
    can_fork = _can_use_fork_pool()

    worker_ctx = {
        "include_clock_nets": include_clock_nets,
        "build_routing_pack": build_routing_pack,
        "collect_clock_nets": clock_stmts_out is not None,
        "tracks_h": tracks_h,
        "tracks_v": tracks_v,
        "def_widths_exact": def_widths_exact,
        "def_widths_upper": def_widths_upper,
        "ndr_widths_um": ndr_widths_um,
        "extra_ndr_exact": extra_ndr_exact,
        "extra_ndr_upper": extra_ndr_upper,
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
        "int_bin_w": int_bin_w,
        "int_bin_h": int_bin_h,
        "die_x0_q": x0_dbu,
        "die_y0_q": y0_dbu,
        "die_w_q": die_w_q,
        "die_h_q": die_h_q,
        "seed_metals": seed_metals,
        "seed_ndrs": seed_ndrs,
        "coord_typecode": coord_typecode,
        "via_layer_pairs": parse_via_pairs,
        "metal_name_by_num": metal_name_by_num,
    }

    t_parse0 = time.perf_counter()
    rs_mod = get_rust_accel()
    rs_store: Any = None
    shards: list[Any]
    layer_grids: dict[str, array] = {}
    layer_stats: dict[str, list[int]] = {}

    if rs_mod is not None:
        @dataclass(slots=True)
        class _RsShardMeta:
            metals: list[str]
            ndrs: list[str]
            ndr_first_seq: dict[str, tuple[int, int]]
            tapers: list[float]
            taper_first_seq: dict[float, tuple[int, int]]
            vias: list[str]
            via_ctx_counts: dict[tuple[int, int, int], int]

        rs_store, rs_meta = rs_mod.RsNetRouteStore.parse_def_nets(
            str(def_path),
            net_ranges,
            include_clock_nets,
            build_routing_pack,
            clock_stmts_out is not None,
            tracks_h,
            tracks_v,
            def_widths_exact,
            ndr_widths_um,
            extra_ndr_exact,
            cols,
            rows,
            x0_dbu,
            y0_dbu,
            x1_dbu,
            y1_dbu,
            bin_w_dbu,
            bin_h_dbu,
            inv_bin_w,
            inv_bin_h,
            int_bin_w,
            int_bin_h,
            x0_dbu,
            y0_dbu,
            die_w_q,
            die_h_q,
            seed_metals,
            seed_ndrs,
            eff_workers,
            parse_via_pairs,
            metal_name_by_num,
        )
        t_parse_sec = time.perf_counter() - t_parse0
        via_cont_switched = sum(int(sm.get("via_cont_switched", 0)) for sm in rs_meta["shards"])
        via_cont_unresolved = sum(int(sm.get("via_cont_unresolved", 0)) for sm in rs_meta["shards"])

        if clock_stmts_out is not None and rs_meta["clock_stmts"]:
            clock_stmts_out.extend(rs_meta["clock_stmts"])

        t_rtg0 = time.perf_counter()
        if build_routing_pack:
            need_swap = sys.byteorder != "little"
            for lname, raw_g in rs_meta["layer_grids"].items():
                if len(raw_g) == n_bins * 4:
                    arr = array("I")
                else:
                    arr = array("Q")
                arr.frombytes(raw_g)
                if need_swap:
                    arr.byteswap()
                layer_grids[lname] = arr
                layer_stats[lname] = list(rs_meta["layer_stats"][lname])

        shards = [
            _RsShardMeta(
                metals=sm["metals"],
                ndrs=sm["ndrs"],
                ndr_first_seq=sm["ndr_first_seq"],
                tapers=sm["tapers"],
                taper_first_seq=dict(sm["taper_first_seq"]),
                vias=sm["vias"],
                via_ctx_counts=dict(sm["via_ctx_counts"]),
            )
            for sm in rs_meta["shards"]
        ]
        total_nets = int(rs_meta["total_nets"])
    else:
        shards = parse_def_nets_into_shards(
            def_path,
            ctx=worker_ctx,
            net_ranges=net_ranges,
            n_workers=eff_workers,
            can_fork=can_fork,
        )
        t_parse_sec = time.perf_counter() - t_parse0
        via_cont_switched = sum(sh.via_cont_switched for sh in shards)
        via_cont_unresolved = sum(sh.via_cont_unresolved for sh in shards)

        # Export captured `+ USE CLOCK` raw statements in exact DEF file order for CTS
        if clock_stmts_out is not None:
            all_clk: list[tuple[int, bytes]] = []
            for sh in shards:
                if sh.clock_stmts:
                    all_clk.extend(sh.clock_stmts)
                    sh.clock_stmts = []
            all_clk.sort(key=lambda item: item[0])
            clock_stmts_out.extend(stmt for _, stmt in all_clk)

        # 1. Merge routing grids across workers & finalize DAFPRTG1 (if requested)
        t_rtg0 = time.perf_counter()
        if build_routing_pack:
            for sh in shards:
                for lname, g in sh.layer_grids.items():
                    dst = layer_grids.get(lname)
                    st_src = sh.layer_stats[lname]
                    if dst is None:
                        layer_grids[lname] = g
                        layer_stats[lname] = list(st_src)
                    else:
                        st_dst = layer_stats[lname]
                        st_dst[0] += st_src[0]
                        st_dst[1] += st_src[1]
                        st_dst[2] += st_src[2]
                        for bi in range(len(dst)):
                            v = g[bi]
                            if v:
                                dst[bi] += v
                sh.layer_grids = {}
                sh.layer_stats = {}
        total_nets = sum(len(sh.ndr_ids) for sh in shards)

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
    layer_grids.clear()
    t_rtg_sec = time.perf_counter() - t_rtg0

    if total_nets == 0:
        if timing_out is not None:
            timing_out.update(
                {
                    "header_sec": round(t_hdr_sec, 3),
                    "nets_parse_sec": round(t_parse_sec, 3),
                    "routing_grid_sec": round(t_rtg_sec, 3),
                }
            )
        return None, built_routing

    # 2. Merge global tiny metadata tables (metals, NDRs, tapers) deterministically across shards
    t_via0 = time.perf_counter()
    all_metal_set: set[str] = set(seed_metals)
    for sh in shards:
        all_metal_set.update(sh.metals)
    sorted_metals = sorted(all_metal_set, key=_natural_metal_sort_key)
    new_layer_idx_by_name = {nm: i for i, nm in enumerate(sorted_metals)}
    new_layer_idx_by_upper = {nm.upper(): i for nm, i in new_layer_idx_by_name.items()}
    new_layer_idx_by_num: dict[int, int] = {}
    for nm, i in new_layer_idx_by_name.items():
        mm = _METAL_LAYER_NAME_RE.match(nm)
        if mm:
            new_layer_idx_by_num.setdefault(int(mm.group(1)), i)

    ndr_first_seq_global: dict[str, tuple[int, int]] = {nm: (-1, i) for i, nm in enumerate(seed_ndrs)}
    for sh in shards:
        for rname, skey in sh.ndr_first_seq.items():
            prev = ndr_first_seq_global.get(rname)
            if prev is None or skey < prev:
                ndr_first_seq_global[rname] = skey
    ordered_ndr_names: list[str] = []
    seen_ndr_names: set[str] = set()
    for nm in seed_ndr_names or ():
        s = str(nm)
        if s and s not in seen_ndr_names and len(ordered_ndr_names) < 255:
            seen_ndr_names.add(s)
            ordered_ndr_names.append(s)
    for nm, _ in sorted(ndr_first_seq_global.items(), key=lambda kv: kv[1]):
        if nm not in seen_ndr_names and len(ordered_ndr_names) < 255:
            seen_ndr_names.add(nm)
            ordered_ndr_names.append(nm)
    ndr_id_by_name: dict[str, int] = {nm: i + 1 for i, nm in enumerate(ordered_ndr_names)}
    for rname in ordered_ndr_names:
        if rname not in ndr_widths_um:
            ndr_widths_um[rname] = dict(extra_ndr_exact.get(rname, {}))

    taper_first_seq_global: dict[float, tuple[int, int]] = {}
    for sh in shards:
        for tw, skey in sh.taper_first_seq.items():
            prev = taper_first_seq_global.get(tw)
            if prev is None or skey < prev:
                taper_first_seq_global[tw] = skey
    taper_widths_um: list[float] = []
    seen_tapers: set[float] = set()
    for tw_raw in seed_taper_widths_um or ():
        tw_f = float(tw_raw)
        if tw_f > 0.0 and tw_f not in seen_tapers and len(taper_widths_um) < 4096:
            seen_tapers.add(tw_f)
            taper_widths_um.append(tw_f)
    for tw, _ in sorted(taper_first_seq_global.items(), key=lambda kv: kv[1]):
        if tw not in seen_tapers and len(taper_widths_um) < 4096:
            seen_tapers.add(tw)
            taper_widths_um.append(tw)
    global_taper_idx_by_val: dict[float, int] = {tw: i for i, tw in enumerate(taper_widths_um)}

    # 3. Resolve ONLY unique `(vname, cl, nl)` keys in parent (O(unique masters), safe for corporate via_resolver)
    via_master_names_set: set[str] = set()
    pair_via_freq_names: dict[tuple[int, int], Counter[str]] = {}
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

    global_via_ctx_counts: dict[tuple[str, int, int | None], int] = {}
    shard_layer_remaps: list[tuple[int, ...]] = []
    for sh in shards:
        lremap = tuple(new_layer_idx_by_name[nm] for nm in sh.metals)
        shard_layer_remaps.append(lremap)
        sh_vias = sh.vias
        for (lvid, lcl, lnl_p1), cnt in sh.via_ctx_counts.items():
            vname = sh_vias[lvid]
            gcl = lremap[lcl]
            gnl = lremap[lnl_p1 - 1] if lnl_p1 > 0 else None
            gkey = (vname, gcl, gnl)
            global_via_ctx_counts[gkey] = global_via_ctx_counts.get(gkey, 0) + cnt

    via_ctx_cache: dict[
        tuple[str, int, int | None],
        tuple[tuple[tuple[int, int, str], ...], ViaResolutionSource, bool, bool, bool, bool, bool, bool],
    ] = {}

    for ckey, cnt in global_via_ctx_counts.items():
        vname, cl, nl = ckey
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
        via_ctx_cache[ckey] = (
            tuple(eff_entries_l),
            source,
            is_stacked,
            is_oriented,
            ctx_cmp,
            ctx_diff,
            hint_cmp,
            hint_diff,
        )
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
        for fl, tl, eff_name in eff_entries_l:
            if tl == fl + 1:
                pair_via_freq_names.setdefault((fl, tl), Counter())[eff_name] += cnt

    via_resolution_stats["unique_via_masters"] = len(seen_raw_via_masters)
    via_resolution_stats["continuation_switched"] = via_cont_switched
    via_resolution_stats["continuation_unresolved"] = via_cont_unresolved
    if via_resolution_stats["total"] > 0:
        logger.info("%s", format_via_resolution_log(via_resolution_stats))

    via_masters: list[str] = []
    seen_via_seed: set[str] = set()
    for vm_raw in seed_via_masters or ():
        vm_s = str(vm_raw)
        if vm_s and vm_s not in seen_via_seed and len(via_masters) < 65_535:
            seen_via_seed.add(vm_s)
            via_masters.append(vm_s)
    for vm_s in sorted(via_master_names_set):
        if vm_s not in seen_via_seed and len(via_masters) < 65_535:
            seen_via_seed.add(vm_s)
            via_masters.append(vm_s)
    via_id_by_name = {nm: i for i, nm in enumerate(via_masters)}

    # Build tiny per-shard remap tables for parallel calibration & chunk encoding
    shard_remaps = []
    for sh, lremap in zip(shards, shard_layer_remaps):
        l_ident = all(lremap[i] == i for i in range(len(lremap)))
        l_mono = all(lremap[i] < lremap[i + 1] for i in range(len(lremap) - 1))
        nremap = (0,) + tuple(ndr_id_by_name[nm] for nm in sh.ndrs)
        tremap = tuple(global_taper_idx_by_val[tw] for tw in sh.tapers)
        t_ident = all(tremap[i] == i for i in range(len(tremap)))
        t_mono = all(tremap[i] < tremap[i + 1] for i in range(len(tremap) - 1))
        need_resort = (not l_mono) or (not t_mono)
        vmap: dict[tuple[int, int, int], tuple[tuple[int, int, int], ...]] = {}
        sh_vias = sh.vias
        for lkey in sh.via_ctx_counts:
            lvid, lcl, lnl_p1 = lkey
            gkey = (sh_vias[lvid], lremap[lcl], lremap[lnl_p1 - 1] if lnl_p1 > 0 else None)
            eff_entries = via_ctx_cache[gkey][0]
            vmap[lkey] = tuple(
                (fl if fl <= tl else tl, tl if fl <= tl else fl, via_id_by_name[eff_nm])
                for fl, tl, eff_nm in eff_entries
            )
        shard_remaps.append((lremap, l_ident, nremap, tremap, t_ident, need_resort, vmap))
    t_via_sec = time.perf_counter() - t_via0

    # 4. Build layer default widths and NDR rule table before via calibration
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

    # 5. Parallel shard-backed default via calibration (zero parent tuple graph)
    t_cal0 = time.perf_counter()
    fallback_pair_freq: dict[tuple[int, int], Counter[int]] = {
        pair: Counter({via_id_by_name[nm]: cnt for nm, cnt in ctr.items()})
        for pair, ctr in pair_via_freq_names.items()
    }
    if rs_store is not None:
        enable_width_classes = bool(
            (layer_default_widths_um and (ndr_rules or taper_widths_um))
            or (ndr_rules and any(r.layer_widths_um or r.default_width_um for r in ndr_rules))
            or taper_widths_um
        )
        dw_tbl: list[float] = []
        ndr_rank_tbl: dict[int, list[int]] = {}
        if enable_width_classes:
            dw_tbl, ndr_rank_tuples, _ = _build_width_lookup_tables(
                metal_layers=sorted_metals,
                layer_default_widths_um=layer_default_widths_um,
                ndr_rules=ndr_rules,
            )
            ndr_rank_tbl = {rid: list(ranks) for rid, ranks in ndr_rank_tuples.items()}
        rs_remaps = [
            (
                list(lremap),
                l_ident,
                list(nremap),
                list(tremap),
                t_ident,
                need_resort,
                {k: list(v) for k, v in vmap.items()},
            )
            for lremap, l_ident, nremap, tremap, t_ident, need_resort, vmap in shard_remaps
        ]
        ndr_name_by_id = {r.id: r.name for r in ndr_rules}
        scale_to_um = 1.0 / dbu

        # 4.5 Smart bounded-depth ECO overlay anchor selection & Rust canonical diff
        t_ov0 = time.perf_counter()
        best_anchor: dict[str, Any] | None = None
        best_plan: Any | None = None
        overlay_mode = "base"
        overlay_reason = "no_anchors"
        has_rs_overlay = hasattr(rs_store, "compute_canonical_hashes") and hasattr(
            rs_store, "diff_against_digest_shards"
        )
        eff_max_depth = max(0, min(8, int(max_overlay_depth)))
        if (
            has_rs_overlay
            and eff_max_depth > 0
            and overlay_anchors
            and fetch_digest_shards is not None
        ):
            sx0, sy0, sx1, sy1 = scene.die_bbox
            eligible: list[dict[str, Any]] = []
            for anc in overlay_anchors:
                if not isinstance(anc, dict):
                    continue
                try:
                    adepth = int(anc.get("depth", 0))
                    dshas = anc.get("digest_shas") or []
                    idx_sha = str(anc.get("index_sha256") or "")
                    base_sha = str(anc.get("base_index_sha256") or idx_sha)
                    anc_counts = anc.get("ancestor_layer_net_counts")
                    own_cnt = int(anc.get("own_net_count", -1))
                    adbu = float(anc.get("dbu_per_micron", 0.0))
                    abbox = anc.get("die_bbox_um")
                    aclk = bool(anc.get("includes_clock_nets", False))
                except (TypeError, ValueError):
                    continue
                if adepth < 0 or adepth >= eff_max_depth:
                    continue
                if not dshas or len(idx_sha) != 64 or len(base_sha) != 64 or own_cnt < 0:
                    continue
                if not isinstance(anc_counts, list) or len(anc_counts) != adepth:
                    continue
                if aclk != bool(include_clock_nets):
                    continue
                if abs(adbu - float(dbu)) > 1e-6:
                    continue
                if not (isinstance(abbox, (list, tuple)) and len(abbox) == 4):
                    continue
                if (
                    abs(float(abbox[0]) - sx0) > 0.02
                    or abs(float(abbox[1]) - sy0) > 0.02
                    or abs(float(abbox[2]) - sx1) > 0.02
                    or abs(float(abbox[3]) - sy1) > 0.02
                ):
                    continue
                eligible.append(
                    {
                        **anc,
                        "depth": adepth,
                        "index_sha256": idx_sha,
                        "base_index_sha256": base_sha,
                        "ancestor_layer_net_counts": [int(x) for x in anc_counts],
                        "own_net_count": own_cnt,
                        "digest_shas": [str(s) for s in dshas],
                    }
                )

            if eligible:
                eligible.sort(key=lambda a: (int(a["depth"]), int(a.get("order_rank", 0))), reverse=True)
                rs_store.compute_canonical_hashes(
                    rs_remaps,
                    sorted_metals,
                    ndr_name_by_id,
                    via_masters,
                    taper_widths_um,
                    eff_workers,
                )

                def _eval_anchor(cand: dict[str, Any]) -> Any | None:
                    dframes = fetch_digest_shards(cand["digest_shas"])
                    if not dframes or len(dframes) != len(cand["digest_shas"]):
                        return None
                    child_anc_counts = list(cand["ancestor_layer_net_counts"]) + [int(cand["own_net_count"])]
                    return rs_store.diff_against_digest_shards(dframes, child_anc_counts, eff_workers)

                a1 = eligible[0]
                plan1 = _eval_anchor(a1)
                if plan1 is not None:
                    best_anchor, best_plan = a1, plan1
                    overlay_reason = "deepest_anchor"
                    # If attaching to a1 creates a leaf at max_depth and drift exceeds threshold,
                    # check the deepest eligible ancestor with depth <= max_depth - 2 for checkpoint promotion.
                    if (
                        int(a1["depth"]) == eff_max_depth - 1
                        and eff_max_depth >= 3
                        and float(plan1.changed_ratio) > NET_ROUTE_LEAF_REANCHOR_RATIO
                    ):
                        shallow_cands = [a for a in eligible[1:] if int(a["depth"]) <= eff_max_depth - 2]
                        if shallow_cands:
                            a2 = shallow_cands[0]
                            plan2 = _eval_anchor(a2)
                            if (
                                plan2 is not None
                                and float(plan2.changed_ratio) < NET_ROUTE_CHECKPOINT_MAX_RATIO
                                and float(plan2.changed_ratio) <= float(plan1.changed_ratio) + 0.25
                            ):
                                best_anchor, best_plan = a2, plan2
                                overlay_reason = "checkpoint_promote"

                    if float(best_plan.changed_ratio) > float(l0_promote_ratio):
                        overlay_reason = f"l0_promote_ratio_{best_plan.changed_ratio:.3f}"
                        best_anchor, best_plan = None, None
                    else:
                        overlay_mode = "overlay"
        t_ov_sec = time.perf_counter() - t_ov0

        if best_plan is not None and best_anchor is not None:
            new_layer_depth = int(best_anchor["depth"]) + 1
            want_build_digest = bool(build_digest) and (new_layer_depth < eff_max_depth)
            if best_plan.changed_count > 0:
                any_pair_freq, junc_freq = rs_store.calibrate_vias(
                    rs_remaps,
                    enable_width_classes,
                    dw_tbl,
                    ndr_rank_tbl,
                    taper_widths_um,
                    eff_workers,
                    best_plan,
                )
                default_via_by_layer_pair = _fold_calibration_frequencies(
                    any_pair_freq=any_pair_freq,
                    junc_freq=junc_freq,
                    fallback_pair_freq=fallback_pair_freq,
                    enable_width_classes=enable_width_classes,
                )
            else:
                default_via_by_layer_pair = {}
        else:
            new_layer_depth = 0
            want_build_digest = bool(build_digest) and has_rs_overlay
            any_pair_freq, junc_freq = rs_store.calibrate_vias(
                rs_remaps,
                enable_width_classes,
                dw_tbl,
                ndr_rank_tbl,
                taper_widths_um,
                eff_workers,
            )
            default_via_by_layer_pair = _fold_calibration_frequencies(
                any_pair_freq=any_pair_freq,
                junc_freq=junc_freq,
                fallback_pair_freq=fallback_pair_freq,
                enable_width_classes=enable_width_classes,
            )
        t_cal_sec = time.perf_counter() - t_cal0

        # 6. Parallel Rust CDC chunking & DAFPNET1 v1 encoding (overlay encodes changed nets only!)
        t_enc0 = time.perf_counter()
        dvia_flat: list[tuple[int, int, str, str, int]] = []
        for k, vm in default_via_by_layer_pair.items():
            if isinstance(k[0], tuple):
                pair = k[0]
                if len(k) == 3:
                    dvia_flat.append((pair[0], pair[1], k[1], k[2], vm))
                else:
                    dvia_flat.append((pair[0], pair[1], k[1], "", vm))
            else:
                dvia_flat.append((k[0], k[1], "", "", vm))
        if has_rs_overlay:
            rs_enc = rs_store.encode_chunks(
                rs_remaps,
                dvia_flat,
                sorted_metals,
                ndr_name_by_id,
                via_masters,
                taper_widths_um,
                dw_tbl,
                ndr_rank_tbl,
                scene.die_bbox,
                scale_to_um,
                codec,
                chunk_order,
                cdc_min_raw_bytes,
                cdc_avg_raw_bytes,
                cdc_max_raw_bytes,
                eff_workers,
                best_plan,
                want_build_digest,
                new_layer_depth,
            )
        else:
            rs_enc = rs_store.encode_chunks(
                rs_remaps,
                dvia_flat,
                sorted_metals,
                ndr_name_by_id,
                via_masters,
                taper_widths_um,
                dw_tbl,
                ndr_rank_tbl,
                scene.die_bbox,
                scale_to_um,
                codec,
                chunk_order,
                cdc_min_raw_bytes,
                cdc_avg_raw_bytes,
                cdc_max_raw_bytes,
                eff_workers,
            )
        built_chunks: list[BuiltNetRouteChunk] = []
        for cd in rs_enc["chunks"]:
            framed = cd["framed_bytes"]
            digest = cd["sha256"]
            if codec == "lzma":
                comp = _compress_payload(framed, "lzma", lzma_preset=lzma_preset)
                framed = pack_net_route_frame(NET_ROUTE_ARTIFACT_TYPE_CHUNK, comp, codec="lzma")
                digest = sha256(framed).hexdigest()
            tmask16_hex = cd["tile_mask_16_hex"]
            built_chunks.append(
                BuiltNetRouteChunk(
                    chunk_no=cd["chunk_no"],
                    sha256=digest,
                    framed_bytes=framed,
                    raw_byte_length=cd["raw_byte_length"],
                    codec=codec,
                    net_count=cd["net_count"],
                    seg_count=cd["seg_count"],
                    via_exception_count=cd["via_exception_count"],
                    first_net=cd["first_net"],
                    last_net=cd["last_net"],
                    bbox_um=tuple(cd["bbox_um"]),
                    layer_mask=cd["layer_mask"],
                    tile_mask=cd["tile_mask"],
                    tile_mask_16=int(tmask16_hex, 16) if tmask16_hex else 0,
                    spatial_bucket=cd["spatial_bucket"],
                    net_bloom_b64=cd["net_bloom_b64"],
                    prefix_bloom_b64=cd["prefix_bloom_b64"],
                )
            )
        via_filter_stats = dict(rs_enc["via_filter_stats"])
        digest_shards_out = list(rs_enc.get("digest_shards") or ())

        overlay_ref: NetRouteOverlayRef | None = None
        tomb_bytes_out: bytes | None = None
        overlay_stats_out: dict[str, Any] | None = None
        if best_plan is not None and best_anchor is not None:
            child_anc_counts = list(best_anchor["ancestor_layer_net_counts"]) + [int(best_anchor["own_net_count"])]
            has_tomb = bool(best_plan.has_tombstones)
            tomb_sha = str(best_plan.tombstone_sha256) if has_tomb else None
            tomb_bytes_out = bytes(best_plan.tombstone_bytes()) if has_tomb else None
            own_cnt = sum(c.net_count for c in built_chunks)
            overlay_ref = NetRouteOverlayRef(
                parent_index_sha256=str(best_anchor["index_sha256"]),
                base_index_sha256=str(best_anchor["base_index_sha256"]),
                depth=new_layer_depth,
                ancestor_layer_net_counts=child_anc_counts,
                tombstone_sha256=tomb_sha,
                tombstone_byte_length=len(tomb_bytes_out) if tomb_bytes_out else 0,
                own_net_count=own_cnt,
                unchanged_net_count=int(best_plan.unchanged_count),
                modified_net_count=int(best_plan.modified_count),
                added_net_count=int(best_plan.added_count),
                deleted_net_count=int(best_plan.deleted_count),
                parent_fp_ver=str(best_anchor.get("fp_ver") or "")[:160] or None,
            )
            overlay_stats_out = {
                "mode": overlay_mode,
                "reason": overlay_reason,
                "depth": new_layer_depth,
                "parent_fp_ver": overlay_ref.parent_fp_ver,
                "total_nets": int(best_plan.total_nets),
                "unchanged_nets": int(best_plan.unchanged_count),
                "modified_nets": int(best_plan.modified_count),
                "added_nets": int(best_plan.added_count),
                "deleted_nets": int(best_plan.deleted_count),
                "changed_ratio": round(float(best_plan.changed_ratio), 5),
                "tombstone_bytes": overlay_ref.tombstone_byte_length,
                "digest_shard_count": len(digest_shards_out),
                "overlay_diff_sec": round(t_ov_sec, 3),
            }
        elif digest_shards_out:
            overlay_stats_out = {
                "mode": "base",
                "reason": overlay_reason,
                "depth": 0,
                "total_nets": int(rs_enc["total_nets"]),
                "digest_shard_count": len(digest_shards_out),
                "digest_total_bytes": sum(len(b) for _, b, _ in digest_shards_out),
                "overlay_diff_sec": round(t_ov_sec, 3),
            }

        built_net_pack = finalize_net_route_pack(
            fp_ver=fp_ver,
            design_stage=design_stage,
            design_name=scene.design_name,
            source_tool="def",
            includes_clock_nets=include_clock_nets,
            die_bbox_um=scene.die_bbox,
            dbu_per_micron=dbu,
            coord_gcd_dbu=1,
            metal_layers=sorted_metals,
            layer_default_widths_um=layer_default_widths_um,
            ndr_rules=ndr_rules,
            taper_widths_um=taper_widths_um,
            via_masters=via_masters,
            default_via_by_layer_pair=default_via_by_layer_pair,
            chunk_order=chunk_order,
            built_chunks=built_chunks,
            net_count=int(rs_enc["total_nets"]),
            h_total=int(rs_enc["h_total"]),
            v_total=int(rs_enc["v_total"]),
            d_total=int(rs_enc["d_total"]),
            via_total=int(rs_enc["via_total"]),
            via_exc_total=int(rs_enc["via_exc_total"]),
            ndr_net_total=int(rs_enc["ndr_net_total"]),
            taper_total=int(rs_enc["taper_total"]),
            total_wirelength_um=round(float(rs_enc["wirelen_q"]) * scale_to_um, 2),
            via_resolution_stats=via_resolution_stats,
            via_filter_stats=via_filter_stats,
            overlay=overlay_ref,
            tombstone_bytes=tomb_bytes_out,
            digest_shards=digest_shards_out,
            overlay_stats=overlay_stats_out,
        )
        t_enc_sec = time.perf_counter() - t_enc0
    else:
        default_via_by_layer_pair, dedup_via_counts_by_shard = calibrate_default_via_map_from_shards(
            shards,
            shard_remaps,
            fallback_pair_freq=fallback_pair_freq,
            metal_layers=sorted_metals,
            layer_default_widths_um=layer_default_widths_um,
            ndr_rules=ndr_rules,
            taper_widths_um=taper_widths_um,
            workers=eff_workers,
        )
        t_cal_sec = time.perf_counter() - t_cal0

        # 6. Parallel shard-backed CDC chunking & encoding
        t_enc0 = time.perf_counter()
        built_net_pack = build_net_route_pack_from_shards(
            fp_ver=fp_ver,
            design_name=scene.design_name,
            die_bbox_um=scene.die_bbox,
            dbu_per_micron=dbu,
            coord_gcd_dbu=1,
            metal_layers=sorted_metals,
            layer_default_widths_um=layer_default_widths_um,
            ndr_rules=ndr_rules,
            taper_widths_um=taper_widths_um,
            via_masters=via_masters,
            default_via_by_layer_pair=default_via_by_layer_pair,
            shards=shards,
            remaps=shard_remaps,
            dedup_via_counts_by_shard=dedup_via_counts_by_shard,
            source_tool="def",
            design_stage=design_stage,
            includes_clock_nets=include_clock_nets,
            codec=codec,
            chunk_order=chunk_order,
            lzma_preset=lzma_preset,
            cdc_min_raw_bytes=cdc_min_raw_bytes,
            cdc_avg_raw_bytes=cdc_avg_raw_bytes,
            cdc_max_raw_bytes=cdc_max_raw_bytes,
            compress_workers=eff_workers,
            via_resolution_stats=via_resolution_stats,
        )
        t_enc_sec = time.perf_counter() - t_enc0

    if timing_out is not None:
        timing_out.update(
            {
                "header_sec": round(t_hdr_sec, 3),
                "nets_parse_sec": round(t_parse_sec, 3),
                "routing_grid_sec": round(t_rtg_sec, 3),
                "via_resolve_sec": round(t_via_sec, 3),
                "via_calibrate_sec": round(t_cal_sec, 3),
                "chunk_encode_sec": round(t_enc_sec, 3),
            }
        )

    return built_net_pack, built_routing
