"""Export Hard Macro (SRAM / IP / Sub-block / Custom Macro) placement proposals to Innovus Tcl, ICC2/FC Tcl, and Delta CSV."""
from __future__ import annotations

import csv
import io

from .models import (
    DEF_TO_ICC2_ORIENT,
    FloorplanScene,
    MacroBox,
    MacroOverride,
    offset_polygon_halo,
    oriented_size,
    point_in_polygon,
    polygons_overlap,
)


def is_macro_modified(orig: MacroBox, ov: MacroOverride | None) -> bool:
    if ov is None:
        return False
    if ov.unplaced:
        return True
    if abs(ov.llx - orig.llx) > 1e-3 or abs(ov.lly - orig.lly) > 1e-3 or ov.orient != orig.orient:
        return True
    if ov.halo_um is not None and any(abs(a - b) > 1e-3 for a, b in zip(ov.halo_um, orig.halo_um)):
        return True
    return False


def check_placement_collisions(
    scene: FloorplanScene,
    overrides: list[MacroOverride] | None,
) -> dict[str, list[str]]:
    """Verify Die boundary containment and Macro+Halo overlaps (polygon-aware) in real micron coordinates."""
    by_name = {ov.inst_name: ov for ov in (overrides or [])}
    x0, y0, x1, y1 = scene.die_bbox
    has_poly_die = len(scene.die_polygon) > 4
    out_of_bounds: list[str] = []
    unplaced: list[str] = []
    entries: list[tuple[str, float, float, float, float, bool, list[tuple[float, float]]]] = []
    for m in scene.macros:
        ov = by_name.get(m.inst_name)
        if ov and ov.unplaced:
            unplaced.append(m.inst_name)
            continue
        llx = ov.llx if ov else m.llx
        lly = ov.lly if ov else m.lly
        orient = ov.orient if ov else m.orient
        halo = ov.halo_um if (ov and ov.halo_um is not None) else m.halo_um
        ow, oh = oriented_size(m.width, m.height, orient)
        urx, ury = llx + ow, lly + oh
        is_poly = bool(m.polygon and len(m.polygon) >= 3)
        world_poly = m.world_polygon(llx=llx, lly=lly, orient=orient)
        if has_poly_die:
            if any(not point_in_polygon(px, py, scene.die_polygon, include_boundary=True, eps=0.02) for px, py in world_poly):
                out_of_bounds.append(m.inst_name)
        elif llx < x0 - 0.01 or lly < y0 - 0.01 or urx > x1 + 0.01 or ury > y1 + 0.01:
            out_of_bounds.append(m.inst_name)
        hl, hb, hr, ht = halo
        halo_poly = offset_polygon_halo(world_poly, halo) if (is_poly and any(v > 0 for v in halo)) else (
            world_poly
            if is_poly
            else [(llx - hl, lly - hb), (urx + hr, lly - hb), (urx + hr, ury + ht), (llx - hl, ury + ht)]
        )
        entries.append((m.inst_name, llx - hl, lly - hb, urx + hr, ury + ht, is_poly, halo_poly))

    overlaps: list[str] = []
    for i in range(len(entries)):
        n1, ax0, ay0, ax1, ay1, p1, poly1 = entries[i]
        for j in range(i + 1, len(entries)):
            n2, bx0, by0, bx1, by1, p2, poly2 = entries[j]
            if ax0 < bx1 - 0.01 and ax1 > bx0 + 0.01 and ay0 < by1 - 0.01 and ay1 > by0 + 0.01:
                if (p1 or p2) and not polygons_overlap(poly1, poly2, eps=0.01):
                    continue
                overlaps.append(f"{n1} <-> {n2}")
    return {"out_of_bounds": out_of_bounds, "overlaps": overlaps, "unplaced": unplaced}


def export_innovus_tcl(
    scene: FloorplanScene,
    overrides: list[MacroOverride],
    *,
    proposal_title: str = "Designer Placement Proposal",
    only_changed: bool = False,
    clean_slate: bool = False,
    blockages: list[dict[str, object]] | None = None,
) -> str:
    """Generate Cadence Innovus macro placement Tcl script.

    When `clean_slate=True`, emits the full Clean-Slate Re-floorplanning sequence:
    1) Unplace all non-fixed standard cells (invalidating prior cell/CTS/route state)
    2) Place & fix all hard macros with orientations and halos/blockages
    3) Restart physical P&R from `place_design` (`place_opt_design`).
    """
    by_name = {ov.inst_name: ov for ov in overrides}
    checks = check_placement_collisions(scene, overrides)
    mode_tag = " [CLEAN-SLATE RE-FLOORPLAN]" if clean_slate else ""
    lines = [
        f"# Design Atlas — Cadence Innovus Hard Macro Placement Script{mode_tag} (SRAM / IP / Macro / Sub-block)",
        f"# Design: {scene.design_name} | Base FP_VER: {scene.fp_ver} | Proposal: {proposal_title}",
        f"# Out-of-bounds: {len(checks['out_of_bounds'])} | Halo/Macro Overlaps: {len(checks['overlaps'])} | Unplaced: {len(checks['unplaced'])}",
        "",
    ]
    if clean_slate:
        lines.extend([
            "# --- Phase 1: Clean-Slate Reset (unplace existing std cells & clear stale routes/CTS) ---",
            "puts \"[DesignAtlas] Clean-Slate mode: unplacing non-fixed standard cells before macro re-placement\"",
            "deleteTrialRoute",
            "catch { deleteRouteBlk -all }",
            "dbForEachCellInst [dbgTopCell] _da_inst {",
            "  if {[dbIsInstStdCell $_da_inst] && [dbInstPStatus $_da_inst] ne \"fixed\"} {",
            "    dbSet $_da_inst.pStatus unplaced",
            "  }",
            "}",
            "unset -nocomplain _da_inst",
            "",
            "# --- Phase 2: Apply Hard Macro Coordinates, 8-Way Orientations, Halos & Blockages ---",
        ])
    for m in scene.macros:
        ov = by_name.get(m.inst_name)
        if only_changed and not clean_slate and ov is None:
            continue
        if ov and ov.unplaced:
            lines.append(f"# [UNPLACED] {{{m.inst_name}}} (staged outside die; skipped from placeInstance)")
            continue
        llx = ov.llx if ov else m.llx
        lly = ov.lly if ov else m.lly
        orient = ov.orient if ov else m.orient
        halo = ov.halo_um if (ov and ov.halo_um is not None) else m.halo_um
        changed = is_macro_modified(m, ov)
        if only_changed and not clean_slate and not changed:
            continue
        tag = f" ;# [{m.kind.upper()}] MODIFIED" if changed else f" ;# [{m.kind.upper()}]"
        lines.append(f"placeInstance {{{m.inst_name}}} {llx:.4f} {lly:.4f} {orient} -fixed{tag}")
        halo_changed = ov is not None and ov.halo_um is not None and any(abs(a - b) > 1e-3 for a, b in zip(halo, m.halo_um))
        if any(v > 0 for v in halo) or halo_changed:
            hl, hb, hr, ht = halo
            lines.append(f"deleteHaloFromBlock {{{m.inst_name}}}")
            if any(v > 0 for v in halo):
                lines.append(f"addHaloToBlock {hl:.3f} {hb:.3f} {hr:.3f} {ht:.3f} {{{m.inst_name}}}")
    if blockages:
        lines.append("")
        lines.append("# --- Placement Blockages ---")
        for blk in blockages:
            bbox = blk.get("bbox")
            if isinstance(bbox, (list, tuple)) and len(bbox) == 4:
                bkind = str(blk.get("kind") or "hard").lower()
                btype = "soft" if "soft" in bkind else ("partial" if "partial" in bkind else "hard")
                bname = str(blk.get("name") or "da_blk")
                bx0, by0, bx1, by1 = (float(v) for v in bbox)
                if btype == "partial":
                    den = float(blk.get("max_density_pct") or 50.0)
                    lines.append(f"createPlaceBlockage -type partial -density {den:.1f} -box {{{bx0:.4f} {by0:.4f} {bx1:.4f} {by1:.4f}}} -name {{{bname}}}")
                else:
                    lines.append(f"createPlaceBlockage -type {btype} -box {{{bx0:.4f} {by0:.4f} {bx1:.4f} {by1:.4f}}} -name {{{bname}}}")
    if clean_slate:
        lines.extend([
            "",
            "# --- Phase 3: Clean-Slate P&R Restart (re-run standard cell placement from scratch) ---",
            "checkPlace",
            "place_design",
            "# Follow with CTS & Routing on the EDA node, then record routed WL/WNS/TNS/DRC back via Design Atlas P&R feedback.",
        ])
    lines.append("")
    return "\n".join(lines)


def export_icc2_tcl(
    scene: FloorplanScene,
    overrides: list[MacroOverride],
    *,
    proposal_title: str = "Designer Placement Proposal",
    only_changed: bool = False,
    clean_slate: bool = False,
    blockages: list[dict[str, object]] | None = None,
) -> str:
    """Generate Synopsys ICC2 / Fusion Compiler hard macro placement Tcl script.

    When `clean_slate=True`, unplaces non-fixed standard cells, fixes all macros with
    `DEF_TO_ICC2_ORIENT` (R0|R90|R180|R270|MX|MY|MX90|MY90) & keepout margins, and
    restarts standard-cell placement (`place_opt` / `create_placement`).
    """
    by_name = {ov.inst_name: ov for ov in overrides}
    checks = check_placement_collisions(scene, overrides)
    mode_tag = " [CLEAN-SLATE RE-FLOORPLAN]" if clean_slate else ""
    lines = [
        f"# Design Atlas — Synopsys ICC2 / Fusion Compiler Hard Macro Placement Script{mode_tag} (SRAM / IP / Macro / Sub-block)",
        f"# Design: {scene.design_name} | Base FP_VER: {scene.fp_ver} | Proposal: {proposal_title}",
        f"# Out-of-bounds: {len(checks['out_of_bounds'])} | Halo/Macro Overlaps: {len(checks['overlaps'])} | Unplaced: {len(checks['unplaced'])}",
        "",
    ]
    if clean_slate:
        lines.extend([
            "# --- Phase 1: Clean-Slate Reset (unplace non-fixed std cells & invalidate old routes/CTS) ---",
            "puts \"[DesignAtlas] Clean-Slate mode: unplacing non-fixed standard cells before macro re-placement\"",
            "set _da_std_cells [get_cells -quiet -hierarchical -filter \"is_hard_macro==false && physical_status!=fixed && physical_status!=locked\"]",
            "if {[sizeof_collection $_da_std_cells] > 0} {",
            "  set_attribute $_da_std_cells physical_status unplaced",
            "}",
            "unset -nocomplain _da_std_cells",
            "catch { remove_routes -global_route -detail_route }",
            "",
            "# --- Phase 2: Apply Hard Macro Coordinates, 8-Way Orientations, Keepout Margins & Blockages ---",
        ])
    for m in scene.macros:
        ov = by_name.get(m.inst_name)
        if only_changed and not clean_slate and ov is None:
            continue
        if ov and ov.unplaced:
            lines.append(f"# [UNPLACED] {m.inst_name} (staged outside die; skipped from placement)")
            continue
        llx = ov.llx if ov else m.llx
        lly = ov.lly if ov else m.lly
        orient = ov.orient if ov else m.orient
        halo = ov.halo_um if (ov and ov.halo_um is not None) else m.halo_um
        changed = is_macro_modified(m, ov)
        if only_changed and not clean_slate and not changed:
            continue
        icc2_orient = DEF_TO_ICC2_ORIENT.get(orient, "R0")
        halo_changed = ov is not None and ov.halo_um is not None and any(abs(a - b) > 1e-3 for a, b in zip(halo, m.halo_um))
        lines.extend([
            f"# [{m.kind.upper()}] {m.master}{' (MODIFIED)' if changed else ''}",
            f"set _da_cell [get_cells -quiet {{{m.inst_name}}}]",
            "if {[sizeof_collection $_da_cell] > 0} {",
            f"  set_attribute $_da_cell orientation {icc2_orient}",
            f"  set_attribute $_da_cell origin {{{llx:.4f} {lly:.4f}}}",
            "  set_attribute $_da_cell physical_status fixed",
        ])
        if any(v > 0 for v in halo) or halo_changed:
            hl, hb, hr, ht = halo
            lines.append("  remove_keepout_margins -quiet [get_keepout_margins -quiet -of_objects $_da_cell]")
            if any(v > 0 for v in halo):
                lines.append(f"  create_keepout_margin -type hard -outer {{{hl:.3f} {hb:.3f} {hr:.3f} {ht:.3f}}} $_da_cell")
        lines.append("}")
    lines.append("unset -nocomplain _da_cell")
    if blockages:
        lines.append("")
        lines.append("# --- Placement Blockages ---")
        for blk in blockages:
            bbox = blk.get("bbox")
            if isinstance(bbox, (list, tuple)) and len(bbox) == 4:
                bkind = str(blk.get("kind") or "hard").lower()
                btype = "soft" if "soft" in bkind else ("partial" if "partial" in bkind else "hard")
                bname = str(blk.get("name") or "da_blk")
                bx0, by0, bx1, by1 = (float(v) for v in bbox)
                if btype == "partial":
                    den = float(blk.get("max_density_pct") or 50.0)
                    lines.append(f"create_placement_blockage -type partial -blocked_percentage {max(0.0, 100.0 - den):.1f} -boundary {{{{{bx0:.4f} {by0:.4f}}} {{{bx1:.4f} {by1:.4f}}}}} -name {{{bname}}}")
                else:
                    lines.append(f"create_placement_blockage -type {btype} -boundary {{{{{bx0:.4f} {by0:.4f}}} {{{bx1:.4f} {by1:.4f}}}}} -name {{{bname}}}")
    if clean_slate:
        lines.extend([
            "",
            "# --- Phase 3: Clean-Slate P&R Restart (re-run standard cell placement from scratch) ---",
            "check_legality -verbose",
            "create_placement -effort medium",
            "legalize_placement",
            "# Run place_opt / clock_opt / route_opt on the EDA node, then record routed WL/WNS/TNS/DRC back via Design Atlas P&R feedback.",
        ])
    lines.append("")
    return "\n".join(lines)


def export_delta_csv(scene: FloorplanScene, overrides: list[MacroOverride]) -> str:
    """Export per-hard-macro coordinate, orientation & halo comparison CSV."""
    by_name = {ov.inst_name: ov for ov in overrides}
    out = io.StringIO()
    writer = csv.writer(out)
    writer.writerow([
        "inst_name", "master", "kind", "bist_group",
        "orig_llx_um", "orig_lly_um", "orig_orient", "orig_halo_um",
        "new_llx_um", "new_lly_um", "new_orient", "new_halo_um",
        "dx_um", "dy_um", "manhattan_shift_um", "locked", "changed",
    ])
    for m in scene.macros:
        ov = by_name.get(m.inst_name)
        nx = ov.llx if ov else m.llx
        ny = ov.lly if ov else m.lly
        no = ov.orient if ov else m.orient
        nh = ov.halo_um if (ov and ov.halo_um is not None) else m.halo_um
        dx = round(nx - m.llx, 4)
        dy = round(ny - m.lly, 4)
        changed = is_macro_modified(m, ov)
        writer.writerow([
            m.inst_name, m.master, m.kind, m.bist_group or "",
            f"{m.llx:.4f}", f"{m.lly:.4f}", m.orient, "/".join(f"{v:g}" for v in m.halo_um),
            f"{nx:.4f}", f"{ny:.4f}", no, "/".join(f"{v:g}" for v in nh),
            f"{dx:.4f}", f"{dy:.4f}", f"{abs(dx) + abs(dy):.4f}",
            "Y" if (ov and ov.locked) else "N",
            "Y" if changed else "N",
        ])
    return out.getvalue()
