use flate2::read::MultiGzDecoder;
use memchr::memmem;
use memmap2::MmapOptions;
use pyo3::exceptions::PyValueError;
use pyo3::prelude::*;
use pyo3::types::{PyBytes, PyList};
use rayon::prelude::*;
use rustc_hash::{FxHashMap, FxHashSet};
use std::collections::HashMap;
use std::fs::File;
use std::io::{BufReader, Read};
use std::path::Path;
use std::process::{Child, Command, Stdio};

use crate::util::{
    build_pool, eq_ignore_ascii_case, parse_i64_ascii, split_mmap_semicolon_ranges, trim_ascii,
    unescape_def_name_str,
};

fn open_def_reader(def_path: &str, is_gz: bool) -> Result<(Box<dyn Read>, Option<Child>), String> {
    if is_gz {
        for bin in &["pigz", "gzip"] {
            if let Ok(mut ch) = Command::new(bin)
                .arg("-dc")
                .arg(def_path)
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .spawn()
            {
                let out = ch.stdout.take().unwrap();
                return Ok((Box::new(BufReader::with_capacity(4 * 1024 * 1024, out)), Some(ch)));
            }
        }
        let f = File::open(Path::new(def_path)).map_err(|e| e.to_string())?;
        Ok((
            Box::new(MultiGzDecoder::new(BufReader::with_capacity(4 * 1024 * 1024, f))),
            None,
        ))
    } else {
        let f = File::open(Path::new(def_path)).map_err(|e| e.to_string())?;
        Ok((Box::new(BufReader::with_capacity(4 * 1024 * 1024, f)), None))
    }
}

fn stream_def_section_slices<F>(
    def_path: &str,
    is_gz: bool,
    start_pats: &[&[u8]],
    end_pats: &[&[u8]],
    mut on_slice: F,
) -> Result<(), String>
where
    F: FnMut(&[u8]),
{
    let (mut reader, mut child) = open_def_reader(def_path, is_gz)?;
    let mut in_sec = false;
    let mut buf: Vec<u8> = Vec::with_capacity(8 * 1024 * 1024);
    let mut tmp = vec![0u8; 4 * 1024 * 1024];
    loop {
        let nr = reader.read(&mut tmp).map_err(|e| e.to_string())?;
        if nr == 0 {
            if in_sec && !buf.is_empty() {
                on_slice(&buf);
            }
            break;
        }
        buf.extend_from_slice(&tmp[..nr]);
        if !in_sec {
            let mut found_p: Option<usize> = None;
            for pat in start_pats {
                if let Some(p) = memmem::find(&buf, pat) {
                    found_p = Some(found_p.map_or(p, |cur| cur.min(p)));
                }
            }
            if let Some(p) = found_p {
                if let Some(srel) = memchr::memchr(b';', &buf[p + 1..]) {
                    buf.drain(..p + 1 + srel + 1);
                    in_sec = true;
                } else {
                    buf.drain(..p);
                    continue;
                }
            } else {
                if buf.len() > 64 {
                    let keep = buf.len() - 64;
                    buf.drain(..keep);
                }
                continue;
            }
        }
        if in_sec {
            let mut end_p: Option<usize> = None;
            for ep_pat in end_pats {
                if let Some(p) = memmem::find(&buf, ep_pat) {
                    end_p = Some(end_p.map_or(p, |cur| cur.min(p)));
                }
            }
            if let Some(ep) = end_p {
                on_slice(&buf[..ep]);
                break;
            }
            if buf.len() >= 4 * 1024 * 1024 {
                if let Some(ls) = memchr::memrchr(b';', &buf) {
                    on_slice(&buf[..=ls]);
                    buf.drain(..=ls);
                }
            }
        }
    }
    if let Some(ref mut ch) = child {
        let _ = ch.wait();
    }
    Ok(())
}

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

fn scan_cts_comps_slice(
    slice: &[u8],
    need_set: &FxHashSet<Vec<u8>>,
    inv_dbu: f64,
) -> Vec<(String, (f64, f64, String, String))> {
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
        stream_def_section_slices(
            &def_path,
            is_gz,
            &[b"\nCOMPONENTS ", b"\nCOMPONENTS\t", b"\ncomponents "],
            &[b"END COMPONENTS", b"END  COMPONENTS", b"end components"],
            |sl| {
                for (k, v) in scan_cts_comps_slice(sl, &need_set, inv_dbu) {
                    out.insert(k, v);
                }
            },
        )?;
        Ok(out)
    });
    res.map_err(PyValueError::new_err)
}

fn scan_clock_nets_slice(slice: &[u8]) -> Vec<Vec<u8>> {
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
        if memmem::find(stmt, b"CLOCK").is_none() && memmem::find(stmt, b"clock").is_none() {
            continue;
        }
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
                        || (!stmt[q + 5].is_ascii_alphanumeric() && stmt[q + 5] != b'_'))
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
                    .map(|&(start, end)| scan_clock_nets_slice(&data[start..end]))
                    .collect()
            });
            return Ok(parts.into_iter().flatten().collect());
        }

        let mut out: Vec<Vec<u8>> = Vec::new();
        stream_def_section_slices(
            &def_path,
            is_gz,
            &[b"\nNETS ", b"\nNETS\t", b"\nnets "],
            &[b"END NETS", b"END  NETS", b"end nets"],
            |sl| {
                out.extend(scan_clock_nets_slice(sl));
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

/// Parallel Rust DEF `COMPONENTS` scanner for `scan_extractor.py`:
/// resolves exact chain instance coordinates + exact/prefix DFT spec bbox/centroid/count accumulators.
#[allow(clippy::too_many_arguments)]
#[pyfunction]
#[pyo3(signature = (def_path, comp_ranges, dbu, master_half_wh, needed_insts, exact_specs, prefix_specs, num_specs, num_threads))]
pub fn scan_def_components_for_scan_rs(
    py: Python<'_>,
    def_path: String,
    comp_ranges: Vec<(usize, usize)>,
    dbu: f64,
    master_half_wh: HashMap<Vec<u8>, (f64, f64)>,
    needed_insts: Vec<Vec<u8>>,
    exact_specs: HashMap<Vec<u8>, Vec<usize>>,
    prefix_specs: HashMap<Vec<u8>, Vec<(Vec<u8>, usize)>>,
    num_specs: usize,
    num_threads: usize,
) -> PyResult<(HashMap<String, (f64, f64)>, Vec<[f64; 7]>)> {
    if needed_insts.is_empty() && exact_specs.is_empty() && prefix_specs.is_empty() {
        return Ok((
            HashMap::new(),
            vec![[0.0, f64::INFINITY, f64::INFINITY, f64::NEG_INFINITY, f64::NEG_INFINITY, 0.0, 0.0]; num_specs],
        ));
    }

    let res = py.allow_threads(|| -> Result<(HashMap<String, (f64, f64)>, Vec<[f64; 7]>), String> {
        let need_set: FxHashSet<Vec<u8>> = needed_insts.into_iter().collect();
        let exact_map: FxHashMap<Vec<u8>, Vec<usize>> = exact_specs.into_iter().collect();
        let pfx_map: FxHashMap<Vec<u8>, Vec<(Vec<u8>, usize)>> = prefix_specs.into_iter().collect();
        let mwh_map: FxHashMap<Vec<u8>, (f64, f64)> = master_half_wh.into_iter().collect();
        let inv_dbu = 1.0 / dbu.max(1.0);

        let empty_acc = || -> Vec<[f64; 7]> {
            vec![[0.0, f64::INFINITY, f64::INFINITY, f64::NEG_INFINITY, f64::NEG_INFINITY, 0.0, 0.0]; num_specs]
        };

        let scan_slice = |slice: &[u8]| -> (Vec<(String, (f64, f64))>, Vec<[f64; 7]>) {
            let mut found_coords: Vec<(String, (f64, f64))> = Vec::new();
            let mut accs = empty_acc();
            let mut pos = 0usize;
            let slen = slice.len();
            let mut clean_i: Vec<u8> = Vec::with_capacity(256);
            let mut clean_m: Vec<u8> = Vec::with_capacity(128);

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
                let mut i = 0usize;
                while i < rest.len() && !rest[i].is_ascii_whitespace() {
                    i += 1;
                }
                let raw_inst = &rest[..i];
                let inst_slice: &[u8] = if memchr::memchr(b'\\', raw_inst).is_none() {
                    raw_inst
                } else {
                    clean_i.clear();
                    for &b in raw_inst {
                        if b != b'\\' {
                            clean_i.push(b);
                        }
                    }
                    &clean_i
                };

                let is_needed = need_set.contains(inst_slice);
                let exact_hits = if exact_map.is_empty() {
                    None
                } else {
                    exact_map.get(inst_slice)
                };
                let pfx_cands = if pfx_map.is_empty() {
                    None
                } else {
                    memchr::memchr(b'/', inst_slice)
                        .filter(|&sp| sp > 0)
                        .and_then(|sp| pfx_map.get(&inst_slice[..sp]))
                };
                if !is_needed && exact_hits.is_none() && pfx_cands.is_none() {
                    continue;
                }
                // Check if any prefix candidate actually matches before parsing placement
                let mut matched_pfx_idxs: Vec<usize> = Vec::new();
                if let Some(cands) = pfx_cands {
                    for (hp_slash, sidx) in cands {
                        if inst_slice.starts_with(hp_slash) {
                            matched_pfx_idxs.push(*sidx);
                        }
                    }
                }
                if !is_needed && exact_hits.is_none() && matched_pfx_idxs.is_empty() {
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
                let Some((xi, yi, _orient)) = parse_comp_placement(&rest[i..]) else {
                    continue;
                };
                let mut cx = (xi as f64) * inv_dbu;
                let mut cy = (yi as f64) * inv_dbu;
                if !mwh_map.is_empty() {
                    let m_slice: &[u8] = if memchr::memchr(b'\\', raw_master).is_none() {
                        raw_master
                    } else {
                        clean_m.clear();
                        for &b in raw_master {
                            if b != b'\\' {
                                clean_m.push(b);
                            }
                        }
                        &clean_m
                    };
                    if let Some(&(hw, hh)) = mwh_map.get(m_slice) {
                        cx += hw;
                        cy += hh;
                    }
                }
                if is_needed {
                    found_coords.push((String::from_utf8_lossy(inst_slice).into_owned(), (cx, cy)));
                }
                let upd = |accs: &mut Vec<[f64; 7]>, sidx: usize| {
                    let a = &mut accs[sidx];
                    a[0] += 1.0;
                    if cx < a[1] { a[1] = cx; }
                    if cy < a[2] { a[2] = cy; }
                    if cx > a[3] { a[3] = cx; }
                    if cy > a[4] { a[4] = cy; }
                    a[5] += cx;
                    a[6] += cy;
                };
                if let Some(eh) = exact_hits {
                    for &sidx in eh {
                        upd(&mut accs, sidx);
                    }
                }
                for sidx in matched_pfx_idxs {
                    upd(&mut accs, sidx);
                }
            }
            (found_coords, accs)
        };

        let merge_acc = |dst: &mut Vec<[f64; 7]>, src: &[[f64; 7]]| {
            for (d, s) in dst.iter_mut().zip(src.iter()) {
                if s[0] > 0.0 {
                    d[0] += s[0];
                    if s[1] < d[1] { d[1] = s[1]; }
                    if s[2] < d[2] { d[2] = s[2]; }
                    if s[3] > d[3] { d[3] = s[3]; }
                    if s[4] > d[4] { d[4] = s[4]; }
                    d[5] += s[5];
                    d[6] += s[6];
                }
            }
        };

        let is_gz = def_path.to_ascii_lowercase().ends_with(".gz");
        let mut out_coords: HashMap<String, (f64, f64)> = HashMap::new();
        let mut out_accs = empty_acc();

        if !is_gz && !comp_ranges.is_empty() {
            let file = File::open(Path::new(&def_path)).map_err(|e| e.to_string())?;
            let meta = file.metadata().map_err(|e| e.to_string())?;
            if meta.len() == 0 {
                return Ok((out_coords, out_accs));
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
            let parts: Vec<(Vec<(String, (f64, f64))>, Vec<[f64; 7]>)> = pool.install(|| {
                sub_ranges
                    .par_iter()
                    .map(|&(start, end)| scan_slice(&data[start..end]))
                    .collect()
            });
            for (coords, accs) in parts {
                for (k, v) in coords {
                    out_coords.insert(k, v);
                }
                merge_acc(&mut out_accs, &accs);
            }
            return Ok((out_coords, out_accs));
        }

        stream_def_section_slices(
            &def_path,
            is_gz,
            &[b"\nCOMPONENTS ", b"\nCOMPONENTS\t", b"\ncomponents "],
            &[b"END COMPONENTS", b"END  COMPONENTS", b"end components"],
            |sl| {
                let (coords, accs) = scan_slice(sl);
                for (k, v) in coords {
                    out_coords.insert(k, v);
                }
                merge_acc(&mut out_accs, &accs);
            },
        )?;
        Ok((out_coords, out_accs))
    });
    res.map_err(PyValueError::new_err)
}
