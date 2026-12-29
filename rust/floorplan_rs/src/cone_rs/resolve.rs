use crate::netlist_graph::RsNetlistGraph;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum TargetKind {
    Port,
    Pin,
    Instance,
    Net,
}

impl TargetKind {
    pub(super) fn as_str(self) -> &'static str {
        match self {
            TargetKind::Port => "port",
            TargetKind::Pin => "pin",
            TargetKind::Instance => "instance",
            TargetKind::Net => "net",
        }
    }
}

#[derive(Clone)]
pub(super) struct ResolvedTarget {
    pub(super) kind: TargetKind,
    pub(super) node_id: usize,
    pub(super) pin_name: Option<String>,
    pub(super) canonical_name: String,
}

pub(super) fn resolve_object_inner(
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
            if let Some(iid) = graph.find_inst_id_inner(inst_part) {
                let ipo = graph.inst_pin_offsets();
                let ipn = graph.inst_pin_name_ids();
                let ps = ipo[iid] as usize;
                let pe = ipo[iid + 1] as usize;
                for k in ps..pe {
                    let pnm = &graph.pin_names[ipn[k] as usize];
                    if pnm == pin_part {
                        return Some(ResolvedTarget {
                            kind: TargetKind::Pin,
                            node_id: iid,
                            pin_name: Some(pnm.clone()),
                            canonical_name: format!("{}/{}", graph.inst_name_str(iid), pnm),
                        });
                    }
                }
                return Some(ResolvedTarget {
                    kind: TargetKind::Instance,
                    node_id: iid,
                    pin_name: None,
                    canonical_name: graph.inst_name_str(iid).to_owned(),
                });
            }
        }
        if let Some(iid) = graph.find_inst_id_inner(cand.as_str()) {
            return Some(ResolvedTarget {
                kind: TargetKind::Instance,
                node_id: iid,
                pin_name: None,
                canonical_name: graph.inst_name_str(iid).to_owned(),
            });
        }
        if let Some(nid) = graph.find_net_id_inner(cand) {
            return Some(ResolvedTarget {
                kind: TargetKind::Net,
                node_id: nid,
                pin_name: None,
                canonical_name: graph.net_name_str(nid).to_owned(),
            });
        }
    }

    let low = q.to_ascii_lowercase();
    let n_insts = graph.inst_count();
    let n_nets = graph.net_count();
    let ipo = graph.inst_pin_offsets();
    let ipn = graph.inst_pin_name_ids();
    if let Some(sl) = q.rfind('/') {
        let inst_part = &q[..sl];
        let pin_part_low = q[sl + 1..].to_ascii_lowercase();
        let inst_part_low = inst_part.to_ascii_lowercase();
        let suffix = format!("/{inst_part}");
        for iid in 0..n_insts {
            let name = graph.inst_name_str(iid);
            if name.ends_with(&suffix) || name.to_ascii_lowercase() == inst_part_low {
                let ps = ipo[iid] as usize;
                let pe = ipo[iid + 1] as usize;
                for k in ps..pe {
                    let pnm = &graph.pin_names[ipn[k] as usize];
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
                    canonical_name: name.to_owned(),
                });
            }
        }
    }
    for iid in 0..n_insts {
        let name = graph.inst_name_str(iid);
        if name.to_ascii_lowercase().ends_with(&low) {
            return Some(ResolvedTarget {
                kind: TargetKind::Instance,
                node_id: iid,
                pin_name: None,
                canonical_name: name.to_owned(),
            });
        }
    }
    for nid in 0..n_nets {
        let name = graph.net_name_str(nid);
        if name.to_ascii_lowercase().ends_with(&low) {
            return Some(ResolvedTarget {
                kind: TargetKind::Net,
                node_id: nid,
                pin_name: None,
                canonical_name: name.to_owned(),
            });
        }
    }
    None
}
