//! High-throughput GIL-free Rust Schematic Cone Slicer, Common Root-Cause Finder,
//! Constant/Clock Propagation, Buffer Chain Collapsing, and Net Endpoint Lister.
//!
//! Operates directly over `RsNetlistGraph` CSR arrays and optional `RsSdcIndex` with ZERO
//! per-hop PyO3 FFI boundary crossings. Preserves 100% parity with `common/circuit/cone_engine.py`.

use pyo3::prelude::*;
use pyo3::types::{PyDict, PyList};
use rustc_hash::{FxHashMap, FxHashSet};
use std::collections::{BTreeSet, HashMap, VecDeque};

use crate::netlist_graph::{code_to_logic_kind, code_to_pin_dir, code_to_pin_role, RsNetlistGraph};
use crate::sdc_rs::{BadgeOut, RsSdcIndex};
use crate::verilog_rs::{is_clock_pin_name, is_enable_pin_name, is_select_pin_name};

const PORT_TAG_BIT: u32 = 0x8000_0000;
const NODE_ID_MASK: u32 = 0x7FFF_FFFF;

const LK_FF: u8 = 1;
const LK_LATCH: u8 = 2;
const LK_BUF: u8 = 5;
const LK_INV: u8 = 6;
const LK_TIE_HI: u8 = 13;
const LK_TIE_LO: u8 = 14;
const LK_MACRO: u8 = 15;

const PDIR_INPUT: u8 = 1;
const PDIR_OUTPUT: u8 = 2;
const PDIR_INOUT: u8 = 3;

const PROLE_CLOCK: u8 = 3;
const PROLE_SELECT: u8 = 4;
const PROLE_ENABLE: u8 = 5;
const PROLE_RESET: u8 = 6;
const PROLE_SET: u8 = 7;

#[inline]
fn round_n(v: f64, scale: f64) -> f64 {
    let r = (v * scale).round() / scale;
    if r == 0.0 { 0.0 } else { r }
}

#[inline]
fn node_key_inst(iid: usize) -> String {
    format!("I:{iid}")
}

#[inline]
fn node_key_port(pid: usize) -> String {
    format!("P:{pid}")
}

fn parse_node_key(key: &str) -> Option<(bool, usize)> {
    if let Some(rest) = key.strip_prefix("I:") {
        if !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_digit()) {
            return rest.parse::<usize>().ok().map(|id| (false, id));
        }
    } else if let Some(rest) = key.strip_prefix("P:") {
        if !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_digit()) {
            return rest.parse::<usize>().ok().map(|id| (true, id));
        }
    }
    None
}

fn is_clock_rule(gca_rule: Option<&str>) -> bool {
    let Some(r) = gca_rule else {
        return false;
    };
    if r.is_empty() {
        return false;
    }
    let u = r.to_ascii_uppercase();
    ["CLK", "GENC", "NO_CLOCK", "UNCONSTRAINED", "CLOCK", "SKEW", "PULSE"]
        .iter()
        .any(|tok| u.contains(tok))
}

fn is_case_rule(gca_rule: Option<&str>) -> bool {
    let Some(r) = gca_rule else {
        return false;
    };
    if r.is_empty() {
        return false;
    }
    let u = r.to_ascii_uppercase();
    ["CASE", "DISABLE", "CONST", "BLOCKED"]
        .iter()
        .any(|tok| u.contains(tok))
}

fn is_exception_rule(gca_rule: Option<&str>) -> bool {
    let Some(r) = gca_rule else {
        return false;
    };
    if r.is_empty() {
        return false;
    }
    let u = r.to_ascii_uppercase();
    ["EXCP", "FALSE", "MULTI", "CDC", "ASYNC", "MCP", "MAX_DELAY"]
        .iter()
        .any(|tok| u.contains(tok))
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum TargetKind {
    Port,
    Pin,
    Instance,
    Net,
}

impl TargetKind {
    fn as_str(self) -> &'static str {
        match self {
            TargetKind::Port => "port",
            TargetKind::Pin => "pin",
            TargetKind::Instance => "instance",
            TargetKind::Net => "net",
        }
    }
}

#[derive(Clone)]
struct ResolvedTarget {
    kind: TargetKind,
    node_id: usize,
    pin_name: Option<String>,
    canonical_name: String,
}

fn resolve_object_inner(
    graph: &RsNetlistGraph,
    top_module: &str,
    raw_query: &str,
) -> Option<ResolvedTarget> {
    let mut q = raw_query.trim().trim_matches(|c| c == '\'' || c == '"');
    if q.is_empty() {
        return None;
    }
    if let Some(stripped) = q.strip_prefix('\\') {
        q = stripped.trim();
    }
    let mut candidates: Vec<String> = vec![q.to_string()];
    if !top_module.is_empty() {
        let pfx = format!("{top_module}/");
        if let Some(rest) = q.strip_prefix(&pfx) {
            candidates.push(rest.to_string());
        }
    }
    if q.starts_with('/') {
        candidates.push(q.trim_start_matches('/').to_string());
    }

    for cand in &candidates {
        if let Some(&pid) = graph.port_index.get(cand.as_str()) {
            let pname = graph.port_names[pid as usize].clone();
            return Some(ResolvedTarget {
                kind: TargetKind::Port,
                node_id: pid as usize,
                pin_name: Some(pname.clone()),
                canonical_name: pname,
            });
        }
        if let Some(sl) = cand.rfind('/') {
            let inst_part = &cand[..sl];
            let pin_part = &cand[sl + 1..];
            if let Ok(iid) = graph
                .inst_names
                .binary_search_by(|s| s.as_str().cmp(inst_part))
            {
                let ps = graph.inst_pin_offsets[iid] as usize;
                let pe = graph.inst_pin_offsets[iid + 1] as usize;
                for k in ps..pe {
                    let pnm = &graph.pin_names[graph.inst_pin_name_ids[k] as usize];
                    if pnm == pin_part {
                        return Some(ResolvedTarget {
                            kind: TargetKind::Pin,
                            node_id: iid,
                            pin_name: Some(pnm.clone()),
                            canonical_name: format!("{}/{}", graph.inst_names[iid], pnm),
                        });
                    }
                }
                return Some(ResolvedTarget {
                    kind: TargetKind::Instance,
                    node_id: iid,
                    pin_name: None,
                    canonical_name: graph.inst_names[iid].clone(),
                });
            }
        }
        if let Ok(iid) = graph
            .inst_names
            .binary_search_by(|s| s.as_str().cmp(cand.as_str()))
        {
            return Some(ResolvedTarget {
                kind: TargetKind::Instance,
                node_id: iid,
                pin_name: None,
                canonical_name: graph.inst_names[iid].clone(),
            });
        }
        if let Some(nid) = graph.find_net_id_inner(cand) {
            return Some(ResolvedTarget {
                kind: TargetKind::Net,
                node_id: nid,
                pin_name: None,
                canonical_name: graph.net_names[nid].clone(),
            });
        }
    }

    // Fallback suffix/case-insensitive search (exact match with `resolve_object_fallback`)
    let low = q.to_ascii_lowercase();
    if let Some(sl) = q.rfind('/') {
        let inst_part = &q[..sl];
        let pin_part_low = q[sl + 1..].to_ascii_lowercase();
        let inst_part_low = inst_part.to_ascii_lowercase();
        let suffix = format!("/{inst_part}");
        for (iid, name) in graph.inst_names.iter().enumerate() {
            if name.ends_with(&suffix) || name.to_ascii_lowercase() == inst_part_low {
                let ps = graph.inst_pin_offsets[iid] as usize;
                let pe = graph.inst_pin_offsets[iid + 1] as usize;
                for k in ps..pe {
                    let pnm = &graph.pin_names[graph.inst_pin_name_ids[k] as usize];
                    if pnm.to_ascii_lowercase() == pin_part_low {
                        return Some(ResolvedTarget {
                            kind: TargetKind::Pin,
                            node_id: iid,
                            pin_name: Some(pnm.clone()),
                            canonical_name: format!("{name}/{pnm}"),
                        });
                    }
                }
                return Some(ResolvedTarget {
                    kind: TargetKind::Instance,
                    node_id: iid,
                    pin_name: None,
                    canonical_name: name.clone(),
                });
            }
        }
    }
    for (iid, name) in graph.inst_names.iter().enumerate() {
        if name.to_ascii_lowercase().ends_with(&low) {
            return Some(ResolvedTarget {
                kind: TargetKind::Instance,
                node_id: iid,
                pin_name: None,
                canonical_name: name.clone(),
            });
        }
    }
    for (nid, name) in graph.net_names.iter().enumerate() {
        if name.to_ascii_lowercase().ends_with(&low) {
            return Some(ResolvedTarget {
                kind: TargetKind::Net,
                node_id: nid,
                pin_name: None,
                canonical_name: name.clone(),
            });
        }
    }
    None
}

// ---------------------------------------------------------------------------
// Gate constant propagation (exact parity with cell_meta.evaluate_gate_constants)
// ---------------------------------------------------------------------------

struct GateEvalOut {
    output_const: Option<i8>,
    blocked_inputs: Vec<(String, String)>,
}

fn mux_pin_sort_key(name: &str) -> (String, u64) {
    let mut non_digits = String::with_capacity(name.len());
    let mut first_num: Option<u64> = None;
    let bytes = name.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i].is_ascii_digit() {
            let start = i;
            while i < bytes.len() && bytes[i].is_ascii_digit() {
                i += 1;
            }
            if first_num.is_none() {
                first_num = name[start..i].parse::<u64>().ok();
            }
        } else {
            let ch = name[i..].chars().next().unwrap();
            non_digits.push(ch);
            i += ch.len_utf8();
        }
    }
    (non_digits, first_num.unwrap_or(0))
}

fn evaluate_gate_constants_rs(
    logic_kind: &str,
    input_values: &[(String, Option<i8>, u8)], // (pin_name, const_val, role_code)
) -> GateEvalOut {
    if logic_kind == "TIE_HI" {
        return GateEvalOut {
            output_const: Some(1),
            blocked_inputs: Vec::new(),
        };
    }
    if logic_kind == "TIE_LO" {
        return GateEvalOut {
            output_const: Some(0),
            blocked_inputs: Vec::new(),
        };
    }
    if input_values.is_empty() {
        return GateEvalOut {
            output_const: None,
            blocked_inputs: Vec::new(),
        };
    }

    if logic_kind == "BUF" {
        return GateEvalOut {
            output_const: if input_values.len() == 1 {
                input_values[0].1
            } else {
                None
            },
            blocked_inputs: Vec::new(),
        };
    }
    if logic_kind == "INV" {
        let out = if input_values.len() == 1 {
            match input_values[0].1 {
                Some(0) => Some(1),
                Some(1) => Some(0),
                _ => None,
            }
        } else {
            None
        };
        return GateEvalOut {
            output_const: out,
            blocked_inputs: Vec::new(),
        };
    }

    if logic_kind == "AND" || logic_kind == "NAND" {
        let invert = logic_kind == "NAND";
        if let Some((ctrl, _, _)) = input_values.iter().find(|(_, v, _)| *v == Some(0)) {
            let blocked = input_values
                .iter()
                .filter(|(p, _, _)| p != ctrl)
                .map(|(p, _, _)| {
                    (
                        p.clone(),
                        format!("AND/NAND 제어 입력 {ctrl}=0에 의해 차단"),
                    )
                })
                .collect();
            return GateEvalOut {
                output_const: Some(if invert { 1 } else { 0 }),
                blocked_inputs: blocked,
            };
        }
        if input_values.iter().all(|(_, v, _)| *v == Some(1)) {
            return GateEvalOut {
                output_const: Some(if invert { 0 } else { 1 }),
                blocked_inputs: Vec::new(),
            };
        }
        return GateEvalOut {
            output_const: None,
            blocked_inputs: Vec::new(),
        };
    }

    if logic_kind == "OR" || logic_kind == "NOR" {
        let invert = logic_kind == "NOR";
        if let Some((ctrl, _, _)) = input_values.iter().find(|(_, v, _)| *v == Some(1)) {
            let blocked = input_values
                .iter()
                .filter(|(p, _, _)| p != ctrl)
                .map(|(p, _, _)| {
                    (
                        p.clone(),
                        format!("OR/NOR 제어 입력 {ctrl}=1에 의해 차단"),
                    )
                })
                .collect();
            return GateEvalOut {
                output_const: Some(if invert { 0 } else { 1 }),
                blocked_inputs: blocked,
            };
        }
        if input_values.iter().all(|(_, v, _)| *v == Some(0)) {
            return GateEvalOut {
                output_const: Some(if invert { 1 } else { 0 }),
                blocked_inputs: Vec::new(),
            };
        }
        return GateEvalOut {
            output_const: None,
            blocked_inputs: Vec::new(),
        };
    }

    if logic_kind == "XOR" || logic_kind == "XNOR" {
        if input_values
            .iter()
            .all(|(_, v, _)| matches!(v, Some(0) | Some(1)))
        {
            let mut parity = 0i8;
            for (_, v, _) in input_values {
                parity ^= v.unwrap_or(0);
            }
            return GateEvalOut {
                output_const: Some(if logic_kind == "XNOR" {
                    1 - parity
                } else {
                    parity
                }),
                blocked_inputs: Vec::new(),
            };
        }
        return GateEvalOut {
            output_const: None,
            blocked_inputs: Vec::new(),
        };
    }

    if logic_kind == "MUX" {
        let mut sel_pins: Vec<(&str, Option<i8>)> = Vec::new();
        for (p, v, role) in input_values {
            if *role == PROLE_SELECT || is_select_pin_name(&p.to_ascii_uppercase()) {
                sel_pins.push((p.as_str(), *v));
            }
        }
        let mut data_pins: Vec<(&str, Option<i8>)> = input_values
            .iter()
            .filter(|(p, _, _)| !sel_pins.iter().any(|(sp, _)| *sp == p.as_str()))
            .map(|(p, v, _)| (p.as_str(), *v))
            .collect();
        data_pins.sort_by(|a, b| mux_pin_sort_key(a.0).cmp(&mux_pin_sort_key(b.0)));

        if sel_pins.len() == 1 && matches!(sel_pins[0].1, Some(0) | Some(1)) && data_pins.len() >= 2
        {
            let (sel_pin, sel_opt) = sel_pins[0];
            let sel_val = sel_opt.unwrap();
            let (chosen, chosen_val) = data_pins[sel_val as usize];
            let blocked = data_pins
                .iter()
                .filter(|(p, _)| *p != chosen)
                .map(|(p, _)| {
                    (
                        (*p).to_string(),
                        format!("MUX 선택 핀 {sel_pin}={sel_val} (선택: {chosen})에 의해 차단"),
                    )
                })
                .collect();
            return GateEvalOut {
                output_const: chosen_val,
                blocked_inputs: blocked,
            };
        }
        return GateEvalOut {
            output_const: None,
            blocked_inputs: Vec::new(),
        };
    }

    if logic_kind == "ICG" {
        let mut en_pins: Vec<(&str, Option<i8>)> = Vec::new();
        let mut clk_pins: Vec<&str> = Vec::new();
        for (p, v, role) in input_values {
            let up = p.to_ascii_uppercase();
            if *role == PROLE_ENABLE || is_enable_pin_name(&up) {
                en_pins.push((p.as_str(), *v));
            }
            if *role == PROLE_CLOCK || is_clock_pin_name(&up) {
                clk_pins.push(p.as_str());
            }
        }
        if !en_pins.is_empty() && en_pins.iter().all(|(_, v)| *v == Some(0)) {
            let en_desc = en_pins
                .iter()
                .map(|(p, _)| format!("{p}=0"))
                .collect::<Vec<_>>()
                .join(", ");
            let blocked = clk_pins
                .into_iter()
                .map(|p| {
                    (
                        p.to_string(),
                        format!("ICG Enable 비활성({en_desc})으로 클럭 차단"),
                    )
                })
                .collect();
            return GateEvalOut {
                output_const: Some(0),
                blocked_inputs: blocked,
            };
        }
    }

    GateEvalOut {
        output_const: None,
        blocked_inputs: Vec::new(),
    }
}

// ---------------------------------------------------------------------------
// Common Root-Cause Finder (exact parity with find_common_root_cause)
// ---------------------------------------------------------------------------

#[derive(Clone)]
struct RootCauseOut {
    node_id: String,
    name: String,
    logic_kind: &'static str,
    covered_count: usize,
    sample_count: usize,
    coverage_pct: f64,
    sdc_badges: Vec<String>,
}

fn find_common_root_cause_inner(
    graph: &RsNetlistGraph,
    top_module: &str,
    sdc: Option<&RsSdcIndex>,
    raw_targets: &[String],
    max_samples: usize,
    max_depth: i32,
) -> Option<RootCauseOut> {
    let mut resolved: Vec<ResolvedTarget> = Vec::new();
    for raw in raw_targets {
        if resolved.len() >= max_samples {
            break;
        }
        if let Some(rt) = resolve_object_inner(graph, top_module, raw) {
            resolved.push(rt);
        }
    }
    if resolved.len() < 2 {
        return None;
    }

    let sample_count = resolved.len();
    let mut ancestor_counts: FxHashMap<u32, usize> = FxHashMap::default();
    let mut ancestor_min_dist: FxHashMap<u32, i32> = FxHashMap::default();
    let mut visited_order: Vec<u32> = Vec::new();

    for rt in &resolved {
        let mut start_nets: Vec<u32> = Vec::new();
        match rt.kind {
            TargetKind::Pin => {
                if let Some(ref pwant) = rt.pin_name {
                    let ps = graph.inst_pin_offsets[rt.node_id] as usize;
                    let pe = graph.inst_pin_offsets[rt.node_id + 1] as usize;
                    for k in ps..pe {
                        if graph.pin_names[graph.inst_pin_name_ids[k] as usize] == *pwant {
                            start_nets.push(graph.inst_pin_net_ids[k]);
                            break;
                        }
                    }
                }
            }
            TargetKind::Instance => {
                let ps = graph.inst_pin_offsets[rt.node_id] as usize;
                let pe = graph.inst_pin_offsets[rt.node_id + 1] as usize;
                let mut clk_nets = Vec::new();
                let mut in_nets = Vec::new();
                for k in ps..pe {
                    let dr = graph.inst_pin_dir_roles[k];
                    let d = (dr >> 4) & 0xF;
                    let r = dr & 0xF;
                    if d == PDIR_INPUT {
                        let nid = graph.inst_pin_net_ids[k];
                        in_nets.push(nid);
                        if r == PROLE_CLOCK {
                            clk_nets.push(nid);
                        }
                    }
                }
                let chosen = if !clk_nets.is_empty() { clk_nets } else { in_nets };
                start_nets.extend(chosen.into_iter().take(3));
            }
            TargetKind::Net => {
                start_nets.push(rt.node_id as u32);
            }
            TargetKind::Port => {
                start_nets.push(graph.port_nets[rt.node_id]);
            }
        }

        let mut visited_nodes: FxHashMap<u32, i32> = FxHashMap::default();
        let mut seen_nets: FxHashSet<u32> = FxHashSet::default();
        let mut q: VecDeque<(u32, i32)> = VecDeque::new();
        for nid in start_nets {
            seen_nets.insert(nid);
            q.push_back((nid, 1));
        }
        while let Some((nid, dist)) = q.pop_front() {
            if dist > max_depth {
                continue;
            }
            let ds = graph.net_drv_offsets[nid as usize] as usize;
            let de = graph.net_drv_offsets[nid as usize + 1] as usize;
            for k in ds..de {
                let tagged = graph.net_drv_node[k];
                if visited_nodes.contains_key(&tagged) {
                    continue;
                }
                visited_nodes.insert(tagged, dist);
                if (tagged & PORT_TAG_BIT) != 0 {
                    continue;
                }
                let iid = (tagged & NODE_ID_MASK) as usize;
                let lk = graph.inst_logic_kinds[iid];
                if lk == LK_FF || lk == LK_LATCH || lk == LK_MACRO {
                    continue;
                }
                let step = if lk == LK_BUF || lk == LK_INV { 0 } else { 1 };
                let ps = graph.inst_pin_offsets[iid] as usize;
                let pe = graph.inst_pin_offsets[iid + 1] as usize;
                for pk in ps..pe {
                    let dr = graph.inst_pin_dir_roles[pk];
                    let d = (dr >> 4) & 0xF;
                    let r = dr & 0xF;
                    if d == PDIR_INPUT
                        && !matches!(r, PROLE_SELECT | PROLE_ENABLE | PROLE_RESET | PROLE_SET)
                    {
                        let pnet = graph.inst_pin_net_ids[pk];
                        if seen_nets.insert(pnet) {
                            q.push_back((pnet, dist + step));
                        }
                    }
                }
            }
        }

        for (tagged, dist) in visited_nodes {
            if !ancestor_counts.contains_key(&tagged) {
                visited_order.push(tagged);
            }
            *ancestor_counts.entry(tagged).or_insert(0) += 1;
            ancestor_min_dist
                .entry(tagged)
                .and_modify(|cur| {
                    if dist < *cur {
                        *cur = dist;
                    }
                })
                .or_insert(dist);
        }
    }

    let min_req = 2usize.max((sample_count as f64 * 0.6) as usize);
    let mut best_tagged: Option<u32> = None;
    let mut best_score: (usize, i32, i32) = (0, -1, -999_999);

    // Deterministic iteration over candidate order
    visited_order.sort_unstable();
    for tagged in visited_order {
        let cnt = ancestor_counts[&tagged];
        if cnt < min_req {
            continue;
        }
        let is_port = (tagged & PORT_TAG_BIT) != 0;
        let nid = (tagged & NODE_ID_MASK) as usize;
        let kind = if is_port {
            "PORT_IN"
        } else {
            code_to_logic_kind(graph.inst_logic_kinds[nid])
        };
        if kind == "BUF" || kind == "INV" {
            continue;
        }
        let priority = match kind {
            "MUX" | "ICG" | "FF" | "LATCH" => 3,
            "AND" | "NAND" | "OR" | "NOR" => 2,
            _ => 1,
        };
        let dist = *ancestor_min_dist.get(&tagged).unwrap_or(&999);
        let score = (cnt, priority, -dist);
        if best_tagged.is_none() || score > best_score {
            best_score = score;
            best_tagged = Some(tagged);
        }
    }

    let tagged = best_tagged?;
    let is_port = (tagged & PORT_TAG_BIT) != 0;
    let nid = (tagged & NODE_ID_MASK) as usize;
    let node_id = if is_port {
        node_key_port(nid)
    } else {
        node_key_inst(nid)
    };
    let name = if is_port {
        graph.port_names[nid].clone()
    } else {
        graph.inst_names[nid].clone()
    };
    let kind = if is_port {
        "PORT_IN"
    } else {
        code_to_logic_kind(graph.inst_logic_kinds[nid])
    };
    let cnt = ancestor_counts[&tagged];
    let sdc_badges = match sdc {
        Some(s) => s
            .badges_for_object_inner(&name, is_port)
            .into_iter()
            .map(|b| b.label)
            .collect(),
        None => Vec::new(),
    };
    Some(RootCauseOut {
        node_id,
        name,
        logic_kind: kind,
        covered_count: cnt,
        sample_count,
        coverage_pct: round_n(cnt as f64 * 100.0 / sample_count as f64, 10.0),
        sdc_badges,
    })
}

fn root_cause_to_py<'py>(py: Python<'py>, rc: &RootCauseOut) -> PyResult<Py<PyDict>> {
    let d = PyDict::new(py);
    d.set_item("node_id", &rc.node_id)?;
    d.set_item("name", &rc.name)?;
    d.set_item("logic_kind", rc.logic_kind)?;
    d.set_item("covered_count", rc.covered_count)?;
    d.set_item("sample_count", rc.sample_count)?;
    d.set_item("coverage_pct", rc.coverage_pct)?;
    d.set_item("sdc_badges", &rc.sdc_badges)?;
    Ok(d.unbind())
}

#[pyfunction]
#[pyo3(signature = (graph, top_module, sdc, raw_targets, max_samples = 48, max_depth = 24))]
pub fn find_common_root_cause_rs<'py>(
    py: Python<'py>,
    graph: &RsNetlistGraph,
    top_module: &str,
    sdc: Option<&RsSdcIndex>,
    raw_targets: Vec<String>,
    max_samples: usize,
    max_depth: i32,
) -> PyResult<Option<Py<PyDict>>> {
    let tm = top_module.to_string();
    let res = py.allow_threads(|| {
        find_common_root_cause_inner(graph, &tm, sdc, &raw_targets, max_samples, max_depth)
    });
    match res {
        Some(rc) => Ok(Some(root_cause_to_py(py, &rc)?)),
        None => Ok(None),
    }
}

// ---------------------------------------------------------------------------
// Subgraph BFS + Constant/Clock Propagation + Buffer Collapsing (`extract_cone_rs`)
// ---------------------------------------------------------------------------

struct SubgraphState {
    inst_ids: FxHashSet<usize>,
    port_ids: FxHashSet<usize>,
    focus_keys: FxHashSet<String>,
    focus_pin: Option<String>,
    truncated: bool,
}

#[allow(clippy::too_many_arguments)]
fn trace_backward_nodes(
    graph: &RsNetlistGraph,
    start_nets: &[u32],
    max_depth: i32,
    max_nodes: usize,
    state: &mut SubgraphState,
    stop_at_seq: bool,
    pull_control_hops: i32,
) {
    let mut q: VecDeque<(u32, i32, bool)> = VecDeque::new();
    let mut seen_nets: FxHashSet<(u32, bool)> = FxHashSet::default();
    for &nid in start_nets {
        q.push_back((nid, 0, false));
        seen_nets.insert((nid, false));
    }

    while let Some((net_id, depth, is_ctrl)) = q.pop_front() {
        if depth > max_depth {
            continue;
        }
        let ds = graph.net_drv_offsets[net_id as usize] as usize;
        let de = graph.net_drv_offsets[net_id as usize + 1] as usize;
        let drv_cnt = de - ds;
        if drv_cnt == 0 {
            continue;
        }
        if drv_cnt > 2048 {
            state.truncated = true;
            continue;
        }
        for k in ds..de {
            if state.inst_ids.len() + state.port_ids.len() >= max_nodes {
                state.truncated = true;
                return;
            }
            let tagged = graph.net_drv_node[k];
            if (tagged & PORT_TAG_BIT) != 0 {
                state.port_ids.insert((tagged & NODE_ID_MASK) as usize);
                continue;
            }
            let iid = (tagged & NODE_ID_MASK) as usize;
            let already = !state.inst_ids.insert(iid);
            if already {
                continue;
            }
            let lk = graph.inst_logic_kinds[iid];
            if stop_at_seq
                && (lk == LK_FF || lk == LK_LATCH || lk == LK_MACRO)
                && (depth > 0 || pull_control_hops == 0)
            {
                if pull_control_hops > 0 {
                    let ps = graph.inst_pin_offsets[iid] as usize;
                    let pe = graph.inst_pin_offsets[iid + 1] as usize;
                    for pk in ps..pe {
                        let dr = graph.inst_pin_dir_roles[pk];
                        if ((dr >> 4) & 0xF) == PDIR_INPUT
                            && (dr & 0xF) == PROLE_CLOCK
                            && depth + 1 <= max_depth
                        {
                            let pnet = graph.inst_pin_net_ids[pk];
                            if seen_nets.insert((pnet, false)) {
                                q.push_back((pnet, depth + 1, false));
                            }
                        }
                    }
                }
                continue;
            }
            let next_depth = if lk == LK_BUF || lk == LK_INV {
                depth
            } else {
                depth + 1
            };
            if is_ctrl && next_depth > pull_control_hops {
                continue;
            }
            let ps = graph.inst_pin_offsets[iid] as usize;
            let pe = graph.inst_pin_offsets[iid + 1] as usize;
            for pk in ps..pe {
                let dr = graph.inst_pin_dir_roles[pk];
                let d = (dr >> 4) & 0xF;
                if d != PDIR_INPUT && d != PDIR_INOUT {
                    continue;
                }
                let r = dr & 0xF;
                let side_ctrl = is_ctrl
                    || matches!(r, PROLE_SELECT | PROLE_ENABLE | PROLE_RESET | PROLE_SET);
                let limit = if side_ctrl {
                    pull_control_hops
                } else {
                    max_depth
                };
                if next_depth <= limit {
                    let pnet = graph.inst_pin_net_ids[pk];
                    if seen_nets.insert((pnet, side_ctrl)) {
                        q.push_back((pnet, next_depth, side_ctrl));
                    }
                }
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn trace_forward_nodes(
    graph: &RsNetlistGraph,
    start_nets: &[u32],
    max_depth: i32,
    max_nodes: usize,
    state: &mut SubgraphState,
    stop_at_seq: bool,
    max_branch_root: usize,
    max_branch_deep: usize,
) {
    let mut q: VecDeque<(u32, i32)> = VecDeque::new();
    let mut seen_nets: FxHashSet<u32> = FxHashSet::default();
    for &nid in start_nets {
        q.push_back((nid, 0));
        seen_nets.insert(nid);
    }

    let multi_seed = start_nets.len() > 1;
    while let Some((net_id, depth)) = q.pop_front() {
        if depth > max_depth {
            continue;
        }
        let max_branch = if depth == 0 {
            max_branch_root
        } else {
            max_branch_deep
        };
        let ls = graph.net_ld_offsets[net_id as usize] as usize;
        let le = graph.net_ld_offsets[net_id as usize + 1] as usize;
        let load_cnt = le - ls;
        if load_cnt == 0 {
            continue;
        }
        if load_cnt > 4096 && (depth > 0 || multi_seed || load_cnt > 32768) {
            state.truncated = true;
            continue;
        }
        if load_cnt > max_branch {
            state.truncated = true;
        }
        let take_end = ls + load_cnt.min(max_branch);
        for k in ls..take_end {
            if state.inst_ids.len() + state.port_ids.len() >= max_nodes {
                state.truncated = true;
                return;
            }
            let tagged = graph.net_ld_node[k];
            if (tagged & PORT_TAG_BIT) != 0 {
                state.port_ids.insert((tagged & NODE_ID_MASK) as usize);
                continue;
            }
            let iid = (tagged & NODE_ID_MASK) as usize;
            let already = !state.inst_ids.insert(iid);
            if already {
                continue;
            }
            let lk = graph.inst_logic_kinds[iid];
            if stop_at_seq && (lk == LK_FF || lk == LK_LATCH || lk == LK_MACRO) {
                continue;
            }
            let next_depth = if lk == LK_BUF || lk == LK_INV {
                depth
            } else {
                depth + 1
            };
            if next_depth <= max_depth {
                let ps = graph.inst_pin_offsets[iid] as usize;
                let pe = graph.inst_pin_offsets[iid + 1] as usize;
                for pk in ps..pe {
                    let d = (graph.inst_pin_dir_roles[pk] >> 4) & 0xF;
                    if d == PDIR_OUTPUT || d == PDIR_INOUT {
                        let pnet = graph.inst_pin_net_ids[pk];
                        if seen_nets.insert(pnet) {
                            q.push_back((pnet, next_depth));
                        }
                    }
                }
            }
        }
    }
}

#[derive(Clone)]
struct VisPin {
    is_port: bool,
    node_id: usize,
    pin_name: String,
    dir_code: u8,
    role_code: u8,
    net_id: u32,
}

#[derive(Clone)]
struct PinViewOut {
    name: String,
    direction: &'static str,
    role: &'static str,
    net: String,
    const_val: Option<i8>,
    blocked_reason: Option<String>,
    sdc_badges: Vec<BadgeOut>,
    driver_count: usize,
    fanout_count: usize,
    unloaded_fanin: usize,
    unloaded_fanout: usize,
}

#[derive(Clone)]
struct CollapsedMemberOut {
    id: String,
    name: String,
    master: String,
    logic_kind: String,
    coords: Option<(Option<f64>, Option<f64>)>,
}

#[derive(Clone)]
struct NodeOut {
    id: String,
    name: String,
    short_name: String,
    master: String,
    logic_kind: String,
    hierarchy: String,
    is_port_node: bool,
    is_focus: bool,
    focus_pin: Option<String>,
    is_root_cause: bool,
    port_const_val: Option<i8>,
    clocks: Vec<String>,
    sdc_badges: Vec<BadgeOut>,
    total_pin_count: Option<usize>,
    hidden_pin_count: Option<usize>,
    collapsed_count: Option<usize>,
    inversion_parity: Option<&'static str>,
    collapsed_members: Option<Vec<CollapsedMemberOut>>,
    pins: Vec<PinViewOut>,
    can_expand_fanin: bool,
    can_expand_fanout: bool,
    coords: Option<(Option<f64>, Option<f64>)>,
}

#[derive(Clone)]
struct EdgeOut {
    id: String,
    source: String,
    source_pin: String,
    target: String,
    target_pin: String,
    net: String,
    signal_state: &'static str,
    const_val: Option<i8>,
    clocks: Vec<String>,
    block_reason: Option<String>,
}

#[derive(Clone)]
struct BlockingFindingOut {
    node_id: String,
    node_name: String,
    pin: String,
    net: String,
    reason: String,
    const_source: String,
}

struct ConeOutput {
    found: bool,
    query: String,
    resolved_target: Option<ResolvedTarget>,
    gca_rule: String,
    direction: &'static str,
    collapse_buffers: bool,
    collapsed_buffer_count: usize,
    truncated: bool,
    nodes: Vec<NodeOut>,
    edges: Vec<EdgeOut>,
    blocking_findings: Vec<BlockingFindingOut>,
    matched_exception_indices: Vec<usize>,
    matched_clock_group_indices: Vec<usize>,
    common_root_cause: Option<RootCauseOut>,
    cone_clocks: Vec<String>,
}

fn badge_eq(a: &BadgeOut, b: &BadgeOut) -> bool {
    a.kind == b.kind
        && a.label == b.label
        && a.detail == b.detail
        && a.value == b.value
        && a.line_ref == b.line_ref
}

fn collapse_buffer_chains_rs(
    mut nodes_order: Vec<String>,
    mut nodes_map: FxHashMap<String, NodeOut>,
    edges: Vec<EdgeOut>,
) -> (Vec<String>, FxHashMap<String, NodeOut>, Vec<EdgeOut>, usize) {
    let mut in_edges: FxHashMap<String, Vec<usize>> = FxHashMap::default();
    let mut out_edges: FxHashMap<String, Vec<usize>> = FxHashMap::default();
    for (ei, e) in edges.iter().enumerate() {
        in_edges.entry(e.target.clone()).or_default().push(ei);
        out_edges.entry(e.source.clone()).or_default().push(ei);
    }

    let mut collapsible: FxHashSet<String> = FxHashSet::default();
    for nid in &nodes_order {
        let nd = &nodes_map[nid];
        if nd.logic_kind != "BUF" && nd.logic_kind != "INV" {
            continue;
        }
        if nd.is_focus || nd.is_root_cause || !nd.sdc_badges.is_empty() {
            continue;
        }
        let ins = in_edges.get(nid).map(|v| v.as_slice()).unwrap_or(&[]);
        let outs = out_edges.get(nid).map(|v| v.as_slice()).unwrap_or(&[]);
        if ins.len() != 1 || outs.len() != 1 {
            continue;
        }
        if edges[ins[0]].signal_state == "blocked" || edges[outs[0]].signal_state == "blocked" {
            continue;
        }
        collapsible.insert(nid.clone());
    }
    if collapsible.len() < 2 {
        return (nodes_order, nodes_map, edges, 0);
    }

    let mut visited: FxHashSet<String> = FxHashSet::default();
    let mut removed_ids: FxHashSet<String> = FxHashSet::default();
    let mut new_chains: Vec<(String, NodeOut, usize, usize)> = Vec::new();
    let mut total_collapsed = 0usize;

    for nid in &nodes_order {
        if !collapsible.contains(nid) || visited.contains(nid) {
            continue;
        }
        let mut head = nid.clone();
        let mut guard = 0usize;
        while guard < 256 {
            let prev_id = &edges[in_edges[&head][0]].source;
            if collapsible.contains(prev_id) && prev_id != nid {
                head = prev_id.clone();
                guard += 1;
            } else {
                break;
            }
        }
        let mut chain: Vec<String> = Vec::new();
        let mut cur = head;
        while collapsible.contains(&cur) && visited.insert(cur.clone()) {
            chain.push(cur.clone());
            let nxt = &edges[out_edges[&cur][0]].target;
            if collapsible.contains(nxt) && !visited.contains(nxt) {
                cur = nxt.clone();
            } else {
                break;
            }
        }
        if chain.len() < 2 {
            continue;
        }

        let inv_count = chain
            .iter()
            .filter(|cid| nodes_map[cid.as_str()].logic_kind == "INV")
            .count();
        let first_in_idx = in_edges[&chain[0]][0];
        let last_out_idx = out_edges[chain.last().unwrap()][0];
        let first_in = &edges[first_in_idx];
        let last_out = &edges[last_out_idx];
        let chain_id = format!("C:{}..{}", chain[0], chain.last().unwrap());

        let mut members: Vec<CollapsedMemberOut> = Vec::with_capacity(chain.len());
        let mut clocks_set: BTreeSet<String> = BTreeSet::new();
        let mut any_has_coords = false;
        let mut sum_x = 0.0f64;
        let mut sum_y = 0.0f64;
        let mut cnt_xy = 0usize;

        for cid in &chain {
            let nd = &nodes_map[cid.as_str()];
            for c in &nd.clocks {
                clocks_set.insert(c.clone());
            }
            if let Some((ox, oy)) = nd.coords {
                any_has_coords = true;
                if let (Some(x), Some(y)) = (ox, oy) {
                    sum_x += x;
                    sum_y += y;
                    cnt_xy += 1;
                }
            }
            members.push(CollapsedMemberOut {
                id: cid.clone(),
                name: nd.name.clone(),
                master: nd.master.clone(),
                logic_kind: nd.logic_kind.clone(),
                coords: nd.coords,
            });
        }

        let parity = if inv_count % 2 == 1 { "odd" } else { "even" };
        let label = if inv_count > 0 {
            format!("BUF/INV ×{} (INV {inv_count})", chain.len())
        } else {
            format!("BUF/INV ×{}", chain.len())
        };
        let first_nd = &nodes_map[chain[0].as_str()];
        let last_nd = &nodes_map[chain.last().unwrap().as_str()];
        let coords = if any_has_coords {
            if cnt_xy > 0 {
                Some((
                    Some(round_n(sum_x / cnt_xy as f64, 1000.0)),
                    Some(round_n(sum_y / cnt_xy as f64, 1000.0)),
                ))
            } else {
                Some((None, None))
            }
        } else {
            None
        };

        let chain_node = NodeOut {
            id: chain_id.clone(),
            name: format!("{} … {}", first_nd.short_name, last_nd.short_name),
            short_name: label,
            master: format!("COLLAPSED_CHAIN({})", chain.len()),
            logic_kind: "BUF_CHAIN".to_string(),
            hierarchy: first_nd.hierarchy.clone(),
            is_port_node: false,
            is_focus: false,
            focus_pin: None,
            is_root_cause: false,
            port_const_val: None,
            clocks: clocks_set.into_iter().collect(),
            sdc_badges: Vec::new(),
            total_pin_count: None,
            hidden_pin_count: None,
            collapsed_count: Some(chain.len()),
            inversion_parity: Some(parity),
            collapsed_members: Some(members),
            pins: vec![
                PinViewOut {
                    name: "I".to_string(),
                    direction: "INPUT",
                    role: "DATA_IN",
                    net: first_in.net.clone(),
                    const_val: first_in.const_val,
                    blocked_reason: None,
                    sdc_badges: Vec::new(),
                    driver_count: 1,
                    fanout_count: 1,
                    unloaded_fanin: 0,
                    unloaded_fanout: 0,
                },
                PinViewOut {
                    name: "Z".to_string(),
                    direction: "OUTPUT",
                    role: "DATA_OUT",
                    net: last_out.net.clone(),
                    const_val: last_out.const_val,
                    blocked_reason: None,
                    sdc_badges: Vec::new(),
                    driver_count: 1,
                    fanout_count: 1,
                    unloaded_fanin: 0,
                    unloaded_fanout: 0,
                },
            ],
            can_expand_fanin: false,
            can_expand_fanout: false,
            coords,
        };

        for cid in &chain {
            removed_ids.insert(cid.clone());
        }
        total_collapsed += chain.len();
        new_chains.push((chain_id, chain_node, first_in_idx, last_out_idx));
    }

    if removed_ids.is_empty() {
        return (nodes_order, nodes_map, edges, 0);
    }

    nodes_order.retain(|id| !removed_ids.contains(id));
    for rid in &removed_ids {
        nodes_map.remove(rid);
    }
    let mut new_edges: Vec<EdgeOut> = edges
        .iter()
        .filter(|e| !removed_ids.contains(&e.source) && !removed_ids.contains(&e.target))
        .cloned()
        .collect();
    for (cid, chain_node, first_in_idx, last_out_idx) in new_chains {
        nodes_order.push(cid.clone());
        nodes_map.insert(cid.clone(), chain_node);
        let mut e_in = edges[first_in_idx].clone();
        e_in.id = format!("E:{}:{}->{cid}:I", e_in.source, e_in.source_pin);
        e_in.target = cid.clone();
        e_in.target_pin = "I".to_string();
        new_edges.push(e_in);

        let mut e_out = edges[last_out_idx].clone();
        e_out.id = format!("E:{cid}:Z->{}:{}", e_out.target, e_out.target_pin);
        e_out.source = cid;
        e_out.source_pin = "Z".to_string();
        new_edges.push(e_out);
    }

    (nodes_order, nodes_map, new_edges, total_collapsed)
}

#[allow(clippy::too_many_arguments)]
#[pyfunction]
#[pyo3(signature = (
    graph,
    top_module,
    sdc = None,
    target = None,
    targets = None,
    gca_rule = None,
    direction = "auto",
    fanin_depth = None,
    fanout_depth = None,
    max_nodes = 80,
    collapse_buffers = true,
    expand_node_id = None,
    expand_direction = "fanin",
    existing_node_ids = None,
    pin_filter = None,
    stop_at_seq = true,
    pull_control_hops = 2,
    expand_depth = None,
    max_branch = None,
    include_coords = false,
    scene_inst_xy = None,
    scene_port_xy = None,
    add_node_ids = None,
    exclude_node_ids = None,
    max_pins_per_node = None
))]
pub fn extract_cone_rs<'py>(
    py: Python<'py>,
    graph: &RsNetlistGraph,
    top_module: &str,
    sdc: Option<&RsSdcIndex>,
    target: Option<String>,
    targets: Option<Vec<String>>,
    gca_rule: Option<String>,
    direction: &str,
    fanin_depth: Option<i32>,
    fanout_depth: Option<i32>,
    max_nodes: i32,
    collapse_buffers: bool,
    expand_node_id: Option<String>,
    expand_direction: &str,
    existing_node_ids: Option<Vec<String>>,
    pin_filter: Option<String>,
    stop_at_seq: bool,
    pull_control_hops: i32,
    expand_depth: Option<i32>,
    max_branch: Option<i32>,
    include_coords: bool,
    scene_inst_xy: Option<HashMap<String, (f64, f64)>>,
    scene_port_xy: Option<HashMap<String, (f64, f64)>>,
    add_node_ids: Option<Vec<String>>,
    exclude_node_ids: Option<Vec<String>>,
    max_pins_per_node: Option<i32>,
) -> PyResult<Py<PyDict>> {
    let tm = top_module.to_string();
    let dir_s = direction.to_string();
    let exp_dir_s = expand_direction.to_string();

    let out = py.allow_threads(|| -> ConeOutput {
        let eff_max_nodes = max_nodes.clamp(12, 220) as usize;
        let mb_root = max_branch.map(|v| v.clamp(1, 64) as usize).unwrap_or(12);
        let mb_deep = if max_branch.is_some() {
            (mb_root / 2).max(1).min(mb_root)
        } else {
            6usize.min(mb_root)
        };
        let pin_cap: Option<usize> = max_pins_per_node.map(|v| v.clamp(4, 128) as usize);

        // 1. Resolve primary target and optional group root cause
        let mut resolved_primary: Option<ResolvedTarget> = target
            .as_deref()
            .filter(|s| !s.is_empty())
            .and_then(|t| resolve_object_inner(graph, &tm, t));

        let all_targets: Vec<String> = targets
            .unwrap_or_default()
            .into_iter()
            .filter(|t| !t.trim().is_empty())
            .collect();

        if resolved_primary.is_none() && !all_targets.is_empty() {
            for cand in &all_targets {
                if let Some(rt) = resolve_object_inner(graph, &tm, cand) {
                    resolved_primary = Some(rt);
                    break;
                }
            }
        }

        let common_root = if all_targets.len() >= 2 {
            find_common_root_cause_inner(graph, &tm, sdc, &all_targets, 48, 24)
        } else {
            None
        };

        let existing_list = existing_node_ids.unwrap_or_default();
        let add_list = add_node_ids.unwrap_or_default();
        let exclude_list = exclude_node_ids.unwrap_or_default();
        let has_expand = expand_node_id.as_deref().map(|s| !s.is_empty()).unwrap_or(false);

        if resolved_primary.is_none()
            && !has_expand
            && existing_list.is_empty()
            && add_list.is_empty()
        {
            let q = target
                .clone()
                .filter(|s| !s.is_empty())
                .or_else(|| all_targets.first().cloned())
                .unwrap_or_default();
            return ConeOutput {
                found: false,
                query: q,
                resolved_target: None,
                gca_rule: gca_rule.unwrap_or_default(),
                direction: "both",
                collapse_buffers,
                collapsed_buffer_count: 0,
                truncated: false,
                nodes: Vec::new(),
                edges: Vec::new(),
                blocking_findings: Vec::new(),
                matched_exception_indices: Vec::new(),
                matched_clock_group_indices: Vec::new(),
                common_root_cause: common_root,
                cone_clocks: Vec::new(),
            };
        }

        // 2. Rule-aware default depths
        let gca_ref = gca_rule.as_deref();
        let is_clk = is_clock_rule(gca_ref);
        let is_case = is_case_rule(gca_ref);
        let _is_ex = is_exception_rule(gca_ref);

        let eff_dir: &'static str = match dir_s.as_str() {
            "fanin" => "fanin",
            "fanout" => "fanout",
            "both" => "both",
            _ => {
                if is_clk {
                    "fanin"
                } else {
                    "both"
                }
            }
        };

        let f_in = fanin_depth.unwrap_or(if is_clk { 12 } else { 6 });
        let f_out = fanout_depth.unwrap_or(if is_clk {
            1
        } else if is_case {
            5
        } else {
            3
        });

        let mut state = SubgraphState {
            inst_ids: FxHashSet::default(),
            port_ids: FxHashSet::default(),
            focus_keys: FxHashSet::default(),
            focus_pin: None,
            truncated: false,
        };

        for raw_key in &existing_list {
            if let Some((is_p, nid)) = parse_node_key(raw_key) {
                if is_p && nid < graph.port_names.len() {
                    state.port_ids.insert(nid);
                } else if !is_p && nid < graph.inst_names.len() {
                    state.inst_ids.insert(nid);
                }
            }
        }

        let pf_ref = pin_filter.as_deref().filter(|s| !s.is_empty());

        if let Some(ref rt) = resolved_primary {
            let mut in_nets: Vec<u32> = Vec::new();
            let mut out_nets: Vec<u32> = Vec::new();
            let want_in = (eff_dir == "fanin" || eff_dir == "both") && f_in > 0;
            let want_out = (eff_dir == "fanout" || eff_dir == "both") && f_out > 0;

            match rt.kind {
                TargetKind::Port => {
                    state.port_ids.insert(rt.node_id);
                    state.focus_keys.insert(node_key_port(rt.node_id));
                    if want_in || want_out {
                        let nid = graph.port_nets[rt.node_id];
                        let pdir = graph.port_dirs[rt.node_id];
                        if pdir == PDIR_OUTPUT || pdir == PDIR_INOUT {
                            in_nets.push(nid);
                        }
                        if pdir == PDIR_INPUT || pdir == PDIR_INOUT {
                            out_nets.push(nid);
                        }
                    }
                }
                TargetKind::Net => {
                    in_nets.push(rt.node_id as u32);
                    out_nets.push(rt.node_id as u32);
                }
                TargetKind::Pin => {
                    state.inst_ids.insert(rt.node_id);
                    state.focus_keys.insert(node_key_inst(rt.node_id));
                    state.focus_pin = rt.pin_name.clone();
                    if want_in || want_out {
                        let ps = graph.inst_pin_offsets[rt.node_id] as usize;
                        let pe = graph.inst_pin_offsets[rt.node_id + 1] as usize;
                        let is_huge = pin_cap.map(|c| (pe - ps) > c).unwrap_or(false);
                        if let Some(ref pwant) = rt.pin_name {
                            for k in ps..pe {
                                if graph.pin_names[graph.inst_pin_name_ids[k] as usize] == *pwant {
                                    let d = (graph.inst_pin_dir_roles[k] >> 4) & 0xF;
                                    if d == PDIR_OUTPUT {
                                        out_nets.push(graph.inst_pin_net_ids[k]);
                                        if !is_huge {
                                            for ik in ps..pe {
                                                let id = (graph.inst_pin_dir_roles[ik] >> 4) & 0xF;
                                                if id == PDIR_INPUT || id == PDIR_INOUT {
                                                    in_nets.push(graph.inst_pin_net_ids[ik]);
                                                }
                                            }
                                        }
                                    } else {
                                        in_nets.push(graph.inst_pin_net_ids[k]);
                                        if !is_huge {
                                            for ok in ps..pe {
                                                let od = (graph.inst_pin_dir_roles[ok] >> 4) & 0xF;
                                                if od == PDIR_OUTPUT || od == PDIR_INOUT {
                                                    out_nets.push(graph.inst_pin_net_ids[ok]);
                                                }
                                            }
                                        }
                                    }
                                    break;
                                }
                            }
                        }
                    }
                }
                TargetKind::Instance => {
                    state.inst_ids.insert(rt.node_id);
                    state.focus_keys.insert(node_key_inst(rt.node_id));
                    if let Some(pf) = pf_ref {
                        state.focus_pin = Some(pf.to_string());
                    }
                    if want_in || want_out {
                        let ps = graph.inst_pin_offsets[rt.node_id] as usize;
                        let pe = graph.inst_pin_offsets[rt.node_id + 1] as usize;
                        let lk = graph.inst_logic_kinds[rt.node_id];
                        if let Some(pf) = pf_ref {
                            for k in ps..pe {
                                if graph.pin_names[graph.inst_pin_name_ids[k] as usize] == pf {
                                    let d = (graph.inst_pin_dir_roles[k] >> 4) & 0xF;
                                    if d == PDIR_OUTPUT {
                                        out_nets.push(graph.inst_pin_net_ids[k]);
                                    } else {
                                        in_nets.push(graph.inst_pin_net_ids[k]);
                                    }
                                }
                            }
                        } else if is_clk && (lk == LK_FF || lk == LK_LATCH || lk == LK_MACRO) {
                            let mut clk_ks = Vec::new();
                            let mut in_ks = Vec::new();
                            for k in ps..pe {
                                let dr = graph.inst_pin_dir_roles[k];
                                if ((dr >> 4) & 0xF) == PDIR_INPUT {
                                    in_ks.push(k);
                                    if (dr & 0xF) == PROLE_CLOCK {
                                        clk_ks.push(k);
                                    }
                                }
                            }
                            let chosen = if !clk_ks.is_empty() { clk_ks } else { in_ks };
                            for k in chosen {
                                in_nets.push(graph.inst_pin_net_ids[k]);
                                if state.focus_pin.is_none() {
                                    state.focus_pin = Some(
                                        graph.pin_names[graph.inst_pin_name_ids[k] as usize].clone(),
                                    );
                                }
                            }
                            for k in ps..pe {
                                if ((graph.inst_pin_dir_roles[k] >> 4) & 0xF) == PDIR_OUTPUT {
                                    out_nets.push(graph.inst_pin_net_ids[k]);
                                }
                            }
                        } else {
                            let cap_seed = if pin_cap.map(|c| (pe - ps) > c).unwrap_or(false) {
                                Some(mb_root)
                            } else {
                                None
                            };
                            for k in ps..pe {
                                let d = (graph.inst_pin_dir_roles[k] >> 4) & 0xF;
                                if d == PDIR_INPUT || d == PDIR_INOUT {
                                    if cap_seed.map(|cs| in_nets.len() >= cs).unwrap_or(false) {
                                        state.truncated = true;
                                    } else {
                                        in_nets.push(graph.inst_pin_net_ids[k]);
                                    }
                                }
                                if d == PDIR_OUTPUT || d == PDIR_INOUT {
                                    if cap_seed.map(|cs| out_nets.len() >= cs).unwrap_or(false) {
                                        state.truncated = true;
                                    } else {
                                        out_nets.push(graph.inst_pin_net_ids[k]);
                                    }
                                }
                                if let Some(cs) = cap_seed {
                                    if in_nets.len() >= cs && out_nets.len() >= cs {
                                        break;
                                    }
                                }
                            }
                        }
                    }
                }
            }

            let eff_f_in = if rt.kind == TargetKind::Net
                && f_in == 0
                && (eff_dir == "fanin" || eff_dir == "both")
            {
                1
            } else {
                f_in
            };
            let eff_f_out = if rt.kind == TargetKind::Net
                && f_out == 0
                && (eff_dir == "fanout" || eff_dir == "both")
            {
                1
            } else {
                f_out
            };

            if (eff_dir == "fanin" || eff_dir == "both") && !in_nets.is_empty() && eff_f_in > 0 {
                trace_backward_nodes(
                    graph,
                    &in_nets,
                    if pull_control_hops == 0 {
                        eff_f_in - 1
                    } else {
                        eff_f_in
                    },
                    eff_max_nodes,
                    &mut state,
                    stop_at_seq,
                    pull_control_hops,
                );
            }
            if (eff_dir == "fanout" || eff_dir == "both") && !out_nets.is_empty() && eff_f_out > 0 {
                trace_forward_nodes(
                    graph,
                    &out_nets,
                    if pull_control_hops == 0 {
                        eff_f_out - 1
                    } else {
                        eff_f_out
                    },
                    eff_max_nodes,
                    &mut state,
                    stop_at_seq,
                    mb_root,
                    mb_deep,
                );
            }
        }

        // Interactive node expansion
        if let Some(ref exp_id) = expand_node_id {
            if !exp_id.is_empty() {
                if let Some((is_p, nid)) = parse_node_key(exp_id) {
                    let mut exp_in: Vec<u32> = Vec::new();
                    let mut exp_out: Vec<u32> = Vec::new();
                    if is_p && nid < graph.port_names.len() {
                        state.port_ids.insert(nid);
                        if state.focus_keys.is_empty() {
                            state.focus_keys.insert(exp_id.clone());
                        }
                        let pnet = graph.port_nets[nid];
                        exp_in.push(pnet);
                        exp_out.push(pnet);
                    } else if !is_p && nid < graph.inst_names.len() {
                        state.inst_ids.insert(nid);
                        if state.focus_keys.is_empty() {
                            state.focus_keys.insert(exp_id.clone());
                        }
                        if let Some(pf) = pf_ref {
                            state.focus_pin = Some(pf.to_string());
                        }
                        let ps = graph.inst_pin_offsets[nid] as usize;
                        let pe = graph.inst_pin_offsets[nid + 1] as usize;
                        let cap_exp = if pf_ref.is_none()
                            && pin_cap.map(|c| (pe - ps) > c).unwrap_or(false)
                        {
                            Some(mb_root)
                        } else {
                            None
                        };
                        for k in ps..pe {
                            if let Some(pf) = pf_ref {
                                if graph.pin_names[graph.inst_pin_name_ids[k] as usize] != pf {
                                    continue;
                                }
                            }
                            let d = (graph.inst_pin_dir_roles[k] >> 4) & 0xF;
                            if d == PDIR_INPUT || d == PDIR_INOUT {
                                if cap_exp.map(|ce| exp_in.len() >= ce).unwrap_or(false) {
                                    state.truncated = true;
                                } else {
                                    exp_in.push(graph.inst_pin_net_ids[k]);
                                }
                            }
                            if d == PDIR_OUTPUT || d == PDIR_INOUT {
                                if cap_exp.map(|ce| exp_out.len() >= ce).unwrap_or(false) {
                                    state.truncated = true;
                                } else {
                                    exp_out.push(graph.inst_pin_net_ids[k]);
                                }
                            }
                            if let Some(ce) = cap_exp {
                                if exp_in.len() >= ce && exp_out.len() >= ce {
                                    break;
                                }
                            }
                        }
                    }
                    let exp_max_d = expand_depth.map(|d| (d - 1).max(0)).unwrap_or(3);
                    if (exp_dir_s == "fanin" || exp_dir_s == "both") && !exp_in.is_empty() {
                        trace_backward_nodes(
                            graph,
                            &exp_in,
                            exp_max_d,
                            eff_max_nodes,
                            &mut state,
                            false,
                            pull_control_hops,
                        );
                    }
                    if (exp_dir_s == "fanout" || exp_dir_s == "both") && !exp_out.is_empty() {
                        trace_forward_nodes(
                            graph,
                            &exp_out,
                            exp_max_d,
                            eff_max_nodes,
                            &mut state,
                            false,
                            mb_root,
                            mb_deep,
                        );
                    }
                }
            }
        }

        let mut explicitly_added: FxHashSet<String> = FxHashSet::default();
        for raw_key in &add_list {
            if let Some((is_p, nid)) = parse_node_key(raw_key) {
                if is_p && nid < graph.port_names.len() {
                    state.port_ids.insert(nid);
                    explicitly_added.insert(raw_key.clone());
                } else if !is_p && nid < graph.inst_names.len() {
                    state.inst_ids.insert(nid);
                    explicitly_added.insert(raw_key.clone());
                }
            }
        }
        for raw_key in &exclude_list {
            if explicitly_added.contains(raw_key) {
                continue;
            }
            if let Some((is_p, nid)) = parse_node_key(raw_key) {
                if is_p {
                    state.port_ids.remove(&nid);
                } else {
                    state.inst_ids.remove(&nid);
                }
            }
        }

        // 2b. Pre-index included pins & shared nets in O(included_pins)
        let mut sorted_port_ids: Vec<usize> = state.port_ids.iter().copied().collect();
        sorted_port_ids.sort_unstable();
        let mut sorted_inst_ids: Vec<usize> = state.inst_ids.iter().copied().collect();
        sorted_inst_ids.sort_unstable();

        let total_included_nodes = sorted_inst_ids.len() + sorted_port_ids.len();
        let mut inst_total_pin_count: FxHashMap<usize, usize> = FxHashMap::default();
        let mut inst_has_any_in: FxHashMap<usize, bool> = FxHashMap::default();
        let mut inst_has_any_out: FxHashMap<usize, bool> = FxHashMap::default();
        let mut included_net_drv_cnt: FxHashMap<u32, usize> = FxHashMap::default();
        let mut included_net_ld_cnt: FxHashMap<u32, usize> = FxHashMap::default();
        let mut included_net_drvs: FxHashMap<u32, Vec<VisPin>> = FxHashMap::default();
        let mut included_net_lds: FxHashMap<u32, Vec<VisPin>> = FxHashMap::default();
        let mut shared_nets_raw: FxHashSet<u32> = FxHashSet::default();
        let mut net_first_owner: FxHashMap<u32, u32> = FxHashMap::default();

        let mut register_touch = |nid: u32, owner_tagged: u32| {
            if let Some(&prev) = net_first_owner.get(&nid) {
                if prev != owner_tagged {
                    shared_nets_raw.insert(nid);
                }
            } else {
                net_first_owner.insert(nid, owner_tagged);
            }
        };

        for &pid in &sorted_port_ids {
            let nid = graph.port_nets[pid];
            let pdir = graph.port_dirs[pid];
            register_touch(nid, PORT_TAG_BIT | (pid as u32));
            let pep = VisPin {
                is_port: true,
                node_id: pid,
                pin_name: graph.port_names[pid].clone(),
                dir_code: if pdir == PDIR_INPUT {
                    PDIR_OUTPUT
                } else if pdir == PDIR_OUTPUT {
                    PDIR_INPUT
                } else {
                    PDIR_INOUT
                },
                role_code: if pdir == PDIR_INPUT {
                    2
                } else if pdir == PDIR_OUTPUT {
                    1
                } else {
                    9
                },
                net_id: nid,
            };
            if pdir == PDIR_INPUT || pdir == PDIR_INOUT {
                *included_net_drv_cnt.entry(nid).or_insert(0) += 1;
                included_net_drvs.entry(nid).or_default().push(pep.clone());
            }
            if pdir == PDIR_OUTPUT || pdir == PDIR_INOUT {
                *included_net_ld_cnt.entry(nid).or_insert(0) += 1;
                included_net_lds.entry(nid).or_default().push(pep);
            }
        }

        for &iid in &sorted_inst_ids {
            let ps = graph.inst_pin_offsets[iid] as usize;
            let pe = graph.inst_pin_offsets[iid + 1] as usize;
            let n_p = pe - ps;
            inst_total_pin_count.insert(iid, n_p);
            let mut any_in = false;
            let mut any_out = false;
            if total_included_nodes >= 2 || pin_cap.map(|c| n_p <= c).unwrap_or(true) {
                for k in ps..pe {
                    let d = (graph.inst_pin_dir_roles[k] >> 4) & 0xF;
                    let nid = graph.inst_pin_net_ids[k];
                    if d == PDIR_INPUT {
                        any_in = true;
                        *included_net_ld_cnt.entry(nid).or_insert(0) += 1;
                    } else if d == PDIR_OUTPUT {
                        any_out = true;
                        *included_net_drv_cnt.entry(nid).or_insert(0) += 1;
                    } else {
                        any_in = true;
                        any_out = true;
                        *included_net_ld_cnt.entry(nid).or_insert(0) += 1;
                        *included_net_drv_cnt.entry(nid).or_insert(0) += 1;
                    }
                    register_touch(nid, iid as u32);
                }
            } else {
                for k in ps..pe {
                    let d = (graph.inst_pin_dir_roles[k] >> 4) & 0xF;
                    if d == PDIR_INPUT {
                        any_in = true;
                    } else if d == PDIR_OUTPUT {
                        any_out = true;
                    } else {
                        any_in = true;
                        any_out = true;
                    }
                    if any_in && any_out {
                        break;
                    }
                }
            }
            inst_has_any_in.insert(iid, any_in);
            inst_has_any_out.insert(iid, any_out);
        }

        let shared_nets: FxHashSet<u32> = shared_nets_raw
            .into_iter()
            .filter(|nid| {
                included_net_drv_cnt.get(nid).copied().unwrap_or(0) > 0
                    && included_net_ld_cnt.get(nid).copied().unwrap_or(0) > 0
            })
            .collect();

        let max_connected_cap = pin_cap.unwrap_or(96).max(96);
        let mut visible_pins_by_inst: FxHashMap<usize, Vec<VisPin>> = FxHashMap::default();
        for &iid in &sorted_inst_ids {
            let nkey = node_key_inst(iid);
            let n_p = inst_total_pin_count[&iid];
            let is_huge = pin_cap.map(|c| n_p > c).unwrap_or(false);
            let mut want_pins: FxHashSet<&str> = FxHashSet::default();
            if state.focus_keys.contains(&nkey) {
                if let Some(ref fp) = state.focus_pin {
                    want_pins.insert(fp.as_str());
                }
            }
            if let Some(pf) = pf_ref {
                want_pins.insert(pf);
            }
            let ps = graph.inst_pin_offsets[iid] as usize;
            let pe = graph.inst_pin_offsets[iid + 1] as usize;
            let mut vis: Vec<VisPin> = Vec::new();
            for k in ps..pe {
                let nid = graph.inst_pin_net_ids[k];
                let pn = &graph.pin_names[graph.inst_pin_name_ids[k] as usize];
                let is_shared = shared_nets.contains(&nid);
                let is_wanted = !want_pins.is_empty() && want_pins.contains(pn.as_str());
                if is_shared || !is_huge || is_wanted {
                    let dr = graph.inst_pin_dir_roles[k];
                    let d = (dr >> 4) & 0xF;
                    let r = dr & 0xF;
                    let ep = VisPin {
                        is_port: false,
                        node_id: iid,
                        pin_name: pn.clone(),
                        dir_code: d,
                        role_code: r,
                        net_id: nid,
                    };
                    if is_shared {
                        if d == PDIR_OUTPUT || d == PDIR_INOUT {
                            included_net_drvs.entry(nid).or_default().push(ep.clone());
                        }
                        if d == PDIR_INPUT || d == PDIR_INOUT {
                            included_net_lds.entry(nid).or_default().push(ep.clone());
                        }
                    }
                    if !is_huge || vis.len() < max_connected_cap || is_wanted {
                        vis.push(ep);
                    }
                }
            }
            visible_pins_by_inst.insert(iid, vis);
        }

        // 3. Constant Propagation & Blocking Analysis
        let mut net_const: FxHashMap<u32, i8> = FxHashMap::default();
        let mut net_const_source: FxHashMap<u32, String> = FxHashMap::default();
        let mut relevant_nets: FxHashSet<u32> = shared_nets.clone();
        for &pid in &sorted_port_ids {
            relevant_nets.insert(graph.port_nets[pid]);
        }
        for &iid in &sorted_inst_ids {
            for ep in &visible_pins_by_inst[&iid] {
                relevant_nets.insert(ep.net_id);
            }
        }
        for &nid in &relevant_nets {
            let cv = graph.net_const_vals[nid as usize];
            if cv >= 0 {
                net_const.insert(nid, cv);
                net_const_source.insert(nid, "netlist_tie".to_string());
            }
        }

        let mut pin_case_override: FxHashMap<(usize, String), (i8, String)> = FxHashMap::default();
        if let Some(sdc_idx) = sdc {
            for &pid in &sorted_port_ids {
                let pname = &graph.port_names[pid];
                let (val_opt, ca_opt) = sdc_idx.case_value_for_inner(pname);
                if let (Some(val), Some(ca)) = (val_opt, ca_opt) {
                    let nid = graph.port_nets[pid];
                    net_const.insert(nid, val);
                    net_const_source.insert(
                        nid,
                        format!("SDC set_case_analysis {} ({}:{})", ca.value, ca.source_file, ca.line_no),
                    );
                }
            }
            for &iid in &sorted_inst_ids {
                let vis_eps = &visible_pins_by_inst[&iid];
                if vis_eps.is_empty() {
                    continue;
                }
                let iname = &graph.inst_names[iid];
                for ep in vis_eps {
                    let full_pin = format!("{iname}/{}", ep.pin_name);
                    let (val_opt, ca_opt) = sdc_idx.case_value_for_inner(&full_pin);
                    if let (Some(val), Some(ca)) = (val_opt, ca_opt) {
                        let src = format!(
                            "SDC set_case_analysis {} ({}:{})",
                            ca.value, ca.source_file, ca.line_no
                        );
                        pin_case_override.insert((iid, ep.pin_name.clone()), (val, src.clone()));
                        if ep.dir_code == PDIR_OUTPUT {
                            net_const.insert(ep.net_id, val);
                            net_const_source.insert(ep.net_id, src);
                        }
                    }
                }
            }
        }

        let mut blocked_inst_pins: FxHashMap<(usize, String), (String, String)> =
            FxHashMap::default();
        for _ in 0..12 {
            let mut changed = false;
            for &iid in &sorted_inst_ids {
                let vis_eps = &visible_pins_by_inst[&iid];
                if vis_eps.is_empty()
                    || pin_cap
                        .map(|c| inst_total_pin_count[&iid] > c)
                        .unwrap_or(false)
                {
                    continue;
                }
                let kind = code_to_logic_kind(graph.inst_logic_kinds[iid]);
                let mut in_vals: Vec<(String, Option<i8>, u8)> = Vec::new();
                let mut in_idx: FxHashMap<String, usize> = FxHashMap::default();
                let mut in_sources: Vec<String> = Vec::new();
                let mut seen_src: FxHashSet<String> = FxHashSet::default();
                let mut out_nets_local: Vec<u32> = Vec::new();

                for ep in vis_eps {
                    if ep.dir_code == PDIR_OUTPUT {
                        out_nets_local.push(ep.net_id);
                    } else {
                        let v = if let Some((ov, csrc)) =
                            pin_case_override.get(&(iid, ep.pin_name.clone()))
                        {
                            if seen_src.insert(csrc.clone()) {
                                in_sources.push(csrc.clone());
                            }
                            Some(*ov)
                        } else {
                            let nv = net_const.get(&ep.net_id).copied();
                            if nv.is_some() {
                                if let Some(nsrc) = net_const_source.get(&ep.net_id) {
                                    if !nsrc.is_empty() && seen_src.insert(nsrc.clone()) {
                                        in_sources.push(nsrc.clone());
                                    }
                                }
                            }
                            nv
                        };
                        if let Some(&pos) = in_idx.get(&ep.pin_name) {
                            in_vals[pos] = (ep.pin_name.clone(), v, ep.role_code);
                        } else {
                            in_idx.insert(ep.pin_name.clone(), in_vals.len());
                            in_vals.push((ep.pin_name.clone(), v, ep.role_code));
                        }
                    }
                }
                let ev = evaluate_gate_constants_rs(kind, &in_vals);
                let src_note = in_sources.join("; ");
                for (bpin, breason) in ev.blocked_inputs {
                    blocked_inst_pins.insert((iid, bpin), (breason, src_note.clone()));
                }
                if let Some(oc) = ev.output_const {
                    for onid in out_nets_local {
                        if net_const.get(&onid).copied() != Some(oc) {
                            net_const.insert(onid, oc);
                            let note = if !src_note.is_empty() {
                                src_note.clone()
                            } else {
                                format!("propagated via {} ({kind})", graph.inst_names[iid])
                            };
                            net_const_source.insert(onid, note);
                            changed = true;
                        }
                    }
                }
            }
            if !changed {
                break;
            }
        }

        let mut disabled_inst_arcs: FxHashMap<usize, Vec<(String, String, String)>> =
            FxHashMap::default();
        if let Some(sdc_idx) = sdc {
            for &iid in &sorted_inst_ids {
                let dts = sdc_idx.disable_timings_on_inner(&graph.inst_names[iid], None);
                if !dts.is_empty() {
                    disabled_inst_arcs.insert(
                        iid,
                        dts.into_iter()
                            .map(|dt| {
                                (
                                    dt.from_pin.clone(),
                                    dt.to_pin.clone(),
                                    format!("SDC set_disable_timing ({}:{})", dt.source_file, dt.line_no),
                                )
                            })
                            .collect(),
                    );
                }
            }
        }

        // 4. Forward Clock Propagation
        let mut net_clocks: FxHashMap<u32, BTreeSet<String>> = FxHashMap::default();
        for &nid in &relevant_nets {
            net_clocks.insert(nid, BTreeSet::new());
        }
        if let Some(sdc_idx) = sdc {
            for &pid in &sorted_port_ids {
                let pname = &graph.port_names[pid];
                let nid = graph.port_nets[pid];
                let entry = net_clocks.entry(nid).or_default();
                for c in sdc_idx.clocks_defined_on_inner(pname) {
                    entry.insert(c.name.clone());
                }
                for gc in sdc_idx.gen_clocks_defined_on_inner(pname) {
                    entry.insert(gc.name.clone());
                }
            }
            for &iid in &sorted_inst_ids {
                let vis_eps = &visible_pins_by_inst[&iid];
                if vis_eps.is_empty() {
                    continue;
                }
                let iname = &graph.inst_names[iid];
                for ep in vis_eps {
                    let full_pin = format!("{iname}/{}", ep.pin_name);
                    let entry = net_clocks.entry(ep.net_id).or_default();
                    for c in sdc_idx.clocks_defined_on_inner(&full_pin) {
                        entry.insert(c.name.clone());
                    }
                    for gc in sdc_idx.gen_clocks_defined_on_inner(&full_pin) {
                        entry.insert(gc.name.clone());
                    }
                }
            }
        }

        for _ in 0..16 {
            let mut changed = false;
            for &iid in &sorted_inst_ids {
                let lk = graph.inst_logic_kinds[iid];
                if matches!(lk, LK_FF | LK_LATCH | LK_MACRO | LK_TIE_HI | LK_TIE_LO) {
                    continue;
                }
                let vis_eps = &visible_pins_by_inst[&iid];
                if vis_eps.is_empty() {
                    continue;
                }
                let dt_arcs = disabled_inst_arcs
                    .get(&iid)
                    .map(|v| v.as_slice())
                    .unwrap_or(&[]);
                let mut incoming: Vec<String> = Vec::new();
                for ep in vis_eps {
                    if ep.dir_code == PDIR_OUTPUT {
                        continue;
                    }
                    if blocked_inst_pins.contains_key(&(iid, ep.pin_name.clone())) {
                        continue;
                    }
                    if dt_arcs
                        .iter()
                        .any(|(fp, _, _)| fp.is_empty() || fp == &ep.pin_name)
                    {
                        continue;
                    }
                    if let Some(clks) = net_clocks.get(&ep.net_id) {
                        for c in clks {
                            incoming.push(c.clone());
                        }
                    }
                }
                if incoming.is_empty() {
                    continue;
                }
                for ep in vis_eps {
                    if ep.dir_code == PDIR_OUTPUT {
                        if dt_arcs
                            .iter()
                            .any(|(_, tp, _)| tp.is_empty() || tp == &ep.pin_name)
                        {
                            continue;
                        }
                        let cur = net_clocks.entry(ep.net_id).or_default();
                        let before = cur.len();
                        for c in &incoming {
                            cur.insert(c.clone());
                        }
                        if cur.len() > before {
                            changed = true;
                        }
                    }
                }
            }
            if !changed {
                break;
            }
        }

        // 5. Assemble raw nodes & edges
        let has_graph_coords =
            include_coords && graph.has_coords && graph.inst_x_um.len() == graph.inst_names.len();
        let has_port_coords =
            include_coords && graph.has_coords && graph.port_x_um.len() == graph.port_names.len();
        let s_inst_xy = scene_inst_xy.as_ref();
        let s_port_xy = scene_port_xy.as_ref();

        let inst_xy = |iid: usize| -> (Option<f64>, Option<f64>) {
            if !include_coords {
                return (None, None);
            }
            if has_graph_coords {
                return (
                    Some(round_n(graph.inst_x_um[iid] as f64, 1000.0)),
                    Some(round_n(graph.inst_y_um[iid] as f64, 1000.0)),
                );
            }
            if let Some(map) = s_inst_xy {
                if let Some(&(x, y)) = map.get(&graph.inst_names[iid]) {
                    return (Some(round_n(x, 1000.0)), Some(round_n(y, 1000.0)));
                }
            }
            (None, None)
        };

        let port_xy = |pid: usize| -> (Option<f64>, Option<f64>) {
            if !include_coords {
                return (None, None);
            }
            if has_port_coords {
                return (
                    Some(round_n(graph.port_x_um[pid] as f64, 1000.0)),
                    Some(round_n(graph.port_y_um[pid] as f64, 1000.0)),
                );
            }
            if let Some(map) = s_port_xy {
                if let Some(&(x, y)) = map.get(&graph.port_names[pid]) {
                    return (Some(round_n(x, 1000.0)), Some(round_n(y, 1000.0)));
                }
            }
            (None, None)
        };

        let mut nodes_order: Vec<String> = Vec::with_capacity(total_included_nodes);
        let mut nodes_map: FxHashMap<String, NodeOut> = FxHashMap::default();
        let rc_nid = common_root.as_ref().map(|r| r.node_id.as_str());

        for &pid in &sorted_port_ids {
            let pname = &graph.port_names[pid];
            let pdir = graph.port_dirs[pid];
            let nid = graph.port_nets[pid];
            let nkey = node_key_port(pid);
            let badges = match sdc {
                Some(s) => s.badges_for_object_inner(pname, true),
                None => Vec::new(),
            };
            let lkind = if pdir == PDIR_INPUT {
                "PORT_IN"
            } else if pdir == PDIR_OUTPUT {
                "PORT_OUT"
            } else {
                "PORT_INOUT"
            };
            let drv_cnt =
                (graph.net_drv_offsets[nid as usize + 1] - graph.net_drv_offsets[nid as usize]) as usize;
            let fo_cnt =
                (graph.net_ld_offsets[nid as usize + 1] - graph.net_ld_offsets[nid as usize]) as usize;
            let unloaded_in = if pdir == PDIR_OUTPUT || pdir == PDIR_INOUT {
                drv_cnt.saturating_sub(included_net_drv_cnt.get(&nid).copied().unwrap_or(0))
            } else {
                0
            };
            let unloaded_out = if pdir == PDIR_INPUT || pdir == PDIR_INOUT {
                fo_cnt.saturating_sub(included_net_ld_cnt.get(&nid).copied().unwrap_or(0))
            } else {
                0
            };
            let clks: Vec<String> = net_clocks
                .get(&nid)
                .map(|s| s.iter().cloned().collect())
                .unwrap_or_default();
            let cval = net_const.get(&nid).copied();
            let node = NodeOut {
                id: nkey.clone(),
                name: pname.clone(),
                short_name: pname.clone(),
                master: lkind.to_string(),
                logic_kind: lkind.to_string(),
                hierarchy: "<port>".to_string(),
                is_port_node: true,
                is_focus: state.focus_keys.contains(&nkey),
                focus_pin: None,
                is_root_cause: rc_nid == Some(nkey.as_str()),
                port_const_val: cval,
                clocks: clks,
                sdc_badges: badges.clone(),
                total_pin_count: Some(1),
                hidden_pin_count: Some(0),
                collapsed_count: None,
                inversion_parity: None,
                collapsed_members: None,
                pins: vec![PinViewOut {
                    name: pname.clone(),
                    direction: if pdir == PDIR_INPUT {
                        "OUTPUT"
                    } else if pdir == PDIR_OUTPUT {
                        "INPUT"
                    } else {
                        "INOUT"
                    },
                    role: if pdir == PDIR_INPUT {
                        "DATA_OUT"
                    } else {
                        "DATA_IN"
                    },
                    net: graph.net_names[nid as usize].clone(),
                    const_val: cval,
                    blocked_reason: None,
                    sdc_badges: badges,
                    driver_count: drv_cnt,
                    fanout_count: fo_cnt,
                    unloaded_fanin: unloaded_in,
                    unloaded_fanout: unloaded_out,
                }],
                can_expand_fanin: unloaded_in > 0,
                can_expand_fanout: unloaded_out > 0,
                coords: if include_coords {
                    Some(port_xy(pid))
                } else {
                    None
                },
            };
            nodes_order.push(nkey.clone());
            nodes_map.insert(nkey, node);
        }

        for &iid in &sorted_inst_ids {
            let iname = &graph.inst_names[iid];
            let nkey = node_key_inst(iid);
            let kind = code_to_logic_kind(graph.inst_logic_kinds[iid]);
            let master = &graph.masters[graph.inst_master_ids[iid] as usize];
            let hier_raw = &graph.hierarchies[graph.inst_hier_ids[iid] as usize];
            let hier = if hier_raw.is_empty() {
                "<top>"
            } else {
                hier_raw.as_str()
            };
            let mut node_badges: Vec<BadgeOut> = match sdc {
                Some(s) => s.badges_for_object_inner(iname, false),
                None => Vec::new(),
            };
            let vis_eps = &visible_pins_by_inst[&iid];
            let total_p = inst_total_pin_count[&iid];
            let hidden_p = total_p.saturating_sub(vis_eps.len());
            let mut has_unloaded_fanin =
                hidden_p > 0 && inst_has_any_in.get(&iid).copied().unwrap_or(false);
            let mut has_unloaded_fanout =
                hidden_p > 0 && inst_has_any_out.get(&iid).copied().unwrap_or(false);
            let mut node_clks: BTreeSet<String> = BTreeSet::new();
            let mut pin_views: Vec<PinViewOut> = Vec::with_capacity(vis_eps.len());
            let dt_arcs = disabled_inst_arcs
                .get(&iid)
                .map(|v| v.as_slice())
                .unwrap_or(&[]);

            for ep in vis_eps {
                let full_pin = format!("{iname}/{}", ep.pin_name);
                let pbadges = match sdc {
                    Some(s) => s.badges_for_object_inner(&full_pin, false),
                    None => Vec::new(),
                };
                let pconst = pin_case_override
                    .get(&(iid, ep.pin_name.clone()))
                    .map(|(v, _)| *v)
                    .or_else(|| net_const.get(&ep.net_id).copied());
                let mut breason = blocked_inst_pins
                    .get(&(iid, ep.pin_name.clone()))
                    .map(|(r, _)| r.clone());
                if breason.is_none() && !dt_arcs.is_empty() {
                    for (fp, tp, dreason) in dt_arcs {
                        if (ep.dir_code == PDIR_INPUT && (fp.is_empty() || fp == &ep.pin_name))
                            || (ep.dir_code == PDIR_OUTPUT && (tp.is_empty() || tp == &ep.pin_name))
                        {
                            breason = Some(dreason.clone());
                            break;
                        }
                    }
                }
                let drv_cnt = (graph.net_drv_offsets[ep.net_id as usize + 1]
                    - graph.net_drv_offsets[ep.net_id as usize]) as usize;
                let fo_cnt = (graph.net_ld_offsets[ep.net_id as usize + 1]
                    - graph.net_ld_offsets[ep.net_id as usize]) as usize;
                let pin_unloaded_in = if ep.dir_code == PDIR_INPUT || ep.dir_code == PDIR_INOUT {
                    drv_cnt.saturating_sub(included_net_drv_cnt.get(&ep.net_id).copied().unwrap_or(0))
                } else {
                    0
                };
                let pin_unloaded_out = if ep.dir_code == PDIR_OUTPUT || ep.dir_code == PDIR_INOUT {
                    fo_cnt.saturating_sub(included_net_ld_cnt.get(&ep.net_id).copied().unwrap_or(0))
                } else {
                    0
                };
                if pin_unloaded_in > 0 {
                    has_unloaded_fanin = true;
                }
                if pin_unloaded_out > 0 {
                    has_unloaded_fanout = true;
                }
                if let Some(clks) = net_clocks.get(&ep.net_id) {
                    for c in clks {
                        node_clks.insert(c.clone());
                    }
                }
                for pb in &pbadges {
                    if !node_badges.iter().any(|nb| badge_eq(nb, pb)) {
                        node_badges.push(pb.clone());
                    }
                }
                pin_views.push(PinViewOut {
                    name: ep.pin_name.clone(),
                    direction: code_to_pin_dir(ep.dir_code),
                    role: code_to_pin_role(ep.role_code),
                    net: graph.net_names[ep.net_id as usize].clone(),
                    const_val: pconst,
                    blocked_reason: breason,
                    sdc_badges: pbadges,
                    driver_count: drv_cnt,
                    fanout_count: fo_cnt,
                    unloaded_fanin: pin_unloaded_in,
                    unloaded_fanout: pin_unloaded_out,
                });
            }

            let short_name = iname
                .rsplit('/')
                .next()
                .unwrap_or(iname.as_str())
                .to_string();
            let is_focus = state.focus_keys.contains(&nkey);
            let node = NodeOut {
                id: nkey.clone(),
                name: iname.clone(),
                short_name,
                master: master.clone(),
                logic_kind: kind.to_string(),
                hierarchy: hier.to_string(),
                is_port_node: false,
                is_focus,
                focus_pin: if is_focus {
                    state.focus_pin.clone()
                } else {
                    None
                },
                is_root_cause: rc_nid == Some(nkey.as_str()),
                port_const_val: None,
                clocks: node_clks.into_iter().collect(),
                sdc_badges: node_badges,
                total_pin_count: Some(total_p),
                hidden_pin_count: Some(hidden_p),
                collapsed_count: None,
                inversion_parity: None,
                collapsed_members: None,
                pins: pin_views,
                can_expand_fanin: has_unloaded_fanin,
                can_expand_fanout: has_unloaded_fanout,
                coords: if include_coords {
                    Some(inst_xy(iid))
                } else {
                    None
                },
            };
            nodes_order.push(nkey.clone());
            nodes_map.insert(nkey, node);
        }

        // Directed edges over sorted shared_nets
        let mut sorted_shared: Vec<u32> = shared_nets.into_iter().collect();
        sorted_shared.sort_unstable();

        let mut edges: Vec<EdgeOut> = Vec::new();
        let mut seen_edge_keys: FxHashSet<(String, String, String, String, u32)> =
            FxHashSet::default();
        let mut blocking_findings: Vec<BlockingFindingOut> = Vec::new();

        for nid in sorted_shared {
            let Some(drvs) = included_net_drvs.get(&nid) else {
                continue;
            };
            let Some(lds) = included_net_lds.get(&nid) else {
                continue;
            };
            let nname = &graph.net_names[nid as usize];
            let cval = net_const.get(&nid).copied();
            let clks: Vec<String> = net_clocks
                .get(&nid)
                .map(|s| s.iter().cloned().collect())
                .unwrap_or_default();

            for drv in drvs {
                let src_key = if drv.is_port {
                    node_key_port(drv.node_id)
                } else {
                    node_key_inst(drv.node_id)
                };
                for ld in lds {
                    let dst_key = if ld.is_port {
                        node_key_port(ld.node_id)
                    } else {
                        node_key_inst(ld.node_id)
                    };
                    if src_key == dst_key {
                        continue;
                    }
                    let ekey = (
                        src_key.clone(),
                        drv.pin_name.clone(),
                        dst_key.clone(),
                        ld.pin_name.clone(),
                        nid,
                    );
                    if !seen_edge_keys.insert(ekey) {
                        continue;
                    }

                    let mut breason: Option<String> = None;
                    let mut bsrc = net_const_source.get(&nid).cloned().unwrap_or_default();
                    if !ld.is_port {
                        if let Some((br, bs)) =
                            blocked_inst_pins.get(&(ld.node_id, ld.pin_name.clone()))
                        {
                            breason = Some(br.clone());
                            bsrc = bs.clone();
                        } else if let Some(dt_arcs) = disabled_inst_arcs.get(&ld.node_id) {
                            for (fp, _, dreason) in dt_arcs {
                                if fp.is_empty() || fp == &ld.pin_name {
                                    breason = Some(dreason.clone());
                                    bsrc = dreason.clone();
                                    break;
                                }
                            }
                        }
                    }

                    let sig_state = if let Some(ref br) = breason {
                        blocking_findings.push(BlockingFindingOut {
                            node_id: dst_key.clone(),
                            node_name: nodes_map[&dst_key].name.clone(),
                            pin: ld.pin_name.clone(),
                            net: nname.clone(),
                            reason: br.clone(),
                            const_source: bsrc,
                        });
                        "blocked"
                    } else if cval == Some(0) {
                        "constant_0"
                    } else if cval == Some(1) {
                        "constant_1"
                    } else if !clks.is_empty() {
                        "clock"
                    } else {
                        "active"
                    };

                    edges.push(EdgeOut {
                        id: format!("E:{src_key}:{}->{dst_key}:{}", drv.pin_name, ld.pin_name),
                        source: src_key.clone(),
                        source_pin: drv.pin_name.clone(),
                        target: dst_key,
                        target_pin: ld.pin_name.clone(),
                        net: nname.clone(),
                        signal_state: sig_state,
                        const_val: cval,
                        clocks: clks.clone(),
                        block_reason: breason,
                    });
                }
            }
        }

        // 6. Buffer/Inverter Chain Collapsing
        let mut collapsed_count_total = 0usize;
        if collapse_buffers {
            let (no, nm, ne, tc) = collapse_buffer_chains_rs(nodes_order, nodes_map, edges);
            nodes_order = no;
            nodes_map = nm;
            edges = ne;
            collapsed_count_total = tc;
        }

        // 7. Collect relevant SDC exceptions & clock groups
        let mut cone_names: Vec<String> = Vec::new();
        let mut cone_clocks_set: BTreeSet<String> = BTreeSet::new();
        let mut nodes_out: Vec<NodeOut> = Vec::with_capacity(nodes_order.len());
        for nid in &nodes_order {
            if let Some(nd) = nodes_map.remove(nid) {
                cone_names.push(nd.name.clone());
                for p in &nd.pins {
                    cone_names.push(format!("{}/{}", nd.name, p.name));
                }
                for c in &nd.clocks {
                    cone_clocks_set.insert(c.clone());
                }
                nodes_out.push(nd);
            }
        }
        let cone_clocks: Vec<String> = cone_clocks_set.into_iter().collect();
        let (matched_exc, matched_cg) = match sdc {
            Some(sdc_idx) => {
                let mut exc = sdc_idx.exceptions_touching_indices(&cone_names, &cone_clocks);
                exc.truncate(20);
                let clk_hash: FxHashSet<String> = cone_clocks.iter().cloned().collect();
                let mut cg = sdc_idx.clock_groups_for_indices(&clk_hash);
                cg.truncate(10);
                (exc, cg)
            }
            None => (Vec::new(), Vec::new()),
        };

        let query = target
            .filter(|s| !s.is_empty())
            .or_else(|| resolved_primary.as_ref().map(|r| r.canonical_name.clone()))
            .unwrap_or_default();

        ConeOutput {
            found: true,
            query,
            resolved_target: resolved_primary,
            gca_rule: gca_rule.unwrap_or_default(),
            direction: eff_dir,
            collapse_buffers,
            collapsed_buffer_count: collapsed_count_total,
            truncated: state.truncated,
            nodes: nodes_out,
            edges,
            blocking_findings,
            matched_exception_indices: matched_exc,
            matched_clock_group_indices: matched_cg,
            common_root_cause: common_root,
            cone_clocks,
        }
    });

    // Materialize Python dict
    let py_out = PyDict::new(py);
    py_out.set_item("found", out.found)?;
    py_out.set_item("query", &out.query)?;
    if !out.found {
        py_out.set_item("message", "지정한 핀/인스턴스/넷을 넷리스트에서 찾지 못했습니다.")?;
        py_out.set_item("nodes", PyList::empty(py))?;
        py_out.set_item("edges", PyList::empty(py))?;
        py_out.set_item("blocking_findings", PyList::empty(py))?;
        py_out.set_item("exceptions", PyList::empty(py))?;
        py_out.set_item("clock_groups", PyList::empty(py))?;
        match out.common_root_cause {
            Some(ref rc) => py_out.set_item("common_root_cause", root_cause_to_py(py, rc)?)?,
            None => py_out.set_item("common_root_cause", py.None())?,
        }
        return Ok(py_out.unbind());
    }

    match out.resolved_target {
        Some(ref rt) => {
            let rd = PyDict::new(py);
            rd.set_item("kind", rt.kind.as_str())?;
            rd.set_item("name", &rt.canonical_name)?;
            rd.set_item("pin", &rt.pin_name)?;
            py_out.set_item("resolved_target", rd)?;
        }
        None => py_out.set_item("resolved_target", py.None())?,
    }
    py_out.set_item("gca_rule", &out.gca_rule)?;
    py_out.set_item("direction", out.direction)?;
    py_out.set_item("collapse_buffers", out.collapse_buffers)?;
    py_out.set_item("collapsed_buffer_count", out.collapsed_buffer_count)?;
    py_out.set_item("truncated", out.truncated)?;

    let badges_to_py = |badges: &[BadgeOut]| -> PyResult<Py<PyList>> {
        let lst = PyList::empty(py);
        for b in badges {
            let bd = PyDict::new(py);
            bd.set_item("kind", b.kind)?;
            bd.set_item("label", &b.label)?;
            bd.set_item("detail", &b.detail)?;
            bd.set_item("value", &b.value)?;
            bd.set_item("line_ref", &b.line_ref)?;
            lst.append(bd)?;
        }
        Ok(lst.unbind())
    };

    let py_nodes = PyList::empty(py);
    for nd in &out.nodes {
        let d = PyDict::new(py);
        d.set_item("id", &nd.id)?;
        d.set_item("name", &nd.name)?;
        d.set_item("short_name", &nd.short_name)?;
        d.set_item("master", &nd.master)?;
        d.set_item("logic_kind", &nd.logic_kind)?;
        d.set_item("hierarchy", &nd.hierarchy)?;
        d.set_item("is_focus", nd.is_focus)?;
        if !nd.is_port_node && nd.collapsed_count.is_none() {
            d.set_item("focus_pin", &nd.focus_pin)?;
        }
        d.set_item("is_root_cause", nd.is_root_cause)?;
        if nd.is_port_node {
            d.set_item("const_val", nd.port_const_val)?;
        }
        d.set_item("clocks", &nd.clocks)?;
        d.set_item("sdc_badges", badges_to_py(&nd.sdc_badges)?)?;
        if let Some(tp) = nd.total_pin_count {
            d.set_item("total_pin_count", tp)?;
        }
        if let Some(hp) = nd.hidden_pin_count {
            d.set_item("hidden_pin_count", hp)?;
        }
        if let Some(cc) = nd.collapsed_count {
            d.set_item("collapsed_count", cc)?;
            d.set_item("inversion_parity", nd.inversion_parity.unwrap_or("even"))?;
            let py_mems = PyList::empty(py);
            if let Some(ref mems) = nd.collapsed_members {
                for m in mems {
                    let md = PyDict::new(py);
                    md.set_item("id", &m.id)?;
                    md.set_item("name", &m.name)?;
                    md.set_item("master", &m.master)?;
                    md.set_item("logic_kind", &m.logic_kind)?;
                    if let Some((ox, oy)) = m.coords {
                        md.set_item("x_um", ox)?;
                        md.set_item("y_um", oy)?;
                    }
                    py_mems.append(md)?;
                }
            }
            d.set_item("collapsed_members", py_mems)?;
        }
        let py_pins = PyList::empty(py);
        for p in &nd.pins {
            let pd = PyDict::new(py);
            pd.set_item("name", &p.name)?;
            pd.set_item("direction", p.direction)?;
            pd.set_item("role", p.role)?;
            pd.set_item("net", &p.net)?;
            pd.set_item("const_val", p.const_val)?;
            pd.set_item("blocked_reason", &p.blocked_reason)?;
            pd.set_item("sdc_badges", badges_to_py(&p.sdc_badges)?)?;
            pd.set_item("driver_count", p.driver_count)?;
            pd.set_item("fanout_count", p.fanout_count)?;
            pd.set_item("unloaded_fanin", p.unloaded_fanin)?;
            pd.set_item("unloaded_fanout", p.unloaded_fanout)?;
            py_pins.append(pd)?;
        }
        d.set_item("pins", py_pins)?;
        d.set_item("can_expand_fanin", nd.can_expand_fanin)?;
        d.set_item("can_expand_fanout", nd.can_expand_fanout)?;
        if let Some((ox, oy)) = nd.coords {
            d.set_item("x_um", ox)?;
            d.set_item("y_um", oy)?;
        }
        py_nodes.append(d)?;
    }
    py_out.set_item("nodes", py_nodes)?;

    let py_edges = PyList::empty(py);
    let mut blocked_edge_count = 0usize;
    for e in &out.edges {
        if e.signal_state == "blocked" {
            blocked_edge_count += 1;
        }
        let ed = PyDict::new(py);
        ed.set_item("id", &e.id)?;
        ed.set_item("source", &e.source)?;
        ed.set_item("source_pin", &e.source_pin)?;
        ed.set_item("target", &e.target)?;
        ed.set_item("target_pin", &e.target_pin)?;
        ed.set_item("net", &e.net)?;
        ed.set_item("signal_state", e.signal_state)?;
        ed.set_item("const_val", e.const_val)?;
        ed.set_item("clocks", &e.clocks)?;
        ed.set_item("block_reason", &e.block_reason)?;
        py_edges.append(ed)?;
    }
    py_out.set_item("edges", py_edges)?;

    let py_bf = PyList::empty(py);
    for bf in &out.blocking_findings {
        let bd = PyDict::new(py);
        bd.set_item("node_id", &bf.node_id)?;
        bd.set_item("node_name", &bf.node_name)?;
        bd.set_item("pin", &bf.pin)?;
        bd.set_item("net", &bf.net)?;
        bd.set_item("reason", &bf.reason)?;
        bd.set_item("const_source", &bf.const_source)?;
        py_bf.append(bd)?;
    }
    py_out.set_item("blocking_findings", py_bf)?;

    py_out.set_item("_matched_exception_indices", out.matched_exception_indices)?;
    py_out.set_item("_matched_clock_group_indices", out.matched_clock_group_indices)?;

    match out.common_root_cause {
        Some(ref rc) => py_out.set_item("common_root_cause", root_cause_to_py(py, rc)?)?,
        None => py_out.set_item("common_root_cause", py.None())?,
    }

    let stats = PyDict::new(py);
    stats.set_item("node_count", out.nodes.len())?;
    stats.set_item("edge_count", out.edges.len())?;
    stats.set_item("clock_names", &out.cone_clocks)?;
    stats.set_item("blocked_edge_count", blocked_edge_count)?;
    stats.set_item("rust_accel", true)?;
    py_out.set_item("stats", stats)?;

    Ok(py_out.unbind())
}

// ---------------------------------------------------------------------------
// Fast Net Endpoints Lister (`list_net_endpoints_rs`)
// ---------------------------------------------------------------------------

struct EpRowOut {
    node_id: String,
    name: String,
    short_name: String,
    pin: String,
    logic_kind: &'static str,
    master: String,
    x_um: Option<f64>,
    y_um: Option<f64>,
    dist_um: Option<f64>,
}

#[allow(clippy::too_many_arguments)]
#[pyfunction]
#[pyo3(signature = (
    graph,
    net_name,
    scene_inst_xy = None,
    scene_port_xy = None,
    query = "",
    sort_by = "distance",
    limit = 80
))]
pub fn list_net_endpoints_rs<'py>(
    py: Python<'py>,
    graph: &RsNetlistGraph,
    net_name: &str,
    scene_inst_xy: Option<HashMap<String, (f64, f64)>>,
    scene_port_xy: Option<HashMap<String, (f64, f64)>>,
    query: &str,
    sort_by: &str,
    limit: i32,
) -> PyResult<Py<PyDict>> {
    let clean = net_name.trim().to_string();
    let q_low = query.trim().to_lowercase();
    let sort_dist = sort_by == "distance";
    let lim = limit.clamp(1, 300) as usize;

    enum NetEpRes {
        NotFound(String),
        Found {
            net: String,
            driver_count: usize,
            load_count: usize,
            filtered_load_count: usize,
            drivers: Vec<EpRowOut>,
            loads: Vec<EpRowOut>,
        },
    }

    let res = py.allow_threads(|| -> NetEpRes {
        let mut nid_opt = graph.find_net_id_inner(&clean);
        if nid_opt.is_none() && clean.starts_with('/') {
            nid_opt = graph.find_net_id_inner(clean.trim_start_matches('/'));
        }
        let Some(nid) = nid_opt else {
            return NetEpRes::NotFound(clean.clone());
        };

        let has_graph_coords = graph.has_coords && graph.inst_x_um.len() == graph.inst_names.len();
        let has_port_coords = graph.has_coords && graph.port_x_um.len() == graph.port_names.len();
        let s_inst = scene_inst_xy.as_ref();
        let s_port = scene_port_xy.as_ref();

        let ep_xy = |is_port: bool, node_id: usize| -> (Option<f64>, Option<f64>) {
            if is_port {
                if has_port_coords {
                    return (
                        Some(round_n(graph.port_x_um[node_id] as f64, 1000.0)),
                        Some(round_n(graph.port_y_um[node_id] as f64, 1000.0)),
                    );
                }
                if let Some(m) = s_port {
                    if let Some(&(x, y)) = m.get(&graph.port_names[node_id]) {
                        return (Some(round_n(x, 1000.0)), Some(round_n(y, 1000.0)));
                    }
                }
                return (None, None);
            }
            if has_graph_coords {
                return (
                    Some(round_n(graph.inst_x_um[node_id] as f64, 1000.0)),
                    Some(round_n(graph.inst_y_um[node_id] as f64, 1000.0)),
                );
            }
            if let Some(m) = s_inst {
                if let Some(&(x, y)) = m.get(&graph.inst_names[node_id]) {
                    return (Some(round_n(x, 1000.0)), Some(round_n(y, 1000.0)));
                }
            }
            (None, None)
        };

        let serialize_ep = |tagged: u32, pin_id: u32, ref_xy: Option<(f64, f64)>| -> EpRowOut {
            let is_port = (tagged & PORT_TAG_BIT) != 0;
            let node_id = (tagged & NODE_ID_MASK) as usize;
            let (x, y) = ep_xy(is_port, node_id);
            let (name, pin, lkind, master, nkey) = if is_port {
                let nm = graph.port_names[node_id].clone();
                let pdir = graph.port_dirs[node_id];
                let lk = if pdir == PDIR_INPUT {
                    "PORT_IN"
                } else if pdir == PDIR_OUTPUT {
                    "PORT_OUT"
                } else {
                    "PORT_INOUT"
                };
                (nm.clone(), nm, lk, lk.to_string(), node_key_port(node_id))
            } else {
                let nm = graph.inst_names[node_id].clone();
                let pnm = graph.pin_names[pin_id as usize].clone();
                let lk = code_to_logic_kind(graph.inst_logic_kinds[node_id]);
                let mst = graph.masters[graph.inst_master_ids[node_id] as usize].clone();
                (nm, pnm, lk, mst, node_key_inst(node_id))
            };
            let dist = match (ref_xy, x, y) {
                (Some((rx, ry)), Some(px), Some(py)) => {
                    Some(round_n((px - rx).hypot(py - ry), 100.0))
                }
                _ => None,
            };
            let short_name = name.rsplit('/').next().unwrap_or(name.as_str()).to_string();
            EpRowOut {
                node_id: nkey,
                name,
                short_name,
                pin,
                logic_kind: lkind,
                master,
                x_um: x,
                y_um: y,
                dist_um: dist,
            }
        };

        let ds = graph.net_drv_offsets[nid] as usize;
        let de = graph.net_drv_offsets[nid + 1] as usize;
        let ls = graph.net_ld_offsets[nid] as usize;
        let le = graph.net_ld_offsets[nid + 1] as usize;

        let mut drivers_out: Vec<EpRowOut> = Vec::with_capacity(de - ds);
        let mut ref_xy: Option<(f64, f64)> = None;
        for k in ds..de {
            let row = serialize_ep(graph.net_drv_node[k], graph.net_drv_pin_id[k], None);
            if ref_xy.is_none() {
                if let (Some(x), Some(y)) = (row.x_um, row.y_um) {
                    ref_xy = Some((x, y));
                }
            }
            drivers_out.push(row);
        }

        let mut loads_all: Vec<EpRowOut> = Vec::new();
        for k in ls..le {
            let tagged = graph.net_ld_node[k];
            let pid = graph.net_ld_pin_id[k];
            if !q_low.is_empty() {
                let is_port = (tagged & PORT_TAG_BIT) != 0;
                let node_id = (tagged & NODE_ID_MASK) as usize;
                let ep_name = if is_port {
                    &graph.port_names[node_id]
                } else {
                    &graph.inst_names[node_id]
                };
                let ep_pin = if is_port {
                    &graph.port_names[pid as usize]
                } else {
                    &graph.pin_names[pid as usize]
                };
                if !ep_name.to_lowercase().contains(&q_low)
                    && !ep_pin.to_lowercase().contains(&q_low)
                {
                    let lk_low = if is_port {
                        "port".to_string()
                    } else {
                        code_to_logic_kind(graph.inst_logic_kinds[node_id]).to_ascii_lowercase()
                    };
                    if !lk_low.contains(&q_low) {
                        continue;
                    }
                }
            }
            loads_all.push(serialize_ep(tagged, pid, ref_xy));
        }

        let filtered_load_count = loads_all.len();
        if sort_dist {
            loads_all.sort_by(|a, b| {
                a.dist_um
                    .is_none()
                    .cmp(&b.dist_um.is_none())
                    .then_with(|| {
                        let da = a.dist_um.unwrap_or(0.0);
                        let db = b.dist_um.unwrap_or(0.0);
                        db.total_cmp(&da)
                    })
                    .then_with(|| a.name.cmp(&b.name))
            });
        } else {
            loads_all.sort_by(|a, b| a.name.cmp(&b.name));
        }
        drivers_out.truncate(32);
        loads_all.truncate(lim);

        NetEpRes::Found {
            net: graph.net_names[nid].clone(),
            driver_count: de - ds,
            load_count: le - ls,
            filtered_load_count,
            drivers: drivers_out,
            loads: loads_all,
        }
    });

    let py_out = PyDict::new(py);
    match res {
        NetEpRes::NotFound(q) => {
            py_out.set_item("found", false)?;
            py_out.set_item("net", q)?;
            py_out.set_item("driver_count", 0)?;
            py_out.set_item("load_count", 0)?;
            py_out.set_item("drivers", PyList::empty(py))?;
            py_out.set_item("loads", PyList::empty(py))?;
        }
        NetEpRes::Found {
            net,
            driver_count,
            load_count,
            filtered_load_count,
            drivers,
            loads,
        } => {
            let eps_to_py = |rows: &[EpRowOut]| -> PyResult<Py<PyList>> {
                let lst = PyList::empty(py);
                for r in rows {
                    let d = PyDict::new(py);
                    d.set_item("node_id", &r.node_id)?;
                    d.set_item("name", &r.name)?;
                    d.set_item("short_name", &r.short_name)?;
                    d.set_item("pin", &r.pin)?;
                    d.set_item("logic_kind", r.logic_kind)?;
                    d.set_item("master", &r.master)?;
                    d.set_item("x_um", r.x_um)?;
                    d.set_item("y_um", r.y_um)?;
                    d.set_item("dist_um", r.dist_um)?;
                    lst.append(d)?;
                }
                Ok(lst.unbind())
            };
            py_out.set_item("found", true)?;
            py_out.set_item("net", net)?;
            py_out.set_item("driver_count", driver_count)?;
            py_out.set_item("load_count", load_count)?;
            py_out.set_item("filtered_load_count", filtered_load_count)?;
            py_out.set_item("drivers", eps_to_py(&drivers)?)?;
            py_out.set_item("loads", eps_to_py(&loads)?)?;
        }
    }
    Ok(py_out.unbind())
}
