use flate2::read::MultiGzDecoder;
use memchr::memmem;
use memmap2::MmapOptions;
use pyo3::exceptions::PyValueError;
use pyo3::prelude::*;
use pyo3::types::{PyBytes, PyDict, PyList};
use rayon::prelude::*;
use rustc_hash::{FxHashMap, FxHashSet};
use std::fs::File;
use std::io::{BufReader, Read};
use std::path::Path;
use std::process::{Command, Stdio};

use crate::util::{
    build_pool, eq_ignore_ascii_case, inst_hash64, split_mmap_semicolon_ranges,
    strip_hash_comments, trim_ascii, unescape_def_bytes,
};

static DEFAULT_OUT_PINS: &[&[u8]] = &[
    b"Y", b"Z", b"ZN", b"Q", b"QN", b"O", b"OUT", b"CO", b"SO", b"SUM", b"YN", b"ZB", b"X",
    b"GCLK", b"ECK", b"OUTP", b"OUTN",
];

#[inline]
fn is_default_out_pin(pin_up: &[u8]) -> bool {
    let base = match memchr::memchr(b'[', pin_up) {
        Some(bkt) if bkt > 0 => &pin_up[..bkt],
        _ => pin_up,
    };
    DEFAULT_OUT_PINS.contains(&base)
}

fn should_skip_net_use_tail(tail: &[u8]) -> bool {
    if memmem::find(tail, b"USE").is_none() && memmem::find(tail, b"use").is_none() {
        return false;
    }
    let mut pos = 0usize;
    while let Some(rel) = memchr::memchr(b'+', &tail[pos..]) {
        let mut p = pos + rel + 1;
        while p < tail.len() && tail[p].is_ascii_whitespace() {
            p += 1;
        }
        if p + 3 <= tail.len()
            && eq_ignore_ascii_case(&tail[p..p + 3], b"USE")
            && p + 3 < tail.len()
            && tail[p + 3].is_ascii_whitespace()
        {
            p += 3;
            while p < tail.len() && tail[p].is_ascii_whitespace() {
                p += 1;
            }
            let vs = p;
            while p < tail.len() && !tail[p].is_ascii_whitespace() && tail[p] != b';' {
                p += 1;
            }
            let val = &tail[vs..p];
            if eq_ignore_ascii_case(val, b"POWER")
                || eq_ignore_ascii_case(val, b"GROUND")
                || eq_ignore_ascii_case(val, b"CLOCK")
            {
                return true;
            }
        }
        pos = pos + rel + 1;
    }
    false
}

struct MbistCtx {
    profiles: Vec<FxHashSet<Vec<u8>>>,
    uout_upper: FxHashSet<Vec<u8>>,
    uin_upper: FxHashSet<Vec<u8>>,
    default_in_univ: bool,
    ncnc: FxHashSet<i64>,
    ctrl_hashes: FxHashSet<i64>,
    nssl: FxHashSet<i64>,
    sram_hash_to_idx: FxHashMap<i64, usize>,
    special_profile: FxHashMap<i64, usize>,
    max_fanout: usize,
}

impl MbistCtx {
    #[inline]
    fn is_out(&self, raw_pin: &[u8], sp_pid: Option<usize>) -> bool {
        if sp_pid.is_none() {
            if self.uout_upper.contains(raw_pin) {
                return true;
            }
            if self.uin_upper.contains(raw_pin) {
                return false;
            }
        }
        let clean = unescape_def_bytes(raw_pin);
        let pin_up = clean.to_ascii_uppercase();
        match sp_pid {
            None => {
                if self.uout_upper.contains(&pin_up) {
                    return true;
                }
                if self.default_in_univ && memchr::memchr(b'[', &pin_up).is_some() {
                    return is_default_out_pin(&pin_up);
                }
                false
            }
            Some(0) => is_default_out_pin(&pin_up),
            Some(pid) => self
                .profiles
                .get(pid)
                .map(|s| s.contains(&pin_up))
                .unwrap_or(false),
        }
    }
}

fn scan_mbist_nets_slice(
    raw_slice: &[u8],
    ctx: &MbistCtx,
) -> (Vec<i64>, Vec<i64>, Vec<(i64, usize, Vec<u8>)>) {
    let cleaned = strip_hash_comments(raw_slice);
    let block: &[u8] = &cleaned;
    let blen = block.len();
    let has_any_use =
        memmem::find(block, b"USE").is_some() || memmem::find(block, b"use").is_some();

    let mut edge_src: Vec<i64> = Vec::new();
    let mut edge_dst: Vec<i64> = Vec::new();
    let mut sram_edges: Vec<(i64, usize, Vec<u8>)> = Vec::new();

    let mut drivers: Vec<i64> = Vec::with_capacity(8);
    let mut valid_loads: Vec<(i64, Vec<u8>)> = Vec::with_capacity(32);

    let mut pos = 0usize;
    while pos < blen {
        let semi = memchr::memchr(b';', &block[pos..blen])
            .map(|r| pos + r)
            .unwrap_or(blen);
        let next_pos = if semi < blen { semi + 1 } else { blen };
        let stmt = trim_ascii(&block[pos..semi]);
        pos = next_pos;

        if stmt.len() < 5 || stmt[0] != b'-' || stmt[1] > 32 {
            continue;
        }
        let after_dash = trim_ascii(&stmt[2..]);
        if after_dash.len() >= 8
            && eq_ignore_ascii_case(&after_dash[..8], b"MUSTJOIN")
            && (after_dash.len() == 8 || after_dash[8] <= 32)
        {
            continue;
        }

        // Find end of pin connections (first unescaped `+` not followed by `SYNTHESIZED`)
        let mut conn_end = after_dash.len();
        let mut scan = 0usize;
        while let Some(rel) = memchr::memchr(b'+', &after_dash[scan..]) {
            let p = scan + rel;
            if p > 0 && after_dash[p - 1] == b'\\' {
                scan = p + 1;
                continue;
            }
            let tail = trim_ascii(&after_dash[p + 1..]);
            if tail.len() >= 11 && eq_ignore_ascii_case(&tail[..11], b"SYNTHESIZED") {
                scan = p + 1;
                continue;
            }
            conn_end = p;
            break;
        }

        let conn_slice = &after_dash[..conn_end];
        let mut cp = 0usize;
        drivers.clear();
        valid_loads.clear();
        let mut total_loads = 0usize;

        while let Some(lp_rel) = memchr::memchr(b'(', &conn_slice[cp..]) {
            let lp = cp + lp_rel;
            if lp > 0 && conn_slice[lp - 1] == b'\\' {
                cp = lp + 1;
                continue;
            }
            let Some(rp_rel) = memchr::memchr(b')', &conn_slice[lp + 1..]) else {
                break;
            };
            let inner = trim_ascii(&conn_slice[lp + 1..lp + 1 + rp_rel]);
            cp = lp + 2 + rp_rel;
            let mut toks = inner
                .split(|&b| b.is_ascii_whitespace())
                .filter(|t| !t.is_empty());
            let (Some(raw_i), Some(raw_p)) = (toks.next(), toks.next()) else {
                continue;
            };
            if raw_i == b"PIN" {
                continue;
            }
            let inst_clean = unescape_def_bytes(raw_i);
            if inst_clean.as_slice() == b"PIN" {
                continue;
            }
            let ih = inst_hash64(&inst_clean);
            let sp = ctx.special_profile.get(&ih).copied();
            if ctx.is_out(raw_p, sp) {
                if !ctx.ncnc.contains(&ih) {
                    drivers.push(ih);
                }
            } else {
                total_loads += 1;
                if !ctx.nssl.contains(&ih) {
                    valid_loads.push((ih, raw_p.to_vec()));
                }
            }
        }

        if drivers.is_empty() || valid_loads.is_empty() {
            continue;
        }
        if total_loads > ctx.max_fanout {
            drivers.retain(|dh| ctx.ctrl_hashes.contains(dh));
            if drivers.is_empty() {
                continue;
            }
        }
        if has_any_use
            && conn_end < after_dash.len()
            && should_skip_net_use_tail(&after_dash[conn_end..])
        {
            continue;
        }
        for &dh in &drivers {
            for (lh, lpin) in &valid_loads {
                if let Some(&s_idx) = ctx.sram_hash_to_idx.get(lh) {
                    let pin_up = unescape_def_bytes(lpin).to_ascii_uppercase();
                    sram_edges.push((dh, s_idx, pin_up));
                } else if *lh != dh {
                    edge_src.push(dh);
                    edge_dst.push(*lh);
                }
            }
        }
    }
    (edge_src, edge_dst, sram_edges)
}

#[allow(clippy::too_many_arguments)]
#[pyfunction]
#[pyo3(signature = (
    def_path,
    net_ranges,
    sram_names,
    ctrl_names,
    seq_hashes_bytes,
    exc_hashes_bytes,
    exc_pids_bytes,
    profiles_in,
    uout_upper_in,
    uin_upper_in,
    default_in_univ,
    max_fanout,
    num_threads
))]
pub fn scan_def_mbist_nets_rs<'py>(
    py: Python<'py>,
    def_path: String,
    net_ranges: Vec<(usize, usize)>,
    sram_names: Vec<Vec<u8>>,
    ctrl_names: Vec<Vec<u8>>,
    seq_hashes_bytes: Vec<u8>,
    exc_hashes_bytes: Vec<u8>,
    exc_pids_bytes: Vec<u8>,
    profiles_in: Vec<Vec<Vec<u8>>>,
    uout_upper_in: Vec<Vec<u8>>,
    uin_upper_in: Vec<Vec<u8>>,
    default_in_univ: bool,
    max_fanout: usize,
    num_threads: usize,
) -> PyResult<Py<PyDict>> {
    let res = py
        .allow_threads(|| -> Result<_, String> {
            let mut sram_hash_to_idx: FxHashMap<i64, usize> = FxHashMap::default();
            let mut sram_hashes: Vec<i64> = Vec::with_capacity(sram_names.len());
            for (idx, sn) in sram_names.iter().enumerate() {
                let h = inst_hash64(sn);
                sram_hash_to_idx.insert(h, idx);
                sram_hashes.push(h);
            }
            let mut ctrl_hashes: FxHashSet<i64> = FxHashSet::default();
            let mut ctrl_hash_list: Vec<i64> = Vec::with_capacity(ctrl_names.len());
            for cn in &ctrl_names {
                let h = inst_hash64(cn);
                ctrl_hashes.insert(h);
                ctrl_hash_list.push(h);
            }

            let mut ncnc: FxHashSet<i64> = FxHashSet::default();
            let mut nssl: FxHashSet<i64> = FxHashSet::default();
            for &sh in &sram_hashes {
                ncnc.insert(sh);
            }
            for &ch in &ctrl_hash_list {
                nssl.insert(ch);
            }
            for chunk in seq_hashes_bytes.chunks_exact(8) {
                let h = i64::from_le_bytes(chunk.try_into().unwrap());
                if !ctrl_hashes.contains(&h) {
                    ncnc.insert(h);
                }
                if !sram_hash_to_idx.contains_key(&h) {
                    nssl.insert(h);
                }
            }
            let mut special_profile: FxHashMap<i64, usize> = FxHashMap::default();
            let exc_n = (exc_hashes_bytes.len() / 8).min(exc_pids_bytes.len() / 4);
            for i in 0..exc_n {
                let h = i64::from_le_bytes(exc_hashes_bytes[i * 8..i * 8 + 8].try_into().unwrap());
                let pid = u32::from_le_bytes(exc_pids_bytes[i * 4..i * 4 + 4].try_into().unwrap())
                    as usize;
                special_profile.insert(h, pid);
            }

            let profiles: Vec<FxHashSet<Vec<u8>>> = profiles_in
                .into_iter()
                .map(|p| p.into_iter().collect())
                .collect();
            let ctx = MbistCtx {
                profiles,
                uout_upper: uout_upper_in.into_iter().collect(),
                uin_upper: uin_upper_in.into_iter().collect(),
                default_in_univ,
                ncnc,
                ctrl_hashes,
                nssl,
                sram_hash_to_idx,
                special_profile,
                max_fanout,
            };

            let n_threads = num_threads.max(1).min(32);
            let pool = build_pool(n_threads)?;
            let is_gz = def_path.to_ascii_lowercase().ends_with(".gz");

            let parts: Vec<(Vec<i64>, Vec<i64>, Vec<(i64, usize, Vec<u8>)>)> =
                if !is_gz && !net_ranges.is_empty() {
                    let file = File::open(Path::new(&def_path)).map_err(|e| e.to_string())?;
                    let meta = file.metadata().map_err(|e| e.to_string())?;
                    if meta.len() == 0 {
                        Vec::new()
                    } else {
                        let mmap =
                            unsafe { MmapOptions::new().map(&file) }.map_err(|e| e.to_string())?;
                        let data: &[u8] = &mmap;
                        let total: usize =
                            net_ranges.iter().map(|&(s, e)| e.saturating_sub(s)).sum();
                        let target_slices = if n_threads >= 2 && total >= 512 * 1024 {
                            n_threads * 2
                        } else {
                            1
                        };
                        let sub = split_mmap_semicolon_ranges(
                            data,
                            &net_ranges,
                            target_slices,
                            (total / target_slices.max(1)).max(256 * 1024),
                        );
                        pool.install(|| {
                            sub.par_iter()
                                .map(|&(s, e)| scan_mbist_nets_slice(&data[s..e], &ctx))
                                .collect()
                        })
                    }
                } else {
                    // Streaming fallback for `.def.gz`
                    let mut reader_box: Box<dyn Read> = if is_gz {
                        let mut child_opt = None;
                        for bin in &["pigz", "gzip"] {
                            if let Ok(ch) = Command::new(bin)
                                .arg("-dc")
                                .arg(&def_path)
                                .stdout(Stdio::piped())
                                .stderr(Stdio::null())
                                .spawn()
                            {
                                child_opt = Some(ch);
                                break;
                            }
                        }
                        if let Some(mut ch) = child_opt {
                            Box::new(BufReader::with_capacity(
                                4 * 1024 * 1024,
                                ch.stdout.take().unwrap(),
                            ))
                        } else {
                            let f = File::open(Path::new(&def_path)).map_err(|e| e.to_string())?;
                            Box::new(MultiGzDecoder::new(BufReader::with_capacity(
                                4 * 1024 * 1024,
                                f,
                            )))
                        }
                    } else {
                        let f = File::open(Path::new(&def_path)).map_err(|e| e.to_string())?;
                        Box::new(BufReader::with_capacity(4 * 1024 * 1024, f))
                    };
                    let mut in_nets = false;
                    let mut buf: Vec<u8> = Vec::with_capacity(8 * 1024 * 1024);
                    let mut tmp = vec![0u8; 4 * 1024 * 1024];
                    let mut out_parts = Vec::new();
                    loop {
                        let nr = reader_box.read(&mut tmp).map_err(|e| e.to_string())?;
                        if nr == 0 {
                            break;
                        }
                        buf.extend_from_slice(&tmp[..nr]);
                        if !in_nets {
                            if let Some(p) = memmem::find(&buf, b"\nNETS ")
                                .or_else(|| memmem::find(&buf, b"\nNETS\t"))
                                .or_else(|| memmem::find(&buf, b"\nnets "))
                            {
                                if let Some(srel) = memchr::memchr(b';', &buf[p + 1..]) {
                                    buf.drain(..p + 1 + srel + 1);
                                    in_nets = true;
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
                        if in_nets {
                            if let Some(ep) = memmem::find(&buf, b"END NETS")
                                .or_else(|| memmem::find(&buf, b"END  NETS"))
                                .or_else(|| memmem::find(&buf, b"end nets"))
                            {
                                out_parts.push(scan_mbist_nets_slice(&buf[..ep], &ctx));
                                break;
                            }
                            if buf.len() >= 4 * 1024 * 1024 {
                                if let Some(ls) = memchr::memrchr(b';', &buf) {
                                    out_parts.push(scan_mbist_nets_slice(&buf[..=ls], &ctx));
                                    buf.drain(..=ls);
                                }
                            }
                        }
                    }
                    out_parts
                };

            let tot_e: usize = parts.iter().map(|p| p.0.len()).sum();
            let mut src_bytes = Vec::with_capacity(tot_e * 8);
            let mut dst_bytes = Vec::with_capacity(tot_e * 8);
            let mut sram_edges_all: Vec<(i64, usize, Vec<u8>)> = Vec::new();
            for (es, ed, se) in parts {
                for v in es {
                    src_bytes.extend_from_slice(&v.to_le_bytes());
                }
                for v in ed {
                    dst_bytes.extend_from_slice(&v.to_le_bytes());
                }
                sram_edges_all.extend(se);
            }
            Ok((src_bytes, dst_bytes, sram_edges_all, ctrl_hash_list, sram_hashes))
        })
        .map_err(PyValueError::new_err)?;

    let (src_bytes, dst_bytes, sram_edges_all, ctrl_hash_list, sram_hashes) = res;
    let out = PyDict::new(py);
    out.set_item("edge_src_bytes", PyBytes::new(py, &src_bytes))?;
    out.set_item("edge_dst_bytes", PyBytes::new(py, &dst_bytes))?;
    let py_se = PyList::empty(py);
    for (dh, s_idx, pin_up) in sram_edges_all {
        py_se.append((dh, s_idx, PyBytes::new(py, &pin_up).unbind()))?;
    }
    out.set_item("sram_edges", py_se)?;
    out.set_item("ctrl_hashes", ctrl_hash_list)?;
    out.set_item("sram_hashes", sram_hashes)?;
    Ok(out.unbind())
}

/// Parallel Rust extractor for `top_bus_extractor.iter_top_def_nets`: returns `[(net_name, [(inst, pin), ...]), ...]`.
#[pyfunction]
#[pyo3(signature = (def_path, net_ranges, num_threads))]
pub fn scan_top_def_nets_rs<'py>(
    py: Python<'py>,
    def_path: String,
    net_ranges: Vec<(usize, usize)>,
    num_threads: usize,
) -> PyResult<Py<PyList>> {
    type TopNetRow = (String, Vec<(String, String)>);
    let rows: Vec<TopNetRow> = py
        .allow_threads(|| -> Result<Vec<TopNetRow>, String> {
            let file = File::open(Path::new(&def_path)).map_err(|e| e.to_string())?;
            let meta = file.metadata().map_err(|e| e.to_string())?;
            if meta.len() == 0 || net_ranges.is_empty() {
                return Ok(Vec::new());
            }
            let mmap = unsafe { MmapOptions::new().map(&file) }.map_err(|e| e.to_string())?;
            let data: &[u8] = &mmap;
            let n_threads = num_threads.max(1).min(32);
            let total: usize = net_ranges.iter().map(|&(s, e)| e.saturating_sub(s)).sum();
            let sub = split_mmap_semicolon_ranges(
                data,
                &net_ranges,
                if n_threads >= 2 && total >= 512 * 1024 {
                    n_threads * 2
                } else {
                    1
                },
                (total / (n_threads * 2).max(1)).max(256 * 1024),
            );
            let pool = build_pool(n_threads)?;
            let parts: Vec<Vec<TopNetRow>> = pool.install(|| {
                sub.par_iter()
                    .map(|&(s, e)| {
                        let cleaned = strip_hash_comments(&data[s..e]);
                        let slice: &[u8] = &cleaned;
                        let mut out = Vec::new();
                        let mut pos = 0usize;
                        while pos < slice.len() {
                            let semi = memchr::memchr(b';', &slice[pos..])
                                .map(|r| pos + r)
                                .unwrap_or(slice.len());
                            let st = trim_ascii(&slice[pos..semi]);
                            pos = if semi < slice.len() { semi + 1 } else { slice.len() };
                            if st.len() < 4 || st[0] != b'-' {
                                continue;
                            }
                            let rest = trim_ascii(&st[1..]);
                            let mut i = 0usize;
                            while i < rest.len() && !rest[i].is_ascii_whitespace() {
                                i += 1;
                            }
                            if i == 0 {
                                continue;
                            }
                            let net_name =
                                String::from_utf8_lossy(&unescape_def_bytes(&rest[..i]))
                                    .into_owned();
                            let after = &rest[i..];
                            let mut conn_end = after.len();
                            let mut scan = 0usize;
                            while let Some(rel) = memchr::memchr(b'+', &after[scan..]) {
                                let p = scan + rel;
                                if p > 0 && after[p - 1] == b'\\' {
                                    scan = p + 1;
                                    continue;
                                }
                                let tail = trim_ascii(&after[p + 1..]);
                                if tail.len() >= 11
                                    && eq_ignore_ascii_case(&tail[..11], b"SYNTHESIZED")
                                {
                                    scan = p + 1;
                                    continue;
                                }
                                conn_end = p;
                                break;
                            }
                            let cslice = &after[..conn_end];
                            let mut conns = Vec::new();
                            let mut cp = 0usize;
                            while let Some(lp_rel) = memchr::memchr(b'(', &cslice[cp..]) {
                                let lp = cp + lp_rel;
                                if lp > 0 && cslice[lp - 1] == b'\\' {
                                    cp = lp + 1;
                                    continue;
                                }
                                let Some(rp_rel) = memchr::memchr(b')', &cslice[lp + 1..]) else {
                                    break;
                                };
                                let inner = trim_ascii(&cslice[lp + 1..lp + 1 + rp_rel]);
                                cp = lp + 2 + rp_rel;
                                let mut toks = inner
                                    .split(|&b| b.is_ascii_whitespace())
                                    .filter(|t| !t.is_empty());
                                if let (Some(ib), Some(pb)) = (toks.next(), toks.next()) {
                                    conns.push((
                                        String::from_utf8_lossy(&unescape_def_bytes(ib))
                                            .into_owned(),
                                        String::from_utf8_lossy(&unescape_def_bytes(pb))
                                            .into_owned(),
                                    ));
                                }
                            }
                            if !conns.is_empty() {
                                out.push((net_name, conns));
                            }
                        }
                        out
                    })
                    .collect()
            });
            Ok(parts.into_iter().flatten().collect())
        })
        .map_err(PyValueError::new_err)?;

    let py_out = PyList::empty(py);
    for (nm, conns) in rows {
        py_out.append((nm, conns))?;
    }
    Ok(py_out.unbind())
}
