"""Native Microsoft Visio (.vsdx) OOXML export generator for TOP Floorplan Planning."""
from __future__ import annotations

import datetime as _dt
import io
import json
import math
import re
import xml.etree.ElementTree as ET
import zipfile
from typing import Any

from .visio_geometry import (
    CP_NS,
    CT_NS,
    DA_VSDX_FORMAT,
    DC_NS,
    DCTERMS_NS,
    EP_NS,
    LAYER_ANNOTATIONS,
    LAYER_BUSES,
    LAYER_DIE,
    LAYER_HALO,
    LAYER_INTERNAL_MACROS,
    LAYER_MACROS,
    LAYER_PADS,
    LAYER_SUBBLOCKS,
    LAYER_TOP_PINS,
    MM_PER_INCH,
    PAGE_SIZES_IN,
    PKG_REL_NS,
    PT_PER_INCH,
    REL_NS,
    TOP_IO_INST,
    TOP_SUBBLOCK_PALETTE,
    VISIO_DEFAULT_COLORS,
    VISIO_LAYERS,
    VISIO_NS,
    XSI_NS,
    TopVisioExportOptions,
    VisioVsdxError,
    _XML_SER_LOCK,
    _assign_bus_colors,
    _compute_sb_util_pct,
    _leaf_inst_name,
    _normalize_hex_color,
    _tint_hex_with_white,
    is_axis_aligned_rectangle,
    oriented_size,
    polygon_area,
    subblock_world_polygon,
    transform_local_to_world,
)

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
