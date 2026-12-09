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
from typing import Any, Literal

from .cell_name_pack import BuiltCellNamePack
from .cell_pack import (
    BuiltCellPack,
    CHUNK_GRID_SIZE,
    MAX_HIER_DEPTH,
    MAX_NODE_DEPTH,
    compute_chunk_quantization,
)
from .classifier import (
    DefaultCellClassifier,
    DefaultMacroClassifier,
    FloorplanCellClassifier,
    FloorplanMacroClassifier,
)
from .def_cell_pack_collector import (
    MAX_MOD_SAMPLES,
    MODULE_TILE_COUNT,
    MODULE_TILE_GRID,
    _CellNameCollector,
    _CellPackCollector,
    _FastModAcc,
    _finalize_cell_and_pin_pack,
    _finalize_cell_name_pack,
    _finalize_cell_pack,
)
from .pin_pack import BuiltPinPack
from .def_components_parser import (
    COMP_BLOCK_BYTES,
    _END_SEC_RES,
    _FORK_CTX,
    _MbistMasterIndex,
    _PT_B_RE,
    _SKIP_SECTIONS,
    _TOP_KW_B_RE,
    _build_master_seed,
    _build_mbist_master_index,
    _expand_def_points_b,
    _fork_parse_range,
    _gz_components_queue_worker,
    _parse_groups_bytes,
    _parse_pins_bytes,
    _parse_regions_or_blockages_bytes,
    _process_components_block,
)
from .def_mbist_extractor import (
    MBIST_MAX_FANOUT_DEPTH,
    MBIST_MAX_INTERMEDIATE_FANOUT,
    MBIST_STREAM_BLOCK_BYTES,
    PARALLEL_NETS_MIN_BYTES,
    _NETS_FORK_CTX,
    _compile_mbist_ctrl_re,
    _compute_bist_summary,
    _extract_tessent_bist_from_def,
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
    TopBusLink,
    ensure_ccw,
    oriented_size,
    polygon_area,
    simplify_polygon,
)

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
    cell_hier_depth: int = 2,
    auto_detect_bist: bool = True,
    section_index_out: list[DefSectionIndex] | None = None,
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
    mod_accs: dict[bytes, _FastModAcc] = {}
    want_pin_collect = bool(include_pin_pack and include_cell_pack and lef_macros)
    stream_cp_collector: _CellPackCollector | None = (
        _CellPackCollector(collect_pins=want_pin_collect) if include_cell_pack else None
    )
    fork_cp_collectors: list[_CellPackCollector] = []
    stream_cn_collector: _CellNameCollector | None = _CellNameCollector() if include_cell_name_pack else None
    fork_cn_collectors: list[_CellNameCollector] = []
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
    has_fork_support = sys.platform.startswith("linux") and "fork" in mp.get_all_start_methods() and n_workers_cfg >= 2
    can_fork = (not is_gz) and file_size >= PARALLEL_DEF_MIN_BYTES and has_fork_support
    comp_ranges: list[tuple[int, int]] = []  # Recorded during scan for uncompressed DEF
    net_ranges: list[tuple[int, int]] = []  # Recorded during scan for uncompressed DEF (local MBIST fanout)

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

    # State machine over 16 MiB raw byte chunks
    mode: bytes = b"TOP"  # TOP | SKIP | COMPONENTS | NETS_MBIST | PINS | BLOCKAGES | REGIONS | HEADER_STMT
    skip_kw: bytes = b""
    skip_end_tok: bytes = b""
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
            drv_sub1x_p, drv_d1_d3_p, drv_d4_plus_p = drv_parts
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

    def _start_gz_comp_workers() -> None:
        nonlocal gz_comp_task_q, gz_comp_out_q, gz_comp_procs
        if gz_comp_procs:
            return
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
                    die_x0_i, die_y0_i, inv_gx, inv_gy, inv_tx, inv_ty, inv_nx, inv_ny, c_span_x, c_span_y, pos_q = _grid_factors()
                    if end_m is None:
                        work = comp_rem + buf[pos:]
                        last_semi = work.rfind(b";")
                        if last_semi >= 0:
                            c, a, ign, ffc, latc = _process_components_block(
                                work[: last_semi + 1],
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
                                cell_pack_collector=stream_cp_collector,
                                cell_name_collector=stream_cn_collector,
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
                            comp_rem = work[last_semi + 1 :]
                        else:
                            comp_rem = work
                        buf_abs_start += blen
                        buf = b""
                        break

                    work = comp_rem + buf[pos : end_m.start()]
                    comp_rem = b""
                    if work:
                        c, a, ign, ffc, latc = _process_components_block(
                            work,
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
                            cell_pack_collector=stream_cp_collector,
                            cell_name_collector=stream_cn_collector,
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
        die_x0_i, die_y0_i, inv_gx, inv_gy, inv_tx, inv_ty, inv_nx, inv_ny, c_span_x, c_span_y, pos_q = _grid_factors()
        n_workers = min(workers or (os.cpu_count() or 4), 16)
        total_comp_bytes = sum(max(0, e - s) for s, e in comp_ranges)
        sub_ranges = _split_semicolon_ranges(
            def_path,
            comp_ranges,
            n_workers,
            min_slice_bytes=max(1024 * 1024, min(4 * 1024 * 1024, total_comp_bytes // max(1, n_workers))),
        )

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
    total_drv_classified_area = total_drv_sub1x_area + total_drv_d1_d3_area + total_drv_d4_plus_area
    drive_density_grids: dict[str, list[int]] = {}
    if std_cell_area > 0.0 and total_drv_classified_area >= std_cell_area * 0.05:
        sub1x_grid = [0] * grid_len
        d1_d3_grid = [0] * grid_len
        d4_plus_grid = [0] * grid_len
        for idx in range(grid_len):
            # Strict std-cell-only area basis: macros, SRAMs, fillers, and empty die area are excluded.
            tile_std_area = density[idx]
            if tile_std_area > 0.0:
                inv_std = 100.0 / tile_std_area
                sub1x_grid[idx] = min(100, int(round(drv_sub1x[idx] * inv_std)))
                d1_d3_grid[idx] = min(100, int(round(drv_d1_d3[idx] * inv_std)))
                d4_plus_grid[idx] = min(100, int(round(drv_d4_plus[idx] * inv_std)))
        drive_density_grids = {
            "sub1x": sub1x_grid,
            "d1_d3": d1_d3_grid,
            "d4_plus": d4_plus_grid,
        }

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
                }
                if drive_density_grids and total_drv_classified_area > 0.0 and std_cell_area > 0.0
                else {}
            ),
        },
    )
    return scene, built_cell_pack, built_cell_name_pack, built_pin_pack


def parse_def_with_packs(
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
    cell_hier_depth: int = 2,
    auto_detect_bist: bool = True,
) -> tuple[FloorplanScene, BuiltCellPack | None, BuiltCellNamePack | None]:
    """Backward-compatible DEF(.gz) + LEF extractor returning `(FloorplanScene, BuiltCellPack | None, BuiltCellNamePack | None)`."""
    scene, built_cell_pack, built_cell_name_pack, _ = parse_def_with_all_packs(
        def_path,
        lef_macros,
        fp_ver=fp_ver,
        prev_fp_ver=prev_fp_ver,
        design_stage=design_stage,
        tool_name=tool_name,
        net_ver=net_ver,
        revision=revision,
        layout=layout,
        eco_num=eco_num,
        scope_kind=scope_kind,
        bist_map=bist_map,
        macro_classifier=macro_classifier,
        cell_classifier=cell_classifier,
        hierarchy_separator=hierarchy_separator,
        grid_size=grid_size,
        workers=workers,
        include_cell_pack=include_cell_pack,
        include_cell_name_pack=include_cell_name_pack,
        include_pin_pack=False,
        cell_hier_depth=cell_hier_depth,
        auto_detect_bist=auto_detect_bist,
    )
    return scene, built_cell_pack, built_cell_name_pack


def parse_def_with_cell_pack(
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
    cell_hier_depth: int = 2,
    auto_detect_bist: bool = True,
) -> tuple[FloorplanScene, BuiltCellPack | None]:
    """Backward-compatible DEF(.gz) + LEF extractor returning `(FloorplanScene, BuiltCellPack | None)`."""
    scene, built_cell_pack, _ = parse_def_with_packs(
        def_path,
        lef_macros,
        fp_ver=fp_ver,
        prev_fp_ver=prev_fp_ver,
        design_stage=design_stage,
        tool_name=tool_name,
        net_ver=net_ver,
        revision=revision,
        layout=layout,
        eco_num=eco_num,
        scope_kind=scope_kind,
        bist_map=bist_map,
        macro_classifier=macro_classifier,
        cell_classifier=cell_classifier,
        hierarchy_separator=hierarchy_separator,
        grid_size=grid_size,
        workers=workers,
        include_cell_pack=include_cell_pack,
        include_cell_name_pack=False,
        cell_hier_depth=cell_hier_depth,
        auto_detect_bist=auto_detect_bist,
    )
    return scene, built_cell_pack


def parse_def_to_scene(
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
    auto_detect_bist: bool = True,
) -> FloorplanScene:
    """Backward-compatible DEF(.gz) + LEF scene extractor returning `FloorplanScene` only."""
    scene, _ = parse_def_with_cell_pack(
        def_path,
        lef_macros,
        fp_ver=fp_ver,
        prev_fp_ver=prev_fp_ver,
        design_stage=design_stage,
        tool_name=tool_name,
        net_ver=net_ver,
        revision=revision,
        layout=layout,
        eco_num=eco_num,
        scope_kind=scope_kind,
        bist_map=bist_map,
        macro_classifier=macro_classifier,
        cell_classifier=cell_classifier,
        hierarchy_separator=hierarchy_separator,
        grid_size=grid_size,
        workers=workers,
        include_cell_pack=False,
        auto_detect_bist=auto_detect_bist,
    )
    return scene
