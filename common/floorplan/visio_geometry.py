"""Native Microsoft Visio (.vsdx) export and import engine for TOP Floorplan Planning.

Generates standards-compliant Visio 2013+ OOXML packages ([MS-VSDX]) with zero
external COM/Office/LibreOffice dependencies, and parses both:
  1. Design Atlas round-trip `.vsdx` files (lossless preservation of DB bindings,
     area estimates, orient, halos, bus metadata, and exact coordinates).
  2. Arbitrary hand-drawn `.vsdx` floorplan diagrams (multi-page selection,
     Master/Style inheritance, Group traversal, rectilinear L/T/U polygons,
     auto Die/scale detection, glued & spatially-proximate bus connectors).
"""
from __future__ import annotations

import math
import re
import threading
import xml.etree.ElementTree as ET
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field

from .models import Orient, PinMarker, TopBusLink, TopBusProtocol

# ---------------------------------------------------------------------------
# Constants & XML Namespaces
# ---------------------------------------------------------------------------

VISIO_NS = "http://schemas.microsoft.com/office/visio/2012/main"
VISIO_NS_2011 = "http://schemas.microsoft.com/office/visio/2011/1/core"
REL_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
PKG_REL_NS = "http://schemas.openxmlformats.org/package/2006/relationships"
CT_NS = "http://schemas.openxmlformats.org/package/2006/content-types"
DC_NS = "http://purl.org/dc/elements/1.1/"
DCTERMS_NS = "http://purl.org/dc/terms/"
CP_NS = "http://schemas.openxmlformats.org/package/2006/metadata/core-properties"
EP_NS = "http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"
XSI_NS = "http://www.w3.org/2001/XMLSchema-instance"

DA_VSDX_FORMAT = "design_atlas.top_visio.v1"
TOP_IO_INST = "__TOP_IO__"
MM_PER_INCH = 25.4
PT_PER_INCH = 72.0

MAX_VSDX_BYTES = 25 * 1024 * 1024
MAX_VSDX_UNCOMPRESSED_BYTES = 80 * 1024 * 1024
MAX_VSDX_ZIP_ENTRIES = 2000
MAX_VSDX_SHAPES = 4000

PAGE_SIZES_IN: dict[str, tuple[float, float]] = {
    # (landscape_width_in, landscape_height_in)
    "A3": (420.0 / MM_PER_INCH, 297.0 / MM_PER_INCH),
    "A4": (297.0 / MM_PER_INCH, 210.0 / MM_PER_INCH),
    "LETTER": (11.0, 8.5),
    "CUSTOM": (420.0 / MM_PER_INCH, 297.0 / MM_PER_INCH),
}

TOP_SUBBLOCK_PALETTE = [
    "#3b82f6", "#8b5cf6", "#10b981", "#f59e0b", "#ec4899",
    "#06b6d4", "#6366f1", "#84cc16", "#f97316", "#14b8a6",
]

TOP_BUS_PALETTE = [
    "#257de0", "#f47230", "#00b894", "#f2a600", "#ee7fac", "#008a17", "#6a4ce2", "#ec4647",
    "#034c95", "#ae4708", "#077d64", "#ad770a", "#b14e78", "#03520b", "#400ca3", "#a9021b",
]

VALID_PROTOCOLS: tuple[TopBusProtocol, ...] = (
    "AHB", "AXI", "APB", "CLK", "IRQ", "DATA", "CTRL", "OTHER",
)

# Visio standard 24-entry default color palette (0..23)
VISIO_DEFAULT_COLORS: dict[int, str] = {
    0: "#000000", 1: "#ffffff", 2: "#ff0000", 3: "#00ff00",
    4: "#0000ff", 5: "#ffff00", 6: "#ff00ff", 7: "#00ffff",
    8: "#800000", 9: "#008000", 10: "#000080", 11: "#808000",
    12: "#800080", 13: "#008080", 14: "#c0c0c0", 15: "#808080",
    16: "#9999ff", 17: "#993366", 18: "#ffffcc", 19: "#ccffff",
    20: "#660066", 21: "#ff8080", 22: "#0066cc", 23: "#ccccff",
}

VISIO_LAYERS: list[tuple[str, str, str]] = [
    ("Die", "Die Boundary", "#0f172a"),
    ("Subblocks", "Sub-blocks", "#2563eb"),
    ("Macros", "Hard IP / Macros", "#475569"),
    ("InternalMacros", "Internal Macros (Real DB)", "#64748b"),
    ("Halo", "Keepout Halo", "#d97706"),
    ("Buses", "Bus Links", "#7c3aed"),
    ("TopPins", "TOP IO Pins", "#0f766e"),
    ("Annotations", "Title & KPI Summary", "#334155"),
    ("Pads", "Pads", "#b45309"),
]

LAYER_DIE = 0
LAYER_SUBBLOCKS = 1
LAYER_MACROS = 2
LAYER_INTERNAL_MACROS = 3
LAYER_HALO = 4
LAYER_BUSES = 5
LAYER_TOP_PINS = 6
LAYER_ANNOTATIONS = 7
LAYER_PADS = 8

_XML_SER_LOCK = threading.Lock()
_FORBIDDEN_XML_DECL_RE = re.compile(rb"<!\s*(?:DOCTYPE|ENTITY)\b", re.I)


class VisioVsdxError(ValueError):
    """Raised when a `.vsdx` payload is malformed, unsupported, or violates safety limits."""

    def __init__(self, message: str, *, code: str = "invalid_visio_file") -> None:
        super().__init__(message)
        self.code = code


def _safe_parse_xml(raw: bytes) -> ET.Element:
    if _FORBIDDEN_XML_DECL_RE.search(raw):
        raise VisioVsdxError("보안상 허용되지 않는 XML 선언(DOCTYPE/ENTITY)이 포함되어 있습니다.", code="invalid_visio_file")
    try:
        return ET.fromstring(raw)
    except ET.ParseError as exc:
        raise VisioVsdxError("손상된 Visio XML 구조입니다.", code="invalid_visio_file") from exc


# ---------------------------------------------------------------------------
# Pydantic Models for Export & Parse Payloads
# ---------------------------------------------------------------------------

class VisioRoutedBusInput(BaseModel):
    model_config = ConfigDict(extra="ignore")
    bus_id: str = Field(min_length=1, max_length=120)
    points_world: list[tuple[float, float]] = Field(default_factory=list, max_length=256)
    color: str | None = Field(default=None, max_length=32)
    facing: str | None = Field(default=None, max_length=32)
    manhattan_um: float | None = None


class VisioInternalMacroInput(BaseModel):
    model_config = ConfigDict(extra="ignore")
    inst_name: str = Field(default="", max_length=512)
    master: str = Field(default="", max_length=256)
    kind: str = Field(default="macro", max_length=32)
    lx: float
    ly: float
    width: float = Field(gt=0, le=1_000_000)
    height: float = Field(gt=0, le=1_000_000)
    local_polygon: list[tuple[float, float]] | None = Field(default=None, max_length=128)


class TopVisioExportOptions(BaseModel):
    model_config = ConfigDict(extra="forbid")
    page_size: Literal["A3", "A4", "LETTER", "CUSTOM"] = "A3"
    orientation: Literal["landscape", "portrait"] = "landscape"
    scale_mode: Literal["paper_fit", "visio_mm", "visio_um"] = "paper_fit"
    include_buses: bool = True
    include_internal_macros: bool = True
    include_halo: bool = False
    include_top_pins: bool = True
    include_kpi_box: bool = True
    leaf_names_only: bool = True


class TopVisioParseRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    filename: str = Field(default="diagram.vsdx", min_length=1, max_length=260)
    content_base64: str = Field(min_length=16, max_length=36_000_000)
    page_index: int | None = Field(default=None, ge=0, le=200)
    die_shape_id: str | None = Field(default=None, max_length=64)
    scale_override_um_per_in: float | None = Field(default=None, gt=0, le=1_000_000)
    target_die_width_um: float | None = Field(default=None, gt=10, le=1_000_000)
    target_die_height_um: float | None = Field(default=None, gt=10, le=1_000_000)
    snap_grid_um: float = Field(default=0.0, ge=0.0, le=500.0)


# ---------------------------------------------------------------------------
# Geometry & Color Utilities (Parity with topFloorplan.ts)
# ---------------------------------------------------------------------------

def oriented_size(width: float, height: float, orient: str) -> tuple[float, float]:
    if orient in ("E", "W", "FE", "FW"):
        return (height, width)
    return (width, height)


def transform_local_to_world(
    u: float,
    v: float,
    width: float,
    height: float,
    orient: str,
    llx: float,
    lly: float,
) -> tuple[float, float]:
    if orient == "S":
        return (llx + width - u, lly + height - v)
    if orient == "FN":
        return (llx + width - u, lly + v)
    if orient == "FS":
        return (llx + u, lly + height - v)
    if orient == "W":
        return (llx + height - v, lly + u)
    if orient == "E":
        return (llx + v, lly + width - u)
    if orient == "FW":
        return (llx + v, lly + u)
    if orient == "FE":
        return (llx + height - v, lly + width - u)
    return (llx + u, lly + v)


def transform_world_to_local(
    wx: float,
    wy: float,
    width: float,
    height: float,
    orient: str,
    llx: float,
    lly: float,
) -> tuple[float, float]:
    dx = wx - llx
    dy = wy - lly
    if orient == "S":
        return (width - dx, height - dy)
    if orient == "FN":
        return (width - dx, dy)
    if orient == "FS":
        return (dx, height - dy)
    if orient == "W":
        return (dy, height - dx)
    if orient == "E":
        return (width - dy, dx)
    if orient == "FW":
        return (dy, dx)
    if orient == "FE":
        return (width - dy, height - dx)
    return (dx, dy)


def _orient_matrix(orient: str) -> tuple[tuple[int, int], tuple[int, int]]:
    """2x2 linear part of DEF orientation mapping local (u, v) -> world."""
    table: dict[str, tuple[tuple[int, int], tuple[int, int]]] = {
        "N": ((1, 0), (0, 1)),
        "S": ((-1, 0), (0, -1)),
        "FN": ((-1, 0), (0, 1)),
        "FS": ((1, 0), (0, -1)),
        "W": ((0, -1), (1, 0)),
        "E": ((0, 1), (-1, 0)),
        "FW": ((0, 1), (1, 0)),
        "FE": ((0, -1), (-1, 0)),
    }
    return table.get(orient, ((1, 0), (0, 1)))


def _matrix_to_orient(mat: tuple[tuple[int, int], tuple[int, int]]) -> Orient:
    rev: dict[tuple[tuple[int, int], tuple[int, int]], Orient] = {
        ((1, 0), (0, 1)): "N",
        ((-1, 0), (0, -1)): "S",
        ((-1, 0), (0, 1)): "FN",
        ((1, 0), (0, -1)): "FS",
        ((0, -1), (1, 0)): "W",
        ((0, 1), (-1, 0)): "E",
        ((0, 1), (1, 0)): "FW",
        ((0, -1), (-1, 0)): "FE",
    }
    return rev.get(mat, "N")


def compose_orient_with_visio_xform(base_orient: str, angle_rad: float, flip_x: bool, flip_y: bool) -> Orient:
    """Compose an existing DEF orient with a Visio rotation (90 deg multiples) and flip."""
    q = round(angle_rad / (math.pi / 2.0)) % 4
    rot_mats = [
        ((1, 0), (0, 1)),     # 0
        ((0, -1), (1, 0)),    # 90 CCW
        ((-1, 0), (0, -1)),   # 180
        ((0, 1), (-1, 0)),    # 270 CCW / 90 CW
    ]
    r = rot_mats[q]
    fx = -1 if flip_x else 1
    fy = -1 if flip_y else 1
    # Visio applies local FlipX/FlipY then rotates by Angle: V = R * F
    v_mat = (
        (r[0][0] * fx, r[0][1] * fy),
        (r[1][0] * fx, r[1][1] * fy),
    )
    b = _orient_matrix(base_orient)
    c = (
        (v_mat[0][0] * b[0][0] + v_mat[0][1] * b[1][0], v_mat[0][0] * b[0][1] + v_mat[0][1] * b[1][1]),
        (v_mat[1][0] * b[0][0] + v_mat[1][1] * b[1][0], v_mat[1][0] * b[0][1] + v_mat[1][1] * b[1][1]),
    )
    return _matrix_to_orient(c)


def polygon_area(pts: list[tuple[float, float]]) -> float:
    n = len(pts)
    if n < 3:
        return 0.0
    acc = 0.0
    for i in range(n):
        x1, y1 = pts[i]
        x2, y2 = pts[(i + 1) % n]
        acc += x1 * y2 - x2 * y1
    return abs(acc) * 0.5


def simplify_polygon(pts: list[tuple[float, float]], eps: float = 1e-3) -> list[tuple[float, float]]:
    if not pts:
        return []
    dedup: list[tuple[float, float]] = []
    for x, y in pts:
        if not dedup or abs(x - dedup[-1][0]) > eps or abs(y - dedup[-1][1]) > eps:
            dedup.append((x, y))
    if len(dedup) > 1 and abs(dedup[0][0] - dedup[-1][0]) <= eps and abs(dedup[0][1] - dedup[-1][1]) <= eps:
        dedup.pop()
    if len(dedup) < 3:
        return dedup
    out: list[tuple[float, float]] = []
    n = len(dedup)
    for i in range(n):
        ax, ay = dedup[(i - 1) % n]
        bx, by = dedup[i]
        cx, cy = dedup[(i + 1) % n]
        # Skip collinear vertices
        cross = (bx - ax) * (cy - by) - (by - ay) * (cx - bx)
        seg1 = math.hypot(bx - ax, by - ay)
        seg2 = math.hypot(cx - bx, cy - by)
        if seg1 <= eps or seg2 <= eps:
            continue
        if abs(cross) / (seg1 * seg2) <= 1e-3:
            continue
        out.append((bx, by))
    return out if len(out) >= 3 else dedup


def is_axis_aligned_rectangle(pts: list[tuple[float, float]], tol: float = 0.5) -> bool:
    simp = simplify_polygon(pts, eps=max(1e-3, tol * 0.05))
    if len(simp) != 4:
        return False
    xs = [p[0] for p in simp]
    ys = [p[1] for p in simp]
    x0, x1 = min(xs), max(xs)
    y0, y1 = min(ys), max(ys)
    if x1 - x0 <= tol or y1 - y0 <= tol:
        return False
    for px, py in simp:
        on_x = abs(px - x0) <= tol or abs(px - x1) <= tol
        on_y = abs(py - y0) <= tol or abs(py - y1) <= tol
        if not (on_x and on_y):
            return False
    return True


def is_rectilinear_polygon(pts: list[tuple[float, float]], tol: float = 0.5) -> bool:
    simp = simplify_polygon(pts, eps=max(1e-3, tol * 0.05))
    n = len(simp)
    if n < 4 or n % 2 != 0:
        return False
    for i in range(n):
        x1, y1 = simp[i]
        x2, y2 = simp[(i + 1) % n]
        dx = abs(x2 - x1)
        dy = abs(y2 - y1)
        if dx > tol and dy > tol:
            return False
    return True


def snap_near_rectilinear(pts: list[tuple[float, float]], tol: float) -> list[tuple[float, float]]:
    """Snap near-horizontal/near-vertical edges within tolerance and simplify."""
    simp = simplify_polygon(pts, eps=max(1e-3, tol * 0.1))
    if len(simp) < 4:
        return simp
    snapped = list(simp)
    n = len(snapped)
    for i in range(n):
        x1, y1 = snapped[i]
        x2, y2 = snapped[(i + 1) % n]
        if abs(x2 - x1) <= tol and abs(y2 - y1) > tol:
            avg_x = round((x1 + x2) * 0.5, 2)
            snapped[i] = (avg_x, y1)
            snapped[(i + 1) % n] = (avg_x, y2)
        elif abs(y2 - y1) <= tol and abs(x2 - x1) > tol:
            avg_y = round((y1 + y2) * 0.5, 2)
            snapped[i] = (x1, avg_y)
            snapped[(i + 1) % n] = (x2, avg_y)
    return simplify_polygon(snapped, eps=max(1e-3, tol * 0.1))


def subblock_world_polygon(sb: dict[str, Any]) -> list[tuple[float, float]]:
    w = float(sb["width"])
    h = float(sb["height"])
    llx = float(sb["llx"])
    lly = float(sb["lly"])
    orient = str(sb.get("orient") or "N")
    poly = sb.get("polygon")
    if isinstance(poly, list) and len(poly) >= 3:
        return [
            transform_local_to_world(float(pt[0]), float(pt[1]), w, h, orient, llx, lly)
            for pt in poly
        ]
    ow, oh = oriented_size(w, h, orient)
    return [
        (llx, lly),
        (llx + ow, lly),
        (llx + ow, lly + oh),
        (llx, lly + oh),
    ]


def _normalize_hex_color(raw: str | None, fallback: str = "#3b82f6") -> str:
    if not raw:
        return fallback
    s = raw.strip()
    if re.fullmatch(r"#[0-9a-fA-F]{6}", s):
        return s.lower()
    if re.fullmatch(r"#[0-9a-fA-F]{3}", s):
        return f"#{s[1]*2}{s[2]*2}{s[3]*2}".lower()
    m = re.match(r"rgb\s*\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)", s, re.I)
    if m:
        r, g, b = (max(0, min(255, int(m.group(i)))) for i in (1, 2, 3))
        return f"#{r:02x}{g:02x}{b:02x}"
    return fallback


def _tint_hex_with_white(hex_color: str, mix: float = 0.82) -> str:
    """Blend a hex color toward white for clean Visio shape fills."""
    h = _normalize_hex_color(hex_color, "#3b82f6")
    r = int(h[1:3], 16)
    g = int(h[3:5], 16)
    b = int(h[5:7], 16)
    nr = round(r * (1.0 - mix) + 255.0 * mix)
    ng = round(g * (1.0 - mix) + 255.0 * mix)
    nb = round(b * (1.0 - mix) + 255.0 * mix)
    return f"#{nr:02x}{ng:02x}{nb:02x}"


def _leaf_inst_name(name: str) -> str:
    parts = [p for p in (name or "").split("/") if p]
    return parts[-1] if parts else (name or "")


def _compute_sb_util_pct(sb: dict[str, Any]) -> tuple[float | None, float | None]:
    poly = sb.get("polygon")
    w = float(sb.get("width") or 0)
    h = float(sb.get("height") or 0)
    box_area = w * h
    if isinstance(poly, list) and len(poly) >= 3:
        p_area = polygon_area([(float(p[0]), float(p[1])) for p in poly])
        gross = p_area if p_area > 0 else box_area
        area_factor = min(1.0, max(0.05, p_area / box_area)) if box_area > 0 and p_area > 0 else 1.0
    else:
        gross = max(0.0, box_area)
        area_factor = 1.0
    m = max(0.0, float(sb.get("core_margin_um") or 0.0))
    eff_w = max(0.0, w - 2.0 * m)
    eff_h = max(0.0, h - 2.0 * m)
    core = eff_w * eff_h * area_factor if m > 0 else gross
    std_a = max(0.0, float(sb.get("est_std_area_um2") or 0.0))
    mac_a = max(0.0, float(sb.get("est_macro_area_um2") or 0.0))
    tot_pct = ((std_a + mac_a) / core * 100.0) if core > 0 else None
    avail = core - mac_a
    if std_a == 0 and mac_a == 0:
        std_pct = 0.0 if core > 0 else None
    elif avail > 1e-3:
        std_pct = (std_a / avail) * 100.0
    elif std_a > 0 or mac_a > core:
        std_pct = 999.0
    else:
        std_pct = 0.0
    return (std_pct, tot_pct)


def _infer_protocol(name: str) -> TopBusProtocol:
    u = (name or "").upper()
    if "AXI" in u:
        return "AXI"
    if "AHB" in u:
        return "AHB"
    if "APB" in u:
        return "APB"
    if "CLK" in u or "CLOCK" in u:
        return "CLK"
    if "IRQ" in u or "INTR" in u or "INT_" in u:
        return "IRQ"
    if "CTRL" in u or "CFG" in u or "CSR" in u:
        return "CTRL"
    if "DATA" in u or "DMA" in u or "MEM" in u or "DDR" in u or "BUS" in u:
        return "DATA"
    return "OTHER"


def _assign_bus_colors(bus_links: list[dict[str, Any]]) -> dict[str, str]:
    order = sorted(
        enumerate(bus_links),
        key=lambda item: (-(int(item[1].get("bit_width") or 0)), item[0]),
    )
    slot_by_inst: dict[str, set[int]] = {}
    usage = [0] * len(TOP_BUS_PALETTE)
    out: dict[str, str] = {}
    for _, link in order:
        src = str(link.get("src_inst") or "")
        dst = str(link.get("dst_inst") or "")
        forbidden = slot_by_inst.get(src, set()) | slot_by_inst.get(dst, set())
        chosen = -1
        for lo, hi in ((0, 8), (8, len(TOP_BUS_PALETTE))):
            for s in range(lo, hi):
                if s not in forbidden and (chosen < 0 or usage[s] < usage[chosen]):
                    chosen = s
            if chosen >= 0:
                break
        if chosen < 0:
            chosen = min(range(len(TOP_BUS_PALETTE)), key=lambda s: usage[s])
        usage[chosen] += 1
        slot_by_inst.setdefault(src, set()).add(chosen)
        slot_by_inst.setdefault(dst, set()).add(chosen)
        out[str(link.get("id") or "")] = TOP_BUS_PALETTE[chosen]
    return out
