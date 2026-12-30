"""Floorplan-linked per-module Spatial STD-cell Utilization engine for Area/Power.

Mirrors the Floorplan Review `stdUtilization.ts` Instance Territory STD Utilization
algorithm (Effective Total STD Util and Effective Self STD Util) using the Rust/Rayon
`RsStdUtilContext` kernel when available, with an exact pure-Python fallback.

Neutral module inside `common/floorplan/`: no imports from `oa.*` or `vwp_bridge.*`.
"""
from __future__ import annotations

from array import array
from collections import OrderedDict, deque
from dataclasses import dataclass
from decimal import Decimal, ROUND_HALF_UP
import logging
import math
import os
import threading
from typing import Any, Literal, Sequence
from uuid import UUID
import zlib

from psycopg import sql

from common.area_power.db import design_artifact_table_exists
from common.design_steps import design_stages_match
from ._rust_accel import get_rust_accel
from .cas_delta import is_cas_delta_bytes, is_cas_delta_metadata, resolve_cas_artifact_bytes, resolve_cas_artifacts_batch
from .cell_pack import CELL_PACK_HEADER_SIZE, CellPackIndex, decode_index_artifact, unpack_frame
from .models import ensure_ccw, oriented_size, polygon_area, polygon_signed_area, simplify_polygon, transform_local_point
from .temp_artifact_fallback import temp_get_artifact

LOG = logging.getLogger("common.floorplan.std_utilization")

BLOCK_BIT_MACRO = 1
BLOCK_BIT_HALO = 2
BLOCK_BIT_HARD_BLK = 4
BLOCK_BIT_SOFT_BLK = 8
PLACEABLE_EXCLUSION_MASK = BLOCK_BIT_MACRO | BLOCK_BIT_HALO | BLOCK_BIT_HARD_BLK

DEFAULT_MERGE_RADIUS_UM = 12.0
DEFAULT_OUTLIER_MAX_SHARE_PCT = 2.0
DEFAULT_OUTLIER_MAX_CELLS = 30

_MAX_COV_BLOCK_BYTES = 4 * 1024 * 1024 + 1
_INLINE_PART_MAX_BYTES = 256 * 1024
_COALESCE_GAP_BYTES = 32 * 1024
_EVAL_CACHE_MAX_ENTRIES = 20_000
_CTX_CACHE_MAX_ITEMS = max(1, min(16, int(os.environ.get("AREA_POWER_STD_UTIL_CACHE_SIZE", "4"))))

_CTX_CACHE_LOCK = threading.Lock()
_CTX_CACHE: OrderedDict[tuple[str, str, int], "FloorplanStdUtilContext | None"] = OrderedDict()
_CTX_BUILDING: dict[tuple[str, str, int], threading.Lock] = {}

_Q2 = Decimal("0.01")
_ZERO = Decimal("0.00")
_HUNDRED = Decimal("100.00")


@dataclass(frozen=True, slots=True)
class StdUtilMeasurement:
    """Immutable per-module spatial STD utilization & Combi/F/F composition metrics (Decimal % and um2)."""

    total_util_pct: Decimal
    self_util_pct: Decimal
    total_std_area_um2: Decimal
    self_std_area_um2: Decimal
    placeable_area_um2: Decimal
    comb_util_pct: Decimal | None = None
    ff_util_pct: Decimal | None = None
    lat_util_pct: Decimal | None = None
    clk_util_pct: Decimal | None = None
    comb_area_um2: Decimal | None = None
    ff_area_um2: Decimal | None = None
    ff_area_share_pct: Decimal | None = None


def _to_dec2(val: float, *, clamp_pct: bool = False) -> Decimal:
    if not math.isfinite(val):
        return _ZERO
    d = Decimal(str(val)).quantize(_Q2, rounding=ROUND_HALF_UP)
    if clamp_pct:
        if d < _ZERO:
            return _ZERO
        if d > _HUNDRED:
            return _HUNDRED
    return d


# ── Geometry Helpers (exact parity with oa/dashboard/src/features/floorplan/api/geometry.ts) ──


def _is_axis_aligned_rect(pts: Sequence[tuple[float, float]]) -> tuple[float, float, float, float] | None:
    n = len(pts)
    if n == 5 and abs(pts[0][0] - pts[4][0]) <= 1e-4 and abs(pts[0][1] - pts[4][1]) <= 1e-4:
        n = 4
    if n != 4:
        return None
    sub = pts[:4]
    xs = [p[0] for p in sub]
    ys = [p[1] for p in sub]
    x0, x1 = min(xs), max(xs)
    y0, y1 = min(ys), max(ys)
    if x1 - x0 <= 1e-6 or y1 - y0 <= 1e-6:
        return None
    corners = 0
    for x, y in sub:
        on_x0 = abs(x - x0) <= 1e-4
        on_x1 = abs(x - x1) <= 1e-4
        on_y0 = abs(y - y0) <= 1e-4
        on_y1 = abs(y - y1) <= 1e-4
        if not (on_x0 or on_x1) or not (on_y0 or on_y1):
            return None
        corners |= 1 << ((1 if on_x1 else 0) + (2 if on_y1 else 0))
    return (x0, y0, x1, y1) if corners == 0x0F else None


def _seg_intersect_strict(
    a1: tuple[float, float],
    a2: tuple[float, float],
    b1: tuple[float, float],
    b2: tuple[float, float],
    eps: float = 1e-4,
) -> bool:
    def _ori(p: tuple[float, float], q: tuple[float, float], r: tuple[float, float]) -> float:
        return (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0])

    o1, o2 = _ori(a1, a2, b1), _ori(a1, a2, b2)
    o3, o4 = _ori(b1, b2, a1), _ori(b1, b2, a2)
    return ((o1 > eps and o2 < -eps) or (o1 < -eps and o2 > eps)) and (
        (o3 > eps and o4 < -eps) or (o3 < -eps and o4 > eps)
    )


def _polygon_self_intersects(poly: Sequence[tuple[float, float]]) -> bool:
    n = len(poly)
    if n < 4:
        return False
    for i in range(n):
        a1, a2 = poly[i], poly[(i + 1) % n]
        for j in range(i + 2, n):
            if i == 0 and j == n - 1:
                continue
            if _seg_intersect_strict(a1, a2, poly[j], poly[(j + 1) % n], 1e-4):
                return True
    return False


def macro_world_polygon(m: dict[str, Any]) -> list[tuple[float, float]]:
    llx = float(m.get("llx") or 0.0)
    lly = float(m.get("lly") or 0.0)
    width = float(m.get("width") or 0.0)
    height = float(m.get("height") or 0.0)
    orient = str(m.get("orient") or "N")
    poly = m.get("polygon")
    if isinstance(poly, list) and len(poly) >= 3:
        pts = [
            transform_local_point(float(pt[0]), float(pt[1]), width, height, orient, llx, lly)
            for pt in poly
            if isinstance(pt, (list, tuple)) and len(pt) >= 2
        ]
        if len(pts) >= 3:
            return ensure_ccw(pts)
    ow, oh = oriented_size(width, height, orient)
    return [(llx, lly), (llx + ow, lly), (llx + ow, lly + oh), (llx, lly + oh)]


def offset_polygon_halo(
    world_pts: Sequence[tuple[float, float]],
    halo_um: Sequence[float],
) -> list[tuple[float, float]]:
    hl, hb, hr, ht = float(halo_um[0]), float(halo_um[1]), float(halo_um[2]), float(halo_um[3])
    if hl <= 0.0 and hb <= 0.0 and hr <= 0.0 and ht <= 0.0:
        return list(world_pts)
    pts = ensure_ccw(simplify_polygon(list(world_pts)))
    n = len(pts)
    if n < 3:
        return pts
    lines: list[tuple[float, float, float, float]] = []
    for i in range(n):
        ax, ay = pts[i]
        bx, by = pts[(i + 1) % n]
        dx, dy = bx - ax, by - ay
        length = math.hypot(dx, dy)
        if length <= 1e-6:
            continue
        nx, ny = dy / length, -dx / length
        dist = abs(nx) * (hr if nx > 0 else hl) + abs(ny) * (ht if ny > 0 else hb)
        lines.append((ax + nx * dist, ay + ny * dist, dx / length, dy / length))
    m = len(lines)
    if m < 3:
        return pts
    out: list[tuple[float, float]] = []
    for i in range(m):
        p1x, p1y, d1x, d1y = lines[(i - 1 + m) % m]
        p2x, p2y, d2x, d2y = lines[i]
        denom = d1x * d2y - d1y * d2x
        if abs(denom) <= 1e-6:
            out.append((round(p2x, 4), round(p2y, 4)))
        else:
            t = ((p2x - p1x) * d2y - (p2y - p1y) * d2x) / denom
            out.append((round(p1x + t * d1x, 4), round(p1y + t * d1y, 4)))
    clean = simplify_polygon(out)
    if len(clean) >= 3 and polygon_signed_area(clean) > polygon_area(pts) * 0.99 and not _polygon_self_intersects(clean):
        return clean
    xs = [p[0] for p in pts]
    ys = [p[1] for p in pts]
    return [
        (min(xs) - hl, min(ys) - hb),
        (max(xs) + hr, min(ys) - hb),
        (max(xs) + hr, max(ys) + ht),
        (min(xs) - hl, max(ys) + ht),
    ]


def _macro_halo_world_polygon(m: dict[str, Any]) -> list[tuple[float, float]] | None:
    raw_halo = m.get("halo_um")
    if not isinstance(raw_halo, (list, tuple)) or len(raw_halo) < 4:
        return None
    hl, hb, hr, ht = float(raw_halo[0] or 0), float(raw_halo[1] or 0), float(raw_halo[2] or 0), float(raw_halo[3] or 0)
    if hl <= 0.0 and hb <= 0.0 and hr <= 0.0 and ht <= 0.0:
        return None
    poly = m.get("polygon")
    if isinstance(poly, list) and len(poly) >= 3:
        return offset_polygon_halo(macro_world_polygon(m), (hl, hb, hr, ht))
    llx = float(m.get("llx") or 0.0)
    lly = float(m.get("lly") or 0.0)
    ow, oh = oriented_size(float(m.get("width") or 0.0), float(m.get("height") or 0.0), str(m.get("orient") or "N"))
    return [
        (llx - hl, lly - hb),
        (llx + ow + hr, lly - hb),
        (llx + ow + hr, lly + oh + ht),
        (llx - hl, lly + oh + ht),
    ]


# ── Pure-Python Fallback Kernel (exact parity with RsStdUtilContext & stdUtilization.ts) ──


def _rasterize_polygon_into_bits_py(
    pts: Sequence[tuple[float, float]],
    bit: int,
    target: bytearray,
    rw: int,
    rh: int,
    die_x0: float,
    die_y0: float,
    pix_w: float,
    pix_h: float,
) -> None:
    if len(pts) < 3 or rw <= 0 or rh <= 0:
        return
    inv_pix_w = 1.0 / pix_w
    inv_pix_h = 1.0 / pix_h
    rect = _is_axis_aligned_rect(pts)
    if rect is not None:
        rx0, ry0, rx1, ry1 = rect
        px0 = max(0, math.ceil((rx0 - die_x0) * inv_pix_w - 0.5))
        px1 = min(rw - 1, math.floor((rx1 - die_x0) * inv_pix_w - 0.5))
        py0 = max(0, math.ceil((ry0 - die_y0) * inv_pix_h - 0.5))
        py1 = min(rh - 1, math.floor((ry1 - die_y0) * inv_pix_h - 0.5))
        if px0 > px1 or py0 > py1:
            return
        for py in range(py0, py1 + 1):
            row = py * rw
            for px in range(px0, px1 + 1):
                target[row + px] |= bit
        return

    by0 = min(p[1] for p in pts)
    by1 = max(p[1] for p in pts)
    py0 = max(0, math.floor((by0 - die_y0) * inv_pix_h))
    py1 = min(rh - 1, math.ceil((by1 - die_y0) * inv_pix_h))
    if py0 > py1:
        return
    n = len(pts)
    for py in range(py0, py1 + 1):
        wy = die_y0 + (py + 0.5) * pix_h
        xs: list[float] = []
        j = n - 1
        for i in range(n):
            xi, yi = pts[i]
            xj, yj = pts[j]
            if (yi > wy) != (yj > wy):
                xs.append(xi + ((wy - yi) * (xj - xi)) / (yj - yi))
            j = i
        if len(xs) < 2:
            continue
        xs.sort()
        row = py * rw
        for k in range(0, len(xs) - 1, 2):
            px0 = max(0, math.ceil((xs[k] - die_x0) * inv_pix_w - 0.5))
            px1 = min(rw - 1, math.floor((xs[k + 1] - die_x0) * inv_pix_w - 0.5))
            for px in range(px0, px1 + 1):
                target[row + px] |= bit


def _dilate_box_py(src: bytearray, w: int, h: int, r: int) -> bytearray:
    if r <= 0 or w <= 0 or h <= 0:
        return bytearray(src)
    tmp = bytearray(w * h)
    out = bytearray(w * h)
    for y in range(h):
        row = y * w
        count = 0
        init_end = min(w - 1, r)
        for x in range(init_end + 1):
            count += src[row + x]
        for x in range(w):
            if count > 0:
                tmp[row + x] = 1
            if x >= r:
                count -= src[row + x - r]
            add = x + r + 1
            if add < w:
                count += src[row + add]
    for x in range(w):
        count = 0
        init_end = min(h - 1, r)
        for y in range(init_end + 1):
            count += tmp[y * w + x]
        for y in range(h):
            if count > 0:
                out[y * w + x] = 1
            if y >= r:
                count -= tmp[(y - r) * w + x]
            add = y + r + 1
            if add < h:
                count += tmp[add * w + x]
    return out


def _erode_box_py(src: bytearray, w: int, h: int, r: int) -> bytearray:
    if r <= 0 or w <= 0 or h <= 0:
        return bytearray(src)
    tmp = bytearray(w * h)
    out = bytearray(w * h)
    for y in range(h):
        row = y * w
        zeros = 0
        for dx in range(-r, r + 1):
            if dx < 0 or dx >= w or src[row + dx] == 0:
                zeros += 1
        for x in range(w):
            if zeros == 0:
                tmp[row + x] = 1
            rem = x - r
            if rem < 0 or rem >= w or src[row + rem] == 0:
                zeros -= 1
            add = x + r + 1
            if add < 0 or add >= w or src[row + add] == 0:
                zeros += 1
    for x in range(w):
        zeros = 0
        for dy in range(-r, r + 1):
            if dy < 0 or dy >= h or tmp[dy * w + x] == 0:
                zeros += 1
        for y in range(h):
            if zeros == 0:
                out[y * w + x] = 1
            rem = y - r
            if rem < 0 or rem >= h or tmp[rem * w + x] == 0:
                zeros -= 1
            add = y + r + 1
            if add < 0 or add >= h or tmp[add * w + x] == 0:
                zeros += 1
    return out


def _inflate_cov_block_py(compressed: bytes, expected_len: int) -> bytes | None:
    if expected_len <= 0 or expected_len >= _MAX_COV_BLOCK_BYTES:
        return None
    try:
        dec = zlib.decompressobj()
        raw = dec.decompress(compressed, expected_len + 1)
        if dec.unconsumed_tail:
            return None
        raw += dec.flush()
    except zlib.error:
        return None
    return raw if len(raw) == expected_len else None


class _PyStdUtilContext:
    """Pure-Python fallback matching `RsStdUtilContext` API and exact numerical semantics."""

    def __init__(
        self,
        rw: int,
        rh: int,
        die_x0: float,
        die_y0: float,
        die_w: float,
        die_h: float,
        die_polygon: list[tuple[float, float]],
        macro_polys: list[list[tuple[float, float]]],
        halo_polys: list[list[tuple[float, float]]],
        hard_blk_polys: list[list[tuple[float, float]]],
        soft_blk_polys: list[list[tuple[float, float]]],
        source_is_cell_pack: bool,
        cov_blocks: list[tuple[int, int, int, int, int, bytes]],
        scene_die_bbox: tuple[float, float, float, float],
        density_grid_size: int,
        density_grid: list[int],
        module_regions: list[tuple[float, int, bool, list[tuple[int, int, int]]]],
        kind_blocks: list[tuple[int, int, int, int, int, bytes]] | None = None,
    ) -> None:
        self.rw = rw
        self.rh = rh
        self.die_x0 = die_x0
        self.die_y0 = die_y0
        die_w_safe = max(1e-6, die_w)
        die_h_safe = max(1e-6, die_h)
        self.pix_w = die_w_safe / rw
        self.pix_h = die_h_safe / rh
        self.pix_um = max(self.pix_w, self.pix_h)
        self.pix_area = self.pix_w * self.pix_h
        total_px = rw * rh

        self.in_die = bytearray(total_px)
        if len(die_polygon) >= 3 and _is_axis_aligned_rect(die_polygon) is None:
            _rasterize_polygon_into_bits_py(
                die_polygon, 1, self.in_die, rw, rh, die_x0, die_y0, self.pix_w, self.pix_h
            )
        else:
            self.in_die[:] = b"\x01" * total_px

        self.blocked = bytearray(total_px)
        for poly in macro_polys:
            _rasterize_polygon_into_bits_py(
                poly, BLOCK_BIT_MACRO, self.blocked, rw, rh, die_x0, die_y0, self.pix_w, self.pix_h
            )
        for poly in halo_polys:
            _rasterize_polygon_into_bits_py(
                poly, BLOCK_BIT_HALO, self.blocked, rw, rh, die_x0, die_y0, self.pix_w, self.pix_h
            )
        for poly in hard_blk_polys:
            _rasterize_polygon_into_bits_py(
                poly, BLOCK_BIT_HARD_BLK, self.blocked, rw, rh, die_x0, die_y0, self.pix_w, self.pix_h
            )
        for poly in soft_blk_polys:
            _rasterize_polygon_into_bits_py(
                poly, BLOCK_BIT_SOFT_BLK, self.blocked, rw, rh, die_x0, die_y0, self.pix_w, self.pix_h
            )

        self.total_std_cov = array("f", [0.0]) * total_px
        self.cov_by_node: dict[int, tuple[int, int, int, int, bytes]] = {}
        eff_cp = source_is_cell_pack
        if source_is_cell_pack and cov_blocks:
            any_cov = False
            for nid, bx, by, bw, bh, zbytes in cov_blocks:
                raw = _inflate_cov_block_py(zbytes, bw * bh)
                if raw is None:
                    continue
                any_cov = True
                self.cov_by_node[nid] = (bx, by, bw, bh, raw)
                for py_i in range(bh):
                    gy = by + py_i
                    if gy < 0 or gy >= rh:
                        continue
                    src_row = py_i * bw
                    dst_row = gy * rw
                    for px_i in range(bw):
                        gx = bx + px_i
                        if gx < 0 or gx >= rw:
                            continue
                        v = raw[src_row + px_i]
                        if v:
                            self.total_std_cov[dst_row + gx] += v / 255.0
            if any_cov:
                for i in range(total_px):
                    if self.total_std_cov[i] > 1.0:
                        self.total_std_cov[i] = 1.0
            else:
                eff_cp = False
        else:
            eff_cp = False

        self.source_is_cell_pack = eff_cp
        self.scene_die_bbox = scene_die_bbox
        self.module_regions = module_regions
        self.kind_cov: list[array] | None = None
        if eff_cp and kind_blocks:
            karr = [array("f", [0.0]) * total_px for _ in range(4)]
            any_k = False
            for kidx, bx, by, bw, bh, zbytes in kind_blocks:
                if not (0 <= kidx < 4) or bw <= 0 or bh <= 0:
                    continue
                raw = _inflate_cov_block_py(zbytes, bw * bh)
                if raw is None:
                    continue
                any_k = True
                dst_k = karr[kidx]
                for py_i in range(bh):
                    gy = by + py_i
                    if gy < 0 or gy >= rh:
                        continue
                    srow = py_i * bw
                    drow = gy * rw
                    for px_i in range(bw):
                        gx = bx + px_i
                        if gx < 0 or gx >= rw:
                            continue
                        v = raw[srow + px_i]
                        if v:
                            nv = dst_k[drow + gx] + (v / 255.0)
                            dst_k[drow + gx] = 1.0 if nv > 1.0 else nv
            if any_k:
                self.kind_cov = karr
        self.has_kind_cov = self.kind_cov is not None

        if not eff_cp and density_grid_size > 0 and len(density_grid) == density_grid_size * density_grid_size:
            sdx0, sdy0, sdx1, sdy1 = scene_die_bbox
            sdw = max(1e-6, sdx1 - sdx0)
            sdh = max(1e-6, sdy1 - sdy0)
            g = density_grid_size
            for py_i in range(rh):
                wy = die_y0 + (py_i + 0.5) * self.pix_h
                gy = max(0, min(g - 1, math.floor(((wy - sdy0) / sdh) * g)))
                row = py_i * rw
                for px_i in range(rw):
                    wx = die_x0 + (px_i + 0.5) * self.pix_w
                    gx = max(0, min(g - 1, math.floor(((wx - sdx0) / sdw) * g)))
                    v = density_grid[gy * g + gx]
                    self.total_std_cov[row + px_i] = max(0.0, min(1.0, v / 100.0))

        plc_px = 0
        std_sum = 0.0
        rk_sums = [0.0, 0.0, 0.0, 0.0]
        for i in range(total_px):
            if self.in_die[i] == 0:
                continue
            std_sum += self.total_std_cov[i]
            if self.kind_cov is not None:
                rk_sums[0] += self.kind_cov[0][i]
                rk_sums[1] += self.kind_cov[1][i]
                rk_sums[2] += self.kind_cov[2][i]
                rk_sums[3] += self.kind_cov[3][i]
            if (self.blocked[i] & PLACEABLE_EXCLUSION_MASK) == 0:
                plc_px += 1
        root_plc_um2 = plc_px * self.pix_area
        root_std_um2 = std_sum * self.pix_area
        if root_plc_um2 > 1e-4:
            u = min(100.0, (root_std_um2 / root_plc_um2) * 100.0)
            self.root_result: tuple[float, float, float, float, float] | None = (
                u, u, root_std_um2, root_std_um2, root_plc_um2
            )
            if self.kind_cov is not None:
                kt = sum(rk_sums)
                sc = (u / kt) if kt > 1e-9 else 0.0
                self.root_kind_result: tuple[float, ...] | None = (
                    u, u, root_std_um2, root_std_um2, root_plc_um2,
                    min(100.0, rk_sums[0] * sc), min(100.0, rk_sums[1] * sc),
                    min(100.0, rk_sums[2] * sc), min(100.0, rk_sums[3] * sc),
                )
            else:
                self.root_kind_result = (u, u, root_std_um2, root_std_um2, root_plc_um2, -1.0, -1.0, -1.0, -1.0)
        else:
            self.root_result = None
            self.root_kind_result = None

    def _eval_one(
        self,
        is_root: bool,
        ids: Sequence[int],
        total_cells: int,
        merge_radius_um: float,
        outlier_max_share_pct: float,
        outlier_max_cells: int,
    ) -> tuple[float, float, float, float, float] | None:
        if is_root:
            return self.root_result
        if not ids or self.rw <= 0 or self.rh <= 0:
            return None

        min_px, max_px = self.rw, -1
        min_py, max_py = self.rh, -1
        if self.source_is_cell_pack:
            for nid in ids:
                blk = self.cov_by_node.get(nid)
                if blk is None:
                    continue
                bx, by, bw, bh, _ = blk
                if bw <= 0 or bh <= 0:
                    continue
                if bx < min_px:
                    min_px = bx
                if bx + bw - 1 > max_px:
                    max_px = bx + bw - 1
                if by < min_py:
                    min_py = by
                if by + bh - 1 > max_py:
                    max_py = by + bh - 1
        else:
            min_px, max_px = 0, self.rw - 1
            min_py, max_py = 0, self.rh - 1

        if max_px < min_px or max_py < min_py:
            return None

        r_px = max(1, min(28, int(math.floor(merge_radius_um / self.pix_um + 0.5))))
        pad = r_px + 1
        x_off = max(0, min_px - pad)
        y_off = max(0, min_py - pad)
        x_end = min(self.rw - 1, max_px + pad)
        y_end = min(self.rh - 1, max_py + pad)
        sub_w = x_end - x_off + 1
        sub_h = y_end - y_off + 1
        sub_n = sub_w * sub_h

        self_cov = array("f", [0.0]) * sub_n
        self_mask = bytearray(sub_n)
        total_self_cov_sum = 0.0

        if self.source_is_cell_pack:
            for nid in ids:
                blk = self.cov_by_node.get(nid)
                if blk is None:
                    continue
                bx, by, bw, bh, raw = blk
                ox0, ox1 = max(x_off, bx), min(x_end, bx + bw - 1)
                oy0, oy1 = max(y_off, by), min(y_end, by + bh - 1)
                if ox1 < ox0 or oy1 < oy0:
                    continue
                for gy in range(oy0, oy1 + 1):
                    dst_base = (gy - y_off) * sub_w - x_off
                    src_base = (gy - by) * bw - bx
                    for gx in range(ox0, ox1 + 1):
                        v = raw[src_base + gx]
                        if v:
                            self_cov[dst_base + gx] += v / 255.0
            for ly in range(sub_h):
                row = ly * sub_w
                g_row = (y_off + ly) * self.rw + x_off
                for lx in range(sub_w):
                    idx = row + lx
                    val = self_cov[idx]
                    if val > 0.0:
                        tc = self.total_std_cov[g_row + lx]
                        cap = min(1.0, tc) if tc > 0.0 else 1.0
                        if val > cap:
                            val = cap
                            self_cov[idx] = val
                        self_mask[idx] = 1
                        total_self_cov_sum += val
        else:
            sdx0, sdy0, sdx1, sdy1 = self.scene_die_bbox
            sdw = max(1e-6, sdx1 - sdx0)
            sdh = max(1e-6, sdy1 - sdy0)
            for rid in ids:
                if rid < 0 or rid >= len(self.module_regions):
                    continue
                area_um2, g_raw, is_occ_permille, bins = self.module_regions[rid]
                g = max(1, g_raw)
                tile_area = max(1e-6, (sdw / g) * (sdh / g))
                weight_sum = 1.0 if is_occ_permille else max(1.0, float(sum(b[2] for b in bins)))
                for bx, by, val in bins:
                    if val <= 0:
                        continue
                    occ = min(1.0, val / 1000.0) if is_occ_permille else min(1.0, ((val / weight_sum) * area_um2) / tile_area)
                    if occ <= 0.002:
                        continue
                    tx0 = sdx0 + (bx / g) * sdw
                    tx1 = sdx0 + ((bx + 1) / g) * sdw
                    ty0 = sdy0 + (by / g) * sdh
                    ty1 = sdy0 + ((by + 1) / g) * sdh
                    p0 = max(x_off, math.floor((tx0 - self.die_x0) / self.pix_w))
                    p1 = min(x_end, math.ceil((tx1 - self.die_x0) / self.pix_w) - 1)
                    q0 = max(y_off, math.floor((ty0 - self.die_y0) / self.pix_h))
                    q1 = min(y_end, math.ceil((ty1 - self.die_y0) / self.pix_h) - 1)
                    for gy in range(q0, q1 + 1):
                        dst_base = (gy - y_off) * sub_w - x_off
                        for gx in range(p0, p1 + 1):
                            self_cov[dst_base + gx] = min(1.0, self_cov[dst_base + gx] + occ)
            for i in range(sub_n):
                if self_cov[i] > 0.0:
                    self_mask[i] = 1
                    total_self_cov_sum += self_cov[i]

        if total_self_cov_sum <= 0.0:
            return None

        dilated = _dilate_box_py(self_mask, sub_w, sub_h, r_px)
        closed = _erode_box_py(dilated, sub_w, sub_h, r_px)

        territory_mask = bytearray(sub_n)
        placeable_self_count = 0
        for ly in range(sub_h):
            row = ly * sub_w
            g_row = (y_off + ly) * self.rw + x_off
            for lx in range(sub_w):
                idx = row + lx
                if closed[idx] == 0 and self_mask[idx] == 0:
                    continue
                gi = g_row + lx
                if self.in_die[gi] == 0 or (self.blocked[gi] & PLACEABLE_EXCLUSION_MASK) != 0:
                    continue
                territory_mask[idx] = 1
                if self_mask[idx]:
                    placeable_self_count += 1
        if placeable_self_count == 0:
            for ly in range(sub_h):
                row = ly * sub_w
                g_row = (y_off + ly) * self.rw + x_off
                for lx in range(sub_w):
                    idx = row + lx
                    if (closed[idx] or self_mask[idx]) and self.in_die[g_row + lx]:
                        territory_mask[idx] = 1

        labels = [0] * sub_n
        next_label = 0
        islands: list[tuple[int, int, float, float, list[float]]] = []
        queue: deque[int] = deque()
        kcov = self.kind_cov

        for ly in range(sub_h):
            row = ly * sub_w
            for lx in range(sub_w):
                start = row + lx
                if territory_mask[start] == 0 or labels[start] != 0:
                    continue
                next_label += 1
                label = next_label
                labels[start] = label
                queue.append(start)
                px_count = 0
                self_sum = 0.0
                total_sum = 0.0
                ksums = [0.0, 0.0, 0.0, 0.0]
                while queue:
                    cur = queue.popleft()
                    cy = cur // sub_w
                    cx = cur - cy * sub_w
                    px_count += 1
                    sc = float(self_cov[cur])
                    gi = (y_off + cy) * self.rw + (x_off + cx)
                    tc = float(self.total_std_cov[gi])
                    self_sum += sc
                    total_sum += sc if sc >= tc else tc
                    if kcov is not None:
                        ksums[0] += float(kcov[0][gi])
                        ksums[1] += float(kcov[1][gi])
                        ksums[2] += float(kcov[2][gi])
                        ksums[3] += float(kcov[3][gi])
                    for dy in (-1, 0, 1):
                        ny = cy + dy
                        if ny < 0 or ny >= sub_h:
                            continue
                        n_row = ny * sub_w
                        for dx in (-1, 0, 1):
                            if dx == 0 and dy == 0:
                                continue
                            nx = cx + dx
                            if nx < 0 or nx >= sub_w:
                                continue
                            n_idx = n_row + nx
                            if territory_mask[n_idx] and labels[n_idx] == 0:
                                labels[n_idx] = label
                                queue.append(n_idx)
                if self_sum > 0.0:
                    islands.append((label, px_count, self_sum, total_sum, ksums))

        if not islands:
            return None

        islands.sort(key=lambda item: (-item[2], item[0]))
        island_self_total = sum(isl[2] for isl in islands)
        sum_plc_px = 0
        sum_total_std_cov = 0.0
        sum_self_std_cov = 0.0
        sum_kind_cov = [0.0, 0.0, 0.0, 0.0]
        for idx, (_lbl, px_count, self_sum, total_sum, ksums) in enumerate(islands):
            share_frac = (self_sum / island_self_total) if island_self_total > 0.0 else 0.0
            share_pct = share_frac * 100.0
            est_cells = (
                max(1, int(math.floor(total_cells * share_frac + 0.5)))
                if total_cells > 0
                else max(1, int(math.floor(self_sum + 0.5)))
            )
            is_tiny = outlier_max_share_pct > 0.0 and share_pct < outlier_max_share_pct and est_cells <= outlier_max_cells
            is_stray = outlier_max_share_pct > 0.0 and total_cells >= 8 and est_cells <= 2 and share_pct < 15.0
            is_outlier = idx > 0 and (is_tiny or is_stray)
            if not is_outlier:
                sum_plc_px += px_count
                sum_total_std_cov += total_sum
                sum_self_std_cov += self_sum
                for k in range(4):
                    sum_kind_cov[k] += ksums[k]

        placeable_area_um2 = sum_plc_px * self.pix_area
        if placeable_area_um2 <= 1e-4:
            return None
        total_std_area_um2 = sum_total_std_cov * self.pix_area
        self_std_area_um2 = sum_self_std_cov * self.pix_area
        tot_u = min(100.0, (total_std_area_um2 / placeable_area_um2) * 100.0)
        self_u = min(100.0, (self_std_area_um2 / placeable_area_um2) * 100.0)
        if kcov is not None:
            kt = sum(sum_kind_cov)
            sc = (tot_u / kt) if kt > 1e-9 else 0.0
            return (
                tot_u, self_u, total_std_area_um2, self_std_area_um2, placeable_area_um2,
                min(100.0, sum_kind_cov[0] * sc), min(100.0, sum_kind_cov[1] * sc),
                min(100.0, sum_kind_cov[2] * sc), min(100.0, sum_kind_cov[3] * sc),
            )
        return (tot_u, self_u, total_std_area_um2, self_std_area_um2, placeable_area_um2, -1.0, -1.0, -1.0, -1.0)

    def evaluate_batch(
        self,
        queries: Sequence[tuple[bool, Sequence[int], int]],
        merge_radius_um: float = DEFAULT_MERGE_RADIUS_UM,
        outlier_max_share_pct: float = DEFAULT_OUTLIER_MAX_SHARE_PCT,
        outlier_max_cells: int = DEFAULT_OUTLIER_MAX_CELLS,
    ) -> list[tuple[float, float, float, float, float] | None]:
        full = self.evaluate_batch_with_kinds(queries, merge_radius_um, outlier_max_share_pct, outlier_max_cells)
        return [None if item is None else item[:5] for item in full]  # type: ignore[misc]

    def evaluate_batch_with_kinds(
        self,
        queries: Sequence[tuple[bool, Sequence[int], int]],
        merge_radius_um: float = DEFAULT_MERGE_RADIUS_UM,
        outlier_max_share_pct: float = DEFAULT_OUTLIER_MAX_SHARE_PCT,
        outlier_max_cells: int = DEFAULT_OUTLIER_MAX_CELLS,
    ) -> list[tuple[float, ...] | None]:
        mr = max(2.0, min(60.0, float(merge_radius_um)))
        os_pct = max(0.0, min(25.0, float(outlier_max_share_pct)))
        oc = max(0, min(5000, int(outlier_max_cells)))
        out = []
        for is_root, ids, tc in queries:
            if is_root:
                out.append(self.root_kind_result)
            else:
                out.append(self._eval_one(False, ids, tc, mr, os_pct, oc))
        return out


# ── High-Level Cached Context & Path Resolution ──────────────────────────────


def _build_cell_pack_tree_lookup(
    index: CellPackIndex,
) -> tuple[
    dict[str, tuple[tuple[int, ...], int]],
    dict[str, tuple[tuple[int, ...], int]],
    dict[str, tuple[float, float, float, float]],
    dict[str, tuple[float, float, float, float]],
]:
    """Build exact/lower-case maps `path -> (descendant_node_ids, subtree_cell_count)` & kind areas."""
    children: dict[int, list[int]] = {}
    by_id: dict[int, Any] = {}
    for nd in index.nodes:
        by_id[nd.id] = nd
        children.setdefault(nd.parent, []).append(nd.id)

    cov_ids = {blk[0] for blk in index.coverage.blocks}
    has_node_kind_areas = any(nd.ff_area_um2 is not None for nd in index.nodes)
    memo: dict[int, tuple[tuple[int, ...], int, float, float, float, float]] = {}

    def _collect(nid: int) -> tuple[tuple[int, ...], int, float, float, float, float]:
        hit = memo.get(nid)
        if hit is not None:
            return hit
        nd = by_id[nid]
        ids: list[int] = [nid] if nid in cov_ids else []
        cells = int(nd.cell_count)
        if has_node_kind_areas:
            ff_a = float(nd.ff_area_um2 or 0.0)
            lat_a = float(nd.lat_area_um2 or 0.0)
            clk_a = float(nd.clk_area_um2 or 0.0)
            comb_a = max(0.0, float(nd.cell_area_um2) - ff_a - lat_a - clk_a)
        else:
            comb_a = ff_a = lat_a = clk_a = 0.0
        for cid in children.get(nid, ()):
            c_ids, c_cells, c_comb, c_ff, c_lat, c_clk = _collect(cid)
            ids.extend(c_ids)
            cells += c_cells
            comb_a += c_comb
            ff_a += c_ff
            lat_a += c_lat
            clk_a += c_clk
        res = (tuple(ids), cells, comb_a, ff_a, lat_a, clk_a)
        memo[nid] = res
        return res

    exact: dict[str, tuple[tuple[int, ...], int]] = {}
    lower: dict[str, tuple[tuple[int, ...], int]] = {}
    kind_exact: dict[str, tuple[float, float, float, float]] = {}
    kind_lower: dict[str, tuple[float, float, float, float]] = {}
    for nd in index.nodes:
        nids, cells, comb_a, ff_a, lat_a, clk_a = _collect(nd.id)
        exact[nd.path] = (nids, cells)
        lower.setdefault(nd.path.lower(), (nids, cells))
        if has_node_kind_areas:
            ka = (comb_a, ff_a, lat_a, clk_a)
            kind_exact[nd.path] = ka
            kind_lower.setdefault(nd.path.lower(), ka)
    return exact, lower, kind_exact, kind_lower


class FloorplanStdUtilContext:
    """Cached Floorplan STD-cell utilization evaluator for one active `fp_version`."""

    def __init__(
        self,
        *,
        source: Literal["cell_pack", "module_regions"],
        fp_version_id: str,
        design_stage: str | None,
        backend: Any,
        hier_separator: str,
        tree_by_path: dict[str, tuple[tuple[int, ...], int]],
        tree_by_lower: dict[str, tuple[tuple[int, ...], int]],
        region_paths: list[tuple[str, str, int, int]],
        kind_area_by_path: dict[str, tuple[float, float, float, float]] | None = None,
        kind_area_by_lower: dict[str, tuple[float, float, float, float]] | None = None,
        root_kind_areas: tuple[float, float, float, float] | None = None,
    ) -> None:
        self.source: Literal["cell_pack", "module_regions"] = source
        self.fp_version_id = fp_version_id
        self.design_stage = design_stage
        self._backend = backend
        self._hier_separator = hier_separator or "/"
        self._tree_by_path = tree_by_path
        self._tree_by_lower = tree_by_lower
        self._region_paths = region_paths
        self._kind_area_by_path = kind_area_by_path or {}
        self._kind_area_by_lower = kind_area_by_lower or {}
        self._root_kind_areas = root_kind_areas
        self._cache_lock = threading.Lock()
        self._eval_cache: dict[tuple[str, ...], StdUtilMeasurement | None] = {}

    @classmethod
    def from_scene_and_cell_pack(
        cls,
        scene: dict[str, Any],
        *,
        fp_version_id: str,
        design_stage: str | None = None,
        cell_pack_index: CellPackIndex | None = None,
        coverage_blocks: list[tuple[int, int, int, int, int, bytes]] | None = None,
        kind_blocks: list[tuple[int, int, int, int, int, bytes]] | None = None,
    ) -> "FloorplanStdUtilContext | None":
        raw_die = scene.get("die_bbox")
        if not isinstance(raw_die, (list, tuple)) or len(raw_die) < 4:
            return None
        sdx0, sdy0, sdx1, sdy1 = (float(raw_die[0]), float(raw_die[1]), float(raw_die[2]), float(raw_die[3]))
        if not all(math.isfinite(v) for v in (sdx0, sdy0, sdx1, sdy1)) or sdx1 <= sdx0 or sdy1 <= sdy0:
            return None

        use_cp = cell_pack_index is not None and bool(coverage_blocks)
        if use_cp and cell_pack_index is not None:
            rw, rh = int(cell_pack_index.coverage.raster[0]), int(cell_pack_index.coverage.raster[1])
            dx0, dy0, dx1, dy1 = cell_pack_index.die_bbox_dbu
            inv_dbu = 1.0 / max(1, int(cell_pack_index.dbu))
            die_x0 = dx0 * inv_dbu
            die_y0 = dy0 * inv_dbu
            die_w = max(1e-6, (dx1 - dx0) * inv_dbu)
            die_h = max(1e-6, (dy1 - dy0) * inv_dbu)
        else:
            die_x0, die_y0 = sdx0, sdy0
            die_w = max(1e-6, sdx1 - sdx0)
            die_h = max(1e-6, sdy1 - sdy0)
            gsize = int(scene.get("density_grid_size") or 64)
            target_long = max(128, min(256, gsize * 4))
            if die_w >= die_h:
                rw = target_long
                rh = max(16, int(math.floor(target_long * (die_h / die_w) + 0.5)))
            else:
                rh = target_long
                rw = max(16, int(math.floor(target_long * (die_w / die_h) + 0.5)))

        die_polygon: list[tuple[float, float]] = [
            (float(pt[0]), float(pt[1]))
            for pt in (scene.get("die_polygon") or [])
            if isinstance(pt, (list, tuple)) and len(pt) >= 2
        ]
        macro_polys: list[list[tuple[float, float]]] = []
        halo_polys: list[list[tuple[float, float]]] = []
        for m in (scene.get("macros") or []):
            if not isinstance(m, dict) or m.get("unplaced"):
                continue
            macro_polys.append(macro_world_polygon(m))
            hp = _macro_halo_world_polygon(m)
            if hp:
                halo_polys.append(hp)

        hard_blk_polys: list[list[tuple[float, float]]] = []
        soft_blk_polys: list[list[tuple[float, float]]] = []
        for reg in (scene.get("regions") or []):
            if not isinstance(reg, dict):
                continue
            kind = reg.get("kind")
            if kind not in ("blockage", "soft_blockage"):
                continue
            pts = [
                (float(pt[0]), float(pt[1]))
                for pt in (reg.get("points") or [])
                if isinstance(pt, (list, tuple)) and len(pt) >= 2
            ]
            if len(pts) < 3:
                continue
            if kind == "blockage":
                hard_blk_polys.append(pts)
            else:
                soft_blk_polys.append(pts)

        density_grid_size = int(scene.get("density_grid_size") or 0)
        raw_dg = scene.get("density_grid") or []
        density_grid = [max(0, min(100, int(v))) for v in raw_dg] if isinstance(raw_dg, list) else []

        region_payloads: list[tuple[float, int, bool, list[tuple[int, int, int]]]] = []
        region_paths: list[tuple[str, str, int, int]] = []
        for mr in (scene.get("module_regions") or []):
            if not isinstance(mr, dict):
                continue
            hp = str(mr.get("hier_path") or "").strip("/")
            if not hp:
                continue
            raw_bins = mr.get("bins") or []
            bins: list[tuple[int, int, int]] = [
                (int(b[0]), int(b[1]), int(b[2]))
                for b in raw_bins
                if isinstance(b, (list, tuple)) and len(b) >= 3 and int(b[2]) > 0
            ]
            idx = len(region_payloads)
            region_payloads.append((
                float(mr.get("area_um2") or 0.0),
                int(mr.get("bins_grid_size") or 32),
                str(mr.get("bin_metric") or "rel_pct") == "occ_permille",
                bins,
            ))
            region_paths.append((hp, hp.lower(), int(mr.get("cell_count") or 0), idx))

        rs_mod = get_rust_accel()
        rs_cls = getattr(rs_mod, "RsStdUtilContext", None) if rs_mod is not None else None
        backend_cls = rs_cls if rs_cls is not None else _PyStdUtilContext
        backend_args = (
            rw,
            rh,
            die_x0,
            die_y0,
            die_w,
            die_h,
            die_polygon,
            macro_polys,
            halo_polys,
            hard_blk_polys,
            soft_blk_polys,
            bool(use_cp),
            coverage_blocks if use_cp and coverage_blocks else [],
            (sdx0, sdy0, sdx1, sdy1),
            density_grid_size,
            density_grid,
            region_payloads,
        )
        if kind_blocks:
            try:
                backend = backend_cls(*backend_args, kind_blocks)
            except TypeError:
                backend = backend_cls(*backend_args)
        else:
            backend = backend_cls(*backend_args)

        actual_cp = bool(backend.source_is_cell_pack)
        kind_exact: dict[str, tuple[float, float, float, float]] = {}
        kind_lower: dict[str, tuple[float, float, float, float]] = {}
        root_kind_areas: tuple[float, float, float, float] | None = None
        if actual_cp and cell_pack_index is not None:
            tree_by_path, tree_by_lower, kind_exact, kind_lower = _build_cell_pack_tree_lookup(cell_pack_index)
            hier_sep = cell_pack_index.hier_separator or "/"
            source: Literal["cell_pack", "module_regions"] = "cell_pack"
            if cell_pack_index.totals.ff_area_um2 is not None:
                t_ff = float(cell_pack_index.totals.ff_area_um2 or 0.0)
                t_lat = float(cell_pack_index.totals.lat_area_um2 or 0.0)
                t_clk = float(cell_pack_index.totals.clk_area_um2 or 0.0)
                t_comb = max(0.0, float(cell_pack_index.totals.cell_area_um2) - t_ff - t_lat - t_clk)
                root_kind_areas = (t_comb, t_ff, t_lat, t_clk)
        else:
            if not region_paths and not density_grid:
                return None
            tree_by_path, tree_by_lower = {}, {}
            hier_sep = "/"
            source = "module_regions"
        if root_kind_areas is None and isinstance(scene.get("stats"), dict):
            st = scene["stats"]
            if st.get("ff_area_um2") is not None and st.get("comb_area_um2") is not None:
                root_kind_areas = (
                    float(st.get("comb_area_um2") or 0.0),
                    float(st.get("ff_area_um2") or 0.0),
                    float(st.get("lat_area_um2") or 0.0),
                    float(st.get("clk_area_um2") or 0.0),
                )

        return cls(
            source=source,
            fp_version_id=fp_version_id,
            design_stage=design_stage,
            backend=backend,
            hier_separator=hier_sep,
            tree_by_path=tree_by_path,
            tree_by_lower=tree_by_lower,
            region_paths=region_paths,
            kind_area_by_path=kind_exact,
            kind_area_by_lower=kind_lower,
            root_kind_areas=root_kind_areas,
        )

    def _normalize_rel_path(self, path: str, root_path: str, csv_sep: str) -> str:
        rel = path
        if root_path and csv_sep and rel.startswith(root_path + csv_sep):
            rel = rel[len(root_path) + len(csv_sep):]
        target_sep = self._hier_separator if self.source == "cell_pack" else "/"
        if csv_sep and csv_sep != target_sep:
            rel = target_sep.join(rel.split(csv_sep))
        return rel.strip(target_sep)

    def _resolve_query(
        self,
        paths: Sequence[str],
        root_path: str,
        csv_sep: str,
    ) -> tuple[bool, list[int], int] | None:
        if not paths:
            return None
        if len(paths) == 1 and root_path and paths[0] == root_path:
            return (True, [], 0)
        if self.source == "cell_pack":
            all_ids: list[int] = []
            seen: set[int] = set()
            total_cells = 0
            target_sep = self._hier_separator
            for p in paths:
                if root_path and p == root_path:
                    return (True, [], 0)
                rel = self._normalize_rel_path(p, root_path, csv_sep)
                if not rel:
                    return None
                hit = self._tree_by_path.get(rel) or self._tree_by_lower.get(rel.lower())
                if hit is None and root_path:
                    alt = f"{root_path}{target_sep}{rel}"
                    hit = self._tree_by_path.get(alt) or self._tree_by_lower.get(alt.lower())
                if hit is None:
                    return None
                nids, cells = hit
                total_cells += cells
                for nid in nids:
                    if nid not in seen:
                        seen.add(nid)
                        all_ids.append(nid)
            return (False, all_ids, total_cells) if all_ids else None

        # Fallback: scene.module_regions
        all_rids: list[int] = []
        seen_r: set[int] = set()
        total_cells = 0
        for p in paths:
            if root_path and p == root_path:
                return (True, [], 0)
            rel = self._normalize_rel_path(p, root_path, csv_sep)
            if not rel:
                return None
            rel_low = rel.lower()
            prefix_low = rel_low + "/"
            matched_any = False
            for r_path, r_low, r_cells, r_idx in self._region_paths:
                if r_path == rel or r_low == rel_low or r_low.startswith(prefix_low):
                    matched_any = True
                    if r_idx not in seen_r:
                        seen_r.add(r_idx)
                        all_rids.append(r_idx)
                        total_cells += r_cells
            if not matched_any:
                return None
        return (False, all_rids, total_cells) if all_rids else None

    def _resolve_kind_areas(
        self,
        paths: Sequence[str],
        root_path: str,
        csv_sep: str,
    ) -> tuple[float, float, float, float] | None:
        if not paths:
            return None
        if len(paths) == 1 and root_path and paths[0] == root_path:
            return self._root_kind_areas
        if not self._kind_area_by_path:
            return None
        c_sum = f_sum = l_sum = k_sum = 0.0
        target_sep = self._hier_separator
        for p in paths:
            if root_path and p == root_path:
                return self._root_kind_areas
            rel = self._normalize_rel_path(p, root_path, csv_sep)
            if not rel:
                return None
            hit = self._kind_area_by_path.get(rel) or self._kind_area_by_lower.get(rel.lower())
            if hit is None and root_path:
                alt = f"{root_path}{target_sep}{rel}"
                hit = self._kind_area_by_path.get(alt) or self._kind_area_by_lower.get(alt.lower())
            if hit is None:
                return None
            c_sum += hit[0]
            f_sum += hit[1]
            l_sum += hit[2]
            k_sum += hit[3]
        return (c_sum, f_sum, l_sum, k_sum)

    def evaluate_paths_batch(
        self,
        path_groups: Sequence[tuple[Sequence[str], str, str]],
    ) -> dict[tuple[str, ...], StdUtilMeasurement | None]:
        """Evaluate STD utilization & Combi/F/F metrics for a page of path groups in one Rust/Rayon batch."""
        results: dict[tuple[str, ...], StdUtilMeasurement | None] = {}
        pending_keys: list[tuple[str, ...]] = []
        pending_queries: list[tuple[bool, list[int], int]] = []
        pending_kind_areas: list[tuple[float, float, float, float] | None] = []
        unresolved_keys: list[tuple[str, ...]] = []

        seen_batch: set[tuple[str, ...]] = set()
        with self._cache_lock:
            for paths, root_path, csv_sep in path_groups:
                key = tuple(paths)
                if not key or key in seen_batch:
                    continue
                seen_batch.add(key)
                if key in self._eval_cache:
                    results[key] = self._eval_cache[key]
                    continue
                q = self._resolve_query(paths, root_path, csv_sep)
                if q is None:
                    unresolved_keys.append(key)
                    results[key] = None
                else:
                    pending_keys.append(key)
                    pending_queries.append(q)
                    pending_kind_areas.append(self._resolve_kind_areas(paths, root_path, csv_sep))

        if pending_queries:
            if hasattr(self._backend, "evaluate_batch_with_kinds"):
                raw_out = self._backend.evaluate_batch_with_kinds(pending_queries)
            else:
                raw_out = [
                    None if it is None else (*it, -1.0, -1.0, -1.0, -1.0)
                    for it in self._backend.evaluate_batch(pending_queries)
                ]
        else:
            raw_out = []
        computed: dict[tuple[str, ...], StdUtilMeasurement | None] = {}
        for key, item, k_areas in zip(pending_keys, raw_out, pending_kind_areas):
            if item is None:
                computed[key] = None
            else:
                tot_u, self_u, tot_a, self_a, plc_a, comb_u, ff_u, lat_u, clk_u = item
                has_ku = comb_u >= 0.0 and ff_u >= 0.0
                comb_a_d = ff_a_d = ff_share_d = None
                if k_areas is not None:
                    c_a, f_a, l_a, k_a = k_areas
                    tot_ka = c_a + f_a + l_a + k_a
                    comb_a_d = _to_dec2(c_a)
                    ff_a_d = _to_dec2(f_a)
                    if tot_ka > 1e-6:
                        ff_share_d = _to_dec2((f_a / tot_ka) * 100.0, clamp_pct=True)
                elif has_ku and tot_u > 1e-6:
                    ff_share_d = _to_dec2((ff_u / tot_u) * 100.0, clamp_pct=True)
                computed[key] = StdUtilMeasurement(
                    total_util_pct=_to_dec2(tot_u, clamp_pct=True),
                    self_util_pct=_to_dec2(self_u, clamp_pct=True),
                    total_std_area_um2=_to_dec2(tot_a),
                    self_std_area_um2=_to_dec2(self_a),
                    placeable_area_um2=_to_dec2(plc_a),
                    comb_util_pct=_to_dec2(comb_u, clamp_pct=True) if has_ku else None,
                    ff_util_pct=_to_dec2(ff_u, clamp_pct=True) if has_ku else None,
                    lat_util_pct=_to_dec2(lat_u, clamp_pct=True) if has_ku else None,
                    clk_util_pct=_to_dec2(clk_u, clamp_pct=True) if has_ku else None,
                    comb_area_um2=comb_a_d,
                    ff_area_um2=ff_a_d,
                    ff_area_share_pct=ff_share_d,
                )

        with self._cache_lock:
            if len(self._eval_cache) + len(computed) + len(unresolved_keys) > _EVAL_CACHE_MAX_ENTRIES:
                self._eval_cache.clear()
            for key in unresolved_keys:
                self._eval_cache[key] = None
            for key, meas in computed.items():
                self._eval_cache[key] = meas
                results[key] = meas
        return results

    def get(self, paths: Sequence[str], root_path: str, csv_sep: str) -> StdUtilMeasurement | None:
        key = tuple(paths)
        if not key:
            return None
        return self.evaluate_paths_batch([(paths, root_path, csv_sep)]).get(key)


# ── DB Artifact Loading & LRU Context Cache ──────────────────────────────────


def _coalesce_plain_slices(
    slices: Sequence[tuple[int, int]],
    total_len: int,
) -> tuple[list[tuple[int, int]], list[tuple[int, int, int]]]:
    """Merge nearby byte ranges into minimal SQL substring spans; returns (spans, [(span_idx, rel_off, len)])."""
    if not slices:
        return [], []
    indexed = sorted(enumerate(slices), key=lambda item: (item[1][0], item[1][1]))
    spans: list[tuple[int, int]] = []
    mapping: list[tuple[int, int, int] | None] = [None] * len(slices)
    cur_start, cur_end = -1, -1
    cur_span_idx = -1
    for orig_idx, (off, length) in indexed:
        clamped_end = min(total_len, off + length) if total_len > 0 else off + length
        if cur_span_idx < 0 or off > cur_end + _COALESCE_GAP_BYTES:
            cur_span_idx = len(spans)
            cur_start, cur_end = off, clamped_end
            spans.append((cur_start, cur_end - cur_start))
        else:
            if clamped_end > cur_end:
                cur_end = clamped_end
                spans[cur_span_idx] = (cur_start, cur_end - cur_start)
        mapping[orig_idx] = (cur_span_idx, off - cur_start, length)
    return spans, [m for m in mapping if m is not None]


def _load_single_artifact_bytes(conn: Any, schema: str, table_exists: bool, aid: UUID) -> bytes | None:
    row: dict[str, Any] | None = None
    from_table = False
    if table_exists:
        tbl = sql.Identifier(schema, "di_design_artifact")
        row = conn.execute(
            sql.SQL(
                "SELECT project_id, block_id, artifact_kind, metadata, artifact_bytes FROM {} WHERE id=%s AND state='active'"
            ).format(tbl),
            (aid,),
        ).fetchone()
        from_table = row is not None
    if row is None:
        row = temp_get_artifact(conn, schema, aid, include_bytes=True)
    if not row or row.get("artifact_bytes") is None:
        return None
    raw = bytes(row["artifact_bytes"])
    rmeta = row.get("metadata") if isinstance(row.get("metadata"), dict) else {}
    if is_cas_delta_metadata(rmeta) or is_cas_delta_bytes(raw):
        return resolve_cas_artifact_bytes(
            conn,
            schema,
            raw_bytes=raw,
            metadata=rmeta,
            artifact_id=aid,
            project_id=str(row.get("project_id") or "") or None,
            block_id=str(row.get("block_id") or "") or None,
            artifact_kind=str(row.get("artifact_kind") or "placement") if from_table else None,
        )
    return raw


def _load_cell_pack_coverage_blocks(
    conn: Any,
    schema: str,
    table_exists: bool,
    cell_pack_meta: dict[str, Any],
) -> tuple[
    CellPackIndex,
    list[tuple[int, int, int, int, int, bytes]],
    list[tuple[int, int, int, int, int, bytes]],
] | None:
    """Load ONLY the `CellPackIndex`, L0 `coverage.blocks`, and optional `kind_raster.blocks` slices."""
    idx_raw_id = cell_pack_meta.get("index_artifact_id")
    raw_parts = cell_pack_meta.get("parts") or []
    if not idx_raw_id or not isinstance(raw_parts, list):
        return None
    try:
        idx_aid = UUID(str(idx_raw_id))
    except (ValueError, TypeError):
        return None
    idx_bytes = _load_single_artifact_bytes(conn, schema, table_exists, idx_aid)
    if not idx_bytes:
        return None
    index = decode_index_artifact(idx_bytes)
    if not index.coverage.blocks:
        return None

    part_aid_by_no: dict[int, UUID] = {}
    for p in raw_parts:
        if not isinstance(p, dict):
            continue
        pno = p.get("part_no")
        paid = p.get("artifact_id")
        if pno is None or not paid:
            continue
        try:
            part_aid_by_no[int(pno)] = UUID(str(paid))
        except (ValueError, TypeError):
            continue

    _KIND_NAME_TO_IDX = {"comb": 0, "ff": 1, "lat": 2, "clk": 3}
    kind_entries: list[tuple[int, int, int, int, int, int, int, int]] = []
    if index.kind_raster is not None and index.kind_raster.raster == index.coverage.raster:
        for blk in index.kind_raster.blocks:
            cidx = blk[0]
            if 0 <= cidx < len(index.kind_raster.channels):
                kcode = _KIND_NAME_TO_IDX.get(index.kind_raster.channels[cidx])
                if kcode is not None:
                    kind_entries.append((kcode, blk[1], blk[2], blk[3], blk[4], blk[5], blk[6], blk[7]))

    by_part: dict[int, list[tuple[bool, int]]] = {}
    for bi, blk in enumerate(index.coverage.blocks):
        pno = blk[1]
        if pno in part_aid_by_no:
            by_part.setdefault(pno, []).append((False, bi))
    for ki, kblk in enumerate(kind_entries):
        pno = kblk[1]
        if pno in part_aid_by_no:
            by_part.setdefault(pno, []).append((True, ki))
    if not by_part:
        return None

    unique_aids = list(dict.fromkeys(part_aid_by_no[pno] for pno in by_part))
    tbl = sql.Identifier(schema, "di_design_artifact")
    table_rows: dict[UUID, dict[str, Any]] = {}
    if table_exists and unique_aids:
        rows = conn.execute(
            sql.SQL(
                "SELECT id, project_id, block_id, artifact_kind, metadata, octet_length(artifact_bytes) AS total_length, "
                "CASE WHEN metadata->>'delta_magic' = 'DAFPDLT1' OR octet_length(artifact_bytes) <= %s "
                "     THEN artifact_bytes ELSE NULL END AS artifact_bytes "
                "FROM {} WHERE id = ANY(%s) AND state='active'"
            ).format(tbl),
            (_INLINE_PART_MAX_BYTES, unique_aids),
        ).fetchall()
        for r in rows:
            table_rows[r["id"]] = r

    fallback_rows: dict[UUID, dict[str, Any]] = {}
    for aid in unique_aids:
        if aid not in table_rows:
            trow = temp_get_artifact(conn, schema, aid, include_bytes=True)
            if trow and trow.get("state") == "active" and trow.get("artifact_bytes") is not None:
                fallback_rows[aid] = trow

    full_body_by_aid: dict[UUID, bytes] = {}
    delta_pending: list[tuple[UUID, dict[str, Any]]] = []
    delta_fetch_aids: list[UUID] = []
    span_aids: list[UUID] = []
    span_offs_1: list[int] = []
    span_lens: list[int] = []
    span_plan: dict[int, list[tuple[int, int, int]]] = {}

    for pno, bidxs in by_part.items():
        aid = part_aid_by_no[pno]
        trow = table_rows.get(aid)
        if trow is not None:
            rmeta = trow.get("metadata") if isinstance(trow.get("metadata"), dict) else {}
            inline_raw = trow.get("artifact_bytes")
            if is_cas_delta_metadata(rmeta) or (inline_raw is not None and is_cas_delta_bytes(bytes(inline_raw))):
                if inline_raw is None:
                    delta_fetch_aids.append(aid)
                else:
                    delta_pending.append((
                        aid,
                        {
                            "raw_bytes": bytes(inline_raw),
                            "metadata": rmeta,
                            "artifact_id": aid,
                            "project_id": str(trow.get("project_id") or "") or None,
                            "block_id": str(trow.get("block_id") or "") or None,
                            "artifact_kind": str(trow.get("artifact_kind") or "placement"),
                        },
                    ))
            elif inline_raw is not None:
                _, body = unpack_frame(bytes(inline_raw))
                full_body_by_aid[aid] = body
            else:
                total_len = int(trow.get("total_length") or 0)
                req_slices = [
                    (
                        CELL_PACK_HEADER_SIZE + (kind_entries[idx][2] if is_k else index.coverage.blocks[idx][2]),
                        kind_entries[idx][3] if is_k else index.coverage.blocks[idx][3],
                    )
                    for is_k, idx in bidxs
                ]
                merged_spans, mapping = _coalesce_plain_slices(req_slices, total_len)
                base_si = len(span_aids)
                for off, ln in merged_spans:
                    span_aids.append(aid)
                    span_offs_1.append(int(off) + 1)
                    span_lens.append(int(ln))
                span_plan[pno] = [(base_si + si, rel, ln) for si, rel, ln in mapping]
        elif aid in fallback_rows:
            fb_raw = bytes(fallback_rows[aid]["artifact_bytes"])
            if is_cas_delta_bytes(fb_raw):
                delta_pending.append((
                    aid,
                    {
                        "raw_bytes": fb_raw,
                        "metadata": fallback_rows[aid].get("metadata"),
                        "artifact_id": aid,
                    },
                ))
            else:
                _, body = unpack_frame(fb_raw)
                full_body_by_aid[aid] = body

    if delta_fetch_aids:
        dedup_daids = list(dict.fromkeys(delta_fetch_aids))
        drows = conn.execute(
            sql.SQL("SELECT id, artifact_bytes FROM {} WHERE id = ANY(%s) AND state='active'").format(tbl),
            (dedup_daids,),
        ).fetchall()
        raw_by_daid = {r["id"]: bytes(r["artifact_bytes"]) for r in drows if r.get("artifact_bytes") is not None}
        for aid in dedup_daids:
            rb = raw_by_daid.get(aid)
            trow = table_rows.get(aid)
            if rb is not None and trow is not None:
                delta_pending.append((
                    aid,
                    {
                        "raw_bytes": rb,
                        "metadata": trow.get("metadata") if isinstance(trow.get("metadata"), dict) else {},
                        "artifact_id": aid,
                        "project_id": str(trow.get("project_id") or "") or None,
                        "block_id": str(trow.get("block_id") or "") or None,
                        "artifact_kind": str(trow.get("artifact_kind") or "placement"),
                    },
                ))

    if delta_pending:
        resolved_list = resolve_cas_artifacts_batch(
            conn,
            schema,
            [item for _, item in delta_pending],
        )
        for (aid, _), resolved in zip(delta_pending, resolved_list):
            if resolved:
                _, body = unpack_frame(resolved)
                full_body_by_aid[aid] = body

    span_bytes_by_idx: dict[int, bytes] = {}
    if span_aids:
        srows = conn.execute(
            sql.SQL(
                "WITH req AS ("
                "  SELECT u.ord, u.aid, u.off1, u.len "
                "  FROM unnest(%s::uuid[], %s::int4[], %s::int4[]) WITH ORDINALITY AS u(aid, off1, len, ord)"
                ") "
                "SELECT req.ord, substring(a.artifact_bytes FROM req.off1 FOR req.len) AS chunk "
                "FROM req JOIN {} a ON a.id = req.aid AND a.state='active'"
            ).format(tbl),
            (span_aids, span_offs_1, span_lens),
        ).fetchall()
        for r in srows:
            if r.get("chunk") is not None:
                span_bytes_by_idx[int(r["ord"]) - 1] = bytes(r["chunk"])

    cov_blocks: list[tuple[int, int, int, int, int, bytes]] = []
    kind_blocks: list[tuple[int, int, int, int, int, bytes]] = []
    for pno, bidxs in by_part.items():
        aid = part_aid_by_no[pno]
        if aid in full_body_by_aid:
            body = full_body_by_aid[aid]
            for is_k, idx in bidxs:
                rec = kind_entries[idx] if is_k else index.coverage.blocks[idx]
                nid, _pno, off, ln, bx, by, bw, bh = rec
                if off + ln <= len(body):
                    (kind_blocks if is_k else cov_blocks).append((nid, bx, by, bw, bh, body[off:off + ln]))
        elif pno in span_plan:
            for (is_k, idx), (si, rel, ln) in zip(bidxs, span_plan[pno]):
                sb = span_bytes_by_idx.get(si)
                if sb is None or rel + ln > len(sb):
                    continue
                rec = kind_entries[idx] if is_k else index.coverage.blocks[idx]
                nid, _pno, _off, _ln, bx, by, bw, bh = rec
                (kind_blocks if is_k else cov_blocks).append((nid, bx, by, bw, bh, sb[rel:rel + ln]))

    return (index, cov_blocks, kind_blocks) if cov_blocks else None


def _select_matching_fp_version(rows: Sequence[dict[str, Any]], upload: dict[str, Any]) -> dict[str, Any] | None:
    active = [r for r in rows if r.get("state") == "active"]
    if not active:
        return None
    meta = ((upload.get("input_contract") or {}).get("metadata") or {}) if isinstance(upload, dict) else {}
    upload_stage = meta.get("design_stage") or meta.get("eco_num")

    def _rank(row: dict[str, Any]) -> tuple[int, int, str, str]:
        payload = row.get("payload") or {}
        fp_stage = payload.get("design_stage") or payload.get("step") or payload.get("eco_num")
        stage_hit = 1 if (upload_stage and fp_stage and design_stages_match(str(upload_stage), str(fp_stage))) else 0
        has_cp = 1 if isinstance(payload.get("cell_pack"), dict) else 0
        return (stage_hit, has_cp, str(row.get("created_at") or ""), str(row.get("id") or ""))

    return max(active, key=_rank)


def load_floorplan_std_util_context(
    db: Any,
    upload: dict[str, Any] | None,
) -> FloorplanStdUtilContext | None:
    """Resolve and cache the linked Floorplan STD Util context for one Area/Power upload."""
    if not upload or not upload.get("project_id") or not upload.get("block_id") or not upload.get("version_id"):
        return None
    schema = getattr(getattr(getattr(db, "raw", db), "settings", None), "db_schema", "") or ""
    try:
        with db.connect() as conn:
            fp_rows = db.all_records(
                conn,
                "fp_version",
                project_id=upload["project_id"],
                block_id=upload["block_id"],
                version_id=upload["version_id"],
            )
            fp_row = _select_matching_fp_version(fp_rows, upload)
            if fp_row is None:
                return None
            fp_id = str(fp_row["id"])
            fp_rv = int(fp_row.get("row_version") or 0)
            cache_key = (schema, fp_id, fp_rv)

            with _CTX_CACHE_LOCK:
                if cache_key in _CTX_CACHE:
                    _CTX_CACHE.move_to_end(cache_key)
                    return _CTX_CACHE[cache_key]
                building = _CTX_BUILDING.setdefault(cache_key, threading.Lock())

            try:
                with building:
                    with _CTX_CACHE_LOCK:
                        if cache_key in _CTX_CACHE:
                            _CTX_CACHE.move_to_end(cache_key)
                            return _CTX_CACHE[cache_key]

                    payload = fp_row.get("payload") or {}
                    scene = payload.get("scene") if isinstance(payload.get("scene"), dict) else {}
                    cp_meta = payload.get("cell_pack") if isinstance(payload.get("cell_pack"), dict) else None
                    fp_stage = payload.get("design_stage") or payload.get("step") or payload.get("eco_num")

                    cp_index: CellPackIndex | None = None
                    cov_blocks: list[tuple[int, int, int, int, int, bytes]] | None = None
                    kind_blocks: list[tuple[int, int, int, int, int, bytes]] | None = None
                    if cp_meta and schema:
                        table_exists = design_artifact_table_exists(conn, schema)
                        try:
                            loaded = _load_cell_pack_coverage_blocks(conn, schema, table_exists, cp_meta)
                            if loaded is not None:
                                cp_index, cov_blocks, kind_blocks = loaded
                        except Exception as exc:
                            LOG.warning(
                                "Floorplan cell_pack coverage load failed for fp_version=%s (%s); falling back to module_regions.",
                                fp_id,
                                type(exc).__name__,
                            )

                    ctx = FloorplanStdUtilContext.from_scene_and_cell_pack(
                        scene,
                        fp_version_id=fp_id,
                        design_stage=str(fp_stage) if fp_stage else None,
                        cell_pack_index=cp_index,
                        coverage_blocks=cov_blocks,
                        kind_blocks=kind_blocks,
                    )
                    with _CTX_CACHE_LOCK:
                        _CTX_CACHE[cache_key] = ctx
                        while len(_CTX_CACHE) > _CTX_CACHE_MAX_ITEMS:
                            _CTX_CACHE.popitem(last=False)
                    return ctx
            finally:
                with _CTX_CACHE_LOCK:
                    if _CTX_BUILDING.get(cache_key) is building:
                        _CTX_BUILDING.pop(cache_key, None)
    except Exception as exc:
        LOG.warning("Floorplan STD util lookup skipped (%s).", type(exc).__name__)
        return None
