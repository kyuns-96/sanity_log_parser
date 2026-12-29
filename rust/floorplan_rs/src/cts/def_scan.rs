use memchr::memmem;
use memmap2::MmapOptions;
use pyo3::exceptions::PyValueError;
use pyo3::prelude::*;
use pyo3::types::{PyBytes, PyList};
use rayon::prelude::*;
use rustc_hash::FxHashSet;
use std::collections::HashMap;
use std::fs::File;
use std::path::Path;

use crate::util::{
    build_pool, count_preceding_backslashes_pub, eq_ignore_ascii_case, parse_comp_placement,
    parse_i64_ascii, round4, round_even, split_mmap_semicolon_ranges,
    stream_def_gz_section_chunks, strip_def_comments_and_quotes, trim_ascii, unescape_def_bytes,
    unescape_def_name_str,
};

use super::classify::{is_macro_clk_pin, is_word_byte, norm_inst_key};

// ---------------------------------------------------------------------------
// Shared DEF NETS clause helpers (`+ USE CLOCK`, connection boundary, `ROUTED`)
// ---------------------------------------------------------------------------

fn stmt_has_use_clock(stmt: &[u8]) -> bool {
    if memmem::find(stmt, b"CLOCK").is_none() && memmem::find(stmt, b"clock").is_none() {
        return false;
    }
    let mut p = 0usize;
    while let Some(rel) = memchr::memchr(b'+', &stmt[p..]) {
        let mut q = p + rel + 1;
        while q < stmt.len() && stmt[q].is_ascii_whitespace() {
            q += 1;
        }
        if q + 3 <= stmt.len()
            && eq_ignore_ascii_case(&stmt[q..q + 3], b"USE")
            && q + 3 < stmt.len()
            && stmt[q + 3].is_ascii_whitespace()
        {
            q += 3;
            while q < stmt.len() && stmt[q].is_ascii_whitespace() {
                q += 1;
            }
            if q + 5 <= stmt.len()
                && eq_ignore_ascii_case(&stmt[q..q + 5], b"CLOCK")
                && (q + 5 == stmt.len() || !is_word_byte(stmt[q + 5]))
            {
                return true;
            }
        }
        p = p + rel + 1;
    }
    false
}

/// Find the end of the `( inst pin )` connection list at the first unescaped `+`
/// (ignoring `+ SYNTHESIZED`).
fn find_net_conn_end(after_name: &[u8]) -> usize {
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
    conn_end
}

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
        if b == b'+'
            && (i + 1 == n || src[i + 1].is_ascii_whitespace() || src[i + 1].is_ascii_alphabetic())
        {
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

/// Shared DEF `ROUTED` (and optionally `FIXED` / `COVER`) wire segment parser.
fn parse_cts_routed_segments(
    prop_slice: &[u8],
    inv_dbu: f64,
    allow_fixed_cover: bool,
    round_1e4: bool,
) -> Vec<(String, f64, f64, f64, f64)> {
    let mut segs = Vec::new();
    if prop_slice.is_empty() {
        return segs;
    }
    let toks = tokenize_cts_route_clause(prop_slice);
    let mut idx = 0usize;
    let mut cur_layer: Option<String> = None;
    let mut prev_xy: Option<(i64, i64)> = None;
    while idx < toks.len() {
        let t = toks[idx];
        if t == b"+" {
            let is_route_kw = idx + 2 < toks.len()
                && (eq_ignore_ascii_case(toks[idx + 1], b"ROUTED")
                    || (allow_fixed_cover
                        && (eq_ignore_ascii_case(toks[idx + 1], b"FIXED")
                            || eq_ignore_ascii_case(toks[idx + 1], b"COVER"))));
            if is_route_kw {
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
                                let (x0, y0, x1, y1) = if round_1e4 {
                                    (
                                        round_even((px as f64) * inv_dbu, 10_000.0),
                                        round_even((py as f64) * inv_dbu, 10_000.0),
                                        round_even((x as f64) * inv_dbu, 10_000.0),
                                        round_even((y as f64) * inv_dbu, 10_000.0),
                                    )
                                } else {
                                    (
                                        (px as f64) * inv_dbu,
                                        (py as f64) * inv_dbu,
                                        (x as f64) * inv_dbu,
                                        (y as f64) * inv_dbu,
                                    )
                                };
                                segs.push((cur_layer.clone().unwrap(), x0, y0, x1, y1));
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
    segs
}

// ---------------------------------------------------------------------------
// 1. Parallel DEF `COMPONENTS` Scanner for CTS (`scan_def_components_for_cts_rs`)
// ---------------------------------------------------------------------------

fn scan_cts_comps_slice(
    raw_slice: &[u8],
    need_set: &FxHashSet<Vec<u8>>,
    inv_dbu: f64,
) -> Vec<(String, (f64, f64, String, String))> {
    let cleaned = strip_def_comments_and_quotes(raw_slice);
    let slice: &[u8] = &cleaned;
    let mut found = Vec::new();
    let mut pos = 0usize;
    let slen = slice.len();
    let mut clean_buf: Vec<u8> = Vec::with_capacity(256);
    while pos < slen {
        let next_semi = memchr::memchr(b';', &slice[pos..])
            .map(|r| pos + r)
            .unwrap_or(slen);
        let st_s = trim_ascii(&slice[pos..next_semi]);
        pos = if next_semi < slen { next_semi + 1 } else { slen };
        if st_s.len() < 6 || st_s[0] != b'-' || !st_s[1].is_ascii_whitespace() {
            continue;
        }
        let rest = trim_ascii(&st_s[1..]);
        let mut i = 0;
        while i < rest.len() && !rest[i].is_ascii_whitespace() {
            i += 1;
        }
        let raw_inst = &rest[..i];
        let inst_slice: &[u8] = if memchr::memchr(b'\\', raw_inst).is_none() {
            raw_inst
        } else {
            clean_buf.clear();
            for &b in raw_inst {
                if b != b'\\' {
                    clean_buf.push(b);
                }
            }
            &clean_buf
        };
        if !need_set.contains(inst_slice) {
            continue;
        }
        while i < rest.len() && rest[i].is_ascii_whitespace() {
            i += 1;
        }
        let m_start = i;
        while i < rest.len() && !rest[i].is_ascii_whitespace() {
            i += 1;
        }
        if i <= m_start {
            continue;
        }
        let raw_master = &rest[m_start..i];
        if let Some((xi, yi, orient)) = parse_comp_placement(&rest[i..]) {
            let x_um = round4((xi as f64) * inv_dbu);
            let y_um = round4((yi as f64) * inv_dbu);
            let master_s = unescape_def_name_str(raw_master);
            let inst_s = String::from_utf8_lossy(inst_slice).into_owned();
            found.push((inst_s, (x_um, y_um, master_s, orient)));
        }
    }
    found
}

#[pyfunction]
#[pyo3(signature = (def_path, comp_ranges, need_std, dbu, num_threads))]
pub fn scan_def_components_for_cts_rs(
    py: Python<'_>,
    def_path: String,
    comp_ranges: Vec<(usize, usize)>,
    need_std: Vec<Vec<u8>>,
    dbu: f64,
    num_threads: usize,
) -> PyResult<HashMap<String, (f64, f64, String, String)>> {
    if need_std.is_empty() {
        return Ok(HashMap::new());
    }
    let res = py.allow_threads(|| -> Result<HashMap<String, (f64, f64, String, String)>, String> {
        let mut need_set: FxHashSet<Vec<u8>> = FxHashSet::default();
        need_set.reserve(need_std.len());
        for b in need_std {
            need_set.insert(b);
        }
        let inv_dbu = 1.0 / dbu.max(1.0);
        let is_gz = def_path.to_ascii_lowercase().ends_with(".gz");

        if !is_gz && !comp_ranges.is_empty() {
            let file = File::open(Path::new(&def_path)).map_err(|e| e.to_string())?;
            let meta = file.metadata().map_err(|e| e.to_string())?;
            if meta.len() == 0 {
                return Ok(HashMap::new());
            }
            let mmap = unsafe { MmapOptions::new().map(&file) }.map_err(|e| e.to_string())?;
            let data: &[u8] = &mmap;
            let total: usize = comp_ranges.iter().map(|&(s, e)| e.saturating_sub(s)).sum();
            let n_threads = num_threads.clamp(1, 32);
            let target_slices = if n_threads >= 2 && total >= 512 * 1024 {
                n_threads * 2
            } else {
                1
            };
            let sub_ranges = split_mmap_semicolon_ranges(
                data,
                &comp_ranges,
                target_slices,
                (total / target_slices.max(1)).max(256 * 1024),
            );
            let pool = build_pool(n_threads)?;
            let parts: Vec<Vec<(String, (f64, f64, String, String))>> = pool.install(|| {
                sub_ranges
                    .par_iter()
                    .map(|&(start, end)| scan_cts_comps_slice(&data[start..end], &need_set, inv_dbu))
                    .collect()
            });
            let mut out = HashMap::new();
            for part in parts {
                for (k, v) in part {
                    out.insert(k, v);
                }
            }
            return Ok(out);
        }

        let mut out = HashMap::new();
        stream_def_gz_section_chunks(
            Path::new(&def_path),
            b"COMPONENTS",
            4 * 1024 * 1024,
            |sl| {
                for (k, v) in scan_cts_comps_slice(sl, &need_set, inv_dbu) {
                    out.insert(k, v);
                }
                Ok(())
            },
        )?;
        Ok(out)
    });
    res.map_err(PyValueError::new_err)
}

// ---------------------------------------------------------------------------
// 2. Parallel DEF `+ USE CLOCK` NETS Scanner (`scan_def_clock_nets_rs`)
// ---------------------------------------------------------------------------

fn scan_clock_nets_slice(raw_slice: &[u8]) -> Vec<Vec<u8>> {
    let cleaned = strip_def_comments_and_quotes(raw_slice);
    let slice: &[u8] = &cleaned;
    if memmem::find(slice, b"CLOCK").is_none() && memmem::find(slice, b"clock").is_none() {
        return Vec::new();
    }
    let mut out = Vec::new();
    let mut pos = 0usize;
    let slen = slice.len();
    while pos < slen {
        let next_semi = memchr::memchr(b';', &slice[pos..])
            .map(|r| pos + r)
            .unwrap_or(slen);
        let stmt = &slice[pos..next_semi];
        pos = if next_semi < slen { next_semi + 1 } else { slen };
        if stmt_has_use_clock(stmt) {
            out.push(stmt.to_vec());
        }
    }
    out
}

#[pyfunction]
#[pyo3(signature = (def_path, net_ranges, num_threads))]
pub fn scan_def_clock_nets_rs<'py>(
    py: Python<'py>,
    def_path: String,
    net_ranges: Vec<(usize, usize)>,
    num_threads: usize,
) -> PyResult<Py<PyList>> {
    let res = py.allow_threads(|| -> Result<Vec<Vec<u8>>, String> {
        let is_gz = def_path.to_ascii_lowercase().ends_with(".gz");
        if !is_gz && !net_ranges.is_empty() {
            let file = File::open(Path::new(&def_path)).map_err(|e| e.to_string())?;
            let meta = file.metadata().map_err(|e| e.to_string())?;
            if meta.len() == 0 {
                return Ok(Vec::new());
            }
            let mmap = unsafe { MmapOptions::new().map(&file) }.map_err(|e| e.to_string())?;
            let data: &[u8] = &mmap;
            let total: usize = net_ranges.iter().map(|&(s, e)| e.saturating_sub(s)).sum();
            let n_threads = num_threads.clamp(1, 32);
            let target_slices = if n_threads >= 2 && total >= 512 * 1024 {
                n_threads * 2
            } else {
                1
            };
            let sub_ranges = split_mmap_semicolon_ranges(
                data,
                &net_ranges,
                target_slices,
                (total / target_slices.max(1)).max(256 * 1024),
            );
            let pool = build_pool(n_threads)?;
            let parts: Vec<Vec<Vec<u8>>> = pool.install(|| {
                sub_ranges
                    .par_iter()
                    .map(|&(start, end)| scan_clock_nets_slice(&data[start..end]))
                    .collect()
            });
            return Ok(parts.into_iter().flatten().collect());
        }

        let mut out: Vec<Vec<u8>> = Vec::new();
        stream_def_gz_section_chunks(
            Path::new(&def_path),
            b"NETS",
            4 * 1024 * 1024,
            |sl| {
                out.extend(scan_clock_nets_slice(sl));
                Ok(())
            },
        )?;
        Ok(out)
    });

    let stmts = res.map_err(PyValueError::new_err)?;
    let py_out = PyList::empty(py);
    for s in stmts {
        py_out.append(PyBytes::new(py, &s))?;
    }
    Ok(py_out.unbind())
}

// ---------------------------------------------------------------------------
// 3. Parallel Clock Net Statement Parser (`parse_cts_clock_stmts_rs`)
// ---------------------------------------------------------------------------

/// Fast parallel parser for raw DEF `+ USE CLOCK` net statements ->
/// `(net_name, conns, segs, is_ndr, is_shield, ref_insts)`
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
                        let conn_end = find_net_conn_end(after_name);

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
                            let mut toks = inner
                                .split(|&b| b.is_ascii_whitespace())
                                .filter(|t| !t.is_empty());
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

                        let prop_slice = &after_name[conn_end..];
                        let prop_up = prop_slice.to_ascii_uppercase();
                        let is_ndr = memmem::find(&prop_up, b"NONDEFAULTRULE").is_some();
                        let is_shield = memmem::find(&prop_up, b"SHIELDNET").is_some();
                        let segs = if include_routes && !prop_slice.is_empty() {
                            parse_cts_routed_segments(prop_slice, inv_dbu, true, false)
                        } else {
                            Vec::new()
                        };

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

// ---------------------------------------------------------------------------
// 4. Parallel DEF SRAM-Recovery Scanner (`scan_def_sram_recovery_nets_rs`)
// ---------------------------------------------------------------------------

type SramRecoveryHit = (Vec<(String, String)>, Vec<(String, f64, f64, f64, f64)>);

#[allow(clippy::too_many_arguments)]
#[pyfunction]
#[pyo3(signature = (def_path, net_ranges, missing_sram_norms, leaf_tokens, dbu, include_routes, num_threads))]
pub fn scan_def_sram_recovery_nets_rs<'py>(
    py: Python<'py>,
    def_path: String,
    net_ranges: Vec<(usize, usize)>,
    missing_sram_norms: Vec<String>,
    leaf_tokens: Vec<Vec<u8>>,
    dbu: f64,
    include_routes: bool,
    num_threads: usize,
) -> PyResult<Py<PyList>> {
    if missing_sram_norms.is_empty() {
        return Ok(PyList::empty(py).unbind());
    }
    let hits: Vec<SramRecoveryHit> = py
        .allow_threads(|| -> Result<Vec<SramRecoveryHit>, String> {
            let sram_set: FxHashSet<String> = missing_sram_norms.into_iter().collect();
            let inv_dbu = 1.0 / dbu.max(1.0);
            let use_leaf_filter = !leaf_tokens.is_empty() && leaf_tokens.len() <= 256;

            let scan_slice = |raw_slice: &[u8]| -> Vec<SramRecoveryHit> {
                if use_leaf_filter
                    && !leaf_tokens
                        .iter()
                        .any(|tok| memmem::find(raw_slice, tok).is_some())
                {
                    return Vec::new();
                }
                let cleaned = strip_def_comments_and_quotes(raw_slice);
                let slice: &[u8] = &cleaned;
                let mut found: Vec<SramRecoveryHit> = Vec::new();
                let mut pos = 0usize;
                let slen = slice.len();
                while pos < slen {
                    let next_semi = memchr::memchr(b';', &slice[pos..])
                        .map(|r| pos + r)
                        .unwrap_or(slen);
                    let stmt = &slice[pos..next_semi];
                    pos = if next_semi < slen { next_semi + 1 } else { slen };
                    if stmt.len() < 8 || stmt_has_use_clock(stmt) {
                        continue;
                    }
                    if use_leaf_filter
                        && !leaf_tokens
                            .iter()
                            .any(|tok| memmem::find(stmt, tok).is_some())
                    {
                        continue;
                    }
                    let st = trim_ascii(stmt);
                    if st.len() < 5 || st[0] != b'-' || !st[1].is_ascii_whitespace() {
                        continue;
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
                    let after_name = &rest[i..];
                    let conn_end = find_net_conn_end(after_name);
                    let cslice = &after_name[..conn_end];
                    let mut pairs: Vec<(String, String)> = Vec::new();
                    let mut has_sram_clk = false;
                    let mut cp = 0usize;
                    while let Some(lp_rel) = memchr::memchr(b'(', &cslice[cp..]) {
                        let lp = cp + lp_rel;
                        if (count_preceding_backslashes_pub(cslice, lp) & 1) == 1 {
                            cp = lp + 1;
                            continue;
                        }
                        let mut rp_scan = lp + 1;
                        let mut rp_opt = None;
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
                        let mut toks = inner
                            .split(|&b| b.is_ascii_whitespace())
                            .filter(|t| !t.is_empty());
                        if let (Some(ib), Some(pb)) = (toks.next(), toks.next()) {
                            let is = String::from_utf8_lossy(&unescape_def_bytes(ib)).into_owned();
                            let ps = String::from_utf8_lossy(&unescape_def_bytes(pb)).into_owned();
                            if !has_sram_clk && is != "PIN" && is_macro_clk_pin(&ps) {
                                let nk = norm_inst_key(&is);
                                if sram_set.contains(&nk) {
                                    has_sram_clk = true;
                                }
                            }
                            pairs.push((is, ps));
                        }
                    }
                    if !has_sram_clk || pairs.len() < 2 {
                        continue;
                    }
                    let segs = if include_routes {
                        parse_cts_routed_segments(&after_name[conn_end..], inv_dbu, false, true)
                    } else {
                        Vec::new()
                    };
                    found.push((pairs, segs));
                }
                found
            };

            let is_gz = def_path.to_ascii_lowercase().ends_with(".gz");
            if !is_gz && !net_ranges.is_empty() {
                let file = File::open(Path::new(&def_path)).map_err(|e| e.to_string())?;
                let meta = file.metadata().map_err(|e| e.to_string())?;
                if meta.len() == 0 {
                    return Ok(Vec::new());
                }
                let mmap = unsafe { MmapOptions::new().map(&file) }.map_err(|e| e.to_string())?;
                let data: &[u8] = &mmap;
                let total: usize = net_ranges.iter().map(|&(s, e)| e.saturating_sub(s)).sum();
                let n_threads = num_threads.clamp(1, 32);
                let target_slices = if n_threads >= 2 && total >= 512 * 1024 {
                    n_threads * 2
                } else {
                    1
                };
                let sub_ranges = split_mmap_semicolon_ranges(
                    data,
                    &net_ranges,
                    target_slices,
                    (total / target_slices.max(1)).max(256 * 1024),
                );
                let pool = build_pool(n_threads)?;
                let parts: Vec<Vec<SramRecoveryHit>> = pool.install(|| {
                    sub_ranges
                        .par_iter()
                        .map(|&(start, end)| scan_slice(&data[start..end]))
                        .collect()
                });
                return Ok(parts.into_iter().flatten().collect());
            }

            let mut out = Vec::new();
            stream_def_gz_section_chunks(
                Path::new(&def_path),
                b"NETS",
                4 * 1024 * 1024,
                |sl| {
                    out.extend(scan_slice(sl));
                    Ok(())
                },
            )?;
            Ok(out)
        })
        .map_err(PyValueError::new_err)?;

    let py_out = PyList::empty(py);
    for h in hits {
        py_out.append(h)?;
    }
    Ok(py_out.unbind())
}
