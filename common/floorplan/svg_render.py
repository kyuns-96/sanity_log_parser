"""Self-contained SVG floorplan renderer and pure-Python 8-bit PNG snapshot encoder."""
from __future__ import annotations

from html import escape
import struct
from typing import Any
import zlib

from .models import (
    DatapathFlow,
    FloorplanScene,
    MacroBox,
    MacroOverride,
    ReviewPin,
    largest_interior_rect,
    offset_polygon_halo,
    oriented_size,
    pin1_corner_offset,
    point_in_polygon,
)

BIST_PALETTE: tuple[str, ...] = (
    "#2563eb", "#dc2626", "#16a34a", "#d97706", "#9333ea",
    "#0891b2", "#db2777", "#4f46e5", "#65a30d", "#ea580c",
)

KIND_FILL: dict[str, tuple[str, str]] = {
    "sram": ("#dbeafe", "#1d4ed8"),
    "ip": ("#fef3c7", "#b45309"),
    "subblock": ("#e0e7ff", "#4338ca"),
    "macro": ("#f1f5f9", "#475569"),
}


def _build_bist_controller_lookup(
    scene: FloorplanScene,
    macros: list[MacroBox],
) -> list[tuple[str, str]]:
    """Return `(normalized_controller_path, bist_group)` sorted longest-first."""
    by_ctrl: dict[str, str] = {}
    for b in scene.bist_summary:
        if b.controller:
            clean = b.controller.strip().strip("/.")
            if clean:
                by_ctrl.setdefault(clean, b.bist_group)
    for m in macros:
        if m.bist_group and m.bist_controller:
            clean = m.bist_controller.strip().strip("/.")
            if clean:
                by_ctrl.setdefault(clean, m.bist_group)
    return sorted(by_ctrl.items(), key=lambda kv: (-len(kv[0]), kv[0]))


def _match_bist_controller_group(path: str, ctrl_lookup: list[tuple[str, str]]) -> str | None:
    if not path or not ctrl_lookup:
        return None
    norm = path.strip().strip("/.")
    if not norm:
        return None
    leaf = norm.rsplit("/", 1)[-1].rsplit(".", 1)[-1]
    for ctrl, grp in ctrl_lookup:
        if norm == ctrl or norm.startswith(ctrl + "/") or norm.startswith(ctrl + "."):
            return grp
        if "/" not in ctrl and "." not in ctrl and leaf == ctrl:
            return grp
    return None


def apply_overrides(scene: FloorplanScene, overrides: list[MacroOverride] | None) -> list[MacroBox]:
    if not overrides:
        return list(scene.macros)
    by_name = {ov.inst_name: ov for ov in overrides}
    out: list[MacroBox] = []
    for m in scene.macros:
        ov = by_name.get(m.inst_name)
        if ov is None:
            out.append(m)
        else:
            out.append(
                m.model_copy(
                    update={
                        "llx": ov.llx,
                        "lly": ov.lly,
                        "orient": ov.orient,
                        **({"halo_um": ov.halo_um} if ov.halo_um is not None else {}),
                    }
                )
            )
    return out


def render_scene_svg(
    scene: FloorplanScene,
    *,
    mode: str = "overview",
    placement_overrides: list[MacroOverride] | None = None,
    datapaths: list[DatapathFlow] | None = None,
    review_pins: list[ReviewPin] | None = None,
) -> bytes:
    """Render a clean, standalone SVG document in micron coordinates (Y flipped for CAD origin)."""
    x0, y0, x1, y1 = scene.die_bbox
    w = max(x1 - x0, 10.0)
    h = max(y1 - y0, 10.0)
    pad = max(w, h) * 0.04
    vb_x = x0 - pad
    vb_y = -y1 - pad
    vb_w = w + pad * 2
    vb_h = h + pad * 2

    def sy(y_val: float) -> float:
        return -y_val

    bist_colors = {
        b.bist_group: BIST_PALETTE[idx % len(BIST_PALETTE)]
        for idx, b in enumerate(scene.bist_summary)
    }
    macros = apply_overrides(scene, placement_overrides)
    bist_ctrl_lookup = _build_bist_controller_lookup(scene, macros) if mode == "bist" and bist_colors else []

    parts = [
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="{vb_x:.2f} {vb_y:.2f} {vb_w:.2f} {vb_h:.2f}" '
        f'width="1600" height="{max(600, int(round(1600 * vb_h / vb_w)))}" '
        f'style="background:#f8fafc;font-family:monospace">',
        f'<title>{escape(scene.design_name)} ({escape(scene.fp_ver)})</title>',
    ]

    # Die boundary
    pts_attr = " ".join(f"{px:.2f},{sy(py):.2f}" for px, py in scene.die_polygon)
    parts.append(f'<g data-layer="die"><polygon points="{pts_attr}" fill="#ffffff" stroke="#0f172a" stroke-width="{max(w, h) * 0.0025:.2f}"/></g>')

    # Coarse std-cell density
    gsize = scene.density_grid_size
    if scene.density_grid and len(scene.density_grid) == gsize * gsize:
        tw = w / gsize
        th = h / gsize
        d_parts = ['<g data-layer="density">']
        for gy in range(gsize):
            for gx in range(gsize):
                val = scene.density_grid[gy * gsize + gx]
                if val < 10:
                    continue
                alpha = min(0.32, val / 280.0)
                rx = x0 + gx * tw
                ry = sy(y0 + (gy + 1) * th)
                d_parts.append(f'<rect x="{rx:.2f}" y="{ry:.2f}" width="{tw:.2f}" height="{th:.2f}" fill="rgba(14,116,144,{alpha:.2f})"/>')
        d_parts.append("</g>")
        parts.append("".join(d_parts))

    # Regions & blockages
    if scene.regions:
        r_parts = ['<g data-layer="regions">']
        for reg in scene.regions:
            rpts = " ".join(f"{px:.2f},{sy(py):.2f}" for px, py in reg.points)
            if reg.kind in ("blockage", "soft_blockage"):
                r_parts.append(f'<polygon points="{rpts}" fill="rgba(239,68,68,0.10)" stroke="#ef4444" stroke-dasharray="4 3" stroke-width="{max(w, h) * 0.0012:.2f}"/>')
            else:
                r_parts.append(f'<polygon points="{rpts}" fill="rgba(99,102,241,0.08)" stroke="#6366f1" stroke-width="{max(w, h) * 0.0015:.2f}"/>')
        r_parts.append("</g>")
        parts.append("".join(r_parts))

    # BIST controller std-cell regions (colored together with their BIST group memories)
    bist_ctrl_regions: dict[str, list[Any]] = {}
    if mode == "bist" and bist_ctrl_lookup and scene.module_regions:
        c_parts = ['<g data-layer="bist-controllers">']
        for mr in scene.module_regions:
            grp = _match_bist_controller_group(mr.hier_path, bist_ctrl_lookup)
            if not grp or grp not in bist_colors:
                continue
            bist_ctrl_regions.setdefault(grp, []).append(mr)
            col = bist_colors[grp]
            if mr.bins and mr.bins_grid_size > 0:
                gsz = mr.bins_grid_size
                tw = w / gsz
                th = h / gsz
                for bx, by, permille in mr.bins:
                    alpha = min(0.55, max(0.18, (permille / 1000.0) * 0.65))
                    rx = x0 + bx * tw
                    ry = sy(y0 + (by + 1) * th)
                    c_parts.append(
                        f'<rect x="{rx:.2f}" y="{ry:.2f}" width="{tw:.2f}" height="{th:.2f}" '
                        f'fill="{col}" fill-opacity="{alpha:.2f}"/>'
                    )
            else:
                rw = max(mr.p90_x - mr.p10_x, max(w, h) * 0.012)
                rh = max(mr.p90_y - mr.p10_y, max(w, h) * 0.012)
                c_parts.append(
                    f'<rect x="{mr.p10_x:.2f}" y="{sy(mr.p10_y + rh):.2f}" width="{rw:.2f}" height="{rh:.2f}" '
                    f'fill="{col}" fill-opacity="0.32" stroke="{col}" stroke-width="{max(w, h) * 0.0012:.2f}"/>'
                )
        c_parts.append("</g>")
        if len(c_parts) > 2:
            parts.append("".join(c_parts))

    # Macros / SRAMs / Subblocks
    m_parts = ['<g data-layer="macros">']
    stroke_w = max(w, h) * 0.0016
    bist_macro_group_by_inst: dict[str, str] = {}
    for m in macros:
        ow, oh = oriented_size(m.width, m.height, m.orient)
        rx = m.llx
        ry = sy(m.lly + oh)
        is_poly = bool(m.polygon and len(m.polygon) >= 3)
        world_poly = m.world_polygon() if is_poly else []
        eff_bist_group = (
            m.bist_group
            if (mode == "bist" and m.bist_group and m.bist_group in bist_colors)
            else (_match_bist_controller_group(m.inst_name, bist_ctrl_lookup) if mode == "bist" else None)
        )
        if eff_bist_group and eff_bist_group in bist_colors:
            bist_macro_group_by_inst[m.inst_name] = eff_bist_group
            stroke = bist_colors[eff_bist_group]
            fill = stroke + "45"
        else:
            fill, stroke = KIND_FILL.get(m.kind, KIND_FILL["macro"])
        hl, hb, hr, ht = m.halo_um
        if any(v > 0 for v in m.halo_um):
            if is_poly:
                halo_pts = " ".join(
                    f"{hx:.2f},{sy(hy):.2f}" for hx, hy in offset_polygon_halo(world_poly, m.halo_um)
                )
                m_parts.append(
                    f'<polygon points="{halo_pts}" fill="none" stroke="#94a3b8" stroke-dasharray="3 3" stroke-width="{stroke_w * 0.7:.2f}"/>'
                )
            else:
                m_parts.append(
                    f'<rect x="{rx - hl:.2f}" y="{ry - ht:.2f}" width="{ow + hl + hr:.2f}" height="{oh + hb + ht:.2f}" '
                    f'fill="none" stroke="#94a3b8" stroke-dasharray="3 3" stroke-width="{stroke_w * 0.7:.2f}"/>'
                )
        if is_poly:
            poly_pts = " ".join(f"{pxu:.2f},{sy(pyu):.2f}" for pxu, pyu in world_poly)
            m_parts.append(
                f'<polygon data-inst="{escape(m.inst_name)}" data-bist="{escape(m.bist_group or "")}" '
                f'points="{poly_pts}" fill="{fill}" stroke="{stroke}" stroke-width="{stroke_w:.2f}" stroke-linejoin="miter"/>'
            )
        else:
            m_parts.append(
                f'<rect data-inst="{escape(m.inst_name)}" data-bist="{escape(m.bist_group or "")}" '
                f'x="{rx:.2f}" y="{ry:.2f}" width="{ow:.2f}" height="{oh:.2f}" fill="{fill}" stroke="{stroke}" stroke-width="{stroke_w:.2f}"/>'
            )
        # Orientation notch at pin-1 corner (snap to nearest polygon vertex if pin-1 corner is notched out)
        dx, dy = pin1_corner_offset(m.width, m.height, m.orient)
        p1x, p1y = m.llx + dx, m.lly + dy
        if is_poly and not point_in_polygon(p1x, p1y, world_poly, include_boundary=True, eps=0.05):
            p1x, p1y = min(world_poly, key=lambda pt: (pt[0] - p1x) ** 2 + (pt[1] - p1y) ** 2)
        px = p1x
        py = sy(p1y)
        notch = min(ow, oh) * 0.18
        m_parts.append(f'<circle cx="{px:.2f}" cy="{py:.2f}" r="{max(notch * 0.45, stroke_w * 1.3):.2f}" fill="{stroke}"/>')
        short_label = m.inst_name.rsplit("/", 1)[-1]
        if is_poly:
            lx0, ly0, lx1, ly1 = largest_interior_rect(world_poly)
            lw, lh = max(lx1 - lx0, 1.0), max(ly1 - ly0, 1.0)
            lcx, lcy = 0.5 * (lx0 + lx1), sy(0.5 * (ly0 + ly1))
        else:
            lw, lh = ow, oh
            lcx, lcy = rx + ow * 0.5, ry + oh * 0.5
        font_sz = max(min(lw / max(len(short_label) * 0.68, 4), lh * 0.34), max(w, h) * 0.008)
        if min(lw, lh) >= max(w, h) * 0.022:
            m_parts.append(
                f'<text x="{lcx:.2f}" y="{lcy + font_sz * 0.34:.2f}" text-anchor="middle" '
                f'font-size="{font_sz:.2f}" fill="#0f172a">{escape(short_label[:26])}</text>'
            )
    m_parts.append("</g>")
    parts.append("".join(m_parts))

    # Inst-group style BIST group pill labels in bist mode (no dashed bounding boxes)
    if mode == "bist" and scene.bist_summary:
        unit_per_px = max(vb_w / 1600.0, 1e-4)
        pill_h = 20.0 * unit_per_px
        font_sz = 11.0 * unit_per_px
        bar_w = 3.0 * unit_per_px
        dot_r = 3.0 * unit_per_px
        rad = 4.0 * unit_per_px
        b_parts = ['<g data-layer="bist-labels">']
        placed_pills: list[tuple[float, float, float, float]] = []
        for b in scene.bist_summary:
            members = [m for m in macros if bist_macro_group_by_inst.get(m.inst_name) == b.bist_group]
            ctrl_regs = bist_ctrl_regions.get(b.bist_group, [])
            if not members and not ctrl_regs:
                continue
            sum_wx = 0.0
            sum_wy = 0.0
            sum_w = 0.0
            for m in members:
                ow, oh = oriented_size(m.width, m.height, m.orient)
                m_area = max(1.0, ow * oh)
                sum_wx += (m.llx + ow * 0.5) * m_area
                sum_wy += (m.lly + oh * 0.5) * m_area
                sum_w += m_area
            for mr in ctrl_regs:
                mr_w = max(1.0, mr.area_um2 or float(mr.cell_count or 1))
                sum_wx += mr.cx * mr_w
                sum_wy += mr.cy * mr_w
                sum_w += mr_w
            if sum_w <= 0.0:
                continue
            ax = sum_wx / sum_w
            ay = sy(sum_wy / sum_w)
            col = bist_colors.get(b.bist_group, "#2563eb")
            label_text = b.bist_group[:32]
            pill_w = min(200.0 * unit_per_px, max(48.0 * unit_per_px, (len(label_text) * 6.8 + 22.0) * unit_per_px))
            slots = [
                (ax - pill_w * 0.5, ay - pill_h * 0.5),
                (ax - pill_w * 0.5, ay - pill_h - 6.0 * unit_per_px),
                (ax - pill_w * 0.5, ay + 6.0 * unit_per_px),
                (ax + pill_w * 0.5 + 8.0 * unit_per_px, ay - pill_h * 0.5),
                (ax - pill_w * 1.5 - 8.0 * unit_per_px, ay - pill_h * 0.5),
            ]
            px_val, py_val = slots[0]
            pad_u = 3.0 * unit_per_px
            for sx_c, sy_c in slots:
                cx0 = max(vb_x + pad_u, min(vb_x + vb_w - pill_w - pad_u, sx_c))
                cy0 = max(vb_y + pad_u, min(vb_y + vb_h - pill_h - pad_u, sy_c))
                if not any(
                    cx0 < bx1 + pad_u and cx0 + pill_w + pad_u > bx0 and cy0 < by1 + pad_u and cy0 + pill_h + pad_u > by0
                    for bx0, by0, bx1, by1 in placed_pills
                ):
                    px_val, py_val = cx0, cy0
                    break
            placed_pills.append((px_val, py_val, px_val + pill_w, py_val + pill_h))
            b_parts.append(
                f'<g data-bist-label="{escape(b.bist_group)}">'
                f'<rect x="{px_val:.2f}" y="{py_val:.2f}" width="{pill_w:.2f}" height="{pill_h:.2f}" rx="{rad:.2f}" '
                f'fill="#ffffff" fill-opacity="0.94" stroke="#cbd5e1" stroke-width="{unit_per_px:.2f}"/>'
                f'<rect x="{px_val:.2f}" y="{py_val:.2f}" width="{bar_w:.2f}" height="{pill_h:.2f}" rx="{bar_w * 0.4:.2f}" fill="{col}"/>'
                f'<circle cx="{px_val + 9.0 * unit_per_px:.2f}" cy="{py_val + pill_h * 0.5:.2f}" r="{dot_r:.2f}" fill="{col}"/>'
                f'<text x="{px_val + 16.0 * unit_per_px:.2f}" y="{py_val + pill_h * 0.5 + font_sz * 0.34:.2f}" '
                f'font-size="{font_sz:.2f}" font-weight="700" fill="#0f172a">{escape(label_text)}</text>'
                f'</g>'
            )
        b_parts.append("</g>")
        parts.append("".join(b_parts))

    # IO Pins (Fusion Compiler square [I]/[O]/[IO]/[F] markers)
    if scene.pins:
        pin_scale = max(vb_w, vb_h) / 1600.0
        p_parts = ['<g data-layer="pins">']
        for p in scene.pins[:1200]:
            d_up = str(p.direction or "").strip().upper()
            if d_up in ("INPUT", "IN"):
                pcol = "#16a34a"
                glyph_d = "M-2-3.2H2M0-3.2V3.2M-2 3.2H2"
                glyph_sw = "1.4"
            elif d_up in ("OUTPUT", "OUT"):
                pcol = "#ea580c"
                glyph_d = "M-2.35-1.2A2.35 2 0 0 1 2.35-1.2V1.2A2.35 2 0 0 1-2.35 1.2Z"
                glyph_sw = "1.4"
            elif d_up == "FEEDTHRU":
                pcol = "#64748b"
                glyph_d = "M2.1-3.2H-2V3.2M-2 0H1.4"
                glyph_sw = "1.4"
            else:
                pcol = "#64748b"
                glyph_d = "M-4.05-2.9H-2.25M-3.15-2.9V2.9M-4.05 2.9H-2.25M-0.15-1A2.05 1.9 0 0 1 3.95-1V1A2.05 1.9 0 0 1-0.15 1Z"
                glyph_sw = "1.15"
            p_parts.append(
                f'<g transform="translate({p.x:.2f} {sy(p.y):.2f}) scale({pin_scale:.4f})">'
                f'<rect x="-6.5" y="-6.5" width="13" height="13" rx="1.25" fill="#ffffff" stroke="{pcol}" stroke-width="1.3"/>'
                f'<path d="{glyph_d}" fill="none" stroke="{pcol}" stroke-width="{glyph_sw}" stroke-linecap="round" stroke-linejoin="round"/>'
                f'</g>'
            )
        p_parts.append("</g>")
        parts.append("".join(p_parts))

    # Datapath flows
    if datapaths:
        dp_parts = ['<g data-layer="datapaths">']
        lw = max(w, h) * 0.004
        for dp in datapaths:
            pts = " ".join(f"{float(wp['x']):.2f},{sy(float(wp['y'])):.2f}" for wp in dp.waypoints if "x" in wp and "y" in wp)
            if pts:
                dp_parts.append(f'<polyline points="{pts}" fill="none" stroke="{escape(dp.color)}" stroke-width="{lw:.2f}" stroke-linecap="round" stroke-linejoin="round"/>')
        dp_parts.append("</g>")
        parts.append("".join(dp_parts))

    # Review pins
    if review_pins:
        rp_parts = ['<g data-layer="review-pins">']
        rad = max(w, h) * 0.014
        for pin in review_pins:
            col = "#dc2626" if pin.severity == "ACTION" else ("#d97706" if pin.severity == "WARN" else "#16a34a")
            rp_parts.append(
                f'<circle cx="{pin.x:.2f}" cy="{sy(pin.y):.2f}" r="{rad:.2f}" fill="{col}" stroke="#ffffff" stroke-width="{rad * 0.2:.2f}"/>'
                f'<text x="{pin.x:.2f}" y="{sy(pin.y) + rad * 0.36:.2f}" text-anchor="middle" font-size="{rad * 1.05:.2f}" font-weight="700" fill="#ffffff">{pin.number}</text>'
            )
        rp_parts.append("</g>")
        parts.append("".join(rp_parts))

    parts.append("</svg>")
    return "".join(parts).encode("utf-8")


# Minimal 5x7 ASCII bitmap font for crisp pin numbers & labels in 8-bit PNG snapshots
_DIGITS_5X7: dict[str, tuple[int, ...]] = {
    "0": (0b01110, 0b10001, 0b10011, 0b10101, 0b11001, 0b10001, 0b01110),
    "1": (0b00100, 0b01100, 0b00100, 0b00100, 0b00100, 0b00100, 0b01110),
    "2": (0b01110, 0b10001, 0b00001, 0b00110, 0b01000, 0b10000, 0b11111),
    "3": (0b11110, 0b00001, 0b00001, 0b01110, 0b00001, 0b00001, 0b11110),
    "4": (0b00010, 0b00110, 0b01010, 0b10010, 0b11111, 0b00010, 0b00010),
    "5": (0b11111, 0b10000, 0b11110, 0b00001, 0b00001, 0b10001, 0b01110),
    "6": (0b00110, 0b01000, 0b10000, 0b11110, 0b10001, 0b10001, 0b01110),
    "7": (0b11111, 0b00001, 0b00010, 0b00100, 0b01000, 0b01000, 0b01000),
    "8": (0b01110, 0b10001, 0b10001, 0b01110, 0b10001, 0b10001, 0b01110),
    "9": (0b01110, 0b10001, 0b10001, 0b01111, 0b00001, 0b00010, 0b01100),
    "#": (0b01010, 0b11111, 0b01010, 0b01010, 0b11111, 0b01010, 0b00000),
}


def _png_chunk(tag: bytes, payload: bytes) -> bytes:
    return struct.pack(">I", len(payload)) + tag + payload + struct.pack(">I", zlib.crc32(tag + payload) & 0xFFFFFFFF)


def render_scene_png(
    scene: FloorplanScene,
    *,
    mode: str = "overview",
    placement_overrides: list[MacroOverride] | None = None,
    datapaths: list[DatapathFlow] | None = None,
    review_pins: list[ReviewPin] | None = None,
    max_dim: int = 1200,
) -> bytes:
    """Pure-Python 8-bit indexed PNG renderer (~30-140 KB per snapshot, zero external dependencies)."""
    palette_rgb: list[tuple[int, int, int]] = [
        (248, 250, 252),  # 0: canvas bg
        (255, 255, 255),  # 1: die bg
        (15, 23, 42),     # 2: dark ink / die border
        (219, 234, 254),  # 3: sram fill
        (29, 78, 216),    # 4: sram border
        (254, 243, 199),  # 5: ip fill
        (180, 83, 9),     # 6: ip border
        (224, 231, 255),  # 7: subblock fill
        (67, 56, 202),    # 8: subblock border
        (254, 226, 226),  # 9: blockage fill
        (220, 38, 38),    # 10: red / ACTION
        (217, 119, 6),    # 11: amber / WARN
        (22, 163, 74),    # 12: green / PASS
        (224, 242, 254),  # 13: density light
        (186, 230, 253),  # 14: density med
        (100, 116, 139),  # 15: muted slate
        # 16..25: BIST group strokes, 26..35: BIST group soft fills
        (37, 99, 235), (220, 38, 38), (22, 163, 74), (217, 119, 6), (147, 51, 234),
        (8, 145, 178), (219, 39, 119), (79, 70, 229), (101, 163, 13), (234, 88, 12),
        (219, 234, 254), (254, 226, 226), (220, 252, 231), (254, 243, 199), (243, 232, 255),
        (207, 250, 254), (252, 231, 243), (224, 231, 255), (236, 252, 203), (255, 237, 213),
    ]

    x0, y0, x1, y1 = scene.die_bbox
    dw = max(x1 - x0, 10.0)
    dh = max(y1 - y0, 10.0)
    pad = max(dw, dh) * 0.05
    ux0, uy0, ux1, uy1 = x0 - pad, y0 - pad, x1 + pad, y1 + pad
    uw, uh = ux1 - ux0, uy1 - uy0
    if uw >= uh:
        img_w = max_dim
        img_h = max(360, int(round(max_dim * uh / uw)))
    else:
        img_h = max_dim
        img_w = max(360, int(round(max_dim * uw / uh)))

    buf = bytearray(img_w * img_h)  # initialized to 0 (canvas bg)

    def to_px(ux: float, uy: float) -> tuple[int, int]:
        px = int(round((ux - ux0) / uw * (img_w - 1)))
        py = int(round((uy1 - uy) / uh * (img_h - 1)))
        return max(0, min(img_w - 1, px)), max(0, min(img_h - 1, py))

    def fill_rect(px0: int, py0: int, px1: int, py1: int, col: int) -> None:
        lx, rx = max(0, min(px0, px1)), min(img_w - 1, max(px0, px1))
        ty, by = max(0, min(py0, py1)), min(img_h - 1, max(py0, py1))
        if lx > rx or ty > by:
            return
        span = rx - lx + 1
        row_bytes = bytes([col]) * span
        for yy in range(ty, by + 1):
            off = yy * img_w + lx
            buf[off : off + span] = row_bytes

    def stroke_rect(px0: int, py0: int, px1: int, py1: int, col: int, thick: int = 2) -> None:
        lx, rx = min(px0, px1), max(px0, px1)
        ty, by = min(py0, py1), max(py0, py1)
        fill_rect(lx, ty, rx, ty + thick - 1, col)
        fill_rect(lx, by - thick + 1, rx, by, col)
        fill_rect(lx, ty, lx + thick - 1, by, col)
        fill_rect(rx - thick + 1, ty, rx, by, col)

    def draw_line(ax: int, ay: int, bx: int, by: int, col: int, thick: int = 2) -> None:
        steps = max(abs(bx - ax), abs(by - ay), 1)
        half = thick // 2
        for s in range(steps + 1):
            cx = ax + (bx - ax) * s // steps
            cy = ay + (by - ay) * s // steps
            fill_rect(cx - half, cy - half, cx + half, cy + half, col)

    def fill_polygon(pts_px: list[tuple[int, int]], col: int) -> None:
        pn = len(pts_px)
        if pn < 3:
            return
        min_y = max(0, min(p[1] for p in pts_px))
        max_y = min(img_h - 1, max(p[1] for p in pts_px))
        for yy in range(min_y, max_y + 1):
            ym = yy + 0.5
            xs_hit: list[float] = []
            for i in range(pn):
                ax, ay = pts_px[i]
                bx, by = pts_px[(i + 1) % pn]
                if (ay <= ym < by) or (by <= ym < ay):
                    xs_hit.append(ax + (ym - ay) * (bx - ax) / (by - ay))
            if len(xs_hit) < 2:
                continue
            xs_hit.sort()
            row_off = yy * img_w
            for k in range(0, len(xs_hit) - 1, 2):
                lx = max(0, int(xs_hit[k]))
                rx = min(img_w - 1, int(xs_hit[k + 1]))
                if lx <= rx:
                    buf[row_off + lx : row_off + rx + 1] = bytes([col]) * (rx - lx + 1)

    def stroke_polygon(pts_px: list[tuple[int, int]], col: int, thick: int = 2) -> None:
        pn = len(pts_px)
        for i in range(pn):
            ax, ay = pts_px[i]
            bx, by = pts_px[(i + 1) % pn]
            draw_line(ax, ay, bx, by, col, thick=thick)

    # Die boundary (supports polygonal Die as well as rectangular)
    die_pts_px = [to_px(pxu, pyu) for pxu, pyu in scene.die_polygon] if len(scene.die_polygon) >= 3 else []
    dx0, dy0 = to_px(x0, y1)
    dx1, dy1 = to_px(x1, y0)
    if len(die_pts_px) > 4:
        fill_polygon(die_pts_px, 1)
    else:
        fill_rect(dx0, dy0, dx1, dy1, 1)

    # Density
    gsize = scene.density_grid_size
    if scene.density_grid and len(scene.density_grid) == gsize * gsize:
        tw, th = dw / gsize, dh / gsize
        for gy in range(gsize):
            for gx in range(gsize):
                val = scene.density_grid[gy * gsize + gx]
                if val < 20:
                    continue
                col = 14 if val >= 55 else 13
                p0x, p0y = to_px(x0 + gx * tw, y0 + (gy + 1) * th)
                p1x, p1y = to_px(x0 + (gx + 1) * tw, y0 + gy * th)
                fill_rect(p0x, p0y, p1x, p1y, col)

    if len(die_pts_px) > 4:
        stroke_polygon(die_pts_px, 2, thick=2)
    else:
        stroke_rect(dx0, dy0, dx1, dy1, 2, thick=2)

    bist_idx = {b.bist_group: idx % 10 for idx, b in enumerate(scene.bist_summary)}
    macros = apply_overrides(scene, placement_overrides)
    bist_ctrl_lookup = _build_bist_controller_lookup(scene, macros) if mode == "bist" and bist_idx else []
    if mode == "bist" and bist_ctrl_lookup and scene.module_regions:
        for mr in scene.module_regions:
            grp = _match_bist_controller_group(mr.hier_path, bist_ctrl_lookup)
            if not grp or grp not in bist_idx:
                continue
            bi = bist_idx[grp]
            if mr.bins and mr.bins_grid_size > 0:
                gsz = mr.bins_grid_size
                tw, th = dw / gsz, dh / gsz
                for bx, by, _ in mr.bins:
                    p0x, p0y = to_px(x0 + bx * tw, y0 + (by + 1) * th)
                    p1x, p1y = to_px(x0 + (bx + 1) * tw, y0 + by * th)
                    fill_rect(p0x, p0y, p1x, p1y, 26 + bi)
            else:
                p0x, p0y = to_px(mr.p10_x, mr.p90_y)
                p1x, p1y = to_px(mr.p90_x, mr.p10_y)
                fill_rect(p0x, p0y, p1x, p1y, 26 + bi)
                stroke_rect(p0x, p0y, p1x, p1y, 16 + bi, thick=1)
    for m in macros:
        ow, oh = oriented_size(m.width, m.height, m.orient)
        mx0, my0 = to_px(m.llx, m.lly + oh)
        mx1, my1 = to_px(m.llx + ow, m.lly)
        eff_bist_group = (
            m.bist_group
            if (mode == "bist" and m.bist_group and m.bist_group in bist_idx)
            else (_match_bist_controller_group(m.inst_name, bist_ctrl_lookup) if mode == "bist" else None)
        )
        if eff_bist_group and eff_bist_group in bist_idx:
            bi = bist_idx[eff_bist_group]
            fcol, scol = 26 + bi, 16 + bi
        elif m.kind == "ip":
            fcol, scol = 5, 6
        elif m.kind == "subblock":
            fcol, scol = 7, 8
        else:
            fcol, scol = 3, 4
        is_poly = bool(m.polygon and len(m.polygon) >= 3)
        world_poly = m.world_polygon() if is_poly else []
        if is_poly:
            m_pts_px = [to_px(pxu, pyu) for pxu, pyu in world_poly]
            fill_polygon(m_pts_px, fcol)
            stroke_polygon(m_pts_px, scol, thick=2)
        else:
            fill_rect(mx0, my0, mx1, my1, fcol)
            stroke_rect(mx0, my0, mx1, my1, scol, thick=2)
        ox, oy = pin1_corner_offset(m.width, m.height, m.orient)
        p1x, p1y = m.llx + ox, m.lly + oy
        if is_poly and not point_in_polygon(p1x, p1y, world_poly, include_boundary=True, eps=0.05):
            p1x, p1y = min(world_poly, key=lambda pt: (pt[0] - p1x) ** 2 + (pt[1] - p1y) ** 2)
        nx, ny = to_px(p1x, p1y)
        fill_rect(nx - 3, ny - 3, nx + 3, ny + 3, scol)

    if datapaths:
        for dp in datapaths:
            wps = [wp for wp in dp.waypoints if "x" in wp and "y" in wp]
            for i in range(len(wps) - 1):
                ax, ay = to_px(float(wps[i]["x"]), float(wps[i]["y"]))
                bx, by = to_px(float(wps[i + 1]["x"]), float(wps[i + 1]["y"]))
                draw_line(ax, ay, bx, by, 16, thick=4)

    if review_pins:
        for pin in review_pins:
            px, py = to_px(pin.x, pin.y)
            pcol = 10 if pin.severity == "ACTION" else (11 if pin.severity == "WARN" else 12)
            fill_rect(px - 11, py - 9, px + 11, py + 9, pcol)
            stroke_rect(px - 11, py - 9, px + 11, py + 9, 1, thick=1)
            label = str(pin.number)
            start_x = px - (len(label) * 6 - 1) // 2
            for ci, ch in enumerate(label):
                glyph = _DIGITS_5X7.get(ch)
                if not glyph:
                    continue
                for gr, mask in enumerate(glyph):
                    for gc in range(5):
                        if mask & (1 << (4 - gc)):
                            gx = start_x + ci * 6 + gc
                            gy = py - 3 + gr
                            if 0 <= gx < img_w and 0 <= gy < img_h:
                                buf[gy * img_w + gx] = 1

    # Pack indexed 8-bit PNG (color_type=3)
    plte = b"".join(bytes(rgb) for rgb in palette_rgb)
    raw_scanlines = bytearray()
    for yy in range(img_h):
        raw_scanlines.append(0)  # filter type 0 (None)
        raw_scanlines.extend(buf[yy * img_w : (yy + 1) * img_w])
    ihdr = struct.pack(">IIBBBBB", img_w, img_h, 8, 3, 0, 0, 0)
    idat = zlib.compress(bytes(raw_scanlines), level=6)
    return (
        b"\x89PNG\r\n\x1a\n"
        + _png_chunk(b"IHDR", ihdr)
        + _png_chunk(b"PLTE", plte)
        + _png_chunk(b"IDAT", idat)
        + _png_chunk(b"IEND", b"")
    )
