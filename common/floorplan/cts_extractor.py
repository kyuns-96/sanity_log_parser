"""Corporate CTS extractor facade + native Rust-accelerated DEF (`+ USE CLOCK`) & pack builders.

Runs strictly locally on VWP. Produces anonymized `DAFPCTS1` v1 packs containing:
- Floorplan Bounds (`DEF REGIONS`+`GROUPS` + EDA `movebound`/`exclusive`/`soft`/`fence`/`guide`)
- Clock Tree Cells (Root / BUF / INV / ICG / MUX / DIV) with depth, timing, fanout, bound ID
- Clock Sink Pins (FF / Latch / Hard Macro CLK) with depth, latency, skew, slew, bound violation flags
- FULL Clock Routing wire segments (`+ USE CLOCK` metal layers, Trunk/Branch/Leaf, NDR/Shield)

Implementation is modularized across:
- `cts_models.py`: `RawCts*` dataclasses, `FloorplanCtsExtractor` ABC, clock-spec normalization.
- `cts_dump_parser.py`: `parse_cts_bounds_file` and `parse_cts_dump_file` (JSON + Rust TSV).
- `cts_merge.py`: `_merge_raw_cts`, `_refine_raw_cts_cell_origins_to_pins`, `_overlay_cts_dump_on_corporate`.

SECURITY BOUNDARY:
- Raw DEF/LEF/EDA dumps remain local on VWP and are NEVER uploaded.
- Leaf FF/std-cell instance names, library cell master names (Vth/drive), and signal net names
  are stripped during quantization into `DAFPCTS1`.
"""
from __future__ import annotations

import os
from pathlib import Path
from typing import Any, Literal, Sequence

from common.design_steps import call_with_supported_kwargs

from ._rust_accel import require_rust_accel
from .cts_dump_parser import (
    parse_cts_bounds_file,
    parse_cts_dump_file,
)
from .cts_merge import (
    _NetSegEndpointIndex,
    _merge_raw_cts,
    _overlay_cts_dump_on_corporate,
    _refine_raw_cts_cell_origins_to_pins,
    _resolve_pin_world_xy,
    _scan_def_component_placements,
)
from .cts_models import (
    CtsClockPolicy,
    CtsRoutingMode,
    CtsToolKind,
    FloorplanCtsExtractor,
    RawCtsBound,
    RawCtsClockMeta,
    RawCtsClockSpec,
    RawCtsData,
    RawCtsNode,
    RawCtsRoute,
    RawCtsSink,
    RawCtsUnmatchedClockNet,
    _LefMasterPins,
    _MACRO_CLK_PIN_RE,
    _PREFERRED_CLK_IN_PINS,
    _PREFERRED_CLK_OUT_PINS,
    _clock_specs_from_raw,
    _coerce_clock_spec,
    _infer_role_from_master,
    _norm_inst_key,
    _parse_source_pins,
)
from .cts_pack import (
    BuiltCtsPack,
    CtsBoundSummary,
    CtsClockPolicyMode,
    CtsClockSet,
    CtsClockSummary,
    CtsHistogram,
    CtsMacroSink,
    CtsUnmatchedClockSummary,
    build_cts_pack_artifacts,
)
from .models import FloorplanScene, oriented_size
from .pin_pack import PIN_DIR_OUTPUT, PIN_USE_CLOCK


def _ensure_lef_macros_with_pins(
    lef_paths: list[Path] | None,
    lef_macros: dict[str, dict[str, Any]] | None,
) -> dict[str, dict[str, Any]]:
    """Return LEF macro metadata containing pin shapes/centers without re-parsing when already present."""
    if lef_macros is not None:
        if any(
            isinstance(v, dict) and (v.get("pin_shapes") or v.get("pin_centers"))
            for v in lef_macros.values()
        ):
            return lef_macros
        if not lef_paths:
            return lef_macros
    if not lef_paths:
        return {}
    valid_paths = [p for p in lef_paths if p and p.is_file()]
    if not valid_paths:
        return lef_macros or {}
    from .def_lef_parser import parse_lef_macros

    return parse_lef_macros(valid_paths, extract_pin_shapes=True)


def _build_lef_pin_lookup(lef_macros: dict[str, dict[str, Any]]) -> dict[str, _LefMasterPins]:
    """Precompute local `(u, v)` pin bbox centers and per-shape port centers for every LEF master."""
    lookup: dict[str, _LefMasterPins] = {}
    for mname, info in lef_macros.items():
        if not isinstance(info, dict):
            continue
        w = float(info.get("width") or 0.0)
        h = float(info.get("height") or 0.0)
        pins_by_up: dict[str, tuple[tuple[float, float], tuple[tuple[float, float], ...]]] = {}
        out_ranked: list[tuple[int, str]] = []
        clk_in_ranked: list[tuple[int, str]] = []
        seen_out: set[str] = set()
        seen_clk_in: set[str] = set()

        for raw_pin in info.get("pin_shapes") or ():
            if len(raw_pin) < 4:
                continue
            p_str, dir_code, use_code, layer_groups = raw_pin[0], raw_pin[1], raw_pin[2], raw_pin[3]
            p_up = str(p_str).strip().upper()
            if not p_up:
                continue
            min_x = float("inf")
            min_y = float("inf")
            max_x = float("-inf")
            max_y = float("-inf")
            shape_centers: list[tuple[float, float]] = []
            seen_q: set[tuple[int, int]] = set()
            for _lname, rects, polys in layer_groups:
                for x0, y0, x1, y1 in rects:
                    if x0 < min_x:
                        min_x = x0
                    if y0 < min_y:
                        min_y = y0
                    if x1 > max_x:
                        max_x = x1
                    if y1 > max_y:
                        max_y = y1
                    if len(shape_centers) < 64:
                        cx = 0.5 * (x0 + x1)
                        cy = 0.5 * (y0 + y1)
                        qk = (int(round(cx * 100.0)), int(round(cy * 100.0)))
                        if qk not in seen_q:
                            seen_q.add(qk)
                            shape_centers.append((round(cx, 4), round(cy, 4)))
                for poly in polys:
                    if not poly:
                        continue
                    px0 = min(pt[0] for pt in poly)
                    py0 = min(pt[1] for pt in poly)
                    px1 = max(pt[0] for pt in poly)
                    py1 = max(pt[1] for pt in poly)
                    if px0 < min_x:
                        min_x = px0
                    if py0 < min_y:
                        min_y = py0
                    if px1 > max_x:
                        max_x = px1
                    if py1 > max_y:
                        max_y = py1
                    if len(shape_centers) < 64:
                        cx = 0.5 * (px0 + px1)
                        cy = 0.5 * (py0 + py1)
                        qk = (int(round(cx * 100.0)), int(round(cy * 100.0)))
                        if qk not in seen_q:
                            seen_q.add(qk)
                            shape_centers.append((round(cx, 4), round(cy, 4)))
            if min_x <= max_x and min_y <= max_y:
                overall = (round(0.5 * (min_x + max_x), 4), round(0.5 * (min_y + max_y), 4))
                pins_by_up[p_up] = (overall, tuple(shape_centers) if shape_centers else (overall,))
                if dir_code == PIN_DIR_OUTPUT and p_up not in seen_out:
                    seen_out.add(p_up)
                    out_ranked.append((0 if p_up in _PREFERRED_CLK_OUT_PINS else 1, p_up))
                elif dir_code != PIN_DIR_OUTPUT and p_up not in seen_clk_in:
                    if use_code == PIN_USE_CLOCK:
                        seen_clk_in.add(p_up)
                        clk_in_ranked.append((0, p_up))
                    elif p_up in _PREFERRED_CLK_IN_PINS or _MACRO_CLK_PIN_RE.match(p_up):
                        seen_clk_in.add(p_up)
                        clk_in_ranked.append((1, p_up))

        raw_centers = info.get("pin_centers")
        if isinstance(raw_centers, dict):
            for p_str, cval in raw_centers.items():
                p_up = str(p_str).strip().upper()
                if not p_up or p_up in pins_by_up or len(cval) < 2:
                    continue
                uv = (round(float(cval[0]), 4), round(float(cval[1]), 4))
                pins_by_up[p_up] = (uv, (uv,))
                dir_s = str(cval[2]).upper() if len(cval) >= 3 else ""
                if dir_s == "OUTPUT" and p_up not in seen_out:
                    seen_out.add(p_up)
                    out_ranked.append((0 if p_up in _PREFERRED_CLK_OUT_PINS else 1, p_up))
                elif dir_s != "OUTPUT" and p_up not in seen_clk_in and (
                    p_up in _PREFERRED_CLK_IN_PINS or _MACRO_CLK_PIN_RE.match(p_up)
                ):
                    seen_clk_in.add(p_up)
                    clk_in_ranked.append((1, p_up))

        out_ranked.sort(key=lambda item: (item[0], item[1]))
        clk_in_ranked.sort(key=lambda item: (item[0], item[1]))
        if w > 0.0 or h > 0.0 or pins_by_up:
            lookup[mname] = _LefMasterPins(
                width=w,
                height=h,
                pins_by_up=pins_by_up,
                out_pins_up=tuple(p for _, p in out_ranked),
                clk_in_pins_up=tuple(p for _, p in clk_in_ranked),
            )
    return lookup


def extract_cts_from_def(
    def_path: Path,
    scene: FloorplanScene,
    *,
    routing_mode: CtsRoutingMode = "full",
    lef_paths: list[Path] | None = None,
    lef_macros: dict[str, dict[str, Any]] | None = None,
    clock_specs: Sequence[RawCtsClockSpec | dict[str, Any]] | None = None,
    clock_policy: CtsClockPolicy = "auto",
    def_section_index: Any | None = None,
    pre_extracted_clock_net_stmts: Sequence[bytes] | None = None,
    workers: int | None = None,
) -> RawCtsData | None:
    """Native Rust DEF extractor for `+ USE CLOCK` nets (routing geometry + BFS topological clock tree depth)."""
    if not def_path.is_file():
        return None

    rs_mod = require_rust_accel()
    dbu = float(scene.stats.get("dbu") or 1000.0)
    resolved_lef_macros = _ensure_lef_macros_with_pins(lef_paths, lef_macros)
    lef_out_pins_by_master: dict[str, set[str]] = {}
    for mname, info in resolved_lef_macros.items():
        raw_outs = info.get("output_pins") if isinstance(info, dict) else getattr(info, "output_pins", None)
        if raw_outs:
            lef_out_pins_by_master[mname] = {str(p).upper() for p in raw_outs}
    lef_pin_lookup = _build_lef_pin_lookup(resolved_lef_macros)

    clock_nets: list[tuple[str, list[tuple[str, str]], list[tuple[str, float, float, float, float]], bool, bool]] = []
    referenced_insts: set[bytes] = set()

    comp_ranges = getattr(def_section_index, "comp_ranges", None) if def_section_index is not None else None
    net_ranges = getattr(def_section_index, "net_ranges", None) if def_section_index is not None else None
    is_gz = def_path.name.lower().endswith(".gz")
    eff_workers = min(workers or (os.cpu_count() or 1), 16)

    def _consume_clock_stmts_batch(stmts_batch: Sequence[bytes]) -> None:
        if not stmts_batch:
            return
        parsed = rs_mod.parse_cts_clock_stmts_rs(
            list(stmts_batch),
            float(dbu),
            routing_mode != "none",
            eff_workers,
        )
        for net_name, conns, segs, is_ndr, is_shield, ref_insts in parsed:
            for ri in ref_insts:
                referenced_insts.add(bytes(ri))
            clock_nets.append((net_name, conns, segs, is_ndr, is_shield))

    if pre_extracted_clock_net_stmts is not None:
        _consume_clock_stmts_batch(pre_extracted_clock_net_stmts)
    elif def_section_index is not None and not is_gz and not net_ranges:
        pass
    else:
        rs_stmts = rs_mod.scan_def_clock_nets_rs(
            str(def_path),
            list(net_ranges or ()),
            eff_workers,
        )
        _consume_clock_stmts_batch(rs_stmts)

    if not clock_nets:
        return None

    # Lookup `(llx, lly, master, orient)` ONLY for `referenced_insts` in COMPONENTS
    inst_info: dict[str, tuple[float, float, str, str]] = {}
    macro_map = {m.inst_name: m for m in scene.macros}
    macro_norm_map = {_norm_inst_key(m.inst_name): m for m in scene.macros}
    macro_size_map: dict[str, tuple[float, float]] = {}
    pin_map = {p.name: (p.x, p.y) for p in scene.pins}
    for m in scene.macros:
        m_tuple = (round(m.llx, 4), round(m.lly, 4), m.master, m.orient)
        inst_info[m.inst_name] = m_tuple
        norm_m = _norm_inst_key(m.inst_name)
        inst_info.setdefault(norm_m, m_tuple)
        macro_size_map[m.inst_name] = (m.width, m.height)
        macro_size_map.setdefault(norm_m, (m.width, m.height))

    need_std = {
        ib for ib in referenced_insts
        if (s_ib := ib.decode("utf-8", "replace")) not in inst_info and _norm_inst_key(s_ib) not in inst_info
    }
    if need_std:
        inst_info.update(
            _scan_def_component_placements(
                def_path,
                need_std,
                dbu,
                comp_ranges=comp_ranges,
                workers=workers,
            )
        )

    def _pin_xy(
        inst: str,
        pin: str,
        *,
        net_ep_index: _NetSegEndpointIndex | None = None,
        want_dir: Literal["in", "out", "any"] = "any",
        fallback_xy: tuple[float, float] = (0.0, 0.0),
    ) -> tuple[float, float]:
        res = _resolve_pin_world_xy(
            inst,
            pin,
            inst_info=inst_info,
            macro_size_map=macro_size_map,
            lef_pin_lookup=lef_pin_lookup,
            net_ep_index=net_ep_index,
            want_dir=want_dir,
            fallback_xy=fallback_xy,
            require_pin_match=False,
        )
        return res if res is not None else fallback_xy

    _OUT_PINS = {
        "Y", "Y1", "Z", "Z1", "ZN", "ZN1", "X", "X1", "Q", "QN",
        "GCLK", "GCK", "ECK", "OUT", "O", "O1", "CLKOUT", "CKOUT",
        "CLK_OUT", "CGOUT", "GOUT", "CLK_O", "CO",
    }
    _MACRO_OUT_PINS = {"CLKOUT", "CKOUT", "CLK_OUT", "GCLK_OUT", "OUT", "CLK_O"}

    def _resolve_macro(inst_name: str):
        m = macro_map.get(inst_name)
        if m is not None:
            return m
        return macro_norm_map.get(_norm_inst_key(inst_name))

    parsed_specs: list[RawCtsClockSpec] = []
    spec_source_pin_pairs: set[tuple[str, str]] = set()
    spec_source_pin_pairs_ci: set[tuple[str, str]] = set()
    if clock_specs:
        for raw_sp in clock_specs:
            sp = _coerce_clock_spec(raw_sp)
            if sp is None:
                continue
            parsed_specs.append(sp)
            for raw_tok in sp.source_pins:
                norm_tok = _norm_inst_key(raw_tok)
                if "/" in norm_tok:
                    s_inst, s_pin = norm_tok.rsplit("/", 1)
                    if s_inst and s_pin:
                        p_up = s_pin.upper()
                        spec_source_pin_pairs.add((s_inst, p_up))
                        spec_source_pin_pairs_ci.add((s_inst.lower(), p_up))

    def _is_intrinsic_driver_pin(inst: str, pin: str) -> bool:
        p_up = pin.upper()
        master = inst_info.get(inst, (0.0, 0.0, ""))[2]
        lef_outs = lef_out_pins_by_master.get(master)
        if lef_outs is not None:
            return p_up in lef_outs
        if _resolve_macro(inst) is not None:
            return p_up in _MACRO_OUT_PINS
        return p_up in _OUT_PINS

    def _is_driver_pin(inst: str, pin: str) -> bool:
        if _is_intrinsic_driver_pin(inst, pin):
            return True
        if spec_source_pin_pairs:
            p_up = pin.upper()
            norm_i = _norm_inst_key(inst)
            if (norm_i, p_up) in spec_source_pin_pairs or (norm_i.lower(), p_up) in spec_source_pin_pairs_ci:
                master = inst_info.get(inst, (0.0, 0.0, ""))[2]
                lef_outs = lef_out_pins_by_master.get(master)
                return True if lef_outs is None else (p_up in lef_outs)
        return False

    resolved_policy: CtsClockPolicyMode
    if clock_policy == "sdc_strict":
        resolved_policy = "sdc_strict"
    elif clock_policy == "include_inferred":
        resolved_policy = "include_inferred"
    else:
        resolved_policy = "sdc_strict" if bool(clock_specs) else "def_infer"

    data = RawCtsData(source_tool="def", clock_policy=resolved_policy)

    rs_lef_lookup = {
        mname: (
            mp.width,
            mp.height,
            [(pu, ov, list(shs)) for pu, (ov, shs) in mp.pins_by_up.items()],
            list(mp.out_pins_up),
            list(mp.clk_in_pins_up),
        )
        for mname, mp in lef_pin_lookup.items()
    }
    rs_specs = [
        (sp.name, list(sp.source_pins), sp.parent_clock, sp.is_generated, sp.gen_rule, sp.period_ns)
        for sp in parsed_specs
    ]
    rs_g = rs_mod.extract_cts_graph_rs(
        clock_nets,
        inst_info,
        [m.inst_name for m in scene.macros],
        macro_size_map,
        pin_map,
        {k: list(v) for k, v in lef_out_pins_by_master.items()},
        rs_lef_lookup,
        rs_specs,
        routing_mode,
        resolved_policy,
    )
    for cn, rpin, rx, ry in rs_g["clock_roots"]:
        data.clock_roots[cn] = (rpin, rx, ry)
    for cn, pclk, pclks, is_gen, grule, pns, orig, is_inf in rs_g["clock_meta"]:
        data.clock_meta[cn] = RawCtsClockMeta(
            parent_clock=pclk,
            parent_clocks=tuple(pclks),
            is_generated=is_gen,
            gen_rule=grule,
            period_ns=pns,
            clock_origin=orig,  # type: ignore[arg-type]
            is_inferred=is_inf,
        )
    for nid, pid, clk, nx, ny, dep, role, fo, ihint, in_nid in rs_g["nodes"]:
        data.nodes.append(RawCtsNode(
            node_id=nid,
            parent_id=pid,
            clock=clk,
            x=nx,
            y=ny,
            depth=dep,
            role=role,
            fanout=fo,
            inst_hint=ihint,
            in_net_id=in_nid,
        ))
    for pnid, clk, sx, sy, dep, is_mac, is_lat, mac_inst, pin_nm, ihint, in_nid in rs_g["sinks"]:
        data.sinks.append(RawCtsSink(
            parent_node_id=pnid,
            clock=clk,
            x=sx,
            y=sy,
            depth=dep,
            is_macro=is_mac,
            is_latch=is_lat,
            macro_inst=mac_inst,
            pin_name=pin_nm,
            inst_hint=ihint,
            in_net_id=in_nid,
        ))
    for clk, lay, x0, y0, x1, y1, dep, is_tr, is_lf, is_ndr, is_sh, nid, dnid in rs_g["routes"]:
        data.routes.append(RawCtsRoute(
            clock=clk,
            layer=lay,
            x0=x0,
            y0=y0,
            x1=x1,
            y1=y1,
            depth=dep,
            is_trunk=is_tr,
            is_leaf=is_lf,
            is_ndr=is_ndr,
            is_shield=is_sh,
            net_id=nid,
            driver_node_id=dnid,
        ))
    for um_kind, src_pin, nname, is_pub, rx, ry, bbox, pclks, ncnt, ccnt, skcnt, mskcnt, segcnt, wl, mlays, promo in rs_g["unmatched_clock_nets"]:
        data.unmatched_clock_nets.append(RawCtsUnmatchedClockNet(
            kind=um_kind,  # type: ignore[arg-type]
            source_pin=src_pin,
            net_name=nname,
            source_is_public=is_pub,
            root_x=rx,
            root_y=ry,
            bbox_um=bbox,
            parent_clocks=tuple(pclks),
            net_count=ncnt,
            cell_count=ccnt,
            sink_count=skcnt,
            macro_sink_count=mskcnt,
            route_seg_count=segcnt,
            wirelength_um=wl,
            metal_layers=tuple(mlays),
            promoted_clock=promo,
        ))
    for clk, lay, x0, y0, x1, y1, dep, is_tr, is_lf, is_ndr, is_sh, _nid, _dnid in rs_g["unmatched_routes"]:
        data.unmatched_routes.append(RawCtsRoute(
            clock=clk,
            layer=lay,
            x0=x0,
            y0=y0,
            x1=x1,
            y1=y1,
            depth=dep,
            is_trunk=is_tr,
            is_leaf=is_lf,
            is_ndr=is_ndr,
            is_shield=is_sh,
        ))

    next_node_id = int(rs_g["next_node_id"])
    clk_nodes_by_inst = {k: list(v) for k, v in rs_g["clk_nodes_by_inst"]}
    leaf_clk_cells_by_inst = {k: list(v) for k, v in rs_g["leaf_clk_cells_by_inst"]}
    root_port_nodes = {k: (c, nid) for k, c, nid in rs_g["root_port_nodes"]}
    inst_to_node_id = {(c, i): nid for c, i, nid in rs_g["inst_to_node_id"]}
    seen_clk_sink_pins = set(rs_g["seen_clk_sink_pins"])

    # Recover SRAM CLK sinks driven by a clock-tree cell over a leaf net missing `+ USE CLOCK` (e.g. post-MBIST mux)
    seen_macro_insts = {sk.macro_inst for sk in data.sinks if sk.is_macro and sk.macro_inst}
    missing_srams = [m for m in scene.macros if m.kind == "sram" and m.inst_name not in seen_macro_insts]
    if (
        missing_srams
        and (clk_nodes_by_inst or leaf_clk_cells_by_inst or root_port_nodes)
        and len(missing_srams) <= 4000
        and not (def_section_index is not None and not is_gz and not net_ranges)
    ):
        missing_norm_to_macro = {_norm_inst_key(m.inst_name): m for m in missing_srams}
        leaf_tokens_list = [
            m.inst_name.rsplit("/", 1)[-1].split("[", 1)[0].encode("utf-8", "ignore")
            for m in missing_srams
        ]
        leaf_tokens = set(leaf_tokens_list) if all(len(tok) >= 2 for tok in leaf_tokens_list) else set()
        promoted_leaf_insts: set[tuple[str, str]] = set()

        rs_hits = rs_mod.scan_def_sram_recovery_nets_rs(
            str(def_path),
            list(net_ranges or ()),
            list(missing_norm_to_macro.keys()),
            list(leaf_tokens),
            float(dbu),
            routing_mode != "none",
            eff_workers,
        )
        for pairs_str, sram_net_segs in rs_hits:
            sram_hits: list[tuple[Any, str]] = []
            clk_parents: list[tuple[str, int, int]] = []
            leaf_candidates: list[tuple[str, str]] = []
            for inst_s, pin_s in pairs_str:
                if inst_s == "PIN":
                    rp = root_port_nodes.get(pin_s)
                    if rp is not None:
                        clk_parents.append((rp[0], rp[1], 0))
                    continue
                sm = missing_norm_to_macro.get(_norm_inst_key(inst_s))
                if sm is not None and _MACRO_CLK_PIN_RE.match(pin_s):
                    sram_hits.append((sm, pin_s))
                elif inst_s in clk_nodes_by_inst and _is_driver_pin(inst_s, pin_s):
                    clk_parents.extend(clk_nodes_by_inst[inst_s])
                elif inst_s in leaf_clk_cells_by_inst and _is_driver_pin(inst_s, pin_s):
                    leaf_candidates.append((inst_s, pin_s))
            if not sram_hits:
                continue
            sram_ep_idx = _NetSegEndpointIndex(sram_net_segs) if sram_net_segs else None
            for inst_s, leaf_drv_pin in leaf_candidates:
                for c_name, p_nid, c_dep, c_x, c_y, c_master in leaf_clk_cells_by_inst[inst_s]:
                    k_node = (c_name, inst_s)
                    nid = inst_to_node_id.get(k_node)
                    if nid is None:
                        nid = next_node_id
                        next_node_id += 1
                        inst_to_node_id[k_node] = nid
                        clk_nodes_by_inst.setdefault(inst_s, []).append((c_name, nid, c_dep))
                        lx, ly = _pin_xy(
                            inst_s,
                            leaf_drv_pin,
                            net_ep_index=sram_ep_idx,
                            want_dir="out",
                            fallback_xy=(c_x, c_y),
                        )
                        data.nodes.append(RawCtsNode(
                            node_id=nid,
                            parent_id=p_nid,
                            clock=c_name,
                            x=lx,
                            y=ly,
                            depth=c_dep,
                            role=_infer_role_from_master(c_master),
                            fanout=len(sram_hits),
                            inst_hint=inst_s,
                        ))
                        promoted_leaf_insts.add(k_node)
                    clk_parents.append((c_name, nid, c_dep))
            if not clk_parents:
                continue
            for clk_name, parent_nid, p_depth in clk_parents:
                for sm, pin_s in sram_hits:
                    dedup_k = (clk_name, sm.inst_name, pin_s.upper())
                    if dedup_k in seen_clk_sink_pins:
                        continue
                    seen_clk_sink_pins.add(dedup_k)
                    mx, my = _pin_xy(
                        sm.inst_name,
                        pin_s,
                        net_ep_index=sram_ep_idx,
                        want_dir="in",
                    )
                    data.sinks.append(RawCtsSink(
                        parent_node_id=parent_nid,
                        clock=clk_name,
                        x=mx,
                        y=my,
                        depth=min(255, p_depth + 1),
                        is_macro=True,
                        is_latch=False,
                        macro_inst=sm.inst_name,
                        pin_name=pin_s,
                        inst_hint=sm.inst_name,
                    ))
        if promoted_leaf_insts:
            data.sinks = [
                sk for sk in data.sinks
                if sk.is_macro or (sk.clock, sk.inst_hint) not in promoted_leaf_insts
            ]

    if not data.nodes and not data.sinks and not data.routes and not data.unmatched_clock_nets:
        return None
    return data


def build_cts_pack_from_raw(
    raw: RawCtsData,
    *,
    scene: FloorplanScene,
    fp_ver: str,
    design_stage: str | None = None,
    routing_mode: CtsRoutingMode = "full",
    extra_bounds: list[RawCtsBound] | None = None,
    workers: int | None = None,
) -> BuiltCtsPack:
    """Quantize, anonymize, cross-check against Floorplan Bounds via native Rust kernel, and assemble `DAFPCTS1` v1 pack."""
    rs_pack_mod = require_rust_accel()
    x0_die, y0_die, x1_die, y1_die = scene.die_bbox

    # Merge Floorplan scene regions (`fence`/`guide`/`region`) + raw CTS bounds + extra bounds
    bounds_by_name: dict[str, RawCtsBound] = {}
    for reg in scene.regions:
        if reg.kind in ("blockage", "soft_blockage"):
            continue
        bt = reg.bound_type if reg.bound_type in ("fence", "guide", "soft", "exclusive", "movebound", "region") else "region"
        if reg.name in bounds_by_name:
            bounds_by_name[reg.name].polygons.append(list(reg.points))
        else:
            bounds_by_name[reg.name] = RawCtsBound(
                name=reg.name,
                bound_type=bt,  # type: ignore[arg-type]
                polygons=[list(reg.points)],
                member_patterns=list(reg.member_patterns),
            )
    for b in list(raw.bounds) + list(extra_bounds or []):
        if b.name in bounds_by_name:
            existing = bounds_by_name[b.name]
            existing.bound_type = b.bound_type
            if b.polygons:
                existing.polygons = list(b.polygons)
            if b.member_patterns:
                existing.member_patterns = list(b.member_patterns)
        else:
            bounds_by_name[b.name] = b

    bound_list = list(bounds_by_name.values())[:1000]
    rs_bounds_in = [(b.name, b.polygons, b.member_patterns) for b in bound_list]
    rs_macros_in = []
    for m in scene.macros:
        ow, oh = oriented_size(m.width, m.height, m.orient)
        mx0, my0, mx1, my1 = m.llx, m.lly, m.llx + ow, m.lly + oh
        wpoly = m.world_polygon() if (m.polygon and len(m.polygon) >= 3) else None
        if wpoly:
            mx0 = min(pt[0] for pt in wpoly)
            my0 = min(pt[1] for pt in wpoly)
            mx1 = max(pt[0] for pt in wpoly)
            my1 = max(pt[1] for pt in wpoly)
        rs_macros_in.append((m.inst_name, m.kind, mx0, my0, mx1, my1, wpoly))
    rs_clock_roots_in = [(cn, rpin, float(rx), float(ry)) for cn, (rpin, rx, ry) in raw.clock_roots.items()]
    rs_clock_meta_in = [
        (
            cn,
            cm.parent_clock,
            list(cm.parent_clocks),
            bool(cm.is_generated),
            cm.gen_rule,
            cm.period_ns,
            cm.clock_origin,
            bool(cm.is_inferred),
        )
        for cn, cm in raw.clock_meta.items()
    ]
    rs_nodes_in = [
        (
            nd.node_id,
            nd.parent_id,
            nd.clock,
            float(nd.x),
            float(nd.y),
            int(nd.depth),
            nd.role,
            nd.skew_group,
            nd.arrival_ps,
            nd.slew_ps,
            int(nd.fanout),
            nd.bound,
            nd.expected_bound,
            nd.inst_hint,
            bool(nd.reconvergent),
            bool(nd.slew_violation),
        )
        for nd in raw.nodes
    ]
    rs_sinks_in = [
        (
            sk.parent_node_id,
            sk.clock,
            float(sk.x),
            float(sk.y),
            int(sk.depth),
            sk.skew_group,
            sk.arrival_ps,
            sk.skew_ps,
            sk.slew_ps,
            bool(sk.is_macro),
            bool(sk.is_latch),
            sk.macro_inst,
            sk.pin_name,
            sk.bound,
            sk.expected_bound,
            sk.inst_hint,
            bool(sk.out_of_bound),
            bool(sk.slew_violation),
        )
        for sk in raw.sinks
    ]
    rs_routes_in = [
        (
            rt.clock,
            rt.layer,
            float(rt.x0),
            float(rt.y0),
            float(rt.x1),
            float(rt.y1),
            int(rt.depth),
            float(rt.width_um),
            bool(rt.is_trunk),
            bool(rt.is_leaf),
            bool(rt.is_ndr),
            bool(rt.is_shield),
        )
        for rt in raw.routes
    ]
    rs_out = rs_pack_mod.build_cts_pack_rows_rs(
        (float(x0_die), float(y0_die), float(x1_die), float(y1_die)),
        routing_mode,
        raw.clock_policy or "",
        rs_bounds_in,
        rs_macros_in,
        rs_clock_roots_in,
        rs_clock_meta_in,
        rs_nodes_in,
        rs_sinks_in,
        rs_routes_in,
    )
    clock_id_map_rs = {cn: cid for cid, cn in enumerate(rs_out["clock_names"])}
    clock_sets_rs = [
        CtsClockSet(id=sid, clock_ids=list(cids), primary_clock_id=pcid, depth_offsets=list(doffs))
        for sid, cids, pcid, doffs in rs_out["clock_sets"]
    ]
    clocks_summary_rs = [
        CtsClockSummary(
            id=cid,
            name=cname,
            root_pin=rpin,
            root_x=rx,
            root_y=ry,
            is_generated=is_gen,
            clock_origin=orig,  # type: ignore[arg-type]
            parent_clock_id=pcid,
            parent_clock_ids=list(pcids),
            master_clock_id=mcid,
            gen_rule=grule,
            period_ns=pns,
            source_tool=raw.source_tool,
            corner=raw.corner,
            has_timing=has_t,
            cell_count=ccnt,
            sink_count=skcnt,
            macro_sink_count=mskcnt,
            route_seg_count=rcnt,
            trunk_seg_count=tcnt,
            min_depth=mind,
            max_depth=maxd,
            min_latency_ps=minlat,
            median_latency_ps=medlat,
            max_latency_ps=maxlat,
            global_skew_ps=gsk,
            max_slew_ps=mslw,
            out_of_bound_sinks=oobcnt,
            depth_hist=list(dhist),
            latency_hist=(CtsHistogram(min_val=lh[0], bin_width=lh[1], counts=list(lh[2])) if lh else None),
            skew_hist=(CtsHistogram(min_val=sh[0], bin_width=sh[1], counts=list(sh[2])) if sh else None),
            skew_groups=list(sgs),
        )
        for (
            cid, cname, rpin, rx, ry, is_gen, orig, pcid, pcids, mcid, grule, pns, has_t,
            ccnt, skcnt, mskcnt, rcnt, tcnt, mind, maxd, minlat, medlat, maxlat, gsk, mslw,
            oobcnt, dhist, lh, sh, sgs,
        ) in rs_out["clocks_summary"]
    ]
    bounds_summary_rs = [
        CtsBoundSummary(
            id=bid,
            name=b.name,
            bound_type=b.bound_type,
            polygons=b.polygons,
            member_patterns=b.member_patterns[:64],
            sink_count=scnt,
            violation_sink_count=vcnt,
            clock_cell_count=ccnt,
        )
        for (bid, b), (scnt, vcnt, ccnt) in zip(enumerate(bound_list), rs_out["bounds_counts"])
    ]
    macro_sinks_rs = [
        CtsMacroSink(
            macro_inst=mi,
            pin_name=pn,
            clock_id=cid,
            parent_node_id=pnid,
            depth=dep,
            x=x,
            y=y,
            arrival_ps=arr,
            skew_ps=skw,
            slew_ps=slw,
            bound_id=bid,
            out_of_bound=oob,
        )
        for mi, pn, cid, pnid, dep, x, y, arr, skw, slw, bid, oob in rs_out["macro_sinks"]
    ]
    unmatched_summaries_rs: list[CtsUnmatchedClockSummary] = []
    anon_seq_rs: dict[str, int] = {}
    for um in raw.unmatched_clock_nets[:512]:
        if um.source_is_public and um.source_pin.strip():
            src_lbl = um.source_pin.strip()[:256]
        else:
            seq_n = anon_seq_rs.get(um.kind, 0) + 1
            anon_seq_rs[um.kind] = seq_n
            src_lbl = f"{um.kind}_{seq_n}"
        um_parent_ids = []
        for pc_name in um.parent_clocks:
            pc_id = clock_id_map_rs.get(pc_name)
            if pc_id is not None and pc_id not in um_parent_ids:
                um_parent_ids.append(pc_id)
        promo_id = clock_id_map_rs.get(um.promoted_clock) if um.promoted_clock else None
        unmatched_summaries_rs.append(CtsUnmatchedClockSummary(
            kind=um.kind,
            source_label=src_lbl,
            root_x=round(um.root_x, 4),
            root_y=round(um.root_y, 4),
            bbox_um=um.bbox_um,
            parent_clock_ids=um_parent_ids[:64],
            net_count=max(0, um.net_count),
            cell_count=max(0, um.cell_count),
            sink_count=max(0, um.sink_count),
            macro_sink_count=max(0, um.macro_sink_count),
            route_seg_count=max(0, um.route_seg_count),
            wirelength_um=round(max(0.0, um.wirelength_um), 3),
            metal_layers=list(um.metal_layers[:32]),
            promoted_clock_id=promo_id,
        ))
    return build_cts_pack_artifacts(
        fp_ver=fp_ver,
        design_stage=design_stage,
        design_name=scene.design_name,
        source_tool=raw.source_tool,
        routing_mode=routing_mode,
        corner=raw.corner,
        die_bbox_um=scene.die_bbox,
        metal_layers=list(rs_out["metal_layers"]),
        wire_widths_um=list(rs_out["wire_widths"]),
        skew_groups=list(rs_out["skew_groups"]),
        clocks=clocks_summary_rs,
        clock_sets=clock_sets_rs,
        clock_policy=raw.clock_policy,
        unmatched_clock_nets=unmatched_summaries_rs,
        bounds=bounds_summary_rs,
        macro_sinks=macro_sinks_rs,
        node_rows=rs_out["node_rows"],
        sink_rows=rs_out["sink_rows"],
        sink_names=rs_out["sink_names"],
        route_rows=rs_out["route_rows"],
        unique_sink_count=int(rs_out["unique_sink_count"]),
        unique_macro_sink_count=int(rs_out["unique_macro_sink_count"]),
        unique_oob_sinks=int(rs_out["unique_oob_sinks"]),
        workers=workers,
    )


def extract_and_build_cts_pack(
    *,
    def_path: Path | None,
    lef_paths: list[Path],
    scene: FloorplanScene,
    project: str,
    block: str,
    fp_ver: str,
    design_stage: str | None = None,
    net_ver: str | None = None,
    revision: str | None = None,
    layout: str | None = None,
    eco_num: str | None = None,
    cts_dump_path: Path | None = None,
    cts_bounds_path: Path | None = None,
    routing_mode: CtsRoutingMode = "full",
    clock_policy: CtsClockPolicy = "auto",
    extractor: FloorplanCtsExtractor | None = None,
    lef_macros: dict[str, dict[str, Any]] | None = None,
    def_section_index: Any | None = None,
    pre_extracted_clock_net_stmts: Sequence[bytes] | None = None,
    workers: int | None = None,
) -> BuiltCtsPack | None:
    """High-level VWP orchestrator fusing corporate extractor / `--cts-dump` / DEF `+ USE CLOCK` into `DAFPCTS1`."""
    work_dir = (cts_dump_path or def_path or Path(".")).resolve().parent
    corp_raw: RawCtsData | None = None
    if extractor is not None:
        call_with_supported_kwargs(
            extractor.prepare,
            work_dir=work_dir,
            project=project,
            block=block,
            fp_ver=fp_ver,
            def_path=def_path,
            lef_paths=lef_paths,
            scene=scene,
            design_stage=design_stage,
            net_ver=net_ver,
            revision=revision,
            layout=layout,
            eco_num=eco_num,
            cts_dump_path=cts_dump_path,
        )
        corp_raw = call_with_supported_kwargs(
            extractor.extract,
            work_dir=work_dir,
            project=project,
            block=block,
            fp_ver=fp_ver,
            def_path=def_path,
            lef_paths=lef_paths,
            scene=scene,
            routing_mode=routing_mode,
            clock_policy=clock_policy,
            design_stage=design_stage,
            net_ver=net_ver,
            revision=revision,
            layout=layout,
            eco_num=eco_num,
            cts_dump_path=cts_dump_path,
        )
    dump_raw: RawCtsData | None = None
    if cts_dump_path is not None and cts_dump_path.is_file():
        dump_raw = parse_cts_dump_file(cts_dump_path)

    if dump_raw is not None and corp_raw is not None:
        primary: RawCtsData | None = _overlay_cts_dump_on_corporate(dump_raw, corp_raw)
    elif dump_raw is not None:
        primary = dump_raw
    else:
        primary = corp_raw

    resolved_lef_macros = _ensure_lef_macros_with_pins(lef_paths, lef_macros)
    if primary is not None and (resolved_lef_macros or (def_path is not None and def_path.is_file())):
        lef_pin_lookup = _build_lef_pin_lookup(resolved_lef_macros) if resolved_lef_macros else {}
        _refine_raw_cts_cell_origins_to_pins(
            primary,
            def_path=def_path,
            scene=scene,
            lef_pin_lookup=lef_pin_lookup,
            def_section_index=def_section_index,
            workers=workers,
        )

    def_raw: RawCtsData | None = None
    if def_path is not None and def_path.is_file():
        need_def_topo = primary is None or (not primary.nodes)
        need_def_routes = routing_mode != "none" and (primary is None or not primary.routes)
        if need_def_topo or need_def_routes:
            derived_specs = _clock_specs_from_raw(primary) if primary is not None else None
            effective_def_policy: CtsClockPolicy = clock_policy
            if effective_def_policy == "auto" and primary is not None and (primary.clock_roots or primary.clock_meta):
                effective_def_policy = "sdc_strict"
            def_raw = extract_cts_from_def(
                def_path,
                scene,
                routing_mode=routing_mode,
                lef_paths=lef_paths,
                lef_macros=resolved_lef_macros or None,
                clock_specs=derived_specs or None,
                clock_policy=effective_def_policy,
                def_section_index=def_section_index,
                pre_extracted_clock_net_stmts=pre_extracted_clock_net_stmts,
                workers=workers,
            )

    fused = _merge_raw_cts(primary, def_raw)
    if fused is None:
        return None
    extra_bounds = parse_cts_bounds_file(cts_bounds_path) if (cts_bounds_path and cts_bounds_path.is_file()) else None
    return build_cts_pack_from_raw(
        fused,
        scene=scene,
        fp_ver=fp_ver,
        design_stage=design_stage,
        routing_mode=routing_mode,
        extra_bounds=extra_bounds,
        workers=workers,
    )


__all__ = [
    "CtsClockPolicy",
    "CtsRoutingMode",
    "CtsToolKind",
    "FloorplanCtsExtractor",
    "RawCtsBound",
    "RawCtsClockMeta",
    "RawCtsClockSpec",
    "RawCtsData",
    "RawCtsNode",
    "RawCtsRoute",
    "RawCtsSink",
    "RawCtsUnmatchedClockNet",
    "_LefMasterPins",
    "_NetSegEndpointIndex",
    "_clock_specs_from_raw",
    "_coerce_clock_spec",
    "_merge_raw_cts",
    "_overlay_cts_dump_on_corporate",
    "_parse_source_pins",
    "_refine_raw_cts_cell_origins_to_pins",
    "_resolve_pin_world_xy",
    "_scan_def_component_placements",
    "build_cts_pack_from_raw",
    "extract_and_build_cts_pack",
    "extract_cts_from_def",
    "parse_cts_bounds_file",
    "parse_cts_dump_file",
]
