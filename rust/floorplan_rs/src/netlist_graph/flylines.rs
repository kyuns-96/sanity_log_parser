use pyo3::prelude::*;
use pyo3::types::{PyDict, PyList};
use rustc_hash::{FxHashMap, FxHashSet};
use std::collections::{HashMap, VecDeque};
use std::time::Instant;

use crate::util::round_n;

use super::storage::{RsNetlistGraph, PIN_DIR_INOUT, PIN_DIR_INPUT, PIN_DIR_OUTPUT};

#[allow(clippy::too_many_arguments)]
pub(super) fn query_flylines_impl<'py>(
    graph: &RsNetlistGraph,
    py: Python<'py>,
    targets: Vec<String>,
    mode: &str,
    direction: &str,
    max_depth: i32,
    max_fanout: i32,
    max_lines: i32,
    include_clock: bool,
    include_port: bool,
    endpoint_kinds: Option<Vec<String>>,
    min_distance_um: f64,
    bundle_by_module: bool,
    scene_inst_xy: Option<HashMap<String, (f64, f64)>>,
    scene_port_xy: Option<HashMap<String, (f64, f64)>>,
    extra_coords_um: Option<HashMap<String, (f64, f64)>>,
    max_visited_per_target: usize,
) -> PyResult<Py<PyDict>> {
    const PORT_TAG_BIT: u32 = 0x8000_0000;
    const NODE_ID_MASK: u32 = 0x7FFF_FFFF;
    const PIN_NONE: u32 = u32::MAX;
    const KIND_MACRO: u8 = 0;
    const KIND_FF: u8 = 1;
    const KIND_LAT: u8 = 2;
    const KIND_STD: u8 = 3;
    const KIND_PORT: u8 = 4;

    #[inline]
    fn fly_kind_str(code: u8) -> &'static str {
        match code {
            KIND_MACRO => "macro",
            KIND_FF => "ff",
            KIND_LAT => "lat",
            KIND_PORT => "port",
            _ => "std",
        }
    }

    fn module_group_key(name: &str, kind: u8) -> String {
        if kind == KIND_PORT {
            return "IO_PORTS".to_string();
        }
        if kind == KIND_MACRO {
            return name.to_string();
        }
        let mut parts = name.split('/').filter(|p| !p.is_empty());
        let Some(first) = parts.next() else {
            return name.to_string();
        };
        let Some(second) = parts.next() else {
            return first.to_string();
        };
        if parts.next().is_some() {
            format!("{first}/{second}")
        } else {
            first.to_string()
        }
    }

    struct ResolvedTargetOut {
        name: String,
        kind: &'static str,
        x_um: f64,
        y_um: f64,
    }

    struct LineVal {
        hops: u32,
        net_id: u32,
        weight: u32,
        distance_um: f64,
    }

    struct CompactLine {
        dir_u8: u8,
        src_tagged: u32,
        dst_tagged: u32,
        src_pin_id: u32,
        dst_pin_id: u32,
        hops: u32,
        net_id: u32,
        weight: u32,
        distance_um: f64,
    }

    struct ShownLineOut {
        dir_u8: u8,
        src_tagged: u32,
        dst_tagged: u32,
        src_pin_id: u32,
        dst_pin_id: u32,
        src_kind: u8,
        dst_kind: u8,
        src_x: f64,
        src_y: f64,
        src_dx: f64,
        src_dy: f64,
        dst_x: f64,
        dst_y: f64,
        dst_dx: f64,
        dst_dy: f64,
        hops: u32,
        net_id: u32,
        distance_um: f64,
        weight: u32,
    }

    struct BundleOut {
        dir_u8: u8,
        target_name: String,
        group_name: String,
        src_x_um: f64,
        src_y_um: f64,
        dst_x_um: f64,
        dst_y_um: f64,
        count: u32,
        avg_distance_um: f64,
        max_distance_um: f64,
        sample_nets: Vec<String>,
    }

    struct FlylineResult {
        eff_depth: u32,
        eff_max_fanout: usize,
        resolved_targets: Vec<ResolvedTargetOut>,
        missing_targets: Vec<String>,
        shown_lines: Vec<ShownLineOut>,
        bundles: Vec<BundleOut>,
        total_fanin: usize,
        total_fanout: usize,
        total_lines: usize,
        truncated: bool,
        skipped_high_fanout_nets: usize,
        skipped_clock_nets: usize,
        unique_fanin_endpoints: usize,
        unique_fanout_endpoints: usize,
        max_distance_um: f64,
        avg_distance_um: f64,
        query_ms: f64,
    }

    let mode_owned = mode.to_string();
    let dir_owned = direction.to_string();

    let result = py.allow_threads(|| -> FlylineResult {
        let t0 = Instant::now();

        let n_insts = graph.inst_count();
        let n_nets = graph.net_count();
        let inst_x_arr = graph.inst_x_um();
        let inst_y_arr = graph.inst_y_um();
        let inst_lks = graph.inst_logic_kinds();
        let inst_pin_offs = graph.inst_pin_offsets();
        let inst_pin_nids = graph.inst_pin_name_ids();
        let inst_pin_drs = graph.inst_pin_dir_roles();
        let inst_pin_nets = graph.inst_pin_net_ids();
        let net_is_clk = graph.net_is_clock();
        let net_drv_offs = graph.net_drv_offsets();
        let net_drv_nodes = graph.net_drv_node();
        let net_drv_pids = graph.net_drv_pin_id();
        let net_ld_offs = graph.net_ld_offsets();
        let net_ld_nodes = graph.net_ld_node();
        let net_ld_pids = graph.net_ld_pin_id();
        let net_ld_drs = graph.net_ld_dir_role();

        let is_direct_1hop = mode_owned == "direct_1hop";
        let is_multi_hop = mode_owned == "multi_hop";
        let want_fanin = dir_owned == "both" || dir_owned == "fanin";
        let want_fanout = dir_owned == "both" || dir_owned == "fanout";
        let eff_depth: u32 = if is_direct_1hop {
            1
        } else {
            max_depth.clamp(1, 32) as u32
        };
        let eff_max_fanout: usize = max_fanout.max(1) as usize;
        let eff_max_lines: usize = max_lines.clamp(1, 20000) as usize;

        let allowed_mask: u8 = match &endpoint_kinds {
            Some(kinds) if !kinds.is_empty() => {
                let mut m = 0u8;
                for k in kinds {
                    match k.as_str() {
                        "macro" => m |= 1 << KIND_MACRO,
                        "ff" => m |= 1 << KIND_FF,
                        "lat" => m |= 1 << KIND_LAT,
                        "std" => m |= 1 << KIND_STD,
                        "port" => m |= 1 << KIND_PORT,
                        _ => {}
                    }
                }
                m
            }
            _ => 0x1F,
        };

        let has_graph_coords = graph.has_coords && inst_x_arr.len() == n_insts;
        let has_port_coords =
            graph.has_coords && graph.port_x_um.len() == graph.port_names.len();

        let mut scene_inst_ids: FxHashSet<u32> = FxHashSet::default();
        let mut fallback_inst_xy: FxHashMap<u32, (f64, f64)> = FxHashMap::default();
        let mut fallback_port_xy: FxHashMap<u32, (f64, f64)> = FxHashMap::default();

        if let Some(ref extra) = extra_coords_um {
            if !has_graph_coords || !has_port_coords {
                for (nm, &xy) in extra {
                    if !has_graph_coords {
                        if let Some(iid) = graph.find_inst_id_inner(nm.as_str()) {
                            fallback_inst_xy.insert(iid as u32, xy);
                        }
                    }
                    if !has_port_coords {
                        if let Some(&pid) = graph.port_index.get(nm.as_str()) {
                            fallback_port_xy.insert(pid, xy);
                        }
                    }
                }
            }
        }
        if let Some(ref sinst) = scene_inst_xy {
            scene_inst_ids.reserve(sinst.len());
            for (nm, &xy) in sinst {
                if let Some(iid) = graph.find_inst_id_inner(nm.as_str()) {
                    let id32 = iid as u32;
                    scene_inst_ids.insert(id32);
                    if !has_graph_coords {
                        fallback_inst_xy.insert(id32, xy);
                    }
                }
            }
        }
        if !has_port_coords {
            if let Some(ref sport) = scene_port_xy {
                for (nm, &xy) in sport {
                    if let Some(&pid) = graph.port_index.get(nm.as_str()) {
                        fallback_port_xy.insert(pid, xy);
                    }
                }
            }
        }

        let get_coord = |tagged: u32| -> Option<(f64, f64)> {
            let nid = (tagged & NODE_ID_MASK) as usize;
            if (tagged & PORT_TAG_BIT) != 0 {
                if has_port_coords {
                    Some((graph.port_x_um[nid] as f64, graph.port_y_um[nid] as f64))
                } else {
                    fallback_port_xy.get(&(nid as u32)).copied()
                }
            } else if has_graph_coords {
                Some((inst_x_arr[nid] as f64, inst_y_arr[nid] as f64))
            } else {
                fallback_inst_xy.get(&(nid as u32)).copied()
            }
        };

        let get_pin_offset = |tagged: u32, pin_id: u32| -> (f64, f64) {
            if (tagged & PORT_TAG_BIT) != 0
                || pin_id == PIN_NONE
                || graph.pin_offsets_um.is_empty()
            {
                (0.0, 0.0)
            } else {
                graph
                    .pin_offsets_um
                    .get(&(tagged & NODE_ID_MASK, pin_id))
                    .map(|&(x, y)| (x as f64, y as f64))
                    .unwrap_or((0.0, 0.0))
            }
        };

        let get_fly_kind = |tagged: u32| -> u8 {
            if (tagged & PORT_TAG_BIT) != 0 {
                return KIND_PORT;
            }
            let nid = (tagged & NODE_ID_MASK) as usize;
            match inst_lks[nid] {
                15 => KIND_MACRO,
                1 => KIND_FF,
                2 => KIND_LAT,
                0 if scene_inst_ids.contains(&(nid as u32)) => KIND_MACRO,
                _ => KIND_STD,
            }
        };

        let is_boundary = |tagged: u32| -> bool {
            if (tagged & PORT_TAG_BIT) != 0 {
                return true;
            }
            let nid = (tagged & NODE_ID_MASK) as usize;
            let lk = inst_lks[nid];
            lk == 1 || lk == 2 || lk == 15 || scene_inst_ids.contains(&(nid as u32))
        };

        let endpoint_allowed = |tagged: u32| -> bool {
            if (tagged & PORT_TAG_BIT) != 0 && !include_port {
                return false;
            }
            let fk = get_fly_kind(tagged);
            if (allowed_mask & (1 << fk)) == 0 {
                return false;
            }
            get_coord(tagged).is_some()
        };

        let node_name = |tagged: u32| -> &str {
            let nid = (tagged & NODE_ID_MASK) as usize;
            if (tagged & PORT_TAG_BIT) != 0 {
                graph.port_names[nid].as_str()
            } else {
                graph.inst_name_str(nid)
            }
        };

        let mut resolved_targets: Vec<ResolvedTargetOut> = Vec::new();
        let mut target_nodes: Vec<u32> = Vec::new();
        let mut missing_targets: Vec<String> = Vec::new();
        let mut seen_targets: FxHashSet<u32> = FxHashSet::default();

        for raw_t in &targets {
            let s = raw_t.trim();
            if s.is_empty() {
                continue;
            }
            let stripped = s.trim_start_matches('/');
            let mut found: Option<u32> = None;
            for cand in [s, stripped] {
                if let Some(iid) = graph.find_inst_id_inner(cand) {
                    found = Some(iid as u32);
                    break;
                }
                if let Some(&pid) = graph.port_index.get(cand) {
                    found = Some(PORT_TAG_BIT | pid);
                    break;
                }
                if cand == stripped {
                    break;
                }
            }
            let Some(tagged) = found else {
                missing_targets.push(raw_t.clone());
                continue;
            };
            if !seen_targets.insert(tagged) {
                continue;
            }
            let Some((tx, ty)) = get_coord(tagged) else {
                missing_targets.push(raw_t.clone());
                continue;
            };
            target_nodes.push(tagged);
            resolved_targets.push(ResolvedTargetOut {
                name: node_name(tagged).to_string(),
                kind: fly_kind_str(get_fly_kind(tagged)),
                x_um: round_n(tx, 1000.0),
                y_um: round_n(ty, 1000.0),
            });
        }

        let mut net_status_cache: FxHashMap<u32, u8> = FxHashMap::default();
        let mut skipped_high_fanout_nets: FxHashSet<u32> = FxHashSet::default();
        let mut skipped_clock_nets: FxHashSet<u32> = FxHashSet::default();

        let check_net_allowed = |net_id: u32,
                                 net_status_cache: &mut FxHashMap<u32, u8>,
                                 skipped_clock_nets: &mut FxHashSet<u32>,
                                 skipped_high_fanout_nets: &mut FxHashSet<u32>|
         -> bool {
            let nid = net_id as usize;
            if nid >= n_nets {
                return false;
            }
            if let Some(&st) = net_status_cache.get(&net_id) {
                match st {
                    3 => return true,
                    1 => {
                        skipped_clock_nets.insert(net_id);
                        return false;
                    }
                    2 => {
                        skipped_high_fanout_nets.insert(net_id);
                        return false;
                    }
                    _ => return false,
                }
            }
            if graph.net_name_str(nid).starts_with("__CONST_") {
                net_status_cache.insert(net_id, 0);
                return false;
            }
            if !include_clock {
                let mut is_clk = net_is_clk[nid] != 0;
                if !is_clk {
                    let ls = net_ld_offs[nid] as usize;
                    let le = net_ld_offs[nid + 1] as usize;
                    for &dr in &net_ld_drs[ls..le] {
                        if (dr & 0xF) == 3 {
                            is_clk = true;
                            break;
                        }
                    }
                }
                if is_clk {
                    net_status_cache.insert(net_id, 1);
                    skipped_clock_nets.insert(net_id);
                    return false;
                }
            }
            let load_cnt = (net_ld_offs[nid + 1] - net_ld_offs[nid]) as usize;
            if load_cnt > eff_max_fanout {
                net_status_cache.insert(net_id, 2);
                skipped_high_fanout_nets.insert(net_id);
                return false;
            }
            net_status_cache.insert(net_id, 3);
            true
        };

        let mut line_records: FxHashMap<(u8, u32, u32, u32, u32), LineVal> = FxHashMap::default();

        let mut record_line = |dir_u8: u8,
                               src_tagged: u32,
                               src_pin_id: u32,
                               dst_tagged: u32,
                               dst_pin_id: u32,
                               hops: u32,
                               net_id: u32| {
            let Some((sx0, sy0)) = get_coord(src_tagged) else {
                return;
            };
            let Some((dx0, dy0)) = get_coord(dst_tagged) else {
                return;
            };
            let sp = if (src_tagged & PORT_TAG_BIT) != 0 {
                PIN_NONE
            } else {
                src_pin_id
            };
            let dp = if (dst_tagged & PORT_TAG_BIT) != 0 {
                PIN_NONE
            } else {
                dst_pin_id
            };
            let (sdx, sdy) = get_pin_offset(src_tagged, sp);
            let (ddx, ddy) = get_pin_offset(dst_tagged, dp);
            let dist = ((dx0 + ddx) - (sx0 + sdx)).abs() + ((dy0 + ddy) - (sy0 + sdy)).abs();
            if dist < min_distance_um {
                return;
            }
            let key = (dir_u8, src_tagged, dst_tagged, sp, dp);
            if let Some(prev) = line_records.get_mut(&key) {
                prev.weight += 1;
                if hops < prev.hops {
                    prev.hops = hops;
                    prev.net_id = net_id;
                }
                return;
            }
            line_records.insert(
                key,
                LineVal {
                    hops,
                    net_id,
                    weight: 1,
                    distance_um: round_n(dist, 100.0),
                },
            );
        };

        let mut pin_nets_buf: Vec<(u32, u32)> = Vec::with_capacity(64);
        let mut q: VecDeque<(u32, u32, u32, u32)> = VecDeque::new();
        let mut visited: FxHashSet<u32> = FxHashSet::default();

        for &t_tagged in &target_nodes {
            if want_fanout {
                visited.clear();
                visited.insert(t_tagged);
                q.clear();
                pin_nets_buf.clear();
                if (t_tagged & PORT_TAG_BIT) != 0 {
                    let pid = (t_tagged & NODE_ID_MASK) as usize;
                    let pdir = graph.port_dirs[pid];
                    if pdir == PIN_DIR_INPUT || pdir == PIN_DIR_INOUT {
                        pin_nets_buf.push((graph.port_nets[pid], PIN_NONE));
                    }
                } else {
                    let iid = (t_tagged & NODE_ID_MASK) as usize;
                    let ps = inst_pin_offs[iid] as usize;
                    let pe = inst_pin_offs[iid + 1] as usize;
                    for k in ps..pe {
                        let d = (inst_pin_drs[k] >> 4) & 0xF;
                        if d == PIN_DIR_OUTPUT || d == PIN_DIR_INOUT {
                            pin_nets_buf.push((inst_pin_nets[k], inst_pin_nids[k]));
                        }
                    }
                }
                for i in 0..pin_nets_buf.len() {
                    let (net_id, t_pin_id) = pin_nets_buf[i];
                    if !check_net_allowed(
                        net_id,
                        &mut net_status_cache,
                        &mut skipped_clock_nets,
                        &mut skipped_high_fanout_nets,
                    ) {
                        continue;
                    }
                    let ls = net_ld_offs[net_id as usize] as usize;
                    let le = net_ld_offs[net_id as usize + 1] as usize;
                    for k in ls..le {
                        let n_tagged = net_ld_nodes[k];
                        if n_tagged == t_tagged {
                            continue;
                        }
                        if !include_clock && (net_ld_drs[k] & 0xF) == 3 {
                            continue;
                        }
                        let n_pin_id = if (n_tagged & PORT_TAG_BIT) != 0 {
                            PIN_NONE
                        } else {
                            net_ld_pids[k]
                        };
                        let is_stop = is_direct_1hop || is_boundary(n_tagged);
                        if (is_stop || is_multi_hop) && endpoint_allowed(n_tagged) {
                            record_line(1, t_tagged, t_pin_id, n_tagged, n_pin_id, 1, net_id);
                        }
                        if !is_stop
                            && eff_depth > 1
                            && visited.len() < max_visited_per_target
                            && visited.insert(n_tagged)
                        {
                            q.push_back((n_tagged, 1, t_pin_id, net_id));
                        }
                    }
                }

                while let Some((cur, depth, orig_pin_id, first_net)) = q.pop_front() {
                    if depth >= eff_depth {
                        continue;
                    }
                    pin_nets_buf.clear();
                    if (cur & PORT_TAG_BIT) != 0 {
                        let pid = (cur & NODE_ID_MASK) as usize;
                        let pdir = graph.port_dirs[pid];
                        if pdir == PIN_DIR_INPUT || pdir == PIN_DIR_INOUT {
                            pin_nets_buf.push((graph.port_nets[pid], PIN_NONE));
                        }
                    } else {
                        let iid = (cur & NODE_ID_MASK) as usize;
                        let ps = inst_pin_offs[iid] as usize;
                        let pe = inst_pin_offs[iid + 1] as usize;
                        for k in ps..pe {
                            let d = (inst_pin_drs[k] >> 4) & 0xF;
                            if d == PIN_DIR_OUTPUT || d == PIN_DIR_INOUT {
                                pin_nets_buf.push((inst_pin_nets[k], PIN_NONE));
                            }
                        }
                    }
                    for i in 0..pin_nets_buf.len() {
                        let net_id = pin_nets_buf[i].0;
                        if !check_net_allowed(
                            net_id,
                            &mut net_status_cache,
                            &mut skipped_clock_nets,
                            &mut skipped_high_fanout_nets,
                        ) {
                            continue;
                        }
                        let ls = net_ld_offs[net_id as usize] as usize;
                        let le = net_ld_offs[net_id as usize + 1] as usize;
                        for k in ls..le {
                            let n_tagged = net_ld_nodes[k];
                            if n_tagged == t_tagged || n_tagged == cur {
                                continue;
                            }
                            if !include_clock && (net_ld_drs[k] & 0xF) == 3 {
                                continue;
                            }
                            let n_pin_id = if (n_tagged & PORT_TAG_BIT) != 0 {
                                PIN_NONE
                            } else {
                                net_ld_pids[k]
                            };
                            let is_ep = is_boundary(n_tagged);
                            if (is_ep || is_multi_hop) && endpoint_allowed(n_tagged) {
                                record_line(
                                    1,
                                    t_tagged,
                                    orig_pin_id,
                                    n_tagged,
                                    n_pin_id,
                                    depth + 1,
                                    first_net,
                                );
                            }
                            if !is_ep
                                && depth + 1 < eff_depth
                                && visited.len() < max_visited_per_target
                                && visited.insert(n_tagged)
                            {
                                q.push_back((n_tagged, depth + 1, orig_pin_id, first_net));
                            }
                        }
                    }
                }
            }

            if want_fanin {
                visited.clear();
                visited.insert(t_tagged);
                q.clear();
                pin_nets_buf.clear();
                if (t_tagged & PORT_TAG_BIT) != 0 {
                    let pid = (t_tagged & NODE_ID_MASK) as usize;
                    let pdir = graph.port_dirs[pid];
                    if pdir == PIN_DIR_OUTPUT || pdir == PIN_DIR_INOUT {
                        pin_nets_buf.push((graph.port_nets[pid], PIN_NONE));
                    }
                } else {
                    let iid = (t_tagged & NODE_ID_MASK) as usize;
                    let ps = inst_pin_offs[iid] as usize;
                    let pe = inst_pin_offs[iid + 1] as usize;
                    for k in ps..pe {
                        let dr = inst_pin_drs[k];
                        let d = (dr >> 4) & 0xF;
                        if d == PIN_DIR_INPUT || d == PIN_DIR_INOUT {
                            if !include_clock && (dr & 0xF) == 3 {
                                skipped_clock_nets.insert(inst_pin_nets[k]);
                                continue;
                            }
                            pin_nets_buf.push((inst_pin_nets[k], inst_pin_nids[k]));
                        }
                    }
                }
                for i in 0..pin_nets_buf.len() {
                    let (net_id, t_pin_id) = pin_nets_buf[i];
                    if !check_net_allowed(
                        net_id,
                        &mut net_status_cache,
                        &mut skipped_clock_nets,
                        &mut skipped_high_fanout_nets,
                    ) {
                        continue;
                    }
                    let ds = net_drv_offs[net_id as usize] as usize;
                    let de = net_drv_offs[net_id as usize + 1] as usize;
                    for k in ds..de {
                        let p_tagged = net_drv_nodes[k];
                        if p_tagged == t_tagged {
                            continue;
                        }
                        let p_pin_id = if (p_tagged & PORT_TAG_BIT) != 0 {
                            PIN_NONE
                        } else {
                            net_drv_pids[k]
                        };
                        let is_stop = is_direct_1hop || is_boundary(p_tagged);
                        if (is_stop || is_multi_hop) && endpoint_allowed(p_tagged) {
                            record_line(0, p_tagged, p_pin_id, t_tagged, t_pin_id, 1, net_id);
                        }
                        if !is_stop
                            && eff_depth > 1
                            && visited.len() < max_visited_per_target
                            && visited.insert(p_tagged)
                        {
                            q.push_back((p_tagged, 1, t_pin_id, net_id));
                        }
                    }
                }

                while let Some((cur, depth, orig_pin_id, first_net)) = q.pop_front() {
                    if depth >= eff_depth {
                        continue;
                    }
                    pin_nets_buf.clear();
                    if (cur & PORT_TAG_BIT) != 0 {
                        let pid = (cur & NODE_ID_MASK) as usize;
                        let pdir = graph.port_dirs[pid];
                        if pdir == PIN_DIR_OUTPUT || pdir == PIN_DIR_INOUT {
                            pin_nets_buf.push((graph.port_nets[pid], PIN_NONE));
                        }
                    } else {
                        let iid = (cur & NODE_ID_MASK) as usize;
                        let ps = inst_pin_offs[iid] as usize;
                        let pe = inst_pin_offs[iid + 1] as usize;
                        for k in ps..pe {
                            let dr = inst_pin_drs[k];
                            let d = (dr >> 4) & 0xF;
                            if d == PIN_DIR_INPUT || d == PIN_DIR_INOUT {
                                if !include_clock && (dr & 0xF) == 3 {
                                    skipped_clock_nets.insert(inst_pin_nets[k]);
                                    continue;
                                }
                                pin_nets_buf.push((inst_pin_nets[k], PIN_NONE));
                            }
                        }
                    }
                    for i in 0..pin_nets_buf.len() {
                        let net_id = pin_nets_buf[i].0;
                        if !check_net_allowed(
                            net_id,
                            &mut net_status_cache,
                            &mut skipped_clock_nets,
                            &mut skipped_high_fanout_nets,
                        ) {
                            continue;
                        }
                        let ds = net_drv_offs[net_id as usize] as usize;
                        let de = net_drv_offs[net_id as usize + 1] as usize;
                        for k in ds..de {
                            let p_tagged = net_drv_nodes[k];
                            if p_tagged == t_tagged || p_tagged == cur {
                                continue;
                            }
                            let p_pin_id = if (p_tagged & PORT_TAG_BIT) != 0 {
                                PIN_NONE
                            } else {
                                net_drv_pids[k]
                            };
                            let is_ep = is_boundary(p_tagged);
                            if (is_ep || is_multi_hop) && endpoint_allowed(p_tagged) {
                                record_line(
                                    0,
                                    p_tagged,
                                    p_pin_id,
                                    t_tagged,
                                    orig_pin_id,
                                    depth + 1,
                                    first_net,
                                );
                            }
                            if !is_ep
                                && depth + 1 < eff_depth
                                && visited.len() < max_visited_per_target
                                && visited.insert(p_tagged)
                            {
                                q.push_back((p_tagged, depth + 1, orig_pin_id, first_net));
                            }
                        }
                    }
                }
            }
        }
        drop(q);
        drop(visited);
        drop(pin_nets_buf);
        drop(net_status_cache);

        let total_lines = line_records.len();
        let mut total_fanin = 0usize;
        let mut total_fanout = 0usize;
        let mut uniq_in: FxHashSet<u32> = FxHashSet::default();
        let mut uniq_out: FxHashSet<u32> = FxHashSet::default();
        let mut max_dist = 0.0f64;
        let mut sum_dist = 0.0f64;

        for (&(dir_u8, src_tagged, dst_tagged, _, _), val) in &line_records {
            if dir_u8 == 0 {
                total_fanin += 1;
                uniq_in.insert(src_tagged);
            } else {
                total_fanout += 1;
                uniq_out.insert(dst_tagged);
            }
            if val.distance_um > max_dist {
                max_dist = val.distance_um;
            }
            sum_dist += val.distance_um;
        }
        let avg_dist = if total_lines > 0 {
            round_n(sum_dist / (total_lines as f64), 100.0)
        } else {
            0.0
        };

        let pin_name = |pid: u32| -> &str {
            if pid == PIN_NONE {
                ""
            } else {
                graph.pin_names[pid as usize].as_str()
            }
        };
        let cmp_lines = |a: &CompactLine, b: &CompactLine| {
            b.distance_um
                .total_cmp(&a.distance_um)
                .then_with(|| a.hops.cmp(&b.hops))
                .then_with(|| node_name(a.src_tagged).cmp(node_name(b.src_tagged)))
                .then_with(|| node_name(a.dst_tagged).cmp(node_name(b.dst_tagged)))
                .then_with(|| a.dir_u8.cmp(&b.dir_u8))
                .then_with(|| pin_name(a.src_pin_id).cmp(pin_name(b.src_pin_id)))
                .then_with(|| pin_name(a.dst_pin_id).cmp(pin_name(b.dst_pin_id)))
        };

        let truncated = total_lines > eff_max_lines;
        let mut bundles: Vec<BundleOut> = Vec::new();

        struct TargetBucket {
            owner_tagged: u32,
            in_lines: Vec<CompactLine>,
            out_lines: Vec<CompactLine>,
            in_max_dist: f64,
            out_max_dist: f64,
        }

        let select_from_buckets = |mut buckets: Vec<TargetBucket>| -> Vec<CompactLine> {
            let mut assigned = vec![0usize; buckets.len()];
            let mut active: Vec<usize> = (0..buckets.len()).collect();
            let mut remaining_budget = eff_max_lines;
            while !active.is_empty() && remaining_budget > 0 {
                let rem_count = active.len();
                let fair_share = remaining_budget / rem_count;
                let mut next_active: Vec<usize> = Vec::with_capacity(rem_count);
                let mut any_satisfied = false;
                for &idx in &active {
                    let tlen = buckets[idx].in_lines.len() + buckets[idx].out_lines.len();
                    if tlen <= fair_share {
                        assigned[idx] = tlen;
                        remaining_budget -= tlen;
                        any_satisfied = true;
                    } else {
                        next_active.push(idx);
                    }
                }
                if any_satisfied {
                    active = next_active;
                } else {
                    let base = remaining_budget / rem_count;
                    let extra = remaining_budget % rem_count;
                    active.sort_unstable_by(|&a, &b| {
                        let ba = &buckets[a];
                        let bb = &buckets[b];
                        let ma = ba.in_max_dist.max(ba.out_max_dist);
                        let mb = bb.in_max_dist.max(bb.out_max_dist);
                        mb.total_cmp(&ma)
                            .then_with(|| node_name(ba.owner_tagged).cmp(node_name(bb.owner_tagged)))
                            .then_with(|| {
                                ((ba.owner_tagged & PORT_TAG_BIT) != 0)
                                    .cmp(&((bb.owner_tagged & PORT_TAG_BIT) != 0))
                            })
                    });
                    for (pos, &idx) in active.iter().enumerate() {
                        assigned[idx] = base + usize::from(pos < extra);
                    }
                    break;
                }
            }

            let take_top_k = |vec: &mut Vec<CompactLine>, k: usize, out: &mut Vec<CompactLine>| {
                if k == 0 || vec.is_empty() {
                    return;
                }
                if k < vec.len() {
                    vec.select_nth_unstable_by(k, cmp_lines);
                    vec.truncate(k);
                }
                out.append(vec);
            };

            let mut picked: Vec<CompactLine> = Vec::with_capacity(eff_max_lines);
            for (idx, b) in buckets.iter_mut().enumerate() {
                let q_lim = assigned[idx];
                if q_lim == 0 {
                    continue;
                }
                let tlen = b.in_lines.len() + b.out_lines.len();
                if q_lim >= tlen {
                    picked.append(&mut b.in_lines);
                    picked.append(&mut b.out_lines);
                } else if b.in_lines.is_empty() {
                    take_top_k(&mut b.out_lines, q_lim, &mut picked);
                } else if b.out_lines.is_empty() {
                    take_top_k(&mut b.in_lines, q_lim, &mut picked);
                } else {
                    let half = q_lim / 2;
                    let (q_in, q_out) = if b.in_lines.len() <= half {
                        let qi = b.in_lines.len();
                        (qi, q_lim - qi)
                    } else if b.out_lines.len() <= half {
                        let qo = b.out_lines.len();
                        (q_lim - qo, qo)
                    } else {
                        let rem = q_lim - 2 * half;
                        let qi = half + usize::from(rem == 1 && b.in_max_dist > b.out_max_dist);
                        (qi, q_lim - qi)
                    };
                    take_top_k(&mut b.in_lines, q_in, &mut picked);
                    take_top_k(&mut b.out_lines, q_out, &mut picked);
                }
            }
            picked.sort_unstable_by(cmp_lines);
            picked
        };

        let shown_compact: Vec<CompactLine> = if !bundle_by_module && truncated {
            let mut bucket_map: FxHashMap<u32, usize> = FxHashMap::default();
            let mut buckets: Vec<TargetBucket> = Vec::new();
            for ((dir_u8, src_tagged, dst_tagged, src_pin_id, dst_pin_id), val) in line_records {
                let ln = CompactLine {
                    dir_u8,
                    src_tagged,
                    dst_tagged,
                    src_pin_id,
                    dst_pin_id,
                    hops: val.hops,
                    net_id: val.net_id,
                    weight: val.weight,
                    distance_um: val.distance_um,
                };
                let owner_tagged = if dir_u8 == 0 { dst_tagged } else { src_tagged };
                let b_idx = if let Some(&idx) = bucket_map.get(&owner_tagged) {
                    idx
                } else {
                    let idx = buckets.len();
                    bucket_map.insert(owner_tagged, idx);
                    buckets.push(TargetBucket {
                        owner_tagged,
                        in_lines: Vec::new(),
                        out_lines: Vec::new(),
                        in_max_dist: -1.0,
                        out_max_dist: -1.0,
                    });
                    idx
                };
                let b = &mut buckets[b_idx];
                if dir_u8 == 0 {
                    if ln.distance_um > b.in_max_dist {
                        b.in_max_dist = ln.distance_um;
                    }
                    b.in_lines.push(ln);
                } else {
                    if ln.distance_um > b.out_max_dist {
                        b.out_max_dist = ln.distance_um;
                    }
                    b.out_lines.push(ln);
                }
            }
            select_from_buckets(buckets)
        } else {
            let mut all_lines: Vec<CompactLine> = line_records
                .into_iter()
                .map(
                    |((dir_u8, src_tagged, dst_tagged, src_pin_id, dst_pin_id), val)| CompactLine {
                        dir_u8,
                        src_tagged,
                        dst_tagged,
                        src_pin_id,
                        dst_pin_id,
                        hops: val.hops,
                        net_id: val.net_id,
                        weight: val.weight,
                        distance_um: val.distance_um,
                    },
                )
                .collect();

            if bundle_by_module && !all_lines.is_empty() {
                all_lines.sort_unstable_by(cmp_lines);
                struct BAcc {
                    dir_u8: u8,
                    target_tagged: u32,
                    group_name: String,
                    tx_sum: f64,
                    ty_sum: f64,
                    ex_sum: f64,
                    ey_sum: f64,
                    dist_sum: f64,
                    max_dist: f64,
                    count: u32,
                    sample_nets: Vec<u32>,
                }
                let mut grp: FxHashMap<(u8, u32, String), BAcc> = FxHashMap::default();
                for ln in &all_lines {
                    let is_in = ln.dir_u8 == 0;
                    let target_tagged = if is_in { ln.dst_tagged } else { ln.src_tagged };
                    let ep_tagged = if is_in { ln.src_tagged } else { ln.dst_tagged };
                    let ep_kind = get_fly_kind(ep_tagged);
                    let mod_key = module_group_key(node_name(ep_tagged), ep_kind);
                    let (sx0, sy0) = get_coord(ln.src_tagged).unwrap_or((0.0, 0.0));
                    let (dx0, dy0) = get_coord(ln.dst_tagged).unwrap_or((0.0, 0.0));
                    let (sdx, sdy) = get_pin_offset(ln.src_tagged, ln.src_pin_id);
                    let (ddx, ddy) = get_pin_offset(ln.dst_tagged, ln.dst_pin_id);
                    let sx = round_n(sx0, 1000.0) + round_n(sdx, 1000.0);
                    let sy = round_n(sy0, 1000.0) + round_n(sdy, 1000.0);
                    let dx = round_n(dx0, 1000.0) + round_n(ddx, 1000.0);
                    let dy = round_n(dy0, 1000.0) + round_n(ddy, 1000.0);
                    let (tx, ty, ex, ey) = if is_in {
                        (dx, dy, sx, sy)
                    } else {
                        (sx, sy, dx, dy)
                    };
                    let bkey = (ln.dir_u8, target_tagged, mod_key.clone());
                    if let Some(rec) = grp.get_mut(&bkey) {
                        rec.tx_sum += tx;
                        rec.ty_sum += ty;
                        rec.ex_sum += ex;
                        rec.ey_sum += ey;
                        rec.dist_sum += ln.distance_um;
                        if ln.distance_um > rec.max_dist {
                            rec.max_dist = ln.distance_um;
                        }
                        rec.count += 1;
                        if rec.sample_nets.len() < 4 && !rec.sample_nets.contains(&ln.net_id) {
                            rec.sample_nets.push(ln.net_id);
                        }
                    } else {
                        grp.insert(
                            bkey,
                            BAcc {
                                dir_u8: ln.dir_u8,
                                target_tagged,
                                group_name: mod_key,
                                tx_sum: tx,
                                ty_sum: ty,
                                ex_sum: ex,
                                ey_sum: ey,
                                dist_sum: ln.distance_um,
                                max_dist: ln.distance_um,
                                count: 1,
                                sample_nets: vec![ln.net_id],
                            },
                        );
                    }
                }
                bundles.reserve(grp.len());
                for rec in grp.into_values() {
                    let c = rec.count as f64;
                    let is_in = rec.dir_u8 == 0;
                    let tx = round_n(rec.tx_sum / c, 1000.0);
                    let ty = round_n(rec.ty_sum / c, 1000.0);
                    let ex = round_n(rec.ex_sum / c, 1000.0);
                    let ey = round_n(rec.ey_sum / c, 1000.0);
                    bundles.push(BundleOut {
                        dir_u8: rec.dir_u8,
                        target_name: node_name(rec.target_tagged).to_string(),
                        group_name: rec.group_name,
                        src_x_um: if is_in { ex } else { tx },
                        src_y_um: if is_in { ey } else { ty },
                        dst_x_um: if is_in { tx } else { ex },
                        dst_y_um: if is_in { ty } else { ey },
                        count: rec.count,
                        avg_distance_um: round_n(rec.dist_sum / c, 100.0),
                        max_distance_um: round_n(rec.max_dist, 100.0),
                        sample_nets: rec
                            .sample_nets
                            .into_iter()
                            .map(|nid| graph.net_name_str(nid as usize).to_owned())
                            .collect(),
                    });
                }
                bundles.sort_unstable_by(|a, b| {
                    b.count
                        .cmp(&a.count)
                        .then_with(|| b.avg_distance_um.total_cmp(&a.avg_distance_um))
                        .then_with(|| a.group_name.cmp(&b.group_name))
                        .then_with(|| a.target_name.cmp(&b.target_name))
                        .then_with(|| a.dir_u8.cmp(&b.dir_u8))
                });
            }

            if truncated {
                let mut bucket_map: FxHashMap<u32, usize> = FxHashMap::default();
                let mut buckets: Vec<TargetBucket> = Vec::new();
                for ln in all_lines {
                    let owner_tagged = if ln.dir_u8 == 0 {
                        ln.dst_tagged
                    } else {
                        ln.src_tagged
                    };
                    let b_idx = if let Some(&idx) = bucket_map.get(&owner_tagged) {
                        idx
                    } else {
                        let idx = buckets.len();
                        bucket_map.insert(owner_tagged, idx);
                        buckets.push(TargetBucket {
                            owner_tagged,
                            in_lines: Vec::new(),
                            out_lines: Vec::new(),
                            in_max_dist: -1.0,
                            out_max_dist: -1.0,
                        });
                        idx
                    };
                    let b = &mut buckets[b_idx];
                    if ln.dir_u8 == 0 {
                        if ln.distance_um > b.in_max_dist {
                            b.in_max_dist = ln.distance_um;
                        }
                        b.in_lines.push(ln);
                    } else {
                        if ln.distance_um > b.out_max_dist {
                            b.out_max_dist = ln.distance_um;
                        }
                        b.out_lines.push(ln);
                    }
                }
                select_from_buckets(buckets)
            } else {
                if !bundle_by_module {
                    all_lines.sort_unstable_by(cmp_lines);
                }
                all_lines
            }
        };

        let mut shown_lines: Vec<ShownLineOut> = Vec::with_capacity(shown_compact.len());
        for ln in shown_compact {
            let (sx0, sy0) = get_coord(ln.src_tagged).unwrap_or((0.0, 0.0));
            let (dx0, dy0) = get_coord(ln.dst_tagged).unwrap_or((0.0, 0.0));
            let (sdx, sdy) = get_pin_offset(ln.src_tagged, ln.src_pin_id);
            let (ddx, ddy) = get_pin_offset(ln.dst_tagged, ln.dst_pin_id);
            shown_lines.push(ShownLineOut {
                dir_u8: ln.dir_u8,
                src_tagged: ln.src_tagged,
                dst_tagged: ln.dst_tagged,
                src_pin_id: ln.src_pin_id,
                dst_pin_id: ln.dst_pin_id,
                src_kind: get_fly_kind(ln.src_tagged),
                dst_kind: get_fly_kind(ln.dst_tagged),
                src_x: round_n(sx0, 1000.0),
                src_y: round_n(sy0, 1000.0),
                src_dx: round_n(sdx, 1000.0),
                src_dy: round_n(sdy, 1000.0),
                dst_x: round_n(dx0, 1000.0),
                dst_y: round_n(dy0, 1000.0),
                dst_dx: round_n(ddx, 1000.0),
                dst_dy: round_n(ddy, 1000.0),
                hops: ln.hops,
                net_id: ln.net_id,
                distance_um: ln.distance_um,
                weight: ln.weight,
            });
        }

        let query_ms = round_n(t0.elapsed().as_secs_f64() * 1000.0, 100.0);
        FlylineResult {
            eff_depth,
            eff_max_fanout,
            resolved_targets,
            missing_targets,
            shown_lines,
            bundles,
            total_fanin,
            total_fanout,
            total_lines,
            truncated,
            skipped_high_fanout_nets: skipped_high_fanout_nets.len(),
            skipped_clock_nets: skipped_clock_nets.len(),
            unique_fanin_endpoints: uniq_in.len(),
            unique_fanout_endpoints: uniq_out.len(),
            max_distance_um: round_n(max_dist, 100.0),
            avg_distance_um: avg_dist,
            query_ms,
        }
    });

    let out = PyDict::new(py);
    out.set_item("mode", mode)?;
    out.set_item("direction", direction)?;
    out.set_item("max_depth", result.eff_depth)?;
    out.set_item("max_fanout", result.eff_max_fanout)?;

    let py_targets = PyList::empty(py);
    for rt in &result.resolved_targets {
        let d = PyDict::new(py);
        d.set_item("name", &rt.name)?;
        d.set_item("kind", rt.kind)?;
        d.set_item("x_um", rt.x_um)?;
        d.set_item("y_um", rt.y_um)?;
        py_targets.append(d)?;
    }
    out.set_item("resolved_targets", py_targets)?;
    out.set_item("missing_targets", result.missing_targets)?;

    let py_lines = PyList::empty(py);
    for ln in &result.shown_lines {
        let d = PyDict::new(py);
        let src_name = if (ln.src_tagged & PORT_TAG_BIT) != 0 {
            graph.port_names[(ln.src_tagged & NODE_ID_MASK) as usize].as_str()
        } else {
            graph.inst_name_str((ln.src_tagged & NODE_ID_MASK) as usize)
        };
        let dst_name = if (ln.dst_tagged & PORT_TAG_BIT) != 0 {
            graph.port_names[(ln.dst_tagged & NODE_ID_MASK) as usize].as_str()
        } else {
            graph.inst_name_str((ln.dst_tagged & NODE_ID_MASK) as usize)
        };
        let src_pin = if ln.src_pin_id == PIN_NONE {
            ""
        } else {
            graph.pin_names[ln.src_pin_id as usize].as_str()
        };
        let dst_pin = if ln.dst_pin_id == PIN_NONE {
            ""
        } else {
            graph.pin_names[ln.dst_pin_id as usize].as_str()
        };
        d.set_item(
            "direction",
            if ln.dir_u8 == 0 { "fanin" } else { "fanout" },
        )?;
        d.set_item("src_name", src_name)?;
        d.set_item("src_kind", fly_kind_str(ln.src_kind))?;
        d.set_item("src_x_um", ln.src_x)?;
        d.set_item("src_y_um", ln.src_y)?;
        d.set_item("src_pin", src_pin)?;
        d.set_item("src_pin_dx_um", ln.src_dx)?;
        d.set_item("src_pin_dy_um", ln.src_dy)?;
        d.set_item("dst_name", dst_name)?;
        d.set_item("dst_kind", fly_kind_str(ln.dst_kind))?;
        d.set_item("dst_x_um", ln.dst_x)?;
        d.set_item("dst_y_um", ln.dst_y)?;
        d.set_item("dst_pin", dst_pin)?;
        d.set_item("dst_pin_dx_um", ln.dst_dx)?;
        d.set_item("dst_pin_dy_um", ln.dst_dy)?;
        d.set_item("hops", ln.hops)?;
        d.set_item("net_name", graph.net_name_str(ln.net_id as usize))?;
        d.set_item("distance_um", ln.distance_um)?;
        d.set_item("weight", ln.weight)?;
        py_lines.append(d)?;
    }
    out.set_item("lines", py_lines)?;

    let py_bundles = PyList::empty(py);
    for b in &result.bundles {
        let d = PyDict::new(py);
        d.set_item(
            "direction",
            if b.dir_u8 == 0 { "fanin" } else { "fanout" },
        )?;
        d.set_item("target_name", &b.target_name)?;
        d.set_item("group_name", &b.group_name)?;
        d.set_item("src_x_um", b.src_x_um)?;
        d.set_item("src_y_um", b.src_y_um)?;
        d.set_item("dst_x_um", b.dst_x_um)?;
        d.set_item("dst_y_um", b.dst_y_um)?;
        d.set_item("count", b.count)?;
        d.set_item("avg_distance_um", b.avg_distance_um)?;
        d.set_item("max_distance_um", b.max_distance_um)?;
        d.set_item("sample_nets", &b.sample_nets)?;
        py_bundles.append(d)?;
    }
    out.set_item("bundles", py_bundles)?;

    let stats = PyDict::new(py);
    stats.set_item("total_fanin", result.total_fanin)?;
    stats.set_item("total_fanout", result.total_fanout)?;
    stats.set_item("shown_lines", result.shown_lines.len())?;
    stats.set_item("total_lines", result.total_lines)?;
    stats.set_item("truncated", result.truncated)?;
    stats.set_item("skipped_high_fanout_nets", result.skipped_high_fanout_nets)?;
    stats.set_item("skipped_clock_nets", result.skipped_clock_nets)?;
    stats.set_item("unique_fanin_endpoints", result.unique_fanin_endpoints)?;
    stats.set_item("unique_fanout_endpoints", result.unique_fanout_endpoints)?;
    stats.set_item("max_distance_um", result.max_distance_um)?;
    stats.set_item("avg_distance_um", result.avg_distance_um)?;
    stats.set_item("query_ms", result.query_ms)?;
    out.set_item("stats", stats)?;

    Ok(out.unbind())
}
