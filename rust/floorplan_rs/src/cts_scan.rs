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
    build_pool, eq_ignore_ascii_case, parse_i64_ascii, split_mmap_semicolon_ranges, trim_ascii,
    unescape_def_name_str,
};

/// Parse `+ PLACED|FIXED|COVER ( x y ) [orient]` from a DEF COMPONENTS statement.
fn parse_comp_placement(s: &[u8]) -> Option<(i64, i64, String)> {
    let mut pos = 0usize;
    while let Some(rel) = memchr::memchr(b'+', &s[pos..]) {
        let mut p = pos + rel + 1;
        while p < s.len() && s[p].is_ascii_whitespace() {
            p += 1;
        }
        let kw_start = p;
        while p < s.len() && s[p].is_ascii_alphabetic() {
            p += 1;
        }
        let kw = &s[kw_start..p];
        if eq_ignore_ascii_case(kw, b"PLACED")
            || eq_ignore_ascii_case(kw, b"FIXED")
            || eq_ignore_ascii_case(kw, b"COVER")
        {
            while p < s.len() && s[p].is_ascii_whitespace() {
                p += 1;
            }
            if p < s.len() && s[p] == b'(' {
                p += 1;
                while p < s.len() && s[p].is_ascii_whitespace() {
                    p += 1;
                }
                let x_s = p;
                while p < s.len() && !s[p].is_ascii_whitespace() && s[p] != b')' {
                    p += 1;
                }
                let x_val = parse_i64_ascii(&s[x_s..p])?;
                while p < s.len() && s[p].is_ascii_whitespace() {
                    p += 1;
                }
                let y_s = p;
                while p < s.len() && !s[p].is_ascii_whitespace() && s[p] != b')' {
                    p += 1;
                }
                let y_val = parse_i64_ascii(&s[y_s..p])?;
                while p < s.len() && s[p] != b')' {
                    p += 1;
                }
                if p < s.len() {
                    p += 1;
                }
                while p < s.len() && s[p].is_ascii_whitespace() {
                    p += 1;
                }
                let o_s = p;
                while p < s.len() && s[p].is_ascii_alphabetic() {
                    p += 1;
                }
                let orient = if p > o_s {
                    String::from_utf8_lossy(&s[o_s..p]).to_ascii_uppercase()
                } else {
                    "N".to_string()
                };
                return Some((x_val, y_val, orient));
            }
        }
        pos = pos + rel + 1;
    }
    None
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
    if need_std.is_empty() || comp_ranges.is_empty() {
        return Ok(HashMap::new());
    }
    let res = py.allow_threads(|| -> Result<HashMap<String, (f64, f64, String, String)>, String> {
        let mut need_set: FxHashSet<Vec<u8>> = FxHashSet::default();
        need_set.reserve(need_std.len());
        for b in need_std {
            need_set.insert(b);
        }
        let inv_dbu = 1.0 / dbu.max(1.0);
        let file = File::open(Path::new(&def_path)).map_err(|e| e.to_string())?;
        let meta = file.metadata().map_err(|e| e.to_string())?;
        if meta.len() == 0 {
            return Ok(HashMap::new());
        }
        let mmap = unsafe { MmapOptions::new().map(&file) }.map_err(|e| e.to_string())?;
        let data: &[u8] = &mmap;
        let total: usize = comp_ranges.iter().map(|&(s, e)| e.saturating_sub(s)).sum();
        let n_threads = num_threads.max(1).min(32);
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
                .map(|&(start, end)| {
                    let slice = &data[start..end];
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
                        if st_s.len() < 6 || st_s[0] != b'-' {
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
                            let x_um = ((xi as f64) * inv_dbu * 10_000.0).round() / 10_000.0;
                            let y_um = ((yi as f64) * inv_dbu * 10_000.0).round() / 10_000.0;
                            let master_s = unescape_def_name_str(raw_master);
                            let inst_s = String::from_utf8_lossy(inst_slice).into_owned();
                            found.push((inst_s, (x_um, y_um, master_s, orient)));
                        }
                    }
                    found
                })
                .collect()
        });
        let mut out = HashMap::new();
        for part in parts {
            for (k, v) in part {
                out.insert(k, v);
            }
        }
        Ok(out)
    });
    res.map_err(PyValueError::new_err)
}

#[pyfunction]
#[pyo3(signature = (def_path, net_ranges, num_threads))]
pub fn scan_def_clock_nets_rs<'py>(
    py: Python<'py>,
    def_path: String,
    net_ranges: Vec<(usize, usize)>,
    num_threads: usize,
) -> PyResult<Py<PyList>> {
    if net_ranges.is_empty() {
        return Ok(PyList::empty(py).unbind());
    }
    let res = py.allow_threads(|| -> Result<Vec<Vec<u8>>, String> {
        let file = File::open(Path::new(&def_path)).map_err(|e| e.to_string())?;
        let meta = file.metadata().map_err(|e| e.to_string())?;
        if meta.len() == 0 {
            return Ok(Vec::new());
        }
        let mmap = unsafe { MmapOptions::new().map(&file) }.map_err(|e| e.to_string())?;
        let data: &[u8] = &mmap;
        let total: usize = net_ranges.iter().map(|&(s, e)| e.saturating_sub(s)).sum();
        let n_threads = num_threads.max(1).min(32);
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
                .map(|&(start, end)| {
                    let slice = &data[start..end];
                    if memmem::find(slice, b"CLOCK").is_none()
                        && memmem::find(slice, b"clock").is_none()
                    {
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
                        if memmem::find(stmt, b"CLOCK").is_none()
                            && memmem::find(stmt, b"clock").is_none()
                        {
                            continue;
                        }
                        // Check `+ USE CLOCK` (word boundary)
                        let mut p = 0usize;
                        let mut is_clk = false;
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
                                    && (q + 5 == stmt.len()
                                        || (!stmt[q + 5].is_ascii_alphanumeric()
                                            && stmt[q + 5] != b'_'))
                                {
                                    is_clk = true;
                                    break;
                                }
                            }
                            p = p + rel + 1;
                        }
                        if is_clk {
                            out.push(stmt.to_vec());
                        }
                    }
                    out
                })
                .collect()
        });
        Ok(parts.into_iter().flatten().collect())
    });

    let stmts = res.map_err(PyValueError::new_err)?;
    let py_out = PyList::empty(py);
    for s in stmts {
        py_out.append(PyBytes::new(py, &s))?;
    }
    Ok(py_out.unbind())
}
