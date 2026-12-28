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

import base64
import datetime as _dt
import io
import json
import math
import posixpath
import re
import threading
import xml.etree.ElementTree as ET
import zipfile
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass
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


# ---------------------------------------------------------------------------
# XML Helpers for VSDX Generation
# ---------------------------------------------------------------------------

def _v_el(tag: str, attrib: dict[str, str] | None = None, text: str | None = None) -> ET.Element:
    el = ET.Element(f"{{{VISIO_NS}}}{tag}", attrib or {})
    if text is not None:
        el.text = text
    return el


def _cell(parent: ET.Element, name: str, val: Any, *, unit: str | None = None, formula: str | None = None) -> ET.Element:
    attrs = {"N": name, "V": str(val)}
    if unit is not None:
        attrs["U"] = unit
    if formula is not None:
        attrs["F"] = formula
    return ET.SubElement(parent, f"{{{VISIO_NS}}}Cell", attrs)


def _user_section(parent: ET.Element, entries: dict[str, str | None]) -> None:
    non_empty = [(k, v) for k, v in entries.items() if v is not None and v != ""]
    if not non_empty:
        return
    sec = ET.SubElement(parent, f"{{{VISIO_NS}}}Section", {"N": "User"})
    for key, val in non_empty:
        row = ET.SubElement(sec, f"{{{VISIO_NS}}}Row", {"N": key})
        _cell(row, "Value", val, unit="STR")
        _cell(row, "Prompt", "", unit="STR")


def _prop_section(parent: ET.Element, props: list[tuple[str, str, str]]) -> None:
    """Attach Visio Shape Data (Property) rows visible in Visio's Shape Data pane."""
    if not props:
        return
    sec = ET.SubElement(parent, f"{{{VISIO_NS}}}Section", {"N": "Property"})
    for idx, (name, label, val) in enumerate(props):
        row = ET.SubElement(sec, f"{{{VISIO_NS}}}Row", {"N": name})
        _cell(row, "Value", val, unit="STR")
        _cell(row, "Label", label, unit="STR")
        _cell(row, "Type", "0")
        _cell(row, "SortKey", str(idx + 1), unit="STR")
        _cell(row, "Invisible", "0")
        _cell(row, "Ask", "0")


def _layer_mem(parent: ET.Element, layer_ix: int) -> None:
    sec = ET.SubElement(parent, f"{{{VISIO_NS}}}Section", {"N": "LayerMem"})
    row = ET.SubElement(sec, f"{{{VISIO_NS}}}Row")
    _cell(row, "LayerMember", str(layer_ix), unit="STR")


def _char_para_sections(
    parent: ET.Element,
    *,
    font_pt: float,
    color: str = "#0f172a",
    bold: bool = False,
    horiz_align: int = 1,  # 0=Left, 1=Center, 2=Right
    vert_align: int = 1,   # 0=Top, 1=Middle, 2=Bottom
) -> None:
    _cell(parent, "VerticalAlign", str(vert_align))
    csec = ET.SubElement(parent, f"{{{VISIO_NS}}}Section", {"N": "Character"})
    crow = ET.SubElement(csec, f"{{{VISIO_NS}}}Row", {"IX": "0"})
    _cell(crow, "Font", "1")
    _cell(crow, "Color", _normalize_hex_color(color, "#0f172a"))
    _cell(crow, "Style", "17" if bold else "0")
    _cell(crow, "Size", f"{font_pt / PT_PER_INCH:.6f}", unit="PT")

    psec = ET.SubElement(parent, f"{{{VISIO_NS}}}Section", {"N": "Paragraph"})
    prow = ET.SubElement(psec, f"{{{VISIO_NS}}}Row", {"IX": "0"})
    _cell(prow, "HorzAlign", str(horiz_align))


def _rel_polygon_geometry(
    parent: ET.Element,
    rel_pts: list[tuple[float, float]],
    *,
    no_fill: bool = False,
    no_line: bool = False,
) -> None:
    sec = ET.SubElement(parent, f"{{{VISIO_NS}}}Section", {"N": "Geometry", "IX": "0"})
    _cell(sec, "NoFill", "1" if no_fill else "0")
    _cell(sec, "NoLine", "1" if no_line else "0")
    _cell(sec, "NoShow", "0")
    _cell(sec, "NoSnap", "0")
    if not rel_pts:
        return
    r1 = ET.SubElement(sec, f"{{{VISIO_NS}}}Row", {"T": "RelMoveTo", "IX": "1"})
    _cell(r1, "X", f"{rel_pts[0][0]:.6f}")
    _cell(r1, "Y", f"{rel_pts[0][1]:.6f}")
    closed = list(rel_pts[1:]) + [rel_pts[0]]
    for ix, (rx, ry) in enumerate(closed, start=2):
        row = ET.SubElement(sec, f"{{{VISIO_NS}}}Row", {"T": "RelLineTo", "IX": str(ix)})
        _cell(row, "X", f"{rx:.6f}")
        _cell(row, "Y", f"{ry:.6f}")


def _cardinal_connection_points(parent: ET.Element) -> None:
    sec = ET.SubElement(parent, f"{{{VISIO_NS}}}Section", {"N": "Connection"})
    pts = [
        ("Left", "Width*0", "Height*0.5", "0", "0.5"),
        ("Right", "Width*1", "Height*0.5", "1", "0.5"),
        ("Bottom", "Width*0.5", "Height*0", "0.5", "0"),
        ("Top", "Width*0.5", "Height*1", "0.5", "1"),
    ]
    for ix, (name, fx, fy, vx, vy) in enumerate(pts):
        row = ET.SubElement(sec, f"{{{VISIO_NS}}}Row", {"T": "Connection", "IX": str(ix), "N": name})
        _cell(row, "X", vx, formula=fx)
        _cell(row, "Y", vy, formula=fy)
        _cell(row, "DirX", "0")
        _cell(row, "DirY", "0")
        _cell(row, "Type", "0")


def _pick_nice_um_per_mm(raw_um_per_mm: float) -> float:
    """Choose a clean human-friendly metric scale step (1 mm = N um)."""
    if raw_um_per_mm <= 0:
        return 10.0
    exp = math.floor(math.log10(raw_um_per_mm))
    base = 10.0 ** exp
    for mult in (1.0, 2.0, 2.5, 5.0, 10.0):
        cand = mult * base
        if cand >= raw_um_per_mm * 0.9999:
            return cand
    return 10.0 * base


def _pick_nice_ratio(raw_ratio: float) -> float:
    if raw_ratio <= 0:
        return 1.0
    exp = math.floor(math.log10(raw_ratio))
    base = 10.0 ** exp
    for mult in (1.0, 2.0, 2.5, 5.0, 10.0):
        cand = mult * base
        if cand >= raw_ratio * 0.9999:
            return cand
    return 10.0 * base


def _xml_bytes(root: ET.Element, *, default_ns: str | None = None, ns_prefixes: dict[str, str] | None = None) -> bytes:
    with _XML_SER_LOCK:
        if default_ns:
            ET.register_namespace("", default_ns)
        for pfx, uri in (ns_prefixes or {}).items():
            ET.register_namespace(pfx, uri)
        body = ET.tostring(root, encoding="unicode")
    return f'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n{body}'.encode("utf-8")


# ---------------------------------------------------------------------------
# Export: TOP Floorplan Plan -> Visio .vsdx
# ---------------------------------------------------------------------------

def export_top_plan_to_vsdx(
    plan: dict[str, Any],
    *,
    options: TopVisioExportOptions | None = None,
    routed_buses: list[dict[str, Any]] | None = None,
    internal_macros: dict[str, list[dict[str, Any]]] | None = None,
) -> tuple[bytes, str]:
    """Generate a native Microsoft Visio `.vsdx` binary from a TOP Floorplan plan."""
    opts = options or TopVisioExportOptions()
    title = str(plan.get("title") or "TOP_Floorplan").strip() or "TOP_Floorplan"
    note = str(plan.get("note") or "")
    die_w = max(10.0, float(plan.get("die_width_um") or 3000.0))
    die_h = max(10.0, float(plan.get("die_height_um") or 2400.0))
    target_util = float(plan.get("target_util_pct") or 70.0)
    raw_die_poly = plan.get("die_polygon")
    die_poly: list[tuple[float, float]] | None = None
    if isinstance(raw_die_poly, list) and len(raw_die_poly) >= 3:
        die_poly = [(float(p[0]), float(p[1])) for p in raw_die_poly]

    subblocks: list[dict[str, Any]] = list(plan.get("subblocks") or [])
    bus_links: list[dict[str, Any]] = list(plan.get("bus_links") or [])
    top_pins: list[dict[str, Any]] = list(plan.get("top_pins") or [])

    # Paper physical size in inches
    base_w_in, base_h_in = PAGE_SIZES_IN.get(opts.page_size, PAGE_SIZES_IN["A3"])
    if opts.orientation == "portrait":
        paper_w_in, paper_h_in = min(base_w_in, base_h_in), max(base_w_in, base_h_in)
    else:
        paper_w_in, paper_h_in = max(base_w_in, base_h_in), min(base_w_in, base_h_in)

    # Reserve margins and optional right-hand KPI panel (in paper inches)
    margin_in = 0.55
    header_in = 0.62 if opts.include_kpi_box else 0.35
    sidebar_w_in = 3.15 if opts.include_kpi_box else 0.0
    sidebar_gap_in = 0.35 if opts.include_kpi_box else 0.0

    if opts.page_size == "CUSTOM":
        # Choose neat physical canvas around 14 in on long side matching Die aspect ratio
        aspect = die_w / die_h
        if aspect >= 1.0:
            avail_w_in = 13.0
            avail_h_in = max(5.0, min(13.0, avail_w_in / aspect))
        else:
            avail_h_in = 10.0
            avail_w_in = max(5.0, min(14.0, avail_h_in * aspect))
        paper_w_in = avail_w_in + 2.0 * margin_in + sidebar_w_in + sidebar_gap_in
        paper_h_in = avail_h_in + 2.0 * margin_in + header_in
    else:
        avail_w_in = max(2.0, paper_w_in - 2.0 * margin_in - sidebar_w_in - sidebar_gap_in)
        avail_h_in = max(2.0, paper_h_in - 2.0 * margin_in - header_in)

    # Compute Visio PageScale / DrawingScale / drawing coordinates
    # Coordinate mapping: world_um -> drawing_in = origin_in + world_um / um_per_drawing_in
    avail_w_mm = avail_w_in * MM_PER_INCH
    avail_h_mm = avail_h_in * MM_PER_INCH

    if opts.scale_mode == "visio_mm":
        # 1 drawing mm = 1000 um (real silicon mm); PageScale enlarged so Die fits on paper
        die_w_mm = die_w / 1000.0
        die_h_mm = die_h / 1000.0
        max_mag = min(avail_w_mm / max(die_w_mm, 1e-6), avail_h_mm / max(die_h_mm, 1e-6))
        # Choose a clean magnification <= max_mag
        if max_mag >= 1.0:
            mag = 1.0
            for step in (1, 2, 5, 10, 20, 25, 40, 50, 75, 100, 150, 200, 250, 500, 1000):
                if step <= max_mag * 1.0001:
                    mag = float(step)
        else:
            mag = 1.0 / _pick_nice_ratio(1.0 / max(max_mag, 1e-6))
        page_scale_in = (mag / MM_PER_INCH)
        drawing_scale_in = (1.0 / MM_PER_INCH)
        drawing_unit = "MM"
        drawing_scale_type = "2"  # Metric
        um_per_drawing_in = 1000.0 * MM_PER_INCH  # 25400 um per drawing inch (= 1000 um/mm)
        draw_to_paper = page_scale_in / drawing_scale_in  # = mag
        page_w_draw = paper_w_in / draw_to_paper
        page_h_draw = paper_h_in / draw_to_paper
        scale_label = f"Visio 실제 mm 축척 ({mag:g}:1 · 1 mm = 1,000 µm)"
    elif opts.scale_mode == "visio_um":
        # 1 drawing mm = 1 um (architectural metric scale 1:K so Visio Size/Position shows exact um!)
        raw_k = max(die_w / max(avail_w_mm, 1e-6), die_h / max(avail_h_mm, 1e-6))
        k_ratio = _pick_nice_um_per_mm(raw_k)
        page_scale_in = 1.0 / MM_PER_INCH
        drawing_scale_in = k_ratio / MM_PER_INCH
        drawing_unit = "MM"
        drawing_scale_type = "2"
        um_per_drawing_in = MM_PER_INCH  # 25.4 um per drawing inch (= 1 um/mm)
        draw_to_paper = page_scale_in / drawing_scale_in  # = 1 / k_ratio
        page_w_draw = paper_w_in / draw_to_paper
        page_h_draw = paper_h_in / draw_to_paper
        scale_label = f"Visio 1 mm = 1 µm (1:{k_ratio:g})"
    else:
        # paper_fit: 1:1 physical inches/mm (universally compatible across Visio, LibreOffice, draw.io)
        raw_um_per_mm = max(die_w / max(avail_w_mm, 1e-6), die_h / max(avail_h_mm, 1e-6))
        um_per_mm = _pick_nice_um_per_mm(raw_um_per_mm)
        page_scale_in = 1.0
        drawing_scale_in = 1.0
        drawing_unit = "MM"
        drawing_scale_type = "0"
        um_per_drawing_in = um_per_mm * MM_PER_INCH
        draw_to_paper = 1.0
        page_w_draw = paper_w_in
        page_h_draw = paper_h_in
        scale_label = f"1:1 용지 맞춤 (1 mm = {um_per_mm:g} µm)"

    # Helper: convert paper inches -> drawing inches
    def paper_to_draw(v_in: float) -> float:
        return v_in / draw_to_paper

    margin_d = paper_to_draw(margin_in)
    header_d = paper_to_draw(header_in)
    sidebar_w_d = paper_to_draw(sidebar_w_in)
    sidebar_gap_d = paper_to_draw(sidebar_gap_in)
    avail_w_d = page_w_draw - 2.0 * margin_d - sidebar_w_d - sidebar_gap_d
    avail_h_d = page_h_draw - 2.0 * margin_d - header_d

    die_w_d = die_w / um_per_drawing_in
    die_h_d = die_h / um_per_drawing_in
    origin_x = margin_d + max(0.0, (avail_w_d - die_w_d) * 0.5)
    origin_y = margin_d + max(0.0, (avail_h_d - die_h_d) * 0.5)

    def to_vx(wx_um: float) -> float:
        return origin_x + wx_um / um_per_drawing_in

    def to_vy(wy_um: float) -> float:
        return origin_y + wy_um / um_per_drawing_in

    # Build PageContents shapes & connects
    page_contents = ET.Element(f"{{{VISIO_NS}}}PageContents")
    page_contents.set("{http://www.w3.org/XML/1998/namespace}space", "preserve")
    shapes_el = ET.SubElement(page_contents, f"{{{VISIO_NS}}}Shapes")
    connects_list: list[tuple[int, str, int, int, str, int]] = []

    next_shape_id = 1

    def alloc_id() -> int:
        nonlocal next_shape_id
        sid = next_shape_id
        next_shape_id += 1
        return sid

    # 1. Die Boundary Shape
    die_shape_id = alloc_id()
    die_sh = ET.SubElement(shapes_el, f"{{{VISIO_NS}}}Shape", {
        "ID": str(die_shape_id),
        "NameU": "DieBoundary",
        "Name": "Die Boundary",
        "Type": "Shape",
        "LineStyle": "1",
        "FillStyle": "1",
        "TextStyle": "1",
    })
    _cell(die_sh, "PinX", f"{origin_x + die_w_d * 0.5:.6f}")
    _cell(die_sh, "PinY", f"{origin_y + die_h_d * 0.5:.6f}")
    _cell(die_sh, "Width", f"{die_w_d:.6f}")
    _cell(die_sh, "Height", f"{die_h_d:.6f}")
    _cell(die_sh, "LocPinX", f"{die_w_d * 0.5:.6f}", formula="Width*0.5")
    _cell(die_sh, "LocPinY", f"{die_h_d * 0.5:.6f}", formula="Height*0.5")
    _cell(die_sh, "Angle", "0")
    _cell(die_sh, "FlipX", "0")
    _cell(die_sh, "FlipY", "0")
    _cell(die_sh, "FillForegnd", "#f8fafc")
    _cell(die_sh, "FillBkgnd", "#ffffff")
    _cell(die_sh, "FillPattern", "1")
    _cell(die_sh, "LineColor", "#0f172a")
    _cell(die_sh, "LineWeight", f"{1.5 / PT_PER_INCH:.6f}", unit="PT")
    _cell(die_sh, "LinePattern", "1")
    _cell(die_sh, "Rounding", "0")
    _layer_mem(die_sh, LAYER_DIE)
    _user_section(die_sh, {
        "da_role": "die",
        "da_die_width_um": f"{die_w:.2f}",
        "da_die_height_um": f"{die_h:.2f}",
    })
    _prop_section(die_sh, [
        ("Role", "Role", "Die Boundary"),
        ("WidthUm", "Die Width (um)", f"{die_w:.1f}"),
        ("HeightUm", "Die Height (um)", f"{die_h:.1f}"),
        ("AreaMm2", "Die Area (mm2)", f"{(die_w * die_h) / 1e6:.3f}"),
    ])
    if die_poly and not is_axis_aligned_rectangle(die_poly, tol=0.5):
        rel_die = [
            (max(0.0, min(1.0, px / die_w)), max(0.0, min(1.0, py / die_h)))
            for px, py in die_poly
        ]
    else:
        rel_die = [(0.0, 0.0), (1.0, 0.0), (1.0, 1.0), (0.0, 1.0)]
    _rel_polygon_geometry(die_sh, rel_die)
    _cardinal_connection_points(die_sh)

    # 2. Optional Halo Outlines (drawn behind subblocks)
    if opts.include_halo:
        for sb in subblocks:
            halo = sb.get("halo_um") or [0, 0, 0, 0]
            if not isinstance(halo, (list, tuple)) or len(halo) < 4:
                continue
            hl, hb, hr, ht = (max(0.0, float(halo[i])) for i in range(4))
            if hl <= 0 and hb <= 0 and hr <= 0 and ht <= 0:
                continue
            wpoly = subblock_world_polygon(sb)
            wx0 = min(p[0] for p in wpoly) - hl
            wy0 = min(p[1] for p in wpoly) - hb
            wx1 = max(p[0] for p in wpoly) + hr
            wy1 = max(p[1] for p in wpoly) + ht
            hw_d = (wx1 - wx0) / um_per_drawing_in
            hh_d = (wy1 - wy0) / um_per_drawing_in
            hsh = ET.SubElement(shapes_el, f"{{{VISIO_NS}}}Shape", {
                "ID": str(alloc_id()),
                "NameU": f"Halo_{sb.get('inst_name', '')[:40]}",
                "Type": "Shape",
                "LineStyle": "1",
                "FillStyle": "1",
                "TextStyle": "1",
            })
            _cell(hsh, "PinX", f"{to_vx((wx0 + wx1) * 0.5):.6f}")
            _cell(hsh, "PinY", f"{to_vy((wy0 + wy1) * 0.5):.6f}")
            _cell(hsh, "Width", f"{hw_d:.6f}")
            _cell(hsh, "Height", f"{hh_d:.6f}")
            _cell(hsh, "LocPinX", f"{hw_d * 0.5:.6f}", formula="Width*0.5")
            _cell(hsh, "LocPinY", f"{hh_d * 0.5:.6f}", formula="Height*0.5")
            _cell(hsh, "Angle", "0")
            _cell(hsh, "FillPattern", "0")
            _cell(hsh, "LineColor", "#d97706")
            _cell(hsh, "LineWeight", f"{0.75 / PT_PER_INCH:.6f}", unit="PT")
            _cell(hsh, "LinePattern", "2")
            _layer_mem(hsh, LAYER_HALO)
            _user_section(hsh, {"da_role": "halo", "da_parent_inst": str(sb.get("inst_name") or "")})
            _rel_polygon_geometry(hsh, [(0.0, 0.0), (1.0, 0.0), (1.0, 1.0), (0.0, 1.0)], no_fill=True)

    # 3. Sub-blocks & Fixed Macros
    shape_id_by_inst: dict[str, int] = {TOP_IO_INST: die_shape_id}
    sb_world_center_by_inst: dict[str, tuple[float, float]] = {}
    sb_world_bbox_by_inst: dict[str, tuple[float, float, float, float]] = {}

    for idx, sb in enumerate(subblocks):
        inst_name = str(sb.get("inst_name") or f"u_blk_{idx + 1}")
        master = str(sb.get("master") or inst_name)
        kind = "macro" if sb.get("kind") in ("macro", "ip") else "subblock"
        mode = "real_db" if sb.get("mode") == "real_db" else "blackbox"
        orient = str(sb.get("orient") or "N")
        color = _normalize_hex_color(
            sb.get("color"),
            "#64748b" if kind == "macro" else TOP_SUBBLOCK_PALETTE[idx % len(TOP_SUBBLOCK_PALETTE)],
        )
        fill_color = _tint_hex_with_white(color, 0.80 if kind == "subblock" else 0.72)
        line_color = color if kind == "subblock" else "#334155"

        wpoly = subblock_world_polygon(sb)
        wx0 = min(p[0] for p in wpoly)
        wy0 = min(p[1] for p in wpoly)
        wx1 = max(p[0] for p in wpoly)
        wy1 = max(p[1] for p in wpoly)
        ow = max(1.0, wx1 - wx0)
        oh = max(1.0, wy1 - wy0)
        sb_world_bbox_by_inst[inst_name] = (wx0, wy0, wx1, wy1)
        sb_world_center_by_inst[inst_name] = ((wx0 + wx1) * 0.5, (wy0 + wy1) * 0.5)

        sw_d = ow / um_per_drawing_in
        sh_d = oh / um_per_drawing_in
        sid = alloc_id()
        shape_id_by_inst[inst_name] = sid

        sh = ET.SubElement(shapes_el, f"{{{VISIO_NS}}}Shape", {
            "ID": str(sid),
            "NameU": f"Block_{sid}",
            "Name": _leaf_inst_name(inst_name) if opts.leaf_names_only else inst_name,
            "Type": "Shape",
            "LineStyle": "1",
            "FillStyle": "1",
            "TextStyle": "1",
        })
        _cell(sh, "PinX", f"{to_vx((wx0 + wx1) * 0.5):.6f}")
        _cell(sh, "PinY", f"{to_vy((wy0 + wy1) * 0.5):.6f}")
        _cell(sh, "Width", f"{sw_d:.6f}")
        _cell(sh, "Height", f"{sh_d:.6f}")
        _cell(sh, "LocPinX", f"{sw_d * 0.5:.6f}", formula="Width*0.5")
        _cell(sh, "LocPinY", f"{sh_d * 0.5:.6f}", formula="Height*0.5")
        _cell(sh, "Angle", "0")
        _cell(sh, "FlipX", "0")
        _cell(sh, "FlipY", "0")
        _cell(sh, "FillForegnd", fill_color)
        _cell(sh, "FillBkgnd", "#ffffff")
        _cell(sh, "FillPattern", "1")
        _cell(sh, "LineColor", line_color)
        _cell(sh, "LineWeight", f"{(1.25 if kind == 'subblock' else 1.0) / PT_PER_INCH:.6f}", unit="PT")
        _cell(sh, "LinePattern", "2" if (kind == "subblock" and mode == "blackbox") else "1")
        _cell(sh, "Rounding", "0")
        if sb.get("locked"):
            _cell(sh, "LockMoveX", "1")
            _cell(sh, "LockMoveY", "1")

        # Scale font gently to physical paper size of this box
        box_paper_min_in = min(sw_d, sh_d) * draw_to_paper
        font_pt = max(6.0, min(11.0, box_paper_min_in * 7.5))
        _char_para_sections(sh, font_pt=font_pt, color="#0f172a", bold=False, horiz_align=1, vert_align=1)
        _layer_mem(sh, LAYER_MACROS if kind == "macro" else LAYER_SUBBLOCKS)

        std_util, _ = _compute_sb_util_pct(sb)
        halo_vals = sb.get("halo_um") or [0, 0, 0, 0]
        halo_str = ",".join(f"{float(halo_vals[i]):.2f}" for i in range(4)) if len(halo_vals) >= 4 else "0,0,0,0"
        custom_pins = sb.get("custom_pins") or []
        _user_section(sh, {
            "da_role": "macro" if kind == "macro" else "subblock",
            "da_id": str(sb.get("id") or inst_name),
            "da_inst_name": inst_name,
            "da_master": master,
            "da_kind": kind,
            "da_mode": mode,
            "da_orient": orient,
            "da_color": color,
            "da_locked": "1" if sb.get("locked") else "0",
            "da_halo_um": halo_str,
            "da_core_margin_um": f"{float(sb.get('core_margin_um') or 0.0):.2f}",
            "da_bound_block_id": str(sb["bound_block_id"]) if sb.get("bound_block_id") else None,
            "da_bound_block_name": str(sb["bound_block_name"]) if sb.get("bound_block_name") else None,
            "da_bound_fp_version_id": str(sb["bound_fp_version_id"]) if sb.get("bound_fp_version_id") else None,
            "da_bound_fp_ver": str(sb["bound_fp_ver"]) if sb.get("bound_fp_ver") else None,
            "da_bound_area_upload_id": str(sb["bound_area_upload_id"]) if sb.get("bound_area_upload_id") else None,
            "da_orig_db_width": f"{float(sb['orig_db_width']):.2f}" if sb.get("orig_db_width") else None,
            "da_orig_db_height": f"{float(sb['orig_db_height']):.2f}" if sb.get("orig_db_height") else None,
            "da_est_std_area_um2": f"{float(sb.get('est_std_area_um2') or 0.0):.2f}",
            "da_est_macro_area_um2": f"{float(sb.get('est_macro_area_um2') or 0.0):.2f}",
            "da_area_source": str(sb.get("area_source") or "manual"),
            "da_target_util_pct": f"{float(sb['target_util_pct']):.1f}" if sb.get("target_util_pct") is not None else None,
            "da_note": str(sb.get("note") or "") or None,
            "da_custom_pins_json": json.dumps(custom_pins, ensure_ascii=False) if custom_pins else None,
            "da_exported_bbox_um": f"{wx0:.2f},{wy0:.2f},{wx1:.2f},{wy1:.2f}",
        })
        _prop_section(sh, [
            ("InstName", "Instance Name", inst_name),
            ("Master", "Master", master),
            ("Kind", "Kind", kind),
            ("Mode", "Mode", mode),
            ("Orient", "Orientation", orient),
            ("SizeUm", "Size (um)", f"{float(sb['width']):.1f} x {float(sb['height']):.1f}"),
            ("StdUtilPct", "Std Util (%)", f"{std_util:.1f}%" if std_util is not None and std_util < 999 else ("OVERFLOW" if std_util is not None else "-")),
            ("BoundFpVer", "Bound FP Ver", str(sb.get("bound_fp_ver") or "")),
            ("Note", "Note", str(sb.get("note") or "")),
        ])

        rel_pts = [
            (max(0.0, min(1.0, (px - wx0) / ow)), max(0.0, min(1.0, (py - wy0) / oh)))
            for px, py in wpoly
        ]
        _rel_polygon_geometry(sh, rel_pts)
        _cardinal_connection_points(sh)

        # Readable multi-line label inside shape
        disp_name = _leaf_inst_name(inst_name) if opts.leaf_names_only else inst_name
        dim_line = f"{float(sb['width']):.0f}×{float(sb['height']):.0f} µm"
        if kind == "subblock" and std_util is not None and (float(sb.get("est_std_area_um2") or 0) > 0 or float(sb.get("est_macro_area_um2") or 0) > 0):
            util_tag = f"Util {std_util:.0f}%" if std_util < 999 else "Util >100%"
            mode_tag = "DB" if mode == "real_db" else "BB"
            label_text = f"{disp_name}\n{dim_line} · {util_tag} [{mode_tag}]"
        else:
            tag = "MACRO" if kind == "macro" else ("DB" if mode == "real_db" else "BB")
            label_text = f"{disp_name}\n{dim_line} [{tag}]"
        txt = ET.SubElement(sh, f"{{{VISIO_NS}}}Text")
        txt.text = label_text

        # 3b. Optional Real DB Internal Macros
        if opts.include_internal_macros and internal_macros and inst_name in internal_macros:
            w_sb = float(sb["width"])
            h_sb = float(sb["height"])
            llx_sb = float(sb["llx"])
            lly_sb = float(sb["lly"])
            for im in internal_macros[inst_name][:320]:
                lpoly = im.get("local_polygon")
                if isinstance(lpoly, list) and len(lpoly) >= 3:
                    im_world = [
                        transform_local_to_world(float(p[0]), float(p[1]), w_sb, h_sb, orient, llx_sb, lly_sb)
                        for p in lpoly
                    ]
                else:
                    lx = float(im.get("lx") or 0.0)
                    ly = float(im.get("ly") or 0.0)
                    iw = float(im.get("width") or 1.0)
                    ih = float(im.get("height") or 1.0)
                    im_world = [
                        transform_local_to_world(u, v, w_sb, h_sb, orient, llx_sb, lly_sb)
                        for u, v in ((lx, ly), (lx + iw, ly), (lx + iw, ly + ih), (lx, ly + ih))
                    ]
                ix0 = min(p[0] for p in im_world)
                iy0 = min(p[1] for p in im_world)
                ix1 = max(p[0] for p in im_world)
                iy1 = max(p[1] for p in im_world)
                iow = max(0.5, ix1 - ix0)
                ioh = max(0.5, iy1 - iy0)
                ish = ET.SubElement(shapes_el, f"{{{VISIO_NS}}}Shape", {
                    "ID": str(alloc_id()),
                    "NameU": f"IntMacro_{sid}",
                    "Type": "Shape",
                    "LineStyle": "1",
                    "FillStyle": "1",
                    "TextStyle": "1",
                })
                iw_d = iow / um_per_drawing_in
                ih_d = ioh / um_per_drawing_in
                _cell(ish, "PinX", f"{to_vx((ix0 + ix1) * 0.5):.6f}")
                _cell(ish, "PinY", f"{to_vy((iy0 + iy1) * 0.5):.6f}")
                _cell(ish, "Width", f"{iw_d:.6f}")
                _cell(ish, "Height", f"{ih_d:.6f}")
                _cell(ish, "LocPinX", f"{iw_d * 0.5:.6f}", formula="Width*0.5")
                _cell(ish, "LocPinY", f"{ih_d * 0.5:.6f}", formula="Height*0.5")
                _cell(ish, "Angle", "0")
                _cell(ish, "FillForegnd", "#cbd5e1")
                _cell(ish, "FillPattern", "1")
                _cell(ish, "LineColor", "#64748b")
                _cell(ish, "LineWeight", f"{0.45 / PT_PER_INCH:.6f}", unit="PT")
                _cell(ish, "LinePattern", "1")
                _layer_mem(ish, LAYER_INTERNAL_MACROS)
                _user_section(ish, {
                    "da_role": "internal_macro",
                    "da_parent_inst": inst_name,
                    "da_inst_name": str(im.get("inst_name") or ""),
                })
                irel = [
                    (max(0.0, min(1.0, (px - ix0) / iow)), max(0.0, min(1.0, (py - iy0) / ioh)))
                    for px, py in im_world
                ]
                _rel_polygon_geometry(ish, irel)

    # 4. TOP IO Pins
    if opts.include_top_pins and top_pins:
        pin_size_d = paper_to_draw(0.08)
        for pidx, pin in enumerate(top_pins[:1000]):
            px = float(pin.get("x") or 0.0)
            py = float(pin.get("y") or 0.0)
            pname = str(pin.get("name") or f"PIN_{pidx + 1}")
            psh = ET.SubElement(shapes_el, f"{{{VISIO_NS}}}Shape", {
                "ID": str(alloc_id()),
                "NameU": f"TopPin_{pidx + 1}",
                "Type": "Shape",
                "LineStyle": "1",
                "FillStyle": "1",
                "TextStyle": "1",
            })
            _cell(psh, "PinX", f"{to_vx(px):.6f}")
            _cell(psh, "PinY", f"{to_vy(py):.6f}")
            _cell(psh, "Width", f"{pin_size_d:.6f}")
            _cell(psh, "Height", f"{pin_size_d:.6f}")
            _cell(psh, "LocPinX", f"{pin_size_d * 0.5:.6f}", formula="Width*0.5")
            _cell(psh, "LocPinY", f"{pin_size_d * 0.5:.6f}", formula="Height*0.5")
            _cell(psh, "Angle", "0")
            _cell(psh, "FillForegnd", "#0f766e")
            _cell(psh, "FillPattern", "1")
            _cell(psh, "LineColor", "#134e4a")
            _cell(psh, "LineWeight", f"{0.5 / PT_PER_INCH:.6f}", unit="PT")
            _layer_mem(psh, LAYER_TOP_PINS)
            _user_section(psh, {
                "da_role": "top_pin",
                "da_pin_name": pname,
                "da_pin_layer": str(pin.get("layer") or ""),
                "da_pin_side": str(pin.get("side") or ""),
                "da_pin_direction": str(pin.get("direction") or ""),
            })
            _rel_polygon_geometry(psh, [(0.5, 0.0), (1.0, 0.5), (0.5, 1.0), (0.0, 0.5)])

    # Pads: plain boxes at their real size
    for pad in list(plan.get("pads") or []):
        pw_d = float(pad["width"]) / um_per_drawing_in
        ph_d = float(pad["height"]) / um_per_drawing_in
        pad_sh = ET.SubElement(shapes_el, f"{{{VISIO_NS}}}Shape", {
            "ID": str(alloc_id()),
            "NameU": f"Pad_{pad['id']}",
            "Type": "Shape",
            "LineStyle": "1",
            "FillStyle": "1",
            "TextStyle": "1",
        })
        _cell(pad_sh, "PinX", f"{to_vx(float(pad['llx']) + float(pad['width']) * 0.5):.6f}")
        _cell(pad_sh, "PinY", f"{to_vy(float(pad['lly']) + float(pad['height']) * 0.5):.6f}")
        _cell(pad_sh, "Width", f"{pw_d:.6f}")
        _cell(pad_sh, "Height", f"{ph_d:.6f}")
        _cell(pad_sh, "LocPinX", f"{pw_d * 0.5:.6f}", formula="Width*0.5")
        _cell(pad_sh, "LocPinY", f"{ph_d * 0.5:.6f}", formula="Height*0.5")
        _cell(pad_sh, "FillForegnd", "#fde68a")
        _cell(pad_sh, "FillPattern", "1")
        _cell(pad_sh, "LineColor", "#b45309")
        _cell(pad_sh, "LineWeight", f"{0.35 / PT_PER_INCH:.6f}", unit="PT")
        _layer_mem(pad_sh, LAYER_PADS)
        _user_section(pad_sh, {"da_role": "pad", "da_id": str(pad["id"]), "da_pad_name": str(pad["name"])})
        _rel_polygon_geometry(pad_sh, [(0.0, 0.0), (1.0, 0.0), (1.0, 1.0), (0.0, 1.0)])

    # 5. Bus Connectors (1-D Visio connectors with routed waypoints + <Connects> gluing)
    if opts.include_buses and bus_links:
        routed_by_id: dict[str, dict[str, Any]] = {
            str(rb.get("bus_id") or ""): rb for rb in (routed_buses or []) if rb.get("bus_id")
        }
        auto_bus_colors = _assign_bus_colors(bus_links)

        for bidx, link in enumerate(bus_links):
            bus_id = str(link.get("id") or f"bus_{bidx + 1}")
            bus_name = str(link.get("bus_name") or bus_id)
            proto = str(link.get("protocol") or "OTHER").upper()
            src_inst = str(link.get("src_inst") or "")
            dst_inst = str(link.get("dst_inst") or "")
            bits = max(1, int(link.get("bit_width") or 32))
            rb = routed_by_id.get(bus_id)
            color = _normalize_hex_color(
                (rb.get("color") if rb else None) or auto_bus_colors.get(bus_id) or link.get("color"),
                "#2563eb",
            )
            facing = str((rb.get("facing") if rb else None) or "aligned")

            pts_world: list[tuple[float, float]] = []
            if rb and isinstance(rb.get("points_world"), list) and len(rb["points_world"]) >= 2:
                pts_world = [(float(p[0]), float(p[1])) for p in rb["points_world"]]
            else:
                p_src = sb_world_center_by_inst.get(src_inst)
                p_dst = sb_world_center_by_inst.get(dst_inst)
                if src_inst == TOP_IO_INST and p_dst:
                    # Nearest Die boundary edge
                    d_edges = [
                        (p_dst[0], (0.0, p_dst[1])),
                        (die_w - p_dst[0], (die_w, p_dst[1])),
                        (p_dst[1], (p_dst[0], 0.0)),
                        (die_h - p_dst[1], (p_dst[0], die_h)),
                    ]
                    p_src = min(d_edges, key=lambda x: x[0])[1]
                elif dst_inst == TOP_IO_INST and p_src:
                    d_edges = [
                        (p_src[0], (0.0, p_src[1])),
                        (die_w - p_src[0], (die_w, p_src[1])),
                        (p_src[1], (p_src[0], 0.0)),
                        (die_h - p_src[1], (p_src[0], die_h)),
                    ]
                    p_dst = min(d_edges, key=lambda x: x[0])[1]
                if not p_src or not p_dst:
                    continue
                if abs(p_src[0] - p_dst[0]) > 1.0 and abs(p_src[1] - p_dst[1]) > 1.0:
                    mid_x = (p_src[0] + p_dst[0]) * 0.5
                    pts_world = [p_src, (mid_x, p_src[1]), (mid_x, p_dst[1]), p_dst]
                else:
                    pts_world = [p_src, p_dst]

            pts_v = [(to_vx(px), to_vy(py)) for px, py in pts_world]
            bx, by = pts_v[0]
            ex, ey = pts_v[-1]
            cid = alloc_id()
            csh = ET.SubElement(shapes_el, f"{{{VISIO_NS}}}Shape", {
                "ID": str(cid),
                "NameU": f"Bus_{cid}",
                "Name": bus_name,
                "Type": "Shape",
                "LineStyle": "2",
                "FillStyle": "2",
                "TextStyle": "2",
            })
            dx = ex - bx
            dy = ey - by
            _cell(csh, "PinX", f"{(bx + ex) * 0.5:.6f}")
            _cell(csh, "PinY", f"{(by + ey) * 0.5:.6f}")
            _cell(csh, "Width", f"{dx:.6f}")
            _cell(csh, "Height", f"{dy:.6f}")
            _cell(csh, "LocPinX", f"{dx * 0.5:.6f}", formula="Width*0.5")
            _cell(csh, "LocPinY", f"{dy * 0.5:.6f}", formula="Height*0.5")
            _cell(csh, "Angle", "0")
            _cell(csh, "FlipX", "0")
            _cell(csh, "FlipY", "0")
            _cell(csh, "BeginX", f"{bx:.6f}")
            _cell(csh, "BeginY", f"{by:.6f}")
            _cell(csh, "EndX", f"{ex:.6f}")
            _cell(csh, "EndY", f"{ey:.6f}")
            _cell(csh, "ObjType", "2")
            _cell(csh, "ShapeRouteStyle", "1")
            _cell(csh, "ConFixedCode", "6")
            _cell(csh, "FillPattern", "0")
            line_pt = max(0.75, min(3.2, 0.65 + math.log2(max(1, bits)) * 0.25))
            _cell(csh, "LineColor", color)
            _cell(csh, "LineWeight", f"{line_pt / PT_PER_INCH:.6f}", unit="PT")
            _cell(csh, "LinePattern", "2" if facing == "detour" else "1")
            _cell(csh, "EndArrow", "4")
            _cell(csh, "EndArrowSize", "1")
            _cell(csh, "TxtBkgnd", "#ffffff")
            _char_para_sections(csh, font_pt=6.5, color=color, bold=True, horiz_align=1, vert_align=1)
            _layer_mem(csh, LAYER_BUSES)

            src_xy = link.get("src_local_xy")
            dst_xy = link.get("dst_local_xy")
            _user_section(csh, {
                "da_role": "bus",
                "da_bus_id": bus_id,
                "da_bus_name": bus_name,
                "da_protocol": proto,
                "da_src_inst": src_inst,
                "da_dst_inst": dst_inst,
                "da_bit_width": str(bits),
                "da_source": str(link.get("source") or "manual"),
                "da_src_side": str(link.get("src_side") or "") or None,
                "da_dst_side": str(link.get("dst_side") or "") or None,
                "da_src_local_xy": f"{src_xy[0]:.2f},{src_xy[1]:.2f}" if isinstance(src_xy, (list, tuple)) and len(src_xy) >= 2 else None,
                "da_dst_local_xy": f"{dst_xy[0]:.2f},{dst_xy[1]:.2f}" if isinstance(dst_xy, (list, tuple)) and len(dst_xy) >= 2 else None,
                "da_color": color,
                "da_note": str(link.get("note") or "") or None,
            })
            _prop_section(csh, [
                ("BusName", "Bus Name", bus_name),
                ("Protocol", "Protocol", proto),
                ("BitWidth", "Bit Width", str(bits)),
                ("Source", "From", src_inst),
                ("Target", "To", dst_inst),
            ])

            gsec = ET.SubElement(csh, f"{{{VISIO_NS}}}Section", {"N": "Geometry", "IX": "0"})
            _cell(gsec, "NoFill", "1")
            _cell(gsec, "NoLine", "0")
            _cell(gsec, "NoShow", "0")
            _cell(gsec, "NoSnap", "0")
            m_row = ET.SubElement(gsec, f"{{{VISIO_NS}}}Row", {"T": "MoveTo", "IX": "1"})
            _cell(m_row, "X", "0")
            _cell(m_row, "Y", "0")
            for wix, (vx, vy) in enumerate(pts_v[1:], start=2):
                l_row = ET.SubElement(gsec, f"{{{VISIO_NS}}}Row", {"T": "LineTo", "IX": str(wix)})
                _cell(l_row, "X", f"{vx - bx:.6f}")
                _cell(l_row, "Y", f"{vy - by:.6f}")

            btxt = ET.SubElement(csh, f"{{{VISIO_NS}}}Text")
            btxt.text = f"{bus_name} ({bits}b)"

            if src_inst in shape_id_by_inst:
                connects_list.append((cid, "BeginX", 9, shape_id_by_inst[src_inst], "PinX", 3))
            if dst_inst in shape_id_by_inst:
                connects_list.append((cid, "EndX", 12, shape_id_by_inst[dst_inst], "PinX", 3))

    # 6. Title Header & Right-Side KPI Summary Box
    if opts.include_kpi_box:
        # Top Header Banner
        hdr_h_d = paper_to_draw(0.46)
        hdr_w_d = page_w_draw - 2.0 * margin_d
        hdr_sh = ET.SubElement(shapes_el, f"{{{VISIO_NS}}}Shape", {
            "ID": str(alloc_id()),
            "NameU": "TitleBanner",
            "Type": "Shape",
            "LineStyle": "1",
            "FillStyle": "1",
            "TextStyle": "1",
        })
        _cell(hdr_sh, "PinX", f"{margin_d + hdr_w_d * 0.5:.6f}")
        _cell(hdr_sh, "PinY", f"{page_h_draw - margin_d * 0.5 - hdr_h_d * 0.5:.6f}")
        _cell(hdr_sh, "Width", f"{hdr_w_d:.6f}")
        _cell(hdr_sh, "Height", f"{hdr_h_d:.6f}")
        _cell(hdr_sh, "LocPinX", f"{hdr_w_d * 0.5:.6f}", formula="Width*0.5")
        _cell(hdr_sh, "LocPinY", f"{hdr_h_d * 0.5:.6f}", formula="Height*0.5")
        _cell(hdr_sh, "Angle", "0")
        _cell(hdr_sh, "FillForegnd", "#0f172a")
        _cell(hdr_sh, "FillPattern", "1")
        _cell(hdr_sh, "LineColor", "#0f172a")
        _cell(hdr_sh, "LineWeight", f"{0.5 / PT_PER_INCH:.6f}", unit="PT")
        _char_para_sections(hdr_sh, font_pt=10.5, color="#ffffff", bold=True, horiz_align=0, vert_align=1)
        _layer_mem(hdr_sh, LAYER_ANNOTATIONS)
        _user_section(hdr_sh, {"da_role": "annotation"})
        _rel_polygon_geometry(hdr_sh, [(0.0, 0.0), (1.0, 0.0), (1.0, 1.0), (0.0, 1.0)])
        htxt = ET.SubElement(hdr_sh, f"{{{VISIO_NS}}}Text")
        htxt.text = (
            f"  {title}   |   Die {die_w:.0f} × {die_h:.0f} µm ({die_w * die_h / 1e6:.2f} mm²)"
            f"   |   {scale_label}   |   Design Atlas TOP Planning"
        )

        # Right-Side KPI Summary Card
        die_area = polygon_area(die_poly) if die_poly else die_w * die_h
        sb_gross = 0.0
        tot_std = 0.0
        tot_mac = 0.0
        tot_core = 0.0
        for sb in subblocks:
            wpoly = subblock_world_polygon(sb)
            g = polygon_area(wpoly)
            sb_gross += g
            if sb.get("kind") != "macro":
                tot_core += g
                tot_std += max(0.0, float(sb.get("est_std_area_um2") or 0.0))
                tot_mac += max(0.0, float(sb.get("est_macro_area_um2") or 0.0))
        packing_pct = (sb_gross / die_area * 100.0) if die_area > 0 else 0.0
        w_std_util = (tot_std / (tot_core - tot_mac) * 100.0) if (tot_core - tot_mac) > 1e-3 and tot_std > 0 else None
        tot_bits = sum(int(l.get("bit_width") or 0) for l in bus_links)

        summary_lines = [
            "TOP FLOORPLAN SUMMARY",
            "──────────────────────────────",
            f"Die Size : {die_w:.0f} × {die_h:.0f} µm ({die_area / 1e6:.2f} mm²)",
            f"Blocks   : {len(subblocks)}개 (점유 {packing_pct:.1f}%)",
            f"Std Util : {f'{w_std_util:.1f}%' if w_std_util is not None else '—'} (목표 {target_util:.0f}%)",
            f"Buses    : {len(bus_links)}개 ({tot_bits:,} bits)",
            f"Scale    : {scale_label}",
            "",
            "SUB-BLOCKS (W × H µm · Util)",
            "──────────────────────────────",
        ]
        for sb in subblocks[:26]:
            u_std, _ = _compute_sb_util_pct(sb)
            nm = _leaf_inst_name(str(sb.get("inst_name") or "")) if opts.leaf_names_only else str(sb.get("inst_name") or "")
            u_str = f"{u_std:.0f}%" if (u_std is not None and u_std < 999 and sb.get("kind") != "macro" and float(sb.get("est_std_area_um2") or 0) > 0) else ("MACRO" if sb.get("kind") == "macro" else "—")
            summary_lines.append(f"• {nm[:18]}: {float(sb['width']):.0f}×{float(sb['height']):.0f} ({u_str})")
        if len(subblocks) > 26:
            summary_lines.append(f"  … 외 {len(subblocks) - 26}개 블록")

        kpi_x = page_w_draw - margin_d - sidebar_w_d * 0.5
        kpi_h = avail_h_d
        kpi_y = margin_d + kpi_h * 0.5
        ksh = ET.SubElement(shapes_el, f"{{{VISIO_NS}}}Shape", {
            "ID": str(alloc_id()),
            "NameU": "KpiSummaryCard",
            "Type": "Shape",
            "LineStyle": "1",
            "FillStyle": "1",
            "TextStyle": "1",
        })
        _cell(ksh, "PinX", f"{kpi_x:.6f}")
        _cell(ksh, "PinY", f"{kpi_y:.6f}")
        _cell(ksh, "Width", f"{sidebar_w_d:.6f}")
        _cell(ksh, "Height", f"{kpi_h:.6f}")
        _cell(ksh, "LocPinX", f"{sidebar_w_d * 0.5:.6f}", formula="Width*0.5")
        _cell(ksh, "LocPinY", f"{kpi_h * 0.5:.6f}", formula="Height*0.5")
        _cell(ksh, "Angle", "0")
        _cell(ksh, "FillForegnd", "#f8fafc")
        _cell(ksh, "FillPattern", "1")
        _cell(ksh, "LineColor", "#cbd5e1")
        _cell(ksh, "LineWeight", f"{0.75 / PT_PER_INCH:.6f}", unit="PT")
        _cell(ksh, "LeftMargin", f"{6.0 / PT_PER_INCH:.6f}", unit="PT")
        _cell(ksh, "RightMargin", f"{6.0 / PT_PER_INCH:.6f}", unit="PT")
        _cell(ksh, "TopMargin", f"{8.0 / PT_PER_INCH:.6f}", unit="PT")
        _cell(ksh, "BottomMargin", f"{8.0 / PT_PER_INCH:.6f}", unit="PT")
        _char_para_sections(ksh, font_pt=7.5, color="#1e293b", bold=False, horiz_align=0, vert_align=0)
        _layer_mem(ksh, LAYER_ANNOTATIONS)
        _user_section(ksh, {"da_role": "annotation"})
        _rel_polygon_geometry(ksh, [(0.0, 0.0), (1.0, 0.0), (1.0, 1.0), (0.0, 1.0)])
        ktxt = ET.SubElement(ksh, f"{{{VISIO_NS}}}Text")
        ktxt.text = "\n".join(summary_lines)

    # Emit <Connects> only when non-empty
    if connects_list:
        connects_el = ET.SubElement(page_contents, f"{{{VISIO_NS}}}Connects")
        for f_sh, f_cell, f_part, t_sh, t_cell, t_part in connects_list:
            ET.SubElement(connects_el, f"{{{VISIO_NS}}}Connect", {
                "FromSheet": str(f_sh),
                "FromCell": f_cell,
                "FromPart": str(f_part),
                "ToSheet": str(t_sh),
                "ToCell": t_cell,
                "ToPart": str(t_part),
            })

    # Build visio/pages/pages.xml (with PageSheet, Layers, and Round-trip User metadata)
    pages_root = ET.Element(f"{{{VISIO_NS}}}Pages")
    pages_root.set("{http://www.w3.org/XML/1998/namespace}space", "preserve")
    safe_page_name = re.sub(r"[\x00-\x1f<>:\"/\\|?*]+", "_", title)[:48] or "TOP_Floorplan"
    page_el = ET.SubElement(pages_root, f"{{{VISIO_NS}}}Page", {
        "ID": "0",
        "NameU": "TOP_Floorplan",
        "Name": safe_page_name,
    })
    ps = ET.SubElement(page_el, f"{{{VISIO_NS}}}PageSheet", {
        "LineStyle": "0",
        "FillStyle": "0",
        "TextStyle": "0",
    })
    _cell(ps, "PageWidth", f"{page_w_draw:.6f}", unit=drawing_unit)
    _cell(ps, "PageHeight", f"{page_h_draw:.6f}", unit=drawing_unit)
    _cell(ps, "ShdwOffsetX", f"{0.125 / draw_to_paper:.6f}")
    _cell(ps, "ShdwOffsetY", f"{-0.125 / draw_to_paper:.6f}")
    _cell(ps, "PageScale", f"{page_scale_in:.8f}", unit="MM" if opts.scale_mode != "paper_fit" else "IN")
    _cell(ps, "DrawingScale", f"{drawing_scale_in:.8f}", unit="MM" if opts.scale_mode != "paper_fit" else "IN")
    _cell(ps, "DrawingSizeType", "3")
    _cell(ps, "DrawingScaleType", drawing_scale_type)
    _cell(ps, "InhibitSnap", "0")
    _cell(ps, "RouteStyle", "1")
    _cell(ps, "PlaceStyle", "0")

    lsec = ET.SubElement(ps, f"{{{VISIO_NS}}}Section", {"N": "Layer"})
    for lix, (lname_u, lname, lcolor) in enumerate(VISIO_LAYERS):
        lrow = ET.SubElement(lsec, f"{{{VISIO_NS}}}Row", {"IX": str(lix)})
        _cell(lrow, "Name", lname, unit="STR")
        _cell(lrow, "NameUniv", lname_u, unit="STR")
        _cell(lrow, "Color", lcolor)
        _cell(lrow, "Status", "0")
        _cell(lrow, "Visible", "1")
        _cell(lrow, "Print", "1")
        _cell(lrow, "Active", "1" if lix == LAYER_SUBBLOCKS else "0")
        _cell(lrow, "Lock", "0")
        _cell(lrow, "Snap", "1")
        _cell(lrow, "Glue", "1")
        _cell(lrow, "ColorTrans", "0")

    _user_section(ps, {
        "da_format": DA_VSDX_FORMAT,
        "da_title": title,
        "da_note": note or None,
        "da_die_width_um": f"{die_w:.2f}",
        "da_die_height_um": f"{die_h:.2f}",
        "da_target_util_pct": f"{target_util:.1f}",
        "da_origin_x_in": f"{origin_x:.8f}",
        "da_origin_y_in": f"{origin_y:.8f}",
        "da_um_per_in": f"{um_per_drawing_in:.8f}",
        "da_scale_mode": opts.scale_mode,
        "da_base_fp_version_id": str(plan["base_fp_version_id"]) if plan.get("base_fp_version_id") else None,
        "da_die_polygon_json": json.dumps(die_poly) if die_poly and not is_axis_aligned_rectangle(die_poly, tol=0.5) else None,
    })
    ET.SubElement(page_el, f"{{{VISIO_NS}}}Rel", {f"{{{REL_NS}}}id": "rId1"})

    # Build visio/document.xml
    doc_root = ET.Element(f"{{{VISIO_NS}}}VisioDocument")
    doc_root.set("{http://www.w3.org/XML/1998/namespace}space", "preserve")
    dp = ET.SubElement(doc_root, f"{{{VISIO_NS}}}DocumentProperties")
    ET.SubElement(dp, f"{{{VISIO_NS}}}Creator").text = "Design Atlas TOP Planning"
    ET.SubElement(dp, f"{{{VISIO_NS}}}Title").text = title
    ET.SubElement(doc_root, f"{{{VISIO_NS}}}DocumentSettings", {
        "DefaultTextStyle": "1",
        "DefaultLineStyle": "1",
        "DefaultFillStyle": "1",
        "DefaultGuideStyle": "1",
    })
    colors_el = ET.SubElement(doc_root, f"{{{VISIO_NS}}}Colors")
    for cix, chex in VISIO_DEFAULT_COLORS.items():
        ET.SubElement(colors_el, f"{{{VISIO_NS}}}ColorEntry", {"IX": str(cix), "RGB": chex})

    faces_el = ET.SubElement(doc_root, f"{{{VISIO_NS}}}FaceNames")
    for fid, fname in ((1, "Calibri"), (2, "Segoe UI"), (3, "Consolas")):
        ET.SubElement(faces_el, f"{{{VISIO_NS}}}FaceName", {
            "ID": str(fid),
            "Name": fname,
            "UnicodeRanges": "0 0 0 0",
            "CharSets": "1 0",
            "Panos": "2 15 5 2 2 2 4 3 2 4",
            "Flags": "325",
        })

    styles_el = ET.SubElement(doc_root, f"{{{VISIO_NS}}}StyleSheets")
    # Style 0: No Style
    st0 = ET.SubElement(styles_el, f"{{{VISIO_NS}}}StyleSheet", {"ID": "0", "NameU": "No Style", "Name": "No Style"})
    _cell(st0, "EnableLineProps", "1")
    _cell(st0, "EnableFillProps", "1")
    _cell(st0, "EnableTextProps", "1")
    _cell(st0, "LineWeight", f"{0.75 / PT_PER_INCH:.6f}", unit="PT")
    _cell(st0, "LineColor", "#000000")
    _cell(st0, "LinePattern", "1")
    _cell(st0, "FillForegnd", "#ffffff")
    _cell(st0, "FillBkgnd", "#000000")
    _cell(st0, "FillPattern", "1")
    # Style 1: Normal
    st1 = ET.SubElement(styles_el, f"{{{VISIO_NS}}}StyleSheet", {
        "ID": "1", "NameU": "Normal", "Name": "Normal",
        "LineStyle": "0", "FillStyle": "0", "TextStyle": "0",
    })
    _cell(st1, "LineWeight", f"{1.0 / PT_PER_INCH:.6f}", unit="PT")
    _cell(st1, "LineColor", "#1e293b")
    _cell(st1, "LinePattern", "1")
    _cell(st1, "FillForegnd", "#f8fafc")
    _cell(st1, "FillPattern", "1")
    # Style 2: Connector
    st2 = ET.SubElement(styles_el, f"{{{VISIO_NS}}}StyleSheet", {
        "ID": "2", "NameU": "Connector", "Name": "Connector",
        "LineStyle": "0", "FillStyle": "0", "TextStyle": "0",
    })
    _cell(st2, "LineWeight", f"{1.25 / PT_PER_INCH:.6f}", unit="PT")
    _cell(st2, "LineColor", "#2563eb")
    _cell(st2, "LinePattern", "1")
    _cell(st2, "FillPattern", "0")

    doc_sheet = ET.SubElement(doc_root, f"{{{VISIO_NS}}}DocumentSheet", {
        "NameU": "TheDoc", "LineStyle": "0", "FillStyle": "0", "TextStyle": "0",
    })
    _cell(doc_sheet, "OutputFormat", "0")

    # Build visio/windows.xml
    win_root = ET.Element(f"{{{VISIO_NS}}}Windows", {"ClientWidth": "1920", "ClientHeight": "1080"})
    ET.SubElement(win_root, f"{{{VISIO_NS}}}Window", {
        "ID": "0",
        "WindowType": "Drawing",
        "WindowState": "1073741824",
        "Document": f"{safe_page_name}.vsdx",
        "Page": "0",
        "ViewScale": "-1",
        "ViewCenterX": f"{page_w_draw * 0.5:.6f}",
        "ViewCenterY": f"{page_h_draw * 0.5:.6f}",
    })

    # [Content_Types].xml
    ct_root = ET.Element(f"{{{CT_NS}}}Types")
    ET.SubElement(ct_root, f"{{{CT_NS}}}Default", {
        "Extension": "rels",
        "ContentType": "application/vnd.openxmlformats-package.relationships+xml",
    })
    ET.SubElement(ct_root, f"{{{CT_NS}}}Default", {
        "Extension": "xml",
        "ContentType": "application/xml",
    })
    for part_name, ctype in (
        ("/docProps/app.xml", "application/vnd.openxmlformats-officedocument.extended-properties+xml"),
        ("/docProps/core.xml", "application/vnd.openxmlformats-package.core-properties+xml"),
        ("/visio/document.xml", "application/vnd.ms-visio.drawing.main+xml"),
        ("/visio/pages/pages.xml", "application/vnd.ms-visio.pages+xml"),
        ("/visio/pages/page1.xml", "application/vnd.ms-visio.page+xml"),
        ("/visio/windows.xml", "application/vnd.ms-visio.windows+xml"),
    ):
        ET.SubElement(ct_root, f"{{{CT_NS}}}Override", {"PartName": part_name, "ContentType": ctype})

    # Relationships files
    def _build_rels(items: list[tuple[str, str, str]]) -> bytes:
        r_root = ET.Element(f"{{{PKG_REL_NS}}}Relationships")
        for rid, rtype, target in items:
            ET.SubElement(r_root, f"{{{PKG_REL_NS}}}Relationship", {
                "Id": rid, "Type": rtype, "Target": target,
            })
        return _xml_bytes(r_root, default_ns=PKG_REL_NS)

    root_rels = _build_rels([
        ("rId1", "http://schemas.microsoft.com/visio/2010/relationships/document", "visio/document.xml"),
        ("rId2", "http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties", "docProps/core.xml"),
        ("rId3", "http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties", "docProps/app.xml"),
    ])
    doc_rels = _build_rels([
        ("rId1", "http://schemas.microsoft.com/visio/2010/relationships/pages", "pages/pages.xml"),
        ("rId2", "http://schemas.microsoft.com/visio/2010/relationships/windows", "windows.xml"),
    ])
    pages_rels = _build_rels([
        ("rId1", "http://schemas.microsoft.com/visio/2010/relationships/page", "page1.xml"),
    ])

    # docProps/core.xml & docProps/app.xml
    now_iso = _dt.datetime.now(_dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    core_root = ET.Element(f"{{{CP_NS}}}coreProperties")
    ET.SubElement(core_root, f"{{{DC_NS}}}title").text = title
    ET.SubElement(core_root, f"{{{DC_NS}}}creator").text = "Design Atlas"
    created_el = ET.SubElement(core_root, f"{{{DCTERMS_NS}}}created")
    created_el.set(f"{{{XSI_NS}}}type", "dcterms:W3CDTF")
    created_el.text = now_iso
    mod_el = ET.SubElement(core_root, f"{{{DCTERMS_NS}}}modified")
    mod_el.set(f"{{{XSI_NS}}}type", "dcterms:W3CDTF")
    mod_el.text = now_iso

    app_root = ET.Element(f"{{{EP_NS}}}Properties")
    ET.SubElement(app_root, f"{{{EP_NS}}}Application").text = "Design Atlas TOP Planning"

    # Assemble ZIP archive
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, mode="w", compression=zipfile.ZIP_DEFLATED, compresslevel=6) as zf:
        zf.writestr("[Content_Types].xml", _xml_bytes(ct_root, default_ns=CT_NS))
        zf.writestr("_rels/.rels", root_rels)
        zf.writestr(
            "docProps/core.xml",
            _xml_bytes(core_root, ns_prefixes={"cp": CP_NS, "dc": DC_NS, "dcterms": DCTERMS_NS, "xsi": XSI_NS}),
        )
        zf.writestr("docProps/app.xml", _xml_bytes(app_root, default_ns=EP_NS))
        zf.writestr("visio/document.xml", _xml_bytes(doc_root, default_ns=VISIO_NS, ns_prefixes={"r": REL_NS}))
        zf.writestr("visio/_rels/document.xml.rels", doc_rels)
        zf.writestr("visio/windows.xml", _xml_bytes(win_root, default_ns=VISIO_NS))
        zf.writestr("visio/pages/pages.xml", _xml_bytes(pages_root, default_ns=VISIO_NS, ns_prefixes={"r": REL_NS}))
        zf.writestr("visio/pages/_rels/pages.xml.rels", pages_rels)
        zf.writestr("visio/pages/page1.xml", _xml_bytes(page_contents, default_ns=VISIO_NS, ns_prefixes={"r": REL_NS}))

    safe_fname = re.sub(r"[^A-Za-z0-9._-]+", "_", title).strip("._-") or "top_floorplan"
    return buf.getvalue(), f"{safe_fname}.vsdx"


# ---------------------------------------------------------------------------
# Import: Visio .vsdx -> TOP Floorplan Preview & Structured Plan
# ---------------------------------------------------------------------------

def _local_tag(el: ET.Element) -> str:
    tag = el.tag
    if not isinstance(tag, str):
        return ""
    if "}" in tag:
        return tag.rsplit("}", 1)[1]
    return tag


def _safe_float(v: str | None, default: float = 0.0) -> float:
    if v is None:
        return default
    try:
        f = float(v.strip())
        return f if math.isfinite(f) else default
    except (ValueError, TypeError):
        return default


def _parse_rels(zf: zipfile.ZipFile, rels_path: str) -> dict[str, tuple[str, str]]:
    """Return mapping rId -> (type, resolved_target_path)."""
    if rels_path not in zf.namelist():
        return {}
    raw = zf.read(rels_path)
    root = _safe_parse_xml(raw)
    base_dir = posixpath.dirname(posixpath.dirname(rels_path))
    out: dict[str, tuple[str, str]] = {}
    for el in root:
        if _local_tag(el) != "Relationship":
            continue
        rid = el.get("Id") or ""
        rtype = el.get("Type") or ""
        target = el.get("Target") or ""
        if not rid or not target:
            continue
        if target.startswith("/"):
            resolved = posixpath.normpath(target.lstrip("/"))
        else:
            resolved = posixpath.normpath(posixpath.join(base_dir, target)) if base_dir else posixpath.normpath(target)
        if not resolved.startswith(".."):
            out[rid] = (rtype, resolved)
    return out


def _rels_path_for(part_path: str) -> str:
    d = posixpath.dirname(part_path)
    b = posixpath.basename(part_path)
    return posixpath.join(d, "_rels", f"{b}.rels") if d else posixpath.join("_rels", f"{b}.rels")


def _extract_cells(el: ET.Element) -> dict[str, tuple[str, str, str]]:
    """Extract direct `<Cell N=... V=... U=... F=...>` children (also legacy VDX XForm/Misc if present)."""
    cells: dict[str, tuple[str, str, str]] = {}
    for ch in el:
        tag = _local_tag(ch)
        if tag == "Cell":
            n = ch.get("N")
            if n:
                cells[n] = (ch.get("V") or "", ch.get("U") or "", ch.get("F") or "")
        elif tag in ("XForm", "XForm1D", "Line", "Fill", "Misc"):
            for sub in ch:
                if _local_tag(sub) == "Cell":
                    n = sub.get("N")
                    if n:
                        cells[n] = (sub.get("V") or "", sub.get("U") or "", sub.get("F") or "")
    return cells


def _extract_section_rows(el: ET.Element, sec_name: str) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    for ch in el:
        if _local_tag(ch) == "Section" and ch.get("N") == sec_name:
            for row in ch:
                if _local_tag(row) != "Row":
                    continue
                rcells = _extract_cells(row)
                rows.append({
                    "N": row.get("N") or "",
                    "T": row.get("T") or "",
                    "IX": row.get("IX") or "",
                    "cells": rcells,
                })
    return rows


def _extract_user_dict(el: ET.Element) -> dict[str, str]:
    out: dict[str, str] = {}
    for row in _extract_section_rows(el, "User"):
        name = row["N"]
        if name and "Value" in row["cells"]:
            out[name] = row["cells"]["Value"][0]
    return out


def _extract_prop_dict(el: ET.Element) -> dict[str, str]:
    out: dict[str, str] = {}
    for row in _extract_section_rows(el, "Property"):
        name = row["N"]
        if name and "Value" in row["cells"]:
            out[name] = row["cells"]["Value"][0]
    return out


def _extract_geometries(el: ET.Element) -> list[dict[str, Any]]:
    geos: list[dict[str, Any]] = []
    for ch in el:
        if _local_tag(ch) == "Section" and ch.get("N") == "Geometry":
            gcells = _extract_cells(ch)
            rows: list[dict[str, Any]] = []
            for row in ch:
                if _local_tag(row) != "Row":
                    continue
                rows.append({
                    "T": row.get("T") or "",
                    "IX": row.get("IX") or "",
                    "cells": _extract_cells(row),
                })
            geos.append({"IX": ch.get("IX") or "0", "cells": gcells, "rows": rows})
    return geos


def _extract_shape_text(el: ET.Element) -> str:
    for ch in el:
        if _local_tag(ch) == "Text":
            raw = "".join(ch.itertext())
            cleaned = raw.replace("\r\n", "\n").replace("\r", "\n").replace("\xa0", " ").strip()
            return cleaned
    return ""


def _resolve_visio_color(raw: str | None, color_table: dict[int, str]) -> str | None:
    if not raw:
        return None
    s = raw.strip()
    if re.fullmatch(r"#[0-9a-fA-F]{6}", s):
        return s.lower()
    if re.fullmatch(r"#[0-9a-fA-F]{3}", s):
        return f"#{s[1]*2}{s[2]*2}{s[3]*2}".lower()
    m = re.match(r"rgb\s*\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)", s, re.I)
    if m:
        r, g, b = (max(0, min(255, int(m.group(i)))) for i in (1, 2, 3))
        return f"#{r:02x}{g:02x}{b:02x}"
    if re.fullmatch(r"\d+", s):
        idx = int(s)
        return color_table.get(idx) or VISIO_DEFAULT_COLORS.get(idx)
    return None


def _affine_mul(
    a: tuple[float, float, float, float, float, float],
    b: tuple[float, float, float, float, float, float],
) -> tuple[float, float, float, float, float, float]:
    """Multiply 2D affine matrices (m00, m01, tx, m10, m11, ty)."""
    return (
        a[0] * b[0] + a[1] * b[3],
        a[0] * b[1] + a[1] * b[4],
        a[0] * b[2] + a[1] * b[5] + a[2],
        a[3] * b[0] + a[4] * b[3],
        a[3] * b[1] + a[4] * b[4],
        a[3] * b[2] + a[4] * b[5] + a[5],
    )


def _affine_apply(m: tuple[float, float, float, float, float, float], x: float, y: float) -> tuple[float, float]:
    return (m[0] * x + m[1] * y + m[2], m[3] * x + m[4] * y + m[5])


def _shape_local_to_parent_affine(
    pin_x: float,
    pin_y: float,
    loc_pin_x: float,
    loc_pin_y: float,
    angle: float,
    flip_x: bool,
    flip_y: bool,
) -> tuple[float, float, float, float, float, float]:
    """Visio ShapeSheet local -> parent coordinate transform."""
    # Translate(-loc_pin) -> Scale(fx, fy) -> Rotate(angle) -> Translate(pin)
    fx = -1.0 if flip_x else 1.0
    fy = -1.0 if flip_y else 1.0
    ca = math.cos(angle)
    sa = math.sin(angle)
    m_t0 = (1.0, 0.0, -loc_pin_x, 0.0, 1.0, -loc_pin_y)
    m_fl = (fx, 0.0, 0.0, 0.0, fy, 0.0)
    m_rot = (ca, -sa, 0.0, sa, ca, 0.0)
    m_t1 = (1.0, 0.0, pin_x, 0.0, 1.0, pin_y)
    return _affine_mul(m_t1, _affine_mul(m_rot, _affine_mul(m_fl, m_t0)))


def _eval_geometry_points(
    geos: list[dict[str, Any]],
    width: float,
    height: float,
) -> tuple[list[tuple[float, float]], bool, bool]:
    """Extract first visible geometry path points in shape-local inches.
    Returns (points, is_closed, has_visible_fill).
    """
    best_pts: list[tuple[float, float]] = []
    best_closed = False
    best_fill = False

    for geo in geos:
        gcells = geo["cells"]
        if gcells.get("NoShow", ("0", "", ""))[0] == "1":
            continue
        no_fill = gcells.get("NoFill", ("0", "", ""))[0] == "1"
        no_line = gcells.get("NoLine", ("0", "", ""))[0] == "1"
        if no_fill and no_line:
            continue

        pts: list[tuple[float, float]] = []
        for row in geo["rows"]:
            rtype = row["T"]
            rc = row["cells"]
            if rtype in ("MoveTo", "LineTo", "ArcTo", "EllipticalArcTo", "NURBSTo", "SplineStart", "SplineKnot"):
                if "X" in rc and "Y" in rc:
                    pts.append((_safe_float(rc["X"][0]), _safe_float(rc["Y"][0])))
            elif rtype in ("RelMoveTo", "RelLineTo", "RelQuadBezTo", "RelCubBezTo", "RelEllipticalArcTo"):
                if "X" in rc and "Y" in rc:
                    pts.append((_safe_float(rc["X"][0]) * width, _safe_float(rc["Y"][0]) * height))
            elif rtype == "PolylineTo":
                # Formula: POLYLINE(xType, yType, x1, y1, x2, y2, ...)
                formula = rc.get("A", ("", "", ""))[2] or rc.get("A", ("", "", ""))[0]
                pm = re.search(r"POLYLINE\s*\(([^)]+)\)", formula, re.I)
                if pm:
                    nums = [_safe_float(t) for t in pm.group(1).split(",")]
                    if len(nums) >= 4:
                        x_rel = int(nums[0]) == 1
                        y_rel = int(nums[1]) == 1
                        coords = nums[2:]
                        for i in range(0, len(coords) - 1, 2):
                            px = coords[i] * width if x_rel else coords[i]
                            py = coords[i + 1] * height if y_rel else coords[i + 1]
                            pts.append((px, py))
                if "X" in rc and "Y" in rc:
                    pts.append((_safe_float(rc["X"][0]), _safe_float(rc["Y"][0])))

        if len(pts) >= 2:
            closed = len(pts) >= 4 and math.hypot(pts[0][0] - pts[-1][0], pts[0][1] - pts[-1][1]) <= max(1e-3, max(abs(width), abs(height)) * 0.01)
            if not best_pts or (closed and not best_closed) or (not no_fill and not best_fill):
                best_pts = pts
                best_closed = closed
                best_fill = not no_fill
                if closed and not no_fill:
                    break

    return best_pts, best_closed, best_fill


def _load_masters(zf: zipfile.ZipFile, doc_rels: dict[str, tuple[str, str]]) -> dict[str, dict[str, Any]]:
    """Load master shape defaults (`visio/masters/masters.xml` + `master*.xml`)."""
    masters_xml_path = None
    for _, (rtype, target) in doc_rels.items():
        if rtype.endswith("/masters") or target.endswith("masters.xml"):
            masters_xml_path = target
            break
    if not masters_xml_path or masters_xml_path not in zf.namelist():
        return {}

    m_rels = _parse_rels(zf, _rels_path_for(masters_xml_path))
    m_root = _safe_parse_xml(zf.read(masters_xml_path))
    masters: dict[str, dict[str, Any]] = {}

    for m_el in m_root:
        if _local_tag(m_el) != "Master":
            continue
        mid = m_el.get("ID") or ""
        m_name = m_el.get("NameU") or m_el.get("Name") or ""
        rel_id = None
        for ch in m_el:
            if _local_tag(ch) == "Rel":
                rel_id = ch.get(f"{{{REL_NS}}}id")
                break
        if not mid or not rel_id or rel_id not in m_rels:
            continue
        m_target = m_rels[rel_id][1]
        if m_target not in zf.namelist():
            continue
        try:
            mc_root = _safe_parse_xml(zf.read(m_target))
        except VisioVsdxError:
            continue
        shapes_by_id: dict[str, dict[str, Any]] = {}
        first_shape: dict[str, Any] | None = None

        def _collect_master_shapes(parent: ET.Element) -> None:
            nonlocal first_shape
            for ch in parent:
                if _local_tag(ch) == "Shapes":
                    for sh in ch:
                        if _local_tag(sh) != "Shape":
                            continue
                        info = {
                            "id": sh.get("ID") or "",
                            "name": sh.get("NameU") or sh.get("Name") or m_name,
                            "type": sh.get("Type") or "Shape",
                            "cells": _extract_cells(sh),
                            "geos": _extract_geometries(sh),
                            "user": _extract_user_dict(sh),
                            "text": _extract_shape_text(sh),
                            "fill_style": sh.get("FillStyle"),
                            "line_style": sh.get("LineStyle"),
                        }
                        if info["id"]:
                            shapes_by_id[info["id"]] = info
                        if first_shape is None:
                            first_shape = info
                        _collect_master_shapes(sh)

        _collect_master_shapes(mc_root)
        masters[mid] = {
            "id": mid,
            "name": m_name,
            "root": first_shape,
            "shapes_by_id": shapes_by_id,
        }
    return masters


def _load_doc_colors(doc_root: ET.Element) -> dict[int, str]:
    table = dict(VISIO_DEFAULT_COLORS)
    for ch in doc_root:
        if _local_tag(ch) == "Colors":
            for ce in ch:
                if _local_tag(ce) == "ColorEntry":
                    ix = ce.get("IX")
                    rgb = ce.get("RGB")
                    if ix is not None and rgb and re.fullmatch(r"\d+", ix):
                        norm = _normalize_hex_color(rgb, "")
                        if norm:
                            table[int(ix)] = norm
    return table


def _parse_block_label_text(raw_text: str, fallback: str) -> tuple[str, str]:
    """Extract clean block identifier and remaining note from multi-line Visio text."""
    lines = [ln.strip() for ln in (raw_text or "").splitlines() if ln.strip()]
    if not lines:
        return fallback, ""
    first = lines[0]
    # Strip trailing parenthesized dimensions / util tags e.g. "u_cpu (1200x800)"
    cleaned = re.sub(r"\s*[\[(][^)\]]*(?:µm|um|mm|%|db|bb|macro)[^)\]]*[\])]\s*$", "", first, flags=re.I).strip()
    cleaned = cleaned or first
    note_lines = lines[1:]
    # Ignore auto-generated dimension/util line from our own export
    if note_lines and re.match(r"^\d+(?:\.\d+)?\s*[×xX]\s*\d+(?:\.\d+)?\s*(?:µm|um)\b", note_lines[0]):
        note_lines = note_lines[1:]
    return cleaned[:120], " / ".join(note_lines)[:300]


def _parse_bus_label_text(raw_text: str) -> tuple[str, TopBusProtocol | None, int | None]:
    txt = " ".join((raw_text or "").split()).strip()
    if not txt:
        return "", None, None
    bit_width: int | None = None
    bm = re.search(r"[\[(]?\s*(\d{1,5})\s*(?:bits?|b)\s*[\])]?", txt, re.I)
    if bm:
        bw = int(bm.group(1))
        if 1 <= bw <= 200_000:
            bit_width = bw
    clean_name = re.sub(r"\s*[\[(]?\s*\d{1,5}\s*(?:bits?|b)\s*[\])]?\s*", " ", txt, flags=re.I).strip()
    clean_name = re.sub(r"\s+", "_", clean_name).strip("_")[:120]
    proto = _infer_protocol(txt)
    return clean_name, proto, bit_width


def _detect_dimension_hint_um(text: str) -> tuple[float, float] | None:
    """Detect explicit die dimensions like '3000 x 2400 um' or '4.5 x 3.2 mm' in text."""
    if not text:
        return None
    m = re.search(
        r"(\d+(?:\.\d+)?)\s*[×xX*]\s*(\d+(?:\.\d+)?)\s*(µm|um|mm)\b",
        text,
        re.I,
    )
    if not m:
        return None
    w = float(m.group(1))
    h = float(m.group(2))
    unit = m.group(3).lower()
    if unit == "mm":
        w *= 1000.0
        h *= 1000.0
    if 50.0 <= w <= 500_000.0 and 50.0 <= h <= 500_000.0:
        return (w, h)
    return None


def _point_to_bbox_distance(px: float, py: float, bbox: tuple[float, float, float, float]) -> float:
    x0, y0, x1, y1 = bbox
    dx = max(x0 - px, 0.0, px - x1)
    dy = max(y0 - py, 0.0, py - y1)
    return math.hypot(dx, dy)


def _infer_side_from_bbox(px: float, py: float, bbox: tuple[float, float, float, float]) -> Literal["L", "R", "B", "T"]:
    x0, y0, x1, y1 = bbox
    dl = abs(px - x0)
    dr = abs(x1 - px)
    db = abs(py - y0)
    dt = abs(y1 - py)
    m = min(dl, dr, db, dt)
    if m == dl:
        return "L"
    if m == dr:
        return "R"
    if m == db:
        return "B"
    return "T"


def _snap_val(v: float, grid: float) -> float:
    if grid > 0:
        return round(round(v / grid) * grid, 2)
    return round(v, 2)


def _bbox_contains(outer: tuple[float, float, float, float], inner: tuple[float, float, float, float], tol: float) -> bool:
    return (
        inner[0] >= outer[0] - tol
        and inner[1] >= outer[1] - tol
        and inner[2] <= outer[2] + tol
        and inner[3] <= outer[3] + tol
    )


def _bbox_overlap_ratio(a: tuple[float, float, float, float], b: tuple[float, float, float, float]) -> float:
    ix0 = max(a[0], b[0])
    iy0 = max(a[1], b[1])
    ix1 = min(a[2], b[2])
    iy1 = min(a[3], b[3])
    if ix1 <= ix0 or iy1 <= iy0:
        return 0.0
    inter = (ix1 - ix0) * (iy1 - iy0)
    min_a = min((a[2] - a[0]) * (a[3] - a[1]), (b[2] - b[0]) * (b[3] - b[1]))
    return inter / min_a if min_a > 1e-9 else 0.0


@dataclass(frozen=True)
class VsdxDocument:
    colors: dict[int, str]
    styles: dict[str, dict[str, Any]]
    masters: dict[str, dict[str, Any]]
    pages: list[dict[str, Any]]


def _load_styles(doc_root: ET.Element) -> dict[str, dict[str, Any]]:
    """Style sheets by ID: their own cells and the fill/line styles they are based on."""
    out: dict[str, dict[str, Any]] = {}
    for ch in doc_root:
        if _local_tag(ch) != "StyleSheets":
            continue
        for el in ch:
            if _local_tag(el) == "StyleSheet" and el.get("ID"):
                out[el.get("ID") or ""] = {
                    "cells": _extract_cells(el),
                    "fill_style": el.get("FillStyle"),
                    "line_style": el.get("LineStyle"),
                }
    return out


@contextmanager
def open_vsdx(content_base64: str) -> Iterator[VsdxDocument]:
    """Check a base64 `.vsdx` against the size/zip limits and open its readable pages."""
    try:
        raw_bytes = base64.b64decode(content_base64, validate=True)
    except Exception as exc:
        raise VisioVsdxError("업로드된 파일의 Base64 디코딩에 실패했습니다.") from exc

    if len(raw_bytes) == 0:
        raise VisioVsdxError("빈 파일입니다.")
    if len(raw_bytes) > MAX_VSDX_BYTES:
        raise VisioVsdxError(
            f"파일 크기가 제한({MAX_VSDX_BYTES // (1024 * 1024)} MB)을 초과했습니다.",
            code="visio_file_too_large",
        )

    # Detect legacy binary Visio .vsd (OLE2 Compound Document magic)
    if raw_bytes[:8] == b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1":
        raise VisioVsdxError(
            "구형 바이너리 Visio(.vsd) 형식은 직접 읽을 수 없습니다. "
            "Microsoft Visio에서 [파일 → 다른 이름으로 저장 → Visio 드로잉(*.vsdx)]으로 변환한 뒤 다시 업로드해 주세요.",
            code="visio_legacy_vsd",
        )

    if not raw_bytes.startswith(b"PK"):
        raise VisioVsdxError("유효한 Visio(.vsdx) ZIP 패키지가 아닙니다.")

    try:
        zf = zipfile.ZipFile(io.BytesIO(raw_bytes), mode="r")
    except zipfile.BadZipFile as exc:
        raise VisioVsdxError("손상되었거나 유효하지 않은 .vsdx 파일입니다.") from exc

    with zf:
        infos = zf.infolist()
        if len(infos) > MAX_VSDX_ZIP_ENTRIES:
            raise VisioVsdxError("ZIP 내부 항목 수가 보안 제한을 초과했습니다.")
        total_uncompressed = 0
        for info in infos:
            if ".." in info.filename.split("/") or info.filename.startswith("/"):
                raise VisioVsdxError("안전하지 않은 경로가 포함된 .vsdx 파일입니다.")
            total_uncompressed += info.file_size
            if total_uncompressed > MAX_VSDX_UNCOMPRESSED_BYTES:
                raise VisioVsdxError("압축 해제 크기가 보안 제한을 초과했습니다.")

        root_rels = _parse_rels(zf, "_rels/.rels")
        doc_path = None
        for _, (rtype, target) in root_rels.items():
            if rtype.endswith("/document") or target.endswith("visio/document.xml"):
                doc_path = target
                break
        if not doc_path:
            doc_path = "visio/document.xml"
        if doc_path not in zf.namelist():
            raise VisioVsdxError("Visio 문서 본문(visio/document.xml)을 찾을 수 없습니다.")

        doc_root = _safe_parse_xml(zf.read(doc_path))
        color_table = _load_doc_colors(doc_root)
        doc_rels = _parse_rels(zf, _rels_path_for(doc_path))
        masters = _load_masters(zf, doc_rels)

        pages_xml_path = None
        for _, (rtype, target) in doc_rels.items():
            if rtype.endswith("/pages") or target.endswith("pages.xml"):
                pages_xml_path = target
                break
        if not pages_xml_path:
            pages_xml_path = "visio/pages/pages.xml"
        if pages_xml_path not in zf.namelist():
            raise VisioVsdxError("Visio 페이지 목록(visio/pages/pages.xml)을 찾을 수 없습니다.")

        pages_rels = _parse_rels(zf, _rels_path_for(pages_xml_path))
        pages_root = _safe_parse_xml(zf.read(pages_xml_path))

        page_entries: list[dict[str, Any]] = []
        for p_el in pages_root:
            if _local_tag(p_el) != "Page":
                continue
            is_bg = p_el.get("Background") == "1"
            rel_id = None
            page_sheet_el = None
            for ch in p_el:
                lt = _local_tag(ch)
                if lt == "Rel":
                    rel_id = ch.get(f"{{{REL_NS}}}id")
                elif lt == "PageSheet":
                    page_sheet_el = ch
            if not rel_id or rel_id not in pages_rels:
                continue
            target_part = pages_rels[rel_id][1]
            if target_part not in zf.namelist():
                continue

            ps_cells = _extract_cells(page_sheet_el) if page_sheet_el is not None else {}
            ps_user = _extract_user_dict(page_sheet_el) if page_sheet_el is not None else {}
            ps_layers: dict[int, str] = {}
            hidden_layers: set[int] = set()
            if page_sheet_el is not None:
                for lrow in _extract_section_rows(page_sheet_el, "Layer"):
                    if lrow["IX"] and re.fullmatch(r"\d+", lrow["IX"]):
                        lname = lrow["cells"].get("Name", ("", "", ""))[0] or lrow["cells"].get("NameUniv", ("", "", ""))[0]
                        ps_layers[int(lrow["IX"])] = lname
                        if lrow["cells"].get("Visible", ("1", "", ""))[0] == "0":
                            hidden_layers.add(int(lrow["IX"]))

            page_w_in = _safe_float(ps_cells.get("PageWidth", ("11", "", ""))[0], 11.0)
            page_h_in = _safe_float(ps_cells.get("PageHeight", ("8.5", "", ""))[0], 8.5)
            page_scale_in = _safe_float(ps_cells.get("PageScale", ("1", "", ""))[0], 1.0)
            draw_scale_in = _safe_float(ps_cells.get("DrawingScale", ("1", "", ""))[0], 1.0)
            draw_unit = ps_cells.get("DrawingScale", ("", "IN", ""))[1] or ps_cells.get("PageWidth", ("", "IN", ""))[1] or "IN"
            is_da = ps_user.get("da_format") == DA_VSDX_FORMAT

            # Quick shape count
            pc_root = _safe_parse_xml(zf.read(target_part))
            s_count = sum(1 for el in pc_root.iter() if _local_tag(el) == "Shape")

            page_entries.append({
                "id": p_el.get("ID") or str(len(page_entries)),
                "name": p_el.get("Name") or p_el.get("NameU") or f"Page-{len(page_entries) + 1}",
                "is_background": is_bg,
                "is_design_atlas": is_da,
                "shape_count": s_count,
                "page_width_in": round(page_w_in, 4),
                "page_height_in": round(page_h_in, 4),
                "page_scale_in": page_scale_in,
                "drawing_scale_in": draw_scale_in,
                "drawing_unit": draw_unit,
                "ps_user": ps_user,
                "ps_layers": ps_layers,
                "hidden_layers": hidden_layers,
                "pc_root": pc_root,
            })

        fg_pages = [p for p in page_entries if not p["is_background"]]
        usable_pages = fg_pages if fg_pages else page_entries
        if not usable_pages:
            raise VisioVsdxError("Visio 파일에 읽을 수 있는 페이지가 없습니다.")

        yield VsdxDocument(colors=color_table, styles=_load_styles(doc_root), masters=masters, pages=usable_pages)


def parse_vsdx_for_top_plan(req: TopVisioParseRequest) -> dict[str, Any]:
    """Parse a base64-encoded Visio `.vsdx` into a TOP Planning preview & draft."""
    with open_vsdx(req.content_base64) as doc:
        color_table, masters, usable_pages = doc.colors, doc.masters, doc.pages

        # Choose target page
        if req.page_index is not None and 0 <= req.page_index < len(usable_pages):
            sel_idx = req.page_index
        else:
            da_idx = next((i for i, p in enumerate(usable_pages) if p["is_design_atlas"]), 0)
            sel_idx = da_idx

        page = usable_pages[sel_idx]
        pc_root: ET.Element = page["pc_root"]
        ps_user: dict[str, str] = page["ps_user"]
        ps_layers: dict[int, str] = page["ps_layers"]
        is_roundtrip = bool(page["is_design_atlas"])

        warnings: list[str] = []

        # Parse <Connects>
        # connector_shape_id -> {"begin": target_shape_id, "end": target_shape_id}
        connects_map: dict[str, dict[str, str]] = {}
        for ch in pc_root:
            if _local_tag(ch) == "Connects":
                for conn in ch:
                    if _local_tag(conn) != "Connect":
                        continue
                    fsh = conn.get("FromSheet") or ""
                    fcell = conn.get("FromCell") or ""
                    tsh = conn.get("ToSheet") or ""
                    if not fsh or not tsh:
                        continue
                    if fcell in ("BeginX", "BeginY"):
                        connects_map.setdefault(fsh, {})["begin"] = tsh
                    elif fcell in ("EndX", "EndY"):
                        connects_map.setdefault(fsh, {})["end"] = tsh

        # Traverse all shapes recursively, computing exact page coordinates
        parsed_shapes: list[dict[str, Any]] = []
        child_to_group_owner: dict[str, str] = {}
        visited_count = 0

        def _merge_master(sh_el: ET.Element, master_id: str | None) -> tuple[dict[str, tuple[str, str, str]], list[dict[str, Any]], dict[str, str], str]:
            m_cells: dict[str, tuple[str, str, str]] = {}
            m_geos: list[dict[str, Any]] = []
            m_user: dict[str, str] = {}
            m_name = ""
            if master_id and master_id in masters:
                m_info = masters[master_id]
                m_name = m_info["name"]
                ms_id = sh_el.get("MasterShape")
                target_m = m_info["shapes_by_id"].get(ms_id) if ms_id else m_info["root"]
                if target_m:
                    m_cells.update(target_m["cells"])
                    m_geos = list(target_m["geos"])
                    m_user.update(target_m["user"])
            own_cells = _extract_cells(sh_el)
            m_cells.update(own_cells)
            own_geos = _extract_geometries(sh_el)
            if own_geos:
                m_geos = own_geos
            m_user.update(_extract_user_dict(sh_el))
            return m_cells, m_geos, m_user, m_name

        def _shape_layer_names(sh_el: ET.Element) -> list[str]:
            names: list[str] = []
            for row in _extract_section_rows(sh_el, "LayerMem"):
                raw_mem = row["cells"].get("LayerMember", ("", "", ""))[0]
                for tok in re.split(r"[;,\s]+", raw_mem):
                    if tok and re.fullmatch(r"\d+", tok):
                        lname = ps_layers.get(int(tok))
                        if lname:
                            names.append(lname)
            return names

        def _extract_node(
            sh_el: ET.Element,
            parent_affine: tuple[float, float, float, float, float, float],
            inherited_master: str | None,
            parent_layers: list[str],
        ) -> dict[str, Any] | None:
            nonlocal visited_count
            if visited_count >= MAX_VSDX_SHAPES:
                return None
            visited_count += 1

            sid = sh_el.get("ID") or f"s_{visited_count}"
            stype = sh_el.get("Type") or "Shape"
            master_id = sh_el.get("Master") or inherited_master
            cells, geos, user_meta, master_name = _merge_master(sh_el, master_id)
            props = _extract_prop_dict(sh_el)
            own_layers = _shape_layer_names(sh_el) or list(parent_layers)
            text = _extract_shape_text(sh_el)

            pin_x = _safe_float(cells.get("PinX", ("0", "", ""))[0])
            pin_y = _safe_float(cells.get("PinY", ("0", "", ""))[0])
            w = _safe_float(cells.get("Width", ("0", "", ""))[0])
            h = _safe_float(cells.get("Height", ("0", "", ""))[0])
            loc_pin_x = _safe_float(cells.get("LocPinX", (str(w * 0.5), "", ""))[0], w * 0.5)
            loc_pin_y = _safe_float(cells.get("LocPinY", (str(h * 0.5), "", ""))[0], h * 0.5)
            angle = _safe_float(cells.get("Angle", ("0", "", ""))[0])
            flip_x = cells.get("FlipX", ("0", "", ""))[0] == "1"
            flip_y = cells.get("FlipY", ("0", "", ""))[0] == "1"

            local_aff = _shape_local_to_parent_affine(pin_x, pin_y, loc_pin_x, loc_pin_y, angle, flip_x, flip_y)
            world_aff = _affine_mul(parent_affine, local_aff)

            da_role = user_meta.get("da_role", "")
            obj_type = cells.get("ObjType", ("", "", ""))[0]
            has_1d = "BeginX" in cells and "EndX" in cells and "BeginY" in cells and "EndY" in cells
            is_connector = (
                da_role == "bus"
                or obj_type == "2"
                or has_1d
                or ("connector" in master_name.lower())
            )

            # Handle connectors
            if is_connector and stype != "Group":
                bx_l = _safe_float(cells.get("BeginX", ("0", "", ""))[0])
                by_l = _safe_float(cells.get("BeginY", ("0", "", ""))[0])
                ex_l = _safe_float(cells.get("EndX", ("0", "", ""))[0])
                ey_l = _safe_float(cells.get("EndY", ("0", "", ""))[0])
                b_world = _affine_apply(parent_affine, bx_l, by_l)
                e_world = _affine_apply(parent_affine, ex_l, ey_l)
                line_color = _resolve_visio_color(cells.get("LineColor", ("", "", ""))[0], color_table)
                return {
                    "id": sid,
                    "kind_type": "connector",
                    "da_role": da_role,
                    "name": sh_el.get("Name") or sh_el.get("NameU") or "",
                    "text": text,
                    "layers": own_layers,
                    "user": user_meta,
                    "props": props,
                    "begin_in": b_world,
                    "end_in": e_world,
                    "color": line_color,
                }

            # Handle Groups recursively
            children: list[dict[str, Any]] = []
            if stype == "Group":
                for ch in sh_el:
                    if _local_tag(ch) == "Shapes":
                        for sub in ch:
                            if _local_tag(sub) == "Shape":
                                sub_node = _extract_node(sub, world_aff, master_id, own_layers)
                                if sub_node is not None:
                                    children.append(sub_node)

            # Evaluate own 2D polygon in page inches
            geo_pts, _, geo_has_fill = _eval_geometry_points(geos, w, h)
            if len(geo_pts) >= 3:
                world_pts = [_affine_apply(world_aff, px, py) for px, py in geo_pts]
            elif abs(w) > 1e-4 and abs(h) > 1e-4:
                corners = [(0.0, 0.0), (w, 0.0), (w, h), (0.0, h)]
                world_pts = [_affine_apply(world_aff, px, py) for px, py in corners]
            else:
                world_pts = []

            if not world_pts and children:
                all_xs = [c["bbox_in"][0] for c in children if "bbox_in" in c] + [c["bbox_in"][2] for c in children if "bbox_in" in c]
                all_ys = [c["bbox_in"][1] for c in children if "bbox_in" in c] + [c["bbox_in"][3] for c in children if "bbox_in" in c]
                if all_xs and all_ys:
                    x0, x1 = min(all_xs), max(all_xs)
                    y0, y1 = min(all_ys), max(all_ys)
                    world_pts = [(x0, y0), (x1, y0), (x1, y1), (x0, y1)]

            if not world_pts:
                return None

            xs = [p[0] for p in world_pts]
            ys = [p[1] for p in world_pts]
            bbox_in = (min(xs), min(ys), max(xs), max(ys))
            fill_pat = cells.get("FillPattern", ("1", "", ""))[0]
            line_pat = cells.get("LinePattern", ("1", "", ""))[0]
            no_fill = (fill_pat == "0") or (bool(geos) and not geo_has_fill)
            no_line = (line_pat == "0")
            fill_color = _resolve_visio_color(cells.get("FillForegnd", ("", "", ""))[0], color_table)
            line_color = _resolve_visio_color(cells.get("LineColor", ("", "", ""))[0], color_table)

            return {
                "id": sid,
                "kind_type": "group" if stype == "Group" else "shape",
                "da_role": da_role,
                "name": sh_el.get("Name") or sh_el.get("NameU") or "",
                "master_name": master_name,
                "text": text,
                "layers": own_layers,
                "user": user_meta,
                "props": props,
                "world_pts_in": world_pts,
                "bbox_in": bbox_in,
                "angle_rad": angle,
                "flip_x": flip_x,
                "flip_y": flip_y,
                "no_fill": no_fill,
                "no_line": no_line,
                "fill_color": fill_color,
                "line_color": line_color,
                "children": children,
            }

        identity_aff = (1.0, 0.0, 0.0, 0.0, 1.0, 0.0)
        raw_top_nodes: list[dict[str, Any]] = []
        for ch in pc_root:
            if _local_tag(ch) == "Shapes":
                for sh_el in ch:
                    if _local_tag(sh_el) == "Shape":
                        node = _extract_node(sh_el, identity_aff, None, [])
                        if node is not None:
                            raw_top_nodes.append(node)

        # Flatten groups intelligently:
        # - Container group (2+ distinct non-overlapping visible 2D children) -> unwrap children
        # - Single labeled block group (1 main box + text/decorations) -> keep as 1 block, merge text
        def _flatten_nodes(nodes: list[dict[str, Any]]) -> None:
            for node in nodes:
                if node["kind_type"] == "connector":
                    parsed_shapes.append(node)
                    continue
                if node["kind_type"] != "group" or not node["children"] or node["da_role"]:
                    parsed_shapes.append(node)
                    continue
                child_conns = [c for c in node["children"] if c["kind_type"] == "connector"]
                child_2d = [c for c in node["children"] if c["kind_type"] != "connector"]
                # Count visible non-text-only children that are reasonably sized (>10% of group area)
                g_area = max(1e-6, (node["bbox_in"][2] - node["bbox_in"][0]) * (node["bbox_in"][3] - node["bbox_in"][1]))
                substantive = [
                    c for c in child_2d
                    if not (c["no_fill"] and c["no_line"])
                    and ((c["bbox_in"][2] - c["bbox_in"][0]) * (c["bbox_in"][3] - c["bbox_in"][1])) >= g_area * 0.06
                ]
                # Check if substantive children are mostly disjoint (container group) vs nested/overlapping
                disjoint_pairs = 0
                for i in range(len(substantive)):
                    for j in range(i + 1, len(substantive)):
                        if _bbox_overlap_ratio(substantive[i]["bbox_in"], substantive[j]["bbox_in"]) < 0.25:
                            disjoint_pairs += 1

                if len(substantive) >= 2 and disjoint_pairs >= 1:
                    # Unwrap container group
                    _flatten_nodes(node["children"])
                else:
                    # Single logical block group: merge child text & map child IDs to group ID
                    merged_texts = [node["text"]] if node["text"] else []
                    for c in child_2d:
                        child_to_group_owner[c["id"]] = node["id"]
                        if c.get("text"):
                            merged_texts.append(c["text"])
                    node["text"] = "\n".join(t for t in merged_texts if t)
                    # Inherit geometry/color from largest visible child if group itself has no fill/line
                    if substantive:
                        main_c = max(
                            substantive,
                            key=lambda c: (c["bbox_in"][2] - c["bbox_in"][0]) * (c["bbox_in"][3] - c["bbox_in"][1]),
                        )
                        if node["no_fill"] and not main_c["no_fill"]:
                            node["fill_color"] = main_c["fill_color"]
                            node["no_fill"] = False
                        if node["no_line"] and not main_c["no_line"]:
                            node["line_color"] = main_c["line_color"]
                            node["no_line"] = False
                        if len(main_c["world_pts_in"]) > len(node["world_pts_in"]):
                            node["world_pts_in"] = main_c["world_pts_in"]
                            node["bbox_in"] = main_c["bbox_in"]
                    parsed_shapes.append(node)
                    parsed_shapes.extend(child_conns)

        _flatten_nodes(raw_top_nodes)

        shapes_2d = [s for s in parsed_shapes if s["kind_type"] != "connector"]
        connectors = [s for s in parsed_shapes if s["kind_type"] == "connector"]

        # Separate explicit non-block round-trip roles
        non_block_roles = {"annotation", "halo", "internal_macro", "top_pin", "pad"}
        top_pin_shapes = [s for s in shapes_2d if s["da_role"] == "top_pin"]
        candidate_2d = [s for s in shapes_2d if s["da_role"] not in non_block_roles]

        # Identify Die candidates
        die_candidates: list[dict[str, Any]] = []
        die_name_re = re.compile(r"\b(die|chip|top|soc|outline|boundary|frame|floorplan)\b", re.I)

        for s in candidate_2d:
            bw = s["bbox_in"][2] - s["bbox_in"][0]
            bh = s["bbox_in"][3] - s["bbox_in"][1]
            if bw <= 1e-4 or bh <= 1e-4:
                continue
            area = bw * bh
            tol = max(bw, bh) * 0.02
            enclosed = sum(
                1 for other in candidate_2d
                if other["id"] != s["id"]
                and (other["bbox_in"][2] - other["bbox_in"][0]) * (other["bbox_in"][3] - other["bbox_in"][1]) < area * 0.92
                and _bbox_contains(s["bbox_in"], other["bbox_in"], tol)
            )
            layer_joined = " ".join(s["layers"]).lower()
            is_die_role = s["da_role"] == "die"
            name_match = bool(die_name_re.search(s["text"] or "") or die_name_re.search(s["name"] or "") or "die" in layer_joined)
            score = (1000 if is_die_role else 0) + enclosed * 20 + (40 if name_match else 0)
            if is_die_role or enclosed >= 1 or name_match:
                die_candidates.append({
                    "shape_id": s["id"],
                    "label": (s["text"].splitlines()[0] if s["text"] else s["name"] or f"Shape #{s['id']}")[:60],
                    "enclosed_count": enclosed,
                    "is_roundtrip_die": is_die_role,
                    "width_in": round(bw, 4),
                    "height_in": round(bh, 4),
                    "score": score,
                    "_shape": s,
                })

        die_candidates.sort(key=lambda d: (-d["score"], -(d["width_in"] * d["height_in"])))

        # Pick active Die shape
        die_shape: dict[str, Any] | None = None
        if req.die_shape_id == "none":
            die_shape = None
        elif req.die_shape_id and req.die_shape_id != "auto":
            die_shape = next((s for s in candidate_2d if s["id"] == req.die_shape_id), None)
        else:
            # Auto detect: explicit da_role=="die", OR largest enclosing shape covering >= 2 blocks (or 1 block + die name)
            for dc in die_candidates:
                if dc["is_roundtrip_die"] or dc["enclosed_count"] >= 2 or (dc["enclosed_count"] >= 1 and dc["score"] >= 60):
                    die_shape = dc["_shape"]
                    break

        # Compute reference Die bbox in Visio inches
        non_die_2d = [s for s in candidate_2d if die_shape is None or s["id"] != die_shape["id"]]
        if die_shape is not None:
            die_bbox_in = die_shape["bbox_in"]
        elif non_die_2d:
            x0 = min(s["bbox_in"][0] for s in non_die_2d)
            y0 = min(s["bbox_in"][1] for s in non_die_2d)
            x1 = max(s["bbox_in"][2] for s in non_die_2d)
            y1 = max(s["bbox_in"][3] for s in non_die_2d)
            pad = max(x1 - x0, y1 - y0) * 0.04
            die_bbox_in = (x0 - pad, y0 - pad, x1 + pad, y1 + pad)
        else:
            die_bbox_in = (0.0, 0.0, max(1.0, page["page_width_in"]), max(1.0, page["page_height_in"]))

        die_w_in = max(1e-4, die_bbox_in[2] - die_bbox_in[0])
        die_h_in = max(1e-4, die_bbox_in[3] - die_bbox_in[1])

        # Determine coordinate scale (um_per_in_x, um_per_in_y) and origin
        origin_x_in = die_bbox_in[0]
        origin_y_in = die_bbox_in[1]
        scale_source = "auto"
        scale_label = ""

        if req.target_die_width_um and req.target_die_height_um:
            um_per_in_x = req.target_die_width_um / die_w_in
            um_per_in_y = req.target_die_height_um / die_h_in
            scale_source = "target_die"
            scale_label = f"사용자 지정 Die ({req.target_die_width_um:.0f} × {req.target_die_height_um:.0f} µm)"
        elif req.target_die_width_um:
            um_per_in_x = req.target_die_width_um / die_w_in
            um_per_in_y = um_per_in_x
            scale_source = "target_die_width"
            scale_label = f"Die 폭 기준 ({req.target_die_width_um:.0f} µm · 1 mm = {um_per_in_x / MM_PER_INCH:.2f} µm)"
        elif req.target_die_height_um:
            um_per_in_y = req.target_die_height_um / die_h_in
            um_per_in_x = um_per_in_y
            scale_source = "target_die_height"
            scale_label = f"Die 높이 기준 ({req.target_die_height_um:.0f} µm · 1 mm = {um_per_in_y / MM_PER_INCH:.2f} µm)"
        elif req.scale_override_um_per_in:
            um_per_in_x = req.scale_override_um_per_in
            um_per_in_y = req.scale_override_um_per_in
            scale_source = "manual_scale"
            scale_label = f"수동 축척 (1 mm = {um_per_in_x / MM_PER_INCH:.2f} µm)"
        elif is_roundtrip and ps_user.get("da_um_per_in"):
            um_per_in_x = _safe_float(ps_user["da_um_per_in"], 254.0)
            um_per_in_y = um_per_in_x
            if die_shape is None and ps_user.get("da_origin_x_in") and ps_user.get("da_origin_y_in"):
                origin_x_in = _safe_float(ps_user["da_origin_x_in"], origin_x_in)
                origin_y_in = _safe_float(ps_user["da_origin_y_in"], origin_y_in)
            scale_source = "roundtrip"
            scale_label = f"Design Atlas Round-trip (1 mm = {um_per_in_x / MM_PER_INCH:.2f} µm)"
        else:
            # Check dimension hint inside Die text or page name
            hint = _detect_dimension_hint_um((die_shape["text"] if die_shape else "") + " " + page["name"])
            if hint:
                um_per_in_x = hint[0] / die_w_in
                um_per_in_y = hint[1] / die_h_in
                scale_source = "text_hint"
                scale_label = f"도면 치수 텍스트 감지 ({hint[0]:.0f} × {hint[1]:.0f} µm)"
            else:
                # Inspect drawing size in mm
                die_w_mm = die_w_in * MM_PER_INCH
                die_h_mm = die_h_in * MM_PER_INCH
                max_mm = max(die_w_mm, die_h_mm)
                if 0.5 <= max_mm <= 40.0 and page["drawing_unit"].upper() == "MM":
                    # Real silicon mm (1 mm = 1000 um)
                    um_per_in_x = 1000.0 * MM_PER_INCH
                    um_per_in_y = um_per_in_x
                    scale_source = "visio_mm"
                    scale_label = "Visio 실제 mm 인식 (1 mm = 1,000 µm)"
                elif 200.0 <= max_mm <= 100_000.0 and page["drawing_unit"].upper() == "MM" and page["drawing_scale_in"] != page["page_scale_in"]:
                    # Architectural 1 mm = 1 um
                    um_per_in_x = MM_PER_INCH
                    um_per_in_y = um_per_in_x
                    scale_source = "visio_um"
                    scale_label = "Visio 축척 인식 (1 mm = 1 µm)"
                else:
                    # Clean default: 1 mm on page = 10 um (e.g. 300 mm drawing = 3000 um Die)
                    um_per_in_x = 10.0 * MM_PER_INCH
                    um_per_in_y = um_per_in_x
                    scale_source = "default_10um_per_mm"
                    scale_label = "기본 축척 (1 mm = 10 µm · 아래에서 Die 크기 보정 가능)"

        snap = req.snap_grid_um

        def to_um(pt_in: tuple[float, float]) -> tuple[float, float]:
            return (
                _snap_val((pt_in[0] - origin_x_in) * um_per_in_x, snap),
                _snap_val((pt_in[1] - origin_y_in) * um_per_in_y, snap),
            )

        die_width_um = max(40.0, round(die_w_in * um_per_in_x, 2))
        die_height_um = max(40.0, round(die_h_in * um_per_in_y, 2))

        die_polygon_um: list[list[float]] | None = None
        if die_shape is not None:
            d_pts_um = [to_um(p) for p in die_shape["world_pts_in"]]
            d_pts_um = snap_near_rectilinear(d_pts_um, tol=max(1.0, min(die_width_um, die_height_um) * 0.004))
            if len(d_pts_um) >= 4 and not is_axis_aligned_rectangle(d_pts_um, tol=1.0):
                die_polygon_um = [[round(p[0], 2), round(p[1], 2)] for p in d_pts_um]
        if die_polygon_um is None and is_roundtrip and ps_user.get("da_die_polygon_json"):
            try:
                loaded_dp = json.loads(ps_user["da_die_polygon_json"])
                if isinstance(loaded_dp, list) and len(loaded_dp) >= 3:
                    die_polygon_um = [[round(float(p[0]), 2), round(float(p[1]), 2)] for p in loaded_dp]
            except Exception:
                pass

        # Convert candidate 2D shapes into TopSubblockEntry drafts
        ignore_layer_re = re.compile(r"(annot|legend|title|note|dim|halo|internal|grid|border|callout)", re.I)
        die_area_um2 = die_width_um * die_height_um
        used_inst_names: set[str] = set()
        shape_id_to_inst: dict[str, str] = {}
        if die_shape is not None:
            shape_id_to_inst[die_shape["id"]] = TOP_IO_INST

        subblocks_out: list[dict[str, Any]] = []
        block_bbox_um_by_inst: dict[str, tuple[float, float, float, float]] = {}

        for idx, s in enumerate(non_die_2d):
            um_pts = [to_um(p) for p in s["world_pts_in"]]
            wx0 = min(p[0] for p in um_pts)
            wy0 = min(p[1] for p in um_pts)
            wx1 = max(p[0] for p in um_pts)
            wy1 = max(p[1] for p in um_pts)
            ow = round(wx1 - wx0, 2)
            oh = round(wy1 - wy0, 2)
            if ow < 1.0 or oh < 1.0:
                continue

            u_meta = s["user"]
            p_meta = s["props"]
            is_rt_shape = u_meta.get("da_role") in ("subblock", "macro")

            # Determine inclusion / exclusion for non-block visual elements
            included = True
            exclude_reason = ""
            if not is_rt_shape:
                layer_str = " ".join(s["layers"])
                if ignore_layer_re.search(layer_str):
                    included = False
                    exclude_reason = f"주석/보조 레이어 ({layer_str})"
                elif s["no_fill"] and s["no_line"]:
                    included = False
                    exclude_reason = "텍스트 전용 상자"
                elif die_shape is not None:
                    # Check if center lies clearly outside Die boundary
                    cx = (wx0 + wx1) * 0.5
                    cy = (wy0 + wy1) * 0.5
                    tol_out = max(die_width_um, die_height_um) * 0.04
                    if cx < -tol_out or cx > die_width_um + tol_out or cy < -tol_out or cy > die_height_um + tol_out:
                        included = False
                        exclude_reason = "Die 영역 밖 도형"
                if included and (ow * oh) < die_area_um2 * 0.0015 and not s["text"]:
                    included = False
                    exclude_reason = "미세 장식 도형"

            # Name resolution
            parsed_label, parsed_note = _parse_block_label_text(s["text"], s["name"] or f"u_blk_{idx + 1}")
            raw_inst = (
                (p_meta.get("InstName") or "").strip()
                or (u_meta.get("da_inst_name") or "").strip()
                or parsed_label
            )
            if not raw_inst:
                raw_inst = f"u_blk_{idx + 1}"

            # Deduplicate inst_name cleanly
            inst_name = raw_inst
            if inst_name.lower() in used_inst_names:
                suffix = 2
                while f"{raw_inst}_{suffix}".lower() in used_inst_names:
                    suffix += 1
                inst_name = f"{raw_inst}_{suffix}"
                if included:
                    warnings.append(f"중복 블록 이름 '{raw_inst}'을(를) '{inst_name}'으로 자동 보정했습니다.")
            if included:
                used_inst_names.add(inst_name.lower())

            # Orient & local dimensions / polygon recovery
            base_orient = (p_meta.get("Orient") or u_meta.get("da_orient") or "N").strip().upper()
            if base_orient not in ("N", "S", "E", "W", "FN", "FS", "FE", "FW"):
                base_orient = "N"
            if is_rt_shape:
                orient: Orient = compose_orient_with_visio_xform(
                    base_orient,
                    s["angle_rad"],
                    s["flip_x"],
                    s["flip_y"],
                )
            else:
                orient = "N"

            loc_w, loc_h = oriented_size(ow, oh, orient) if orient in ("E", "W", "FE", "FW") else (ow, oh)
            loc_w = max(20.0, round(loc_w, 2))
            loc_h = max(20.0, round(loc_h, 2))

            # Recover rectilinear polygon if non-rectangular
            poly_tol = max(0.8, min(ow, oh) * 0.008)
            snapped_world = snap_near_rectilinear(um_pts, tol=poly_tol)
            local_poly: list[list[float]] | None = None
            if len(snapped_world) >= 6 and not is_axis_aligned_rectangle(snapped_world, tol=poly_tol):
                if is_rectilinear_polygon(snapped_world, tol=poly_tol * 1.5):
                    lpts = [
                        transform_world_to_local(px, py, loc_w, loc_h, orient, wx0, wy0)
                        for px, py in snapped_world
                    ]
                    local_poly = [
                        [round(max(0.0, min(loc_w, u)), 2), round(max(0.0, min(loc_h, v)), 2)]
                        for u, v in lpts
                    ]
                else:
                    warnings.append(f"'{inst_name}'은(는) 비직교 다각형이어서 외접 사각형({loc_w:.0f}×{loc_h:.0f} µm)으로 변환했습니다.")

            # Metadata restoration (round-trip) or sensible defaults (hand-drawn)
            raw_kind = (p_meta.get("Kind") or u_meta.get("da_kind") or "subblock").strip().lower()
            kind: Literal["subblock", "macro"] = "macro" if raw_kind in ("macro", "ip") else "subblock"
            raw_mode = (p_meta.get("Mode") or u_meta.get("da_mode") or "blackbox").strip().lower()
            mode: Literal["blackbox", "real_db"] = "real_db" if raw_mode == "real_db" else "blackbox"
            master = (p_meta.get("Master") or u_meta.get("da_master") or inst_name).strip() or inst_name
            color = _normalize_hex_color(
                u_meta.get("da_color") or s["line_color"] or s["fill_color"],
                TOP_SUBBLOCK_PALETTE[len(subblocks_out) % len(TOP_SUBBLOCK_PALETTE)],
            )
            # Avoid pure white/black as block accent color for hand-drawn shapes
            if not is_rt_shape and color in ("#ffffff", "#000000", "#f8fafc"):
                color = TOP_SUBBLOCK_PALETTE[len(subblocks_out) % len(TOP_SUBBLOCK_PALETTE)]

            halo_um = [0.0, 0.0, 0.0, 0.0]
            if u_meta.get("da_halo_um"):
                parts = [_safe_float(x, 0.0) for x in u_meta["da_halo_um"].split(",")]
                if len(parts) >= 4:
                    halo_um = [max(0.0, parts[i]) for i in range(4)]

            custom_pins: list[dict[str, Any]] = []
            if u_meta.get("da_custom_pins_json"):
                try:
                    loaded_cp = json.loads(u_meta["da_custom_pins_json"])
                    if isinstance(loaded_cp, list):
                        custom_pins = loaded_cp[:256]
                except Exception:
                    pass

            est_std = _safe_float(u_meta.get("da_est_std_area_um2"), 0.0)
            est_mac = _safe_float(u_meta.get("da_est_macro_area_um2"), 0.0)
            area_src_raw = (u_meta.get("da_area_source") or "manual").strip()
            area_source: Literal["manual", "fp_db", "area_db"] = (
                area_src_raw if area_src_raw in ("manual", "fp_db", "area_db") else "manual"
            )
            if not is_rt_shape and kind == "subblock" and est_std == 0.0 and est_mac == 0.0:
                box_a = polygon_area([(p[0], p[1]) for p in local_poly]) if local_poly else (loc_w * loc_h)
                est_std = round(box_a * 0.56, 1)
                est_mac = round(box_a * 0.14, 1)

            entry = {
                "id": u_meta.get("da_id") or inst_name,
                "inst_name": inst_name,
                "master": master,
                "kind": kind,
                "mode": mode,
                "llx": round(wx0, 2),
                "lly": round(wy0, 2),
                "width": loc_w,
                "height": loc_h,
                "orient": orient,
                "halo_um": halo_um,
                "core_margin_um": max(0.0, _safe_float(u_meta.get("da_core_margin_um"), 0.0)),
                "polygon": local_poly,
                "color": color,
                "locked": u_meta.get("da_locked") == "1",
                "bound_block_id": u_meta.get("da_bound_block_id") or None,
                "bound_block_name": u_meta.get("da_bound_block_name") or None,
                "bound_fp_version_id": u_meta.get("da_bound_fp_version_id") or None,
                "bound_fp_ver": u_meta.get("da_bound_fp_ver") or None,
                "bound_area_upload_id": u_meta.get("da_bound_area_upload_id") or None,
                "orig_db_width": _safe_float(u_meta.get("da_orig_db_width")) or None,
                "orig_db_height": _safe_float(u_meta.get("da_orig_db_height")) or None,
                "est_std_area_um2": est_std,
                "est_macro_area_um2": est_mac,
                "area_source": area_source,
                "target_util_pct": _safe_float(u_meta.get("da_target_util_pct")) or None,
                "custom_pins": custom_pins,
                "note": (p_meta.get("Note") or u_meta.get("da_note") or parsed_note or "")[:500],
                # Preview metadata fields (stripped before plan commit)
                "_visio_shape_id": s["id"],
                "_included": included,
                "_exclude_reason": exclude_reason,
                "_raw_text": (s["text"] or "")[:200],
                "_is_roundtrip": is_rt_shape,
                "_is_polygon": local_poly is not None,
            }
            subblocks_out.append(entry)
            if included:
                shape_id_to_inst[s["id"]] = inst_name
                block_bbox_um_by_inst[inst_name] = (wx0, wy0, wx1, wy1)

        # Map children of flattened single-block groups to their owner's inst_name
        for child_id, group_id in child_to_group_owner.items():
            if group_id in shape_id_to_inst:
                shape_id_to_inst[child_id] = shape_id_to_inst[group_id]

        # Extract TOP IO Pins
        top_pins_out: list[dict[str, Any]] = []
        for idx, ps_sh in enumerate(top_pin_shapes[:1000]):
            cx_in = (ps_sh["bbox_in"][0] + ps_sh["bbox_in"][2]) * 0.5
            cy_in = (ps_sh["bbox_in"][1] + ps_sh["bbox_in"][3]) * 0.5
            px, py = to_um((cx_in, cy_in))
            um = ps_sh["user"]
            top_pins_out.append({
                "name": um.get("da_pin_name") or ps_sh["text"] or f"PIN_{idx + 1}",
                "x": px,
                "y": py,
                "layer": um.get("da_pin_layer") or "M4",
                "side": um.get("da_pin_side") or _infer_side_from_bbox(px, py, (0.0, 0.0, die_width_um, die_height_um)),
                "direction": um.get("da_pin_direction") or "INOUT",
            })

        pads_out: list[dict[str, Any]] = []
        for pad_sh in (s for s in shapes_2d if s["da_role"] == "pad"):
            (llx, lly), (urx, ury) = to_um(pad_sh["bbox_in"][:2]), to_um(pad_sh["bbox_in"][2:])
            if urx > llx and ury > lly:
                name = pad_sh["user"].get("da_pad_name") or pad_sh["text"] or f"pad_{len(pads_out) + 1}"
                pads_out.append({
                    "id": f"pad_{pad_sh['id']}",
                    "name": name[:200],
                    "llx": llx,
                    "lly": lly,
                    "width": round(urx - llx, 2),
                    "height": round(ury - lly, 2),
                })

        # Extract Bus Links from 1-D connectors
        bus_links_out: list[dict[str, Any]] = []
        spatial_tol_um = max(25.0, min(die_width_um, die_height_um) * 0.06)

        def _match_endpoint_spatial(pt_um: tuple[float, float]) -> str | None:
            best_inst: str | None = None
            best_dist = spatial_tol_um
            for inst, bb in block_bbox_um_by_inst.items():
                d = _point_to_bbox_distance(pt_um[0], pt_um[1], bb)
                if d <= best_dist:
                    best_dist = d
                    best_inst = inst
            if best_inst is not None:
                return best_inst
            # Check Die boundary -> TOP_IO_INST
            d_die = min(
                abs(pt_um[0]),
                abs(die_width_um - pt_um[0]),
                abs(pt_um[1]),
                abs(die_height_um - pt_um[1]),
            )
            if d_die <= spatial_tol_um:
                return TOP_IO_INST
            return None

        unmatched_conn_count = 0
        for cidx, conn in enumerate(connectors):
            u_meta = conn["user"]
            p_meta = conn["props"]
            c_id = conn["id"]
            b_um = to_um(conn["begin_in"])
            e_um = to_um(conn["end_in"])
            glued = connects_map.get(c_id, {})

            src_inst: str | None = None
            dst_inst: str | None = None
            matched_by = "glued"

            if glued.get("begin") in shape_id_to_inst:
                src_inst = shape_id_to_inst[glued["begin"]]
            if glued.get("end") in shape_id_to_inst:
                dst_inst = shape_id_to_inst[glued["end"]]

            # Round-trip fallback if user did not detach endpoints
            if not src_inst and u_meta.get("da_src_inst") and (
                u_meta["da_src_inst"] == TOP_IO_INST or u_meta["da_src_inst"] in block_bbox_um_by_inst
            ):
                src_inst = u_meta["da_src_inst"]
                matched_by = "roundtrip"
            if not dst_inst and u_meta.get("da_dst_inst") and (
                u_meta["da_dst_inst"] == TOP_IO_INST or u_meta["da_dst_inst"] in block_bbox_um_by_inst
            ):
                dst_inst = u_meta["da_dst_inst"]
                matched_by = "roundtrip"

            # Spatial proximity fallback for unglued hand-drawn connectors
            if not src_inst:
                src_inst = _match_endpoint_spatial(b_um)
                matched_by = "spatial"
            if not dst_inst:
                dst_inst = _match_endpoint_spatial(e_um)
                matched_by = "spatial"

            if not src_inst or not dst_inst or src_inst == dst_inst:
                unmatched_conn_count += 1
                continue

            parsed_bname, parsed_proto, parsed_bw = _parse_bus_label_text(conn["text"])
            bus_name = (
                (p_meta.get("BusName") or "").strip()
                or parsed_bname
                or (u_meta.get("da_bus_name") or "").strip()
                or f"bus_{cidx + 1}"
            )
            raw_proto = (
                (p_meta.get("Protocol") or "").strip().upper()
                or (u_meta.get("da_protocol") or "").strip().upper()
                or (parsed_proto or _infer_protocol(bus_name))
            )
            protocol: TopBusProtocol = raw_proto if raw_proto in VALID_PROTOCOLS else "OTHER"
            raw_bw = p_meta.get("BitWidth") or (str(parsed_bw) if parsed_bw else "") or u_meta.get("da_bit_width") or "32"
            bit_width = max(1, min(200_000, int(_safe_float(raw_bw, 32.0))))

            src_side = u_meta.get("da_src_side") or (
                _infer_side_from_bbox(b_um[0], b_um[1], block_bbox_um_by_inst[src_inst])
                if src_inst in block_bbox_um_by_inst else None
            )
            dst_side = u_meta.get("da_dst_side") or (
                _infer_side_from_bbox(e_um[0], e_um[1], block_bbox_um_by_inst[dst_inst])
                if dst_inst in block_bbox_um_by_inst else None
            )
            src_local_xy = None
            dst_local_xy = None
            if u_meta.get("da_src_local_xy"):
                parts = [_safe_float(x) for x in u_meta["da_src_local_xy"].split(",")]
                if len(parts) >= 2:
                    src_local_xy = [parts[0], parts[1]]
            if u_meta.get("da_dst_local_xy"):
                parts = [_safe_float(x) for x in u_meta["da_dst_local_xy"].split(",")]
                if len(parts) >= 2:
                    dst_local_xy = [parts[0], parts[1]]

            raw_src = u_meta.get("da_source") or "manual"
            link_source: Literal["corporate", "manual", "csv"] = (
                raw_src if raw_src in ("corporate", "manual", "csv") else "manual"
            )

            bus_links_out.append({
                "id": u_meta.get("da_bus_id") or f"visio_bus_{c_id}",
                "bus_name": bus_name[:200],
                "protocol": protocol,
                "src_inst": src_inst,
                "dst_inst": dst_inst,
                "bit_width": bit_width,
                "src_local_xy": src_local_xy,
                "dst_local_xy": dst_local_xy,
                "src_side": src_side if src_side in ("L", "R", "B", "T") else None,
                "dst_side": dst_side if dst_side in ("L", "R", "B", "T") else None,
                "src_pins": [],
                "dst_pins": [],
                "source": link_source,
                "color": u_meta.get("da_color") or conn["color"],
                "note": (u_meta.get("da_note") or "")[:400],
                "_visio_shape_id": c_id,
                "_matched_by": matched_by,
            })

        if unmatched_conn_count > 0:
            warnings.append(f"블록에 연결되지 않은 선/커넥터 {unmatched_conn_count}건은 버스 목록에서 제외했습니다.")

        default_title = (
            ps_user.get("da_title")
            or re.sub(r"\.vsdx$", "", req.filename, flags=re.I)
            or page["name"]
            or "Visio Imported TOP Plan"
        )
        included_count = sum(1 for sb in subblocks_out if sb["_included"])
        excluded_count = len(subblocks_out) - included_count
        polygon_count = sum(1 for sb in subblocks_out if sb["_included"] and sb["_is_polygon"])

        return {
            "is_design_atlas_roundtrip": is_roundtrip,
            "pages": [
                {
                    "index": i,
                    "id": p["id"],
                    "name": p["name"],
                    "is_design_atlas": p["is_design_atlas"],
                    "shape_count": p["shape_count"],
                    "page_width_in": p["page_width_in"],
                    "page_height_in": p["page_height_in"],
                    "drawing_unit": p["drawing_unit"],
                }
                for i, p in enumerate(usable_pages)
            ],
            "selected_page_index": sel_idx,
            "scale_info": {
                "um_per_in_x": round(um_per_in_x, 4),
                "um_per_in_y": round(um_per_in_y, 4),
                "um_per_mm_x": round(um_per_in_x / MM_PER_INCH, 4),
                "um_per_mm_y": round(um_per_in_y / MM_PER_INCH, 4),
                "page_scale_in": page["page_scale_in"],
                "drawing_scale_in": page["drawing_scale_in"],
                "drawing_unit": page["drawing_unit"],
                "source": scale_source,
                "label": scale_label,
            },
            "die_candidates": [
                {
                    "shape_id": dc["shape_id"],
                    "label": dc["label"],
                    "enclosed_count": dc["enclosed_count"],
                    "is_roundtrip_die": dc["is_roundtrip_die"],
                    "width_in": dc["width_in"],
                    "height_in": dc["height_in"],
                }
                for dc in die_candidates[:20]
            ],
            "selected_die_shape_id": die_shape["id"] if die_shape is not None else None,
            "plan_meta": {
                "title": default_title[:200],
                "note": (ps_user.get("da_note") or f"Imported from Visio ({req.filename} / {page['name']})")[:2000],
                "die_width_um": die_width_um,
                "die_height_um": die_height_um,
                "die_polygon": die_polygon_um,
                "target_util_pct": max(10.0, min(98.0, _safe_float(ps_user.get("da_target_util_pct"), 70.0))),
                "base_fp_version_id": ps_user.get("da_base_fp_version_id") or None,
            },
            "subblocks": subblocks_out,
            "bus_links": bus_links_out,
            "top_pins": top_pins_out,
            "pads": pads_out,
            "warnings": warnings,
            "stats": {
                "total_shapes": len(parsed_shapes),
                "block_count": included_count,
                "excluded_count": excluded_count,
                "polygon_count": polygon_count,
                "bus_count": len(bus_links_out),
                "pin_count": len(top_pins_out),
            },
        }
