"""High-throughput VWP-local DEF(.gz) + LEF(.gz) streaming & parallel extractor.

Raw DEF/LEF files are parsed strictly locally on VWP in bounded chunk memory and NEVER uploaded.
Implementation is modularized across focused submodules while preserving all public entrypoints:
- `lef_parser.py`: LEF(.gz) macro geometry, pin direction/center, and rectilinear OBS outlines.
- `def_cell_pack_collector.py`: std-cell hierarchy accumulators, Cell Pack & Cell Name Pack builders.
- `def_components_parser.py`: DEF COMPONENTS/PINS/REGIONS/BLOCKAGES/GROUPS streaming & fork parser.
- `def_mbist_extractor.py`: local Tessent MBIST NETS fanout graph & BIST summary resolver.
"""
from __future__ import annotations

from array import array
import base64
from collections import deque
from dataclasses import dataclass
import multiprocessing as mp
import os
from pathlib import Path
import re
import sys
from typing import Any

from ._pack_common import compute_lef_seed_pmk_sizes_um, compute_lef_seed_sizes_dbu
from ._rust_accel import get_rust_accel
from .cell_name_pack import BuiltCellNamePack, assemble_cell_name_pack_from_rust
from .cell_pack import (
    BuiltCellPack,
    MAX_HIER_DEPTH,
    MAX_NODE_DEPTH,
    MAX_SIZE_TABLE_V2,
    assemble_cell_pack_from_rust,
    compute_chunk_quantization,
)
from .classifier import (
    DefaultCellClassifier,
    DefaultMacroClassifier,
    FloorplanCellClassifier,
    FloorplanMacroClassifier,
    MacroClassification,
)
from .def_cell_pack_collector import (
    MODULE_TILE_GRID,
    _CellNameCollector,
    _CellPackCollector,
    _FastModAcc,
    _finalize_cell_and_pin_pack,
    _finalize_cell_name_pack,
)
from .pin_pack import (
    BuiltPinPack,
    PIN_TEMPLATE_NONE,
    assemble_pin_pack_from_rust,
    build_canonical_pin_templates,
)
from .pmk_pack import (
    BuiltPmkPack,
    PmkCellCollector,
    assemble_pmk_pack_from_rust,
    build_pmk_pack,
    build_pmk_scene_stats,
)
from .def_components_parser import (
    _END_SEC_RES,
    _FORK_CTX,
    _MbistMasterIndex,
    _PT_B_RE,
    _SKIP_SECTIONS,
    _TOP_KW_B_RE,
    _build_master_seed,
    _build_mbist_master_index,
    _classify_cell_with_fallback,
    _classify_master_with_fallback,
    _expand_def_points_b,
    _fork_parse_range,
    _gz_components_queue_worker,
    _parse_groups_bytes,
    _parse_pins_bytes,
    _parse_regions_or_blockages_bytes,
    _process_components_block,
    _resolve_cell_kind_code,
    _resolve_drive_code,
    _resolve_pmk_code,
    _resolve_vt_code,
)
from .def_mbist_extractor import (
    MBIST_STREAM_BLOCK_BYTES,
    _NETS_FORK_CTX,
    _compile_mbist_ctrl_re,
    _compute_bist_summary,
    _extract_tessent_bist_from_def,
    _extract_tessent_bist_from_def_rust,
    _find_end_nets,
    _fork_parse_nets_block,
    _iter_semi_subblocks,
    _parse_nets_block_fast,
    _prepare_mbist_nets_ctx,
    _solve_mbist_from_edges,
    _split_semicolon_ranges,
    apply_bist_map_to_scene,
)
from .lef_parser import (
    CHUNK_BYTES,
    _COMMENT_B_RE,
    _iter_raw_chunks,
    parse_lef_macros,
)
from .models import (
    FloorplanScene,
    MacroBox,
    ModuleRegionSummary,
    PinMarker,
    RegionBox,
    polygon_area,
)
from .routing_extractor import _HDR_SKIP_END_B_RES, _advance_def_quote_state

PARALLEL_DEF_MIN_BYTES = 8 * 1024 * 1024  # Use fork workers for >= 8 MiB uncompressed DEF
_GZ_COMP_BLOCK_BYTES = 2 * 1024 * 1024


@dataclass(slots=True)
class DefSectionIndex:
    """Reusable DEF section byte offsets & header slice captured during Pass 1 to eliminate redundant scans."""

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


def _scan_gz_def_metadata(def_path: Path, *, capture_header: bool) -> dict[str, Any]:
    """Fast C-memmem metadata scan for `.def.gz` (skips COMPONENTS/NETS/SPECIALNETS; captures header & small sections)."""
    design_name: str | None = None
    dbu: float | None = None
    die_pts: list[tuple[bytes, bytes]] = []
    pins_chunks: list[bytes] = []
    regions_chunks: list[bytes] = []
    blockages_chunks: list[bytes] = []
    groups_chunks: list[bytes] = []
    header_parts: list[bytes] = []
    header_len = 0
    header_cap = 32 * 1024 * 1024
    saw_nets = False

    def _app_hdr(piece: bytes) -> None:
        nonlocal header_len
        if not capture_header or saw_nets or not piece or header_len >= header_cap:
            return
        rem = header_cap - header_len
        header_parts.append(piece[:rem])
        header_len += min(len(piece), rem)

    mode: bytes = b"TOP"
    skip_kw: bytes = b""
    skip_end: bytes = b""
    skip_in_quote = False
    header_kw: bytes = b""
    sec_buf = bytearray()
    buf = b""
    for chunk in _iter_raw_chunks(def_path, CHUNK_BYTES):
        buf = buf + chunk
        pos = 0
        blen = len(buf)
        while pos < blen:
            if mode == b"SKIP":
                if skip_kw in (b"PROPERTYDEFINITIONS", b"BEGINEXT"):
                    end_re = _HDR_SKIP_END_B_RES[skip_kw]
                    scan = pos
                    found_end = None
                    cur_q = skip_in_quote
                    cur_p = pos
                    while scan < blen:
                        m_end = end_re.search(buf, scan)
                        if m_end is None:
                            break
                        cur_q = _advance_def_quote_state(buf, cur_p, m_end.start(), cur_q)
                        if not cur_q:
                            found_end = m_end
                            break
                        cur_p = m_end.start()
                        scan = m_end.end()
                    if found_end is None:
                        keep = min(64, blen - pos)
                        drop = blen - keep
                        nl_cut = buf.rfind(b"\n", pos, drop)
                        if nl_cut >= pos:
                            drop = nl_cut + 1
                        skip_in_quote = _advance_def_quote_state(buf, pos, drop, skip_in_quote)
                        buf = buf[drop:]
                        pos = blen
                        break
                    nl = buf.find(b"\n", found_end.end())
                    pos = (nl + 1) if nl >= 0 else found_end.end()
                    skip_kw = b""
                    skip_in_quote = False
                    mode = b"TOP"
                    continue
                keep_hdr = capture_header and (not saw_nets) and skip_kw in (b"VIAS", b"NONDEFAULTRULES")
                ep = buf.find(skip_end, pos)
                if ep < 0:
                    keep = min(64, blen - pos)
                    drop = blen - keep
                    if keep_hdr:
                        _app_hdr(buf[pos:drop])
                    buf = buf[drop:]
                    pos = blen
                    break
                nl = buf.find(b"\n", ep + len(skip_end))
                nxt = (nl + 1) if nl >= 0 else (ep + len(skip_end))
                if keep_hdr:
                    _app_hdr(buf[pos:nxt] + b"\n")
                pos = nxt
                skip_kw = b""
                skip_in_quote = False
                mode = b"TOP"
                continue
            if mode == b"HEADER_STMT":
                semi = buf.find(b";", pos)
                if semi < 0:
                    sec_buf.extend(buf[pos:])
                    buf = b""
                    break
                sec_buf.extend(buf[pos : semi + 1])
                pos = semi + 1
                stmt_b = bytes(sec_buf)
                sec_buf.clear()
                if b"#" in stmt_b:
                    stmt_b = _COMMENT_B_RE.sub(b"", stmt_b)
                if header_kw == b"DESIGN":
                    dm = re.search(rb"DESIGN\s+([^\s;]+)", stmt_b, re.IGNORECASE)
                    if dm:
                        design_name = dm.group(1).decode("utf-8", "replace")
                elif header_kw == b"UNITS":
                    _app_hdr(b"\n" + stmt_b + b"\n")
                    um = re.search(rb"MICRONS\s+(\d+)", stmt_b, re.IGNORECASE)
                    if um:
                        dbu = float(int(um.group(1)))
                elif header_kw == b"DIEAREA":
                    die_pts = _PT_B_RE.findall(stmt_b)
                mode = b"TOP"
                continue
            if mode in (b"PINS", b"REGIONS", b"BLOCKAGES", b"GROUPS"):
                em = _END_SEC_RES[mode].search(buf, pos)
                if em is None:
                    sec_buf.extend(buf[pos:])
                    buf = b""
                    break
                sec_buf.extend(buf[pos : em.start()])
                payload = bytes(sec_buf)
                sec_buf.clear()
                if mode == b"PINS":
                    pins_chunks.append(payload)
                elif mode == b"REGIONS":
                    regions_chunks.append(payload)
                elif mode == b"BLOCKAGES":
                    blockages_chunks.append(payload)
                else:
                    groups_chunks.append(payload)
                pos = em.end()
                mode = b"TOP"
                continue
            km = _TOP_KW_B_RE.search(buf, pos)
            if km is None:
                keep = min(64, blen - pos)
                drop = blen - keep
                _app_hdr(buf[pos:drop])
                buf = buf[drop:]
                break
            _app_hdr(buf[pos : km.start()])
            kw = km.group(1).upper()
            if kw == b"NETS":
                saw_nets = True
            if kw in (b"DESIGN", b"UNITS", b"DIEAREA"):
                header_kw = kw
                sec_buf.clear()
                pos = km.start(1)
                mode = b"HEADER_STMT"
                continue
            if kw == b"COMPONENTS" or kw in _SKIP_SECTIONS:
                skip_kw = kw
                skip_end = b"END COMPONENTS" if kw == b"COMPONENTS" else _SKIP_SECTIONS[kw]
                skip_in_quote = False
                if capture_header and (not saw_nets) and kw in (b"VIAS", b"NONDEFAULTRULES"):
                    _app_hdr(b"\n" + buf[km.start() : km.end()])
                pos = km.end()
                mode = b"SKIP"
                continue
            semi = buf.find(b";", km.end())
            if semi < 0:
                buf = buf[km.start() :]
                break
            pos = semi + 1
            sec_buf.clear()
            mode = kw
        else:
            buf = b""

    return {
        "design_name": design_name,
        "dbu": dbu,
        "die_pts": die_pts,
        "comp_ranges": [],
        "net_ranges": [],
        "pin_ranges": [],
        "pins_bytes": b"\n".join(pins_chunks),
        "regions_bytes": b"\n".join(regions_chunks),
        "blockages_bytes": b"\n".join(blockages_chunks),
        "groups_bytes": b"\n".join(groups_chunks),
        "header_bytes": b"".join(header_parts),
    }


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
    """High-speed DEF(.gz) + LEF extractor returning `(FloorplanScene, BuiltCellPack | None, BuiltCellNamePack | None, BuiltPinPack | None)`."""
    if not (1 <= cell_hier_depth <= MAX_HIER_DEPTH):
        raise ValueError(f"cell_hier_depth must be between 1 and {MAX_HIER_DEPTH}.")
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
    mbist_ctrl_re = _compile_mbist_ctrl_re(hierarchy_separator) if auto_detect_bist else None
    controller_cells: dict[bytes, tuple[str, str]] = {}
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
    has_ignored_inst_prefixes = bool(ignored_inst_prefixes_b)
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
    raw_die_pts: list[tuple[bytes, bytes]] = []
    die_polygon: list[tuple[float, float]] = []
    die_bbox: tuple[float, float, float, float] = (0.0, 0.0, 1000.0, 1000.0)
    macros: list[MacroBox] = []
    pins: list[PinMarker] = []
    regions: list[RegionBox] = []
    groups_to_region: dict[str, list[str]] = {}
    grid_len = grid_size * grid_size
    density = [0.0] * grid_len
    vt_lvt = [0.0] * grid_len
    vt_rvt = [0.0] * grid_len
    vt_hvt = [0.0] * grid_len
    vt_slvt = [0.0] * grid_len
    vt_lvt_llp = [0.0] * grid_len
    vt_rvt_llp = [0.0] * grid_len
    vt_hvt_llp = [0.0] * grid_len
    vt_slvt_llp = [0.0] * grid_len
    vt_outs_stream: tuple[list[float] | None, ...] = (
        None,
        vt_lvt,
        vt_rvt,
        vt_hvt,
        vt_slvt,
        vt_lvt_llp,
        vt_rvt_llp,
        vt_hvt_llp,
        vt_slvt_llp,
    )
    drv_sub1x = [0.0] * grid_len
    drv_d1_d3 = [0.0] * grid_len
    drv_d4_plus = [0.0] * grid_len
    drv_d8_plus = [0.0] * grid_len
    drv_weighted_x10 = [0.0] * grid_len
    drv_logic_area = [0.0] * grid_len
    drv_logic_d4_plus = [0.0] * grid_len
    drv_logic_d8_plus = [0.0] * grid_len
    mod_accs: dict[bytes, _FastModAcc] = {}
    want_pin_collect = bool(include_pin_pack and include_cell_pack and lef_macros)
    stream_cp_collector: _CellPackCollector | None = (
        _CellPackCollector(collect_pins=want_pin_collect) if include_cell_pack else None
    )
    fork_cp_collectors: list[_CellPackCollector] = []
    stream_cn_collector: _CellNameCollector | None = _CellNameCollector() if include_cell_name_pack else None
    fork_cn_collectors: list[_CellNameCollector] = []
    stream_pmk_collector: PmkCellCollector | None = PmkCellCollector() if include_pmk_pack else None
    fork_pmk_collectors: list[PmkCellCollector] = []
    stream_seq_hashes: array | None = array("q") if auto_detect_bist else None
    stream_exc_hashes: array | None = array("q") if auto_detect_bist else None
    stream_exc_pids: array | None = array("I") if auto_detect_bist else None
    fork_seq_hashes_parts: list[array] = []
    fork_exc_hashes_parts: list[array] = []
    fork_exc_pids_parts: list[array] = []
    std_cell_count = 0
    std_cell_area = 0.0
    ignored_cell_count = 0
    ff_cell_count = 0
    lat_cell_count = 0

    is_gz = def_path.name.lower().endswith(".gz")
    file_size = def_path.stat().st_size if def_path.is_file() else 0
    n_workers_cfg = min(workers or (os.cpu_count() or 1), 16)

    def _grid_factors() -> tuple[int, int, float, float, float, float, float, float, int, int, int]:
        x0, y0, x1, y1 = die_bbox
        x0_i = int(round(x0 * dbu))
        y0_i = int(round(y0 * dbu))
        x1_i = max(x0_i + 1, int(round(x1 * dbu)))
        y1_i = max(y0_i + 1, int(round(y1 * dbu)))
        dx_i = max(x1_i - x0_i, 1)
        dy_i = max(y1_i - y0_i, 1)
        (c_span_x, c_span_y), pos_q = compute_chunk_quantization((x0_i, y0_i, x1_i, y1_i))
        return (
            x0_i,
            y0_i,
            grid_size / dx_i,
            grid_size / dy_i,
            float(MODULE_TILE_GRID) / dx_i,
            float(MODULE_TILE_GRID) / dy_i,
            65535.0 / dx_i,
            65535.0 / dy_i,
            c_span_x,
            c_span_y,
            pos_q,
        )

    # ── Rust Pass 1 + Rayon COMPONENTS + ECO-stable CDC Pack Fast Path (.def and .def.gz) ──
    rs_mod = get_rust_accel()
    if (
        rs_mod is not None
        and file_size > 0
        and hasattr(rs_mod, "index_def_sections_rs")
        and hasattr(rs_mod, "scan_def_components_rs")
    ):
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

        if die_polygon:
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

            x0_r, y0_r, x1_r, y1_r = die_bbox
            die_bbox_dbu_r = (
                int(round(x0_r * dbu)),
                int(round(y0_r * dbu)),
                max(int(round(x0_r * dbu)) + 1, int(round(x1_r * dbu))),
                max(int(round(y0_r * dbu)) + 1, int(round(y1_r * dbu))),
            )

            # LEF-seeded ECO-stable tables (prevent index drift across ECO revisions)
            seed_sizes_dbu = compute_lef_seed_sizes_dbu(lef_macros, dbu, cap=MAX_SIZE_TABLE_V2)
            seed_pmk_sizes_um = compute_lef_seed_pmk_sizes_um(lef_macros)
            pin_dbu = max(
                max(1, int(round(dbu))),
                max((int(round(float(v.get("lef_units_dbu") or dbu))) for v in lef_macros.values()), default=int(round(dbu))),
            )
            core_master_to_tid: dict[str, int] = {}
            preseeded_core_pins: tuple[list[str], int, list[Any], dict[str, int]] | None = None
            want_pins_rs = bool(want_pin_collect)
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

            def _run_rs_comp_scan() -> dict[str, Any]:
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
                    die_bbox_dbu_r,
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

            rs_comp = _run_rs_comp_scan()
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
                rs_comp = _run_rs_comp_scan()

            std_cell_count = int(rs_comp["std_count"])
            std_cell_area = float(rs_comp["std_area"])
            ignored_cell_count = int(rs_comp["ignored_count"])
            ff_cell_count = int(rs_comp["ff_count"])
            lat_cell_count = int(rs_comp["lat_count"])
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

            for ib, cp_s, cnum_s in rs_comp["controller_cells"]:
                controller_cells[bytes(ib)] = (str(cp_s), str(cnum_s))

            # Parse <= 4,000 hard macros using Python's exact macro builder (preserves corporate enrich_macro_instance)
            macro_stmts_rs = rs_comp.get("macro_stmts") or []
            if macro_stmts_rs:
                macro_blob = b";\n".join(bytes(ms) for ms in macro_stmts_rs) + b";"
                _dummy_grid = [0.0] * grid_len
                _dummy_mods: dict[bytes, _FastModAcc] = {}
                gf_x0, gf_y0, gf_ixg, gf_iyg, gf_ixt, gf_iyt, *_ = _grid_factors()
                _process_components_block(
                    macro_blob,
                    master_cache=master_cache,
                    lef_macros=lef_macros,
                    classifier=macro_classifier,
                    default_classifier=default_classifier,
                    cell_classifier=cell_classifier,
                    default_cell_classifier=default_cell_classifier,
                    ignored_inst_prefixes_b=ignored_inst_prefixes_b,
                    has_ignored_inst_prefixes=has_ignored_inst_prefixes,
                    scope_kind=scope_kind,
                    exact_macro_b_set=exact_macro_b_set,
                    has_exact_macros=has_exact_macros,
                    bist_b_lookup=bist_b_lookup,
                    has_bist=has_bist,
                    dbu=dbu,
                    die_x0_i=gf_x0,
                    die_y0_i=gf_y0,
                    inv_span_x_grid=gf_ixg,
                    inv_span_y_grid=gf_iyg,
                    inv_span_x_tile=gf_ixt,
                    inv_span_y_tile=gf_iyt,
                    grid_size=grid_size,
                    sep_b=sep_b,
                    macros_out=macros,
                    density_out=_dummy_grid,
                    mod_accs=_dummy_mods,
                )

            if groups_to_region and regions:
                for reg in regions:
                    if reg.kind == "region" and reg.name in groups_to_region:
                        reg.member_patterns = list(groups_to_region[reg.name][:64])

            # Assemble pre-encoded Rust CDC packs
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

            # Reuse final FloorplanScene assembly below by jumping via local helper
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
                pmk_stats=pmk_stats_rs,
                built_cell_pack=built_cell_pack_rs,
                built_cell_name_pack=built_cell_name_pack_rs,
                built_pin_pack=built_pin_pack_rs,
            )

    has_fork_support = sys.platform.startswith("linux") and "fork" in mp.get_all_start_methods() and n_workers_cfg >= 2
    can_fork = (not is_gz) and file_size >= PARALLEL_DEF_MIN_BYTES and has_fork_support
    comp_ranges: list[tuple[int, int]] = []  # Recorded during scan for uncompressed DEF
    net_ranges: list[tuple[int, int]] = []  # Recorded during scan for uncompressed DEF (local MBIST fanout)

    # State machine over 16 MiB raw byte chunks
    mode: bytes = b"TOP"  # TOP | SKIP | COMPONENTS | NETS_MBIST | PINS | BLOCKAGES | REGIONS | HEADER_STMT
    skip_kw: bytes = b""
    skip_end_tok: bytes = b""
    skip_in_quote = False
    skip_start_abs = 0
    header_kw: bytes = b""
    sec_buf = bytearray()
    comp_rem = b""
    comp_start_abs = 0
    saw_components_stream = False
    nets_rem = b""
    mbist_stream_done = False
    mbist_stream_target_srams: list[str] = []
    mbist_stream_edge_parts: list[tuple[array, array, list[tuple[int, int, bytes]]]] = []
    mbist_stream_ctx: dict[str, Any] | None = None
    mbist_pool: Any = None
    mbist_in_flight: deque[Any] = deque()
    mbist_max_inflight = max(2, n_workers_cfg * 2)
    mbist_inline_es = array("q")
    mbist_inline_ed = array("q")
    mbist_inline_se: list[tuple[int, int, bytes]] = []

    def _submit_stream_nets(chunk_b: bytes) -> None:
        if not chunk_b or mbist_stream_ctx is None:
            return
        if mbist_pool is not None:
            for sub_b in _iter_semi_subblocks(chunk_b, MBIST_STREAM_BLOCK_BYTES):
                mbist_in_flight.append(mbist_pool.apply_async(_fork_parse_nets_block, (sub_b,)))
                while len(mbist_in_flight) >= mbist_max_inflight:
                    mbist_stream_edge_parts.append(mbist_in_flight.popleft().get())
        else:
            _parse_nets_block_fast(chunk_b, mbist_stream_ctx, mbist_inline_es, mbist_inline_ed, mbist_inline_se)

    def _finish_stream_nets(*, drain: bool) -> None:
        nonlocal mbist_pool, mbist_stream_done
        if drain:
            while mbist_in_flight:
                mbist_stream_edge_parts.append(mbist_in_flight.popleft().get())
            if mbist_inline_es or mbist_inline_se:
                mbist_stream_edge_parts.append((mbist_inline_es, mbist_inline_ed, mbist_inline_se))
            mbist_stream_done = True
        if mbist_pool is not None:
            if drain:
                mbist_pool.close()
                mbist_pool.join()
            else:
                mbist_pool.terminate()
                mbist_pool.join()
            mbist_pool = None
        _NETS_FORK_CTX.clear()

    buf = b""
    buf_abs_start = 0  # Absolute file byte offset corresponding to buf[0]

    # Lightweight Pass 1 header capture (UNITS + TRACKS + VIAS + NONDEFAULTRULES) for downstream packs
    capture_header = section_index_out is not None
    header_parts: list[bytes] = []
    header_len = 0
    header_cap = 64 * 1024 * 1024
    saw_nets_header = False

    def _append_hdr(piece: bytes) -> None:
        nonlocal header_len
        if not capture_header or saw_nets_header or not piece or header_len >= header_cap:
            return
        rem = header_cap - header_len
        if len(piece) > rem:
            piece = piece[:rem]
        header_parts.append(piece)
        header_len += len(piece)

    # Parallel streaming fork workers for `.def.gz` COMPONENTS
    use_gz_comp_fork = bool(is_gz and has_fork_support)
    gz_comp_task_q: Any = None
    gz_comp_out_q: Any = None
    gz_comp_procs: list[Any] = []

    def _merge_fork_comp_results(results_list: list[Any]) -> None:
        nonlocal std_cell_count, std_cell_area, ignored_cell_count, ff_cell_count, lat_cell_count
        for (
            m_part,
            d_part,
            vt_parts,
            drv_parts,
            mod_part,
            cp_part,
            cn_part,
            pmk_part,
            ctrl_part,
            seq_part,
            exc_h_part,
            exc_p_part,
            cnt_part,
            area_part,
            ign_part,
            ff_part,
            lat_part,
        ) in results_list:
            if len(macros) < 4000:
                macros.extend(m_part[: 4000 - len(macros)])
            (
                vt_lvt_p,
                vt_rvt_p,
                vt_hvt_p,
                vt_slvt_p,
                vt_lvt_llp_p,
                vt_rvt_llp_p,
                vt_hvt_llp_p,
                vt_slvt_llp_p,
            ) = vt_parts
            (
                drv_sub1x_p,
                drv_d1_d3_p,
                drv_d4_plus_p,
                drv_d8_plus_p,
                drv_weighted_x10_p,
                drv_logic_area_p,
                drv_logic_d4_plus_p,
                drv_logic_d8_plus_p,
            ) = drv_parts
            for idx in range(len(density)):
                density[idx] += d_part[idx]
                vt_lvt[idx] += vt_lvt_p[idx]
                vt_rvt[idx] += vt_rvt_p[idx]
                vt_hvt[idx] += vt_hvt_p[idx]
                vt_slvt[idx] += vt_slvt_p[idx]
                vt_lvt_llp[idx] += vt_lvt_llp_p[idx]
                vt_rvt_llp[idx] += vt_rvt_llp_p[idx]
                vt_hvt_llp[idx] += vt_hvt_llp_p[idx]
                vt_slvt_llp[idx] += vt_slvt_llp_p[idx]
                drv_sub1x[idx] += drv_sub1x_p[idx]
                drv_d1_d3[idx] += drv_d1_d3_p[idx]
                drv_d4_plus[idx] += drv_d4_plus_p[idx]
                drv_d8_plus[idx] += drv_d8_plus_p[idx]
                drv_weighted_x10[idx] += drv_weighted_x10_p[idx]
                drv_logic_area[idx] += drv_logic_area_p[idx]
                drv_logic_d4_plus[idx] += drv_logic_d4_plus_p[idx]
                drv_logic_d8_plus[idx] += drv_logic_d8_plus_p[idx]
            for pk, pacc in mod_part.items():
                existing_acc = mod_accs.get(pk)
                if existing_acc is not None:
                    existing_acc.merge_from(pacc)
                elif len(mod_accs) < 1000:
                    mod_accs[pk] = pacc
            if cp_part is not None and cp_part.node_keys:
                fork_cp_collectors.append(cp_part)
            if cn_part is not None and cn_part.parent_keys:
                fork_cn_collectors.append(cn_part)
            if pmk_part is not None and pmk_part.records:
                fork_pmk_collectors.append(pmk_part)
            if ctrl_part:
                controller_cells.update(ctrl_part)
            if seq_part:
                fork_seq_hashes_parts.append(seq_part)
            if exc_h_part and exc_p_part:
                fork_exc_hashes_parts.append(exc_h_part)
                fork_exc_pids_parts.append(exc_p_part)
            std_cell_count += cnt_part
            std_cell_area += area_part
            ignored_cell_count += ign_part
            ff_cell_count += ff_part
            lat_cell_count += lat_part

    def _populate_fork_ctx() -> None:
        die_x0_i, die_y0_i, inv_gx, inv_gy, inv_tx, inv_ty, inv_nx, inv_ny, c_span_x, c_span_y, pos_q = _grid_factors()
        _FORK_CTX.clear()
        _FORK_CTX.update(
            def_path=def_path,
            grid_size=grid_size,
            master_seed=master_seed,
            lef_macros=lef_macros,
            classifier=macro_classifier,
            default_classifier=default_classifier,
            cell_classifier=cell_classifier,
            default_cell_classifier=default_cell_classifier,
            ignored_inst_prefixes_b=ignored_inst_prefixes_b,
            has_ignored_inst_prefixes=has_ignored_inst_prefixes,
            scope_kind=scope_kind,
            exact_macro_b_set=exact_macro_b_set,
            has_exact_macros=has_exact_macros,
            bist_b_lookup=bist_b_lookup,
            has_bist=has_bist,
            dbu=dbu,
            die_x0_i=die_x0_i,
            die_y0_i=die_y0_i,
            inv_span_x_grid=inv_gx,
            inv_span_y_grid=inv_gy,
            inv_span_x_tile=inv_tx,
            inv_span_y_tile=inv_ty,
            sep_b=sep_b,
            include_cell_pack=include_cell_pack,
            include_pin_pack=want_pin_collect,
            include_cell_name_pack=include_cell_name_pack,
            include_pmk_pack=include_pmk_pack,
            inv_span_x_name=inv_nx,
            inv_span_y_name=inv_ny,
            chunk_span_x=c_span_x,
            chunk_span_y=c_span_y,
            pos_quantum=pos_q,
            cell_hier_depth=cell_hier_depth,
            mbist_ctrl_re=mbist_ctrl_re,
            mbist_index=mbist_index,
            bist_ctrl_prefixes_b=bist_ctrl_prefixes_b,
        )

    def _process_stream_comp_block(work_bytes: bytes) -> None:
        nonlocal std_cell_count, std_cell_area, ignored_cell_count, ff_cell_count, lat_cell_count
        die_x0_i, die_y0_i, inv_gx, inv_gy, inv_tx, inv_ty, inv_nx, inv_ny, c_span_x, c_span_y, pos_q = _grid_factors()
        c, a, ign, ffc, latc = _process_components_block(
            work_bytes,
            master_cache=master_cache,
            lef_macros=lef_macros,
            classifier=macro_classifier,
            default_classifier=default_classifier,
            cell_classifier=cell_classifier,
            default_cell_classifier=default_cell_classifier,
            ignored_inst_prefixes_b=ignored_inst_prefixes_b,
            has_ignored_inst_prefixes=has_ignored_inst_prefixes,
            scope_kind=scope_kind,
            exact_macro_b_set=exact_macro_b_set,
            has_exact_macros=has_exact_macros,
            bist_b_lookup=bist_b_lookup,
            has_bist=has_bist,
            dbu=dbu,
            die_x0_i=die_x0_i,
            die_y0_i=die_y0_i,
            inv_span_x_grid=inv_gx,
            inv_span_y_grid=inv_gy,
            inv_span_x_tile=inv_tx,
            inv_span_y_tile=inv_ty,
            grid_size=grid_size,
            sep_b=sep_b,
            macros_out=macros,
            density_out=density,
            mod_accs=mod_accs,
            vt_outs=vt_outs_stream,
            drv_sub1x_out=drv_sub1x,
            drv_d1_d3_out=drv_d1_d3,
            drv_d4_plus_out=drv_d4_plus,
            drv_d8_plus_out=drv_d8_plus,
            drv_weighted_x10_out=drv_weighted_x10,
            drv_logic_area_out=drv_logic_area,
            drv_logic_d4_plus_out=drv_logic_d4_plus,
            drv_logic_d8_plus_out=drv_logic_d8_plus,
            cell_pack_collector=stream_cp_collector,
            cell_name_collector=stream_cn_collector,
            pmk_collector=stream_pmk_collector,
            inv_span_x_name=inv_nx,
            inv_span_y_name=inv_ny,
            chunk_span_x=c_span_x,
            chunk_span_y=c_span_y,
            pos_quantum=pos_q,
            cell_hier_depth=cell_hier_depth,
            mbist_ctrl_re=mbist_ctrl_re,
            controller_cells_out=controller_cells,
            mbist_index=mbist_index,
            mbist_seq_hashes_out=stream_seq_hashes,
            mbist_exc_hashes_out=stream_exc_hashes,
            mbist_exc_pids_out=stream_exc_pids,
            bist_ctrl_prefixes_b=bist_ctrl_prefixes_b,
        )
        std_cell_count += c
        std_cell_area += a
        ignored_cell_count += ign
        ff_cell_count += ffc
        lat_cell_count += latc

    def _start_gz_comp_workers() -> None:
        nonlocal gz_comp_task_q, gz_comp_out_q, gz_comp_procs
        if gz_comp_procs:
            return
        _populate_fork_ctx()
        ctx_mp = mp.get_context("fork")
        gz_comp_task_q = ctx_mp.Queue(maxsize=n_workers_cfg * 2)
        gz_comp_out_q = ctx_mp.Queue()
        gz_comp_procs = [
            ctx_mp.Process(target=_gz_components_queue_worker, args=(gz_comp_task_q, gz_comp_out_q))
            for _ in range(n_workers_cfg)
        ]
        for p in gz_comp_procs:
            p.start()

    def _finish_gz_comp_workers(*, drain: bool) -> None:
        nonlocal gz_comp_task_q, gz_comp_out_q, gz_comp_procs
        if not gz_comp_procs:
            return
        procs_local = gz_comp_procs
        tq_local = gz_comp_task_q
        oq_local = gz_comp_out_q
        gz_comp_procs = []
        gz_comp_task_q = None
        gz_comp_out_q = None
        try:
            if drain:
                for _ in procs_local:
                    tq_local.put(None)
                raw_res = [oq_local.get() for _ in procs_local]
                for p in procs_local:
                    p.join()
                good_res = []
                for r in raw_res:
                    if isinstance(r, BaseException):
                        raise r
                    good_res.append(r)
                _merge_fork_comp_results(good_res)
            else:
                for p in procs_local:
                    if p.is_alive():
                        p.terminate()
                for p in procs_local:
                    p.join()
        finally:
            _FORK_CTX.clear()

    try:
        for chunk in _iter_raw_chunks(def_path, CHUNK_BYTES):
            buf = buf + chunk
            pos = 0
            blen = len(buf)

            while pos < blen:
                if mode == b"SKIP":
                    if skip_kw == b"NETS":
                        end_m = _find_end_nets(buf, pos)
                        if end_m is None:
                            keep = min(64, blen - pos)
                            drop = blen - keep
                            buf = buf[drop:]
                            buf_abs_start += drop
                            pos = blen
                            break
                        if not is_gz:
                            net_ranges.append((skip_start_abs, buf_abs_start + end_m.start()))
                        pos = end_m.end()
                        skip_kw = b""
                        mode = b"TOP"
                        continue
                    if skip_kw in (b"PROPERTYDEFINITIONS", b"BEGINEXT"):
                        end_re = _HDR_SKIP_END_B_RES[skip_kw]
                        scan = pos
                        found_end = None
                        cur_q = skip_in_quote
                        cur_p = pos
                        while scan < blen:
                            m_end = end_re.search(buf, scan)
                            if m_end is None:
                                break
                            cur_q = _advance_def_quote_state(buf, cur_p, m_end.start(), cur_q)
                            if not cur_q:
                                found_end = m_end
                                break
                            cur_p = m_end.start()
                            scan = m_end.end()
                        if found_end is None:
                            keep = min(64, blen - pos)
                            drop = blen - keep
                            nl_cut = buf.rfind(b"\n", pos, drop)
                            if nl_cut >= pos:
                                drop = nl_cut + 1
                            skip_in_quote = _advance_def_quote_state(buf, pos, drop, skip_in_quote)
                            buf = buf[drop:]
                            buf_abs_start += drop
                            pos = blen
                            break
                        nl = buf.find(b"\n", found_end.end())
                        pos = (nl + 1) if nl >= 0 else found_end.end()
                        skip_kw = b""
                        skip_in_quote = False
                        mode = b"TOP"
                        continue
                    # C memmem scan across multi-hundred-MB SPECIALNETS / FILLS / VIAS
                    keep_hdr_sec = capture_header and (not saw_nets_header) and skip_kw in (b"VIAS", b"NONDEFAULTRULES")
                    ep = buf.find(skip_end_tok, pos)
                    if ep < 0:
                        # Keep last 64 bytes in case 'END ...' straddles a 16 MiB chunk boundary
                        keep = min(64, blen - pos)
                        drop = blen - keep
                        if keep_hdr_sec:
                            _append_hdr(buf[pos:drop])
                        buf = buf[drop:]
                        buf_abs_start += drop
                        pos = blen  # exit inner while -> read next chunk
                        break
                    nl = buf.find(b"\n", ep + len(skip_end_tok))
                    next_pos = (nl + 1) if nl >= 0 else (ep + len(skip_end_tok))
                    if keep_hdr_sec:
                        _append_hdr(buf[pos:next_pos] + b"\n")
                    pos = next_pos
                    skip_kw = b""
                    skip_in_quote = False
                    mode = b"TOP"
                    continue

                if mode == b"NETS_MBIST":
                    rem_len = len(nets_rem)
                    work = (nets_rem + buf[pos:]) if rem_len else buf[pos:]
                    end_m = _find_end_nets(work, 0)
                    if end_m is None:
                        last_semi = work.rfind(b";")
                        if last_semi >= 0:
                            _submit_stream_nets(work[: last_semi + 1])
                            nets_rem = work[last_semi + 1 :]
                        else:
                            nets_rem = work
                        buf_abs_start += blen
                        buf = b""
                        break
                    nets_rem = b""
                    if end_m.start() > 0:
                        _submit_stream_nets(work[: end_m.start()])
                    _finish_stream_nets(drain=True)
                    pos += max(0, end_m.end() - rem_len)
                    mode = b"TOP"
                    continue

                if mode == b"HEADER_STMT":
                    semi = buf.find(b";", pos)
                    if semi < 0:
                        sec_buf.extend(buf[pos:])
                        buf_abs_start += blen
                        buf = b""
                        break
                    sec_buf.extend(buf[pos : semi + 1])
                    pos = semi + 1
                    stmt_b = bytes(sec_buf)
                    sec_buf.clear()
                    if b"#" in stmt_b:
                        stmt_b = _COMMENT_B_RE.sub(b"", stmt_b)
                    if header_kw == b"DESIGN":
                        dm = re.search(rb"DESIGN\s+([^\s;]+)", stmt_b, re.IGNORECASE)
                        if dm:
                            design_name = dm.group(1).decode("utf-8", "replace")
                    elif header_kw == b"UNITS":
                        _append_hdr(b"\n" + stmt_b + b"\n")
                        um = re.search(rb"MICRONS\s+(\d+)", stmt_b, re.IGNORECASE)
                        if um:
                            dbu = float(int(um.group(1)))
                            if raw_die_pts:
                                pts = _expand_def_points_b(raw_die_pts, dbu)
                                if len(pts) >= 3:
                                    die_polygon = pts
                                    xs = [p[0] for p in pts]
                                    ys = [p[1] for p in pts]
                                    die_bbox = (min(xs), min(ys), max(xs), max(ys))
                    elif header_kw == b"DIEAREA":
                        raw_die_pts = _PT_B_RE.findall(stmt_b)
                        pts = _expand_def_points_b(raw_die_pts, dbu)
                        if len(pts) >= 3:
                            die_polygon = pts
                            xs = [p[0] for p in pts]
                            ys = [p[1] for p in pts]
                            die_bbox = (min(xs), min(ys), max(xs), max(ys))
                    mode = b"TOP"
                    continue

                if mode == b"COMPONENTS":
                    if can_fork:
                        ep = buf.find(b"END COMPONENTS", pos)
                        if ep >= 0:
                            end_m = _END_SEC_RES[b"COMPONENTS"].search(buf, max(pos, ep - 16), min(blen, ep + 32))
                        elif buf.find(b"END  COMPONENTS", pos) >= 0 or buf.find(b"END\tCOMPONENTS", pos) >= 0 or buf.find(b"end components", pos) >= 0:
                            end_m = _END_SEC_RES[b"COMPONENTS"].search(buf, pos)
                        else:
                            end_m = None
                        if end_m is None:
                            keep = min(64, blen - pos)
                            drop = blen - keep
                            buf = buf[drop:]
                            buf_abs_start += drop
                            break
                        comp_end_abs = buf_abs_start + end_m.start()
                        comp_ranges.append((comp_start_abs, comp_end_abs))
                        pos = end_m.end()
                        mode = b"TOP"
                        continue

                    end_m = _END_SEC_RES[b"COMPONENTS"].search(buf, pos)
                    if use_gz_comp_fork:
                        _start_gz_comp_workers()
                        if end_m is None:
                            work = comp_rem + buf[pos:]
                            last_semi = work.rfind(b";")
                            if last_semi >= 0:
                                for sub_b in _iter_semi_subblocks(work[: last_semi + 1], _GZ_COMP_BLOCK_BYTES):
                                    gz_comp_task_q.put(sub_b)
                                comp_rem = work[last_semi + 1 :]
                            else:
                                comp_rem = work
                            buf_abs_start += blen
                            buf = b""
                            break
                        work = comp_rem + buf[pos : end_m.start()]
                        comp_rem = b""
                        if work:
                            for sub_b in _iter_semi_subblocks(work, _GZ_COMP_BLOCK_BYTES):
                                gz_comp_task_q.put(sub_b)
                        _finish_gz_comp_workers(drain=True)
                        saw_components_stream = True
                        pos = end_m.end()
                        mode = b"TOP"
                        continue

                    # Streaming single-process bytes fast path (for < 8 MiB .def or non-fork OS)
                    if end_m is None:
                        work = comp_rem + buf[pos:]
                        last_semi = work.rfind(b";")
                        if last_semi >= 0:
                            _process_stream_comp_block(work[: last_semi + 1])
                            comp_rem = work[last_semi + 1 :]
                        else:
                            comp_rem = work
                        buf_abs_start += blen
                        buf = b""
                        break

                    work = comp_rem + buf[pos : end_m.start()]
                    comp_rem = b""
                    if work:
                        _process_stream_comp_block(work)
                    if not is_gz:
                        comp_ranges.append((comp_start_abs, buf_abs_start + end_m.start()))
                    saw_components_stream = True
                    pos = end_m.end()
                    mode = b"TOP"
                    continue

                if mode in (b"PINS", b"BLOCKAGES", b"REGIONS", b"GROUPS"):
                    em = _END_SEC_RES[mode].search(buf, pos)
                    cap_reached = (
                        (mode == b"PINS" and len(pins) >= 4000)
                        or (mode in (b"BLOCKAGES", b"REGIONS") and len(regions) >= 1000)
                        or (mode == b"GROUPS" and len(groups_to_region) >= 500)
                    )
                    if cap_reached:
                        skip_kw = mode
                        skip_end_tok = b"END " + mode
                        mode = b"SKIP"
                        continue
                    if em is None:
                        # Flush complete statements incrementally so memory stays bounded even on huge PINS
                        work = bytes(sec_buf) + buf[pos:]
                        sec_buf.clear()
                        last_semi = work.rfind(b";")
                        if last_semi >= 0:
                            ready = work[: last_semi + 1]
                            sec_buf.extend(work[last_semi + 1 :])
                            if mode == b"PINS":
                                _parse_pins_bytes(ready, dbu, die_bbox, pins)
                            elif mode == b"GROUPS":
                                _parse_groups_bytes(ready, groups_to_region)
                            else:
                                _parse_regions_or_blockages_bytes(ready, mode, dbu, regions)
                        else:
                            sec_buf.extend(work)
                        buf_abs_start += blen
                        buf = b""
                        break

                    ready = bytes(sec_buf) + buf[pos : em.start()]
                    sec_buf.clear()
                    if ready:
                        if mode == b"PINS":
                            _parse_pins_bytes(ready, dbu, die_bbox, pins)
                        elif mode == b"GROUPS":
                            _parse_groups_bytes(ready, groups_to_region)
                        else:
                            _parse_regions_or_blockages_bytes(ready, mode, dbu, regions)
                    pos = em.end()
                    mode = b"TOP"
                    continue

                # === mode == b"TOP": C regex jumps over ROW / TRACKS / GCELLGRID / comments ===
                km = _TOP_KW_B_RE.search(buf, pos)
                if km is None:
                    keep = min(64, blen - pos)
                    drop = blen - keep
                    _append_hdr(buf[pos:drop])
                    buf = buf[drop:]
                    buf_abs_start += drop
                    break

                _append_hdr(buf[pos : km.start()])
                kw_upper = km.group(1).upper()
                if kw_upper == b"NETS":
                    saw_nets_header = True
                if kw_upper in (b"DESIGN", b"UNITS", b"DIEAREA"):
                    header_kw = kw_upper
                    sec_buf.clear()
                    pos = km.start(1)
                    mode = b"HEADER_STMT"
                    continue

                if kw_upper == b"NETS" and is_gz and auto_detect_bist and saw_components_stream and controller_cells and mbist_index is not None:
                    semi = buf.find(b";", km.end())
                    if semi < 0:
                        drop = km.start()
                        buf = buf[drop:]
                        buf_abs_start += drop
                        break
                    seq_set = set(stream_seq_hashes) if stream_seq_hashes else set()
                    for sp in fork_seq_hashes_parts:
                        seq_set.update(sp)
                    exc_dict = (
                        dict(zip(stream_exc_hashes, stream_exc_pids))
                        if (stream_exc_hashes and stream_exc_pids)
                        else {}
                    )
                    for eh, ep_arr in zip(fork_exc_hashes_parts, fork_exc_pids_parts):
                        exc_dict.update(zip(eh, ep_arr))
                    prep = _prepare_mbist_nets_ctx(
                        def_path=def_path,
                        macros=macros,
                        controller_cells=controller_cells,
                        seq_hashes=seq_set,
                        exc_inst_profile=exc_dict,
                        mbist_index=mbist_index,
                    )
                    if prep is not None:
                        mbist_stream_ctx, mbist_stream_target_srams = prep
                        if has_fork_support:
                            _NETS_FORK_CTX.clear()
                            _NETS_FORK_CTX.update(mbist_stream_ctx)
                            mbist_pool = mp.get_context("fork").Pool(processes=n_workers_cfg)
                        pos = semi + 1
                        nets_rem = b""
                        mode = b"NETS_MBIST"
                        continue

                if kw_upper in _SKIP_SECTIONS:
                    skip_kw = kw_upper
                    skip_end_tok = _SKIP_SECTIONS[kw_upper]
                    skip_in_quote = False
                    if capture_header and (not saw_nets_header) and kw_upper in (b"VIAS", b"NONDEFAULTRULES"):
                        _append_hdr(b"\n" + buf[km.start() : km.end()])
                    pos = km.end()
                    skip_start_abs = buf_abs_start + pos
                    mode = b"SKIP"
                    continue

                # COMPONENTS | PINS | BLOCKAGES | REGIONS -> advance past header ';'
                semi = buf.find(b";", km.end())
                if semi < 0:
                    # Section header ';' is in the next chunk; keep from keyword start
                    drop = km.start()
                    buf = buf[drop:]
                    buf_abs_start += drop
                    break
                pos = semi + 1
                if kw_upper == b"COMPONENTS":
                    comp_rem = b""
                    comp_start_abs = buf_abs_start + pos
                    mode = b"COMPONENTS"
                else:
                    sec_buf.clear()
                    mode = kw_upper

            else:
                buf_abs_start += blen
                buf = b""
    finally:
        if gz_comp_procs:
            _finish_gz_comp_workers(drain=False)
        if mbist_pool is not None:
            _finish_stream_nets(drain=False)

    if section_index_out is not None:
        section_index_out.append(
            DefSectionIndex(
                def_path=def_path,
                is_gz=is_gz,
                dbu=dbu,
                comp_ranges=tuple(comp_ranges),
                net_ranges=tuple(net_ranges),
                header_bytes=b"".join(header_parts),
            )
        )

    # Execute parallel fork range workers for large uncompressed DEF COMPONENTS
    if can_fork and comp_ranges:
        n_workers = min(workers or (os.cpu_count() or 4), 16)
        total_comp_bytes = sum(max(0, e - s) for s, e in comp_ranges)
        sub_ranges = _split_semicolon_ranges(
            def_path,
            comp_ranges,
            n_workers,
            min_slice_bytes=max(1024 * 1024, min(4 * 1024 * 1024, total_comp_bytes // max(1, n_workers))),
        )

        _populate_fork_ctx()
        try:
            ctx_mp = mp.get_context("fork")
            with ctx_mp.Pool(processes=min(len(sub_ranges), n_workers)) as pool:
                results = pool.map(_fork_parse_range, sub_ranges)
        finally:
            _FORK_CTX.clear()

        _merge_fork_comp_results(results)

    if not die_polygon:
        if macros:
            xs = [b for m in macros for b in (m.llx, m.bbox()[2])]
            ys = [b for m in macros for b in (m.lly, m.bbox()[3])]
            pad = 20.0
            die_bbox = (round(min(xs) - pad, 2), round(min(ys) - pad, 2), round(max(xs) + pad, 2), round(max(ys) + pad, 2))
        x0, y0, x1, y1 = die_bbox
        die_polygon = [(x0, y0), (x1, y0), (x1, y1), (x0, y1)]

    if groups_to_region and regions:
        for reg in regions:
            if reg.kind == "region" and reg.name in groups_to_region:
                reg.member_patterns = list(groups_to_region[reg.name][:64])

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
            # Strict std-cell-only area basis: macros, SRAMs, fillers, and empty die area are excluded.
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
        vt_density_grids = {
            "lvt": lvt_grid,
            "rvt": rvt_grid,
            "hvt": hvt_grid,
        }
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
            # Strict std-cell-only area basis: macros, SRAMs, fillers, and empty die area are excluded.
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
        drive_density_grids = {
            "sub1x": sub1x_grid,
            "d1_d3": d1_d3_grid,
            "d4_plus": d4_plus_grid,
        }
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

    built_cell_pack: BuiltCellPack | None = None
    built_pin_pack: BuiltPinPack | None = None
    if (include_cell_pack and std_cell_count > 0) or (include_pin_pack and lef_macros and macros):
        cp_collectors = list(fork_cp_collectors)
        if stream_cp_collector is not None and stream_cp_collector.node_keys:
            cp_collectors.append(stream_cp_collector)
        x0_i = int(round(x0 * dbu))
        y0_i = int(round(y0 * dbu))
        x1_i = max(x0_i + 1, int(round(x1 * dbu)))
        y1_i = max(y0_i + 1, int(round(y1 * dbu)))
        built_cell_pack, built_pin_pack = _finalize_cell_and_pin_pack(
            cp_collectors if include_cell_pack else [],
            fp_ver=fp_ver,
            design_name=design_name,
            dbu=max(1, int(round(dbu))),
            die_bbox_dbu=(x0_i, y0_i, x1_i, y1_i),
            hier_separator=hierarchy_separator,
            hier_depth=cell_hier_depth,
            design_stage=design_stage,
            preserved_paths=preserved_ctrl_paths or None,
            lef_macros=lef_macros,
            macros=macros,
            include_pin_pack=bool(include_pin_pack and lef_macros),
            workers=workers,
        )

    built_cell_name_pack: BuiltCellNamePack | None = None
    if include_cell_name_pack and std_cell_count > 0:
        cn_collectors = list(fork_cn_collectors)
        if stream_cn_collector is not None and stream_cn_collector.parent_keys:
            cn_collectors.append(stream_cn_collector)
        built_cell_name_pack = _finalize_cell_name_pack(
            cn_collectors,
            fp_ver=fp_ver,
            design_name=design_name,
            hier_separator=hierarchy_separator,
            die_bbox_um=die_bbox,
            design_stage=design_stage,
            workers=workers,
        )
        fork_cn_collectors.clear()
        stream_cn_collector = None

    merged_pmk_collector = PmkCellCollector()
    if stream_pmk_collector is not None and stream_pmk_collector.records:
        merged_pmk_collector.merge_from(stream_pmk_collector)
    for pc in fork_pmk_collectors:
        merged_pmk_collector.merge_from(pc)
    fork_pmk_collectors.clear()
    stream_pmk_collector = None
    pmk_stats = build_pmk_scene_stats(merged_pmk_collector)
    if include_pmk_pack and merged_pmk_collector.records:
        built_pmk_pack = build_pmk_pack(
            merged_pmk_collector,
            fp_ver=fp_ver,
            design_name=design_name,
            die_bbox_um=die_bbox,
            hier_separator=hierarchy_separator,
            design_stage=design_stage,
            seed_size_table_um=compute_lef_seed_pmk_sizes_um(lef_macros),
            workers=workers,
        )
        if built_pmk_pack is not None and pmk_pack_out is not None:
            pmk_pack_out.append(built_pmk_pack)

    # Clean escaped backslashes on the <= 600 module keys once (instead of 10M times per cell)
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

    if auto_detect_bist and controller_cells and macros:
        if mbist_stream_done and mbist_stream_target_srams:
            auto_bist = _solve_mbist_from_edges(
                mbist_stream_edge_parts,
                target_sram_list=mbist_stream_target_srams,
                controller_cells=controller_cells,
                hierarchy_separator=hierarchy_separator,
            )
            mbist_stream_edge_parts.clear()
        else:
            seq_hashes_all: set[int] = set()
            if stream_seq_hashes:
                seq_hashes_all.update(stream_seq_hashes)
                stream_seq_hashes = None
            for sp in fork_seq_hashes_parts:
                seq_hashes_all.update(sp)
            fork_seq_hashes_parts.clear()

            exc_inst_all: dict[int, int] = {}
            if stream_exc_hashes and stream_exc_pids:
                exc_inst_all.update(zip(stream_exc_hashes, stream_exc_pids))
                stream_exc_hashes = None
                stream_exc_pids = None
            for eh, ep in zip(fork_exc_hashes_parts, fork_exc_pids_parts):
                exc_inst_all.update(zip(eh, ep))
            fork_exc_hashes_parts.clear()
            fork_exc_pids_parts.clear()

            auto_bist = _extract_tessent_bist_from_def(
                def_path,
                lef_macros=lef_macros,
                master_seed=master_seed,
                macros=macros,
                controller_cells=controller_cells,
                comp_ranges=comp_ranges if not is_gz else [],
                net_ranges=net_ranges if not is_gz else [],
                hierarchy_separator=hierarchy_separator,
                workers=workers,
                mbist_index=mbist_index,
                seq_hashes=seq_hashes_all,
                exc_inst_profile=exc_inst_all,
            )
        if auto_bist:
            macros = [
                m.model_copy(
                    update={
                        "bist_group": auto_bist[m.inst_name][0],
                        "bist_controller": auto_bist[m.inst_name][1],
                    }
                )
                if (m.kind == "sram" and not m.bist_group and m.inst_name in auto_bist)
                else m
                for m in macros
            ]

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
