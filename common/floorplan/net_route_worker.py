"""High-throughput fork-parallel & `.def.gz`-streaming DEF `NETS` worker for `DAFPNET1` + `DAFPRTG1`.

Keeps per-worker parsed geometry in flat C `array` buffers (instead of tens of millions of Python
tuples) so multi-core workers return compact shards with near-zero pickle overhead and minimal RAM.
"""
from __future__ import annotations

from array import array
from dataclasses import dataclass
import math
import multiprocessing as mp
from pathlib import Path
import re
from typing import Any

from .def_mbist_extractor import _split_semicolon_ranges
from .lef_parser import _iter_raw_chunks
from .net_route_pack import (
    _SPATIAL_GLOBAL_BUCKET,
    _hilbert_16,
    _merge_collinear_1d,
)
from .routing_extractor import (
    _END_NETS_B_RE,
    _NETS_START_B_RE,
    _natural_metal_sort_key,
    _strip_def_comments_and_quotes,
)

_FIRST_ROUTE_CLAUSE_RE = re.compile(rb"\+\s*(?:ROUTED|FIXED|COVER)\s+", re.IGNORECASE)
_NET_USE_RE = re.compile(rb"\+\s*USE\s+([A-Za-z0-9_]+)", re.IGNORECASE)
_NET_NDR_RE = re.compile(rb"\+\s*NONDEFAULTRULE\s+([A-Za-z0-9_./\\-]+)", re.IGNORECASE)

# Fallback regex used only on rare route clauses containing backslash-escaped identifiers
_NET_ROUTE_DETAIL_RE = re.compile(
    rb"\+\s*(?:ROUTED|FIXED|COVER)\s+([A-Za-z0-9_./\\-]+)"
    rb"|\bNEW\s+([A-Za-z0-9_./\\-]+)"
    rb"|\bTAPERRULE\s+([A-Za-z0-9_./\\-]+)"
    rb"|(\bTAPER\b)"
    rb"|(\bVIRTUAL\b)"
    rb"|\bRECT\s+(?:MASK\s+\d+\s+)?\(\s*[+-]?\d+\s+[+-]?\d+\s*\)\s*\([^)]*\)"
    rb"|\bRECT\s+(?:MASK\s+\d+\s+)?\([^)]*\)"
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

_ROUTE_START_KEYWORDS = frozenset({b"ROUTED", b"FIXED", b"COVER"})
_METAL_LAYER_NAME_RE = re.compile(r"^(?:M|MET|METAL|ML)\s*(\d+)$", re.IGNORECASE)
_VIA_PAIR_HINT_RE = re.compile(r"(?:VIA|V|M)(\d+)[_-]?(?:M)?(\d+)", re.IGNORECASE)
_VIA_SINGLE_LAYER_HINT_RE = re.compile(r"^(?:VIA|V)(\d+)(?:[^0-9]|$)", re.IGNORECASE)
_VIA_SKIP_KEYWORDS = frozenset({
    b"N", b"S", b"E", b"W", b"FN", b"FS", b"FE", b"FW",
    b"ROUTED", b"FIXED", b"COVER", b"NEW", b"TAPER", b"TAPERRULE",
    b"VIRTUAL", b"RECT", b"MASK", b"STYLE", b"SHAPE", b"DO", b"BY", b"STEP",
    b"MUSTJOIN", b"ORIGINAL", b"USE", b"SOURCE", b"WEIGHT", b"PROPERTY",
    b"NONDEFAULTRULE", b"SHIELDNET", b"PATTERN", b"ESTCAP", b"XTALK",
    b"FIXEDBUMP", b"SUBNET", b"VPIN", b"NOSHIELD", b"PIN",
})

_GZ_NETS_BLOCK_BYTES = 2 * 1024 * 1024
_READ_CHUNK_BYTES = 8 * 1024 * 1024


def via_hint_layer_names(via_name: str, metal_name_by_num: dict[int, str]) -> tuple[str, str] | None:
    """Built-in via-name hint (`VIA12`, `V2_3`, `M2M3`, `VIA4...`) -> two metal layer names, or `None`."""
    hm = _VIA_PAIR_HINT_RE.search(via_name)
    if hm:
        a = metal_name_by_num.get(int(hm.group(1)))
        b = metal_name_by_num.get(int(hm.group(2)))
        if a is not None and b is not None and a != b:
            return a, b
    sm = _VIA_SINGLE_LAYER_HINT_RE.match(via_name)
    if sm:
        n1 = int(sm.group(1))
        a = metal_name_by_num.get(n1)
        b = metal_name_by_num.get(n1 + 1)
        if a is not None and b is not None and a != b:
            return a, b
    return None


def build_metal_name_by_num(layer_names: Any) -> dict[int, str]:
    """Map metal numbers to canonical layer names (first in natural stack order wins)."""
    out: dict[int, str] = {}
    for nm in sorted(set(layer_names), key=_natural_metal_sort_key):
        mm = _METAL_LAYER_NAME_RE.match(nm)
        if mm:
            out.setdefault(int(mm.group(1)), nm)
    return out


def _unescape_def_name_b(raw: bytes) -> str:
    if b"\\" in raw:
        return raw.replace(b"\\", b"").decode("utf-8", "replace").strip()
    return raw.decode("utf-8", "replace").strip()


@dataclass(slots=True)
class _NetRouteWorkerShard:
    """Compact flat-array shard returned by one parallel `NETS` worker."""

    metals: list[str]
    ndrs: list[str]
    ndr_first_seq: dict[str, tuple[int, int]]
    tapers: list[float]
    taper_first_seq: dict[float, tuple[int, int]]
    vias: list[str]
    via_ctx_counts: dict[tuple[int, int, int], int]
    names_blob: bytes
    name_ends: array
    ndr_ids: array
    buckets: array
    h_ends: array
    v_ends: array
    d_ends: array
    via_ends: array
    h_arr: array
    v_arr: array
    d_arr: array
    via_arr: array
    wirelen_q: float
    taper_total: int
    ndr_net_total: int
    layer_grids: dict[str, array]
    layer_stats: dict[str, list[int]]
    clock_stmts: list[tuple[int, bytes]]
    via_cont_switched: int = 0
    via_cont_unresolved: int = 0


def _rasterize_seg_fast(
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
    """Exact same DBU length rasterization as `net_route_extractor._rasterize_segment_to_grid` (positional args)."""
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
                    row_off = gy * cols
                    if gx0 == gx1:
                        grid[row_off + gx0] += seg_len
                    else:
                        first_part = int(x0_dbu + (gx0 + 1) * bin_w_dbu) - lo
                        if first_part > 0:
                            grid[row_off + gx0] += first_part
                        last_part = hi - int(x0_dbu + gx1 * bin_w_dbu)
                        if last_part > 0:
                            grid[row_off + gx1] += last_part
                        for gx in range(gx0 + 1, gx1):
                            grid[row_off + gx] += int_bin_w
    elif ax == nx:
        if ay != ny and x0_dbu <= ax <= x1_dbu:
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
                        first_part = int(y0_dbu + (gy0 + 1) * bin_h_dbu) - lo
                        if first_part > 0:
                            grid[gy0 * cols + gx] += first_part
                        last_part = hi - int(y0_dbu + gy1 * bin_h_dbu)
                        if last_part > 0:
                            grid[gy1 * cols + gx] += last_part
                        for gy in range(gy0 + 1, gy1):
                            grid[gy * cols + gx] += int_bin_h
    else:
        dx = nx - ax
        dy = ny - ay
        seg_len_f = math.hypot(dx, dy)
        if seg_len_f > 0.0:
            seg_len_i = int(round(seg_len_f))
            stat[0] += 1
            if abs(dx) >= abs(dy):
                stat[1] += seg_len_i
            else:
                stat[2] += seg_len_i
            steps = max(1, min(64, int(max(abs(dx) * inv_bin_w, abs(dy) * inv_bin_h)) + 1))
            part_len = max(1, seg_len_i // steps)
            for s_i in range(steps):
                t = (s_i + 0.5) / steps
                sx = ax + dx * t
                sy = ay + dy * t
                gx = int((sx - x0_dbu) * inv_bin_w)
                gy = int((sy - y0_dbu) * inv_bin_h)
                if 0 <= gx <= max_gx and 0 <= gy <= max_gy:
                    grid[gy * cols + gx] += part_len


class _NetRouteWorkerAccumulator:
    """Stateful per-worker accumulator that parses `NETS` blocks into one compact `_NetRouteWorkerShard`."""

    def __init__(self, ctx: dict[str, Any]) -> None:
        self.include_clock_nets: bool = ctx["include_clock_nets"]
        self.build_routing_pack: bool = ctx["build_routing_pack"]
        self.collect_clock_nets: bool = ctx["collect_clock_nets"]
        self.tracks_h: dict[str, float] = ctx["tracks_h"]
        self.tracks_v: dict[str, float] = ctx["tracks_v"]
        self.def_widths_exact: dict[str, float] = ctx["def_widths_exact"]
        self.def_widths_upper: dict[str, float] = ctx["def_widths_upper"]
        self.ndr_widths_um: dict[str, dict[str, float]] = ctx["ndr_widths_um"]
        self.extra_ndr_exact: dict[str, dict[str, float]] = ctx["extra_ndr_exact"]
        self.extra_ndr_upper: dict[str, dict[str, float]] = ctx["extra_ndr_upper"]

        self.cols: int = ctx["cols"]
        self.rows: int = ctx["rows"]
        self.n_bins: int = self.cols * self.rows
        self.x0_dbu: float = ctx["x0_dbu"]
        self.y0_dbu: float = ctx["y0_dbu"]
        self.x1_dbu: float = ctx["x1_dbu"]
        self.y1_dbu: float = ctx["y1_dbu"]
        self.bin_w_dbu: float = ctx["bin_w_dbu"]
        self.bin_h_dbu: float = ctx["bin_h_dbu"]
        self.inv_bin_w: float = ctx["inv_bin_w"]
        self.inv_bin_h: float = ctx["inv_bin_h"]
        self.int_bin_w: int = ctx["int_bin_w"]
        self.int_bin_h: int = ctx["int_bin_h"]

        self.die_x0_q: float = ctx["die_x0_q"]
        self.die_y0_q: float = ctx["die_y0_q"]
        self.die_w_q: float = ctx["die_w_q"]
        self.die_h_q: float = ctx["die_h_q"]
        self.die_w_25: float = self.die_w_q * 0.25
        self.die_h_25: float = self.die_h_q * 0.25
        self.inv_die_w_16: float = 16.0 / self.die_w_q
        self.inv_die_h_16: float = 16.0 / self.die_h_q

        # Seed local tables from header so common IDs are already canonical
        self.metals: list[str] = list(ctx["seed_metals"])
        self.metal_idx_by_name: dict[str, int] = {nm: i for i, nm in enumerate(self.metals)}
        self.layer_grids: dict[str, array] = {}
        self.layer_stats: dict[str, list[int]] = {}
        # Raw-bytes -> (lname, lidx, grid, stat) cache avoids decoding `b"M3"` millions of times
        self.metal_b_cache: dict[bytes, tuple[str, int, array | None, list[int] | None]] = {}

        self.ndrs: list[str] = list(ctx["seed_ndrs"])
        self.ndr_id_by_name: dict[str, int] = {nm: i + 1 for i, nm in enumerate(self.ndrs)}
        self.ndr_first_seq: dict[str, tuple[int, int]] = {nm: (-1, i) for i, nm in enumerate(self.ndrs)}
        self.ndr_b_cache: dict[bytes, int] = {nm.encode("utf-8"): i + 1 for i, nm in enumerate(self.ndrs)}

        self.tapers: list[float] = []
        self.taper_idx_by_val: dict[float, int] = {}
        self.taper_first_seq: dict[float, tuple[int, int]] = {}
        self.taper_def_by_lidx: dict[int, int] = {}

        self.vias: list[str] = []
        self.via_id_by_name: dict[str, int] = {}
        # Raw-bytes -> local_vid (-1 for skip keywords)
        self.via_b_cache: dict[bytes, int] = {kw: -1 for kw in _VIA_SKIP_KEYWORDS}
        self.via_ctx_counts: dict[tuple[int, int, int], int] = {}
        # DEF via -> layer switch: via master -> (layer, layer) and metal-number names for the hint fallback
        self.via_layer_pairs: dict[str, tuple[str, str]] = ctx.get("via_layer_pairs") or {}
        self.metal_name_by_num: dict[int, str] = ctx.get("metal_name_by_num") or {}
        self.via_pair_cache: dict[bytes, tuple[tuple[Any, ...], tuple[Any, ...]] | None] = {}
        self.via_cont_switched = 0
        self.via_cont_unresolved = 0

        coord_tc: str = ctx["coord_typecode"]
        self.names_buf = bytearray()
        self.name_ends = array("I")
        self.ndr_ids = array("I")
        self.buckets = array("H")
        self.h_ends = array("I")
        self.v_ends = array("I")
        self.d_ends = array("I")
        self.via_ends = array("I")
        self.h_arr = array(coord_tc)
        self.v_arr = array(coord_tc)
        self.d_arr = array(coord_tc)
        self.via_arr = array(coord_tc)
        self.h_count = 0
        self.v_count = 0
        self.d_count = 0
        self.via_count = 0

        self.wirelen_q = 0.0
        self.taper_total = 0
        self.ndr_net_total = 0
        self.clock_stmts: list[tuple[int, bytes]] = []

    def _get_metal_entry(self, raw_b: bytes) -> tuple[str, int, array | None, list[int] | None]:
        cached = self.metal_b_cache.get(raw_b)
        if cached is not None:
            return cached
        lname = _unescape_def_name_b(raw_b)
        lidx = self.metal_idx_by_name.get(lname)
        if lidx is None:
            lidx = len(self.metals)
            self.metals.append(lname)
            self.metal_idx_by_name[lname] = lidx
        if self.build_routing_pack:
            g = self.layer_grids.get(lname)
            if g is None:
                g = array("Q", [0]) * self.n_bins
                self.layer_grids[lname] = g
                st = [0, 0, 0]
                self.layer_stats[lname] = st
            else:
                st = self.layer_stats[lname]
            entry = (lname, lidx, g, st)
        else:
            entry = (lname, lidx, None, None)
        self.metal_b_cache[raw_b] = entry
        return entry

    def _resolve_via_layer_pair(self, raw_b: bytes) -> tuple[tuple[Any, ...], tuple[Any, ...]] | None:
        """Via master -> two metal layer entries (DEF `VIAS` / Tech LEF `VIA`, then built-in name hint)."""
        if raw_b in self.via_pair_cache:
            return self.via_pair_cache[raw_b]
        vname = _unescape_def_name_b(raw_b)
        names = self.via_layer_pairs.get(vname) or via_hint_layer_names(vname, self.metal_name_by_num)
        res = None
        if names is not None and names[0] != names[1]:
            ea = self._get_metal_entry(names[0].encode("utf-8"))
            eb = self._get_metal_entry(names[1].encode("utf-8"))
            if ea[1] != eb[1]:
                res = (ea, eb)
        self.via_pair_cache[raw_b] = res
        return res

    def _get_via_id(self, raw_b: bytes) -> int:
        vid = self.via_b_cache.get(raw_b)
        if vid is not None:
            return vid
        if raw_b.upper() in _VIA_SKIP_KEYWORDS:
            self.via_b_cache[raw_b] = -1
            return -1
        vname = _unescape_def_name_b(raw_b)
        if not vname:
            self.via_b_cache[raw_b] = -1
            return -1
        vid = self.via_id_by_name.get(vname)
        if vid is None:
            vid = len(self.vias)
            self.vias.append(vname)
            self.via_id_by_name[vname] = vid
        self.via_b_cache[raw_b] = vid
        return vid

    def _lookup_default_width(self, lname: str) -> float | None:
        w = self.def_widths_exact.get(lname)
        if w is not None:
            return w
        return self.def_widths_upper.get(lname.upper())

    def _lookup_ndr_layer_width(self, rname: str, lname: str) -> float | None:
        lmap = self.ndr_widths_um.get(rname)
        if lmap:
            w = lmap.get(lname)
            if w is not None and w > 0:
                return w
            lu = lname.upper()
            for k, v in lmap.items():
                if k.upper() == lu and v > 0:
                    return v
        emap = self.extra_ndr_exact.get(rname)
        if emap:
            w = emap.get(lname)
            if w is not None and w > 0:
                return w
            return self.extra_ndr_upper[rname].get(lname.upper())
        return None

    def _get_taper_idx(self, width_um: float, seq_key: tuple[int, int]) -> int:
        w = round(float(width_um), 5)
        idx = self.taper_idx_by_val.get(w)
        if idx is None:
            idx = len(self.tapers)
            self.tapers.append(w)
            self.taper_idx_by_val[w] = idx
            self.taper_first_seq[w] = seq_key
        return idx

    def _upgrade_coord_arrays(self) -> None:
        if self.h_arr.typecode != "q":
            self.h_arr = array("q", self.h_arr)
            self.v_arr = array("q", self.v_arr)
            self.d_arr = array("q", self.d_arr)
            self.via_arr = array("q", self.via_arr)

    def _commit_net(
        self,
        net_name_utf8: bytes,
        ndr_id: int,
        h_segs: list[tuple[int, int, int, int, int]],
        v_segs: list[tuple[int, int, int, int, int]],
        d_segs: list[tuple[int, int, int, int, int, int]],
        raw_vias: list[tuple[int, int, int, int, int]],
    ) -> None:
        # 1. Collinear-merge & canonically sort H/V/D segments inside worker
        n_h = len(h_segs)
        if n_h == 0:
            canon_h: list[tuple[int, int, int, int, int]] = []
        elif n_h == 1:
            canon_h = h_segs if h_segs[0][3] > 0 else []
        else:
            h_groups: dict[tuple[int, int, int], list[tuple[int, int]]] = {}
            for lidx, y_q, x0_q, length_q, taper_idx in h_segs:
                if length_q <= 0:
                    continue
                gk = (lidx, y_q, taper_idx)
                lst = h_groups.get(gk)
                if lst is None:
                    h_groups[gk] = [(x0_q, x0_q + length_q)]
                else:
                    lst.append((x0_q, x0_q + length_q))
            canon_h = []
            ch_app = canon_h.append
            for (lidx, y_q, taper_idx), ivs in h_groups.items():
                if len(ivs) == 1:
                    s0, e0 = ivs[0]
                    ch_app((lidx, y_q, s0, e0 - s0, taper_idx))
                else:
                    for s0, e0 in _merge_collinear_1d(ivs):
                        ch_app((lidx, y_q, s0, e0 - s0, taper_idx))
            canon_h.sort()

        n_v = len(v_segs)
        if n_v == 0:
            canon_v: list[tuple[int, int, int, int, int]] = []
        elif n_v == 1:
            canon_v = v_segs if v_segs[0][3] > 0 else []
        else:
            v_groups: dict[tuple[int, int, int], list[tuple[int, int]]] = {}
            for lidx, x_q, y0_q, length_q, taper_idx in v_segs:
                if length_q <= 0:
                    continue
                gk = (lidx, x_q, taper_idx)
                lst = v_groups.get(gk)
                if lst is None:
                    v_groups[gk] = [(y0_q, y0_q + length_q)]
                else:
                    lst.append((y0_q, y0_q + length_q))
            canon_v = []
            cv_app = canon_v.append
            for (lidx, x_q, taper_idx), ivs in v_groups.items():
                if len(ivs) == 1:
                    s0, e0 = ivs[0]
                    cv_app((lidx, x_q, s0, e0 - s0, taper_idx))
                else:
                    for s0, e0 in _merge_collinear_1d(ivs):
                        cv_app((lidx, x_q, s0, e0 - s0, taper_idx))
            canon_v.sort()

        if not d_segs:
            canon_d: list[tuple[int, int, int, int, int, int]] = []
        else:
            canon_d_set: set[tuple[int, int, int, int, int, int]] = set()
            for lidx, x0_q, y0_q, x1_q, y1_q, taper_idx in d_segs:
                if x0_q == x1_q and y0_q == y1_q:
                    continue
                if (x1_q, y1_q) < (x0_q, y0_q):
                    x0_q, y0_q, x1_q, y1_q = x1_q, y1_q, x0_q, y0_q
                canon_d_set.add((lidx, x0_q, y0_q, x1_q, y1_q, taper_idx))
            canon_d = sorted(canon_d_set)

        # 2. Compute bbox, wirelen, taper_total, and append to flat arrays
        nx0 = 1 << 62
        ny0 = 1 << 62
        nx1 = -(1 << 62)
        ny1 = -(1 << 62)
        wl = 0.0
        tapers_n = 0

        try:
            h_app = self.h_arr.append
            for lidx, y_q, x0_q, l_q, tw in canon_h:
                h_app(lidx); h_app(y_q); h_app(x0_q); h_app(l_q); h_app(tw)
                wl += l_q
                if tw >= 0:
                    tapers_n += 1
                if x0_q < nx0:
                    nx0 = x0_q
                x1_q = x0_q + l_q
                if x1_q > nx1:
                    nx1 = x1_q
                if y_q < ny0:
                    ny0 = y_q
                if y_q > ny1:
                    ny1 = y_q

            v_app = self.v_arr.append
            for lidx, x_q, y0_q, l_q, tw in canon_v:
                v_app(lidx); v_app(x_q); v_app(y0_q); v_app(l_q); v_app(tw)
                wl += l_q
                if tw >= 0:
                    tapers_n += 1
                if x_q < nx0:
                    nx0 = x_q
                if x_q > nx1:
                    nx1 = x_q
                if y0_q < ny0:
                    ny0 = y0_q
                y1_q = y0_q + l_q
                if y1_q > ny1:
                    ny1 = y1_q

            d_app = self.d_arr.append
            for lidx, x0_q, y0_q, x1_q, y1_q, tw in canon_d:
                d_app(lidx); d_app(x0_q); d_app(y0_q); d_app(x1_q); d_app(y1_q); d_app(tw)
                wl += math.hypot(x1_q - x0_q, y1_q - y0_q)
                if tw >= 0:
                    tapers_n += 1
                lx, hx = (x0_q, x1_q) if x0_q <= x1_q else (x1_q, x0_q)
                ly, hy = (y0_q, y1_q) if y0_q <= y1_q else (y1_q, y0_q)
                if lx < nx0:
                    nx0 = lx
                if hx > nx1:
                    nx1 = hx
                if ly < ny0:
                    ny0 = ly
                if hy > ny1:
                    ny1 = hy

            va_app = self.via_arr.append
            ctx_counts = self.via_ctx_counts
            for lvid, vx, vy, cl, nl in raw_vias:
                nl_p1 = nl + 1  # 0 means None; >0 means nl_p1 - 1
                va_app(lvid); va_app(vx); va_app(vy); va_app(cl); va_app(nl_p1)
                ckey = (lvid, cl, nl_p1)
                ctx_counts[ckey] = ctx_counts.get(ckey, 0) + 1
                if vx < nx0:
                    nx0 = vx
                if vx > nx1:
                    nx1 = vx
                if vy < ny0:
                    ny0 = vy
                if vy > ny1:
                    ny1 = vy
        except OverflowError:
            # Roll back any partial appends for this net, upgrade to int64, and retry once
            del self.h_arr[self.h_count * 5 :]
            del self.v_arr[self.v_count * 5 :]
            del self.d_arr[self.d_count * 6 :]
            del self.via_arr[self.via_count * 5 :]
            self._upgrade_coord_arrays()
            self._commit_net(net_name_utf8, ndr_id, canon_h, canon_v, canon_d, raw_vias)
            return

        # 3. Spatial Hilbert bucket (exact match with net_route_pack._net_spatial_bucket)
        if nx0 == (1 << 62) or self.die_w_q <= 0.0 or self.die_h_q <= 0.0:
            bucket = 0
        elif (nx1 - nx0) > self.die_w_25 or (ny1 - ny0) > self.die_h_25:
            bucket = _SPATIAL_GLOBAL_BUCKET
        else:
            cx = (nx0 + nx1) * 0.5
            cy = (ny0 + ny1) * 0.5
            tx = int(((cx - self.die_x0_q) / self.die_w_q) * 16.0)
            ty = int(((cy - self.die_y0_q) / self.die_h_q) * 16.0)
            tx = 0 if tx < 0 else (15 if tx > 15 else tx)
            ty = 0 if ty < 0 else (15 if ty > 15 else ty)
            bucket = _hilbert_16(tx, ty)

        self.names_buf.extend(net_name_utf8)
        self.name_ends.append(len(self.names_buf))
        self.ndr_ids.append(ndr_id)
        self.buckets.append(bucket)
        self.h_count += len(canon_h)
        self.v_count += len(canon_v)
        self.d_count += len(canon_d)
        self.via_count += len(raw_vias)
        self.h_ends.append(self.h_count)
        self.v_ends.append(self.v_count)
        self.d_ends.append(self.d_count)
        self.via_ends.append(self.via_count)
        self.wirelen_q += wl
        self.taper_total += tapers_n
        if ndr_id > 0:
            self.ndr_net_total += 1

    def process_block(self, block: bytes, seq_id: int) -> None:
        include_clock = self.include_clock_nets
        build_rtg = self.build_routing_pack
        collect_clk = self.collect_clock_nets
        cols = self.cols
        rows = self.rows
        x0_dbu = self.x0_dbu
        y0_dbu = self.y0_dbu
        x1_dbu = self.x1_dbu
        y1_dbu = self.y1_dbu
        bin_w_dbu = self.bin_w_dbu
        bin_h_dbu = self.bin_h_dbu
        inv_bin_w = self.inv_bin_w
        inv_bin_h = self.inv_bin_h
        int_bin_w = self.int_bin_w
        int_bin_h = self.int_bin_h
        metal_b_cache = self.metal_b_cache
        via_b_cache = self.via_b_cache
        get_metal = self._get_metal_entry
        get_via = self._get_via_id
        ndr_b_cache = self.ndr_b_cache
        clock_stmts = self.clock_stmts

        if b'"' in block or b"#" in block:
            block = _strip_def_comments_and_quotes(block)

        for stmt_idx, stmt in enumerate(block.split(b";")):
            s = stmt.strip()
            if not s or s[0] != 45:  # '-'
                continue

            # Capture `+ USE CLOCK` raw statements BEFORE `has_route` skip so pre-route clock nets are preserved for CTS
            use_val = b"SIGNAL"
            use_checked = False
            if collect_clk and (b"CLOCK" in s or b"clock" in s):
                use_m = _NET_USE_RE.search(s)
                use_checked = True
                if use_m:
                    use_val = use_m.group(1).upper()
                    if use_val == b"CLOCK":
                        clock_stmts.append((seq_id, stmt))

            if (
                b"ROUTED" not in s
                and b"FIXED" not in s
                and b"COVER" not in s
                and b"routed" not in s
                and b"fixed" not in s
                and b"cover" not in s
            ):
                continue

            first_plus = s.find(b"+")
            if first_plus < 0:
                continue

            if not use_checked and (b"USE" in s or b"use" in s):
                use_m = _NET_USE_RE.search(s, first_plus)
                if use_m:
                    use_val = use_m.group(1).upper()

            keep_for_net_pack = True
            if use_val in (b"POWER", b"GROUND"):
                keep_for_net_pack = False
            elif use_val == b"CLOCK" and not include_clock:
                keep_for_net_pack = False

            if not keep_for_net_pack and not build_rtg:
                continue

            m_rt = _FIRST_ROUTE_CLAUSE_RE.search(s, first_plus)
            if m_rt is None:
                continue

            # Extract net name from `- <net_name>`
            rest = s[1:first_plus].lstrip()
            sp_i = rest.find(b" ")
            if sp_i < 0:
                parts = rest.split(None, 1)
                if not parts:
                    continue
                raw_name = parts[0]
            else:
                raw_name = rest[:sp_i].strip()
                if not raw_name:
                    parts = rest.split(None, 1)
                    if not parts:
                        continue
                    raw_name = parts[0]
            if b"\\" in raw_name:
                net_name_str = raw_name.replace(b"\\", b"").decode("utf-8", "replace").strip()
                if not net_name_str:
                    continue
                net_name_utf8 = net_name_str.encode("utf-8")
            else:
                if not raw_name:
                    continue
                net_name_utf8 = raw_name if raw_name.isascii() else raw_name.decode("utf-8", "replace").strip().encode("utf-8")

            ndr_id = 0
            if keep_for_net_pack and (b"NONDEFAULTRULE" in s or b"nondefaultrule" in s):
                ndr_m = _NET_NDR_RE.search(s, first_plus)
                if ndr_m:
                    rb = ndr_m.group(1)
                    nid_cached = ndr_b_cache.get(rb)
                    if nid_cached is not None:
                        ndr_id = nid_cached
                    else:
                        rname = _unescape_def_name_b(rb)
                        if rname:
                            nid = self.ndr_id_by_name.get(rname)
                            if nid is None:
                                nid = len(self.ndrs) + 1
                                self.ndrs.append(rname)
                                self.ndr_id_by_name[rname] = nid
                                self.ndr_first_seq[rname] = (seq_id, stmt_idx)
                            ndr_b_cache[rb] = nid
                            ndr_id = nid

            h_segs: list[tuple[int, int, int, int, int]] = []
            v_segs: list[tuple[int, int, int, int, int]] = []
            d_segs: list[tuple[int, int, int, int, int, int]] = []
            raw_vias: list[tuple[int, int, int, int, int]] = []

            route_start = m_rt.start()
            route_slice = s[route_start:]

            in_routed = False
            cur_lname = ""
            cur_lidx = 0
            cur_grid: array | None = None
            cur_stat: list[int] | None = None
            cur_x: int | None = None
            cur_y: int | None = None
            cur_taper_idx = -1
            last_via_pending_next: int | None = None
            pending_via_next_layer: tuple[int, int] | None = None
            # DEF: routing points right after a via continue on the via's other layer
            via_cont: tuple[int | None, int | None] | None = None

            if b"\\" not in route_slice:
                # Fast whitespace-token scanner (~3-4x faster than 13-branch regex finditer)
                if b"(" in route_slice:
                    toks = route_slice.replace(b"(", b" ( ").replace(b")", b" ) ").split()
                else:
                    toks = route_slice.split()
                i = 0
                nt = len(toks)
                h_app = h_segs.append
                v_app = v_segs.append
                d_app = d_segs.append
                rv_app = raw_vias.append

                while i < nt:
                    tok = toks[i]
                    if tok == b"(":
                        if not in_routed:
                            j = i + 1
                            while j < nt and toks[j] != b")":
                                j += 1
                            i = j + 1
                            continue
                        if i + 2 >= nt:
                            break
                        tx = toks[i + 1]
                        ty = toks[i + 2]
                        j = i + 3
                        if j < nt and toks[j] == b")":
                            i = j + 1
                        elif j + 1 < nt and toks[j + 1] == b")":
                            i = j + 2
                        else:
                            while j < nt and toks[j] != b")":
                                j += 1
                            i = j + 1
                        if via_cont is not None:
                            c_rec, c_nl = via_cont
                            via_cont = None
                            if c_nl is not None:
                                self.via_cont_switched += 1
                                if c_rec is not None:
                                    lvid, vx, vy, vl, _ = raw_vias[c_rec]
                                    raw_vias[c_rec] = (lvid, vx, vy, vl, c_nl)
                            else:
                                self.via_cont_unresolved += 1
                        last_via_pending_next = None
                        try:
                            nx = cur_x if tx == b"*" else int(tx)
                            ny = cur_y if ty == b"*" else int(ty)
                        except ValueError:
                            pending_via_next_layer = None
                            continue
                        if nx is None or ny is None:
                            pending_via_next_layer = None
                            continue
                        if pending_via_next_layer is not None:
                            p_idx, p_nl = pending_via_next_layer
                            pending_via_next_layer = None
                            lvid, vx, vy, vl, _ = raw_vias[p_idx]
                            if nx == vx and ny == vy:
                                raw_vias[p_idx] = (lvid, vx, vy, vl, p_nl)
                        if cur_x is not None and cur_y is not None:
                            ax = cur_x
                            ay = cur_y
                            if build_rtg and cur_grid is not None and cur_stat is not None:
                                _rasterize_seg_fast(
                                    cur_grid, cur_stat, ax, ay, nx, ny,
                                    cols, rows, x0_dbu, y0_dbu, x1_dbu, y1_dbu,
                                    bin_w_dbu, bin_h_dbu, inv_bin_w, inv_bin_h, int_bin_w, int_bin_h,
                                )
                            if keep_for_net_pack:
                                if ay == ny:
                                    if ax != nx:
                                        if ax < nx:
                                            h_app((cur_lidx, ay, ax, nx - ax, cur_taper_idx))
                                        else:
                                            h_app((cur_lidx, ay, nx, ax - nx, cur_taper_idx))
                                elif ax == nx:
                                    if ay < ny:
                                        v_app((cur_lidx, ax, ay, ny - ay, cur_taper_idx))
                                    else:
                                        v_app((cur_lidx, ax, ny, ay - ny, cur_taper_idx))
                                else:
                                    d_app((cur_lidx, ax, ay, nx, ny, cur_taper_idx))
                        cur_x = nx
                        cur_y = ny
                        continue

                    if tok == b"NEW" or tok == b"new" or tok == b"New":
                        if i + 1 < nt:
                            lb = toks[i + 1]
                            i += 2
                            if in_routed:
                                via_cont = None
                                m_ent = metal_b_cache.get(lb)
                                if m_ent is None:
                                    m_ent = get_metal(lb)
                                cur_lname, cur_lidx, cur_grid, cur_stat = m_ent
                                if last_via_pending_next is not None:
                                    pending_via_next_layer = (last_via_pending_next, cur_lidx)
                                    last_via_pending_next = None
                                else:
                                    pending_via_next_layer = None
                                cur_x = None
                                cur_y = None
                                cur_taper_idx = -1
                        else:
                            i += 1
                        continue

                    b0 = tok[0]
                    if b0 == 43:  # '+'
                        if len(tok) == 1:
                            if i + 1 >= nt:
                                break
                            kw_b = toks[i + 1].upper()
                            next_i = i + 2
                        else:
                            kw_b = tok[1:].upper()
                            next_i = i + 1
                        if kw_b in _ROUTE_START_KEYWORDS:
                            if next_i < nt:
                                lb = toks[next_i]
                                i = next_i + 1
                                in_routed = True
                                m_ent = metal_b_cache.get(lb)
                                if m_ent is None:
                                    m_ent = get_metal(lb)
                                cur_lname, cur_lidx, cur_grid, cur_stat = m_ent
                                cur_x = None
                                cur_y = None
                                cur_taper_idx = -1
                                last_via_pending_next = None
                                pending_via_next_layer = None
                                via_cont = None
                            else:
                                break
                        else:
                            in_routed = False
                            cur_x = None
                            cur_y = None
                            cur_taper_idx = -1
                            last_via_pending_next = None
                            pending_via_next_layer = None
                            via_cont = None
                            i = next_i
                        continue

                    if not in_routed:
                        i += 1
                        continue

                    # Fast check for common via tokens BEFORE keyword branches; lazily classify unseen identifier tokens
                    vid = via_b_cache.get(tok)
                    if vid is None and ((65 <= b0 <= 90) or (97 <= b0 <= 122) or b0 == 95):
                        vid = get_via(tok)
                    if vid is not None:
                        if vid >= 0:
                            if cur_x is not None and cur_y is not None:
                                c_rec = None
                                if keep_for_net_pack:
                                    c_rec = len(raw_vias)
                                    last_via_pending_next = c_rec
                                    rv_app((vid, cur_x, cur_y, cur_lidx, -1))
                                # DEF: the via switches the current routing layer to its other layer
                                vpair = self._resolve_via_layer_pair(tok)
                                sw = None
                                if vpair is not None:
                                    if vpair[0][1] == cur_lidx:
                                        sw = vpair[1]
                                    elif vpair[1][1] == cur_lidx:
                                        sw = vpair[0]
                                if sw is not None:
                                    cur_lname, cur_lidx, cur_grid, cur_stat = sw
                                via_cont = (c_rec, cur_lidx if sw is not None else None)
                            i += 1
                            continue
                        # `vid == -1` means tok is a known DEF keyword or via orient!
                        tu = tok.upper()
                        if tu == b"RECT":
                            # DEF 5.8 `RECT [MASK <n>] ( dx1 dy1 dx2 dy2 )` is ONE group and keeps the current point/layer;
                            # only the legacy two-point `RECT [MASK <n>] ( x1 y1 ) ( x2 y2 )` form consumes a second group.
                            i += 1
                            if i + 1 < nt and toks[i].upper() == b"MASK":
                                i += 2
                            if i < nt and toks[i] == b"(":
                                j = i + 1
                                while j < nt and toks[j] != b")":
                                    j += 1
                                n_vals = j - (i + 1)
                                i = j + 1
                                if n_vals == 2 and i < nt and toks[i] == b"(":
                                    j = i + 1
                                    while j < nt and toks[j] != b")":
                                        j += 1
                                    i = j + 1
                            continue
                        if tu in (b"MASK", b"STYLE", b"SHAPE"):
                            i += 2
                            continue
                        if tu == b"TAPER":
                            if keep_for_net_pack and ndr_id > 0:
                                tidx = self.taper_def_by_lidx.get(cur_lidx)
                                if tidx is None:
                                    def_w = self._lookup_default_width(cur_lname)
                                    if def_w is None:
                                        p = self.tracks_h.get(cur_lname) or self.tracks_v.get(cur_lname)
                                        def_w = round(0.5 * p, 5) if p else 0.05
                                    tidx = self._get_taper_idx(def_w, (seq_id, stmt_idx))
                                    self.taper_def_by_lidx[cur_lidx] = tidx
                                cur_taper_idx = tidx
                            i += 1
                            continue
                        if tu == b"TAPERRULE":
                            if i + 1 < nt:
                                if keep_for_net_pack:
                                    tr_name = _unescape_def_name_b(toks[i + 1])
                                    tr_w = self._lookup_ndr_layer_width(tr_name, cur_lname)
                                    if tr_w is not None and tr_w > 0:
                                        cur_taper_idx = self._get_taper_idx(tr_w, (seq_id, stmt_idx))
                                i += 2
                            else:
                                i += 1
                            continue
                        if tu == b"VIRTUAL":
                            cur_x = None
                            cur_y = None
                            last_via_pending_next = None
                            pending_via_next_layer = None
                            via_cont = None
                            i += 1
                            continue
                        if tu == b"DO":
                            if i + 3 < nt and toks[i + 2].upper() == b"BY":
                                i += 4
                                if i + 2 < nt and toks[i].upper() == b"STEP":
                                    i += 3
                            else:
                                i += 1
                            continue
                        # Orient (N/S/FN/FS/...) or other skipped keyword
                        i += 1
                        continue
                    i += 1
            else:
                # Exact regex fallback when backslash-escaped tokens appear inside route clause
                for m in _NET_ROUTE_DETAIL_RE.finditer(s, route_start):
                    g1 = m.group(1)
                    if g1 is not None:
                        in_routed = True
                        cur_lname, cur_lidx, cur_grid, cur_stat = get_metal(g1)
                        cur_x = None
                        cur_y = None
                        cur_taper_idx = -1
                        last_via_pending_next = None
                        pending_via_next_layer = None
                        via_cont = None
                        continue
                    g2 = m.group(2)
                    if g2 is not None:
                        if in_routed:
                            via_cont = None
                            cur_lname, cur_lidx, cur_grid, cur_stat = get_metal(g2)
                            if last_via_pending_next is not None:
                                pending_via_next_layer = (last_via_pending_next, cur_lidx)
                                last_via_pending_next = None
                            else:
                                pending_via_next_layer = None
                            cur_x = None
                            cur_y = None
                            cur_taper_idx = -1
                        continue
                    g3 = m.group(3)
                    if g3 is not None:
                        if in_routed and keep_for_net_pack:
                            tr_name = _unescape_def_name_b(g3)
                            tr_w = self._lookup_ndr_layer_width(tr_name, cur_lname)
                            if tr_w is not None and tr_w > 0:
                                cur_taper_idx = self._get_taper_idx(tr_w, (seq_id, stmt_idx))
                        continue
                    if m.group(4) is not None:
                        if in_routed and keep_for_net_pack and ndr_id > 0:
                            def_w = self._lookup_default_width(cur_lname)
                            if def_w is None:
                                p = self.tracks_h.get(cur_lname) or self.tracks_v.get(cur_lname)
                                def_w = round(0.5 * p, 5) if p else 0.05
                            cur_taper_idx = self._get_taper_idx(def_w, (seq_id, stmt_idx))
                        continue
                    if m.group(5) is not None:
                        cur_x = None
                        cur_y = None
                        last_via_pending_next = None
                        pending_via_next_layer = None
                        via_cont = None
                        continue
                    gx_tok = m.group(6)
                    if gx_tok is not None:
                        if not in_routed:
                            continue
                        if via_cont is not None:
                            c_rec, c_nl = via_cont
                            via_cont = None
                            if c_nl is not None:
                                self.via_cont_switched += 1
                                if c_rec is not None:
                                    lvid, vx, vy, vl, _ = raw_vias[c_rec]
                                    raw_vias[c_rec] = (lvid, vx, vy, vl, c_nl)
                            else:
                                self.via_cont_unresolved += 1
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
                            lvid, vx, vy, vl, _ = raw_vias[p_idx]
                            if nx == vx and ny == vy:
                                raw_vias[p_idx] = (lvid, vx, vy, vl, p_nl)
                        if cur_x is not None and cur_y is not None:
                            ax = cur_x
                            ay = cur_y
                            if build_rtg and cur_grid is not None and cur_stat is not None:
                                _rasterize_seg_fast(
                                    cur_grid, cur_stat, ax, ay, nx, ny,
                                    cols, rows, x0_dbu, y0_dbu, x1_dbu, y1_dbu,
                                    bin_w_dbu, bin_h_dbu, inv_bin_w, inv_bin_h, int_bin_w, int_bin_h,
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
                        if in_routed and cur_x is not None and cur_y is not None:
                            vid = get_via(g8)
                            if vid >= 0:
                                c_rec = None
                                if keep_for_net_pack:
                                    c_rec = len(raw_vias)
                                    last_via_pending_next = c_rec
                                    raw_vias.append((vid, cur_x, cur_y, cur_lidx, -1))
                                vpair = self._resolve_via_layer_pair(g8)
                                sw = None
                                if vpair is not None:
                                    if vpair[0][1] == cur_lidx:
                                        sw = vpair[1]
                                    elif vpair[1][1] == cur_lidx:
                                        sw = vpair[0]
                                if sw is not None:
                                    cur_lname, cur_lidx, cur_grid, cur_stat = sw
                                via_cont = (c_rec, cur_lidx if sw is not None else None)
                        continue
                    tok0 = s[m.start()]
                    if tok0 in (43, 59):
                        in_routed = False
                        cur_x = None
                        cur_y = None
                        cur_taper_idx = -1
                        last_via_pending_next = None
                        pending_via_next_layer = None
                        via_cont = None

            if keep_for_net_pack and (h_segs or v_segs or d_segs or raw_vias):
                self._commit_net(net_name_utf8, ndr_id, h_segs, v_segs, d_segs, raw_vias)

    def to_shard(self) -> _NetRouteWorkerShard:
        return _NetRouteWorkerShard(
            metals=self.metals,
            ndrs=self.ndrs,
            ndr_first_seq=self.ndr_first_seq,
            tapers=self.tapers,
            taper_first_seq=self.taper_first_seq,
            vias=self.vias,
            via_ctx_counts=self.via_ctx_counts,
            names_blob=bytes(self.names_buf),
            name_ends=self.name_ends,
            ndr_ids=self.ndr_ids,
            buckets=self.buckets,
            h_ends=self.h_ends,
            v_ends=self.v_ends,
            d_ends=self.d_ends,
            via_ends=self.via_ends,
            h_arr=self.h_arr,
            v_arr=self.v_arr,
            d_arr=self.d_arr,
            via_arr=self.via_arr,
            wirelen_q=self.wirelen_q,
            taper_total=self.taper_total,
            ndr_net_total=self.ndr_net_total,
            layer_grids=self.layer_grids,
            layer_stats=self.layer_stats,
            clock_stmts=self.clock_stmts,
            via_cont_switched=self.via_cont_switched,
            via_cont_unresolved=self.via_cont_unresolved,
        )


_FORK_NETS_PARSE_CTX: dict[str, Any] = {}


def _fork_parse_nets_range_worker(arg: tuple[int, int, int]) -> _NetRouteWorkerShard:
    slice_idx, start_off, end_off = arg
    ctx = _FORK_NETS_PARSE_CTX
    acc = _NetRouteWorkerAccumulator(ctx)
    def_path: Path = ctx["def_path"]
    buf = bytearray()
    block_seq = 0
    with def_path.open("rb") as f:
        f.seek(start_off)
        rem = end_off - start_off
        while rem > 0:
            to_read = _READ_CHUNK_BYTES if rem > _READ_CHUNK_BYTES else rem
            chunk = f.read(to_read)
            if not chunk:
                break
            rem -= len(chunk)
            buf.extend(chunk)
            last_semi = buf.rfind(b";")
            if last_semi >= 0:
                work = bytes(buf[: last_semi + 1])
                del buf[: last_semi + 1]
                acc.process_block(work, slice_idx * 1_000_000 + block_seq)
                block_seq += 1
        if buf:
            acc.process_block(bytes(buf), slice_idx * 1_000_000 + block_seq)
    return acc.to_shard()


def _gz_queue_worker_entry(task_q: Any, out_q: Any) -> None:
    try:
        acc = _NetRouteWorkerAccumulator(_FORK_NETS_PARSE_CTX)
        while True:
            item = task_q.get()
            if item is None:
                break
            seq_id, block_b = item
            acc.process_block(block_b, seq_id)
        out_q.put(acc.to_shard())
    except BaseException as exc:
        out_q.put(exc)


def parse_def_nets_into_shards(
    def_path: Path,
    *,
    ctx: dict[str, Any],
    net_ranges: list[tuple[int, int]] | None,
    n_workers: int,
    can_fork: bool,
) -> list[_NetRouteWorkerShard]:
    """Parse DEF `NETS` into compact flat-array shards (parallel fork for both `.def` and `.def.gz`)."""
    is_gz = def_path.name.lower().endswith(".gz")

    # 1. Uncompressed `.def` with known `net_ranges`: fork-parallel range slicing
    if not is_gz and net_ranges:
        total_net_bytes = sum(max(0, e - s) for s, e in net_ranges)
        if can_fork and n_workers >= 2 and total_net_bytes >= 2 * 1024 * 1024:
            sub_ranges = _split_semicolon_ranges(
                def_path,
                net_ranges,
                n_workers,
                min_slice_bytes=max(1024 * 1024, total_net_bytes // (n_workers * 2)),
            )
            if len(sub_ranges) >= 2:
                tasks = [(idx, s, e) for idx, (s, e) in enumerate(sub_ranges)]
                _FORK_NETS_PARSE_CTX.clear()
                _FORK_NETS_PARSE_CTX.update(ctx)
                _FORK_NETS_PARSE_CTX["def_path"] = def_path
                try:
                    mp_ctx = mp.get_context("fork")
                    with mp_ctx.Pool(processes=min(n_workers, len(tasks))) as pool:
                        return pool.map(_fork_parse_nets_range_worker, tasks)
                finally:
                    _FORK_NETS_PARSE_CTX.clear()
        # Single-process uncompressed range scan
        _FORK_NETS_PARSE_CTX.clear()
        _FORK_NETS_PARSE_CTX.update(ctx)
        _FORK_NETS_PARSE_CTX["def_path"] = def_path
        try:
            shards = [_fork_parse_nets_range_worker((idx, s, e)) for idx, (s, e) in enumerate(net_ranges)]
        finally:
            _FORK_NETS_PARSE_CTX.clear()
        return shards

    # 2. `.def.gz` (or fallback when `net_ranges` unavailable): stream via `pigz`/`gzip -dc`
    if is_gz and can_fork and n_workers >= 2:
        _FORK_NETS_PARSE_CTX.clear()
        _FORK_NETS_PARSE_CTX.update(ctx)
        mp_ctx = mp.get_context("fork")
        task_q: Any = mp_ctx.Queue(maxsize=n_workers * 2)
        out_q: Any = mp_ctx.Queue()
        procs = [
            mp_ctx.Process(target=_gz_queue_worker_entry, args=(task_q, out_q))
            for _ in range(n_workers)
        ]
        for p in procs:
            p.start()
        failed = False
        try:
            in_nets = False
            buf = bytearray()
            seq_id = 0
            for chunk in _iter_raw_chunks(def_path, _GZ_NETS_BLOCK_BYTES):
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
                        task_q.put((seq_id, work))
                        seq_id += 1
                    break
                if len(buf) >= _GZ_NETS_BLOCK_BYTES:
                    last_semi = buf.rfind(b";")
                    if last_semi >= 0:
                        work = bytes(buf[: last_semi + 1])
                        del buf[: last_semi + 1]
                        task_q.put((seq_id, work))
                        seq_id += 1
            if in_nets and buf:
                task_q.put((seq_id, bytes(buf)))
        except BaseException:
            failed = True
            for p in procs:
                if p.is_alive():
                    p.terminate()
            for p in procs:
                p.join()
            _FORK_NETS_PARSE_CTX.clear()
            raise
        if not failed:
            for _ in procs:
                task_q.put(None)
            raw_results = [out_q.get() for _ in procs]
            for p in procs:
                p.join()
            _FORK_NETS_PARSE_CTX.clear()
            shards: list[_NetRouteWorkerShard] = []
            for r in raw_results:
                if isinstance(r, BaseException):
                    raise r
                shards.append(r)
            return shards

    # Single-process streaming fallback
    acc = _NetRouteWorkerAccumulator(ctx)
    in_nets = False
    buf = bytearray()
    seq_id = 0
    for chunk in _iter_raw_chunks(def_path, _READ_CHUNK_BYTES):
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
                acc.process_block(work, seq_id)
                seq_id += 1
            break
        last_semi = buf.rfind(b";")
        if last_semi >= 0:
            work = bytes(buf[: last_semi + 1])
            del buf[: last_semi + 1]
            acc.process_block(work, seq_id)
            seq_id += 1
    if in_nets and buf:
        acc.process_block(bytes(buf), seq_id)
    return [acc.to_shard()]
