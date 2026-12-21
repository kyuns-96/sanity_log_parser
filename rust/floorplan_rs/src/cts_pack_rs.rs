use pyo3::exceptions::PyValueError;
use pyo3::prelude::*;
use pyo3::types::{PyAnyMethods, PyBytes, PyList};
use rayon::prelude::*;

use crate::util::{
    build_pool, count_preceding_backslashes_pub, eq_ignore_ascii_case, parse_i64_ascii,
    strip_def_comments_and_quotes, trim_ascii, unescape_def_bytes, unescape_def_name_str,
    zlib_compress,
};

/// Tokenize a DEF route clause separating unescaped `(`, `)`, and keyword-leading `+` (like `+ROUTED`)
/// while preserving signed integer coordinates like `+100` and backslash-escaped identifiers.
fn tokenize_cts_route_clause(src: &[u8]) -> Vec<&[u8]> {
    let mut toks: Vec<&[u8]> = Vec::new();
    let n = src.len();
    let mut i = 0usize;
    while i < n {
        while i < n && src[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= n {
            break;
        }
        let b = src[i];
        if b == b'(' || b == b')' {
            toks.push(&src[i..i + 1]);
            i += 1;
            continue;
        }
        if b == b'+' && (i + 1 == n || src[i + 1].is_ascii_whitespace() || src[i + 1].is_ascii_alphabetic()) {
            toks.push(&src[i..i + 1]);
            i += 1;
            continue;
        }
        let start = i;
        while i < n {
            let c = src[i];
            if c == b'\\' && i + 1 < n {
                i += 2;
                continue;
            }
            if c.is_ascii_whitespace() || c == b'(' || c == b')' {
                break;
            }
            i += 1;
        }
        if i > start {
            toks.push(&src[start..i]);
        }
    }
    toks
}

/// Row tuple for CTS nodes:
/// (node_id, parent_id, arrival_0p1ps, sink_count, clock_id, skew_group_id, x_q, y_q, slew_0p1ps, fanout, bound_id, depth, role, flags)
type CtsNodeRow = (u32, i32, i32, u32, u16, u16, u16, u16, u16, u16, u16, u8, u8, u8);
/// Row tuple for CTS sinks:
/// (parent_node_id, arrival_0p1ps, clock_id, skew_group_id, x_q, y_q, skew_0p1ps, slew_0p1ps, bound_id, depth, flags)
type CtsSinkRow = (i32, i32, u16, u16, u16, u16, i16, u16, u16, u8, u8);
/// Row tuple for CTS routes:
/// (clock_id, x0_q, y0_q, x1_q, y1_q, depth, layer_idx, width_idx, flags)
type CtsRouteRow = (u16, u16, u16, u16, u16, u8, u8, u8, u8);

fn encode_cts_nodes_one(rows: &[CtsNodeRow], compress_level: u32) -> Result<(Vec<u8>, usize), String> {
    let n = rows.len();
    let raw_len = 4 + n * (4 * 4 + 7 * 2 + 3);
    let mut raw = Vec::with_capacity(raw_len);
    raw.extend_from_slice(&(n as u32).to_le_bytes());
    for r in rows { raw.extend_from_slice(&r.0.to_le_bytes()); }
    for r in rows { raw.extend_from_slice(&r.1.to_le_bytes()); }
    for r in rows { raw.extend_from_slice(&r.2.to_le_bytes()); }
    for r in rows { raw.extend_from_slice(&r.3.to_le_bytes()); }
    for r in rows { raw.extend_from_slice(&r.4.to_le_bytes()); }
    for r in rows { raw.extend_from_slice(&r.5.to_le_bytes()); }
    for r in rows { raw.extend_from_slice(&r.6.to_le_bytes()); }
    for r in rows { raw.extend_from_slice(&r.7.to_le_bytes()); }
    for r in rows { raw.extend_from_slice(&r.8.to_le_bytes()); }
    for r in rows { raw.extend_from_slice(&r.9.to_le_bytes()); }
    for r in rows { raw.extend_from_slice(&r.10.to_le_bytes()); }
    for r in rows { raw.push(r.11); }
    for r in rows { raw.push(r.12); }
    for r in rows { raw.push(r.13); }
    let comp = zlib_compress(&raw, compress_level)?;
    Ok((comp, raw.len()))
}

fn encode_cts_sinks_one(rows: &[CtsSinkRow], compress_level: u32) -> Result<(Vec<u8>, usize), String> {
    let n = rows.len();
    let raw_len = 4 + n * (2 * 4 + 7 * 2 + 2);
    let mut raw = Vec::with_capacity(raw_len);
    raw.extend_from_slice(&(n as u32).to_le_bytes());
    for r in rows { raw.extend_from_slice(&r.0.to_le_bytes()); }
    for r in rows { raw.extend_from_slice(&r.1.to_le_bytes()); }
    for r in rows { raw.extend_from_slice(&r.2.to_le_bytes()); }
    for r in rows { raw.extend_from_slice(&r.3.to_le_bytes()); }
    for r in rows { raw.extend_from_slice(&r.4.to_le_bytes()); }
    for r in rows { raw.extend_from_slice(&r.5.to_le_bytes()); }
    for r in rows { raw.extend_from_slice(&r.6.to_le_bytes()); }
    for r in rows { raw.extend_from_slice(&r.7.to_le_bytes()); }
    for r in rows { raw.extend_from_slice(&r.8.to_le_bytes()); }
    for r in rows { raw.push(r.9); }
    for r in rows { raw.push(r.10); }
    let comp = zlib_compress(&raw, compress_level)?;
    Ok((comp, raw.len()))
}

fn encode_cts_routes_one(rows: &[CtsRouteRow], compress_level: u32) -> Result<(Vec<u8>, usize), String> {
    let n = rows.len();
    let raw_len = 4 + n * (5 * 2 + 4);
    let mut raw = Vec::with_capacity(raw_len);
    raw.extend_from_slice(&(n as u32).to_le_bytes());
    for r in rows { raw.extend_from_slice(&r.0.to_le_bytes()); }
    for r in rows { raw.extend_from_slice(&r.1.to_le_bytes()); }
    for r in rows { raw.extend_from_slice(&r.2.to_le_bytes()); }
    for r in rows { raw.extend_from_slice(&r.3.to_le_bytes()); }
    for r in rows { raw.extend_from_slice(&r.4.to_le_bytes()); }
    for r in rows { raw.push(r.5); }
    for r in rows { raw.push(r.6); }
    for r in rows { raw.push(r.7); }
    for r in rows { raw.push(r.8); }
    let comp = zlib_compress(&raw, compress_level)?;
    Ok((comp, raw.len()))
}

fn encode_cts_sink_names_one(names: &[String], compress_level: u32) -> Result<(Vec<u8>, usize), String> {
    let n = names.len();
    let mut raw = Vec::with_capacity(4 + n * 24);
    raw.extend_from_slice(&(n as u32).to_le_bytes());
    let mut prev: Vec<u8> = Vec::new();
    for s in names {
        let cur = s.as_bytes();
        if cur.is_empty() {
            raw.extend_from_slice(&[0u8; 4]);
            continue;
        }
        let lim = prev.len().min(cur.len()).min(65535);
        let mut plen = 0usize;
        while plen < lim && prev[plen] == cur[plen] {
            plen += 1;
        }
        let mut suf = &cur[plen..];
        if suf.len() > 65535 {
            suf = &suf[..65535];
        }
        raw.extend_from_slice(&(plen as u16).to_le_bytes());
        raw.extend_from_slice(&(suf.len() as u16).to_le_bytes());
        raw.extend_from_slice(suf);
        prev.truncate(plen);
        prev.extend_from_slice(suf);
    }
    let comp = zlib_compress(&raw, compress_level)?;
    Ok((comp, raw.len()))
}

#[pyfunction]
#[pyo3(signature = (node_chunks, sink_chunks, sink_name_chunks, route_chunks, compress_level, num_threads))]
pub fn encode_cts_blocks_rs<'py>(
    py: Python<'py>,
    node_chunks: &Bound<'py, PyList>,
    sink_chunks: Vec<Vec<CtsSinkRow>>,
    sink_name_chunks: Vec<Vec<String>>,
    route_chunks: Vec<Vec<CtsRouteRow>>,
    compress_level: u32,
    num_threads: usize,
) -> PyResult<(Py<PyList>, Py<PyList>, Py<PyList>, Py<PyList>)> {
    let mut parsed_nodes: Vec<Vec<CtsNodeRow>> = Vec::with_capacity(node_chunks.len());
    for chunk_obj in node_chunks.iter() {
        let mut rows = Vec::new();
        for row_obj in chunk_obj.try_iter()? {
            let r = row_obj?;
            rows.push((
                r.get_item(0)?.extract::<u32>()?,
                r.get_item(1)?.extract::<i32>()?,
                r.get_item(2)?.extract::<i32>()?,
                r.get_item(3)?.extract::<u32>()?,
                r.get_item(4)?.extract::<u16>()?,
                r.get_item(5)?.extract::<u16>()?,
                r.get_item(6)?.extract::<u16>()?,
                r.get_item(7)?.extract::<u16>()?,
                r.get_item(8)?.extract::<u16>()?,
                r.get_item(9)?.extract::<u16>()?,
                r.get_item(10)?.extract::<u16>()?,
                r.get_item(11)?.extract::<u8>()?,
                r.get_item(12)?.extract::<u8>()?,
                r.get_item(13)?.extract::<u8>()?,
            ));
        }
        parsed_nodes.push(rows);
    }
    let (n_out, s_out, sn_out, r_out) = py
        .allow_threads(|| -> Result<_, String> {
            let pool = build_pool(num_threads)?;
            pool.install(|| {
                let n_res: Result<Vec<(Vec<u8>, usize)>, String> = parsed_nodes
                    .par_iter()
                    .map(|c| encode_cts_nodes_one(c, compress_level))
                    .collect();
                let s_res: Result<Vec<(Vec<u8>, usize)>, String> = sink_chunks
                    .par_iter()
                    .map(|c| encode_cts_sinks_one(c, compress_level))
                    .collect();
                let sn_res: Result<Vec<(Vec<u8>, usize)>, String> = sink_name_chunks
                    .par_iter()
                    .map(|c| encode_cts_sink_names_one(c, compress_level))
                    .collect();
                let r_res: Result<Vec<(Vec<u8>, usize)>, String> = route_chunks
                    .par_iter()
                    .map(|c| encode_cts_routes_one(c, compress_level))
                    .collect();
                Ok((n_res?, s_res?, sn_res?, r_res?))
            })
        })
        .map_err(PyValueError::new_err)?;

    let to_py = |items: Vec<(Vec<u8>, usize)>| -> PyResult<Py<PyList>> {
        let lst = PyList::empty(py);
        for (cb, rl) in items {
            lst.append((PyBytes::new(py, &cb).unbind(), rl))?;
        }
        Ok(lst.unbind())
    };
    Ok((to_py(n_out)?, to_py(s_out)?, to_py(sn_out)?, to_py(r_out)?))
}

/// Fast parallel parser for raw DEF `+ USE CLOCK` net statements -> (net_name, conns, segs, is_ndr, is_shield, ref_insts)
#[pyfunction]
#[pyo3(signature = (stmts, dbu, include_routes, num_threads))]
pub fn parse_cts_clock_stmts_rs<'py>(
    py: Python<'py>,
    stmts: Vec<Vec<u8>>,
    dbu: f64,
    include_routes: bool,
    num_threads: usize,
) -> PyResult<Py<PyList>> {
    type ParsedClkNet = (
        String,
        Vec<(String, String)>,
        Vec<(String, f64, f64, f64, f64)>,
        bool,
        bool,
        Vec<Vec<u8>>,
    );
    let parsed: Vec<ParsedClkNet> = py
        .allow_threads(|| -> Result<Vec<ParsedClkNet>, String> {
            let inv_dbu = 1.0 / dbu.max(1.0);
            let pool = build_pool(num_threads)?;
            Ok(pool.install(|| {
                stmts
                    .par_iter()
                    .filter_map(|stmt| {
                        let cleaned = strip_def_comments_and_quotes(stmt);
                        let st = trim_ascii(&cleaned);
                        if st.len() < 3 || st[0] != b'-' || !st[1].is_ascii_whitespace() {
                            return None;
                        }
                        let rest = trim_ascii(&st[1..]);
                        let mut i = 0usize;
                        while i < rest.len() {
                            if rest[i] == b'\\' && i + 1 < rest.len() {
                                i += 2;
                                continue;
                            }
                            if rest[i].is_ascii_whitespace() || rest[i] == b'(' {
                                break;
                            }
                            i += 1;
                        }
                        if i == 0 {
                            return None;
                        }
                        let raw_net = &rest[..i];
                        let net_name = unescape_def_name_str(raw_net);
                        let after_name = &rest[i..];

                        // Connection slice ends at first unescaped '+' (ignoring '+ SYNTHESIZED')
                        let mut conn_end = after_name.len();
                        let mut scan = 0usize;
                        while let Some(rel) = memchr::memchr(b'+', &after_name[scan..]) {
                            let p = scan + rel;
                            if (count_preceding_backslashes_pub(after_name, p) & 1) == 1 {
                                scan = p + 1;
                                continue;
                            }
                            let tail = trim_ascii(&after_name[p + 1..]);
                            if tail.len() >= 11 && eq_ignore_ascii_case(&tail[..11], b"SYNTHESIZED") {
                                scan = p + 1;
                                continue;
                            }
                            conn_end = p;
                            break;
                        }

                        // Parse `( inst pin )` pairs (skipping escaped `\(` and `\)`)
                        let cslice = &after_name[..conn_end];
                        let mut conns = Vec::new();
                        let mut ref_insts = Vec::new();
                        let mut cp = 0usize;
                        while let Some(lp_rel) = memchr::memchr(b'(', &cslice[cp..]) {
                            let lp = cp + lp_rel;
                            if (count_preceding_backslashes_pub(cslice, lp) & 1) == 1 {
                                cp = lp + 1;
                                continue;
                            }
                            let mut rp_scan = lp + 1;
                            let mut rp_opt: Option<usize> = None;
                            while let Some(rp_rel) = memchr::memchr(b')', &cslice[rp_scan..]) {
                                let cand = rp_scan + rp_rel;
                                if (count_preceding_backslashes_pub(cslice, cand) & 1) == 1 {
                                    rp_scan = cand + 1;
                                    continue;
                                }
                                rp_opt = Some(cand);
                                break;
                            }
                            let Some(rp) = rp_opt else {
                                break;
                            };
                            let inner = trim_ascii(&cslice[lp + 1..rp]);
                            cp = rp + 1;
                            let mut toks = inner.split(|&b| b.is_ascii_whitespace()).filter(|t| !t.is_empty());
                            if let (Some(ib), Some(pb)) = (toks.next(), toks.next()) {
                                let ic = unescape_def_bytes(ib);
                                let pc = unescape_def_bytes(pb);
                                if ic.as_slice() != b"PIN" {
                                    ref_insts.push(ic.clone());
                                }
                                conns.push((
                                    String::from_utf8_lossy(&ic).into_owned(),
                                    String::from_utf8_lossy(&pc).into_owned(),
                                ));
                            }
                        }

                        // Flags
                        let prop_slice = &after_name[conn_end..];
                        let prop_up = prop_slice.to_ascii_uppercase();
                        let is_ndr = memchr::memmem::find(&prop_up, b"NONDEFAULTRULE").is_some();
                        let is_shield = memchr::memmem::find(&prop_up, b"SHIELDNET").is_some();

                        // Routed segments if requested
                        let mut segs = Vec::new();
                        if include_routes && !prop_slice.is_empty() {
                            let toks = tokenize_cts_route_clause(prop_slice);
                            let mut idx = 0usize;
                            let mut cur_layer: Option<String> = None;
                            let mut prev_xy: Option<(i64, i64)> = None;
                            while idx < toks.len() {
                                let t = toks[idx];
                                if t == b"+" {
                                    if idx + 2 < toks.len()
                                        && (eq_ignore_ascii_case(toks[idx + 1], b"ROUTED")
                                            || eq_ignore_ascii_case(toks[idx + 1], b"FIXED")
                                            || eq_ignore_ascii_case(toks[idx + 1], b"COVER"))
                                    {
                                        cur_layer = Some(unescape_def_name_str(toks[idx + 2]));
                                        prev_xy = None;
                                        idx += 3;
                                        continue;
                                    } else {
                                        cur_layer = None;
                                        prev_xy = None;
                                        idx += 1;
                                        continue;
                                    }
                                }
                                if cur_layer.is_some() {
                                    if eq_ignore_ascii_case(t, b"NEW") && idx + 1 < toks.len() {
                                        cur_layer = Some(unescape_def_name_str(toks[idx + 1]));
                                        prev_xy = None;
                                        idx += 2;
                                        continue;
                                    }
                                    if eq_ignore_ascii_case(t, b"VIRTUAL") {
                                        prev_xy = None;
                                        idx += 1;
                                        continue;
                                    }
                                    if eq_ignore_ascii_case(t, b"RECT") {
                                        idx += 1;
                                        if idx + 1 < toks.len() && eq_ignore_ascii_case(toks[idx], b"MASK") {
                                            idx += 2;
                                        }
                                        if idx < toks.len() && toks[idx] == b"(" {
                                            let g0 = idx + 1;
                                            idx += 1;
                                            while idx < toks.len() && toks[idx] != b")" {
                                                idx += 1;
                                            }
                                            let n_vals = idx - g0;
                                            if idx < toks.len() {
                                                idx += 1;
                                            }
                                            if n_vals == 2 && idx < toks.len() && toks[idx] == b"(" {
                                                idx += 1;
                                                while idx < toks.len() && toks[idx] != b")" {
                                                    idx += 1;
                                                }
                                                if idx < toks.len() {
                                                    idx += 1;
                                                }
                                            }
                                        }
                                        continue;
                                    }
                                    if eq_ignore_ascii_case(t, b"MASK")
                                        || eq_ignore_ascii_case(t, b"STYLE")
                                        || eq_ignore_ascii_case(t, b"SHAPE")
                                        || eq_ignore_ascii_case(t, b"TAPERRULE")
                                    {
                                        idx = (idx + 2).min(toks.len());
                                        continue;
                                    }
                                    if t == b"(" {
                                        // Parse `( x y [ext] )`
                                        let mut close = idx + 1;
                                        while close < toks.len() && toks[close] != b")" {
                                            close += 1;
                                        }
                                        if close >= idx + 3 && close < toks.len() {
                                            let xt = toks[idx + 1];
                                            let yt = toks[idx + 2];
                                            let nx = if xt == b"*" {
                                                prev_xy.map(|p| p.0)
                                            } else {
                                                parse_i64_ascii(xt)
                                            };
                                            let ny = if yt == b"*" {
                                                prev_xy.map(|p| p.1)
                                            } else {
                                                parse_i64_ascii(yt)
                                            };
                                            if let (Some(x), Some(y)) = (nx, ny) {
                                                if let Some((px, py)) = prev_xy {
                                                    if px != x || py != y {
                                                        segs.push((
                                                            cur_layer.clone().unwrap(),
                                                            (px as f64) * inv_dbu,
                                                            (py as f64) * inv_dbu,
                                                            (x as f64) * inv_dbu,
                                                            (y as f64) * inv_dbu,
                                                        ));
                                                    }
                                                }
                                                prev_xy = Some((x, y));
                                            }
                                        }
                                        idx = (close + 1).min(toks.len());
                                        continue;
                                    }
                                }
                                idx += 1;
                            }
                        }

                        Some((net_name, conns, segs, is_ndr, is_shield, ref_insts))
                    })
                    .collect()
            }))
        })
        .map_err(PyValueError::new_err)?;

    let out = PyList::empty(py);
    for (net_name, conns, segs, is_ndr, is_shield, ref_insts) in parsed {
        let py_refs = PyList::empty(py);
        for ri in ref_insts {
            py_refs.append(PyBytes::new(py, &ri))?;
        }
        out.append((net_name, conns, segs, is_ndr, is_shield, py_refs))?;
    }
    Ok(out.unbind())
}
