"""Shared Floorplan Review models, orientation geometry, and raw DEF/LEF upload guards."""
from __future__ import annotations

import gzip
import re
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator

from common.area_power.errors import DomainError

Orient = Literal["N", "S", "E", "W", "FN", "FS", "FE", "FW"]
VALID_ORIENTS: tuple[Orient, ...] = ("N", "S", "E", "W", "FN", "FS", "FE", "FW")

# DEF orientation -> ICC2/Fusion Compiler orientation
DEF_TO_ICC2_ORIENT: dict[str, str] = {
    "N": "R0",
    "S": "R180",
    "FN": "MY",
    "FS": "MX",
    "W": "R90",
    "E": "R270",
    "FW": "MX90",
    "FE": "MY90",
}

_FORBIDDEN_EXTENSIONS = (".def", ".def.gz", ".lef", ".lef.gz", ".tlef", ".tlef.gz", ".oas", ".gds", ".gds.gz")
_RAW_DEF_LEF_HEADER_RE = re.compile(
    rb"(?:^\s*(?:VERSION\s+\d+(?:\.\d+)?\s*;|DESIGN\s+\S+\s*;|UNITS\s+DISTANCE\s+MICRONS|DIEAREA\s*\(|MACRO\s+\S+|BUSBITCHARS\s+\"))",
    re.MULTILINE,
)


def reject_raw_def_or_lef(data: bytes, filename: str = "") -> None:
    """Hard security & DB boundary: raw DEF/LEF/GDS files must NEVER enter VWP-bridge, OA, or PostgreSQL."""
    lower = (filename or "").strip().lower()
    if any(lower.endswith(ext) for ext in _FORBIDDEN_EXTENSIONS):
        raise DomainError(
            "Raw DEF/LEF physical design files cannot be uploaded to the server or database. Run vwp.floorplan to extract a sanitized SVG/scene first.",
            code="raw_def_lef_forbidden",
            status_code=422,
        )
    sample = data[:4096]
    if data[:2] == b"\x1f\x8b":
        try:
            with gzip.GzipFile(fileobj=__import__("io").BytesIO(data[:65536])) as gz:
                sample = gz.read(4096)
        except Exception:
            sample = b""
    if sample and not sample.lstrip().startswith((b"<svg", b"<?xml", b"\x89PNG", b"\xff\xd8\xff", b"RIFF", b"%PDF")):
        if _RAW_DEF_LEF_HEADER_RE.search(sample):
            raise DomainError(
                "Raw DEF/LEF content detected and blocked. Only sanitized SVG/image artifacts are permitted in the database.",
                code="raw_def_lef_forbidden",
                status_code=422,
            )


def oriented_size(width: float, height: float, orient: str) -> tuple[float, float]:
    if orient in ("E", "W", "FE", "FW"):
        return (height, width)
    return (width, height)


def transform_local_point(
    u: float,
    v: float,
    width: float,
    height: float,
    orient: str,
    llx: float = 0.0,
    lly: float = 0.0,
) -> tuple[float, float]:
    """Map local unrotated macro coords (u in [0..width], v in [0..height]) to DEF world coords."""
    if orient == "N":
        return (round(llx + u, 4), round(lly + v, 4))
    if orient == "S":
        return (round(llx + width - u, 4), round(lly + height - v, 4))
    if orient == "FN":
        return (round(llx + width - u, 4), round(lly + v, 4))
    if orient == "FS":
        return (round(llx + u, 4), round(lly + height - v, 4))
    if orient == "W":
        return (round(llx + height - v, 4), round(lly + u, 4))
    if orient == "E":
        return (round(llx + v, 4), round(lly + width - u, 4))
    if orient == "FW":
        return (round(llx + v, 4), round(lly + u, 4))
    if orient == "FE":
        return (round(llx + height - v, 4), round(lly + width - u, 4))
    return (round(llx + u, 4), round(lly + v, 4))


def polygon_signed_area(pts: list[tuple[float, float]]) -> float:
    n = len(pts)
    if n < 3:
        return 0.0
    acc = 0.0
    for i in range(n):
        x1, y1 = pts[i]
        x2, y2 = pts[(i + 1) % n]
        acc += x1 * y2 - x2 * y1
    return 0.5 * acc


def polygon_area(pts: list[tuple[float, float]]) -> float:
    return abs(polygon_signed_area(pts))


def simplify_polygon(pts: list[tuple[float, float]], eps: float = 1e-4) -> list[tuple[float, float]]:
    """Remove duplicate consecutive vertices and collinear midpoints while preserving exact corners."""
    dedup: list[tuple[float, float]] = []
    for x, y in pts:
        rx, ry = round(float(x), 4), round(float(y), 4)
        if not dedup or abs(rx - dedup[-1][0]) > eps or abs(ry - dedup[-1][1]) > eps:
            dedup.append((rx, ry))
    while len(dedup) >= 2 and abs(dedup[0][0] - dedup[-1][0]) <= eps and abs(dedup[0][1] - dedup[-1][1]) <= eps:
        dedup.pop()
    if len(dedup) < 3:
        return dedup

    out = dedup
    for _ in range(3):
        n = len(out)
        if n < 3:
            break
        nxt: list[tuple[float, float]] = []
        for i in range(n):
            ax, ay = out[(i - 1) % n]
            bx, by = out[i]
            cx, cy = out[(i + 1) % n]
            abx, aby = bx - ax, by - ay
            bcx, bcy = cx - bx, cy - by
            cross = abx * bcy - aby * bcx
            dot = abx * bcx + aby * bcy
            scale = max(abs(abx) + abs(aby), abs(bcx) + abs(bcy), 1.0)
            # Remove collinear straight continuation points (dot >= 0 and cross ~= 0)
            if abs(cross) <= eps * scale and dot >= -eps:
                continue
            nxt.append((bx, by))
        if len(nxt) == len(out):
            break
        out = nxt
    return out


def ensure_ccw(pts: list[tuple[float, float]]) -> list[tuple[float, float]]:
    if len(pts) >= 3 and polygon_signed_area(pts) < 0:
        return list(reversed(pts))
    return list(pts)


def is_rect_polygon(pts: list[tuple[float, float]], width: float, height: float) -> bool:
    """Return True if polygon is effectively the full axis-aligned rectangle [0..width] x [0..height]."""
    clean = simplify_polygon(pts)
    if len(clean) < 3 or width <= 0 or height <= 0:
        return True
    if len(clean) == 4:
        xs = [p[0] for p in clean]
        ys = [p[1] for p in clean]
        bx0, bx1 = min(xs), max(xs)
        by0, by1 = min(ys), max(ys)
        area = polygon_area(clean)
        bbox_area = max((bx1 - bx0) * (by1 - by0), 1e-9)
        if area >= bbox_area * 0.995:
            tol_x = max(0.05, width * 0.005)
            tol_y = max(0.05, height * 0.005)
            if abs(bx0) <= tol_x and abs(by0) <= tol_y and abs(bx1 - width) <= tol_x and abs(by1 - height) <= tol_y:
                return True
    return False


def _seg_intersect_strict(
    a1: tuple[float, float],
    a2: tuple[float, float],
    b1: tuple[float, float],
    b2: tuple[float, float],
    eps: float = 1e-4,
) -> bool:
    def orient(p: tuple[float, float], q: tuple[float, float], r: tuple[float, float]) -> float:
        return (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0])

    o1 = orient(a1, a2, b1)
    o2 = orient(a1, a2, b2)
    o3 = orient(b1, b2, a1)
    o4 = orient(b1, b2, a2)
    return ((o1 > eps and o2 < -eps) or (o1 < -eps and o2 > eps)) and (
        (o3 > eps and o4 < -eps) or (o3 < -eps and o4 > eps)
    )


def _dist_point_to_seg(px: float, py: float, ax: float, ay: float, bx: float, by: float) -> float:
    dx, dy = bx - ax, by - ay
    len2 = dx * dx + dy * dy
    if len2 <= 1e-12:
        return ((px - ax) ** 2 + (py - ay) ** 2) ** 0.5
    t = max(0.0, min(1.0, ((px - ax) * dx + (py - ay) * dy) / len2))
    cx, cy = ax + t * dx, ay + t * dy
    return ((px - cx) ** 2 + (py - cy) ** 2) ** 0.5


def point_on_polygon_boundary(px: float, py: float, poly: list[tuple[float, float]], eps: float = 0.01) -> bool:
    n = len(poly)
    for i in range(n):
        ax, ay = poly[i]
        bx, by = poly[(i + 1) % n]
        if _dist_point_to_seg(px, py, ax, ay, bx, by) <= eps:
            return True
    return False


def point_in_polygon(
    px: float,
    py: float,
    poly: list[tuple[float, float]],
    *,
    include_boundary: bool = True,
    eps: float = 0.01,
) -> bool:
    n = len(poly)
    if n < 3:
        return False
    on_b = point_on_polygon_boundary(px, py, poly, eps=eps)
    if on_b:
        return include_boundary
    inside = False
    j = n - 1
    for i in range(n):
        xi, yi = poly[i]
        xj, yj = poly[j]
        if (yi > py) != (yj > py):
            x_int = (xj - xi) * (py - yi) / (yj - yi) + xi
            if px < x_int:
                inside = not inside
        j = i
    return inside


def largest_interior_rect(poly: list[tuple[float, float]]) -> tuple[float, float, float, float]:
    """Find a wide solid interior rectangle inside any simple polygon (for labels & interior test points)."""
    n = len(poly)
    if n < 3:
        return (0.0, 0.0, 0.0, 0.0)
    ys = sorted({round(p[1], 4) for p in poly})
    if len(ys) < 2:
        xs = [p[0] for p in poly]
        return (min(xs), ys[0], max(xs), ys[0])

    # Horizontal solid intervals per Y slab
    slabs: list[tuple[float, float, list[tuple[float, float]]]] = []
    for si in range(len(ys) - 1):
        y0, y1 = ys[si], ys[si + 1]
        if y1 - y0 <= 1e-4:
            continue
        ym = 0.5 * (y0 + y1)
        x_hits: list[float] = []
        for i in range(n):
            ax, ay = poly[i]
            bx, by = poly[(i + 1) % n]
            if (ay <= ym < by) or (by <= ym < ay):
                x_hits.append(ax + (ym - ay) * (bx - ax) / (by - ay))
        x_hits.sort()
        runs: list[tuple[float, float]] = []
        for k in range(0, len(x_hits) - 1, 2):
            xa, xb = x_hits[k], x_hits[k + 1]
            if xb - xa > 1e-4:
                runs.append((xa, xb))
        if runs:
            slabs.append((y0, y1, runs))

    if not slabs:
        xs = [p[0] for p in poly]
        return (min(xs), ys[0], max(xs), ys[-1])

    # Evaluate contiguous vertical stacks of slabs to find the maximum-area inscribed rectangle
    best_rect = (slabs[0][2][0][0], slabs[0][0], slabs[0][2][0][1], slabs[0][1])
    best_score = -1.0
    for i in range(len(slabs)):
        y_lo = slabs[i][0]
        for xa, xb in slabs[i][2]:
            cur_l, cur_r = xa, xb
            for j in range(i, len(slabs)):
                # Find best overlapping run in slab j
                best_ov = None
                best_w = 0.0
                for rx0, rx1 in slabs[j][2]:
                    ol = max(cur_l, rx0)
                    orr = min(cur_r, rx1)
                    if orr - ol > best_w:
                        best_w = orr - ol
                        best_ov = (ol, orr)
                if best_ov is None or best_w <= 1e-4:
                    break
                cur_l, cur_r = best_ov
                y_hi = slabs[j][1]
                score = (cur_r - cur_l) * (y_hi - y_lo)
                if score > best_score:
                    best_score = score
                    best_rect = (cur_l, y_lo, cur_r, y_hi)
    return best_rect


def _polygon_self_intersects(poly: list[tuple[float, float]]) -> bool:
    n = len(poly)
    if n < 4:
        return False
    for i in range(n):
        a1, a2 = poly[i], poly[(i + 1) % n]
        for j in range(i + 2, n):
            if i == 0 and j == n - 1:
                continue
            if _seg_intersect_strict(a1, a2, poly[j], poly[(j + 1) % n], eps=1e-4):
                return True
    return False


def offset_polygon_halo(
    world_pts: list[tuple[float, float]],
    halo_um: tuple[float, float, float, float],
) -> list[tuple[float, float]]:
    """Expand a CCW polygon outward by directional halo (hl, hb, hr, ht); falls back to bbox if self-intersecting."""
    hl, hb, hr, ht = halo_um
    if hl <= 0 and hb <= 0 and hr <= 0 and ht <= 0:
        return list(world_pts)
    pts = ensure_ccw(simplify_polygon(world_pts))
    n = len(pts)
    if n < 3:
        return pts

    # Build offset line (px, py, dx, dy) for each edge
    lines: list[tuple[float, float, float, float]] = []
    for i in range(n):
        ax, ay = pts[i]
        bx, by = pts[(i + 1) % n]
        dx, dy = bx - ax, by - ay
        length = (dx * dx + dy * dy) ** 0.5
        if length <= 1e-6:
            continue
        # Outward unit normal for CCW polygon is (dy/len, -dx/len)
        nx, ny = dy / length, -dx / length
        dist = abs(nx) * (hr if nx > 0 else hl) + abs(ny) * (ht if ny > 0 else hb)
        lines.append((ax + nx * dist, ay + ny * dist, dx / length, dy / length))

    m = len(lines)
    if m < 3:
        return pts

    out: list[tuple[float, float]] = []
    for i in range(m):
        p1x, p1y, d1x, d1y = lines[(i - 1) % m]
        p2x, p2y, d2x, d2y = lines[i]
        denom = d1x * d2y - d1y * d2x
        if abs(denom) <= 1e-6:
            out.append((round(p2x, 4), round(p2y, 4)))
        else:
            t = ((p2x - p1x) * d2y - (p2y - p1y) * d2x) / denom
            ix = p1x + t * d1x
            iy = p1y + t * d1y
            out.append((round(ix, 4), round(iy, 4)))

    out = simplify_polygon(out)
    if len(out) >= 3 and polygon_signed_area(out) > polygon_area(pts) * 0.99 and not _polygon_self_intersects(out):
        return out

    # Safe fallback: expanded bounding box
    xs = [p[0] for p in pts]
    ys = [p[1] for p in pts]
    return [
        (round(min(xs) - hl, 4), round(min(ys) - hb, 4)),
        (round(max(xs) + hr, 4), round(min(ys) - hb, 4)),
        (round(max(xs) + hr, 4), round(max(ys) + ht, 4)),
        (round(min(xs) - hl, 4), round(max(ys) + ht, 4)),
    ]


def polygons_overlap(
    poly_a: list[tuple[float, float]],
    poly_b: list[tuple[float, float]],
    eps: float = 0.01,
) -> bool:
    """Exact 2D overlap test between two simple polygons (edge touch within eps does NOT count as overlap)."""
    if len(poly_a) < 3 or len(poly_b) < 3:
        return False
    ax0 = min(p[0] for p in poly_a)
    ax1 = max(p[0] for p in poly_a)
    ay0 = min(p[1] for p in poly_a)
    ay1 = max(p[1] for p in poly_a)
    bx0 = min(p[0] for p in poly_b)
    bx1 = max(p[0] for p in poly_b)
    by0 = min(p[1] for p in poly_b)
    by1 = max(p[1] for p in poly_b)
    if ax0 >= bx1 - eps or ax1 <= bx0 + eps or ay0 >= by1 - eps or ay1 <= by0 + eps:
        return False

    na, nb = len(poly_a), len(poly_b)
    for i in range(na):
        a1, a2 = poly_a[i], poly_a[(i + 1) % na]
        for j in range(nb):
            if _seg_intersect_strict(a1, a2, poly_b[j], poly_b[(j + 1) % nb], eps=eps * 0.1):
                return True
    for px, py in poly_a:
        if point_in_polygon(px, py, poly_b, include_boundary=False, eps=eps):
            return True
    for px, py in poly_b:
        if point_in_polygon(px, py, poly_a, include_boundary=False, eps=eps):
            return True
    for i in range(na):
        mx = 0.5 * (poly_a[i][0] + poly_a[(i + 1) % na][0])
        my = 0.5 * (poly_a[i][1] + poly_a[(i + 1) % na][1])
        if point_in_polygon(mx, my, poly_b, include_boundary=False, eps=eps):
            return True
    for j in range(nb):
        mx = 0.5 * (poly_b[j][0] + poly_b[(j + 1) % nb][0])
        my = 0.5 * (poly_b[j][1] + poly_b[(j + 1) % nb][1])
        if point_in_polygon(mx, my, poly_a, include_boundary=False, eps=eps):
            return True
    ra = largest_interior_rect(poly_a)
    if point_in_polygon(0.5 * (ra[0] + ra[2]), 0.5 * (ra[1] + ra[3]), poly_b, include_boundary=False, eps=eps):
        return True
    rb = largest_interior_rect(poly_b)
    if point_in_polygon(0.5 * (rb[0] + rb[2]), 0.5 * (rb[1] + rb[3]), poly_a, include_boundary=False, eps=eps):
        return True
    return False


def pin1_corner_offset(width: float, height: float, orient: str) -> tuple[float, float]:
    """Return (dx, dy) from (llx, lly) to the macro's logical origin (pin-1 reference corner)."""
    ow, oh = oriented_size(width, height, orient)
    if orient == "N":
        return (0.0, 0.0)
    if orient == "S":
        return (ow, oh)
    if orient == "FN":
        return (ow, 0.0)
    if orient == "FS":
        return (0.0, oh)
    if orient == "W":
        return (ow, 0.0)
    if orient == "E":
        return (0.0, oh)
    if orient == "FW":
        return (0.0, 0.0)
    if orient == "FE":
        return (ow, oh)
    return (0.0, 0.0)


class MacroBox(BaseModel):
    model_config = ConfigDict(extra="ignore")
    inst_name: str = Field(min_length=1, max_length=512)
    master: str = Field(min_length=1, max_length=256)
    kind: Literal["sram", "subblock", "macro"] = "sram"

    @field_validator("kind", mode="before")
    @classmethod
    def _normalize_legacy_kind(cls, v: Any) -> Any:
        return "macro" if v == "ip" else v
    llx: float
    lly: float
    width: float = Field(gt=0)
    height: float = Field(gt=0)
    orient: Orient = "N"
    status: Literal["FIXED", "PLACED"] = "FIXED"
    halo_um: tuple[float, float, float, float] = (0.0, 0.0, 0.0, 0.0)
    bist_group: str | None = None
    bist_controller: str | None = None
    hier_prefix: str = ""
    polygon: list[tuple[float, float]] | None = Field(default=None, max_length=256)
    attributes: dict[str, Any] = Field(default_factory=dict)

    def bbox(self) -> tuple[float, float, float, float]:
        ow, oh = oriented_size(self.width, self.height, self.orient)
        return (self.llx, self.lly, round(self.llx + ow, 4), round(self.lly + oh, 4))

    def world_polygon(
        self,
        *,
        llx: float | None = None,
        lly: float | None = None,
        orient: str | None = None,
    ) -> list[tuple[float, float]]:
        x0 = self.llx if llx is None else llx
        y0 = self.lly if lly is None else lly
        ori = self.orient if orient is None else orient
        if self.polygon and len(self.polygon) >= 3:
            pts = [transform_local_point(u, v, self.width, self.height, ori, x0, y0) for u, v in self.polygon]
            return ensure_ccw(pts)
        ow, oh = oriented_size(self.width, self.height, ori)
        return [
            (round(x0, 4), round(y0, 4)),
            (round(x0 + ow, 4), round(y0, 4)),
            (round(x0 + ow, 4), round(y0 + oh, 4)),
            (round(x0, 4), round(y0 + oh, 4)),
        ]


class PinMarker(BaseModel):
    model_config = ConfigDict(extra="ignore")
    name: str = Field(min_length=1, max_length=256)
    direction: Literal["INPUT", "OUTPUT", "INOUT", "FEEDTHRU"] = "INOUT"
    x: float
    y: float
    layer: str | None = None
    side: Literal["L", "R", "B", "T"] = "L"


class RegionBox(BaseModel):
    model_config = ConfigDict(extra="ignore")
    name: str = Field(min_length=1, max_length=256)
    kind: Literal["region", "group", "blockage", "soft_blockage"] = "region"
    points: list[tuple[float, float]] = Field(min_length=3, max_length=256)
    bound_type: Literal["fence", "guide", "soft", "exclusive", "movebound", "region", "blockage", "soft_blockage"] | None = None
    member_patterns: list[str] = Field(default_factory=list, max_length=64)


class ModuleRegionSummary(BaseModel):
    model_config = ConfigDict(extra="ignore")
    hier_path: str = Field(min_length=1, max_length=512)
    cell_count: int = Field(ge=0)
    area_um2: float = Field(ge=0)
    cx: float
    cy: float
    p10_x: float
    p10_y: float
    p90_x: float
    p90_y: float
    bins: list[tuple[int, int, int]] = Field(default_factory=list, max_length=4096)
    bins_grid_size: int = Field(default=32, ge=8, le=128)
    bin_metric: Literal["rel_pct", "occ_permille"] = "rel_pct"
    sample_points_b64: str | None = Field(default=None, max_length=16384)
    sample_point_count: int = Field(default=0, ge=0, le=4096)


class BistGroupSummary(BaseModel):
    model_config = ConfigDict(extra="ignore")
    bist_group: str
    controller: str | None = None
    member_count: int
    bbox_um: tuple[float, float, float, float]
    max_manhattan_span_um: float
    dispersed_warning: bool = False


TopBusProtocol = Literal["AHB", "AXI", "APB", "CLK", "IRQ", "DATA", "CTRL", "OTHER"]

# Heuristic bus sources from before the corporate TopBusResolver contract (DEF name grouping, UI pin-name matching).
LEGACY_TOP_BUS_SOURCES = frozenset({"def_net", "auto_match"})


def drop_legacy_top_bus_links(value: Any) -> Any:
    """Drop stored heuristic bus links so old scenes/plans still load; corporate/manual/CSV links are kept."""
    if not isinstance(value, list):
        return value
    return [
        item
        for item in value
        if not (isinstance(item, dict) and item.get("source", "def_net") in LEGACY_TOP_BUS_SOURCES)
    ]


BlockBusRole = Literal["async_bridge", "ahb_bridge", "bus_if", "bus_master", "bus_slave", "xbar", "other"]


class BlockBusInstance(BaseModel):
    model_config = ConfigDict(extra="ignore")
    id: str = Field(min_length=1, max_length=120)
    hier_path: str = Field(min_length=1, max_length=512)
    is_macro: bool = False
    label: str = Field(default="", max_length=160)
    bus_name: str = Field(default="", max_length=200)
    protocol: TopBusProtocol = "OTHER"
    role: BlockBusRole = "async_bridge"
    pins: list[str] = Field(default_factory=list, max_length=24)
    related_srams: list[str] = Field(default_factory=list, max_length=64)
    source: Literal["corporate"] = "corporate"
    note: str = Field(default="", max_length=400)


class TopBusLink(BaseModel):
    model_config = ConfigDict(extra="ignore")
    id: str = Field(min_length=1, max_length=120)
    bus_name: str = Field(min_length=1, max_length=200)
    protocol: TopBusProtocol = "OTHER"
    src_inst: str = Field(min_length=1, max_length=512)
    dst_inst: str = Field(min_length=1, max_length=512)
    bit_width: int = Field(default=1, ge=1, le=200_000)
    src_local_xy: tuple[float, float] | None = None
    dst_local_xy: tuple[float, float] | None = None
    src_span: tuple[float, float, float, float] | None = None
    dst_span: tuple[float, float, float, float] | None = None
    src_side: Literal["L", "R", "B", "T"] | None = None
    dst_side: Literal["L", "R", "B", "T"] | None = None
    src_pins: list[str] = Field(default_factory=list, max_length=24)
    dst_pins: list[str] = Field(default_factory=list, max_length=24)
    source: Literal["corporate", "manual", "csv"] = "corporate"
    color: str | None = Field(default=None, max_length=24)
    note: str = Field(default="", max_length=400)


class FloorplanScene(BaseModel):
    model_config = ConfigDict(extra="ignore")
    schema_version: int = 1
    scope_kind: Literal["top", "subblock"] = "subblock"
    design_name: str = Field(min_length=1, max_length=256)
    fp_ver: str = Field(min_length=1, max_length=120)
    prev_fp_ver: str | None = Field(default=None, max_length=120)
    design_stage: str | None = Field(default=None, max_length=100)
    tool_name: str | None = Field(default=None, max_length=64)
    net_ver: str | None = Field(default=None, max_length=120)
    revision: str | None = Field(default=None, max_length=200)
    layout: Literal["PRE", "POST"] | None = None
    eco_num: str | None = Field(default=None, max_length=120)
    die_bbox: tuple[float, float, float, float]
    die_polygon: list[tuple[float, float]] = Field(min_length=3, max_length=256)
    macros: list[MacroBox] = Field(default_factory=list, max_length=4000)
    pins: list[PinMarker] = Field(default_factory=list, max_length=4000)
    regions: list[RegionBox] = Field(default_factory=list, max_length=1000)
    density_grid_size: int = Field(default=64, ge=8, le=128)
    density_grid: list[int] = Field(default_factory=list, max_length=16384)
    vt_density_grids: dict[str, list[int]] = Field(default_factory=dict)
    drive_density_grids: dict[str, list[int]] = Field(default_factory=dict)
    module_regions: list[ModuleRegionSummary] = Field(default_factory=list, max_length=500)
    bist_summary: list[BistGroupSummary] = Field(default_factory=list, max_length=500)
    top_bus_links: list[TopBusLink] = Field(default_factory=list, max_length=2000)
    bus_instances: list[BlockBusInstance] = Field(default_factory=list, max_length=200)
    stats: dict[str, Any] = Field(default_factory=dict)

    @field_validator("top_bus_links", mode="before")
    @classmethod
    def _drop_legacy_top_bus_links(cls, value: Any) -> Any:
        return drop_legacy_top_bus_links(value)

    @field_validator("vt_density_grids")
    @classmethod
    def _validate_vt_density_grids(cls, value: dict[str, list[int]]) -> dict[str, list[int]]:
        if not value:
            return {}
        allowed = {"lvt", "rvt", "hvt", "lvt_llp", "rvt_llp", "hvt_llp"}
        cleaned: dict[str, list[int]] = {}
        for raw_k, raw_grid in value.items():
            key = str(raw_k).strip().lower()
            if key not in allowed or not isinstance(raw_grid, list):
                continue
            if len(raw_grid) > 16384:
                raise ValueError(f"vt_density_grids[{key!r}] exceeds maximum length 16384.")
            cleaned[key] = [max(0, min(100, int(v))) for v in raw_grid]
        return cleaned

    @field_validator("drive_density_grids")
    @classmethod
    def _validate_drive_density_grids(cls, value: dict[str, list[int]]) -> dict[str, list[int]]:
        if not value:
            return {}
        allowed = {"sub1x", "d1_d3", "d4_plus", "d8_plus", "mean_x10", "logic_d4_plus", "logic_d8_plus"}
        cleaned: dict[str, list[int]] = {}
        for raw_k, raw_grid in value.items():
            key = str(raw_k).strip().lower()
            if key not in allowed or not isinstance(raw_grid, list):
                continue
            if len(raw_grid) > 16384:
                raise ValueError(f"drive_density_grids[{key!r}] exceeds maximum length 16384.")
            upper = 480 if key == "mean_x10" else 100
            cleaned[key] = [max(0, min(upper, int(v))) for v in raw_grid]
        return cleaned


class MacroOverride(BaseModel):
    model_config = ConfigDict(extra="forbid")
    inst_name: str = Field(min_length=1, max_length=512)
    llx: float
    lly: float
    orient: Orient = "N"
    halo_um: tuple[float, float, float, float] | None = None
    locked: bool = False
    unplaced: bool = False


class DatapathFlow(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: str = Field(min_length=1, max_length=80)
    name: str = Field(min_length=1, max_length=160)
    color: str = Field(default="#2563eb", max_length=24)
    waypoints: list[dict[str, Any]] = Field(min_length=2, max_length=32)
    note: str = Field(default="", max_length=500)


class ReviewPin(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: str = Field(min_length=1, max_length=80)
    number: int = Field(ge=1, le=999)
    x: float
    y: float
    severity: Literal["PASS", "WARN", "ACTION"] = "ACTION"
    title: str = Field(min_length=1, max_length=200)
    comment: str = Field(default="", max_length=2000)
    resolved: bool = False
    carried_from_fp_ver: str | None = Field(default=None, max_length=120)
    author: str = Field(default="", max_length=120)
