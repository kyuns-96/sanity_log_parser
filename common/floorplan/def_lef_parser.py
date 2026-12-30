"""High-throughput VWP-local DEF(.gz) + LEF(.gz) extractor backed by `_floorplan_rs`.

Raw DEF/LEF files are parsed strictly locally on VWP via native Rust section indexing + Rayon
component scanning and NEVER uploaded. Focused submodules isolate:
- `lef_parser.py`: LEF(.gz) macro geometry, pin direction/center, and rectilinear OBS outlines.
- `def_components_parser.py`: LEF master seeding, corporate macro enrichment, and header-section parsers.
- `def_mbist_extractor.py`: local Tessent MBIST NETS fanout solver & BIST summary resolver.
"""
from __future__ import annotations

from array import array
import base64
from dataclasses import dataclass
import os
from pathlib import Path
import sys
from typing import Any

from ._pack_common import compute_lef_seed_pmk_sizes_um, compute_lef_seed_sizes_dbu
from ._rust_accel import require_rust_accel
from .cell_composition import build_scene_composition_stats
from .cell_name_pack import BuiltCellNamePack, assemble_cell_name_pack_from_rust
from .cell_pack import (
    BuiltCellPack,
    MAX_HIER_DEPTH,
    MAX_NODE_DEPTH,
    MAX_SIZE_TABLE_V2,
    assemble_cell_pack_from_rust,
)
from .classifier import (
    DefaultCellClassifier,
    DefaultMacroClassifier,
    FloorplanCellClassifier,
    FloorplanMacroClassifier,
    MacroClassification,
)
from .def_components_parser import (
    MODULE_TILE_GRID,
    _FastModAcc,
    _MbistMasterIndex,
    _build_master_seed,
    _build_mbist_master_index,
    _classify_cell_with_fallback,
    _classify_master_with_fallback,
    _expand_def_points_b,
    _parse_groups_bytes,
    _parse_macro_components_block,
    _parse_pins_bytes,
    _parse_regions_or_blockages_bytes,
    _resolve_cell_kind_code,
    _resolve_drive_code,
    _resolve_pmk_code,
    _resolve_vt_code,
)
from .def_mbist_extractor import (
    _compute_bist_summary,
    _extract_tessent_bist_from_def_rust,
    apply_bist_map_to_scene,
)
from .lef_parser import parse_lef_macros
from .models import (
    FloorplanScene,
    MacroBox,
    ModuleRegionSummary,
    PinMarker,
    RegionBox,
    polygon_area,
)
from .pin_pack import (
    BuiltPinPack,
    PIN_TEMPLATE_NONE,
    assemble_pin_pack_from_rust,
    build_canonical_pin_templates,
)
from .pmk_pack import (
    BuiltPmkPack,
    assemble_pmk_pack_from_rust,
)


@dataclass(slots=True)
class DefSectionIndex:
    """Reusable DEF section byte offsets & header slice captured during initial indexing."""

    def_path: Path
    is_gz: bool
    dbu: float
    comp_ranges: tuple[tuple[int, int], ...]
    net_ranges: tuple[tuple[int, int], ...]
    header_bytes: bytes
    pin_ranges: tuple[tuple[int, int], ...] = ()
    scanchains_ranges: tuple[tuple[int, int], ...] = ()
    scanchains_bytes: bytes = b""
    scanchains_indexed: bool = False


def _assemble_floorplan_scene_and_packs(
    *,
    scope_kind: str,
    design_name: str,
    fp_ver: str,
    prev_fp_ver: str | None,
    design_stage: str | None,
    tool_name: str | None,
    net_ver: str | None,
    revision: str | None,
    layout: str | None,
    eco_num: str | None,
    dbu: float,
    die_bbox: tuple[float, float, float, float],
    die_polygon: list[tuple[float, float]],
    macros: list[MacroBox],
    pins: list[PinMarker],
    regions: list[RegionBox],
    grid_size: int,
    density: list[float],
    vt_lvt: list[float],
    vt_rvt: list[float],
    vt_hvt: list[float],
    vt_slvt: list[float],
    vt_lvt_llp: list[float],
    vt_rvt_llp: list[float],
    vt_hvt_llp: list[float],
    vt_slvt_llp: list[float],
    drv_sub1x: list[float],
    drv_d1_d3: list[float],
    drv_d4_plus: list[float],
    drv_d8_plus: list[float],
    drv_weighted_x10: list[float],
    drv_logic_area: list[float],
    drv_logic_d4_plus: list[float],
    drv_logic_d8_plus: list[float],
    mod_accs: dict[bytes, _FastModAcc],
    hierarchy_separator: str,
    bist_ctrl_set_s: set[str],
    controller_cells: dict[bytes, tuple[str, str]],
    std_cell_count: int,
    std_cell_area: float,
    ignored_cell_count: int,
    ff_cell_count: int,
    lat_cell_count: int,
    clk_cell_count: int = 0,
    ff_cell_area: float = 0.0,
    lat_cell_area: float = 0.0,
    clk_cell_area: float = 0.0,
    kind_vt_areas: list[list[float]] | None = None,
    kind_drv_areas: list[list[float]] | None = None,
    pmk_stats: dict[str, Any],
    built_cell_pack: BuiltCellPack | None,
    built_cell_name_pack: BuiltCellNamePack | None,
    built_pin_pack: BuiltPinPack | None,
) -> tuple[FloorplanScene, BuiltCellPack | None, BuiltCellNamePack | None, BuiltPinPack | None]:
    grid_len = grid_size * grid_size
    x0, y0, x1, y1 = die_bbox
    tile_area = max(((x1 - x0) / grid_size) * ((y1 - y0) / grid_size), 1e-6)
    density_pct = [min(100, int(round((val / tile_area) * 100))) for val in density]

    total_vt_lvt_area = sum(vt_lvt)
    total_vt_rvt_area = sum(vt_rvt)
    total_vt_hvt_area = sum(vt_hvt)
    total_vt_slvt_area = sum(vt_slvt)
    total_vt_lvt_llp_area = sum(vt_lvt_llp)
    total_vt_rvt_llp_area = sum(vt_rvt_llp)
    total_vt_hvt_llp_area = sum(vt_hvt_llp)
    total_vt_slvt_llp_area = sum(vt_slvt_llp)
    total_vt_llp_area = total_vt_lvt_llp_area + total_vt_rvt_llp_area + total_vt_hvt_llp_area
    total_vt_classified_area = (
        total_vt_lvt_area
        + total_vt_rvt_area
        + total_vt_hvt_area
        + total_vt_slvt_area
        + total_vt_llp_area
        + total_vt_slvt_llp_area
    )
    vt_density_grids: dict[str, list[int]] = {}
    if std_cell_area > 0.0 and total_vt_classified_area >= std_cell_area * 0.05:
        lvt_grid = [0] * grid_len
        rvt_grid = [0] * grid_len
        hvt_grid = [0] * grid_len
        has_llp = total_vt_llp_area > 0.0
        lvt_llp_grid = [0] * grid_len if has_llp else None
        rvt_llp_grid = [0] * grid_len if has_llp else None
        hvt_llp_grid = [0] * grid_len if has_llp else None
        for idx in range(grid_len):
            tile_std_area = density[idx]
            if tile_std_area > 0.0:
                inv_std = 100.0 / tile_std_area
                lvt_grid[idx] = min(100, int(round(vt_lvt[idx] * inv_std)))
                rvt_grid[idx] = min(100, int(round(vt_rvt[idx] * inv_std)))
                hvt_grid[idx] = min(100, int(round(vt_hvt[idx] * inv_std)))
                if has_llp and lvt_llp_grid is not None and rvt_llp_grid is not None and hvt_llp_grid is not None:
                    lvt_llp_grid[idx] = min(100, int(round(vt_lvt_llp[idx] * inv_std)))
                    rvt_llp_grid[idx] = min(100, int(round(vt_rvt_llp[idx] * inv_std)))
                    hvt_llp_grid[idx] = min(100, int(round(vt_hvt_llp[idx] * inv_std)))
        vt_density_grids = {"lvt": lvt_grid, "rvt": rvt_grid, "hvt": hvt_grid}
        if has_llp and lvt_llp_grid is not None and rvt_llp_grid is not None and hvt_llp_grid is not None:
            vt_density_grids["lvt_llp"] = lvt_llp_grid
            vt_density_grids["rvt_llp"] = rvt_llp_grid
            vt_density_grids["hvt_llp"] = hvt_llp_grid

    total_drv_sub1x_area = sum(drv_sub1x)
    total_drv_d1_d3_area = sum(drv_d1_d3)
    total_drv_d4_plus_area = sum(drv_d4_plus)
    total_drv_d8_plus_area = sum(drv_d8_plus)
    total_drv_weighted_x10 = sum(drv_weighted_x10)
    total_drv_logic_area = sum(drv_logic_area)
    total_drv_classified_area = total_drv_sub1x_area + total_drv_d1_d3_area + total_drv_d4_plus_area
    total_drv_clock_area = max(0.0, total_drv_classified_area - total_drv_logic_area)
    has_clock_split = total_drv_clock_area > 0.0 and total_drv_logic_area > 0.0
    drive_density_grids: dict[str, list[int]] = {}
    if std_cell_area > 0.0 and total_drv_classified_area >= std_cell_area * 0.05:
        sub1x_grid = [0] * grid_len
        d1_d3_grid = [0] * grid_len
        d4_plus_grid = [0] * grid_len
        d8_plus_grid = [0] * grid_len if total_drv_d8_plus_area > 0.0 else None
        mean_x10_grid = [0] * grid_len if total_drv_weighted_x10 > 0.0 else None
        logic_d4_grid = [0] * grid_len if has_clock_split else None
        logic_d8_grid = [0] * grid_len if (has_clock_split and total_drv_d8_plus_area > 0.0) else None
        for idx in range(grid_len):
            tile_std_area = density[idx]
            if tile_std_area > 0.0:
                inv_std = 100.0 / tile_std_area
                sub1x_grid[idx] = min(100, int(round(drv_sub1x[idx] * inv_std)))
                d1_d3_grid[idx] = min(100, int(round(drv_d1_d3[idx] * inv_std)))
                d4_plus_grid[idx] = min(100, int(round(drv_d4_plus[idx] * inv_std)))
                if d8_plus_grid is not None:
                    d8_plus_grid[idx] = min(100, int(round(drv_d8_plus[idx] * inv_std)))
                if mean_x10_grid is not None:
                    tile_drv_area = drv_sub1x[idx] + drv_d1_d3[idx] + drv_d4_plus[idx]
                    if tile_drv_area > 0.0:
                        mean_x10_grid[idx] = max(1, min(480, int(round(drv_weighted_x10[idx] / tile_drv_area))))
                if logic_d4_grid is not None:
                    tile_logic_area = drv_logic_area[idx]
                    if tile_logic_area > 0.0:
                        inv_logic = 100.0 / tile_logic_area
                        logic_d4_grid[idx] = min(100, int(round(drv_logic_d4_plus[idx] * inv_logic)))
                        if logic_d8_grid is not None:
                            logic_d8_grid[idx] = min(100, int(round(drv_logic_d8_plus[idx] * inv_logic)))
        drive_density_grids = {"sub1x": sub1x_grid, "d1_d3": d1_d3_grid, "d4_plus": d4_plus_grid}
        if d8_plus_grid is not None:
            drive_density_grids["d8_plus"] = d8_plus_grid
        if mean_x10_grid is not None:
            drive_density_grids["mean_x10"] = mean_x10_grid
        if logic_d4_grid is not None:
            drive_density_grids["logic_d4_plus"] = logic_d4_grid
        if logic_d8_grid is not None:
            drive_density_grids["logic_d8_plus"] = logic_d8_grid

    preserved_ctrl_paths: set[str] = set(bist_ctrl_set_s)
    for ctrl_path, _ in controller_cells.values():
        clean_cp = ctrl_path.strip(hierarchy_separator)
        if clean_cp and clean_cp.count(hierarchy_separator) + 1 <= MAX_NODE_DEPTH:
            preserved_ctrl_paths.add(clean_cp)

    cleaned_mods: dict[str, _FastModAcc] = {}
    for raw_pk, acc in mod_accs.items():
        if acc.count == 0:
            continue
        pk_str = raw_pk.replace(b"\\", b"").decode("utf-8", "replace").strip(hierarchy_separator)
        if not pk_str:
            continue
        prev_acc = cleaned_mods.get(pk_str)
        if prev_acc is not None:
            prev_acc.merge_from(acc)
        else:
            cleaned_mods[pk_str] = acc

    inv_dbu = 1.0 / dbu
    mod_tile_area = max(((x1 - x0) / MODULE_TILE_GRID) * ((y1 - y0) / MODULE_TILE_GRID), 1e-6)
    inv_span_x_q = 65535.0 / max(x1 - x0, 1e-6)
    inv_span_y_q = 65535.0 / max(y1 - y0, 1e-6)
    sorted_mods = sorted(
        cleaned_mods.items(),
        key=lambda kv: (0 if kv[0] in preserved_ctrl_paths else 1, -kv[1].area, kv[0]),
    )[:250]
    module_regions: list[ModuleRegionSummary] = []
    emit_sample_points = built_cell_pack is None
    for path_key, acc in sorted_mods:
        sxs = sorted(acc.ixs)
        sys_ = sorted(acc.iys)
        n = len(sxs)
        p10_x = sxs[int(n * 0.1)] * inv_dbu
        p90_x = sxs[min(n - 1, int(n * 0.9))] * inv_dbu
        p10_y = sys_[int(n * 0.1)] * inv_dbu
        p90_y = sys_[min(n - 1, int(n * 0.9))] * inv_dbu
        ranked_tiles = sorted(
            ((t_idx, area_val) for t_idx, area_val in enumerate(acc.tiles) if area_val > 0.0),
            key=lambda kv: kv[1],
            reverse=True,
        )
        bins: list[tuple[int, int, int]] = []
        for t_idx, area_val in ranked_tiles[:2048]:
            permille = min(1000, max(1, int(round((area_val / mod_tile_area) * 1000.0))))
            if permille < 3 and len(bins) >= 64:
                break
            bins.append((t_idx & 63, t_idx >> 6, permille))
        sample_points_b64: str | None = None
        sample_point_count = 0
        if emit_sample_points:
            pts_buf = array("H")
            for px_i, py_i in zip(acc.ixs, acc.iys):
                qx = int(round((px_i * inv_dbu - x0) * inv_span_x_q))
                qy = int(round((py_i * inv_dbu - y0) * inv_span_y_q))
                pts_buf.append(0 if qx < 0 else (65535 if qx > 65535 else qx))
                pts_buf.append(0 if qy < 0 else (65535 if qy > 65535 else qy))
            if sys.byteorder != "little":
                pts_buf.byteswap()
            sample_points_b64 = base64.b64encode(pts_buf.tobytes()).decode("ascii") if pts_buf else None
            sample_point_count = len(acc.ixs)
        module_regions.append(
            ModuleRegionSummary(
                hier_path=path_key,
                cell_count=acc.count,
                area_um2=round(acc.area, 2),
                cx=round((acc.sum_ix / acc.count) * inv_dbu, 2),
                cy=round((acc.sum_iy / acc.count) * inv_dbu, 2),
                p10_x=round(p10_x, 2),
                p10_y=round(p10_y, 2),
                p90_x=round(p90_x, 2),
                p90_y=round(p90_y, 2),
                bins=bins,
                bins_grid_size=MODULE_TILE_GRID,
                bin_metric="occ_permille",
                sample_points_b64=sample_points_b64,
                sample_point_count=sample_point_count,
            )
        )

    bist_summary = _compute_bist_summary(macros, die_bbox)
    macro_area = sum(
        polygon_area(m.polygon) if (m.polygon and len(m.polygon) >= 3) else (m.width * m.height)
        for m in macros
    )
    die_area = max(polygon_area(die_polygon) if len(die_polygon) >= 3 else (x1 - x0) * (y1 - y0), 1.0)
    scene = FloorplanScene(
        scope_kind="top" if scope_kind == "top" else "subblock",
        design_name=design_name,
        fp_ver=fp_ver,
        prev_fp_ver=prev_fp_ver,
        design_stage=design_stage,
        tool_name=tool_name,
        net_ver=net_ver,
        revision=revision,
        layout=layout if layout in ("PRE", "POST") else None,
        eco_num=eco_num,
        die_bbox=die_bbox,
        die_polygon=die_polygon,
        macros=macros,
        pins=pins,
        regions=regions,
        density_grid_size=grid_size,
        density_grid=density_pct,
        vt_density_grids=vt_density_grids,
        drive_density_grids=drive_density_grids,
        module_regions=module_regions,
        bist_summary=bist_summary,
        stats={
            "die_width_um": round(x1 - x0, 2),
            "die_height_um": round(y1 - y0, 2),
            "die_area_um2": round(die_area, 2),
            "macro_count": len(macros),
            "polygonal_macro_count": sum(1 for m in macros if m.polygon and len(m.polygon) >= 3),
            "sram_count": sum(1 for m in macros if m.kind == "sram"),
            "subblock_count": sum(1 for m in macros if m.kind == "subblock"),
            "custom_macro_count": sum(1 for m in macros if m.kind == "macro"),
            "bist_group_count": len(bist_summary),
            "pin_count": len(pins),
            "std_cell_count": std_cell_count,
            "ff_cell_count": ff_cell_count,
            "lat_cell_count": lat_cell_count,
            "std_logic_cell_count": max(0, std_cell_count - ff_cell_count - lat_cell_count),
            "std_cell_area_um2": round(std_cell_area, 2),
            "ignored_cell_count": ignored_cell_count,
            "macro_area_um2": round(macro_area, 2),
            **(
                build_scene_composition_stats(
                    std_cell_count=std_cell_count,
                    std_cell_area=std_cell_area,
                    ff_cell_count=ff_cell_count,
                    lat_cell_count=lat_cell_count,
                    clk_cell_count=clk_cell_count,
                    ff_cell_area=ff_cell_area,
                    lat_cell_area=lat_cell_area,
                    clk_cell_area=clk_cell_area,
                    macro_area=macro_area,
                    die_area=die_area,
                    kind_vt_areas=kind_vt_areas,
                    kind_drv_areas=kind_drv_areas,
                )
                if std_cell_count > 0 and std_cell_area > 0.0
                else {}
            ),
            **pmk_stats,
            **(
                {
                    "vt_area_basis": "std_cell_only",
                    "vt_classified_pct": round(min(100.0, (total_vt_classified_area / std_cell_area) * 100.0), 1),
                    "vt_lvt_area_pct": round((total_vt_lvt_area / std_cell_area) * 100.0, 1),
                    "vt_rvt_area_pct": round((total_vt_rvt_area / std_cell_area) * 100.0, 1),
                    "vt_hvt_area_pct": round((total_vt_hvt_area / std_cell_area) * 100.0, 1),
                    **(
                        {
                            "vt_lvt_llp_area_pct": round((total_vt_lvt_llp_area / std_cell_area) * 100.0, 1),
                            "vt_rvt_llp_area_pct": round((total_vt_rvt_llp_area / std_cell_area) * 100.0, 1),
                            "vt_hvt_llp_area_pct": round((total_vt_hvt_llp_area / std_cell_area) * 100.0, 1),
                        }
                        if total_vt_llp_area > 0.0
                        else {}
                    ),
                }
                if vt_density_grids and total_vt_classified_area > 0.0 and std_cell_area > 0.0
                else {}
            ),
            **(
                {
                    "drive_area_basis": "std_cell_only",
                    "drive_classified_pct": round(min(100.0, (total_drv_classified_area / std_cell_area) * 100.0), 1),
                    "drive_sub1x_area_pct": round((total_drv_sub1x_area / std_cell_area) * 100.0, 1),
                    "drive_d1_d3_area_pct": round((total_drv_d1_d3_area / std_cell_area) * 100.0, 1),
                    "drive_d4_plus_area_pct": round((total_drv_d4_plus_area / std_cell_area) * 100.0, 1),
                    **(
                        {"drive_d8_plus_area_pct": round((total_drv_d8_plus_area / std_cell_area) * 100.0, 1)}
                        if total_drv_d8_plus_area > 0.0
                        else {}
                    ),
                    **(
                        {"drive_mean_x": round((total_drv_weighted_x10 / total_drv_classified_area) / 10.0, 2)}
                        if total_drv_weighted_x10 > 0.0
                        else {}
                    ),
                    **(
                        {"drive_clock_area_pct": round((total_drv_clock_area / std_cell_area) * 100.0, 1)}
                        if has_clock_split
                        else {}
                    ),
                }
                if drive_density_grids and total_drv_classified_area > 0.0 and std_cell_area > 0.0
                else {}
            ),
        },
    )
    return scene, built_cell_pack, built_cell_name_pack, built_pin_pack


def parse_def_with_all_packs(
    def_path: Path,
    lef_macros: dict[str, dict[str, Any]],
    *,
    fp_ver: str,
    prev_fp_ver: str | None = None,
    design_stage: str | None = None,
    tool_name: str | None = None,
    net_ver: str | None = None,
    revision: str | None = None,
    layout: str | None = None,
    eco_num: str | None = None,
    scope_kind: str = "subblock",
    bist_map: dict[str, dict[str, str | None] | str] | None = None,
    macro_classifier: FloorplanMacroClassifier | None = None,
    cell_classifier: FloorplanCellClassifier | None = None,
    hierarchy_separator: str = "/",
    grid_size: int = 64,
    workers: int | None = None,
    include_cell_pack: bool = True,
    include_cell_name_pack: bool = True,
    include_pin_pack: bool = True,
    include_pmk_pack: bool = True,
    cell_hier_depth: int = 2,
    auto_detect_bist: bool = True,
    section_index_out: list[DefSectionIndex] | None = None,
    pmk_pack_out: list[BuiltPmkPack] | None = None,
) -> tuple[FloorplanScene, BuiltCellPack | None, BuiltCellNamePack | None, BuiltPinPack | None]:
    """High-speed Rust-accelerated DEF(.gz) + LEF extractor returning `(FloorplanScene, BuiltCellPack | None, BuiltCellNamePack | None, BuiltPinPack | None)`."""
    if not (1 <= cell_hier_depth <= MAX_HIER_DEPTH):
        raise ValueError(f"cell_hier_depth must be between 1 and {MAX_HIER_DEPTH}.")
    def_path = Path(def_path)
    if not def_path.is_file():
        raise FileNotFoundError(f"DEF file not found: {def_path}")

    rs_mod = require_rust_accel()

    bist_b_lookup: dict[bytes, tuple[str, str | None]] = {}
    for k, v in (bist_map or {}).items():
        clean_b = k.strip().replace("\\", "").encode("utf-8")
        if isinstance(v, str) and v.strip():
            bist_b_lookup[clean_b] = (v.strip(), None)
        elif isinstance(v, dict) and v.get("bist_group"):
            bist_b_lookup[clean_b] = (
                str(v["bist_group"]).strip(),
                str(v["controller"]).strip() if v.get("controller") else None,
            )
    has_bist = bool(bist_b_lookup)
    default_classifier = DefaultMacroClassifier()
    default_cell_classifier = DefaultCellClassifier()

    exact_macro_b_set: set[bytes] = set()
    if macro_classifier is not None:
        for raw_inst in macro_classifier.exact_hard_macro_instances() or ():
            clean_inst = str(raw_inst).strip().replace("\\", "")
            if clean_inst:
                exact_macro_b_set.add(clean_inst.encode("utf-8"))
    has_exact_macros = bool(exact_macro_b_set)

    ignored_inst_prefixes_list: list[bytes] = []
    if cell_classifier is not None:
        for raw_pref in cell_classifier.ignored_instance_prefixes() or ():
            clean_pref = str(raw_pref).strip().replace("\\", "")
            if clean_pref:
                ignored_inst_prefixes_list.append(clean_pref.encode("utf-8"))
    ignored_inst_prefixes_b = tuple(ignored_inst_prefixes_list)

    sep_b = hierarchy_separator.encode("ascii")
    bist_ctrl_set_s: set[str] = set()
    for _, ctrl_s in bist_b_lookup.values():
        if not ctrl_s:
            continue
        clean_ctrl = ctrl_s.replace("\\", "").strip().strip(hierarchy_separator)
        if clean_ctrl and clean_ctrl.count(hierarchy_separator) + 1 <= MAX_NODE_DEPTH:
            bist_ctrl_set_s.add(clean_ctrl)
    bist_ctrl_prefixes_b: tuple[tuple[bytes, bytes], ...] = tuple(
        (cp_b, cp_b + sep_b)
        for cp_b in sorted((s.encode("utf-8") for s in bist_ctrl_set_s), key=len, reverse=True)
    )

    master_seed = _build_master_seed(
        lef_macros, scope_kind, macro_classifier, default_classifier, cell_classifier, default_cell_classifier
    )
    mbist_index: _MbistMasterIndex | None = _build_mbist_master_index(lef_macros, master_seed) if auto_detect_bist else None
    master_cache = dict(master_seed)

    design_name = def_path.stem.removesuffix(".def")
    dbu = 1000.0
    die_polygon: list[tuple[float, float]] = []
    die_bbox: tuple[float, float, float, float] = (0.0, 0.0, 1000.0, 1000.0)
    macros: list[MacroBox] = []
    pins: list[PinMarker] = []
    regions: list[RegionBox] = []
    groups_to_region: dict[str, list[str]] = {}
    grid_len = grid_size * grid_size
    n_workers_cfg = min(workers or (os.cpu_count() or 1), 16)
    is_gz = def_path.name.lower().endswith(".gz")

    rs_idx = rs_mod.index_def_sections_rs(str(def_path))
    if rs_idx.get("design_name"):
        design_name = str(rs_idx["design_name"])
    if rs_idx.get("dbu") and float(rs_idx["dbu"]) > 0:
        dbu = float(rs_idx["dbu"])
    raw_die_pts = [(bytes(rx), bytes(ry)) for rx, ry in (rs_idx.get("die_pts") or ())]
    if raw_die_pts:
        pts = _expand_def_points_b(raw_die_pts, dbu)
        if len(pts) >= 3:
            die_polygon = pts
            xs_d = [p[0] for p in pts]
            ys_d = [p[1] for p in pts]
            die_bbox = (min(xs_d), min(ys_d), max(xs_d), max(ys_d))

    comp_ranges_rs: list[tuple[int, int]] = [(int(s), int(e)) for s, e in (rs_idx.get("comp_ranges") or ())]
    net_ranges_rs: list[tuple[int, int]] = [(int(s), int(e)) for s, e in (rs_idx.get("net_ranges") or ())]
    pin_ranges_rs: list[tuple[int, int]] = [(int(s), int(e)) for s, e in (rs_idx.get("pin_ranges") or ())]
    scanchains_ranges_rs: list[tuple[int, int]] = [
        (int(s), int(e)) for s, e in (rs_idx.get("scanchains_ranges") or ())
    ]
    scanchains_bytes_rs = bytes(rs_idx.get("scanchains_bytes") or b"")
    if rs_idx.get("pins_bytes"):
        _parse_pins_bytes(bytes(rs_idx["pins_bytes"]), dbu, die_bbox, pins)
    if rs_idx.get("regions_bytes"):
        _parse_regions_or_blockages_bytes(bytes(rs_idx["regions_bytes"]), b"REGIONS", dbu, regions)
    if rs_idx.get("blockages_bytes"):
        _parse_regions_or_blockages_bytes(bytes(rs_idx["blockages_bytes"]), b"BLOCKAGES", dbu, regions)
    if rs_idx.get("groups_bytes"):
        _parse_groups_bytes(bytes(rs_idx["groups_bytes"]), groups_to_region)
    if section_index_out is not None:
        section_index_out.append(
            DefSectionIndex(
                def_path=def_path,
                is_gz=is_gz,
                dbu=dbu,
                comp_ranges=tuple(comp_ranges_rs),
                net_ranges=tuple(net_ranges_rs),
                header_bytes=bytes(rs_idx.get("header_bytes") or b""),
                pin_ranges=tuple(pin_ranges_rs),
                scanchains_ranges=tuple(scanchains_ranges_rs),
                scanchains_bytes=scanchains_bytes_rs,
                scanchains_indexed=True,
            )
        )

    def _bbox_to_dbu(bbox_um: tuple[float, float, float, float]) -> tuple[int, int, int, int]:
        bx0, by0, bx1, by1 = bbox_um
        x0_i = int(round(bx0 * dbu))
        y0_i = int(round(by0 * dbu))
        return (
            x0_i,
            y0_i,
            max(x0_i + 1, int(round(bx1 * dbu))),
            max(y0_i + 1, int(round(by1 * dbu))),
        )

    die_bbox_dbu_r = _bbox_to_dbu(die_bbox)

    # LEF-seeded ECO-stable tables (prevent index drift across ECO revisions)
    seed_sizes_dbu = compute_lef_seed_sizes_dbu(lef_macros, dbu, cap=MAX_SIZE_TABLE_V2)
    seed_pmk_sizes_um = compute_lef_seed_pmk_sizes_um(lef_macros)
    pin_dbu = max(
        max(1, int(round(dbu))),
        max((int(round(float(v.get("lef_units_dbu") or dbu))) for v in lef_macros.values()), default=int(round(dbu))),
    )
    core_master_to_tid: dict[str, int] = {}
    preseeded_core_pins: tuple[list[str], int, list[Any], dict[str, int]] | None = None
    want_pins_rs = bool(include_pin_pack and include_cell_pack and lef_macros)
    if want_pins_rs:
        std_seed_masters = [
            mb.decode("utf-8", "replace")
            for mb, mval in master_seed.items()
            if mval is not False and not isinstance(mval, MacroClassification)
        ]
        _pl_pre, _gcd_pre, _tmpls_pre, core_master_to_tid = build_canonical_pin_templates(
            std_seed_masters,
            lef_macros,
            dbu=pin_dbu,
            seed_core_masters=True,
        )
        preseeded_core_pins = (_pl_pre, _gcd_pre, _tmpls_pre, core_master_to_tid)
        if not _tmpls_pre:
            want_pins_rs = False

    master_std_in: dict[bytes, tuple[float, float, float, int, int, int, int, int, int]] = {}
    master_macro_in: list[bytes] = []
    master_ignore_in: list[bytes] = []
    for mb, mval in master_seed.items():
        if mval is False:
            master_ignore_in.append(mb)
        elif isinstance(mval, MacroClassification):
            master_macro_in.append(mb)
        else:
            ms = mb.decode("utf-8", "replace")
            tid = core_master_to_tid.get(ms, PIN_TEMPLATE_NONE) if want_pins_rs else PIN_TEMPLATE_NONE
            master_std_in[mb] = (
                float(mval[0]),
                float(mval[1]),
                float(mval[2]),
                int(mval[3]),
                int(mval[4]),
                int(mval[5]),
                int(mval[6]),
                int(mval[7]),
                int(tid),
            )

    exact_macros_in = list(exact_macro_b_set)
    bist_insts_in = list(bist_b_lookup.keys())
    ignored_prefixes_in = list(ignored_inst_prefixes_b)
    bist_ctrl_prefixes_in = [(a, b) for a, b in bist_ctrl_prefixes_b]
    preserved_paths_in = sorted(bist_ctrl_set_s)

    def _run_rs_comp_scan(cur_die_bbox_dbu: tuple[int, int, int, int]) -> dict[str, Any]:
        if not is_gz and not comp_ranges_rs:
            return {
                "unknown_masters": [],
                "std_count": 0,
                "std_area": 0.0,
                "ignored_count": 0,
                "ff_count": 0,
                "lat_count": 0,
                "density": [0.0] * grid_len,
                "vt": [[0.0] * grid_len for _ in range(8)],
                "drv": [[0.0] * grid_len for _ in range(8)],
                "mod_accs": [],
                "controller_cells": [],
                "macro_stmts": [],
                "cell_pack": None,
                "name_pack": None,
                "pmk_pack": None,
                "seq_hashes_bytes": b"",
                "exc_hashes_bytes": b"",
                "exc_pids_bytes": b"",
            }
        return rs_mod.scan_def_components_rs(
            str(def_path),
            comp_ranges_rs,
            master_std_in,
            master_macro_in,
            master_ignore_in,
            exact_macros_in,
            bist_insts_in,
            ignored_prefixes_in,
            bist_ctrl_prefixes_in,
            dbu,
            cur_die_bbox_dbu,
            grid_size,
            sep_b,
            cell_hier_depth,
            bool(include_cell_pack),
            bool(include_cell_name_pack),
            bool(want_pins_rs),
            bool(include_pmk_pack),
            bool(auto_detect_bist),
            seed_sizes_dbu,
            preserved_paths_in,
            seed_pmk_sizes_um,
            n_workers_cfg,
        )

    rs_comp = _run_rs_comp_scan(die_bbox_dbu_r)
    if rs_comp.get("unknown_masters"):
        for raw_mb in rs_comp["unknown_masters"]:
            mb = bytes(raw_mb)
            raw_m = mb.decode("utf-8", "replace")
            clean_m = mb.replace(b"\\", b"").decode("utf-8", "replace") if b"\\" in mb else raw_m
            linfo = lef_macros.get(clean_m) or lef_macros.get(raw_m)
            mres = _classify_master_with_fallback(
                clean_m,
                linfo,
                scope_kind=scope_kind,
                classifier=macro_classifier,
                default_classifier=default_classifier,
            )
            if mres.is_hard_macro:
                lef_poly = linfo.get("polygon") if linfo else None
                poly = mres.polygon if mres.polygon is not None else lef_poly
                if (linfo and (mres.width_um is None or mres.height_um is None)) or (
                    mres.polygon is None and poly is not None
                ):
                    mres = MacroClassification(
                        is_hard_macro=True,
                        kind=mres.kind,
                        width_um=mres.width_um or float((linfo or {}).get("width") or 40.0),
                        height_um=mres.height_um or float((linfo or {}).get("height") or 40.0),
                        bist_group=mres.bist_group,
                        bist_controller=mres.bist_controller,
                        attributes=mres.attributes,
                        polygon=tuple(poly) if poly else None,
                    )
                master_macro_in.append(mb)
                master_cache[mb] = mres
            elif mres.exclude_from_std_cells:
                master_ignore_in.append(mb)
                master_cache[mb] = False
            else:
                cres = _classify_cell_with_fallback(
                    clean_m,
                    linfo,
                    scope_kind=scope_kind,
                    cell_classifier=cell_classifier,
                    default_cell_classifier=default_cell_classifier,
                )
                if not cres.include:
                    master_ignore_in.append(mb)
                    master_cache[mb] = False
                else:
                    w_um = float(cres.width_um or (linfo.get("width") if linfo else 0.0) or 0.5)
                    h_um = float(cres.height_um or (linfo.get("height") if linfo else 0.0) or 0.5)
                    area_um2 = w_um * h_um
                    mcode = mbist_index.classify_master_bytes(mb) if mbist_index is not None else 0
                    vt_c = _resolve_vt_code(cres, clean_m)
                    kind_c = _resolve_cell_kind_code(cres, clean_m, linfo)
                    drv_c = _resolve_drive_code(cres, clean_m)
                    pmk_c = _resolve_pmk_code(cres, clean_m, linfo)
                    tid = core_master_to_tid.get(clean_m, PIN_TEMPLATE_NONE) if want_pins_rs else PIN_TEMPLATE_NONE
                    master_std_in[mb] = (w_um, h_um, area_um2, mcode, vt_c, kind_c, drv_c, pmk_c, tid)
                    master_cache[mb] = (w_um, h_um, area_um2, mcode, vt_c, kind_c, drv_c, pmk_c)
        rs_comp = _run_rs_comp_scan(die_bbox_dbu_r)

    # Parse <= 4,000 hard macros using Python's exact macro builder (preserves corporate enrich_macro_instance)
    macro_stmts_rs = rs_comp.get("macro_stmts") or []
    if macro_stmts_rs:
        macro_blob = b";\n".join(bytes(ms) for ms in macro_stmts_rs) + b";"
        _parse_macro_components_block(
            macro_blob,
            master_cache=master_cache,
            lef_macros=lef_macros,
            classifier=macro_classifier,
            default_classifier=default_classifier,
            scope_kind=scope_kind,
            exact_macro_b_set=exact_macro_b_set,
            has_exact_macros=has_exact_macros,
            bist_b_lookup=bist_b_lookup,
            has_bist=has_bist,
            dbu=dbu,
            sep_b=sep_b,
            macros_out=macros,
        )

    # Fallback die boundary when DIEAREA was omitted from DEF header
    if not die_polygon:
        if macros:
            xs_m = [b for m in macros for b in (m.llx, m.bbox()[2])]
            ys_m = [b for m in macros for b in (m.lly, m.bbox()[3])]
            pad = 20.0
            inferred_bbox = (
                round(min(xs_m) - pad, 2),
                round(min(ys_m) - pad, 2),
                round(max(xs_m) + pad, 2),
                round(max(ys_m) + pad, 2),
            )
            if inferred_bbox != die_bbox:
                die_bbox = inferred_bbox
                die_bbox_dbu_r = _bbox_to_dbu(die_bbox)
                if int(rs_comp["std_count"]) > 0:
                    rs_comp = _run_rs_comp_scan(die_bbox_dbu_r)
        dx0, dy0, dx1, dy1 = die_bbox
        die_polygon = [(dx0, dy0), (dx1, dy0), (dx1, dy1), (dx0, dy1)]

    std_cell_count = int(rs_comp["std_count"])
    std_cell_area = float(rs_comp["std_area"])
    ignored_cell_count = int(rs_comp["ignored_count"])
    ff_cell_count = int(rs_comp["ff_count"])
    lat_cell_count = int(rs_comp["lat_count"])
    clk_cell_count = int(rs_comp.get("clk_count") or 0)
    ff_cell_area = float(rs_comp.get("ff_area") or 0.0)
    lat_cell_area = float(rs_comp.get("lat_area") or 0.0)
    clk_cell_area = float(rs_comp.get("clk_area") or 0.0)
    kind_vt_areas_rs = rs_comp.get("kind_vt_areas")
    kind_drv_areas_rs = rs_comp.get("kind_drv_areas")
    density = list(rs_comp["density"])
    vt_arrs = rs_comp["vt"]
    vt_lvt = list(vt_arrs[0])
    vt_rvt = list(vt_arrs[1])
    vt_hvt = list(vt_arrs[2])
    vt_slvt = list(vt_arrs[3])
    vt_lvt_llp = list(vt_arrs[4])
    vt_rvt_llp = list(vt_arrs[5])
    vt_hvt_llp = list(vt_arrs[6])
    vt_slvt_llp = list(vt_arrs[7])
    drv_arrs = rs_comp["drv"]
    drv_sub1x = list(drv_arrs[0])
    drv_d1_d3 = list(drv_arrs[1])
    drv_d4_plus = list(drv_arrs[2])
    drv_d8_plus = list(drv_arrs[3])
    drv_weighted_x10 = list(drv_arrs[4])
    drv_logic_area = list(drv_arrs[5])
    drv_logic_d4_plus = list(drv_arrs[6])
    drv_logic_d8_plus = list(drv_arrs[7])

    mod_accs: dict[bytes, _FastModAcc] = {}
    for k_b, cnt, area, sx, sy, ixs_l, iys_l, tiles_l in rs_comp["mod_accs"]:
        acc = _FastModAcc()
        acc.count = int(cnt)
        acc.area = float(area)
        acc.sum_ix = int(sx)
        acc.sum_iy = int(sy)
        acc.ixs = list(ixs_l)
        acc.iys = list(iys_l)
        acc.tiles = list(tiles_l)
        mod_accs[bytes(k_b)] = acc

    controller_cells: dict[bytes, tuple[str, str]] = {}
    for ib, cp_s, cnum_s in rs_comp["controller_cells"]:
        controller_cells[bytes(ib)] = (str(cp_s), str(cnum_s))

    if groups_to_region and regions:
        for reg in regions:
            if reg.kind == "region" and reg.name in groups_to_region:
                reg.member_patterns = list(groups_to_region[reg.name][:64])

    built_cell_pack_rs: BuiltCellPack | None = None
    built_pin_pack_rs: BuiltPinPack | None = None
    rs_cp_dict = rs_comp.get("cell_pack")
    if include_cell_pack and rs_cp_dict is not None:
        built_cell_pack_rs = assemble_cell_pack_from_rust(
            rs_cp_dict,
            fp_ver=fp_ver,
            design_name=design_name,
            dbu=max(1, int(round(dbu))),
            die_bbox_dbu=die_bbox_dbu_r,
            hier_separator=hierarchy_separator,
            hier_depth=cell_hier_depth,
            design_stage=design_stage,
        )

    if include_pin_pack and lef_macros and ((rs_cp_dict is not None and rs_cp_dict.get("pin_chunks")) or macros):
        used_macro_masters = {m.master for m in macros if m.master in lef_macros}
        pin_layers_f, pin_gcd_f, templates_f, final_m2t = build_canonical_pin_templates(
            used_macro_masters,
            lef_macros,
            dbu=pin_dbu,
            seed_core_masters=True,
            preseeded_core=preseeded_core_pins,
        )
        macro_tids_f = [final_m2t.get(m.master, -1) for m in macros]
        built_pin_pack_rs = assemble_pin_pack_from_rust(
            fp_ver=fp_ver,
            design_name=design_name,
            dbu=pin_dbu,
            pin_layers=pin_layers_f,
            coord_gcd_dbu=pin_gcd_f,
            templates_dbu=templates_f,
            pin_chunks=rs_cp_dict["pin_chunks"] if rs_cp_dict is not None else [],
            pin_parts=rs_cp_dict["pin_parts"] if rs_cp_dict is not None else [],
            macro_templates=macro_tids_f,
            mapped_cell_count=int(rs_cp_dict["pin_mapped_cells"]) if rs_cp_dict is not None else 0,
            pin_uncompressed_bytes=int(rs_cp_dict["pin_uncompressed_bytes"]) if rs_cp_dict is not None else 0,
            cell_pack_id=built_cell_pack_rs.index.pack_id if built_cell_pack_rs is not None else None,
            design_stage=design_stage,
        )

    built_cell_name_pack_rs: BuiltCellNamePack | None = None
    rs_np_dict = rs_comp.get("name_pack")
    if include_cell_name_pack and rs_np_dict is not None:
        built_cell_name_pack_rs = assemble_cell_name_pack_from_rust(
            rs_np_dict,
            fp_ver=fp_ver,
            design_name=design_name,
            hier_separator=hierarchy_separator,
            die_bbox_um=die_bbox,
            design_stage=design_stage,
        )

    pmk_stats_rs: dict[str, Any] = {}
    rs_pmk_dict = rs_comp.get("pmk_pack")
    if rs_pmk_dict is not None:
        built_pmk_rs, pmk_stats_rs = assemble_pmk_pack_from_rust(
            rs_pmk_dict,
            fp_ver=fp_ver,
            design_name=design_name,
            die_bbox_um=die_bbox,
            hier_separator=hierarchy_separator,
            design_stage=design_stage,
        )
        if include_pmk_pack and built_pmk_rs is not None and pmk_pack_out is not None:
            pmk_pack_out.append(built_pmk_rs)

    if auto_detect_bist and controller_cells and macros and mbist_index is not None:
        auto_bist_rs = _extract_tessent_bist_from_def_rust(
            def_path,
            macros=macros,
            controller_cells=controller_cells,
            net_ranges=net_ranges_rs,
            hierarchy_separator=hierarchy_separator,
            workers=workers,
            mbist_index=mbist_index,
            seq_hashes_bytes=bytes(rs_comp.get("seq_hashes_bytes") or b""),
            exc_hashes_bytes=bytes(rs_comp.get("exc_hashes_bytes") or b""),
            exc_pids_bytes=bytes(rs_comp.get("exc_pids_bytes") or b""),
        )
        if auto_bist_rs:
            macros = [
                m.model_copy(
                    update={
                        "bist_group": auto_bist_rs[m.inst_name][0],
                        "bist_controller": auto_bist_rs[m.inst_name][1],
                    }
                )
                if (m.kind == "sram" and not m.bist_group and m.inst_name in auto_bist_rs)
                else m
                for m in macros
            ]

    return _assemble_floorplan_scene_and_packs(
        scope_kind=scope_kind,
        design_name=design_name,
        fp_ver=fp_ver,
        prev_fp_ver=prev_fp_ver,
        design_stage=design_stage,
        tool_name=tool_name,
        net_ver=net_ver,
        revision=revision,
        layout=layout,
        eco_num=eco_num,
        dbu=dbu,
        die_bbox=die_bbox,
        die_polygon=die_polygon,
        macros=macros,
        pins=pins,
        regions=regions,
        grid_size=grid_size,
        density=density,
        vt_lvt=vt_lvt,
        vt_rvt=vt_rvt,
        vt_hvt=vt_hvt,
        vt_slvt=vt_slvt,
        vt_lvt_llp=vt_lvt_llp,
        vt_rvt_llp=vt_rvt_llp,
        vt_hvt_llp=vt_hvt_llp,
        vt_slvt_llp=vt_slvt_llp,
        drv_sub1x=drv_sub1x,
        drv_d1_d3=drv_d1_d3,
        drv_d4_plus=drv_d4_plus,
        drv_d8_plus=drv_d8_plus,
        drv_weighted_x10=drv_weighted_x10,
        drv_logic_area=drv_logic_area,
        drv_logic_d4_plus=drv_logic_d4_plus,
        drv_logic_d8_plus=drv_logic_d8_plus,
        mod_accs=mod_accs,
        hierarchy_separator=hierarchy_separator,
        bist_ctrl_set_s=bist_ctrl_set_s,
        controller_cells=controller_cells,
        std_cell_count=std_cell_count,
        std_cell_area=std_cell_area,
        ignored_cell_count=ignored_cell_count,
        ff_cell_count=ff_cell_count,
        lat_cell_count=lat_cell_count,
        clk_cell_count=clk_cell_count,
        ff_cell_area=ff_cell_area,
        lat_cell_area=lat_cell_area,
        clk_cell_area=clk_cell_area,
        kind_vt_areas=kind_vt_areas_rs,
        kind_drv_areas=kind_drv_areas_rs,
        pmk_stats=pmk_stats_rs,
        built_cell_pack=built_cell_pack_rs,
        built_cell_name_pack=built_cell_name_pack_rs,
        built_pin_pack=built_pin_pack_rs,
    )
