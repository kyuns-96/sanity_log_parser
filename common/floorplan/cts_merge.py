"""CTS topology/timing fusion, LEF pin-coordinate refinement, and dump-over-corporate overlay."""
from __future__ import annotations

import os
from pathlib import Path
from typing import Any, Literal, Sequence

from ._rust_accel import require_rust_accel
from .cts_models import (
    RawCtsClockMeta,
    RawCtsData,
    RawCtsNode,
    RawCtsRoute,
    RawCtsSink,
    _LefMasterPins,
    _PLACEHOLDER_PIN_TOKENS,
    _clean_opt_token,
    _norm_inst_key,
)
from .models import FloorplanScene, oriented_size, transform_local_point


class _NetSegEndpointIndex:
    """Lazy 2 um spatial hash over a clock net's routed wire segment endpoints for O(1) pin snapping."""

    __slots__ = ("_segs", "_buckets", "_built")
    _CELL = 2.0

    def __init__(self, segs: Sequence[tuple[str, float, float, float, float]]):
        self._segs = segs
        self._buckets: dict[tuple[int, int], list[tuple[float, float]]] = {}
        self._built = False

    @property
    def has_points(self) -> bool:
        return bool(self._segs)

    def _ensure_built(self) -> None:
        if self._built:
            return
        self._built = True
        inv = 1.0 / self._CELL
        buckets = self._buckets
        for _lay, x0, y0, x1, y1 in self._segs:
            k0 = (int(x0 * inv), int(y0 * inv))
            b0 = buckets.get(k0)
            if b0 is None:
                buckets[k0] = [(x0, y0)]
            else:
                b0.append((x0, y0))
            k1 = (int(x1 * inv), int(y1 * inv))
            b1 = buckets.get(k1)
            if b1 is None:
                buckets[k1] = [(x1, y1)]
            else:
                b1.append((x1, y1))

    def nearest_dist(self, x: float, y: float, max_dist_um: float) -> float:
        if not self._segs:
            return float("inf")
        self._ensure_built()
        inv = 1.0 / self._CELL
        r = max(1, int(max_dist_um * inv) + 1)
        cx = int(x * inv)
        cy = int(y * inv)
        best = float("inf")
        buckets = self._buckets
        for gx in range(cx - r, cx + r + 1):
            for gy in range(cy - r, cy + r + 1):
                pts = buckets.get((gx, gy))
                if not pts:
                    continue
                for px, py in pts:
                    d = abs(px - x) + abs(py - y)
                    if d < best:
                        best = d
        return best

    def endpoints_in_bbox(self, bx0: float, by0: float, bx1: float, by1: float, max_hits: int = 32) -> list[tuple[float, float]]:
        if not self._segs:
            return []
        self._ensure_built()
        inv = 1.0 / self._CELL
        gx0 = int(bx0 * inv) - 1
        gx1 = int(bx1 * inv) + 1
        gy0 = int(by0 * inv) - 1
        gy1 = int(by1 * inv) + 1
        if (gx1 - gx0 + 1) * (gy1 - gy0 + 1) > 4096:
            hits: list[tuple[float, float]] = []
            for _lay, x0, y0, x1, y1 in self._segs:
                if bx0 <= x0 <= bx1 and by0 <= y0 <= by1:
                    hits.append((x0, y0))
                    if len(hits) >= max_hits:
                        return hits
                if bx0 <= x1 <= bx1 and by0 <= y1 <= by1:
                    hits.append((x1, y1))
                    if len(hits) >= max_hits:
                        return hits
            return hits
        hits = []
        buckets = self._buckets
        for gx in range(gx0, gx1 + 1):
            for gy in range(gy0, gy1 + 1):
                pts = buckets.get((gx, gy))
                if not pts:
                    continue
                for px, py in pts:
                    if bx0 <= px <= bx1 and by0 <= py <= by1:
                        hits.append((px, py))
                        if len(hits) >= max_hits:
                            return hits
        return hits


def _scan_def_component_placements(
    def_path: Path,
    need_std: set[bytes],
    dbu: float,
    *,
    comp_ranges: Sequence[tuple[int, int]] | None = None,
    workers: int | None = None,
) -> dict[str, tuple[float, float, str, str]]:
    """Stream DEF `COMPONENTS` via native Rust kernel to extract `(llx_um, lly_um, master, orient)` ONLY for `need_std`."""
    if not need_std or not def_path.is_file():
        return {}
    is_gz = def_path.name.lower().endswith(".gz")
    if comp_ranges is not None and not is_gz and len(comp_ranges) == 0:
        return {}
    eff_workers = min(workers or (os.cpu_count() or 1), 16)
    rs_mod = require_rust_accel()
    return rs_mod.scan_def_components_for_cts_rs(
        str(def_path),
        list(comp_ranges or ()),
        list(need_std),
        float(dbu),
        eff_workers,
    )


def _resolve_pin_world_xy(
    inst: str,
    pin: str,
    *,
    inst_info: dict[str, tuple[float, float, str, str]],
    macro_size_map: dict[str, tuple[float, float]],
    lef_pin_lookup: dict[str, _LefMasterPins],
    net_ep_index: _NetSegEndpointIndex | None = None,
    want_dir: Literal["in", "out", "any"] = "any",
    fallback_xy: tuple[float, float] = (0.0, 0.0),
    require_pin_match: bool = False,
) -> tuple[float, float] | None:
    """Resolve an instance's physical `(inst, pin)` world coordinate in CAD microns."""
    info = inst_info.get(inst)
    if info is None:
        info = inst_info.get(_norm_inst_key(inst))
    if info is None:
        return None if require_pin_match else fallback_xy

    llx, lly, master, orient = info
    m_pins = lef_pin_lookup.get(master)
    if m_pins is not None and m_pins.width > 0.0 and m_pins.height > 0.0:
        w, h = m_pins.width, m_pins.height
    else:
        msz = macro_size_map.get(inst) or macro_size_map.get(_norm_inst_key(inst))
        w, h = msz if msz is not None else (0.0, 0.0)

    pin_up = (pin or "").strip().upper()
    if m_pins is not None and pin_up and pin_up in m_pins.pins_by_up:
        overall_uv, shape_uvs = m_pins.pins_by_up[pin_up]
        if len(shape_uvs) > 1 and net_ep_index is not None and net_ep_index.has_points:
            best_xy: tuple[float, float] | None = None
            best_d = 1.0001
            for su, sv in shape_uvs:
                wx, wy = transform_local_point(su, sv, w, h, orient, llx, lly)
                d = net_ep_index.nearest_dist(wx, wy, 1.0)
                if d < best_d:
                    best_d = d
                    best_xy = (wx, wy)
            if best_xy is not None:
                return best_xy
        return transform_local_point(overall_uv[0], overall_uv[1], w, h, orient, llx, lly)

    if w > 0.0 and h > 0.0 and net_ep_index is not None and net_ep_index.has_points:
        ow, oh = oriented_size(w, h, orient)
        hits = net_ep_index.endpoints_in_bbox(llx - 0.1, lly - 0.1, llx + ow + 0.1, lly + oh + 0.1)
        if hits:
            if m_pins is not None and m_pins.pins_by_up:
                best_pin_xy: tuple[float, float] | None = None
                best_pin_d = 0.5001
                for overall_uv, _ in m_pins.pins_by_up.values():
                    wx, wy = transform_local_point(overall_uv[0], overall_uv[1], w, h, orient, llx, lly)
                    for hx, hy in hits:
                        d = abs(wx - hx) + abs(wy - hy)
                        if d < best_pin_d:
                            best_pin_d = d
                            best_pin_xy = (wx, wy)
                if best_pin_xy is not None:
                    return best_pin_xy
            cx = llx + ow * 0.5
            cy = lly + oh * 0.5
            hx, hy = min(hits, key=lambda pt: abs(pt[0] - cx) + abs(pt[1] - cy))
            return (round(hx, 4), round(hy, 4))

    if m_pins is not None:
        cand_pin = ""
        if want_dir == "out" and m_pins.out_pins_up:
            cand_pin = m_pins.out_pins_up[0]
        elif want_dir == "in" and m_pins.clk_in_pins_up:
            cand_pin = m_pins.clk_in_pins_up[0]
        elif want_dir == "any":
            if m_pins.clk_in_pins_up:
                cand_pin = m_pins.clk_in_pins_up[0]
            elif m_pins.out_pins_up:
                cand_pin = m_pins.out_pins_up[0]
        if cand_pin and cand_pin in m_pins.pins_by_up:
            overall_uv = m_pins.pins_by_up[cand_pin][0]
            return transform_local_point(overall_uv[0], overall_uv[1], w, h, orient, llx, lly)

    if require_pin_match:
        return None
    if w > 0.0 and h > 0.0:
        ow, oh = oriented_size(w, h, orient)
        return (round(llx + ow * 0.5, 4), round(lly + oh * 0.5, 4))
    return (llx, lly)


def _merge_raw_cts(primary: RawCtsData | None, secondary: RawCtsData | None) -> RawCtsData | None:
    """Fuse EDA CTS timing/topology dump (`primary`) with DEF clock topology/routing/bounds (`secondary`)."""
    if primary is None:
        return secondary
    if secondary is None:
        return primary

    use_pri_topo = bool(primary.nodes or primary.sinks)
    sink_guided_mode = bool(primary.sinks) and not bool(primary.nodes) and bool(secondary.nodes)
    merged_nodes = list(primary.nodes) if primary.nodes else list(secondary.nodes)
    merged_sinks = list(primary.sinks) if primary.sinks else list(secondary.sinks)

    sec_to_pri_clk: dict[str, str] = {}
    if use_pri_topo:
        pri_clocks: set[str] = set(primary.clock_roots)
        for nd in primary.nodes:
            pri_clocks.add(nd.clock)
        for sk in primary.sinks:
            pri_clocks.add(sk.clock)
        pri_ci_buckets: dict[str, list[str]] = {}
        for pc in pri_clocks:
            pri_ci_buckets.setdefault(pc.lower(), []).append(pc)
        pri_by_rpin: dict[str, list[str]] = {}
        for pc, (rpin, _rx, _ry) in primary.clock_roots.items():
            rp = (rpin or "").strip()
            if not rp:
                continue
            pri_by_rpin.setdefault(rp, []).append(pc)
            if "/" in rp:
                pri_by_rpin.setdefault(rp.rsplit("/", 1)[0], []).append(pc)

        sec_clocks_seen: set[str] = set(secondary.clock_roots)
        for nd in secondary.nodes:
            sec_clocks_seen.add(nd.clock)
        for sk in secondary.sinks:
            sec_clocks_seen.add(sk.clock)
        for rt in secondary.routes:
            sec_clocks_seen.add(rt.clock)

        for sc in sec_clocks_seen:
            if sc in pri_clocks:
                sec_to_pri_clk[sc] = sc
                continue
            ci_hits = pri_ci_buckets.get(sc.lower())
            if ci_hits and len(ci_hits) == 1:
                sec_to_pri_clk[sc] = ci_hits[0]
                continue
            srp = (secondary.clock_roots.get(sc, ("", 0.0, 0.0))[0] or "").strip()
            if srp:
                rp_hits = pri_by_rpin.get(srp)
                if not rp_hits and "/" in srp:
                    rp_hits = pri_by_rpin.get(srp.rsplit("/", 1)[0])
                if rp_hits and len(rp_hits) == 1:
                    sec_to_pri_clk[sc] = rp_hits[0]

    keep_sec_nodes: set[int] = set()
    keep_sec_nets_by_clk: dict[str, set[int]] = {}
    matched_pri_clocks: set[str] = set()
    active_pri_clocks: set[str] = set()
    clocks_with_pri_hints: set[str] = set()

    if use_pri_topo and (sink_guided_mode or (not primary.routes and bool(secondary.routes))):
        for nd in primary.nodes:
            active_pri_clocks.add(nd.clock)
        for sk in primary.sinks:
            active_pri_clocks.add(sk.clock)
        anc_pri_q = list(active_pri_clocks)
        while anc_pri_q:
            cur_c = anc_pri_q.pop()
            pm = primary.clock_meta.get(cur_c)
            if pm is None:
                continue
            for pc in (pm.parent_clock, *pm.parent_clocks):
                if pc and pc not in active_pri_clocks:
                    active_pri_clocks.add(pc)
                    anc_pri_q.append(pc)

        pri_sink_by_clk_pin: dict[tuple[str, str, str], list[tuple[int, RawCtsSink]]] = {}
        pri_sink_by_clk_inst: dict[tuple[str, str], list[tuple[int, RawCtsSink]]] = {}
        for idx, sk in enumerate(primary.sinks):
            raw_inst = sk.macro_inst if (sk.is_macro and sk.macro_inst) else (sk.inst_hint or sk.macro_inst)
            norm_i = _norm_inst_key(raw_inst)
            if not norm_i or norm_i.upper() in _PLACEHOLDER_PIN_TOKENS:
                continue
            clocks_with_pri_hints.add(sk.clock)
            pin_up = (sk.pin_name or "CLK").strip().upper() or "CLK"
            pri_sink_by_clk_pin.setdefault((sk.clock, norm_i, pin_up), []).append((idx, sk))
            pri_sink_by_clk_inst.setdefault((sk.clock, norm_i), []).append((idx, sk))
            if "/" in norm_i:
                parent_i, tail_p = norm_i.rsplit("/", 1)
                if parent_i and tail_p:
                    pri_sink_by_clk_pin.setdefault((sk.clock, parent_i, tail_p.upper()), []).append((idx, sk))
                    pri_sink_by_clk_inst.setdefault((sk.clock, parent_i), []).append((idx, sk))

        pri_node_insts_by_clk: dict[str, set[str]] = {}
        for nd in primary.nodes:
            norm_i = _norm_inst_key(nd.inst_hint)
            if not norm_i or norm_i.upper() in _PLACEHOLDER_PIN_TOKENS:
                continue
            clocks_with_pri_hints.add(nd.clock)
            bucket = pri_node_insts_by_clk.setdefault(nd.clock, set())
            bucket.add(norm_i)
            if "/" in norm_i:
                bucket.add(norm_i.rsplit("/", 1)[0])

        pri_child_src_insts_by_parent: dict[str, set[str]] = {}
        for g_clk in active_pri_clocks:
            gm = primary.clock_meta.get(g_clk)
            if gm is None:
                continue
            parent_list = [pc for pc in (gm.parent_clock, *gm.parent_clocks) if pc]
            if not parent_list:
                continue
            src_tokens: list[str] = list(gm.source_pins)
            rpin = (primary.clock_roots.get(g_clk, ("", 0.0, 0.0))[0] or "").strip()
            if rpin:
                src_tokens.append(rpin)
            for st in src_tokens:
                ns = _norm_inst_key(st)
                if not ns or ns.upper() in _PLACEHOLDER_PIN_TOKENS:
                    continue
                cand_i = ns.rsplit("/", 1)[0] if "/" in ns else ns
                for pc in parent_list:
                    b = pri_child_src_insts_by_parent.setdefault(pc, set())
                    b.add(ns)
                    if cand_i:
                        b.add(cand_i)

        sec_node_by_id: dict[int, RawCtsNode] = {nd.node_id: nd for nd in secondary.nodes}

        def _mark_sec_node_ancestors(nid: int) -> None:
            cur = nid
            seen_walk: set[int] = set()
            while cur >= 0 and cur not in seen_walk:
                seen_walk.add(cur)
                s_nd = sec_node_by_id.get(cur)
                if s_nd is None:
                    break
                keep_sec_nodes.add(cur)
                if s_nd.in_net_id >= 0:
                    p_nd = sec_node_by_id.get(s_nd.parent_id) if s_nd.parent_id >= 0 else None
                    net_clk_raw = p_nd.clock if p_nd is not None else s_nd.clock
                    net_clk = sec_to_pri_clk.get(net_clk_raw, net_clk_raw)
                    keep_sec_nets_by_clk.setdefault(net_clk, set()).add(s_nd.in_net_id)
                    matched_pri_clocks.add(net_clk)
                cur = s_nd.parent_id

        def _match_pri_sink(p_clk: str, sec_sk: RawCtsSink) -> tuple[int, RawCtsSink] | None:
            cands_inst: list[str] = []
            if sec_sk.is_macro and sec_sk.macro_inst:
                nm = _norm_inst_key(sec_sk.macro_inst)
                if nm:
                    cands_inst.append(nm)
            if sec_sk.inst_hint:
                ni = _norm_inst_key(sec_sk.inst_hint)
                if ni and ni not in cands_inst:
                    cands_inst.append(ni)
            if not cands_inst:
                return None
            sec_pin_up = (sec_sk.pin_name or "CLK").strip().upper() or "CLK"
            for ci in cands_inst:
                exact = pri_sink_by_clk_pin.get((p_clk, ci, sec_pin_up))
                if exact:
                    return exact[0]
            for ci in cands_inst:
                by_inst = pri_sink_by_clk_inst.get((p_clk, ci))
                if not by_inst:
                    continue
                if not sec_sk.is_macro:
                    if len(by_inst) == 1:
                        return by_inst[0]
                    for item in by_inst:
                        cp = (item[1].pin_name or "CLK").strip().upper() or "CLK"
                        if cp == sec_pin_up or cp == "CLK" or sec_pin_up == "CLK":
                            return item
                elif len(by_inst) == 1:
                    cp = (by_inst[0][1].pin_name or "CLK").strip().upper() or "CLK"
                    if cp == "CLK" or sec_pin_up == "CLK":
                        return by_inst[0]
            return None

        consumed_pri_sink_idxs: set[int] = set()
        fused_sinks: list[RawCtsSink] = []
        for sec_sk in secondary.sinks:
            p_clk = sec_to_pri_clk.get(sec_sk.clock, sec_sk.clock)
            hit = _match_pri_sink(p_clk, sec_sk)
            if hit is None:
                continue
            fc_idx, fc_sk = hit
            consumed_pri_sink_idxs.add(fc_idx)
            matched_pri_clocks.add(p_clk)
            if sec_sk.in_net_id >= 0:
                keep_sec_nets_by_clk.setdefault(p_clk, set()).add(sec_sk.in_net_id)
            if sec_sk.parent_node_id >= 0:
                _mark_sec_node_ancestors(sec_sk.parent_node_id)
            if sink_guided_mode:
                use_x = sec_sk.x if (sec_sk.x != 0.0 or sec_sk.y != 0.0) else fc_sk.x
                use_y = sec_sk.y if (sec_sk.x != 0.0 or sec_sk.y != 0.0) else fc_sk.y
                fc_pin = (fc_sk.pin_name or "").strip()
                use_pin = fc_pin if (fc_pin and fc_pin.upper() != "CLK") else (sec_sk.pin_name or fc_pin or "CLK")
                fused_sinks.append(RawCtsSink(
                    parent_node_id=sec_sk.parent_node_id,
                    clock=p_clk,
                    x=use_x,
                    y=use_y,
                    depth=fc_sk.depth if fc_sk.depth > 0 else sec_sk.depth,
                    skew_group=fc_sk.skew_group or sec_sk.skew_group,
                    arrival_ps=fc_sk.arrival_ps,
                    skew_ps=fc_sk.skew_ps,
                    slew_ps=fc_sk.slew_ps,
                    is_macro=bool(sec_sk.is_macro or fc_sk.is_macro),
                    is_latch=bool(sec_sk.is_latch or fc_sk.is_latch),
                    macro_inst=sec_sk.macro_inst or fc_sk.macro_inst,
                    pin_name=use_pin,
                    bound=fc_sk.bound or sec_sk.bound,
                    expected_bound=fc_sk.expected_bound or sec_sk.expected_bound,
                    inst_hint=sec_sk.inst_hint or fc_sk.inst_hint,
                    out_of_bound=bool(fc_sk.out_of_bound or sec_sk.out_of_bound),
                    slew_violation=bool(fc_sk.slew_violation or sec_sk.slew_violation),
                    in_net_id=sec_sk.in_net_id,
                ))

        for s_nd in secondary.nodes:
            p_clk = sec_to_pri_clk.get(s_nd.clock, s_nd.clock)
            ni = _norm_inst_key(s_nd.inst_hint)
            if not ni:
                continue
            if (
                ni in pri_node_insts_by_clk.get(p_clk, ())
                or ni in pri_child_src_insts_by_parent.get(p_clk, ())
            ):
                matched_pri_clocks.add(p_clk)
                _mark_sec_node_ancestors(s_nd.node_id)

        if sink_guided_mode:
            if fused_sinks:
                unconsumed = [sk for idx, sk in enumerate(primary.sinks) if idx not in consumed_pri_sink_idxs]
                merged_sinks = fused_sinks + unconsumed
                merged_nodes = [
                    RawCtsNode(
                        node_id=nd.node_id,
                        parent_id=nd.parent_id if nd.parent_id in keep_sec_nodes else -1,
                        clock=sec_to_pri_clk.get(nd.clock, nd.clock),
                        x=nd.x,
                        y=nd.y,
                        depth=nd.depth,
                        role=nd.role,
                        skew_group=nd.skew_group,
                        arrival_ps=nd.arrival_ps,
                        slew_ps=nd.slew_ps,
                        fanout=nd.fanout,
                        bound=nd.bound,
                        expected_bound=nd.expected_bound,
                        inst_hint=nd.inst_hint,
                        reconvergent=nd.reconvergent,
                        slew_violation=nd.slew_violation,
                        in_net_id=nd.in_net_id,
                    )
                    for nd in secondary.nodes
                    if nd.node_id in keep_sec_nodes
                ]
            else:
                merged_nodes = []
                merged_sinks = list(primary.sinks)

    if primary.routes:
        merged_routes = list(primary.routes)
    elif use_pri_topo and secondary.routes:
        pruned_routes: list[RawCtsRoute] = []
        for rt in secondary.routes:
            p_clk = sec_to_pri_clk.get(rt.clock, rt.clock)
            if active_pri_clocks and p_clk not in active_pri_clocks:
                continue
            if (p_clk in clocks_with_pri_hints or p_clk in keep_sec_nets_by_clk) and p_clk in matched_pri_clocks:
                if rt.net_id >= 0 and rt.net_id not in keep_sec_nets_by_clk.get(p_clk, ()):
                    continue
            pruned_routes.append(RawCtsRoute(
                clock=p_clk,
                layer=rt.layer,
                x0=rt.x0,
                y0=rt.y0,
                x1=rt.x1,
                y1=rt.y1,
                depth=rt.depth,
                width_um=rt.width_um,
                is_trunk=rt.is_trunk,
                is_leaf=rt.is_leaf,
                is_ndr=rt.is_ndr,
                is_shield=rt.is_shield,
                net_id=rt.net_id,
                driver_node_id=rt.driver_node_id,
            ))
        merged_routes = pruned_routes
    else:
        merged_routes = list(secondary.routes)

    active_clocks: set[str] = set()
    for nd in merged_nodes:
        active_clocks.add(nd.clock)
    for sk in merged_sinks:
        active_clocks.add(sk.clock)
    for rt in merged_routes:
        active_clocks.add(rt.clock)

    anc_queue = list(active_clocks)
    while anc_queue:
        cur_c = anc_queue.pop()
        p_meta = primary.clock_meta.get(cur_c)
        s_meta = secondary.clock_meta.get(cur_c)
        cand_parents: list[str] = []
        if p_meta is not None:
            if p_meta.parent_clock:
                cand_parents.append(p_meta.parent_clock)
            cand_parents.extend(p_meta.parent_clocks)
        if s_meta is not None:
            if s_meta.parent_clock:
                cand_parents.append(s_meta.parent_clock)
            cand_parents.extend(s_meta.parent_clocks)
        for cand_p in cand_parents:
            if cand_p and cand_p not in active_clocks and (cand_p in primary.clock_roots or cand_p in secondary.clock_roots):
                active_clocks.add(cand_p)
                anc_queue.append(cand_p)

    referenced_clocks: set[str] = set(active_clocks)
    for cname, (rpin, _rx, _ry) in primary.clock_roots.items():
        if cname in referenced_clocks:
            continue
        p_meta = primary.clock_meta.get(cname)
        rpin_clean = (rpin or "").strip()
        has_sources = bool(rpin_clean and rpin_clean.upper() not in _PLACEHOLDER_PIN_TOKENS) or bool(
            p_meta is not None and p_meta.source_pins
        )
        if has_sources:
            referenced_clocks.add(cname)

    merged_clock_roots: dict[str, tuple[str, float, float]] = {}
    for k, v in secondary.clock_roots.items():
        if k in referenced_clocks:
            merged_clock_roots[k] = v
    for k, (p_rpin, p_rx, p_ry) in primary.clock_roots.items():
        if k not in referenced_clocks:
            continue
        sec_v = secondary.clock_roots.get(k)
        if sec_v is not None:
            s_rpin, s_rx, s_ry = sec_v
            use_rpin = p_rpin if (p_rpin and p_rpin.strip().upper() not in _PLACEHOLDER_PIN_TOKENS) else s_rpin
            if p_rx == 0.0 and p_ry == 0.0 and (s_rx != 0.0 or s_ry != 0.0):
                merged_clock_roots[k] = (use_rpin, s_rx, s_ry)
            else:
                merged_clock_roots[k] = (use_rpin, p_rx, p_ry)
        else:
            merged_clock_roots[k] = (p_rpin, p_rx, p_ry)

    merged_clock_meta: dict[str, RawCtsClockMeta] = {}
    for k, v in secondary.clock_meta.items():
        if k in referenced_clocks:
            merged_clock_meta[k] = v
    for k, pm in primary.clock_meta.items():
        if k not in referenced_clocks:
            continue
        sm = secondary.clock_meta.get(k)
        if sm is not None:
            if pm.clock_origin == "sdc" and not pm.is_inferred:
                sdc_ps: list[str] = []
                if pm.parent_clock:
                    sdc_ps.append(pm.parent_clock)
                for pc in pm.parent_clocks:
                    if pc and pc not in sdc_ps:
                        sdc_ps.append(pc)
                merged_clock_meta[k] = RawCtsClockMeta(
                    parent_clock=pm.parent_clock if pm.is_generated else "",
                    parent_clocks=tuple(sdc_ps) if pm.is_generated else (),
                    is_generated=bool(pm.is_generated),
                    gen_rule=pm.gen_rule or (sm.gen_rule if pm.is_generated else ""),
                    period_ns=pm.period_ns if pm.period_ns is not None else sm.period_ns,
                    source_pins=pm.source_pins or sm.source_pins,
                    clock_origin="sdc",
                    is_inferred=False,
                )
            else:
                primary_p = pm.parent_clock or sm.parent_clock
                merged_ps = []
                if primary_p:
                    merged_ps.append(primary_p)
                for pc in (*pm.parent_clocks, *sm.parent_clocks):
                    if pc and pc not in merged_ps:
                        merged_ps.append(pc)
                merged_clock_meta[k] = RawCtsClockMeta(
                    parent_clock=primary_p,
                    parent_clocks=tuple(merged_ps),
                    is_generated=False if pm.is_inferred else bool(pm.is_generated or (sm.is_generated and not sm.is_inferred)),
                    gen_rule=pm.gen_rule or sm.gen_rule,
                    period_ns=pm.period_ns if pm.period_ns is not None else sm.period_ns,
                    source_pins=pm.source_pins or sm.source_pins,
                    clock_origin=pm.clock_origin,
                    is_inferred=pm.is_inferred,
                )
        else:
            merged_clock_meta[k] = pm

    merged = RawCtsData(
        source_tool=primary.source_tool if primary.source_tool != "def" else secondary.source_tool,
        corner=primary.corner or secondary.corner,
        clock_roots=merged_clock_roots,
        clock_meta=merged_clock_meta,
        bounds=list(primary.bounds),
        nodes=merged_nodes,
        sinks=merged_sinks,
        routes=merged_routes,
        clock_policy=primary.clock_policy or secondary.clock_policy,
        unmatched_clock_nets=list(primary.unmatched_clock_nets) + list(secondary.unmatched_clock_nets),
        unmatched_routes=list(primary.unmatched_routes) + list(secondary.unmatched_routes),
    )
    if primary.nodes and secondary.routes and not primary.routes:
        merged.source_tool = "mixed" if primary.source_tool == "def" else primary.source_tool
    existing_b = {b.name for b in merged.bounds}
    for b in secondary.bounds:
        if b.name not in existing_b:
            merged.bounds.append(b)
            existing_b.add(b.name)
    return merged


def _refine_raw_cts_cell_origins_to_pins(
    raw: RawCtsData,
    *,
    def_path: Path | None,
    scene: FloorplanScene,
    lef_pin_lookup: dict[str, _LefMasterPins],
    def_section_index: Any | None = None,
    workers: int | None = None,
) -> None:
    """Upgrade cell-origin / (0, 0) / macro-center coords in external CTS dumps to exact LEF pin or DEF coords."""
    if not lef_pin_lookup and (def_path is None or not def_path.is_file()):
        return
    if not raw.nodes and not raw.sinks and not raw.clock_roots:
        return

    dbu = float(scene.stats.get("dbu") or 1000.0)
    inst_info: dict[str, tuple[float, float, str, str]] = {}
    macro_size_map: dict[str, tuple[float, float]] = {}
    macro_centers: dict[str, tuple[float, float]] = {}
    for m in scene.macros:
        m_tuple = (round(m.llx, 4), round(m.lly, 4), m.master, m.orient)
        norm_m = _norm_inst_key(m.inst_name)
        inst_info[m.inst_name] = m_tuple
        inst_info.setdefault(norm_m, m_tuple)
        macro_size_map[m.inst_name] = (m.width, m.height)
        macro_size_map.setdefault(norm_m, (m.width, m.height))
        ow, oh = oriented_size(m.width, m.height, m.orient)
        mc = (round(m.llx + ow * 0.5, 4), round(m.lly + oh * 0.5, 4))
        macro_centers[m.inst_name] = mc
        macro_centers.setdefault(norm_m, mc)

    def _split_inst_pin_hint(raw_hint: str, explicit_pin: str = "") -> tuple[str, str]:
        h = _norm_inst_key(raw_hint)
        if not h or h.upper() in _PLACEHOLDER_PIN_TOKENS:
            return "", explicit_pin
        if h in inst_info:
            return h, explicit_pin
        if not explicit_pin and "/" in h:
            parent_h, tail_h = h.rsplit("/", 1)
            if parent_h in inst_info:
                return parent_h, tail_h
        return h, explicit_pin

    need_std_names: set[str] = set()
    for nd in raw.nodes:
        h = _norm_inst_key(nd.inst_hint)
        if not h or h.upper() in _PLACEHOLDER_PIN_TOKENS or h in inst_info:
            continue
        need_std_names.add(h)
        if "/" in h:
            need_std_names.add(h.rsplit("/", 1)[0])
    for sk in raw.sinks:
        for cand in (sk.macro_inst, sk.inst_hint):
            h = _norm_inst_key(cand)
            if not h or h.upper() in _PLACEHOLDER_PIN_TOKENS or h in inst_info:
                continue
            need_std_names.add(h)
            if "/" in h:
                need_std_names.add(h.rsplit("/", 1)[0])
    for rpin, _rx, _ry in raw.clock_roots.values():
        h = _norm_inst_key(rpin)
        if "/" in h:
            parent_h = h.rsplit("/", 1)[0]
            if parent_h and parent_h not in inst_info:
                need_std_names.add(parent_h)

    if need_std_names and def_path is not None and def_path.is_file():
        need_std_bytes = {nm.encode("utf-8", "ignore") for nm in need_std_names if nm}
        if need_std_bytes:
            comp_ranges = getattr(def_section_index, "comp_ranges", None) if def_section_index is not None else None
            inst_info.update(
                _scan_def_component_placements(
                    def_path,
                    need_std_bytes,
                    dbu,
                    comp_ranges=comp_ranges,
                    workers=workers,
                )
            )

    def _is_origin_or_macro_center(px: float, py: float, inst_key: str) -> bool:
        rec = inst_info.get(inst_key)
        if rec is None:
            return False
        llx, lly = rec[0], rec[1]
        is_mac = inst_key in macro_centers
        tol = 0.05 if is_mac else 0.02
        if abs(px - llx) <= tol and abs(py - lly) <= tol:
            return True
        if is_mac:
            mcx, mcy = macro_centers[inst_key]
            if abs(px - mcx) <= 0.05 and abs(py - mcy) <= 0.05:
                return True
        if px == 0.0 and py == 0.0 and (abs(llx) > 1.0 or abs(lly) > 1.0):
            return True
        return False

    def _lookup_inst_and_pin(raw_hint: str, explicit_pin: str = "") -> tuple[str, str]:
        h = _norm_inst_key(raw_hint)
        if not h or h.upper() in _PLACEHOLDER_PIN_TOKENS:
            return "", explicit_pin
        if h in inst_info:
            return h, explicit_pin
        if "/" in h:
            parent_h, tail_h = h.rsplit("/", 1)
            if parent_h in inst_info:
                if not explicit_pin or (explicit_pin.upper() == "CLK" and tail_h.upper() != "CLK"):
                    return parent_h, tail_h
                return parent_h, explicit_pin
        return _split_inst_pin_hint(raw_hint, explicit_pin)

    for nd in raw.nodes:
        inst_k, pin_hint = _lookup_inst_and_pin(nd.inst_hint)
        if inst_k and inst_k in inst_info and inst_k != _norm_inst_key(nd.inst_hint):
            nd.inst_hint = inst_k
        if not inst_k or not _is_origin_or_macro_center(nd.x, nd.y, inst_k):
            continue
        pin_xy: tuple[float, float] | None = None
        if lef_pin_lookup:
            pin_xy = _resolve_pin_world_xy(
                inst_k,
                pin_hint,
                inst_info=inst_info,
                macro_size_map=macro_size_map,
                lef_pin_lookup=lef_pin_lookup,
                want_dir="out",
                require_pin_match=True,
            )
            if pin_xy is None:
                pin_xy = _resolve_pin_world_xy(
                    inst_k,
                    pin_hint,
                    inst_info=inst_info,
                    macro_size_map=macro_size_map,
                    lef_pin_lookup=lef_pin_lookup,
                    want_dir="in",
                    require_pin_match=True,
                )
        if pin_xy is None and nd.x == 0.0 and nd.y == 0.0 and inst_k in inst_info:
            rec = inst_info[inst_k]
            pin_xy = (rec[0], rec[1])
        if pin_xy is not None and (abs(pin_xy[0] - nd.x) > 0.01 or abs(pin_xy[1] - nd.y) > 0.01):
            nd.x, nd.y = pin_xy

    for sk in raw.sinks:
        inst_k = ""
        pin_hint = sk.pin_name if (sk.pin_name and sk.pin_name.upper() not in _PLACEHOLDER_PIN_TOKENS) else ""
        for cand in (sk.macro_inst, sk.inst_hint):
            if not cand:
                continue
            ik, ph = _lookup_inst_and_pin(cand, pin_hint)
            if ik and ik in inst_info:
                inst_k = ik
                pin_hint = ph
                if ik != _norm_inst_key(sk.inst_hint):
                    sk.inst_hint = ik
                if sk.is_macro and sk.macro_inst and ik != _norm_inst_key(sk.macro_inst):
                    sk.macro_inst = ik
                if pin_hint and pin_hint != sk.pin_name:
                    sk.pin_name = pin_hint
                break
        if not inst_k or not _is_origin_or_macro_center(sk.x, sk.y, inst_k):
            continue
        pin_xy = None
        if lef_pin_lookup:
            pin_xy = _resolve_pin_world_xy(
                inst_k,
                pin_hint,
                inst_info=inst_info,
                macro_size_map=macro_size_map,
                lef_pin_lookup=lef_pin_lookup,
                want_dir="in",
                require_pin_match=True,
            )
        if pin_xy is None and sk.x == 0.0 and sk.y == 0.0 and inst_k in inst_info:
            rec = inst_info[inst_k]
            pin_xy = (rec[0], rec[1])
        if pin_xy is not None and (abs(pin_xy[0] - sk.x) > 0.01 or abs(pin_xy[1] - sk.y) > 0.01):
            sk.x, sk.y = pin_xy

    for cname, (rpin, rx, ry) in list(raw.clock_roots.items()):
        if not rpin or "/" not in rpin:
            continue
        inst_k, pin_hint = _lookup_inst_and_pin(rpin)
        if not inst_k or not _is_origin_or_macro_center(rx, ry, inst_k):
            continue
        pin_xy = None
        if lef_pin_lookup:
            pin_xy = _resolve_pin_world_xy(
                inst_k,
                pin_hint,
                inst_info=inst_info,
                macro_size_map=macro_size_map,
                lef_pin_lookup=lef_pin_lookup,
                want_dir="out",
                require_pin_match=True,
            )
        if pin_xy is None and rx == 0.0 and ry == 0.0 and inst_k in inst_info:
            rec = inst_info[inst_k]
            pin_xy = (rec[0], rec[1])
        if pin_xy is not None and (abs(pin_xy[0] - rx) > 0.01 or abs(pin_xy[1] - ry) > 0.01):
            raw.clock_roots[cname] = (rpin, pin_xy[0], pin_xy[1])


def _overlay_cts_dump_on_corporate(dump_raw: RawCtsData, corp_raw: RawCtsData) -> RawCtsData:
    """Overlay an explicit CLI `--cts-dump` (`dump_raw`) on top of corporate extractor output (`corp_raw`)."""
    corp_roots_ci: dict[str, list[str]] = {}
    for ck in corp_raw.clock_roots:
        corp_roots_ci.setdefault(ck.lower(), []).append(ck)
    corp_meta_ci: dict[str, list[str]] = {}
    for ck in corp_raw.clock_meta:
        corp_meta_ci.setdefault(ck.lower(), []).append(ck)

    def _find_corp_key(cname: str) -> str | None:
        if cname in corp_raw.clock_roots or cname in corp_raw.clock_meta:
            return cname
        low = cname.lower()
        r_hits = corp_roots_ci.get(low)
        if r_hits and len(r_hits) == 1:
            return r_hits[0]
        m_hits = corp_meta_ci.get(low)
        if m_hits and len(m_hits) == 1:
            return m_hits[0]
        return None

    dump_clocks_order: list[str] = []
    dump_clocks_set: set[str] = set()

    def _add_dump_clk(cn: str) -> None:
        s = (cn or "").strip()
        if s and s not in dump_clocks_set:
            dump_clocks_set.add(s)
            dump_clocks_order.append(s)

    for ck in dump_raw.clock_roots:
        _add_dump_clk(ck)
    for ck in dump_raw.clock_meta:
        _add_dump_clk(ck)
    for nd in dump_raw.nodes:
        _add_dump_clk(nd.clock)
    for sk in dump_raw.sinks:
        _add_dump_clk(sk.clock)
    for rt in dump_raw.routes:
        _add_dump_clk(rt.clock)

    merged_clock_roots: dict[str, tuple[str, float, float]] = {}
    merged_clock_meta: dict[str, RawCtsClockMeta] = {}

    if dump_clocks_order:
        queue = list(dump_clocks_order)
        while queue:
            cur = queue.pop(0)
            dm = dump_raw.clock_meta.get(cur)
            ck_corp = _find_corp_key(cur)
            cm = corp_raw.clock_meta.get(ck_corp) if ck_corp is not None else None
            cand_parents: list[str] = []
            if dm is not None:
                if dm.parent_clock:
                    cand_parents.append(dm.parent_clock)
                cand_parents.extend(dm.parent_clocks)
            if cm is not None and (dm is None or (not dm.parent_clock and not dm.parent_clocks)):
                if cm.parent_clock:
                    cand_parents.append(cm.parent_clock)
                cand_parents.extend(cm.parent_clocks)
            for pc in cand_parents:
                pc_clean = _clean_opt_token(pc)
                if not pc_clean:
                    continue
                if pc_clean not in dump_clocks_set:
                    if pc_clean in dump_raw.clock_roots or pc_clean in dump_raw.clock_meta or _find_corp_key(pc_clean) is not None:
                        _add_dump_clk(pc_clean)
                        queue.append(pc_clean)

        for cname in dump_clocks_order:
            d_root = dump_raw.clock_roots.get(cname)
            ck_corp = _find_corp_key(cname)
            c_root = corp_raw.clock_roots.get(ck_corp) if ck_corp is not None else None
            if d_root is not None and c_root is not None:
                d_pin = _clean_opt_token(d_root[0])
                c_pin = _clean_opt_token(c_root[0])
                use_pin = d_pin or c_pin
                use_x = d_root[1] if (d_root[1] != 0.0 or d_root[2] != 0.0) else c_root[1]
                use_y = d_root[2] if (d_root[1] != 0.0 or d_root[2] != 0.0) else c_root[2]
                merged_clock_roots[cname] = (use_pin, use_x, use_y)
            elif d_root is not None:
                merged_clock_roots[cname] = d_root
            elif c_root is not None:
                merged_clock_roots[cname] = c_root

            dm = dump_raw.clock_meta.get(cname)
            cm = corp_raw.clock_meta.get(ck_corp) if ck_corp is not None else None
            if dm is not None and cm is not None:
                use_parent = dm.parent_clock or cm.parent_clock
                merged_ps: list[str] = []
                if use_parent:
                    merged_ps.append(use_parent)
                for pc in (*(dm.parent_clocks or ()), *(cm.parent_clocks if not dm.parent_clocks else ())):
                    if pc and pc not in merged_ps:
                        merged_ps.append(pc)
                merged_clock_meta[cname] = RawCtsClockMeta(
                    parent_clock=use_parent,
                    parent_clocks=tuple(merged_ps),
                    is_generated=bool(dm.is_generated or (cm.is_generated and bool(use_parent))),
                    gen_rule=dm.gen_rule or cm.gen_rule,
                    period_ns=dm.period_ns if dm.period_ns is not None else cm.period_ns,
                    source_pins=dm.source_pins or cm.source_pins,
                    clock_origin=dm.clock_origin,
                    is_inferred=dm.is_inferred,
                )
            elif dm is not None:
                merged_clock_meta[cname] = dm
            elif cm is not None:
                merged_clock_meta[cname] = cm
    else:
        merged_clock_roots = dict(corp_raw.clock_roots)
        merged_clock_meta = dict(corp_raw.clock_meta)

    if dump_raw.nodes:
        merged_nodes = list(dump_raw.nodes)
        merged_sinks = list(dump_raw.sinks) if dump_raw.sinks else list(corp_raw.sinks)
    elif dump_raw.sinks:
        merged_nodes = []
        merged_sinks = list(dump_raw.sinks)
    else:
        merged_nodes = list(corp_raw.nodes)
        merged_sinks = list(corp_raw.sinks)

    merged_routes = list(dump_raw.routes) if dump_raw.routes else list(corp_raw.routes)

    merged_bounds = list(dump_raw.bounds)
    seen_bounds = {b.name for b in merged_bounds}
    for b in corp_raw.bounds:
        if b.name not in seen_bounds:
            merged_bounds.append(b)
            seen_bounds.add(b.name)

    has_dump_topo = bool(dump_raw.nodes or dump_raw.sinks)
    return RawCtsData(
        source_tool=dump_raw.source_tool if dump_raw.source_tool != "def" else corp_raw.source_tool,
        corner=dump_raw.corner or corp_raw.corner,
        clock_roots=merged_clock_roots,
        clock_meta=merged_clock_meta,
        bounds=merged_bounds,
        nodes=merged_nodes,
        sinks=merged_sinks,
        routes=merged_routes,
        clock_policy=dump_raw.clock_policy or corp_raw.clock_policy,
        unmatched_clock_nets=list(dump_raw.unmatched_clock_nets) if has_dump_topo else (
            list(dump_raw.unmatched_clock_nets) + list(corp_raw.unmatched_clock_nets)
        ),
        unmatched_routes=list(dump_raw.unmatched_routes) if has_dump_topo else (
            list(dump_raw.unmatched_routes) + list(corp_raw.unmatched_routes)
        ),
    )
