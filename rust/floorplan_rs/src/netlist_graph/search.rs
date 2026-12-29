use pyo3::exceptions::PyValueError;
use pyo3::prelude::*;
use pyo3::types::{PyDict, PyList};

use super::storage::{
    code_to_logic_kind, code_to_pin_dir, code_to_pin_role, RsNetlistGraph, PIN_DIR_INOUT,
    PIN_DIR_INPUT, PIN_DIR_OUTPUT,
};

/// Simple case-insensitive fnmatch glob matcher (`*`, `?`, `[...]`) matching Python `fnmatchcase(s.lower(), pat)`.
fn glob_match_ascii_lower(text_low: &[u8], pat_low: &[u8]) -> bool {
    let (mut ti, mut pi) = (0usize, 0usize);
    let mut star_pi: Option<usize> = None;
    let mut star_ti = 0usize;
    let tlen = text_low.len();
    let plen = pat_low.len();

    while ti < tlen {
        if pi < plen && pat_low[pi] == b'*' {
            star_pi = Some(pi);
            pi += 1;
            star_ti = ti;
        } else if pi < plen && pat_low[pi] == b'?' {
            ti += 1;
            pi += 1;
        } else if pi < plen && pat_low[pi] == b'[' {
            let mut j = pi + 1;
            let negate = j < plen && pat_low[j] == b'!';
            if negate {
                j += 1;
            }
            if j < plen && pat_low[j] == b']' {
                j += 1;
            }
            while j < plen && pat_low[j] != b']' {
                j += 1;
            }
            if j >= plen {
                if text_low[ti] == b'[' {
                    ti += 1;
                    pi += 1;
                } else if let Some(sp) = star_pi {
                    pi = sp + 1;
                    star_ti += 1;
                    ti = star_ti;
                } else {
                    return false;
                }
            } else {
                let ch = text_low[ti];
                let mut k = pi + 1 + usize::from(negate);
                let mut matched = false;
                while k < j {
                    if k + 2 < j && pat_low[k + 1] == b'-' {
                        if ch >= pat_low[k] && ch <= pat_low[k + 2] {
                            matched = true;
                        }
                        k += 3;
                    } else {
                        if ch == pat_low[k] {
                            matched = true;
                        }
                        k += 1;
                    }
                }
                if negate {
                    matched = !matched;
                }
                if matched {
                    ti += 1;
                    pi = j + 1;
                } else if let Some(sp) = star_pi {
                    pi = sp + 1;
                    star_ti += 1;
                    ti = star_ti;
                } else {
                    return false;
                }
            }
        } else if pi < plen && text_low[ti] == pat_low[pi] {
            ti += 1;
            pi += 1;
        } else if let Some(sp) = star_pi {
            pi = sp + 1;
            star_ti += 1;
            ti = star_ti;
        } else {
            return false;
        }
    }
    while pi < plen && pat_low[pi] == b'*' {
        pi += 1;
    }
    pi == plen
}

fn glob_match_chars(text_low: &[char], pat_low: &[char]) -> bool {
    let (mut ti, mut pi) = (0usize, 0usize);
    let mut star_pi: Option<usize> = None;
    let mut star_ti = 0usize;
    let tlen = text_low.len();
    let plen = pat_low.len();

    while ti < tlen {
        if pi < plen && pat_low[pi] == '*' {
            star_pi = Some(pi);
            pi += 1;
            star_ti = ti;
        } else if pi < plen && pat_low[pi] == '?' {
            ti += 1;
            pi += 1;
        } else if pi < plen && pat_low[pi] == '[' {
            let mut j = pi + 1;
            let negate = j < plen && pat_low[j] == '!';
            if negate {
                j += 1;
            }
            if j < plen && pat_low[j] == ']' {
                j += 1;
            }
            while j < plen && pat_low[j] != ']' {
                j += 1;
            }
            if j >= plen {
                if text_low[ti] == '[' {
                    ti += 1;
                    pi += 1;
                } else if let Some(sp) = star_pi {
                    pi = sp + 1;
                    star_ti += 1;
                    ti = star_ti;
                } else {
                    return false;
                }
            } else {
                let ch = text_low[ti];
                let mut k = pi + 1 + usize::from(negate);
                let mut matched = false;
                while k < j {
                    if k + 2 < j && pat_low[k + 1] == '-' {
                        if ch >= pat_low[k] && ch <= pat_low[k + 2] {
                            matched = true;
                        }
                        k += 3;
                    } else {
                        if ch == pat_low[k] {
                            matched = true;
                        }
                        k += 1;
                    }
                }
                if negate {
                    matched = !matched;
                }
                if matched {
                    ti += 1;
                    pi = j + 1;
                } else if let Some(sp) = star_pi {
                    pi = sp + 1;
                    star_ti += 1;
                    ti = star_ti;
                } else {
                    return false;
                }
            }
        } else if pi < plen && text_low[ti] == pat_low[pi] {
            ti += 1;
            pi += 1;
        } else if let Some(sp) = star_pi {
            pi = sp + 1;
            star_ti += 1;
            ti = star_ti;
        } else {
            return false;
        }
    }
    while pi < plen && pat_low[pi] == '*' {
        pi += 1;
    }
    pi == plen
}

#[inline]
fn match_ci(name: &str, pat_low: &str, pat_chars: Option<&[char]>, use_glob: bool) -> bool {
    if name.is_ascii() && pat_low.is_ascii() {
        let low = name.to_ascii_lowercase();
        if use_glob {
            glob_match_ascii_lower(low.as_bytes(), pat_low.as_bytes())
        } else {
            low.contains(pat_low)
        }
    } else {
        let low = name.to_lowercase();
        if use_glob {
            let tchars: Vec<char> = low.chars().collect();
            if let Some(pchars) = pat_chars {
                glob_match_chars(&tchars, pchars)
            } else {
                let pchars: Vec<char> = pat_low.chars().collect();
                glob_match_chars(&tchars, &pchars)
            }
        } else {
            low.contains(pat_low)
        }
    }
}

pub(super) fn search_impl<'py>(
    graph: &RsNetlistGraph,
    py: Python<'py>,
    query: &str,
    kind: &str,
    limit: usize,
) -> PyResult<Py<PyList>> {
    let q = query.trim();
    if q.is_empty() || limit == 0 {
        return Ok(PyList::empty(py).unbind());
    }
    let use_glob = q.contains('*') || q.contains('?') || q.contains('[');
    let low = q.to_lowercase();
    let pat_chars: Option<Vec<char>> = if use_glob && !low.is_ascii() {
        Some(low.chars().collect())
    } else {
        None
    };
    let kind_s = kind.to_string();

    enum Hit {
        Port(String, &'static str),
        Inst(String, String, &'static str),
        Net(String, usize, usize),
    }

    let hits = py.allow_threads(|| {
        let mut out: Vec<Hit> = Vec::with_capacity(limit.min(256));
        let pchars_ref = pat_chars.as_deref();
        if kind_s == "all" || kind_s == "port" {
            for (pid, pname) in graph.port_names.iter().enumerate() {
                if match_ci(pname, &low, pchars_ref, use_glob) {
                    out.push(Hit::Port(
                        pname.clone(),
                        code_to_pin_dir(graph.port_dirs[pid]),
                    ));
                    if out.len() >= limit {
                        return out;
                    }
                }
            }
        }
        if kind_s == "all" || kind_s == "instance" {
            let n_insts = graph.inst_count();
            let imids = graph.inst_master_ids();
            let ilks = graph.inst_logic_kinds();
            for iid in 0..n_insts {
                let iname = graph.inst_name_str(iid);
                if match_ci(iname, &low, pchars_ref, use_glob) {
                    let m = graph.masters[imids[iid] as usize].clone();
                    let lk = code_to_logic_kind(ilks[iid]);
                    out.push(Hit::Inst(iname.to_owned(), m, lk));
                    if out.len() >= limit {
                        return out;
                    }
                }
            }
        }
        if kind_s == "all" || kind_s == "net" {
            let n_nets = graph.net_count();
            let nlo = graph.net_ld_offsets();
            let ndo = graph.net_drv_offsets();
            for nid in 0..n_nets {
                let nname = graph.net_name_str(nid);
                if nname.starts_with("__CONST_") {
                    continue;
                }
                if match_ci(nname, &low, pchars_ref, use_glob) {
                    let fanout = (nlo[nid + 1] - nlo[nid]) as usize;
                    let drvs = (ndo[nid + 1] - ndo[nid]) as usize;
                    out.push(Hit::Net(nname.to_owned(), fanout, drvs));
                    if out.len() >= limit {
                        return out;
                    }
                }
            }
        }
        out
    });

    let py_out = PyList::empty(py);
    for h in hits {
        let d = PyDict::new(py);
        match h {
            Hit::Port(nm, dir) => {
                d.set_item("kind", "port")?;
                d.set_item("name", nm)?;
                d.set_item("direction", dir)?;
            }
            Hit::Inst(nm, master, lk) => {
                d.set_item("kind", "instance")?;
                d.set_item("name", nm)?;
                d.set_item("master", master)?;
                d.set_item("logic_kind", lk)?;
            }
            Hit::Net(nm, fanout, drvs) => {
                d.set_item("kind", "net")?;
                d.set_item("name", nm)?;
                d.set_item("fanout", fanout)?;
                d.set_item("driver_count", drvs)?;
            }
        }
        py_out.append(d)?;
    }
    Ok(py_out.unbind())
}

pub(super) fn resolve_object_fallback_impl(
    graph: &RsNetlistGraph,
    py: Python<'_>,
    q: &str,
) -> Option<(String, usize, String, String)> {
    let q_owned = q.to_string();
    py.allow_threads(|| {
        let low = q_owned.to_ascii_lowercase();
        let n_insts = graph.inst_count();
        let n_nets = graph.net_count();
        let ipo = graph.inst_pin_offsets();
        let ipn = graph.inst_pin_name_ids();
        if let Some(sl) = q_owned.rfind('/') {
            let inst_part = &q_owned[..sl];
            let pin_part_low = q_owned[sl + 1..].to_ascii_lowercase();
            let inst_part_low = inst_part.to_ascii_lowercase();
            let suffix = format!("/{inst_part}");
            for iid in 0..n_insts {
                let name = graph.inst_name_str(iid);
                if name.ends_with(&suffix) || name.to_ascii_lowercase() == inst_part_low {
                    let s = ipo[iid] as usize;
                    let e = ipo[iid + 1] as usize;
                    for k in s..e {
                        let pnm = &graph.pin_names[ipn[k] as usize];
                        if pnm.to_ascii_lowercase() == pin_part_low {
                            return Some((
                                "pin".to_string(),
                                iid,
                                pnm.clone(),
                                format!("{name}/{pnm}"),
                            ));
                        }
                    }
                    return Some(("instance".to_string(), iid, String::new(), name.to_owned()));
                }
            }
        }
        for iid in 0..n_insts {
            let name = graph.inst_name_str(iid);
            if name.to_ascii_lowercase().ends_with(&low) {
                return Some(("instance".to_string(), iid, String::new(), name.to_owned()));
            }
        }
        for nid in 0..n_nets {
            let name = graph.net_name_str(nid);
            if name.to_ascii_lowercase().ends_with(&low) {
                return Some(("net".to_string(), nid, String::new(), name.to_owned()));
            }
        }
        None
    })
}

pub(super) fn list_instance_pins_impl(
    graph: &RsNetlistGraph,
    py: Python<'_>,
    inst_id: usize,
    query: &str,
    direction: &str,
    offset: usize,
    limit: usize,
) -> PyResult<(
    usize,
    usize,
    Vec<(String, &'static str, &'static str, String, usize, usize)>,
)> {
    if inst_id >= graph.inst_count() {
        return Err(PyValueError::new_err("inst_id out of range"));
    }
    let q_low = query.trim().to_ascii_lowercase();
    let want_dir_code: u8 = match direction {
        "INPUT" => PIN_DIR_INPUT,
        "OUTPUT" => PIN_DIR_OUTPUT,
        "INOUT" => PIN_DIR_INOUT,
        _ => 0,
    };
    let lim = limit.clamp(1, 200);
    let res = py.allow_threads(|| {
        let ipo = graph.inst_pin_offsets();
        let ipn = graph.inst_pin_name_ids();
        let ipdr = graph.inst_pin_dir_roles();
        let ipnet = graph.inst_pin_net_ids();
        let ndo = graph.net_drv_offsets();
        let nlo = graph.net_ld_offsets();
        let s = ipo[inst_id] as usize;
        let e = ipo[inst_id + 1] as usize;
        let total_pins = e - s;
        let mut matched: Vec<usize> = Vec::with_capacity(if q_low.is_empty() {
            total_pins
        } else {
            total_pins.min(256)
        });
        for k in s..e {
            let dr = ipdr[k];
            let pdir_code = (dr >> 4) & 0xF;
            if want_dir_code != 0 && pdir_code != want_dir_code {
                continue;
            }
            if !q_low.is_empty() {
                let pnm = &graph.pin_names[ipn[k] as usize];
                if !pnm.to_ascii_lowercase().contains(&q_low) {
                    let nnm = graph.net_name_str(ipnet[k] as usize);
                    if !nnm.to_ascii_lowercase().contains(&q_low) {
                        continue;
                    }
                }
            }
            matched.push(k);
        }
        matched.sort_unstable_by(|&a, &b| {
            graph.pin_names[ipn[a] as usize].cmp(&graph.pin_names[ipn[b] as usize])
        });
        let filtered_count = matched.len();
        let page_end = (offset.saturating_add(lim)).min(filtered_count);
        let mut out = Vec::with_capacity(page_end.saturating_sub(offset));
        if offset < page_end {
            for &k in &matched[offset..page_end] {
                let dr = ipdr[k];
                let nid = ipnet[k] as usize;
                let drv_cnt = (ndo[nid + 1] - ndo[nid]) as usize;
                let fo_cnt = (nlo[nid + 1] - nlo[nid]) as usize;
                out.push((
                    graph.pin_names[ipn[k] as usize].clone(),
                    code_to_pin_dir((dr >> 4) & 0xF),
                    code_to_pin_role(dr & 0xF),
                    graph.net_name_str(nid).to_owned(),
                    drv_cnt,
                    fo_cnt,
                ));
            }
        }
        (total_pins, filtered_count, out)
    });
    Ok(res)
}
