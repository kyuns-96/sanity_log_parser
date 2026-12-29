use pyo3::prelude::*;
use pyo3::types::{PyDict, PyList};
use std::collections::HashMap;

use crate::netlist_graph::{code_to_logic_kind, RsNetlistGraph};
use crate::util::round_n;

use super::{node_key_inst, node_key_port, NODE_ID_MASK, PDIR_INPUT, PDIR_OUTPUT, PORT_TAG_BIT};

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

        let inst_x_arr = graph.inst_x_um();
        let inst_y_arr = graph.inst_y_um();
        let ilks = graph.inst_logic_kinds();
        let imids = graph.inst_master_ids();
        let ndo = graph.net_drv_offsets();
        let ndn = graph.net_drv_node();
        let ndp = graph.net_drv_pin_id();
        let nlo = graph.net_ld_offsets();
        let nln = graph.net_ld_node();
        let nlp = graph.net_ld_pin_id();

        let has_graph_coords = graph.has_coords && inst_x_arr.len() == graph.inst_count();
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
                    Some(round_n(inst_x_arr[node_id] as f64, 1000.0)),
                    Some(round_n(inst_y_arr[node_id] as f64, 1000.0)),
                );
            }
            if let Some(m) = s_inst {
                if let Some(&(x, y)) = m.get(graph.inst_name_str(node_id)) {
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
                let nm = graph.inst_name_str(node_id).to_owned();
                let pnm = graph.pin_names[pin_id as usize].clone();
                let lk = code_to_logic_kind(ilks[node_id]);
                let mst = graph.masters[imids[node_id] as usize].clone();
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

        let ds = ndo[nid] as usize;
        let de = ndo[nid + 1] as usize;
        let ls = nlo[nid] as usize;
        let le = nlo[nid + 1] as usize;

        let mut drivers_out: Vec<EpRowOut> = Vec::with_capacity(de - ds);
        let mut ref_xy: Option<(f64, f64)> = None;
        for k in ds..de {
            let row = serialize_ep(ndn[k], ndp[k], None);
            if ref_xy.is_none() {
                if let (Some(x), Some(y)) = (row.x_um, row.y_um) {
                    ref_xy = Some((x, y));
                }
            }
            drivers_out.push(row);
        }

        let mut loads_all: Vec<EpRowOut> = Vec::new();
        for k in ls..le {
            let tagged = nln[k];
            let pid = nlp[k];
            if !q_low.is_empty() {
                let is_port = (tagged & PORT_TAG_BIT) != 0;
                let node_id = (tagged & NODE_ID_MASK) as usize;
                let ep_name = if is_port {
                    graph.port_names[node_id].as_str()
                } else {
                    graph.inst_name_str(node_id)
                };
                let ep_pin = if is_port {
                    graph.port_names[pid as usize].as_str()
                } else {
                    graph.pin_names[pid as usize].as_str()
                };
                if !ep_name.to_lowercase().contains(&q_low)
                    && !ep_pin.to_lowercase().contains(&q_low)
                {
                    let lk_low = if is_port {
                        "port".to_string()
                    } else {
                        code_to_logic_kind(ilks[node_id]).to_ascii_lowercase()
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
            net: graph.net_name_str(nid).to_owned(),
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
