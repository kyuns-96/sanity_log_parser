"""Hard Macro (SRAM / IP / Sub-block / Custom Macro) placement modification & collision checks."""
from __future__ import annotations

from .models import (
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
