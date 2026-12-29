use pyo3::prelude::*;
use pyo3::types::PyDict;
use rustc_hash::{FxHashMap, FxHashSet};
use std::collections::VecDeque;

use crate::netlist_graph::{code_to_logic_kind, RsNetlistGraph};
use crate::sdc_rs::RsSdcIndex;
use crate::util::round_n;

use super::resolve::{resolve_object_inner, ResolvedTarget, TargetKind};
use super::{
    node_key_inst, node_key_port, LK_BUF, LK_FF, LK_INV, LK_LATCH, LK_MACRO, NODE_ID_MASK,
    PDIR_INPUT, PORT_TAG_BIT, PROLE_CLOCK, PROLE_ENABLE, PROLE_RESET, PROLE_SELECT, PROLE_SET,
};

#[derive(Clone)]
pub(super) struct RootCauseOut {
    pub(super) node_id: String,
    pub(super) name: String,
    pub(super) logic_kind: &'static str,
    pub(super) covered_count: usize,
    pub(super) sample_count: usize,
    pub(super) coverage_pct: f64,
    pub(super) sdc_badges: Vec<String>,
}

pub(super) fn find_common_root_cause_inner(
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

    let ipo = graph.inst_pin_offsets();
    let ipn = graph.inst_pin_name_ids();
    let ipdr = graph.inst_pin_dir_roles();
    let ipnet = graph.inst_pin_net_ids();
    let ilks = graph.inst_logic_kinds();
    let ndo = graph.net_drv_offsets();
    let ndn = graph.net_drv_node();

    for rt in &resolved {
        let mut start_nets: Vec<u32> = Vec::new();
        match rt.kind {
            TargetKind::Pin => {
                if let Some(ref pwant) = rt.pin_name {
                    let ps = ipo[rt.node_id] as usize;
                    let pe = ipo[rt.node_id + 1] as usize;
                    for k in ps..pe {
                        if graph.pin_names[ipn[k] as usize] == *pwant {
                            start_nets.push(ipnet[k]);
                            break;
                        }
                    }
                }
            }
            TargetKind::Instance => {
                let ps = ipo[rt.node_id] as usize;
                let pe = ipo[rt.node_id + 1] as usize;
                let mut clk_nets = Vec::new();
                let mut in_nets = Vec::new();
                for k in ps..pe {
                    let dr = ipdr[k];
                    let d = (dr >> 4) & 0xF;
                    let r = dr & 0xF;
                    if d == PDIR_INPUT {
                        let nid = ipnet[k];
                        in_nets.push(nid);
                        if r == PROLE_CLOCK {
                            clk_nets.push(nid);
                        }
                    }
                }
                let chosen = if !clk_nets.is_empty() {
                    clk_nets
                } else {
                    in_nets
                };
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
            let ds = ndo[nid as usize] as usize;
            let de = ndo[nid as usize + 1] as usize;
            for k in ds..de {
                let tagged = ndn[k];
                if visited_nodes.contains_key(&tagged) {
                    continue;
                }
                visited_nodes.insert(tagged, dist);
                if (tagged & PORT_TAG_BIT) != 0 {
                    continue;
                }
                let iid = (tagged & NODE_ID_MASK) as usize;
                let lk = ilks[iid];
                if lk == LK_FF || lk == LK_LATCH || lk == LK_MACRO {
                    continue;
                }
                let step = if lk == LK_BUF || lk == LK_INV { 0 } else { 1 };
                let ps = ipo[iid] as usize;
                let pe = ipo[iid + 1] as usize;
                for pk in ps..pe {
                    let dr = ipdr[pk];
                    let d = (dr >> 4) & 0xF;
                    let r = dr & 0xF;
                    if d == PDIR_INPUT
                        && !matches!(r, PROLE_SELECT | PROLE_ENABLE | PROLE_RESET | PROLE_SET)
                    {
                        let pnet = ipnet[pk];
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
            code_to_logic_kind(ilks[nid])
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
        graph.inst_name_str(nid).to_owned()
    };
    let kind = if is_port {
        "PORT_IN"
    } else {
        code_to_logic_kind(ilks[nid])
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

pub(super) fn root_cause_to_py<'py>(py: Python<'py>, rc: &RootCauseOut) -> PyResult<Py<PyDict>> {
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
