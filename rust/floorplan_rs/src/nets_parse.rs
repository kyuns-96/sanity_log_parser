use flate2::read::MultiGzDecoder;
use memchr::memmem;
use memmap2::MmapOptions;
use pyo3::exceptions::PyValueError;
use pyo3::prelude::*;
use pyo3::types::{PyBytes, PyDict, PyList};
use rayon::prelude::*;
use rustc_hash::FxHashMap;
use std::collections::HashMap;
use std::fs::File;
use std::io::{BufReader, Read};
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use crate::util::{
    build_pool, eq_ignore_ascii_case, hilbert_16, parse_i64_ascii, round5,
    split_mmap_semicolon_ranges, strip_def_comments_and_quotes, trim_ascii, unescape_def_name_str,
};

pub const SPATIAL_GLOBAL_BUCKET: u16 = 256;

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub struct HSeg {
    pub lidx: u32,
    pub y: i64,
    pub x0: i64,
    pub len: i64,
    pub taper: i32,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub struct VSeg {
    pub lidx: u32,
    pub x: i64,
    pub y0: i64,
    pub len: i64,
    pub taper: i32,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub struct DSeg {
    pub lidx: u32,
    pub x0: i64,
    pub y0: i64,
    pub x1: i64,
    pub y1: i64,
    pub taper: i32,
}

#[derive(Clone, Copy, Debug)]
pub struct RawVia {
    pub local_vid: u32,
    pub vx: i64,
    pub vy: i64,
    pub cl: u32,
    pub nl_p1: u32, // 0 = None, >0 = nl + 1
}

pub struct ParsedShard {
    pub metals: Vec<String>,
    pub ndrs: Vec<String>,
    pub ndr_first_seq: HashMap<String, (i64, i64)>,
    pub tapers: Vec<f64>,
    pub taper_first_seq: HashMap<u64, (i64, i64)>, // f64::to_bits() -> (seq, stmt_idx)
    pub vias: Vec<String>,
    pub via_ctx_counts: FxHashMap<(u32, u32, u32), u64>,
    pub names_blob: Vec<u8>,
    pub name_ends: Vec<u32>,
    pub ndr_ids: Vec<u32>,
    pub buckets: Vec<u16>,
    pub h_ends: Vec<u32>,
    pub v_ends: Vec<u32>,
    pub d_ends: Vec<u32>,
    pub via_ends: Vec<u32>,
    pub h_segs: Vec<HSeg>,
    pub v_segs: Vec<VSeg>,
    pub d_segs: Vec<DSeg>,
    pub raw_vias: Vec<RawVia>,
    pub wirelen_q: f64,
    pub taper_total: u64,
    pub ndr_net_total: u64,
    pub layer_stats: HashMap<String, [u64; 3]>,
    pub clock_stmts: Vec<(i64, Vec<u8>)>,
    pub via_cont_switched: u64,
    pub via_cont_unresolved: u64,
}

enum AtomicRoutingGrid {
    U64(Vec<AtomicU64>),
    U32(Vec<AtomicU32>),
}

impl AtomicRoutingGrid {
    fn new(n_bins: usize) -> Self {
        if n_bins <= 1_048_576 {
            let mut v = Vec::with_capacity(n_bins);
            v.resize_with(n_bins, || AtomicU64::new(0));
            Self::U64(v)
        } else {
            let mut v = Vec::with_capacity(n_bins);
            v.resize_with(n_bins, || AtomicU32::new(0));
            Self::U32(v)
        }
    }

    #[inline]
    fn add(&self, idx: usize, val: u64) {
        if val == 0 {
            return;
        }
        match self {
            Self::U64(v) => {
                v[idx].fetch_add(val, Ordering::Relaxed);
            }
            Self::U32(v) => {
                let add_u32 = val.min(u32::MAX as u64) as u32;
                let prev = v[idx].fetch_add(add_u32, Ordering::Relaxed);
                if prev > u32::MAX - add_u32 {
                    v[idx].store(u32::MAX, Ordering::Relaxed);
                }
            }
        }
    }

    fn into_le_bytes(self) -> Vec<u8> {
        match self {
            Self::U64(v) => {
                let mut raw = Vec::with_capacity(v.len() * 8);
                for a in v {
                    raw.extend_from_slice(&a.into_inner().to_le_bytes());
                }
                raw
            }
            Self::U32(v) => {
                let mut raw = Vec::with_capacity(v.len() * 4);
                for a in v {
                    raw.extend_from_slice(&a.into_inner().to_le_bytes());
                }
                raw
            }
        }
    }
}

/// Process-wide shared lock-free routing grid store across all worker shards.
/// Avoids O(num_shards * num_layers * cols * rows) RAM blowup on 2048x2048 / 4096x4096 large dies.
struct SharedRoutingGrids {
    n_bins: usize,
    by_name: Mutex<HashMap<String, Arc<AtomicRoutingGrid>>>,
}

impl SharedRoutingGrids {
    fn new(n_bins: usize) -> Self {
        Self {
            n_bins,
            by_name: Mutex::new(HashMap::new()),
        }
    }

    fn get_or_create(&self, name: &str) -> Arc<AtomicRoutingGrid> {
        let mut guard = self.by_name.lock().unwrap();
        if let Some(g) = guard.get(name) {
            return Arc::clone(g);
        }
        let arc = Arc::new(AtomicRoutingGrid::new(self.n_bins));
        guard.insert(name.to_string(), Arc::clone(&arc));
        arc
    }

    fn into_inner(self) -> HashMap<String, AtomicRoutingGrid> {
        let map = self.by_name.into_inner().unwrap();
        map.into_iter()
            .filter_map(|(k, arc)| Arc::try_unwrap(arc).ok().map(|g| (k, g)))
            .collect()
    }
}

pub struct ParseConfig {
    pub include_clock_nets: bool,
    pub build_routing_pack: bool,
    pub collect_clock_nets: bool,
    pub tracks_h: HashMap<String, f64>,
    pub tracks_v: HashMap<String, f64>,
    pub def_widths_exact: HashMap<String, f64>,
    pub def_widths_upper: HashMap<String, f64>,
    pub ndr_widths_um: HashMap<String, HashMap<String, f64>>,
    pub extra_ndr_exact: HashMap<String, HashMap<String, f64>>,
    pub extra_ndr_upper: HashMap<String, HashMap<String, f64>>,
    pub cols: usize,
    pub rows: usize,
    pub x0_dbu: f64,
    pub y0_dbu: f64,
    pub x1_dbu: f64,
    pub y1_dbu: f64,
    pub bin_w_dbu: f64,
    pub bin_h_dbu: f64,
    pub inv_bin_w: f64,
    pub inv_bin_h: f64,
    pub int_bin_w: u64,
    pub int_bin_h: u64,
    pub die_x0_q: f64,
    pub die_y0_q: f64,
    pub die_w_q: f64,
    pub die_h_q: f64,
    pub seed_metals: Vec<String>,
    pub seed_ndrs: Vec<String>,
    /// Via master -> (layer, layer) from DEF `VIAS` + Tech LEF `VIA` definitions.
    pub via_layer_pairs: HashMap<String, (String, String)>,
    /// Metal number -> canonical layer name for the via-name hint fallback.
    pub metal_name_by_num: HashMap<u32, String>,
}

fn is_via_skip_keyword(tok: &[u8]) -> bool {
    // Uppercase match against DEF keywords & orientations
    match tok.len() {
        1 => matches!(tok[0].to_ascii_uppercase(), b'N' | b'S' | b'E' | b'W'),
        2 => {
            let a = tok[0].to_ascii_uppercase();
            let b = tok[1].to_ascii_uppercase();
            matches!(
                (a, b),
                (b'F', b'N') | (b'F', b'S') | (b'F', b'E') | (b'F', b'W') | (b'D', b'O') | (b'B', b'Y')
            )
        }
        3 => {
            eq_ignore_ascii_case(tok, b"NEW")
                || eq_ignore_ascii_case(tok, b"USE")
                || eq_ignore_ascii_case(tok, b"PIN")
        }
        4 => {
            eq_ignore_ascii_case(tok, b"RECT")
                || eq_ignore_ascii_case(tok, b"MASK")
                || eq_ignore_ascii_case(tok, b"STEP")
                || eq_ignore_ascii_case(tok, b"VPIN")
        }
        5 => {
            eq_ignore_ascii_case(tok, b"FIXED")
                || eq_ignore_ascii_case(tok, b"COVER")
                || eq_ignore_ascii_case(tok, b"TAPER")
                || eq_ignore_ascii_case(tok, b"STYLE")
                || eq_ignore_ascii_case(tok, b"SHAPE")
                || eq_ignore_ascii_case(tok, b"XTALK")
        }
        6 => {
            eq_ignore_ascii_case(tok, b"ROUTED")
                || eq_ignore_ascii_case(tok, b"SOURCE")
                || eq_ignore_ascii_case(tok, b"WEIGHT")
                || eq_ignore_ascii_case(tok, b"SUBNET")
        }
        7 => eq_ignore_ascii_case(tok, b"VIRTUAL") || eq_ignore_ascii_case(tok, b"PATTERN"),
        8 => {
            eq_ignore_ascii_case(tok, b"MUSTJOIN")
                || eq_ignore_ascii_case(tok, b"ORIGINAL")
                || eq_ignore_ascii_case(tok, b"PROPERTY")
                || eq_ignore_ascii_case(tok, b"NOSHIELD")
        }
        9 => {
            eq_ignore_ascii_case(tok, b"TAPERRULE")
                || eq_ignore_ascii_case(tok, b"SHIELDNET")
                || eq_ignore_ascii_case(tok, b"FIXEDBUMP")
        }
        14 => eq_ignore_ascii_case(tok, b"NONDEFAULTRULE"),
        _ => false,
    }
}

fn parse_hint_num(digits: &[u8]) -> Option<u32> {
    let mut v: u32 = 0;
    for &d in digits {
        v = v.checked_mul(10)?.checked_add((d - b'0') as u32)?;
    }
    Some(v)
}

/// Emulates `re.search(r"(?:VIA|V|M)(\d+)[_-]?(?:M)?(\d+)", name, re.I)` including backtracking order.
fn via_pair_hint_nums(name: &[u8]) -> Option<(Option<u32>, Option<u32>)> {
    let n = name.len();
    let up = |i: usize| name[i].to_ascii_uppercase();
    for start in 0..n {
        let mut prefixes: [usize; 2] = [0, 0];
        let mut np = 0;
        if start + 3 <= n && up(start) == b'V' && up(start + 1) == b'I' && up(start + 2) == b'A' {
            prefixes[np] = 3;
            np += 1;
        }
        if up(start) == b'V' || up(start) == b'M' {
            prefixes[np] = 1;
            np += 1;
        }
        for &plen in &prefixes[..np] {
            let pos = start + plen;
            let mut run_end = pos;
            while run_end < n && name[run_end].is_ascii_digit() {
                run_end += 1;
            }
            for g1_end in (pos + 1..=run_end).rev() {
                for use_sep in [true, false] {
                    let mut q = g1_end;
                    if use_sep {
                        if q < n && (name[q] == b'_' || name[q] == b'-') {
                            q += 1;
                        } else {
                            continue;
                        }
                    }
                    for use_m in [true, false] {
                        let mut r = q;
                        if use_m {
                            if r < n && up(r) == b'M' {
                                r += 1;
                            } else {
                                continue;
                            }
                        }
                        let mut e = r;
                        while e < n && name[e].is_ascii_digit() {
                            e += 1;
                        }
                        if e > r {
                            return Some((parse_hint_num(&name[pos..g1_end]), parse_hint_num(&name[r..e])));
                        }
                    }
                }
            }
        }
    }
    None
}

/// Emulates `re.match(r"^(?:VIA|V)(\d+)(?:[^0-9]|$)", name, re.I)`.
fn via_single_hint_num(name: &[u8]) -> Option<Option<u32>> {
    let n = name.len();
    let up = |i: usize| name[i].to_ascii_uppercase();
    let mut prefixes: [usize; 2] = [0, 0];
    let mut np = 0;
    if n >= 3 && up(0) == b'V' && up(1) == b'I' && up(2) == b'A' {
        prefixes[np] = 3;
        np += 1;
    }
    if n >= 1 && up(0) == b'V' {
        prefixes[np] = 1;
        np += 1;
    }
    for &plen in &prefixes[..np] {
        let mut e = plen;
        while e < n && name[e].is_ascii_digit() {
            e += 1;
        }
        if e > plen {
            return Some(parse_hint_num(&name[plen..e]));
        }
    }
    None
}

#[inline]
fn is_route_start_kw(tok: &[u8]) -> bool {
    eq_ignore_ascii_case(tok, b"ROUTED")
        || eq_ignore_ascii_case(tok, b"FIXED")
        || eq_ignore_ascii_case(tok, b"COVER")
}

#[inline]
fn has_any_route_hint(s: &[u8]) -> bool {
    memmem::find(s, b"ROUTED").is_some()
        || memmem::find(s, b"FIXED").is_some()
        || memmem::find(s, b"COVER").is_some()
        || memmem::find(s, b"routed").is_some()
        || memmem::find(s, b"fixed").is_some()
        || memmem::find(s, b"cover").is_some()
}

/// Find `+ USE <val>` (case-insensitive) starting from `from_pos`.
fn find_net_use(s: &[u8], from_pos: usize) -> Option<&[u8]> {
    if memmem::find(&s[from_pos..], b"USE").is_none()
        && memmem::find(&s[from_pos..], b"use").is_none()
    {
        return None;
    }
    let mut pos = from_pos;
    while let Some(rel) = memchr::memchr(b'+', &s[pos..]) {
        let mut p = pos + rel + 1;
        while p < s.len() && s[p].is_ascii_whitespace() {
            p += 1;
        }
        if p + 3 <= s.len()
            && eq_ignore_ascii_case(&s[p..p + 3], b"USE")
            && (p + 3 == s.len() || s[p + 3].is_ascii_whitespace())
        {
            let mut q = p + 3;
            while q < s.len() && s[q].is_ascii_whitespace() {
                q += 1;
            }
            let start = q;
            while q < s.len() && (s[q].is_ascii_alphanumeric() || s[q] == b'_') {
                q += 1;
            }
            if q > start {
                return Some(&s[start..q]);
            }
        }
        pos = pos + rel + 1;
    }
    None
}

/// Find `+ NONDEFAULTRULE <name>` (case-insensitive) starting from `from_pos`.
fn find_net_ndr(s: &[u8], from_pos: usize) -> Option<&[u8]> {
    if memmem::find(&s[from_pos..], b"NONDEFAULTRULE").is_none()
        && memmem::find(&s[from_pos..], b"nondefaultrule").is_none()
    {
        return None;
    }
    let mut pos = from_pos;
    while let Some(rel) = memchr::memchr(b'+', &s[pos..]) {
        let mut p = pos + rel + 1;
        while p < s.len() && s[p].is_ascii_whitespace() {
            p += 1;
        }
        if p + 14 <= s.len()
            && eq_ignore_ascii_case(&s[p..p + 14], b"NONDEFAULTRULE")
            && (p + 14 == s.len() || s[p + 14].is_ascii_whitespace())
        {
            let mut q = p + 14;
            while q < s.len() && s[q].is_ascii_whitespace() {
                q += 1;
            }
            let start = q;
            while q < s.len()
                && (s[q].is_ascii_alphanumeric()
                    || matches!(s[q], b'_' | b'.' | b'/' | b'\\' | b'-'))
            {
                q += 1;
            }
            if q > start {
                return Some(&s[start..q]);
            }
        }
        pos = pos + rel + 1;
    }
    None
}

/// Find byte offset of first `+ ROUTED|FIXED|COVER <ws>`.
fn find_first_route_clause(s: &[u8], from_pos: usize) -> Option<usize> {
    let mut pos = from_pos;
    while let Some(rel) = memchr::memchr(b'+', &s[pos..]) {
        let plus_pos = pos + rel;
        let mut p = plus_pos + 1;
        while p < s.len() && s[p].is_ascii_whitespace() {
            p += 1;
        }
        let kw_start = p;
        while p < s.len() && s[p].is_ascii_alphabetic() {
            p += 1;
        }
        if p > kw_start && p < s.len() && s[p].is_ascii_whitespace() {
            if is_route_start_kw(&s[kw_start..p]) {
                return Some(plus_pos);
            }
        }
        pos = plus_pos + 1;
    }
    None
}

/// Tokenize route slice into byte spans: `(`, `)`, or whitespace-delimited tokens (preserving escaped `\(` / `\)`).
fn tokenize_route_slice<'a>(slice: &'a [u8], out: &mut Vec<&'a [u8]>) {
    out.clear();
    let n = slice.len();
    let mut i = 0;
    while i < n {
        let b = slice[i];
        if b.is_ascii_whitespace() {
            i += 1;
            continue;
        }
        if b == b'(' || b == b')' {
            out.push(&slice[i..i + 1]);
            i += 1;
            continue;
        }
        let start = i;
        while i < n {
            let c = slice[i];
            if c == b'\\' && i + 1 < n {
                i += 2;
                continue;
            }
            if c.is_ascii_whitespace() || c == b'(' || c == b')' {
                break;
            }
            i += 1;
        }
        out.push(&slice[start..i]);
    }
}

#[inline]
#[allow(clippy::too_many_arguments)]
fn rasterize_seg(
    grid: &AtomicRoutingGrid,
    stat: &mut [u64; 3],
    ax: i64,
    ay: i64,
    nx: i64,
    ny: i64,
    cfg: &ParseConfig,
) {
    let cols = cfg.cols;
    let rows = cfg.rows;
    let max_gx = (cols as i64) - 1;
    let max_gy = (rows as i64) - 1;
    if ay == ny {
        let ay_f = ay as f64;
        if ax != nx && cfg.y0_dbu <= ay_f && ay_f <= cfg.y1_dbu {
            let mut lo = ax.min(nx);
            let mut hi = ax.max(nx);
            if (hi as f64) > cfg.x0_dbu && (lo as f64) < cfg.x1_dbu {
                if (lo as f64) < cfg.x0_dbu {
                    lo = cfg.x0_dbu as i64;
                }
                if (hi as f64) > cfg.x1_dbu {
                    hi = cfg.x1_dbu as i64;
                }
                let seg_len = hi - lo;
                if seg_len > 0 {
                    stat[0] += 1;
                    stat[1] += seg_len as u64;
                    let gy = (((ay_f - cfg.y0_dbu) * cfg.inv_bin_h) as i64).clamp(0, max_gy) as usize;
                    let gx0 = ((((lo as f64) - cfg.x0_dbu) * cfg.inv_bin_w) as i64).clamp(0, max_gx) as usize;
                    let gx1 = ((((hi as f64) - cfg.x0_dbu) * cfg.inv_bin_w) as i64).clamp(0, max_gx) as usize;
                    let row_off = gy * cols;
                    if gx0 == gx1 {
                        grid.add(row_off + gx0, seg_len as u64);
                    } else {
                        let first_part = (cfg.x0_dbu + ((gx0 + 1) as f64) * cfg.bin_w_dbu) as i64 - lo;
                        if first_part > 0 {
                            grid.add(row_off + gx0, first_part as u64);
                        }
                        let last_part = hi - (cfg.x0_dbu + (gx1 as f64) * cfg.bin_w_dbu) as i64;
                        if last_part > 0 {
                            grid.add(row_off + gx1, last_part as u64);
                        }
                        for gx in (gx0 + 1)..gx1 {
                            grid.add(row_off + gx, cfg.int_bin_w);
                        }
                    }
                }
            }
        }
    } else if ax == nx {
        let ax_f = ax as f64;
        if ay != ny && cfg.x0_dbu <= ax_f && ax_f <= cfg.x1_dbu {
            let mut lo = ay.min(ny);
            let mut hi = ay.max(ny);
            if (hi as f64) > cfg.y0_dbu && (lo as f64) < cfg.y1_dbu {
                if (lo as f64) < cfg.y0_dbu {
                    lo = cfg.y0_dbu as i64;
                }
                if (hi as f64) > cfg.y1_dbu {
                    hi = cfg.y1_dbu as i64;
                }
                let seg_len = hi - lo;
                if seg_len > 0 {
                    stat[0] += 1;
                    stat[2] += seg_len as u64;
                    let gx = (((ax_f - cfg.x0_dbu) * cfg.inv_bin_w) as i64).clamp(0, max_gx) as usize;
                    let gy0 = ((((lo as f64) - cfg.y0_dbu) * cfg.inv_bin_h) as i64).clamp(0, max_gy) as usize;
                    let gy1 = ((((hi as f64) - cfg.y0_dbu) * cfg.inv_bin_h) as i64).clamp(0, max_gy) as usize;
                    if gy0 == gy1 {
                        grid.add(gy0 * cols + gx, seg_len as u64);
                    } else {
                        let first_part = (cfg.y0_dbu + ((gy0 + 1) as f64) * cfg.bin_h_dbu) as i64 - lo;
                        if first_part > 0 {
                            grid.add(gy0 * cols + gx, first_part as u64);
                        }
                        let last_part = hi - (cfg.y0_dbu + (gy1 as f64) * cfg.bin_h_dbu) as i64;
                        if last_part > 0 {
                            grid.add(gy1 * cols + gx, last_part as u64);
                        }
                        for gy in (gy0 + 1)..gy1 {
                            grid.add(gy * cols + gx, cfg.int_bin_h);
                        }
                    }
                }
            }
        }
    } else {
        let dx = (nx - ax) as f64;
        let dy = (ny - ay) as f64;
        let seg_len_f = dx.hypot(dy);
        if seg_len_f > 0.0 {
            let seg_len_i = seg_len_f.round() as u64;
            stat[0] += 1;
            if dx.abs() >= dy.abs() {
                stat[1] += seg_len_i;
            } else {
                stat[2] += seg_len_i;
            }
            let steps = (((dx.abs() * cfg.inv_bin_w).max(dy.abs() * cfg.inv_bin_h)) as usize + 1).clamp(1, 64);
            let part_len = (seg_len_i / (steps as u64)).max(1);
            for s_i in 0..steps {
                let t = (s_i as f64 + 0.5) / (steps as f64);
                let sx = (ax as f64) + dx * t;
                let sy = (ay as f64) + dy * t;
                let gx = ((sx - cfg.x0_dbu) * cfg.inv_bin_w) as i64;
                let gy = ((sy - cfg.y0_dbu) * cfg.inv_bin_h) as i64;
                if gx >= 0 && gx <= max_gx && gy >= 0 && gy <= max_gy {
                    grid.add((gy as usize) * cols + (gx as usize), part_len);
                }
            }
        }
    }
}

struct WorkerAcc<'c> {
    cfg: &'c ParseConfig,
    shared_grids: Option<&'c SharedRoutingGrids>,
    metals: Vec<String>,
    metal_idx_by_name: FxHashMap<String, u32>,
    metal_b_cache: FxHashMap<Vec<u8>, u32>,
    grids_by_lidx: Vec<Option<Arc<AtomicRoutingGrid>>>,
    stats_by_lidx: Vec<[u64; 3]>,

    ndrs: Vec<String>,
    ndr_id_by_name: FxHashMap<String, u32>,
    ndr_b_cache: FxHashMap<Vec<u8>, u32>,
    ndr_first_seq: HashMap<String, (i64, i64)>,

    tapers: Vec<f64>,
    taper_idx_by_bits: FxHashMap<u64, i32>,
    taper_first_seq: HashMap<u64, (i64, i64)>,
    taper_def_by_lidx: FxHashMap<u32, i32>,

    vias: Vec<String>,
    via_id_by_name: FxHashMap<String, u32>,
    via_b_cache: FxHashMap<Vec<u8>, i32>,
    via_ctx_counts: FxHashMap<(u32, u32, u32), u64>,
    via_pair_cache: FxHashMap<Vec<u8>, Option<(u32, u32)>>,
    via_cont_switched: u64,
    via_cont_unresolved: u64,

    names_blob: Vec<u8>,
    name_ends: Vec<u32>,
    ndr_ids: Vec<u32>,
    buckets: Vec<u16>,
    h_ends: Vec<u32>,
    v_ends: Vec<u32>,
    d_ends: Vec<u32>,
    via_ends: Vec<u32>,
    h_segs: Vec<HSeg>,
    v_segs: Vec<VSeg>,
    d_segs: Vec<DSeg>,
    raw_vias: Vec<RawVia>,
    wirelen_q: f64,
    taper_total: u64,
    ndr_net_total: u64,
    clock_stmts: Vec<(i64, Vec<u8>)>,
}

impl<'c> WorkerAcc<'c> {
    fn new(cfg: &'c ParseConfig, shared_grids: Option<&'c SharedRoutingGrids>) -> Self {
        let mut metals = cfg.seed_metals.clone();
        let mut metal_idx_by_name = FxHashMap::default();
        let mut metal_b_cache = FxHashMap::default();
        for (i, nm) in metals.iter().enumerate() {
            metal_idx_by_name.insert(nm.clone(), i as u32);
            metal_b_cache.insert(nm.as_bytes().to_vec(), i as u32);
        }
        let m_len = metals.len();
        let grids_by_lidx = vec![None; m_len];
        let stats_by_lidx = vec![[0u64; 3]; m_len];

        let ndrs = cfg.seed_ndrs.clone();
        let mut ndr_id_by_name = FxHashMap::default();
        let mut ndr_b_cache = FxHashMap::default();
        let mut ndr_first_seq = HashMap::new();
        for (i, nm) in ndrs.iter().enumerate() {
            let id = (i + 1) as u32;
            ndr_id_by_name.insert(nm.clone(), id);
            ndr_b_cache.insert(nm.as_bytes().to_vec(), id);
            ndr_first_seq.insert(nm.clone(), (-1i64, i as i64));
        }

        // Suppress unused mut warning
        let _ = &mut metals;

        Self {
            cfg,
            shared_grids,
            metals,
            metal_idx_by_name,
            metal_b_cache,
            grids_by_lidx,
            stats_by_lidx,
            ndrs,
            ndr_id_by_name,
            ndr_b_cache,
            ndr_first_seq,
            tapers: Vec::new(),
            taper_idx_by_bits: FxHashMap::default(),
            taper_first_seq: HashMap::new(),
            taper_def_by_lidx: FxHashMap::default(),
            vias: Vec::new(),
            via_id_by_name: FxHashMap::default(),
            via_b_cache: FxHashMap::default(),
            via_ctx_counts: FxHashMap::default(),
            via_pair_cache: FxHashMap::default(),
            via_cont_switched: 0,
            via_cont_unresolved: 0,
            names_blob: Vec::with_capacity(64 * 1024),
            name_ends: Vec::with_capacity(4096),
            ndr_ids: Vec::with_capacity(4096),
            buckets: Vec::with_capacity(4096),
            h_ends: Vec::with_capacity(4096),
            v_ends: Vec::with_capacity(4096),
            d_ends: Vec::with_capacity(4096),
            via_ends: Vec::with_capacity(4096),
            h_segs: Vec::with_capacity(16384),
            v_segs: Vec::with_capacity(16384),
            d_segs: Vec::new(),
            raw_vias: Vec::with_capacity(16384),
            wirelen_q: 0.0,
            taper_total: 0,
            ndr_net_total: 0,
            clock_stmts: Vec::new(),
        }
    }

    #[inline]
    fn get_or_reg_metal(&mut self, raw: &[u8]) -> u32 {
        if let Some(&idx) = self.metal_b_cache.get(raw) {
            if self.cfg.build_routing_pack && self.grids_by_lidx[idx as usize].is_none() {
                if let Some(sg) = self.shared_grids {
                    self.grids_by_lidx[idx as usize] = Some(sg.get_or_create(&self.metals[idx as usize]));
                }
            }
            return idx;
        }
        let lname = unescape_def_name_str(raw);
        let idx = if let Some(&existing) = self.metal_idx_by_name.get(&lname) {
            existing
        } else {
            let new_idx = self.metals.len() as u32;
            self.metals.push(lname.clone());
            self.metal_idx_by_name.insert(lname, new_idx);
            self.grids_by_lidx.push(None);
            self.stats_by_lidx.push([0u64; 3]);
            new_idx
        };
        if self.cfg.build_routing_pack && self.grids_by_lidx[idx as usize].is_none() {
            if let Some(sg) = self.shared_grids {
                self.grids_by_lidx[idx as usize] = Some(sg.get_or_create(&self.metals[idx as usize]));
            }
        }
        self.metal_b_cache.insert(raw.to_vec(), idx);
        idx
    }

    #[inline]
    fn get_or_reg_via(&mut self, raw: &[u8]) -> i32 {
        if let Some(&vid) = self.via_b_cache.get(raw) {
            return vid;
        }
        if is_via_skip_keyword(raw) {
            self.via_b_cache.insert(raw.to_vec(), -1);
            return -1;
        }
        let vname = unescape_def_name_str(raw);
        if vname.is_empty() {
            self.via_b_cache.insert(raw.to_vec(), -1);
            return -1;
        }
        let vid = if let Some(&existing) = self.via_id_by_name.get(&vname) {
            existing as i32
        } else {
            let new_id = self.vias.len() as u32;
            self.vias.push(vname.clone());
            self.via_id_by_name.insert(vname, new_id);
            new_id as i32
        };
        self.via_b_cache.insert(raw.to_vec(), vid);
        vid
    }

    /// Resolve a via master to its two metal layers (local indices): DEF `VIAS` / Tech LEF `VIA`
    /// definitions first, then the same built-in name hint the parent uses. Cached per raw token.
    fn resolve_via_layer_pair(&mut self, raw: &[u8]) -> Option<(u32, u32)> {
        if let Some(&hit) = self.via_pair_cache.get(raw) {
            return hit;
        }
        let cfg: &ParseConfig = self.cfg;
        let vname = unescape_def_name_str(raw);
        let names: Option<(String, String)> = if let Some((a, b)) = cfg.via_layer_pairs.get(&vname) {
            Some((a.clone(), b.clone()))
        } else {
            let vb = vname.as_bytes();
            let by_num = |n: Option<u32>| n.and_then(|k| cfg.metal_name_by_num.get(&k).cloned());
            let mut found: Option<(String, String)> = None;
            if let Some((n1, n2)) = via_pair_hint_nums(vb) {
                if let (Some(a), Some(b)) = (by_num(n1), by_num(n2)) {
                    if a != b {
                        found = Some((a, b));
                    }
                }
            }
            if found.is_none() {
                if let Some(n1) = via_single_hint_num(vb) {
                    if let (Some(a), Some(b)) = (by_num(n1), by_num(n1.and_then(|k| k.checked_add(1)))) {
                        if a != b {
                            found = Some((a, b));
                        }
                    }
                }
            }
            found
        };
        let res = match names {
            Some((a, b)) if a != b => {
                let ia = self.get_or_reg_metal(a.as_bytes());
                let ib = self.get_or_reg_metal(b.as_bytes());
                if ia != ib {
                    Some((ia, ib))
                } else {
                    None
                }
            }
            _ => None,
        };
        self.via_pair_cache.insert(raw.to_vec(), res);
        res
    }

    fn lookup_default_width(&self, lname: &str) -> Option<f64> {
        if let Some(&w) = self.cfg.def_widths_exact.get(lname) {
            return Some(w);
        }
        self.cfg.def_widths_upper.get(&lname.to_ascii_uppercase()).copied()
    }

    fn lookup_ndr_layer_width(&self, rname: &str, lname: &str) -> Option<f64> {
        if let Some(lmap) = self.cfg.ndr_widths_um.get(rname) {
            if let Some(&w) = lmap.get(lname) {
                if w > 0.0 {
                    return Some(w);
                }
            }
            let lu = lname.to_ascii_uppercase();
            for (k, &v) in lmap {
                if k.to_ascii_uppercase() == lu && v > 0.0 {
                    return Some(v);
                }
            }
        }
        if let Some(emap) = self.cfg.extra_ndr_exact.get(rname) {
            if let Some(&w) = emap.get(lname) {
                if w > 0.0 {
                    return Some(w);
                }
            }
            if let Some(umap) = self.cfg.extra_ndr_upper.get(rname) {
                return umap.get(&lname.to_ascii_uppercase()).copied();
            }
        }
        None
    }

    fn get_taper_idx(&mut self, width_um: f64, seq_key: (i64, i64)) -> i32 {
        let w = round5(width_um);
        let bits = w.to_bits();
        if let Some(&idx) = self.taper_idx_by_bits.get(&bits) {
            return idx;
        }
        let idx = self.tapers.len() as i32;
        self.tapers.push(w);
        self.taper_idx_by_bits.insert(bits, idx);
        self.taper_first_seq.insert(bits, seq_key);
        idx
    }

    fn commit_net(
        &mut self,
        net_name_utf8: &[u8],
        ndr_id: u32,
        mut h_tmp: Vec<HSeg>,
        mut v_tmp: Vec<VSeg>,
        mut d_tmp: Vec<DSeg>,
        vias_tmp: &[RawVia],
    ) {
        // 1. Canonicalize & collinear-merge H segments
        let h_start = self.h_segs.len();
        if h_tmp.len() == 1 {
            if h_tmp[0].len > 0 {
                self.h_segs.push(h_tmp[0]);
            }
        } else if h_tmp.len() > 1 {
            h_tmp.retain(|s| s.len > 0);
            // Sort by (lidx, y, taper, x0, len) so collinear runs are contiguous!
            h_tmp.sort_unstable_by(|a, b| {
                a.lidx
                    .cmp(&b.lidx)
                    .then(a.y.cmp(&b.y))
                    .then(a.taper.cmp(&b.taper))
                    .then(a.x0.cmp(&b.x0))
                    .then(a.len.cmp(&b.len))
            });
            let mut i = 0;
            while i < h_tmp.len() {
                let first = h_tmp[i];
                let mut cur_s = first.x0;
                let mut cur_e = first.x0 + first.len;
                i += 1;
                while i < h_tmp.len()
                    && h_tmp[i].lidx == first.lidx
                    && h_tmp[i].y == first.y
                    && h_tmp[i].taper == first.taper
                {
                    let ns = h_tmp[i].x0;
                    let ne = ns + h_tmp[i].len;
                    if ns <= cur_e {
                        if ne > cur_e {
                            cur_e = ne;
                        }
                    } else {
                        self.h_segs.push(HSeg {
                            lidx: first.lidx,
                            y: first.y,
                            x0: cur_s,
                            len: cur_e - cur_s,
                            taper: first.taper,
                        });
                        cur_s = ns;
                        cur_e = ne;
                    }
                    i += 1;
                }
                self.h_segs.push(HSeg {
                    lidx: first.lidx,
                    y: first.y,
                    x0: cur_s,
                    len: cur_e - cur_s,
                    taper: first.taper,
                });
            }
            // Final canonical order: (lidx, y, x0, len, taper)
            self.h_segs[h_start..].sort_unstable();
        }

        // 2. Canonicalize & collinear-merge V segments
        let v_start = self.v_segs.len();
        if v_tmp.len() == 1 {
            if v_tmp[0].len > 0 {
                self.v_segs.push(v_tmp[0]);
            }
        } else if v_tmp.len() > 1 {
            v_tmp.retain(|s| s.len > 0);
            v_tmp.sort_unstable_by(|a, b| {
                a.lidx
                    .cmp(&b.lidx)
                    .then(a.x.cmp(&b.x))
                    .then(a.taper.cmp(&b.taper))
                    .then(a.y0.cmp(&b.y0))
                    .then(a.len.cmp(&b.len))
            });
            let mut i = 0;
            while i < v_tmp.len() {
                let first = v_tmp[i];
                let mut cur_s = first.y0;
                let mut cur_e = first.y0 + first.len;
                i += 1;
                while i < v_tmp.len()
                    && v_tmp[i].lidx == first.lidx
                    && v_tmp[i].x == first.x
                    && v_tmp[i].taper == first.taper
                {
                    let ns = v_tmp[i].y0;
                    let ne = ns + v_tmp[i].len;
                    if ns <= cur_e {
                        if ne > cur_e {
                            cur_e = ne;
                        }
                    } else {
                        self.v_segs.push(VSeg {
                            lidx: first.lidx,
                            x: first.x,
                            y0: cur_s,
                            len: cur_e - cur_s,
                            taper: first.taper,
                        });
                        cur_s = ns;
                        cur_e = ne;
                    }
                    i += 1;
                }
                self.v_segs.push(VSeg {
                    lidx: first.lidx,
                    x: first.x,
                    y0: cur_s,
                    len: cur_e - cur_s,
                    taper: first.taper,
                });
            }
            self.v_segs[v_start..].sort_unstable();
        }

        // 3. Canonicalize & dedupe diagonal segments
        let d_start = self.d_segs.len();
        if !d_tmp.is_empty() {
            for s in &mut d_tmp {
                if (s.x1, s.y1) < (s.x0, s.y0) {
                    std::mem::swap(&mut s.x0, &mut s.x1);
                    std::mem::swap(&mut s.y0, &mut s.y1);
                }
            }
            d_tmp.retain(|s| s.x0 != s.x1 || s.y0 != s.y1);
            d_tmp.sort_unstable();
            d_tmp.dedup();
            self.d_segs.extend_from_slice(&d_tmp);
        }

        // 4. BBox, wirelength, tapers, and raw vias
        let mut nx0 = i64::MAX;
        let mut ny0 = i64::MAX;
        let mut nx1 = i64::MIN;
        let mut ny1 = i64::MIN;
        let mut wl = 0.0f64;
        let mut tcnt = 0u64;

        for s in &self.h_segs[h_start..] {
            wl += s.len as f64;
            if s.taper >= 0 {
                tcnt += 1;
            }
            if s.x0 < nx0 {
                nx0 = s.x0;
            }
            let x1 = s.x0 + s.len;
            if x1 > nx1 {
                nx1 = x1;
            }
            if s.y < ny0 {
                ny0 = s.y;
            }
            if s.y > ny1 {
                ny1 = s.y;
            }
        }
        for s in &self.v_segs[v_start..] {
            wl += s.len as f64;
            if s.taper >= 0 {
                tcnt += 1;
            }
            if s.x < nx0 {
                nx0 = s.x;
            }
            if s.x > nx1 {
                nx1 = s.x;
            }
            if s.y0 < ny0 {
                ny0 = s.y0;
            }
            let y1 = s.y0 + s.len;
            if y1 > ny1 {
                ny1 = y1;
            }
        }
        for s in &self.d_segs[d_start..] {
            wl += ((s.x1 - s.x0) as f64).hypot((s.y1 - s.y0) as f64);
            if s.taper >= 0 {
                tcnt += 1;
            }
            let lx = s.x0.min(s.x1);
            let hx = s.x0.max(s.x1);
            let ly = s.y0.min(s.y1);
            let hy = s.y0.max(s.y1);
            if lx < nx0 {
                nx0 = lx;
            }
            if hx > nx1 {
                nx1 = hx;
            }
            if ly < ny0 {
                ny0 = ly;
            }
            if hy > ny1 {
                ny1 = hy;
            }
        }
        for v in vias_tmp {
            self.raw_vias.push(*v);
            *self
                .via_ctx_counts
                .entry((v.local_vid, v.cl, v.nl_p1))
                .or_insert(0) += 1;
            if v.vx < nx0 {
                nx0 = v.vx;
            }
            if v.vx > nx1 {
                nx1 = v.vx;
            }
            if v.vy < ny0 {
                ny0 = v.vy;
            }
            if v.vy > ny1 {
                ny1 = v.vy;
            }
        }

        // Exact spatial Hilbert bucket match with Python net_route_pack._net_spatial_bucket
        let bucket = if nx0 == i64::MAX || self.cfg.die_w_q <= 0.0 || self.cfg.die_h_q <= 0.0 {
            0u16
        } else if ((nx1 - nx0) as f64) > self.cfg.die_w_q * 0.25
            || ((ny1 - ny0) as f64) > self.cfg.die_h_q * 0.25
        {
            SPATIAL_GLOBAL_BUCKET
        } else {
            let cx = ((nx0 + nx1) as f64) * 0.5;
            let cy = ((ny0 + ny1) as f64) * 0.5;
            let tx = (((cx - self.cfg.die_x0_q) / self.cfg.die_w_q) * 16.0) as i32;
            let ty = (((cy - self.cfg.die_y0_q) / self.cfg.die_h_q) * 16.0) as i32;
            hilbert_16(tx.clamp(0, 15), ty.clamp(0, 15))
        };

        self.names_blob.extend_from_slice(net_name_utf8);
        self.name_ends.push(self.names_blob.len() as u32);
        self.ndr_ids.push(ndr_id);
        self.buckets.push(bucket);
        self.h_ends.push(self.h_segs.len() as u32);
        self.v_ends.push(self.v_segs.len() as u32);
        self.d_ends.push(self.d_segs.len() as u32);
        self.via_ends.push(self.raw_vias.len() as u32);
        self.wirelen_q += wl;
        self.taper_total += tcnt;
        if ndr_id > 0 {
            self.ndr_net_total += 1;
        }
    }

    fn process_block(&mut self, block: &[u8], seq_id: i64) {
        let cleaned_block = strip_def_comments_and_quotes(block);
        let block = cleaned_block.as_ref();
        let mut toks: Vec<&[u8]> = Vec::with_capacity(256);
        let mut stmt_idx: i64 = 0;
        let mut pos = 0usize;
        let blen = block.len();
        while pos < blen {
            let next_semi = memchr::memchr(b';', &block[pos..])
                .map(|r| pos + r)
                .unwrap_or(blen);
            let stmt = &block[pos..next_semi];
            pos = if next_semi < blen { next_semi + 1 } else { blen };
            let cur_stmt_idx = stmt_idx;
            stmt_idx += 1;

            let s = trim_ascii(stmt);
            if s.is_empty() || s[0] != b'-' {
                continue;
            }

            let mut use_val: &[u8] = b"SIGNAL";
            let mut use_checked = false;
            if self.cfg.collect_clock_nets
                && (memmem::find(s, b"CLOCK").is_some() || memmem::find(s, b"clock").is_some())
            {
                use_checked = true;
                if let Some(uv) = find_net_use(s, 0) {
                    use_val = uv;
                    if eq_ignore_ascii_case(uv, b"CLOCK") {
                        self.clock_stmts.push((seq_id * 1_000_000 + cur_stmt_idx, stmt.to_vec()));
                    }
                }
            }

            if !has_any_route_hint(s) {
                continue;
            }

            let first_plus = match memchr::memchr(b'+', s) {
                Some(p) => p,
                None => continue,
            };

            if !use_checked {
                if let Some(uv) = find_net_use(s, first_plus) {
                    use_val = uv;
                }
            }

            let mut keep_for_net_pack = true;
            if eq_ignore_ascii_case(use_val, b"POWER") || eq_ignore_ascii_case(use_val, b"GROUND") {
                keep_for_net_pack = false;
            } else if eq_ignore_ascii_case(use_val, b"CLOCK") && !self.cfg.include_clock_nets {
                keep_for_net_pack = false;
            }

            if !keep_for_net_pack && !self.cfg.build_routing_pack {
                continue;
            }

            let route_start = match find_first_route_clause(s, first_plus) {
                Some(p) => p,
                None => continue,
            };

            // Extract net name from `- <net_name>`
            let rest = trim_ascii(&s[1..first_plus]);
            if rest.is_empty() {
                continue;
            }
            let mut name_end = 0;
            while name_end < rest.len() && !rest[name_end].is_ascii_whitespace() {
                name_end += 1;
            }
            let raw_name = &rest[..name_end];
            if raw_name.is_empty() {
                continue;
            }
            let owned_name: String;
            let net_name_utf8: &[u8] = if memchr::memchr(b'\\', raw_name).is_none() && raw_name.is_ascii() {
                raw_name
            } else {
                owned_name = unescape_def_name_str(raw_name);
                if owned_name.is_empty() {
                    continue;
                }
                owned_name.as_bytes()
            };

            let mut ndr_id: u32 = 0;
            if keep_for_net_pack {
                if let Some(rb) = find_net_ndr(s, first_plus) {
                    if let Some(&cached_id) = self.ndr_b_cache.get(rb) {
                        ndr_id = cached_id;
                    } else {
                        let rname = unescape_def_name_str(rb);
                        if !rname.is_empty() {
                            let id = if let Some(&existing) = self.ndr_id_by_name.get(&rname) {
                                existing
                            } else {
                                let new_id = (self.ndrs.len() + 1) as u32;
                                self.ndrs.push(rname.clone());
                                self.ndr_id_by_name.insert(rname.clone(), new_id);
                                self.ndr_first_seq.insert(rname, (seq_id, cur_stmt_idx));
                                new_id
                            };
                            self.ndr_b_cache.insert(rb.to_vec(), id);
                            ndr_id = id;
                        }
                    }
                }
            }

            let mut h_tmp: Vec<HSeg> = Vec::new();
            let mut v_tmp: Vec<VSeg> = Vec::new();
            let mut d_tmp: Vec<DSeg> = Vec::new();
            let mut vias_tmp: Vec<RawVia> = Vec::new();

            tokenize_route_slice(&s[route_start..], &mut toks);
            let nt = toks.len();
            let mut i = 0usize;
            let mut in_routed = false;
            let mut cur_lidx: u32 = 0;
            let mut cur_x: Option<i64> = None;
            let mut cur_y: Option<i64> = None;
            let mut cur_taper: i32 = -1;
            let mut last_via_pending_next: Option<usize> = None;
            let mut pending_via_next_layer: Option<(usize, u32)> = None;
            // DEF: routing points right after a via continue on the via's other layer.
            // `Some((recorded via index, switched layer))` until the next token decides.
            let mut via_cont: Option<(Option<usize>, Option<u32>)> = None;

            while i < nt {
                let tok = toks[i];
                if tok == b"(" {
                    if !in_routed {
                        i += 1;
                        while i < nt && toks[i] != b")" {
                            i += 1;
                        }
                        if i < nt {
                            i += 1;
                        }
                        continue;
                    }
                    if i + 2 >= nt {
                        break;
                    }
                    let tx = toks[i + 1];
                    let ty = toks[i + 2];
                    let mut j = i + 3;
                    if j < nt && toks[j] == b")" {
                        i = j + 1;
                    } else if j + 1 < nt && toks[j + 1] == b")" {
                        i = j + 2;
                    } else {
                        while j < nt && toks[j] != b")" {
                            j += 1;
                        }
                        i = if j < nt { j + 1 } else { nt };
                    }
                    if let Some((rec_idx, sw)) = via_cont.take() {
                        if let Some(nl) = sw {
                            self.via_cont_switched += 1;
                            if let Some(ri) = rec_idx {
                                vias_tmp[ri].nl_p1 = nl + 1;
                            }
                        } else {
                            self.via_cont_unresolved += 1;
                        }
                    }
                    last_via_pending_next = None;
                    let nx = if tx == b"*" {
                        cur_x
                    } else {
                        parse_i64_ascii(tx)
                    };
                    let ny = if ty == b"*" {
                        cur_y
                    } else {
                        parse_i64_ascii(ty)
                    };
                    let (Some(nx), Some(ny)) = (nx, ny) else {
                        pending_via_next_layer = None;
                        continue;
                    };
                    if let Some((p_idx, p_nl)) = pending_via_next_layer.take() {
                        if vias_tmp[p_idx].vx == nx && vias_tmp[p_idx].vy == ny {
                            vias_tmp[p_idx].nl_p1 = p_nl + 1;
                        }
                    }
                    if let (Some(ax), Some(ay)) = (cur_x, cur_y) {
                        if self.cfg.build_routing_pack {
                            if let Some(ref grid) = self.grids_by_lidx[cur_lidx as usize] {
                                rasterize_seg(
                                    grid,
                                    &mut self.stats_by_lidx[cur_lidx as usize],
                                    ax,
                                    ay,
                                    nx,
                                    ny,
                                    self.cfg,
                                );
                            }
                        }
                        if keep_for_net_pack {
                            if ay == ny {
                                if ax != nx {
                                    let lo = ax.min(nx);
                                    let hi = ax.max(nx);
                                    h_tmp.push(HSeg {
                                        lidx: cur_lidx,
                                        y: ay,
                                        x0: lo,
                                        len: hi - lo,
                                        taper: cur_taper,
                                    });
                                }
                            } else if ax == nx {
                                let lo = ay.min(ny);
                                let hi = ay.max(ny);
                                v_tmp.push(VSeg {
                                    lidx: cur_lidx,
                                    x: ax,
                                    y0: lo,
                                    len: hi - lo,
                                    taper: cur_taper,
                                });
                            } else {
                                d_tmp.push(DSeg {
                                    lidx: cur_lidx,
                                    x0: ax,
                                    y0: ay,
                                    x1: nx,
                                    y1: ny,
                                    taper: cur_taper,
                                });
                            }
                        }
                    }
                    cur_x = Some(nx);
                    cur_y = Some(ny);
                    continue;
                }

                if eq_ignore_ascii_case(tok, b"NEW") {
                    if i + 1 < nt {
                        let lb = toks[i + 1];
                        i += 2;
                        if in_routed {
                            via_cont = None;
                            cur_lidx = self.get_or_reg_metal(lb);
                            if let Some(lv) = last_via_pending_next.take() {
                                pending_via_next_layer = Some((lv, cur_lidx));
                            } else {
                                pending_via_next_layer = None;
                            }
                            cur_x = None;
                            cur_y = None;
                            cur_taper = -1;
                        }
                    } else {
                        i += 1;
                    }
                    continue;
                }

                if tok[0] == b'+' {
                    let (kw_b, next_i) = if tok.len() == 1 {
                        if i + 1 >= nt {
                            break;
                        }
                        (toks[i + 1], i + 2)
                    } else {
                        (&tok[1..], i + 1)
                    };
                    if is_route_start_kw(kw_b) {
                        if next_i < nt {
                            let lb = toks[next_i];
                            i = next_i + 1;
                            in_routed = true;
                            cur_lidx = self.get_or_reg_metal(lb);
                            cur_x = None;
                            cur_y = None;
                            cur_taper = -1;
                            last_via_pending_next = None;
                            pending_via_next_layer = None;
                            via_cont = None;
                        } else {
                            break;
                        }
                    } else {
                        in_routed = false;
                        cur_x = None;
                        cur_y = None;
                        cur_taper = -1;
                        last_via_pending_next = None;
                        pending_via_next_layer = None;
                        via_cont = None;
                        i = next_i;
                    }
                    continue;
                }

                if !in_routed {
                    i += 1;
                    continue;
                }

                if eq_ignore_ascii_case(tok, b"RECT") {
                    // DEF 5.8: `RECT ( dx1 dy1 dx2 dy2 )` is ONE group that keeps the current point and layer,
                    // so a following `( x y )` is a real routing point. Only the legacy two-point
                    // `RECT ( x1 y1 ) ( x2 y2 )` form consumes a second group.
                    i += 1;
                    if i < nt && toks[i] == b"(" {
                        let g0 = i + 1;
                        i += 1;
                        while i < nt && toks[i] != b")" {
                            i += 1;
                        }
                        let n_vals = i - g0;
                        if i < nt {
                            i += 1;
                        }
                        if n_vals == 2 && i < nt && toks[i] == b"(" {
                            i += 1;
                            while i < nt && toks[i] != b")" {
                                i += 1;
                            }
                            if i < nt {
                                i += 1;
                            }
                        }
                    }
                    continue;
                }

                if eq_ignore_ascii_case(tok, b"MASK")
                    || eq_ignore_ascii_case(tok, b"STYLE")
                    || eq_ignore_ascii_case(tok, b"SHAPE")
                {
                    i += 2;
                    continue;
                }

                if eq_ignore_ascii_case(tok, b"TAPER") {
                    if keep_for_net_pack && ndr_id > 0 {
                        if let Some(&tidx) = self.taper_def_by_lidx.get(&cur_lidx) {
                            cur_taper = tidx;
                        } else {
                            let lname = self.metals[cur_lidx as usize].clone();
                            let def_w = self.lookup_default_width(&lname).unwrap_or_else(|| {
                                self.cfg
                                    .tracks_h
                                    .get(&lname)
                                    .or_else(|| self.cfg.tracks_v.get(&lname))
                                    .map(|&p| round5(0.5 * p))
                                    .unwrap_or(0.05)
                            });
                            let tidx = self.get_taper_idx(def_w, (seq_id, cur_stmt_idx));
                            self.taper_def_by_lidx.insert(cur_lidx, tidx);
                            cur_taper = tidx;
                        }
                    }
                    i += 1;
                    continue;
                }

                if eq_ignore_ascii_case(tok, b"TAPERRULE") {
                    if i + 1 < nt {
                        if keep_for_net_pack {
                            let tr_name = unescape_def_name_str(toks[i + 1]);
                            let lname = self.metals[cur_lidx as usize].clone();
                            if let Some(tr_w) = self.lookup_ndr_layer_width(&tr_name, &lname) {
                                if tr_w > 0.0 {
                                    cur_taper = self.get_taper_idx(tr_w, (seq_id, cur_stmt_idx));
                                }
                            }
                        }
                        i += 2;
                    } else {
                        i += 1;
                    }
                    continue;
                }

                if eq_ignore_ascii_case(tok, b"VIRTUAL") {
                    cur_x = None;
                    cur_y = None;
                    last_via_pending_next = None;
                    pending_via_next_layer = None;
                    via_cont = None;
                    i += 1;
                    continue;
                }

                if eq_ignore_ascii_case(tok, b"DO") {
                    if i + 3 < nt && eq_ignore_ascii_case(toks[i + 2], b"BY") {
                        i += 4;
                        if i + 2 < nt && eq_ignore_ascii_case(toks[i], b"STEP") {
                            i += 3;
                        }
                    } else {
                        i += 1;
                    }
                    continue;
                }

                // Bare identifier -> via master name
                let b0 = tok[0];
                if b0.is_ascii_alphabetic() || b0 == b'_' || b0 == b'\\' {
                    if let (Some(cx), Some(cy)) = (cur_x, cur_y) {
                        if !is_via_skip_keyword(tok) {
                            let mut rec_idx: Option<usize> = None;
                            if keep_for_net_pack {
                                let vid = self.get_or_reg_via(tok);
                                if vid >= 0 {
                                    rec_idx = Some(vias_tmp.len());
                                    last_via_pending_next = rec_idx;
                                    vias_tmp.push(RawVia {
                                        local_vid: vid as u32,
                                        vx: cx,
                                        vy: cy,
                                        cl: cur_lidx,
                                        nl_p1: 0,
                                    });
                                }
                            }
                            // DEF: the via switches the current routing layer to its other layer
                            let switched = match self.resolve_via_layer_pair(tok) {
                                Some((a, b)) if a == cur_lidx => Some(b),
                                Some((a, b)) if b == cur_lidx => Some(a),
                                _ => None,
                            };
                            if let Some(nl) = switched {
                                cur_lidx = nl;
                            }
                            via_cont = Some((rec_idx, switched));
                        }
                    }
                }
                i += 1;
            }

            if keep_for_net_pack
                && (!h_tmp.is_empty() || !v_tmp.is_empty() || !d_tmp.is_empty() || !vias_tmp.is_empty())
            {
                self.commit_net(net_name_utf8, ndr_id, h_tmp, v_tmp, d_tmp, &vias_tmp);
            }
        }
    }

    fn finish(self) -> ParsedShard {
        let mut layer_stats = HashMap::new();
        for (i, st) in self.stats_by_lidx.into_iter().enumerate() {
            if st[0] > 0 {
                layer_stats.insert(self.metals[i].clone(), st);
            }
        }
        ParsedShard {
            metals: self.metals,
            ndrs: self.ndrs,
            ndr_first_seq: self.ndr_first_seq,
            tapers: self.tapers,
            taper_first_seq: self.taper_first_seq,
            vias: self.vias,
            via_ctx_counts: self.via_ctx_counts,
            names_blob: self.names_blob,
            name_ends: self.name_ends,
            ndr_ids: self.ndr_ids,
            buckets: self.buckets,
            h_ends: self.h_ends,
            v_ends: self.v_ends,
            d_ends: self.d_ends,
            via_ends: self.via_ends,
            h_segs: self.h_segs,
            v_segs: self.v_segs,
            d_segs: self.d_segs,
            raw_vias: self.raw_vias,
            wirelen_q: self.wirelen_q,
            taper_total: self.taper_total,
            ndr_net_total: self.ndr_net_total,
            layer_stats,
            clock_stmts: self.clock_stmts,
            via_cont_switched: self.via_cont_switched,
            via_cont_unresolved: self.via_cont_unresolved,
        }
    }
}

/// Find `NETS ... ;` start offset inside a streaming buffer (case-insensitive line-start match).
fn find_nets_start_in_buf(buf: &[u8]) -> Option<usize> {
    let mut pos = 0usize;
    let n = buf.len();
    while pos < n {
        let line_end = memchr::memchr(b'\n', &buf[pos..])
            .map(|r| pos + r + 1)
            .unwrap_or(n);
        let mut p = pos;
        while p < line_end && (buf[p] == b' ' || buf[p] == b'\t') {
            p += 1;
        }
        if p + 4 <= line_end
            && eq_ignore_ascii_case(&buf[p..p + 4], b"NETS")
            && (p + 4 == line_end || buf[p + 4].is_ascii_whitespace() || buf[p + 4] == b';')
        {
            if let Some(rel) = memchr::memchr(b';', &buf[p + 4..]) {
                return Some(p + 4 + rel + 1);
            }
            return None;
        }
        pos = line_end;
    }
    None
}

/// Find `END NETS` start offset inside a streaming buffer (case-insensitive line-start match).
fn find_end_nets_in_buf(buf: &[u8]) -> Option<usize> {
    // Fast precheck
    if memmem::find(buf, b"END NETS").is_none()
        && memmem::find(buf, b"end nets").is_none()
        && memmem::find(buf, b"END\tNETS").is_none()
        && memmem::find(buf, b"END  NETS").is_none()
    {
        return None;
    }
    let mut pos = 0usize;
    let n = buf.len();
    while pos < n {
        let line_end = memchr::memchr(b'\n', &buf[pos..])
            .map(|r| pos + r + 1)
            .unwrap_or(n);
        let mut p = pos;
        while p < line_end && (buf[p] == b' ' || buf[p] == b'\t') {
            p += 1;
        }
        if p + 3 <= line_end && eq_ignore_ascii_case(&buf[p..p + 3], b"END") {
            let mut q = p + 3;
            if q < line_end && (buf[q] == b' ' || buf[q] == b'\t') {
                while q < line_end && (buf[q] == b' ' || buf[q] == b'\t') {
                    q += 1;
                }
                if q + 4 <= line_end
                    && eq_ignore_ascii_case(&buf[q..q + 4], b"NETS")
                    && (q + 4 == line_end || !buf[q + 4].is_ascii_alphanumeric() && buf[q + 4] != b'_')
                {
                    return Some(pos);
                }
            }
        }
        pos = line_end;
    }
    None
}

fn open_gz_reader(def_path: &Path) -> Result<(Box<dyn Read>, Option<std::process::Child>), String> {
    for bin in ["pigz", "gzip"] {
        if let Ok(mut child) = Command::new(bin)
            .args(["-dc", &def_path.to_string_lossy()])
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
        {
            if let Some(stdout) = child.stdout.take() {
                return Ok((Box::new(BufReader::with_capacity(4 * 1024 * 1024, stdout)), Some(child)));
            }
        }
    }
    let file = File::open(def_path).map_err(|e| e.to_string())?;
    let dec = MultiGzDecoder::new(BufReader::with_capacity(2 * 1024 * 1024, file));
    Ok((Box::new(dec), None))
}

#[pyclass]
pub struct RsNetRouteStore {
    pub shards: Vec<ParsedShard>,
    pub dedup_via_counts: Vec<Vec<u32>>,
    pub canonical_hashes: Vec<Vec<u64>>,
}

#[pymethods]
impl RsNetRouteStore {
    #[staticmethod]
    #[allow(clippy::too_many_arguments)]
    #[pyo3(signature = (
        def_path,
        net_ranges,
        include_clock_nets,
        build_routing_pack,
        collect_clock_nets,
        tracks_h,
        tracks_v,
        def_widths_exact,
        ndr_widths_um,
        extra_ndr_exact,
        cols,
        rows,
        x0_dbu,
        y0_dbu,
        x1_dbu,
        y1_dbu,
        bin_w_dbu,
        bin_h_dbu,
        inv_bin_w,
        inv_bin_h,
        int_bin_w,
        int_bin_h,
        die_x0_q,
        die_y0_q,
        die_w_q,
        die_h_q,
        seed_metals,
        seed_ndrs,
        num_threads,
        via_layer_pairs=None,
        metal_name_by_num=None
    ))]
    pub fn parse_def_nets<'py>(
        py: Python<'py>,
        def_path: String,
        net_ranges: Option<Vec<(usize, usize)>>,
        include_clock_nets: bool,
        build_routing_pack: bool,
        collect_clock_nets: bool,
        tracks_h: HashMap<String, f64>,
        tracks_v: HashMap<String, f64>,
        def_widths_exact: HashMap<String, f64>,
        ndr_widths_um: HashMap<String, HashMap<String, f64>>,
        extra_ndr_exact: HashMap<String, HashMap<String, f64>>,
        cols: usize,
        rows: usize,
        x0_dbu: f64,
        y0_dbu: f64,
        x1_dbu: f64,
        y1_dbu: f64,
        bin_w_dbu: f64,
        bin_h_dbu: f64,
        inv_bin_w: f64,
        inv_bin_h: f64,
        int_bin_w: u64,
        int_bin_h: u64,
        die_x0_q: f64,
        die_y0_q: f64,
        die_w_q: f64,
        die_h_q: f64,
        seed_metals: Vec<String>,
        seed_ndrs: Vec<String>,
        num_threads: usize,
        via_layer_pairs: Option<HashMap<String, (String, String)>>,
        metal_name_by_num: Option<HashMap<u32, String>>,
    ) -> PyResult<(Self, Py<PyDict>)> {
        let def_widths_upper: HashMap<String, f64> = def_widths_exact
            .iter()
            .map(|(k, &v)| (k.to_ascii_uppercase(), v))
            .collect();
        let extra_ndr_upper: HashMap<String, HashMap<String, f64>> = extra_ndr_exact
            .iter()
            .map(|(r, m)| {
                (
                    r.clone(),
                    m.iter().map(|(k, &v)| (k.to_ascii_uppercase(), v)).collect(),
                )
            })
            .collect();

        let cfg = ParseConfig {
            include_clock_nets,
            build_routing_pack,
            collect_clock_nets,
            tracks_h,
            tracks_v,
            def_widths_exact,
            def_widths_upper,
            ndr_widths_um,
            extra_ndr_exact,
            extra_ndr_upper,
            cols,
            rows,
            x0_dbu,
            y0_dbu,
            x1_dbu,
            y1_dbu,
            bin_w_dbu,
            bin_h_dbu,
            inv_bin_w,
            inv_bin_h,
            int_bin_w,
            int_bin_h,
            die_x0_q,
            die_y0_q,
            die_w_q,
            die_h_q,
            seed_metals,
            seed_ndrs,
            via_layer_pairs: via_layer_pairs.unwrap_or_default(),
            metal_name_by_num: metal_name_by_num.unwrap_or_default(),
        };

        let shared_grids = if build_routing_pack {
            Some(SharedRoutingGrids::new(cols * rows))
        } else {
            None
        };

        let shards_res: Result<Vec<ParsedShard>, String> = py.allow_threads(|| {
            let path = Path::new(&def_path);
            let is_gz = def_path.to_ascii_lowercase().ends_with(".gz");
            let n_threads = num_threads.max(1).min(32);
            let pool = build_pool(n_threads)?;
            let sg_ref = shared_grids.as_ref();

            if !is_gz {
                if let Some(ranges) = net_ranges.as_ref().filter(|r| !r.is_empty()) {
                    let file = File::open(path).map_err(|e| e.to_string())?;
                    let meta = file.metadata().map_err(|e| e.to_string())?;
                    if meta.len() > 0 {
                        let mmap = unsafe { MmapOptions::new().map(&file) }.map_err(|e| e.to_string())?;
                        let data: &[u8] = &mmap;
                        let total_bytes: usize = ranges.iter().map(|&(s, e)| e.saturating_sub(s)).sum();
                        let target_slices = if n_threads >= 2 && total_bytes >= 512 * 1024 {
                            n_threads * 2
                        } else {
                            1
                        };
                        let sub_ranges = split_mmap_semicolon_ranges(
                            data,
                            ranges,
                            target_slices,
                            (total_bytes / target_slices.max(1)).max(256 * 1024),
                        );
                        let shards: Vec<ParsedShard> = pool.install(|| {
                            sub_ranges
                                .par_iter()
                                .enumerate()
                                .map(|(idx, &(s, e))| {
                                    let mut acc = WorkerAcc::new(&cfg, sg_ref);
                                    acc.process_block(&data[s..e], idx as i64);
                                    acc.finish()
                                })
                                .collect()
                        });
                        return Ok(shards);
                    }
                }
            }

            // Streaming `.def.gz` (or fallback uncompressed without ranges):
            // Read 2 MiB semicolon-aligned blocks and process batches in parallel across Rayon threads
            let (mut reader, mut child_opt): (Box<dyn Read>, Option<std::process::Child>) = if is_gz {
                open_gz_reader(path)?
            } else {
                let file = File::open(path).map_err(|e| e.to_string())?;
                (Box::new(BufReader::with_capacity(4 * 1024 * 1024, file)), None)
            };

            let block_target = 2 * 1024 * 1024usize;
            let batch_cap = (n_threads * 2).max(2);
            let mut in_nets = false;
            let mut buf: Vec<u8> = Vec::with_capacity(block_target * 2);
            let mut read_chunk = vec![0u8; 2 * 1024 * 1024];
            let mut batch: Vec<(i64, Vec<u8>)> = Vec::with_capacity(batch_cap);
            let mut seq_id: i64 = 0;
            let mut all_shards: Vec<ParsedShard> = Vec::new();

            let flush_batch = |batch: &mut Vec<(i64, Vec<u8>)>, all_shards: &mut Vec<ParsedShard>| {
                if batch.is_empty() {
                    return;
                }
                let drained: Vec<(i64, Vec<u8>)> = std::mem::take(batch);
                let mut part_shards: Vec<ParsedShard> = pool.install(|| {
                    drained
                        .into_par_iter()
                        .map(|(sid, blk)| {
                            let mut acc = WorkerAcc::new(&cfg, sg_ref);
                            acc.process_block(&blk, sid);
                            acc.finish()
                        })
                        .collect()
                });
                all_shards.append(&mut part_shards);
            };

            loop {
                let nread = reader.read(&mut read_chunk).map_err(|e| e.to_string())?;
                if nread == 0 {
                    if in_nets && !buf.is_empty() {
                        batch.push((seq_id, std::mem::take(&mut buf)));
                    }
                    break;
                }
                buf.extend_from_slice(&read_chunk[..nread]);
                if !in_nets {
                    if let Some(ns_end) = find_nets_start_in_buf(&buf) {
                        buf.drain(..ns_end);
                        in_nets = true;
                    } else {
                        if buf.len() > 512 {
                            let drop_n = buf.len() - 256;
                            buf.drain(..drop_n);
                        }
                        continue;
                    }
                }
                if let Some(ne_start) = find_end_nets_in_buf(&buf) {
                    if ne_start > 0 {
                        batch.push((seq_id, buf[..ne_start].to_vec()));
                    }
                    buf.clear();
                    break;
                }
                if buf.len() >= block_target {
                    if let Some(last_semi) = memchr::memrchr(b';', &buf) {
                        batch.push((seq_id, buf[..=last_semi].to_vec()));
                        buf.drain(..=last_semi);
                        seq_id += 1;
                        if batch.len() >= batch_cap {
                            flush_batch(&mut batch, &mut all_shards);
                        }
                    }
                }
            }
            flush_batch(&mut batch, &mut all_shards);
            drop(reader);
            if let Some(mut ch) = child_opt.take() {
                let _ = ch.kill();
                let _ = ch.wait();
            }
            Ok(all_shards)
        });

        let mut shards = shards_res.map_err(PyValueError::new_err)?;

        // Merge per-shard routing layer stats & unwrap shared lock-free grids (zero O(shards) grid merge!)
        let mut merged_stats: HashMap<String, [u64; 3]> = HashMap::new();
        let mut all_clock_stmts: Vec<(i64, Vec<u8>)> = Vec::new();
        let mut total_nets: usize = 0;

        for sh in &mut shards {
            total_nets += sh.ndr_ids.len();
            if build_routing_pack {
                for (lname, st_src) in sh.layer_stats.drain() {
                    if let Some(st_dst) = merged_stats.get_mut(&lname) {
                        st_dst[0] += st_src[0];
                        st_dst[1] += st_src[1];
                        st_dst[2] += st_src[2];
                    } else {
                        merged_stats.insert(lname, st_src);
                    }
                }
            }
            if collect_clock_nets && !sh.clock_stmts.is_empty() {
                all_clock_stmts.append(&mut sh.clock_stmts);
            }
        }
        all_clock_stmts.sort_by_key(|(seq, _)| *seq);

        let meta = PyDict::new(py);
        meta.set_item("total_nets", total_nets)?;

        // Per-shard tiny tables for parent via/ndr/taper/metal merge
        let shard_meta_list = PyList::empty(py);
        for sh in &shards {
            let sm = PyDict::new(py);
            sm.set_item("metals", &sh.metals)?;
            sm.set_item("ndrs", &sh.ndrs)?;
            sm.set_item("ndr_first_seq", &sh.ndr_first_seq)?;
            sm.set_item("tapers", &sh.tapers)?;
            let tseq: Vec<(f64, (i64, i64))> = sh
                .taper_first_seq
                .iter()
                .map(|(&bits, &sk)| (f64::from_bits(bits), sk))
                .collect();
            sm.set_item("taper_first_seq", tseq)?;
            sm.set_item("vias", &sh.vias)?;
            let vctx: Vec<((u32, u32, u32), u64)> =
                sh.via_ctx_counts.iter().map(|(&k, &v)| (k, v)).collect();
            sm.set_item("via_ctx_counts", vctx)?;
            sm.set_item("via_cont_switched", sh.via_cont_switched)?;
            sm.set_item("via_cont_unresolved", sh.via_cont_unresolved)?;
            shard_meta_list.append(sm)?;
        }
        meta.set_item("shards", shard_meta_list)?;

        // Shared routing grids as raw little-endian bytes (`u64` for <=1M bins, `u32` for >1M bins)
        let grids_py = PyDict::new(py);
        let stats_py = PyDict::new(py);
        if let Some(sg) = shared_grids {
            for (lname, g) in sg.into_inner() {
                if let Some(st) = merged_stats.get(&lname) {
                    if st[0] > 0 {
                        let raw = g.into_le_bytes();
                        grids_py.set_item(&lname, PyBytes::new(py, &raw))?;
                        stats_py.set_item(&lname, vec![st[0], st[1], st[2]])?;
                    }
                }
            }
        }
        meta.set_item("layer_grids", grids_py)?;
        meta.set_item("layer_stats", stats_py)?;

        let clk_py = PyList::empty(py);
        for (_, stmt) in all_clock_stmts {
            clk_py.append(PyBytes::new(py, &stmt))?;
        }
        meta.set_item("clock_stmts", clk_py)?;

        Ok((
            Self {
                shards,
                dedup_via_counts: Vec::new(),
                canonical_hashes: Vec::new(),
            },
            meta.unbind(),
        ))
    }

    #[allow(clippy::too_many_arguments)]
    #[pyo3(signature = (
        remaps,
        enable_width_classes,
        default_widths,
        ndr_rank_by_id,
        taper_widths_um,
        num_threads,
        overlay_plan=None
    ))]
    pub fn calibrate_vias<'py>(
        &mut self,
        py: Python<'py>,
        remaps: Vec<(
            Vec<u32>,
            bool,
            Vec<u32>,
            Vec<i32>,
            bool,
            bool,
            HashMap<(u32, u32, u32), Vec<(u32, u32, u32)>>,
        )>,
        enable_width_classes: bool,
        default_widths: Vec<f64>,
        ndr_rank_by_id: HashMap<u32, Vec<u8>>,
        taper_widths_um: Vec<f64>,
        num_threads: usize,
        overlay_plan: Option<PyRef<'_, crate::net_overlay::RsOverlayDiffPlan>>,
    ) -> PyResult<(
        HashMap<(u32, u32), HashMap<u32, u64>>,
        HashMap<(u32, u32, String, String), HashMap<u32, u64>>,
    )> {
        crate::net_encode::calibrate_vias_impl(
            self,
            py,
            remaps,
            enable_width_classes,
            default_widths,
            ndr_rank_by_id,
            taper_widths_um,
            num_threads,
            overlay_plan.as_deref(),
        )
    }

    #[allow(clippy::too_many_arguments)]
    #[pyo3(signature = (
        remaps,
        metal_layers,
        ndr_name_by_id,
        via_masters,
        taper_widths_um,
        num_threads
    ))]
    pub fn compute_canonical_hashes<'py>(
        &mut self,
        py: Python<'py>,
        remaps: Vec<(
            Vec<u32>,
            bool,
            Vec<u32>,
            Vec<i32>,
            bool,
            bool,
            HashMap<(u32, u32, u32), Vec<(u32, u32, u32)>>,
        )>,
        metal_layers: Vec<String>,
        ndr_name_by_id: HashMap<u32, String>,
        via_masters: Vec<String>,
        taper_widths_um: Vec<f64>,
        num_threads: usize,
    ) -> PyResult<usize> {
        crate::net_overlay::compute_canonical_hashes_impl(
            self,
            py,
            remaps,
            metal_layers,
            ndr_name_by_id,
            via_masters,
            taper_widths_um,
            num_threads,
        )
    }

    #[pyo3(signature = (digest_frames, ancestor_layer_net_counts, num_threads))]
    pub fn diff_against_digest_shards(
        &self,
        py: Python<'_>,
        digest_frames: Vec<Vec<u8>>,
        ancestor_layer_net_counts: Vec<u32>,
        num_threads: usize,
    ) -> PyResult<crate::net_overlay::RsOverlayDiffPlan> {
        crate::net_overlay::diff_against_digest_shards_impl(
            self,
            py,
            digest_frames,
            ancestor_layer_net_counts,
            num_threads,
        )
    }

    #[allow(clippy::too_many_arguments)]
    #[pyo3(signature = (
        remaps,
        default_via_entries,
        metal_layers,
        ndr_name_by_id,
        via_masters,
        taper_widths_um,
        default_widths,
        ndr_rank_by_id,
        die_bbox_um,
        scale_to_um,
        codec,
        chunk_order,
        cdc_min_raw_bytes,
        cdc_avg_raw_bytes,
        cdc_max_raw_bytes,
        num_threads,
        overlay_plan=None,
        build_digest=false,
        new_layer_depth=0
    ))]
    pub fn encode_chunks<'py>(
        &self,
        py: Python<'py>,
        remaps: Vec<(
            Vec<u32>,
            bool,
            Vec<u32>,
            Vec<i32>,
            bool,
            bool,
            HashMap<(u32, u32, u32), Vec<(u32, u32, u32)>>,
        )>,
        default_via_entries: Vec<(u32, u32, String, String, u32)>,
        metal_layers: Vec<String>,
        ndr_name_by_id: HashMap<u32, String>,
        via_masters: Vec<String>,
        taper_widths_um: Vec<f64>,
        default_widths: Vec<f64>,
        ndr_rank_by_id: HashMap<u32, Vec<u8>>,
        die_bbox_um: (f64, f64, f64, f64),
        scale_to_um: f64,
        codec: String,
        chunk_order: String,
        cdc_min_raw_bytes: usize,
        cdc_avg_raw_bytes: usize,
        cdc_max_raw_bytes: usize,
        num_threads: usize,
        overlay_plan: Option<PyRef<'_, crate::net_overlay::RsOverlayDiffPlan>>,
        build_digest: bool,
        new_layer_depth: u8,
    ) -> PyResult<Py<PyDict>> {
        crate::net_encode::encode_chunks_impl(
            self,
            py,
            remaps,
            default_via_entries,
            metal_layers,
            ndr_name_by_id,
            via_masters,
            taper_widths_um,
            default_widths,
            ndr_rank_by_id,
            die_bbox_um,
            scale_to_um,
            codec,
            chunk_order,
            cdc_min_raw_bytes,
            cdc_avg_raw_bytes,
            cdc_max_raw_bytes,
            num_threads,
            overlay_plan.as_deref(),
            build_digest,
            new_layer_depth,
        )
    }
}
