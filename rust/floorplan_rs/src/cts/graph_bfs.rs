use pyo3::prelude::*;
use pyo3::types::{PyDict, PyList, PyTuple};
use pyo3::IntoPyObjectExt;
use rustc_hash::{FxHashMap, FxHashSet};
use std::collections::{HashMap, VecDeque};

use crate::util::round_even;

use super::classify::{
    infer_role_from_master, is_clk_cell_master, is_divider_ff_master, is_latch_master,
    is_macro_clk_pin, is_pll_macro, is_scan_clock_leaf, norm_inst_key,
};
use super::pin_spatial::{resolve_pin_world_xy_rs, LefMasterPinIn, LefMasterPinInfo, NetSegEpIdx};

type ClockNetIn = (
    String,
    Vec<(String, String)>,
    Vec<(String, f64, f64, f64, f64)>,
    bool,
    bool,
);
type ClockSpecIn = (String, Vec<String>, String, bool, String, Option<f64>);

#[allow(clippy::too_many_arguments)]
#[pyfunction]
#[pyo3(signature = (
    clock_nets,
    inst_info,
    macro_names,
    macro_size_map,
    pin_map,
    lef_out_pins_by_master,
    lef_pin_lookup_in,
    parsed_specs,
    routing_mode,
    resolved_policy
))]
pub fn extract_cts_graph_rs<'py>(
    py: Python<'py>,
    clock_nets: Vec<ClockNetIn>,
    inst_info: HashMap<String, (f64, f64, String, String)>,
    macro_names: Vec<String>,
    macro_size_map: HashMap<String, (f64, f64)>,
    pin_map: HashMap<String, (f64, f64)>,
    lef_out_pins_by_master: HashMap<String, Vec<String>>,
    lef_pin_lookup_in: HashMap<String, LefMasterPinIn>,
    parsed_specs: Vec<ClockSpecIn>,
    routing_mode: &str,
    resolved_policy: &str,
) -> PyResult<Py<PyDict>> {
    let rmode = routing_mode.to_string();
    let policy = resolved_policy.to_string();

    type OutNode = (i64, i64, String, f64, f64, i64, String, i64, String, i64);
    type OutSink = (i64, String, f64, f64, i64, bool, bool, String, String, String, i64);
    type OutRoute = (String, String, f64, f64, f64, f64, i64, bool, bool, bool, bool, i64, i64);
    type OutClockRoot = (String, String, f64, f64);
    type OutClockMeta = (String, String, Vec<String>, bool, String, Option<f64>, String, bool);
    type OutUnmatched = (
        String,
        String,
        String,
        bool,
        f64,
        f64,
        Option<(f64, f64, f64, f64)>,
        Vec<String>,
        usize,
        usize,
        usize,
        usize,
        usize,
        f64,
        Vec<String>,
        String,
    );

    struct GraphOut {
        clock_roots: Vec<OutClockRoot>,
        clock_meta: Vec<OutClockMeta>,
        nodes: Vec<OutNode>,
        sinks: Vec<OutSink>,
        routes: Vec<OutRoute>,
        unmatched_clock_nets: Vec<OutUnmatched>,
        unmatched_routes: Vec<OutRoute>,
        next_node_id: i64,
        clk_nodes_by_inst: Vec<(String, Vec<(String, i64, i64)>)>,
        leaf_clk_cells_by_inst: Vec<(String, Vec<(String, i64, i64, f64, f64, String)>)>,
        root_port_nodes: Vec<(String, String, i64)>,
        inst_to_node_id: Vec<(String, String, i64)>,
        seen_clk_sink_pins: Vec<(String, String, String)>,
    }

    let res = py.allow_threads(|| -> GraphOut {
        let inst_info_fx: FxHashMap<String, (f64, f64, String, String)> =
            inst_info.into_iter().collect();
        let macro_size_fx: FxHashMap<String, (f64, f64)> = macro_size_map.into_iter().collect();
        let pin_map_fx: FxHashMap<String, (f64, f64)> = pin_map.into_iter().collect();

        let mut macro_exact: FxHashSet<String> = FxHashSet::default();
        let mut macro_norm: FxHashMap<String, String> = FxHashMap::default();
        for mn in macro_names {
            let nk = norm_inst_key(&mn);
            macro_norm.entry(nk).or_insert_with(|| mn.clone());
            macro_exact.insert(mn);
        }

        let resolve_macro = |inst: &str| -> Option<&str> {
            if let Some(exact) = macro_exact.get(inst) {
                return Some(exact.as_str());
            }
            macro_norm.get(&norm_inst_key(inst)).map(|s| s.as_str())
        };

        let lef_outs_fx: FxHashMap<String, FxHashSet<String>> = lef_out_pins_by_master
            .into_iter()
            .map(|(k, v)| (k, v.into_iter().map(|p| p.to_ascii_uppercase()).collect()))
            .collect();

        let lef_pin_lookup: FxHashMap<String, LefMasterPinInfo> = lef_pin_lookup_in
            .into_iter()
            .map(|(m, (w, h, pvec, outs, ins))| {
                let mut pmap = FxHashMap::default();
                for (pu, ov, shs) in pvec {
                    pmap.insert(pu, (ov, shs));
                }
                (
                    m,
                    LefMasterPinInfo {
                        width: w,
                        height: h,
                        pins_by_up: pmap,
                        out_pins_up: outs,
                        clk_in_pins_up: ins,
                    },
                )
            })
            .collect();

        let is_out_pin_std = |p_up: &str| -> bool {
            matches!(
                p_up,
                "Y" | "Y1"
                    | "Z"
                    | "Z1"
                    | "ZN"
                    | "ZN1"
                    | "X"
                    | "X1"
                    | "Q"
                    | "QN"
                    | "GCLK"
                    | "GCK"
                    | "ECK"
                    | "OUT"
                    | "O"
                    | "O1"
                    | "CLKOUT"
                    | "CKOUT"
                    | "CLK_OUT"
                    | "CGOUT"
                    | "GOUT"
                    | "CLK_O"
                    | "CO"
            )
        };
        let is_macro_out_pin = |p_up: &str| -> bool {
            matches!(
                p_up,
                "CLKOUT" | "CKOUT" | "CLK_OUT" | "GCLK_OUT" | "OUT" | "CLK_O"
            )
        };
        fn is_clk_in_pin(p_up: &str) -> bool {
            matches!(
                p_up,
                "CP" | "CK" | "CLK" | "CLKA" | "CLKB" | "CLKW" | "CLKR" | "GCLK" | "A" | "I" | "IN"
            )
        }
        let is_likely_in_pin = |p_up: &str| -> bool {
            matches!(
                p_up,
                "CP" | "CK"
                    | "CLK"
                    | "CLKA"
                    | "CLKB"
                    | "CLKW"
                    | "CLKR"
                    | "A"
                    | "A0"
                    | "A1"
                    | "A2"
                    | "B"
                    | "B0"
                    | "B1"
                    | "B2"
                    | "I"
                    | "I0"
                    | "I1"
                    | "I2"
                    | "IN"
                    | "IN0"
                    | "IN1"
                    | "D"
                    | "D0"
                    | "D1"
                    | "E"
                    | "EN"
                    | "SE"
                    | "TE"
                    | "S"
                    | "S0"
                    | "S1"
                    | "CLKIN"
                    | "CKIN"
                    | "CLK_IN"
                    | "REFCLK"
                    | "REF_CLK"
            )
        };

        let mut spec_src_pairs: FxHashSet<(String, String)> = FxHashSet::default();
        let mut spec_src_pairs_ci: FxHashSet<(String, String)> = FxHashSet::default();
        for sp in &parsed_specs {
            for raw_tok in &sp.1 {
                let norm_tok = norm_inst_key(raw_tok);
                if let Some(sl) = norm_tok.rfind('/') {
                    let si = &norm_tok[..sl];
                    let spn = &norm_tok[sl + 1..];
                    if !si.is_empty() && !spn.is_empty() {
                        let pup = spn.to_ascii_uppercase();
                        spec_src_pairs.insert((si.to_string(), pup.clone()));
                        spec_src_pairs_ci.insert((si.to_ascii_lowercase(), pup));
                    }
                }
            }
        }

        let is_intrinsic_driver = |inst: &str, pin: &str| -> bool {
            let pup = pin.to_ascii_uppercase();
            let master = inst_info_fx
                .get(inst)
                .map(|r| r.2.as_str())
                .unwrap_or("");
            if let Some(lo) = lef_outs_fx.get(master) {
                return lo.contains(&pup);
            }
            if resolve_macro(inst).is_some() {
                return is_macro_out_pin(&pup);
            }
            is_out_pin_std(&pup)
        };

        let is_spec_driver_cand = |inst: &str, pin: &str, has_other_intrinsic: bool| -> bool {
            let pup = pin.to_ascii_uppercase();
            let ni = norm_inst_key(inst);
            if !spec_src_pairs.contains(&(ni.clone(), pup.clone()))
                && !spec_src_pairs_ci.contains(&(ni.to_ascii_lowercase(), pup.clone()))
            {
                return false;
            }
            let master = inst_info_fx
                .get(inst)
                .map(|r| r.2.as_str())
                .unwrap_or("");
            if let Some(lo) = lef_outs_fx.get(master) {
                return lo.contains(&pup);
            }
            if has_other_intrinsic && !is_intrinsic_driver(inst, pin) {
                if is_likely_in_pin(&pup) || is_macro_clk_pin(pin) {
                    return false;
                }
            }
            true
        };

        let is_driver_pin = |inst: &str, pin: &str| -> bool {
            if is_intrinsic_driver(inst, pin) {
                return true;
            }
            if !spec_src_pairs.is_empty() {
                return is_spec_driver_cand(inst, pin, false);
            }
            false
        };

        let n_nets = clock_nets.len();
        let mut driver_to_nets: FxHashMap<String, Vec<usize>> = FxHashMap::default();
        let mut net_driver: Vec<(String, bool)> = Vec::with_capacity(n_nets);
        let mut net_driver_pin: Vec<String> = Vec::with_capacity(n_nets);
        let mut net_loads: Vec<Vec<(String, String)>> = Vec::with_capacity(n_nets);
        let mut root_nets: Vec<(String, usize)> = Vec::new();

        for (idx, (_nname, conns, _segs, _ndr, _sh)) in clock_nets.iter().enumerate() {
            let mut drv_name = String::new();
            let mut drv_pin = String::new();
            let mut drv_is_port = false;
            let mut loads: Vec<(String, String)> = Vec::new();
            let mut spec_drv_idx: Option<usize> = None;

            if !spec_src_pairs.is_empty() {
                let intrinsic_indices: Vec<usize> = conns
                    .iter()
                    .enumerate()
                    .filter(|(_, (ci, cp))| ci == "PIN" || is_intrinsic_driver(ci, cp))
                    .map(|(i, _)| i)
                    .collect();
                for (ci, (inst, pin)) in conns.iter().enumerate() {
                    if inst == "PIN" {
                        continue;
                    }
                    let has_other = intrinsic_indices.iter().any(|&oi| oi != ci);
                    if is_spec_driver_cand(inst, pin, has_other) {
                        spec_drv_idx = Some(ci);
                        break;
                    }
                }
            }

            if let Some(sdi) = spec_drv_idx {
                drv_name = conns[sdi].0.clone();
                drv_pin = conns[sdi].1.clone();
                for (ci, c) in conns.iter().enumerate() {
                    if ci != sdi {
                        loads.push(c.clone());
                    }
                }
            } else {
                for (inst, pin) in conns {
                    if inst == "PIN" {
                        if drv_name.is_empty() {
                            drv_name = pin.clone();
                            drv_is_port = true;
                        } else {
                            loads.push((inst.clone(), pin.clone()));
                        }
                    } else if drv_name.is_empty() && is_driver_pin(inst, pin) {
                        drv_name = inst.clone();
                        drv_pin = pin.clone();
                    } else {
                        loads.push((inst.clone(), pin.clone()));
                    }
                }
                if drv_name.is_empty() && !conns.is_empty() {
                    let mut pick_i = 0usize;
                    for (ci, (c_inst, c_pin)) in conns.iter().enumerate() {
                        if c_inst != "PIN"
                            && resolve_macro(c_inst).is_none()
                            && !is_macro_clk_pin(c_pin)
                        {
                            pick_i = ci;
                            break;
                        }
                    }
                    drv_name = conns[pick_i].0.clone();
                    drv_pin = conns[pick_i].1.clone();
                    loads.clear();
                    for (ci, c) in conns.iter().enumerate() {
                        if ci != pick_i {
                            loads.push(c.clone());
                        }
                    }
                }
            }
            if drv_is_port {
                root_nets.push((drv_name.clone(), idx));
            } else if !drv_name.is_empty() {
                driver_to_nets.entry(drv_name.clone()).or_default().push(idx);
            }
            net_driver.push((drv_name, drv_is_port));
            net_driver_pin.push(drv_pin);
            net_loads.push(loads);
        }

        // Match clock_specs onto DEF clock nets
        let mut master_specs_by_net: FxHashMap<usize, Vec<usize>> = FxHashMap::default();
        let mut gen_specs_by_net: FxHashMap<usize, Vec<usize>> = FxHashMap::default();
        let mut master_net_order: Vec<usize> = Vec::new();
        if !parsed_specs.is_empty() {
            let mut port_to_nets: FxHashMap<String, Vec<usize>> = FxHashMap::default();
            let mut port_ci_to_exact: FxHashMap<String, FxHashMap<String, Vec<usize>>> =
                FxHashMap::default();
            let mut drv_pin_to_nets: FxHashMap<(String, String), Vec<usize>> = FxHashMap::default();
            let mut drv_pin_ci_to_exact: FxHashMap<(String, String), FxHashMap<String, Vec<usize>>> =
                FxHashMap::default();
            let mut drv_inst_to_nets: FxHashMap<String, Vec<usize>> = FxHashMap::default();
            let mut drv_inst_ci_to_exact: FxHashMap<String, FxHashMap<String, Vec<usize>>> =
                FxHashMap::default();
            let mut load_pin_set: FxHashSet<(String, String)> = FxHashSet::default();
            let mut load_pin_ci_to_insts: FxHashMap<(String, String), FxHashSet<String>> =
                FxHashMap::default();
            let mut net_name_to_idx: FxHashMap<String, usize> = FxHashMap::default();

            for idx in 0..n_nets {
                net_name_to_idx.insert(norm_inst_key(&clock_nets[idx].0), idx);
                let (ref dname, dis_port) = net_driver[idx];
                let dpin = &net_driver_pin[idx];
                if dis_port && !dname.is_empty() {
                    let pn = norm_inst_key(dname);
                    port_to_nets.entry(pn.clone()).or_default().push(idx);
                    port_ci_to_exact
                        .entry(pn.to_ascii_lowercase())
                        .or_default()
                        .entry(pn)
                        .or_default()
                        .push(idx);
                } else if !dname.is_empty() {
                    let dn = norm_inst_key(dname);
                    drv_inst_to_nets.entry(dn.clone()).or_default().push(idx);
                    drv_inst_ci_to_exact
                        .entry(dn.to_ascii_lowercase())
                        .or_default()
                        .entry(dn.clone())
                        .or_default()
                        .push(idx);
                    if !dpin.is_empty() {
                        let pup = dpin.to_ascii_uppercase();
                        drv_pin_to_nets
                            .entry((dn.clone(), pup.clone()))
                            .or_default()
                            .push(idx);
                        drv_pin_ci_to_exact
                            .entry((dn.to_ascii_lowercase(), pup))
                            .or_default()
                            .entry(dn)
                            .or_default()
                            .push(idx);
                    }
                }
                for (l_inst, l_pin) in &net_loads[idx] {
                    if l_inst == "PIN" {
                        continue;
                    }
                    let ln = norm_inst_key(l_inst);
                    let lpup = l_pin.to_ascii_uppercase();
                    load_pin_set.insert((ln.clone(), lpup.clone()));
                    load_pin_ci_to_insts
                        .entry((ln.to_ascii_lowercase(), lpup))
                        .or_default()
                        .insert(ln);
                }
            }

            let ci_unique = |b: Option<&FxHashMap<String, Vec<usize>>>| -> Vec<usize> {
                match b {
                    Some(m) if m.len() == 1 => m.values().next().cloned().unwrap_or_default(),
                    _ => Vec::new(),
                }
            };

            let match_single_source = |raw_tok: &str| -> Vec<usize> {
                let norm_full = norm_inst_key(raw_tok);
                if norm_full.is_empty() {
                    return Vec::new();
                }
                if let Some(sl) = norm_full.rfind('/') {
                    let s_inst = &norm_full[..sl];
                    let pup = norm_full[sl + 1..].to_ascii_uppercase();
                    if let Some(hits) = drv_pin_to_nets.get(&(s_inst.to_string(), pup.clone())) {
                        return hits.clone();
                    }
                    let ci_hits = ci_unique(
                        drv_pin_ci_to_exact.get(&(s_inst.to_ascii_lowercase(), pup.clone())),
                    );
                    if !ci_hits.is_empty() {
                        return ci_hits;
                    }
                    if load_pin_set.contains(&(s_inst.to_string(), pup.clone())) {
                        if let Some(oh) = drv_inst_to_nets.get(s_inst) {
                            return oh.clone();
                        }
                    }
                    if let Some(ci_l) =
                        load_pin_ci_to_insts.get(&(s_inst.to_ascii_lowercase(), pup))
                    {
                        if ci_l.len() == 1 {
                            let only_i = ci_l.iter().next().unwrap();
                            if let Some(oh) = drv_inst_to_nets.get(only_i) {
                                return oh.clone();
                            }
                        }
                    }
                    let inst_hits = drv_inst_to_nets.get(s_inst).cloned().unwrap_or_else(|| {
                        ci_unique(drv_inst_ci_to_exact.get(&s_inst.to_ascii_lowercase()))
                    });
                    if inst_hits.len() == 1 {
                        return inst_hits;
                    }
                    if let Some(&ni) = net_name_to_idx.get(&norm_full) {
                        return vec![ni];
                    }
                    return Vec::new();
                }
                let p_hits = port_to_nets.get(&norm_full).cloned().unwrap_or_else(|| {
                    ci_unique(port_ci_to_exact.get(&norm_full.to_ascii_lowercase()))
                });
                if !p_hits.is_empty() {
                    return p_hits;
                }
                let i_hits = drv_inst_to_nets
                    .get(&norm_full)
                    .cloned()
                    .unwrap_or_else(|| {
                        ci_unique(drv_inst_ci_to_exact.get(&norm_full.to_ascii_lowercase()))
                    });
                if i_hits.len() == 1 {
                    return i_hits;
                }
                if let Some(&ni) = net_name_to_idx.get(&norm_full) {
                    return vec![ni];
                }
                Vec::new()
            };

            let mut ordered_spec_idxs: Vec<usize> = (0..parsed_specs.len()).collect();
            ordered_spec_idxs.sort_by_key(|&si| {
                let leaf = parsed_specs[si]
                    .0
                    .rsplit('/')
                    .next()
                    .unwrap_or(parsed_specs[si].0.as_str());
                if is_scan_clock_leaf(leaf) { 1u8 } else { 0u8 }
            });
            for si in ordered_spec_idxs {
                let sp = &parsed_specs[si];
                let mut matched = Vec::new();
                let mut seen_m: FxHashSet<usize> = FxHashSet::default();
                for tok in &sp.1 {
                    for mi in match_single_source(tok) {
                        if seen_m.insert(mi) {
                            matched.push(mi);
                        }
                    }
                }
                if matched.is_empty() {
                    continue;
                }
                let sp_low = sp.0.to_ascii_lowercase();
                for mi in matched {
                    if sp.3 {
                        let b = gen_specs_by_net.entry(mi).or_default();
                        if !b.iter().any(|&ex| parsed_specs[ex].0.to_ascii_lowercase() == sp_low) {
                            b.push(si);
                        }
                    } else {
                        if !master_specs_by_net.contains_key(&mi) {
                            master_net_order.push(mi);
                        }
                        let b = master_specs_by_net.entry(mi).or_default();
                        if !b.iter().any(|&ex| parsed_specs[ex].0.to_ascii_lowercase() == sp_low) {
                            b.push(si);
                        }
                    }
                }
            }
        }

        struct BfsCtx<'a> {
            clock_nets: &'a [ClockNetIn],
            inst_info_fx: &'a FxHashMap<String, (f64, f64, String, String)>,
            macro_exact: &'a FxHashSet<String>,
            macro_norm: &'a FxHashMap<String, String>,
            macro_size_fx: &'a FxHashMap<String, (f64, f64)>,
            pin_map_fx: &'a FxHashMap<String, (f64, f64)>,
            lef_pin_lookup: &'a FxHashMap<String, LefMasterPinInfo>,
            driver_to_nets: &'a FxHashMap<String, Vec<usize>>,
            net_driver: &'a [(String, bool)],
            net_driver_pin: &'a [String],
            net_loads: &'a [Vec<(String, String)>],
            master_specs_by_net: &'a FxHashMap<usize, Vec<usize>>,
            gen_specs_by_net: &'a FxHashMap<usize, Vec<usize>>,
            parsed_specs: &'a [ClockSpecIn],
            rmode: &'a str,

            net_ep_cache: FxHashMap<usize, NetSegEpIdx>,
            next_node_id: i64,
            visited_nets: FxHashMap<String, FxHashSet<usize>>,
            parent_clock_of: FxHashMap<String, String>,
            inst_to_node_id: FxHashMap<(String, String), i64>,
            clk_nodes_by_inst: FxHashMap<String, Vec<(String, i64, i64)>>,
            leaf_clk_cells_by_inst: FxHashMap<String, Vec<(String, i64, i64, f64, f64, String)>>,
            inst_input_clocks: FxHashMap<String, Vec<(String, i64, i64)>>,
            cut_parent_by_net: FxHashMap<usize, Vec<(String, i64, i64)>>,
            cut_in_net_by_key: FxHashMap<(usize, String, i64), i64>,
            inst_in_net_by_key: FxHashMap<(String, String, i64), i64>,
            root_port_nodes: FxHashMap<String, (String, i64)>,
            seen_clk_sink_pins: FxHashSet<(String, String, String)>,

            clock_roots_order: Vec<String>,
            clock_roots_map: FxHashMap<String, (String, f64, f64)>,
            clock_meta_order: Vec<String>,
            clock_meta_map: FxHashMap<String, OutClockMeta>,
            out_nodes: Vec<OutNode>,
            out_sinks: Vec<OutSink>,
            out_routes: Vec<OutRoute>,
            out_unmatched: Vec<OutUnmatched>,
            out_unmatched_routes: Vec<OutRoute>,
        }

        impl<'a> BfsCtx<'a> {
            fn resolve_macro(&self, inst: &str) -> Option<&'a str> {
                if let Some(exact) = self.macro_exact.get(inst) {
                    return Some(exact.as_str());
                }
                self.macro_norm.get(&norm_inst_key(inst)).map(|s| s.as_str())
            }

            fn pin_xy(
                &mut self,
                inst: &str,
                pin: &str,
                net_idx: usize,
                want_dir: u8,
                fallback_xy: (f64, f64),
            ) -> (f64, f64) {
                let clock_nets = self.clock_nets;
                let ep = self
                    .net_ep_cache
                    .entry(net_idx)
                    .or_insert_with(|| NetSegEpIdx::new(&clock_nets[net_idx].2));
                resolve_pin_world_xy_rs(
                    inst,
                    pin,
                    self.inst_info_fx,
                    self.macro_size_fx,
                    self.lef_pin_lookup,
                    Some(ep),
                    want_dir,
                    fallback_xy,
                )
            }

            fn format_root_pin_label(&self, r_net_idx: usize) -> String {
                let (ref d_name, d_is_port) = self.net_driver[r_net_idx];
                if d_name.is_empty() {
                    return String::new();
                }
                if d_is_port {
                    return d_name.chars().take(256).collect();
                }
                let d_pin = &self.net_driver_pin[r_net_idx];
                if !d_pin.is_empty() {
                    format!("{d_name}/{d_pin}").chars().take(256).collect()
                } else {
                    d_name.chars().take(256).collect()
                }
            }

            fn find_existing_clock_ci(&self, name: &str) -> Option<String> {
                if self.clock_roots_map.contains_key(name) {
                    return Some(name.to_string());
                }
                let low = name.to_ascii_lowercase();
                for ex in &self.clock_roots_order {
                    if ex.to_ascii_lowercase() == low {
                        return Some(ex.clone());
                    }
                }
                None
            }

            fn is_scan_clock_chain(&self, clk_name: &str) -> bool {
                let mut cur: Option<&str> = Some(clk_name);
                let mut seen: FxHashSet<&str> = FxHashSet::default();
                while let Some(c) = cur {
                    if !seen.insert(c) {
                        break;
                    }
                    let leaf = c.rsplit('/').next().unwrap_or(c);
                    if is_scan_clock_leaf(leaf) {
                        return true;
                    }
                    cur = self.parent_clock_of.get(c).map(|s| s.as_str());
                }
                false
            }

            fn gather_parent_cands(
                &self,
                net_idx: usize,
                drv_name: &str,
                gspec_idx: Option<usize>,
            ) -> Vec<(String, i64, i64)> {
                let mut cands = Vec::new();
                if let Some(v) = self.cut_parent_by_net.get(&net_idx) {
                    cands.extend(v.iter().cloned());
                }
                if !drv_name.is_empty() {
                    if let Some(v) = self.inst_input_clocks.get(drv_name) {
                        cands.extend(v.iter().cloned());
                    }
                    if let Some(mn) = self.resolve_macro(drv_name) {
                        if mn != drv_name {
                            if let Some(v) = self.inst_input_clocks.get(mn) {
                                cands.extend(v.iter().cloned());
                            }
                        }
                    }
                }
                if let Some(si) = gspec_idx {
                    let sl = self.parsed_specs[si].0.to_ascii_lowercase();
                    cands.retain(|c| c.0.to_ascii_lowercase() != sl);
                }
                cands
            }

            fn pick_parent(
                &self,
                net_idx: usize,
                drv_name: &str,
                gspec_idx: Option<usize>,
                pending_gen_names_ci: &FxHashSet<String>,
            ) -> Option<(String, i64, i64)> {
                let cands = self.gather_parent_cands(net_idx, drv_name, gspec_idx);
                if let Some(si) = gspec_idx {
                    let want = &self.parsed_specs[si].2;
                    if want.is_empty() {
                        return None;
                    }
                    let want_low = want.to_ascii_lowercase();
                    if let Some(best) = cands
                        .iter()
                        .filter(|c| c.0.to_ascii_lowercase() == want_low)
                        .min_by_key(|c| c.2)
                    {
                        return Some(best.clone());
                    }
                    let existing = self.find_existing_clock_ci(want);
                    if pending_gen_names_ci.contains(&want_low) && existing.is_none() {
                        return None;
                    }
                    if let Some(ep) = existing {
                        return Some((ep, -1, 0));
                    }
                    return None;
                }
                if cands.is_empty() {
                    return None;
                }
                cands
                    .iter()
                    .enumerate()
                    .min_by_key(|&(i, c)| (u8::from(self.is_scan_clock_chain(&c.0)), c.2, i))
                    .map(|(_, c)| c.clone())
            }

            fn collect_all_parents(
                &self,
                net_idx: usize,
                drv_name: &str,
                gspec_idx: Option<usize>,
                primary_clk: Option<&str>,
            ) -> Vec<String> {
                let mut out = Vec::new();
                if let Some(pc) = primary_clk {
                    if !pc.is_empty() {
                        out.push(pc.to_string());
                    }
                }
                if gspec_idx.is_some() {
                    return out;
                }
                let cands = self.gather_parent_cands(net_idx, drv_name, gspec_idx);
                let mut best_by_clk: FxHashMap<String, i64> = FxHashMap::default();
                for (pn, _, pd) in cands {
                    best_by_clk
                        .entry(pn)
                        .and_modify(|cur| {
                            if pd < *cur {
                                *cur = pd;
                            }
                        })
                        .or_insert(pd);
                }
                let mut ordered: Vec<String> = best_by_clk.keys().cloned().collect();
                ordered.sort_by(|a, b| {
                    (
                        u8::from(self.is_scan_clock_chain(a)),
                        best_by_clk[a],
                        a.as_str(),
                    )
                        .cmp(&(
                            u8::from(self.is_scan_clock_chain(b)),
                            best_by_clk[b],
                            b.as_str(),
                        ))
                });
                for cn in ordered {
                    if !out.contains(&cn) {
                        out.push(cn);
                    }
                }
                out
            }

            fn alloc_internal_name(&self, r_net_idx: usize, drv_name: &str, tag: &str) -> String {
                let mut raw = self.clock_nets[r_net_idx].0.replace('\\', "");
                raw = raw.trim().to_string();
                if raw.is_empty() {
                    raw = drv_name.replace('\\', "").trim().to_string();
                }
                if raw.is_empty() {
                    raw = format!("int_{tag}_{}", r_net_idx + 1);
                }
                let base: String = raw.chars().take(256).collect();
                if !self.clock_roots_map.contains_key(&base) {
                    return base;
                }
                let mut seq = 2usize;
                loop {
                    let suffix = format!("_{seq}");
                    let pfx: String = base
                        .chars()
                        .take(256usize.saturating_sub(suffix.len()))
                        .collect();
                    let cand = format!("{pfx}{suffix}");
                    if !self.clock_roots_map.contains_key(&cand) {
                        return cand;
                    }
                    seq += 1;
                }
            }

            #[allow(clippy::too_many_arguments)]
            fn run_clock_bfs(
                &mut self,
                clk_name: &str,
                r_net_idx: usize,
                root_pin_label: &str,
                parent_clk: Option<&str>,
                parent_clks: &[String],
                parent_node_id: i64,
                parent_in_net_id: i64,
                base_depth: i64,
                root_role: &str,
                gen_rule: &str,
                period_ns: Option<f64>,
                is_generated_override: Option<bool>,
                clock_origin: &str,
                is_inferred: bool,
                drop_if_empty: bool,
            ) -> bool {
                let (drv_name, is_port) = (
                    self.net_driver[r_net_idx].0.as_str(),
                    self.net_driver[r_net_idx].1,
                );
                let (rx, ry) = if is_port {
                    self.pin_map_fx.get(drv_name).copied().unwrap_or((0.0, 0.0))
                } else {
                    let drv_inst_key = self.resolve_macro(drv_name).unwrap_or(drv_name);
                    let fb = self.pin_map_fx.get(drv_name).copied().unwrap_or((0.0, 0.0));
                    let dpin = self.net_driver_pin[r_net_idx].as_str();
                    self.pin_xy(drv_inst_key, dpin, r_net_idx, 1, fb)
                };

                let nodes_start = self.out_nodes.len();
                let sinks_start = self.out_sinks.len();
                let routes_start = self.out_routes.len();
                let saved_next_nid = self.next_node_id;
                let mut added_inst_node_keys: Vec<(String, String)> = Vec::new();
                let mut added_clk_nodes: Vec<String> = Vec::new();
                let mut added_leaf_cells: Vec<String> = Vec::new();
                let mut added_input_clocks: Vec<String> = Vec::new();
                let mut added_cut_parents: Vec<usize> = Vec::new();
                let mut added_sink_keys: Vec<(String, String, String)> = Vec::new();
                let mut newly_visited: Vec<usize> = Vec::new();

                let root_nid = self.next_node_id;
                self.next_node_id += 1;
                let init_depth = base_depth.clamp(0, 255);
                self.out_nodes.push((
                    root_nid,
                    parent_node_id,
                    clk_name.to_string(),
                    rx,
                    ry,
                    init_depth,
                    root_role.to_string(),
                    self.net_loads[r_net_idx].len() as i64,
                    if is_port {
                        String::new()
                    } else {
                        drv_name.to_string()
                    },
                    parent_in_net_id,
                ));
                if is_port {
                    self.root_port_nodes
                        .insert(drv_name.to_string(), (clk_name.to_string(), root_nid));
                } else if !drv_name.is_empty() {
                    self.clk_nodes_by_inst
                        .entry(drv_name.to_string())
                        .or_default()
                        .push((clk_name.to_string(), root_nid, init_depth));
                    added_clk_nodes.push(drv_name.to_string());
                }

                let existed_visited = self.visited_nets.contains_key(clk_name);
                self.visited_nets.entry(clk_name.to_string()).or_default();
                let mut queue: VecDeque<(usize, i64, i64)> = VecDeque::new();
                queue.push_back((r_net_idx, root_nid, init_depth));

                while let Some((n_idx, parent_nid, cur_depth)) = queue.pop_front() {
                    if !self
                        .visited_nets
                        .get_mut(clk_name)
                        .unwrap()
                        .insert(n_idx)
                    {
                        continue;
                    }
                    newly_visited.push(n_idx);
                    let mut child_nets_found = false;
                    let loads_slice: &'a [(String, String)] = &self.net_loads[n_idx];

                    for (inst, pin) in loads_slice {
                        if inst == "PIN" {
                            continue;
                        }
                        let mac_opt = self.resolve_macro(inst);
                        let resolved_inst = mac_opt.unwrap_or(inst.as_str());
                        let master = self
                            .inst_info_fx
                            .get(resolved_inst)
                            .or_else(|| self.inst_info_fx.get(inst.as_str()))
                            .map(|r| r.2.as_str())
                            .unwrap_or("");
                        let downstream: &'a [usize] = self
                            .driver_to_nets
                            .get(inst.as_str())
                            .map(|v| v.as_slice())
                            .unwrap_or(&[]);
                        let mut master_cut_dn: Vec<usize> = Vec::new();
                        let mut cut_dn: Vec<usize> = Vec::new();
                        let mut cont_dn: Vec<usize> = Vec::new();
                        for &dn in downstream {
                            if dn != r_net_idx && self.master_specs_by_net.contains_key(&dn) {
                                master_cut_dn.push(dn);
                            }
                            if dn != r_net_idx && self.gen_specs_by_net.contains_key(&dn) {
                                cut_dn.push(dn);
                            }
                            if (!self.gen_specs_by_net.contains_key(&dn)
                                && !self.master_specs_by_net.contains_key(&dn))
                                || dn == r_net_idx
                            {
                                cont_dn.push(dn);
                            }
                        }
                        let is_macro = mac_opt.is_some();
                        let is_clk_cell = is_clk_cell_master(master);
                        let is_div_ff = is_divider_ff_master(master);
                        let next_d = (cur_depth + 1).min(255);

                        if !cont_dn.is_empty() && !is_macro && (is_clk_cell || !is_div_ff) {
                            let clk_vis = &self.visited_nets[clk_name];
                            let open_dn: Vec<usize> = cont_dn
                                .iter()
                                .copied()
                                .filter(|dn| !clk_vis.contains(dn))
                                .collect();
                            child_nets_found = true;
                            let key = (clk_name.to_string(), inst.clone());
                            let nid = if let Some(&ex_id) = self.inst_to_node_id.get(&key) {
                                ex_id
                            } else {
                                let id = self.next_node_id;
                                self.next_node_id += 1;
                                self.inst_to_node_id.insert(key.clone(), id);
                                added_inst_node_keys.push(key);
                                self.clk_nodes_by_inst
                                    .entry(inst.clone())
                                    .or_default()
                                    .push((clk_name.to_string(), id, next_d));
                                added_clk_nodes.push(inst.clone());
                                let role = infer_role_from_master(master);
                                let fo: i64 = cont_dn
                                    .iter()
                                    .map(|&dn| self.net_loads[dn].len() as i64)
                                    .sum();
                                let dn0 = cont_dn[0];
                                let out_pin = self.net_driver_pin[dn0].as_str();
                                let (nx, ny) = if !out_pin.is_empty() {
                                    self.pin_xy(resolved_inst, out_pin, dn0, 1, (rx, ry))
                                } else {
                                    self.pin_xy(resolved_inst, pin, n_idx, 0, (rx, ry))
                                };
                                self.out_nodes.push((
                                    id,
                                    parent_nid,
                                    clk_name.to_string(),
                                    nx,
                                    ny,
                                    next_d,
                                    role.to_string(),
                                    fo,
                                    inst.clone(),
                                    n_idx as i64,
                                ));
                                for dn in open_dn {
                                    queue.push_back((dn, id, next_d));
                                }
                                id
                            };
                            for dn in cut_dn {
                                self.cut_parent_by_net
                                    .entry(dn)
                                    .or_default()
                                    .push((clk_name.to_string(), nid, next_d));
                                self.cut_in_net_by_key
                                    .entry((dn, clk_name.to_string(), nid))
                                    .or_insert(n_idx as i64);
                                added_cut_parents.push(dn);
                            }
                        } else if (!cut_dn.is_empty() || !master_cut_dn.is_empty())
                            && !is_macro
                            && !is_div_ff
                        {
                            child_nets_found = true;
                            for dn in cut_dn {
                                self.cut_parent_by_net
                                    .entry(dn)
                                    .or_default()
                                    .push((clk_name.to_string(), parent_nid, next_d));
                                self.cut_in_net_by_key
                                    .entry((dn, clk_name.to_string(), parent_nid))
                                    .or_insert(n_idx as i64);
                                added_cut_parents.push(dn);
                            }
                        } else {
                            for dn in cut_dn {
                                self.cut_parent_by_net
                                    .entry(dn)
                                    .or_default()
                                    .push((clk_name.to_string(), parent_nid, next_d));
                                self.cut_in_net_by_key
                                    .entry((dn, clk_name.to_string(), parent_nid))
                                    .or_insert(n_idx as i64);
                                added_cut_parents.push(dn);
                            }
                            if !downstream.is_empty() || is_macro {
                                self.inst_input_clocks
                                    .entry(inst.clone())
                                    .or_default()
                                    .push((clk_name.to_string(), parent_nid, next_d));
                                self.inst_in_net_by_key
                                    .entry((inst.clone(), clk_name.to_string(), parent_nid))
                                    .or_insert(n_idx as i64);
                                added_input_clocks.push(inst.clone());
                                if resolved_inst != inst.as_str() {
                                    self.inst_input_clocks
                                        .entry(resolved_inst.to_string())
                                        .or_default()
                                        .push((clk_name.to_string(), parent_nid, next_d));
                                    self.inst_in_net_by_key
                                        .entry((
                                            resolved_inst.to_string(),
                                            clk_name.to_string(),
                                            parent_nid,
                                        ))
                                        .or_insert(n_idx as i64);
                                    added_input_clocks.push(resolved_inst.to_string());
                                }
                            }

                            let pin_up = pin.to_ascii_uppercase();
                            let resolved_pin =
                                if is_macro || is_clk_in_pin(&pin_up) || is_macro_clk_pin(pin) {
                                    pin.as_str()
                                } else {
                                    "CLK"
                                };
                            let dedup_key = (
                                clk_name.to_string(),
                                resolved_inst.to_string(),
                                resolved_pin.to_ascii_uppercase(),
                            );
                            if !self.seen_clk_sink_pins.insert(dedup_key.clone()) {
                                continue;
                            }
                            added_sink_keys.push(dedup_key);
                            let (sx, sy) = self.pin_xy(resolved_inst, pin, n_idx, 0, (rx, ry));
                            if !is_macro && (is_clk_cell || !is_div_ff) {
                                self.leaf_clk_cells_by_inst
                                    .entry(inst.clone())
                                    .or_default()
                                    .push((
                                        clk_name.to_string(),
                                        parent_nid,
                                        next_d,
                                        sx,
                                        sy,
                                        master.to_string(),
                                    ));
                                added_leaf_cells.push(inst.clone());
                            }
                            self.out_sinks.push((
                                parent_nid,
                                clk_name.to_string(),
                                sx,
                                sy,
                                next_d,
                                is_macro,
                                !is_macro && is_latch_master(master),
                                if is_macro {
                                    resolved_inst.to_string()
                                } else {
                                    String::new()
                                },
                                resolved_pin.to_string(),
                                resolved_inst.to_string(),
                                n_idx as i64,
                            ));
                        }
                    }

                    let is_leaf_net = !child_nets_found;
                    let is_trunk_net = !is_leaf_net;
                    if self.rmode == "full" || (self.rmode == "trunk" && is_trunk_net) {
                        let (_, _, ref segs, is_ndr, is_shield) = self.clock_nets[n_idx];
                        let d_cap = cur_depth.min(255);
                        for (layer, x0, y0, x1, y1) in segs {
                            self.out_routes.push((
                                clk_name.to_string(),
                                layer.clone(),
                                *x0,
                                *y0,
                                *x1,
                                *y1,
                                d_cap,
                                is_trunk_net,
                                is_leaf_net,
                                is_ndr,
                                is_shield,
                                n_idx as i64,
                                parent_nid,
                            ));
                        }
                    }
                }

                if drop_if_empty
                    && self.out_sinks.len() == sinks_start
                    && self.out_nodes.len() <= nodes_start + 1
                    && added_cut_parents.is_empty()
                {
                    self.out_nodes.truncate(nodes_start);
                    self.out_sinks.truncate(sinks_start);
                    self.out_routes.truncate(routes_start);
                    self.next_node_id = saved_next_nid;
                    for k in added_inst_node_keys {
                        self.inst_to_node_id.remove(&k);
                    }
                    for k in added_sink_keys {
                        self.seen_clk_sink_pins.remove(&k);
                    }
                    for ik in added_clk_nodes {
                        if let Some(v) = self.clk_nodes_by_inst.get_mut(&ik) {
                            v.pop();
                            if v.is_empty() {
                                self.clk_nodes_by_inst.remove(&ik);
                            }
                        }
                    }
                    for ik in added_leaf_cells {
                        if let Some(v) = self.leaf_clk_cells_by_inst.get_mut(&ik) {
                            v.pop();
                            if v.is_empty() {
                                self.leaf_clk_cells_by_inst.remove(&ik);
                            }
                        }
                    }
                    for ik in added_input_clocks {
                        if let Some(v) = self.inst_input_clocks.get_mut(&ik) {
                            v.pop();
                            if v.is_empty() {
                                self.inst_input_clocks.remove(&ik);
                            }
                        }
                    }
                    for dnk in added_cut_parents {
                        if let Some(v) = self.cut_parent_by_net.get_mut(&dnk) {
                            v.pop();
                            if v.is_empty() {
                                self.cut_parent_by_net.remove(&dnk);
                            }
                        }
                    }
                    if !existed_visited {
                        self.visited_nets.remove(clk_name);
                    } else if let Some(cv) = self.visited_nets.get_mut(clk_name) {
                        for ni in newly_visited {
                            cv.remove(&ni);
                        }
                    }
                    return false;
                }

                if !self.clock_roots_map.contains_key(clk_name) {
                    self.clock_roots_order.push(clk_name.to_string());
                    self.clock_roots_map.insert(
                        clk_name.to_string(),
                        (root_pin_label.chars().take(256).collect(), rx, ry),
                    );
                }
                let mut all_p_list: Vec<String> = Vec::new();
                if let Some(pc) = parent_clk {
                    if !pc.is_empty() {
                        all_p_list.push(pc.to_string());
                    }
                }
                for pc in parent_clks {
                    if !pc.is_empty() && pc != clk_name && !all_p_list.contains(pc) {
                        all_p_list.push(pc.clone());
                    }
                }
                let is_gen_flag = if is_inferred {
                    false
                } else {
                    is_generated_override.unwrap_or(!all_p_list.is_empty())
                };
                if !all_p_list.is_empty()
                    || is_gen_flag
                    || !gen_rule.is_empty()
                    || period_ns.is_some()
                    || is_inferred
                    || clock_origin != "sdc"
                {
                    if let Some(pc) = parent_clk {
                        if !pc.is_empty() && !self.parent_clock_of.contains_key(clk_name) {
                            self.parent_clock_of
                                .insert(clk_name.to_string(), pc.to_string());
                        }
                    }
                    if let Some(prev) = self.clock_meta_map.get_mut(clk_name) {
                        if let Some(pc) = parent_clk {
                            if !pc.is_empty() && prev.1.is_empty() {
                                prev.1 = pc.to_string();
                            }
                        }
                        for pc in &all_p_list {
                            if !prev.2.contains(pc) {
                                prev.2.push(pc.clone());
                            }
                        }
                        if is_gen_flag && !prev.7 {
                            prev.3 = true;
                        }
                        if !gen_rule.is_empty() && prev.4.is_empty() {
                            prev.4 = gen_rule.to_string();
                        }
                        if period_ns.is_some() && prev.5.is_none() {
                            prev.5 = period_ns;
                        }
                        if prev.7 && !is_inferred {
                            prev.7 = false;
                            prev.6 = clock_origin.to_string();
                        }
                    } else {
                        self.clock_meta_order.push(clk_name.to_string());
                        let primary_p = parent_clk
                            .filter(|s| !s.is_empty())
                            .map(|s| s.to_string())
                            .or_else(|| all_p_list.first().cloned())
                            .unwrap_or_default();
                        self.clock_meta_map.insert(
                            clk_name.to_string(),
                            (
                                clk_name.to_string(),
                                primary_p,
                                all_p_list,
                                is_gen_flag,
                                gen_rule.to_string(),
                                period_ns,
                                clock_origin.to_string(),
                                is_inferred,
                            ),
                        );
                    }
                }
                true
            }

            fn measure_unmatched(
                &mut self,
                r_net_idx: usize,
                stop_nets: &FxHashSet<usize>,
                record_routes: bool,
                route_label: &str,
            ) -> (
                usize,
                usize,
                usize,
                usize,
                usize,
                f64,
                Vec<String>,
                Option<(f64, f64, f64, f64)>,
            ) {
                let mut seen_n: FxHashSet<usize> = FxHashSet::default();
                let mut seen_cells: FxHashSet<String> = FxHashSet::default();
                let mut seen_sinks: FxHashSet<(String, String)> = FxHashSet::default();
                let mut seen_macro_sinks: FxHashSet<(String, String)> = FxHashSet::default();
                let mut layers_seen: Vec<String> = Vec::new();
                let mut layers_set: FxHashSet<String> = FxHashSet::default();
                let mut seg_count = 0usize;
                let mut wirelength = 0.0f64;
                let mut min_x = f64::INFINITY;
                let mut min_y = f64::INFINITY;
                let mut max_x = f64::NEG_INFINITY;
                let mut max_y = f64::NEG_INFINITY;
                let mut q_diag: VecDeque<(usize, i64)> = VecDeque::new();
                q_diag.push_back((r_net_idx, 0));

                while let Some((n_idx, cur_d)) = q_diag.pop_front() {
                    if seen_n.contains(&n_idx) {
                        continue;
                    }
                    if n_idx != r_net_idx && stop_nets.contains(&n_idx) {
                        continue;
                    }
                    seen_n.insert(n_idx);
                    let mut child_found = false;
                    for (inst, pin) in &self.net_loads[n_idx] {
                        if inst == "PIN" {
                            continue;
                        }
                        let mac_opt = self.resolve_macro(inst);
                        let resolved_inst = mac_opt.unwrap_or(inst.as_str());
                        let master = self
                            .inst_info_fx
                            .get(resolved_inst)
                            .or_else(|| self.inst_info_fx.get(inst.as_str()))
                            .map(|r| r.2.as_str())
                            .unwrap_or("");
                        let downstream = self
                            .driver_to_nets
                            .get(inst.as_str())
                            .map(|v| v.as_slice())
                            .unwrap_or(&[]);
                        let cont_dn: Vec<usize> = downstream
                            .iter()
                            .copied()
                            .filter(|dn| !stop_nets.contains(dn) && *dn != r_net_idx)
                            .collect();
                        let is_macro = mac_opt.is_some();
                        let is_clk_cell = is_clk_cell_master(master);
                        let is_div_ff = is_divider_ff_master(master);
                        if !cont_dn.is_empty() && !is_macro && (is_clk_cell || !is_div_ff) {
                            child_found = true;
                            seen_cells.insert(inst.clone());
                            for dn in cont_dn {
                                if !seen_n.contains(&dn) {
                                    q_diag.push_back((dn, (cur_d + 1).min(255)));
                                }
                            }
                        } else {
                            let pin_up = pin.to_ascii_uppercase();
                            let resolved_pin =
                                if is_macro || is_clk_in_pin(&pin_up) || is_macro_clk_pin(pin) {
                                    pin.as_str()
                                } else {
                                    "CLK"
                                };
                            let sk_k =
                                (resolved_inst.to_string(), resolved_pin.to_ascii_uppercase());
                            seen_sinks.insert(sk_k.clone());
                            if is_macro {
                                seen_macro_sinks.insert(sk_k);
                            }
                        }
                    }
                    let is_leaf_net = !child_found;
                    let is_trunk_net = !is_leaf_net;
                    let (_, _, ref segs, is_ndr, is_shield) = self.clock_nets[n_idx];
                    for (layer, sx0, sy0, sx1, sy1) in segs {
                        seg_count += 1;
                        let dx = sx1 - sx0;
                        let dy = sy1 - sy0;
                        wirelength += (dx * dx + dy * dy).sqrt();
                        min_x = min_x.min(*sx0).min(*sx1);
                        max_x = max_x.max(*sx0).max(*sx1);
                        min_y = min_y.min(*sy0).min(*sy1);
                        max_y = max_y.max(*sy0).max(*sy1);
                        if !layer.is_empty() && layers_set.insert(layer.clone()) {
                            layers_seen.push(layer.clone());
                        }
                        if record_routes
                            && (self.rmode == "full" || (self.rmode == "trunk" && is_trunk_net))
                        {
                            self.out_unmatched_routes.push((
                                route_label.to_string(),
                                layer.clone(),
                                *sx0,
                                *sy0,
                                *sx1,
                                *sy1,
                                cur_d.min(255),
                                is_trunk_net,
                                is_leaf_net,
                                is_ndr,
                                is_shield,
                                -1,
                                -1,
                            ));
                        }
                    }
                }
                let bbox = if min_x <= max_x && min_y <= max_y {
                    Some((
                        round_even(min_x, 10_000.0),
                        round_even(min_y, 10_000.0),
                        round_even(max_x, 10_000.0),
                        round_even(max_y, 10_000.0),
                    ))
                } else {
                    None
                };
                layers_seen.truncate(32);
                (
                    seen_n.len(),
                    seen_cells.len(),
                    seen_sinks.len(),
                    seen_macro_sinks.len(),
                    seg_count,
                    round_even(wirelength, 1000.0),
                    layers_seen,
                    bbox,
                )
            }
        }

        let mut ctx = BfsCtx {
            clock_nets: &clock_nets,
            inst_info_fx: &inst_info_fx,
            macro_exact: &macro_exact,
            macro_norm: &macro_norm,
            macro_size_fx: &macro_size_fx,
            pin_map_fx: &pin_map_fx,
            lef_pin_lookup: &lef_pin_lookup,
            driver_to_nets: &driver_to_nets,
            net_driver: &net_driver,
            net_driver_pin: &net_driver_pin,
            net_loads: &net_loads,
            master_specs_by_net: &master_specs_by_net,
            gen_specs_by_net: &gen_specs_by_net,
            parsed_specs: &parsed_specs,
            rmode: &rmode,
            net_ep_cache: FxHashMap::default(),
            next_node_id: 1,
            visited_nets: FxHashMap::default(),
            parent_clock_of: FxHashMap::default(),
            inst_to_node_id: FxHashMap::default(),
            clk_nodes_by_inst: FxHashMap::default(),
            leaf_clk_cells_by_inst: FxHashMap::default(),
            inst_input_clocks: FxHashMap::default(),
            cut_parent_by_net: FxHashMap::default(),
            cut_in_net_by_key: FxHashMap::default(),
            inst_in_net_by_key: FxHashMap::default(),
            root_port_nodes: FxHashMap::default(),
            seen_clk_sink_pins: FxHashSet::default(),
            clock_roots_order: Vec::new(),
            clock_roots_map: FxHashMap::default(),
            clock_meta_order: Vec::new(),
            clock_meta_map: FxHashMap::default(),
            out_nodes: Vec::new(),
            out_sinks: Vec::new(),
            out_routes: Vec::new(),
            out_unmatched: Vec::new(),
            out_unmatched_routes: Vec::new(),
        };

        // Stage 1: Top-level IO ports & SDC master clocks
        let mut port_root_indices: FxHashSet<usize> = FxHashSet::default();
        let mut started_root_nets: FxHashSet<usize> = FxHashSet::default();
        let mut unmatched_port_roots: Vec<(String, usize)> = Vec::new();
        for (port_name, r_net_idx) in &root_nets {
            let r_net_idx = *r_net_idx;
            port_root_indices.insert(r_net_idx);
            if let Some(mspecs) = master_specs_by_net.get(&r_net_idx) {
                started_root_nets.insert(r_net_idx);
                for &si in mspecs {
                    let sp = &parsed_specs[si];
                    ctx.run_clock_bfs(
                        &sp.0,
                        r_net_idx,
                        port_name,
                        None,
                        &[],
                        -1,
                        -1,
                        0,
                        "root",
                        &sp.4,
                        sp.5,
                        Some(false),
                        "sdc",
                        false,
                        false,
                    );
                }
            } else if gen_specs_by_net.contains_key(&r_net_idx) {
                continue;
            } else if policy == "def_infer" {
                started_root_nets.insert(r_net_idx);
                ctx.run_clock_bfs(
                    port_name,
                    r_net_idx,
                    port_name,
                    None,
                    &[],
                    -1,
                    -1,
                    0,
                    "root",
                    "",
                    None,
                    Some(false),
                    "def",
                    false,
                    false,
                );
            } else {
                unmatched_port_roots.push((port_name.clone(), r_net_idx));
            }
        }

        for &r_net_idx in &master_net_order {
            if port_root_indices.contains(&r_net_idx) {
                continue;
            }
            started_root_nets.insert(r_net_idx);
            let rpin_lbl = ctx.format_root_pin_label(r_net_idx);
            for &si in &master_specs_by_net[&r_net_idx] {
                let sp = &parsed_specs[si];
                ctx.run_clock_bfs(
                    &sp.0,
                    r_net_idx,
                    &rpin_lbl,
                    None,
                    &[],
                    -1,
                    -1,
                    0,
                    "root",
                    &sp.4,
                    sp.5,
                    Some(false),
                    "sdc",
                    false,
                    false,
                );
            }
        }

        // Stage 2: Generated clocks & internal roots (Kahn topological execution)
        let mut all_load_insts: FxHashSet<&str> = FxHashSet::default();
        for loads in &net_loads {
            for (inst, _) in loads {
                all_load_insts.insert(inst.as_str());
            }
        }
        type PendingItem = (usize, i32, String, bool, bool, bool, Option<usize>);
        let mut pending_internal: Vec<PendingItem> = Vec::new();
        let mut unmatched_internal: Vec<(usize, String, bool, bool, bool)> = Vec::new();

        for (idx, (drv_name, is_port)) in net_driver.iter().enumerate() {
            let gspecs = gen_specs_by_net.get(&idx);
            if gspecs.is_none()
                && (started_root_nets.contains(&idx) || *is_port || drv_name.is_empty())
            {
                continue;
            }
            let is_macro_drv = !drv_name.is_empty() && resolve_macro(drv_name).is_some();
            let drv_master = inst_info_fx
                .get(drv_name.as_str())
                .map(|r| r.2.as_str())
                .unwrap_or("");
            let is_div_ff = is_divider_ff_master(drv_master);
            let is_topo_src = !drv_name.is_empty() && !all_load_insts.contains(drv_name.as_str());
            if let Some(gs) = gspecs {
                for (spec_ord, &si) in gs.iter().enumerate() {
                    pending_internal.push((
                        idx,
                        spec_ord as i32,
                        drv_name.clone(),
                        is_macro_drv,
                        is_div_ff,
                        is_topo_src,
                        Some(si),
                    ));
                }
            } else if is_topo_src || is_macro_drv || is_div_ff {
                if policy == "def_infer" {
                    pending_internal.push((
                        idx,
                        -1,
                        drv_name.clone(),
                        is_macro_drv,
                        is_div_ff,
                        is_topo_src,
                        None,
                    ));
                } else {
                    unmatched_internal.push((
                        idx,
                        drv_name.clone(),
                        is_macro_drv,
                        is_div_ff,
                        is_topo_src,
                    ));
                }
            }
        }

        let mut pending_gen_names_ci: FxHashSet<String> = FxHashSet::default();
        for sp_list in gen_specs_by_net.values() {
            for &si in sp_list {
                pending_gen_names_ci.insert(parsed_specs[si].0.to_ascii_lowercase());
            }
        }

        let mut cand_by_key: FxHashMap<(usize, i32), usize> = FxHashMap::default();
        let mut cand_keys_by_net: FxHashMap<usize, Vec<(usize, i32)>> = FxHashMap::default();
        let mut cand_keys_by_drv: FxHashMap<String, Vec<(usize, i32)>> = FxHashMap::default();
        let mut pending_gen_keys_by_name_ci: FxHashMap<String, Vec<(usize, i32)>> =
            FxHashMap::default();
        for (pi, item) in pending_internal.iter().enumerate() {
            let ck = (item.0, item.1);
            cand_by_key.insert(ck, pi);
            cand_keys_by_net.entry(item.0).or_default().push(ck);
            if !item.2.is_empty() {
                cand_keys_by_drv.entry(item.2.clone()).or_default().push(ck);
                if item.3 {
                    if let Some(mn) = resolve_macro(&item.2) {
                        if mn != item.2.as_str() {
                            cand_keys_by_drv.entry(mn.to_string()).or_default().push(ck);
                        }
                    }
                }
            }
            if let Some(si) = item.6 {
                pending_gen_keys_by_name_ci
                    .entry(parsed_specs[si].0.to_ascii_lowercase())
                    .or_default()
                    .push(ck);
            }
        }

        let mut dep_children: FxHashMap<(usize, i32), FxHashSet<(usize, i32)>> =
            FxHashMap::default();
        let mut dep_parents: FxHashMap<(usize, i32), FxHashSet<(usize, i32)>> =
            FxHashMap::default();
        for &ck in cand_by_key.keys() {
            dep_children.insert(ck, FxHashSet::default());
            dep_parents.insert(ck, FxHashSet::default());
        }
        for item in &pending_internal {
            let ck = (item.0, item.1);
            if let Some(si) = item.6 {
                let pclk = &parsed_specs[si].2;
                if !pclk.is_empty() {
                    if let Some(pkeys) =
                        pending_gen_keys_by_name_ci.get(&pclk.to_ascii_lowercase())
                    {
                        for &pk in pkeys {
                            if pk != ck {
                                dep_children.get_mut(&pk).unwrap().insert(ck);
                                dep_parents.get_mut(&ck).unwrap().insert(pk);
                            }
                        }
                    }
                }
            }
        }

        for (&src_net, src_keys) in &cand_keys_by_net {
            let mut seen_probe: FxHashSet<usize> = FxHashSet::default();
            let mut q_probe: VecDeque<usize> = VecDeque::new();
            q_probe.push_back(src_net);
            let mut reached: FxHashSet<(usize, i32)> = FxHashSet::default();
            while let Some(n_idx) = q_probe.pop_front() {
                if !seen_probe.insert(n_idx) {
                    continue;
                }
                for (inst, _pin) in &net_loads[n_idx] {
                    if inst == "PIN" {
                        continue;
                    }
                    let mac_opt = resolve_macro(inst);
                    let resolved_inst = mac_opt.unwrap_or(inst.as_str());
                    let master = inst_info_fx
                        .get(resolved_inst)
                        .or_else(|| inst_info_fx.get(inst.as_str()))
                        .map(|r| r.2.as_str())
                        .unwrap_or("");
                    let downstream = driver_to_nets
                        .get(inst.as_str())
                        .map(|v| v.as_slice())
                        .unwrap_or(&[]);
                    let mut m_cut = false;
                    let mut cut_dn = Vec::new();
                    let mut cont_dn = Vec::new();
                    for &dn in downstream {
                        if dn != src_net && master_specs_by_net.contains_key(&dn) {
                            m_cut = true;
                        }
                        if dn != src_net && gen_specs_by_net.contains_key(&dn) {
                            cut_dn.push(dn);
                        }
                        if (!gen_specs_by_net.contains_key(&dn)
                            && !master_specs_by_net.contains_key(&dn))
                            || dn == src_net
                        {
                            cont_dn.push(dn);
                        }
                    }
                    let is_macro = mac_opt.is_some();
                    let is_clk_cell = is_clk_cell_master(master);
                    let is_div_ff = is_divider_ff_master(master);
                    for &dn in &cut_dn {
                        if let Some(dks) = cand_keys_by_net.get(&dn) {
                            for &dk in dks {
                                if dk.0 != src_net {
                                    reached.insert(dk);
                                }
                            }
                        }
                    }
                    if !cont_dn.is_empty() && !is_macro && (is_clk_cell || !is_div_ff) {
                        for dn in cont_dn {
                            if !seen_probe.contains(&dn) {
                                q_probe.push_back(dn);
                            }
                        }
                    } else if !((!cut_dn.is_empty() || m_cut) && !is_macro && !is_div_ff) {
                        if !downstream.is_empty() || is_macro {
                            for ti in [inst.as_str(), resolved_inst] {
                                if let Some(dks) = cand_keys_by_drv.get(ti) {
                                    for &dk in dks {
                                        if dk.0 != src_net {
                                            reached.insert(dk);
                                        }
                                    }
                                }
                                if resolved_inst == inst.as_str() {
                                    break;
                                }
                            }
                        }
                    }
                }
            }
            for &sk in src_keys {
                for &dk in &reached {
                    if dk != sk {
                        dep_children.get_mut(&sk).unwrap().insert(dk);
                        dep_parents.get_mut(&dk).unwrap().insert(sk);
                    }
                }
            }
        }

        let mut unprocessed: FxHashSet<(usize, i32)> = cand_by_key.keys().copied().collect();
        let mut in_deg: FxHashMap<(usize, i32), usize> = dep_parents
            .iter()
            .map(|(&u, ps)| (u, ps.len()))
            .collect();

        while !unprocessed.is_empty() {
            let ready: Vec<(usize, i32)> = unprocessed
                .iter()
                .copied()
                .filter(|u| in_deg[u] == 0)
                .collect();
            let pick_key = if !ready.is_empty() {
                *ready
                    .iter()
                    .min_by_key(|&&u| {
                        let it = &pending_internal[cand_by_key[&u]];
                        let p_info = ctx.pick_parent(it.0, &it.2, it.6, &pending_gen_names_ci);
                        (
                            u8::from(it.6.is_none()),
                            u8::from(!it.3),
                            p_info.as_ref().map(|p| p.2).unwrap_or(255),
                            it.0,
                            it.1,
                        )
                    })
                    .unwrap()
            } else {
                *unprocessed
                    .iter()
                    .min_by_key(|&&u| {
                        let it = &pending_internal[cand_by_key[&u]];
                        let p_info = ctx.pick_parent(it.0, &it.2, it.6, &pending_gen_names_ci);
                        let has_func_parent = p_info
                            .as_ref()
                            .map(|p| !ctx.is_scan_clock_chain(&p.0))
                            .unwrap_or(false);
                        let sdc_ready = match it.6 {
                            Some(si) => {
                                let pclk = &parsed_specs[si].2;
                                pclk.is_empty()
                                    || ctx.find_existing_clock_ci(pclk).is_some()
                                    || !pending_gen_keys_by_name_ci
                                        .contains_key(&pclk.to_ascii_lowercase())
                            }
                            None => false,
                        };
                        (
                            u8::from(!has_func_parent),
                            u8::from(!sdc_ready),
                            u8::from(!(it.3 || it.5)),
                            in_deg[&u],
                            p_info.as_ref().map(|p| p.2).unwrap_or(255),
                            it.0,
                            it.1,
                        )
                    })
                    .unwrap()
            };

            unprocessed.remove(&pick_key);
            let it = &pending_internal[cand_by_key[&pick_key]];
            let (r_net_idx, drv_name, is_macro_drv, is_div_ff, gspec_idx) =
                (it.0, it.2.as_str(), it.3, it.4, it.6);
            let drv_master = inst_info_fx
                .get(drv_name)
                .map(|r| r.2.as_str())
                .unwrap_or("");
            let is_pll = is_macro_drv && is_pll_macro(drv_name, drv_master);
            let root_pin_label = ctx.format_root_pin_label(r_net_idx);
            let parent_info =
                ctx.pick_parent(r_net_idx, drv_name, gspec_idx, &pending_gen_names_ci);

            if let Some(si) = gspec_idx {
                let gsp = &parsed_specs[si];
                let p_clk = parent_info.as_ref().map(|p| p.0.clone()).or_else(|| {
                    if !gsp.2.is_empty() {
                        ctx.find_existing_clock_ci(&gsp.2)
                    } else {
                        None
                    }
                });
                let p_nid = parent_info.as_ref().map(|p| p.1).unwrap_or(-1);
                let p_depth = parent_info.as_ref().map(|p| p.2).unwrap_or(0);
                let mut p_in_net = -1i64;
                if let Some(ref pc) = p_clk {
                    if p_nid >= 0 {
                        p_in_net = ctx
                            .cut_in_net_by_key
                            .get(&(r_net_idx, pc.clone(), p_nid))
                            .copied()
                            .unwrap_or(-1);
                        if p_in_net < 0 && !drv_name.is_empty() {
                            p_in_net = ctx
                                .inst_in_net_by_key
                                .get(&(drv_name.to_string(), pc.clone(), p_nid))
                                .copied()
                                .unwrap_or(-1);
                            if p_in_net < 0 {
                                if let Some(mn) = ctx.resolve_macro(drv_name) {
                                    p_in_net = ctx
                                        .inst_in_net_by_key
                                        .get(&(mn.to_string(), pc.clone(), p_nid))
                                        .copied()
                                        .unwrap_or(-1);
                                }
                            }
                        }
                    }
                }
                let all_p =
                    ctx.collect_all_parents(r_net_idx, drv_name, Some(si), p_clk.as_deref());
                let gen_rule = if !gsp.4.is_empty() {
                    gsp.4.as_str()
                } else if is_pll {
                    "pll"
                } else if is_macro_drv {
                    "macro"
                } else {
                    "div"
                };
                let root_role = if is_macro_drv || p_nid < 0 {
                    "root"
                } else if is_div_ff {
                    "div"
                } else {
                    let inf = infer_role_from_master(drv_master);
                    if inf != "logic" { inf } else { "div" }
                };
                ctx.run_clock_bfs(
                    &gsp.0,
                    r_net_idx,
                    &root_pin_label,
                    p_clk.as_deref(),
                    &all_p,
                    p_nid,
                    p_in_net,
                    p_depth,
                    root_role,
                    gen_rule,
                    gsp.5,
                    Some(true),
                    "sdc",
                    false,
                    true,
                );
            } else if let Some((p_clk, p_nid, p_depth)) = parent_info {
                let mut p_in_net = ctx
                    .cut_in_net_by_key
                    .get(&(r_net_idx, p_clk.clone(), p_nid))
                    .copied()
                    .unwrap_or(-1);
                if p_in_net < 0 && !drv_name.is_empty() {
                    p_in_net = ctx
                        .inst_in_net_by_key
                        .get(&(drv_name.to_string(), p_clk.clone(), p_nid))
                        .copied()
                        .unwrap_or(-1);
                }
                let all_p = ctx.collect_all_parents(r_net_idx, drv_name, None, Some(&p_clk));
                let gen_rule = if is_pll {
                    "pll"
                } else if is_macro_drv {
                    "macro"
                } else {
                    "div"
                };
                let clk_name = ctx.alloc_internal_name(r_net_idx, drv_name, gen_rule);
                ctx.run_clock_bfs(
                    &clk_name,
                    r_net_idx,
                    &root_pin_label,
                    Some(&p_clk),
                    &all_p,
                    p_nid,
                    p_in_net,
                    p_depth,
                    if is_macro_drv { "root" } else { "div" },
                    gen_rule,
                    None,
                    None,
                    "def",
                    false,
                    true,
                );
            } else {
                let tag = if is_pll {
                    "pll"
                } else if is_macro_drv {
                    "macro"
                } else {
                    "clk"
                };
                let gen_rule = if is_pll {
                    "pll"
                } else if is_macro_drv {
                    "macro"
                } else {
                    ""
                };
                let clk_name = ctx.alloc_internal_name(r_net_idx, drv_name, tag);
                ctx.run_clock_bfs(
                    &clk_name,
                    r_net_idx,
                    &root_pin_label,
                    None,
                    &[],
                    -1,
                    -1,
                    0,
                    "root",
                    gen_rule,
                    None,
                    None,
                    "def",
                    false,
                    true,
                );
            }

            for &ch in &dep_children[&pick_key] {
                if unprocessed.contains(&ch) {
                    if let Some(d) = in_deg.get_mut(&ch) {
                        *d = d.saturating_sub(1);
                    }
                }
            }
        }

        // Stage 2b: unmatched ports & internal candidates under sdc_strict / include_inferred
        if policy == "sdc_strict" || policy == "include_inferred" {
            let mut sdc_owned: FxHashSet<usize> = master_specs_by_net
                .keys()
                .chain(gen_specs_by_net.keys())
                .copied()
                .collect();
            for vset in ctx.visited_nets.values() {
                for &ni in vset {
                    sdc_owned.insert(ni);
                }
            }
            let record_diag = policy == "sdc_strict";

            for (port_name, r_net_idx) in unmatched_port_roots {
                if sdc_owned.contains(&r_net_idx) {
                    continue;
                }
                let (rx, ry) = pin_map_fx.get(&port_name).copied().unwrap_or((0.0, 0.0));
                let rlbl = format!("unmatched_port:{port_name}");
                let (n_cnt, c_cnt, sk_cnt, msk_cnt, seg_cnt, wl_um, m_layers, bbox) =
                    ctx.measure_unmatched(r_net_idx, &sdc_owned, record_diag, &rlbl);
                let mut promoted = String::new();
                if policy == "include_inferred" {
                    let base_p: String = port_name.trim().chars().take(256).collect();
                    let cand_name =
                        if !base_p.is_empty() && !ctx.clock_roots_map.contains_key(&base_p) {
                            base_p
                        } else {
                            ctx.alloc_internal_name(r_net_idx, &port_name, "port")
                        };
                    if ctx.run_clock_bfs(
                        &cand_name,
                        r_net_idx,
                        &port_name,
                        None,
                        &[],
                        -1,
                        -1,
                        0,
                        "root",
                        "inferred_port",
                        None,
                        Some(false),
                        "inferred_port",
                        true,
                        false,
                    ) {
                        promoted = cand_name;
                    }
                }
                let net_nm: String = clock_nets[r_net_idx]
                    .0
                    .replace('\\', "")
                    .trim()
                    .chars()
                    .take(256)
                    .collect();
                ctx.out_unmatched.push((
                    "unmatched_port".to_string(),
                    port_name.chars().take(256).collect(),
                    net_nm,
                    true,
                    round_even(rx, 10_000.0),
                    round_even(ry, 10_000.0),
                    bbox,
                    Vec::new(),
                    n_cnt,
                    c_cnt,
                    sk_cnt,
                    msk_cnt,
                    seg_cnt,
                    wl_um,
                    m_layers,
                    promoted,
                ));
            }

            unmatched_internal.sort_by_key(|it| (u8::from(!it.2), it.0));
            let mut inferred_seq_by_kind: FxHashMap<&str, usize> = FxHashMap::default();
            for (r_net_idx, drv_name, is_macro_drv, is_div_ff, _is_topo) in unmatched_internal {
                if sdc_owned.contains(&r_net_idx) {
                    continue;
                }
                let drv_master = inst_info_fx
                    .get(drv_name.as_str())
                    .map(|r| r.2.as_str())
                    .unwrap_or("");
                let is_pll = is_macro_drv && is_pll_macro(&drv_name, drv_master);
                let um_kind = if is_pll {
                    "inferred_pll"
                } else if is_macro_drv {
                    "inferred_macro"
                } else if is_div_ff {
                    "inferred_divider"
                } else {
                    "inferred_source"
                };
                let root_pin_label = ctx.format_root_pin_label(r_net_idx);
                let drv_inst_key = ctx.resolve_macro(&drv_name).unwrap_or(drv_name.as_str());
                let fb = pin_map_fx.get(&drv_name).copied().unwrap_or((0.0, 0.0));
                let (rx, ry) =
                    ctx.pin_xy(drv_inst_key, &net_driver_pin[r_net_idx], r_net_idx, 1, fb);
                let rlbl = format!(
                    "{um_kind}:{}",
                    if root_pin_label.is_empty() {
                        clock_nets[r_net_idx].0.as_str()
                    } else {
                        root_pin_label.as_str()
                    }
                );
                let (n_cnt, c_cnt, sk_cnt, msk_cnt, seg_cnt, wl_um, m_layers, bbox) =
                    ctx.measure_unmatched(r_net_idx, &sdc_owned, record_diag, &rlbl);
                if sk_cnt == 0 && c_cnt == 0 && seg_cnt == 0 {
                    continue;
                }
                let parent_info =
                    ctx.pick_parent(r_net_idx, &drv_name, None, &pending_gen_names_ci);
                let p_clk = parent_info.as_ref().map(|p| p.0.as_str());
                let all_p = ctx.collect_all_parents(r_net_idx, &drv_name, None, p_clk);
                let mut promoted = String::new();
                if policy == "include_inferred" {
                    let base_inf: String = if is_macro_drv && !root_pin_label.is_empty() {
                        format!("inferred:{root_pin_label}").chars().take(256).collect()
                    } else {
                        let e = inferred_seq_by_kind.entry(um_kind).or_insert(0);
                        *e += 1;
                        format!("{um_kind}_{}", *e)
                    };
                    let mut cand_name = base_inf.clone();
                    if ctx.clock_roots_map.contains_key(&cand_name) {
                        let mut seq = 2usize;
                        let pfx: String = base_inf.chars().take(250).collect();
                        while ctx.clock_roots_map.contains_key(&format!("{pfx}_{seq}")) {
                            seq += 1;
                        }
                        cand_name = format!("{pfx}_{seq}");
                    }
                    let eff_rpin = if is_macro_drv {
                        root_pin_label.as_str()
                    } else {
                        cand_name.as_str()
                    };
                    if ctx.run_clock_bfs(
                        &cand_name,
                        r_net_idx,
                        eff_rpin,
                        None,
                        &[],
                        -1,
                        -1,
                        0,
                        if is_macro_drv { "root" } else { "div" },
                        um_kind,
                        None,
                        Some(false),
                        um_kind,
                        true,
                        true,
                    ) {
                        promoted = cand_name;
                    }
                }
                let net_nm: String = clock_nets[r_net_idx]
                    .0
                    .replace('\\', "")
                    .trim()
                    .chars()
                    .take(256)
                    .collect();
                ctx.out_unmatched.push((
                    um_kind.to_string(),
                    root_pin_label.chars().take(256).collect(),
                    net_nm,
                    is_macro_drv,
                    round_even(rx, 10_000.0),
                    round_even(ry, 10_000.0),
                    bbox,
                    all_p,
                    n_cnt,
                    c_cnt,
                    sk_cnt,
                    msk_cnt,
                    seg_cnt,
                    wl_um,
                    m_layers,
                    promoted,
                ));
            }
        }

        let BfsCtx {
            mut clock_roots_map,
            clock_roots_order,
            mut clock_meta_map,
            clock_meta_order,
            out_nodes,
            out_sinks,
            out_routes,
            out_unmatched,
            out_unmatched_routes,
            next_node_id,
            clk_nodes_by_inst,
            leaf_clk_cells_by_inst,
            root_port_nodes,
            inst_to_node_id,
            seen_clk_sink_pins,
            ..
        } = ctx;

        let clock_roots: Vec<OutClockRoot> = clock_roots_order
            .into_iter()
            .filter_map(|cn| clock_roots_map.remove(&cn).map(|(rp, x, y)| (cn, rp, x, y)))
            .collect();
        let clock_meta: Vec<OutClockMeta> = clock_meta_order
            .into_iter()
            .filter_map(|cn| clock_meta_map.remove(&cn))
            .collect();

        GraphOut {
            clock_roots,
            clock_meta,
            nodes: out_nodes,
            sinks: out_sinks,
            routes: out_routes,
            unmatched_clock_nets: out_unmatched,
            unmatched_routes: out_unmatched_routes,
            next_node_id,
            clk_nodes_by_inst: clk_nodes_by_inst.into_iter().collect(),
            leaf_clk_cells_by_inst: leaf_clk_cells_by_inst.into_iter().collect(),
            root_port_nodes: root_port_nodes
                .into_iter()
                .map(|(k, (c, nid))| (k, c, nid))
                .collect(),
            inst_to_node_id: inst_to_node_id
                .into_iter()
                .map(|((c, i), nid)| (c, i, nid))
                .collect(),
            seen_clk_sink_pins: seen_clk_sink_pins.into_iter().collect(),
        }
    });

    let py_out = PyDict::new(py);
    py_out.set_item("clock_roots", res.clock_roots)?;
    py_out.set_item("clock_meta", res.clock_meta)?;
    py_out.set_item("nodes", res.nodes)?;
    py_out.set_item("sinks", res.sinks)?;
    let pack_routes = |routes: Vec<OutRoute>| -> PyResult<Py<PyList>> {
        let lst = PyList::empty(py);
        for r in routes {
            let items: [PyObject; 13] = [
                r.0.into_py_any(py)?, r.1.into_py_any(py)?, r.2.into_py_any(py)?, r.3.into_py_any(py)?,
                r.4.into_py_any(py)?, r.5.into_py_any(py)?, r.6.into_py_any(py)?, r.7.into_py_any(py)?,
                r.8.into_py_any(py)?, r.9.into_py_any(py)?, r.10.into_py_any(py)?, r.11.into_py_any(py)?,
                r.12.into_py_any(py)?,
            ];
            lst.append(PyTuple::new(py, items)?)?;
        }
        Ok(lst.unbind())
    };
    py_out.set_item("routes", pack_routes(res.routes)?)?;
    let py_um = PyList::empty(py);
    for u in res.unmatched_clock_nets {
        let items: [PyObject; 16] = [
            u.0.into_py_any(py)?, u.1.into_py_any(py)?, u.2.into_py_any(py)?, u.3.into_py_any(py)?,
            u.4.into_py_any(py)?, u.5.into_py_any(py)?, u.6.into_py_any(py)?, u.7.into_py_any(py)?,
            u.8.into_py_any(py)?, u.9.into_py_any(py)?, u.10.into_py_any(py)?, u.11.into_py_any(py)?,
            u.12.into_py_any(py)?, u.13.into_py_any(py)?, u.14.into_py_any(py)?, u.15.into_py_any(py)?,
        ];
        py_um.append(PyTuple::new(py, items)?)?;
    }
    py_out.set_item("unmatched_clock_nets", py_um)?;
    py_out.set_item("unmatched_routes", pack_routes(res.unmatched_routes)?)?;
    py_out.set_item("next_node_id", res.next_node_id)?;
    py_out.set_item("clk_nodes_by_inst", res.clk_nodes_by_inst)?;
    py_out.set_item("leaf_clk_cells_by_inst", res.leaf_clk_cells_by_inst)?;
    py_out.set_item("root_port_nodes", res.root_port_nodes)?;
    py_out.set_item("inst_to_node_id", res.inst_to_node_id)?;
    py_out.set_item("seen_clk_sink_pins", res.seen_clk_sink_pins)?;
    Ok(py_out.unbind())
}
