//! High-throughput Rust/Rayon kernels for Floorplan Routing Density / Congestion extraction:
//! 1. Zero-copy mmap + Rayon DEF `NETS` (`+ ROUTED`/`+ FIXED`/`+ COVER`) wirelength grid accumulator
//!    (replaces Python `multiprocessing.Pool("fork")` + regex scanning in standalone DEF mode).
//! 2. Streaming EDA GCell congestion dump (TSV/JSON, plain or `.gz`) parser + `ALL`/`H`/`V` aggregator.

use memchr::{memchr, memmem};
use memmap2::Mmap;
use pyo3::exceptions::PyValueError;
use pyo3::prelude::*;
use pyo3::types::{PyBytes, PyDict, PyList};
use rayon::prelude::*;
use rustc_hash::FxHashMap;
use std::fs::File;
use std::path::Path;

use crate::util::{build_pool, read_file_bytes_maybe_gz};

#[inline]
fn is_ws(b: u8) -> bool {
    matches!(b, b' ' | b'\t' | b'\n' | b'\r' | 0x0B | 0x0C)
}

#[inline]
fn is_layer_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'/' | b'\\' | b'-')
}

#[inline]
fn is_ident_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

#[inline]
fn count_preceding_backslashes(data: &[u8], idx: usize) -> usize {
    let mut cnt = 0usize;
    let mut k = idx;
    while k > 0 && data[k - 1] == b'\\' {
        cnt += 1;
        k -= 1;
    }
    cnt
}

/// Strip DEF `#...` line comments (outside quotes) and replace `"..."` strings with `""`.
fn strip_def_comments_and_quotes(data: &[u8]) -> std::borrow::Cow<'_, [u8]> {
    if memchr(b'"', data).is_none() && memchr(b'#', data).is_none() {
        return std::borrow::Cow::Borrowed(data);
    }
    let n = data.len();
    let mut out: Option<Vec<u8>> = None;
    let mut pos = 0usize;
    let mut next_q = memchr(b'"', data);
    let mut next_h = memchr(b'#', data);

    loop {
        if let Some(q) = next_q {
            if q < pos {
                next_q = memchr(b'"', &data[pos..]).map(|r| pos + r);
            }
        }
        if let Some(h) = next_h {
            if h < pos {
                next_h = memchr(b'#', &data[pos..]).map(|r| pos + r);
            }
        }
        match (next_h, next_q) {
            (None, None) => {
                if let Some(ref mut buf) = out {
                    if pos < n {
                        buf.extend_from_slice(&data[pos..]);
                    }
                }
                break;
            }
            (Some(h), q_opt) if q_opt.map(|q| h < q).unwrap_or(true) => {
                if h > 0 && !is_ws(data[h - 1]) {
                    next_h = memchr(b'#', &data[h + 1..]).map(|r| h + 1 + r);
                    continue;
                }
                let buf = out.get_or_insert_with(|| Vec::with_capacity(n));
                if h > pos {
                    buf.extend_from_slice(&data[pos..h]);
                }
                match memchr(b'\n', &data[h + 1..]) {
                    Some(rel) => pos = h + 1 + rel,
                    None => break,
                }
            }
            (_, Some(q)) => {
                if (count_preceding_backslashes(data, q) & 1) == 1 {
                    next_q = memchr(b'"', &data[q + 1..]).map(|r| q + 1 + r);
                    continue;
                }
                let buf = out.get_or_insert_with(|| Vec::with_capacity(n));
                if q > pos {
                    buf.extend_from_slice(&data[pos..q]);
                }
                buf.extend_from_slice(b"\"\"");
                let mut scan = q + 1;
                loop {
                    match memchr(b'"', &data[scan..]) {
                        None => {
                            pos = n;
                            break;
                        }
                        Some(rel) => {
                            let eq = scan + rel;
                            if (count_preceding_backslashes(data, eq) & 1) == 1 {
                                scan = eq + 1;
                                continue;
                            }
                            pos = eq + 1;
                            break;
                        }
                    }
                }
                if pos >= n {
                    break;
                }
            }
            _ => break,
        }
    }
    match out {
        Some(v) => std::borrow::Cow::Owned(v),
        None => std::borrow::Cow::Borrowed(data),
    }
}

#[inline]
fn skip_ws(data: &[u8], mut i: usize) -> usize {
    while i < data.len() && is_ws(data[i]) {
        i += 1;
    }
    i
}

#[inline]
fn parse_i64_tok(data: &[u8], mut i: usize) -> Option<(i64, usize)> {
    let n = data.len();
    if i >= n {
        return None;
    }
    let mut sign = 1i64;
    if data[i] == b'-' {
        sign = -1;
        i += 1;
    } else if data[i] == b'+' {
        i += 1;
    }
    let start = i;
    let mut val = 0i64;
    while i < n && data[i].is_ascii_digit() {
        val = val.wrapping_mul(10).wrapping_add((data[i] - b'0') as i64);
        i += 1;
    }
    if i == start {
        None
    } else {
        Some((sign.wrapping_mul(val), i))
    }
}

#[inline]
fn parse_coord_tok(data: &[u8], i: usize) -> Option<(Option<i64>, usize)> {
    if i < data.len() && data[i] == b'*' {
        Some((None, i + 1))
    } else {
        parse_i64_tok(data, i).map(|(v, ni)| (Some(v), ni))
    }
}

#[inline]
fn match_word_ci(data: &[u8], i: usize, word: &[u8]) -> bool {
    let end = i + word.len();
    if end > data.len() {
        return false;
    }
    if i > 0 && is_ident_char(data[i - 1]) {
        return false;
    }
    if end < data.len() && is_ident_char(data[end]) {
        return false;
    }
    data[i..end].eq_ignore_ascii_case(word)
}

#[inline]
fn is_plus_end_keyword(kw: &[u8]) -> bool {
    kw.eq_ignore_ascii_case(b"USE")
        || kw.eq_ignore_ascii_case(b"SOURCE")
        || kw.eq_ignore_ascii_case(b"WEIGHT")
        || kw.eq_ignore_ascii_case(b"PROPERTY")
        || kw.eq_ignore_ascii_case(b"NONDEFAULTRULE")
        || kw.eq_ignore_ascii_case(b"SHIELDNET")
        || kw.eq_ignore_ascii_case(b"ORIGINAL")
        || kw.eq_ignore_ascii_case(b"PATTERN")
        || kw.eq_ignore_ascii_case(b"ESTCAP")
        || kw.eq_ignore_ascii_case(b"XTALK")
        || kw.eq_ignore_ascii_case(b"FIXEDBUMP")
        || kw.eq_ignore_ascii_case(b"SUBNET")
        || kw.eq_ignore_ascii_case(b"VPIN")
        || kw.eq_ignore_ascii_case(b"NOSHIELD")
}

struct AccParams {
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
}

struct SliceAcc {
    layers: Vec<String>,
    layer_to_id: FxHashMap<Vec<u8>, usize>,
    grids: Vec<Vec<u64>>,
    stats: Vec<[u64; 3]>,
}

impl SliceAcc {
    fn new() -> Self {
        Self {
            layers: Vec::new(),
            layer_to_id: FxHashMap::default(),
            grids: Vec::new(),
            stats: Vec::new(),
        }
    }

    #[inline]
    fn select_layer(&mut self, raw_lb: &[u8], n_bins: usize) -> usize {
        if let Some(&id) = self.layer_to_id.get(raw_lb) {
            return id;
        }
        let cleaned: Vec<u8> = raw_lb.iter().copied().filter(|&b| b != b'\\').collect();
        let lname = String::from_utf8_lossy(&cleaned).into_owned();
        if let Some(pos) = self.layers.iter().position(|s| s == &lname) {
            self.layer_to_id.insert(raw_lb.to_vec(), pos);
            return pos;
        }
        let id = self.layers.len();
        self.layers.push(lname);
        self.grids.push(vec![0u64; n_bins]);
        self.stats.push([0u64; 3]);
        self.layer_to_id.insert(raw_lb.to_vec(), id);
        id
    }
}

fn accumulate_nets_slice(raw_slice: &[u8], p: &AccParams, acc: &mut SliceAcc) {
    // Quick skip if slice has no routed/fixed/cover keywords at all
    let has_any = memmem::find(raw_slice, b"ROUTED").is_some()
        || memmem::find(raw_slice, b"FIXED").is_some()
        || memmem::find(raw_slice, b"COVER").is_some()
        || memmem::find(raw_slice, b"routed").is_some()
        || memmem::find(raw_slice, b"fixed").is_some()
        || memmem::find(raw_slice, b"cover").is_some();
    if !has_any {
        return;
    }

    let cleaned = strip_def_comments_and_quotes(raw_slice);
    let data = cleaned.as_ref();
    let n = data.len();
    let n_bins = p.cols * p.rows;
    let max_gx = (p.cols as isize) - 1;
    let max_gy = (p.rows as isize) - 1;

    let mut in_routed = false;
    let mut cur_lid: Option<usize> = None;
    let mut cur_x: Option<i64> = None;
    let mut cur_y: Option<i64> = None;

    let mut i = 0usize;
    while i < n {
        let b = data[i];
        match b {
            b';' => {
                in_routed = false;
                cur_x = None;
                cur_y = None;
                i += 1;
            }
            b'+' => {
                let j = skip_ws(data, i + 1);
                let kw_start = j;
                let mut kw_end = j;
                while kw_end < n && is_ident_char(data[kw_end]) {
                    kw_end += 1;
                }
                let kw = &data[kw_start..kw_end];
                if kw.eq_ignore_ascii_case(b"ROUTED")
                    || kw.eq_ignore_ascii_case(b"FIXED")
                    || kw.eq_ignore_ascii_case(b"COVER")
                {
                    let l_start = skip_ws(data, kw_end);
                    if l_start > kw_end {
                        let mut l_end = l_start;
                        while l_end < n && is_layer_char(data[l_end]) {
                            l_end += 1;
                        }
                        if l_end > l_start {
                            in_routed = true;
                            cur_lid = Some(acc.select_layer(&data[l_start..l_end], n_bins));
                            cur_x = None;
                            cur_y = None;
                            i = l_end;
                            continue;
                        }
                    }
                    i = kw_end;
                } else if is_plus_end_keyword(kw) {
                    in_routed = false;
                    cur_x = None;
                    cur_y = None;
                    i = kw_end;
                } else {
                    i += 1;
                }
            }
            b'(' => {
                if !in_routed {
                    i += 1;
                    continue;
                }
                let j0 = skip_ws(data, i + 1);
                let Some((x_opt, j1)) = parse_coord_tok(data, j0) else {
                    i += 1;
                    continue;
                };
                let j2 = skip_ws(data, j1);
                if j2 == j1 {
                    i += 1;
                    continue;
                }
                let Some((y_opt, j3)) = parse_coord_tok(data, j2) else {
                    i += 1;
                    continue;
                };
                let mut j4 = skip_ws(data, j3);
                // Optional 3rd integer extension `( x y ext )`
                if j4 > j3 && j4 < n && data[j4] != b')' {
                    if let Some((_, j5)) = parse_i64_tok(data, j4) {
                        j4 = skip_ws(data, j5);
                    }
                }
                if j4 < n && data[j4] == b')' {
                    i = j4 + 1;
                    let nx_opt = x_opt.or(cur_x);
                    let ny_opt = y_opt.or(cur_y);
                    if let (Some(nx), Some(ny)) = (nx_opt, ny_opt) {
                        if let (Some(ax), Some(ay), Some(lid)) = (cur_x, cur_y, cur_lid) {
                            let grid = &mut acc.grids[lid];
                            let stat = &mut acc.stats[lid];
                            if ay == ny {
                                let ay_f = ay as f64;
                                if ax != nx && p.y0_dbu <= ay_f && ay_f <= p.y1_dbu {
                                    let mut lo = ax.min(nx);
                                    let mut hi = ax.max(nx);
                                    if (hi as f64) > p.x0_dbu && (lo as f64) < p.x1_dbu {
                                        if (lo as f64) < p.x0_dbu {
                                            lo = p.x0_dbu as i64;
                                        }
                                        if (hi as f64) > p.x1_dbu {
                                            hi = p.x1_dbu as i64;
                                        }
                                        let seg_len = hi - lo;
                                        if seg_len > 0 {
                                            stat[0] += 1;
                                            stat[1] += seg_len as u64;
                                            let gy = (((ay_f - p.y0_dbu) * p.inv_bin_h) as isize)
                                                .clamp(0, max_gy) as usize;
                                            let gx0 = ((((lo as f64) - p.x0_dbu) * p.inv_bin_w)
                                                as isize)
                                                .clamp(0, max_gx) as usize;
                                            let gx1 = ((((hi as f64) - p.x0_dbu) * p.inv_bin_w)
                                                as isize)
                                                .clamp(0, max_gx) as usize;
                                            let roff = gy * p.cols;
                                            if gx0 == gx1 {
                                                grid[roff + gx0] += seg_len as u64;
                                            } else {
                                                let e0 =
                                                    ((p.x0_dbu + ((gx0 + 1) as f64) * p.bin_w_dbu)
                                                        as i64)
                                                        - lo;
                                                if e0 > 0 {
                                                    grid[roff + gx0] += e0 as u64;
                                                }
                                                let e1 = hi
                                                    - ((p.x0_dbu + (gx1 as f64) * p.bin_w_dbu)
                                                        as i64);
                                                if e1 > 0 {
                                                    grid[roff + gx1] += e1 as u64;
                                                }
                                                for gx in (gx0 + 1)..gx1 {
                                                    grid[roff + gx] += p.int_bin_w;
                                                }
                                            }
                                        }
                                    }
                                }
                            } else if ax == nx {
                                let ax_f = ax as f64;
                                if p.x0_dbu <= ax_f && ax_f <= p.x1_dbu {
                                    let mut lo = ay.min(ny);
                                    let mut hi = ay.max(ny);
                                    if (hi as f64) > p.y0_dbu && (lo as f64) < p.y1_dbu {
                                        if (lo as f64) < p.y0_dbu {
                                            lo = p.y0_dbu as i64;
                                        }
                                        if (hi as f64) > p.y1_dbu {
                                            hi = p.y1_dbu as i64;
                                        }
                                        let seg_len = hi - lo;
                                        if seg_len > 0 {
                                            stat[0] += 1;
                                            stat[2] += seg_len as u64;
                                            let gx = (((ax_f - p.x0_dbu) * p.inv_bin_w) as isize)
                                                .clamp(0, max_gx) as usize;
                                            let gy0 = ((((lo as f64) - p.y0_dbu) * p.inv_bin_h)
                                                as isize)
                                                .clamp(0, max_gy) as usize;
                                            let gy1 = ((((hi as f64) - p.y0_dbu) * p.inv_bin_h)
                                                as isize)
                                                .clamp(0, max_gy) as usize;
                                            if gy0 == gy1 {
                                                grid[gy0 * p.cols + gx] += seg_len as u64;
                                            } else {
                                                let e0 =
                                                    ((p.y0_dbu + ((gy0 + 1) as f64) * p.bin_h_dbu)
                                                        as i64)
                                                        - lo;
                                                if e0 > 0 {
                                                    grid[gy0 * p.cols + gx] += e0 as u64;
                                                }
                                                let e1 = hi
                                                    - ((p.y0_dbu + (gy1 as f64) * p.bin_h_dbu)
                                                        as i64);
                                                if e1 > 0 {
                                                    grid[gy1 * p.cols + gx] += e1 as u64;
                                                }
                                                for gy in (gy0 + 1)..gy1 {
                                                    grid[gy * p.cols + gx] += p.int_bin_h;
                                                }
                                            }
                                        }
                                    }
                                }
                            } else {
                                let dx = (nx - ax) as f64;
                                let dy = (ny - ay) as f64;
                                let seg_len = dx.hypot(dy).round_ties_even() as i64;
                                if seg_len > 0 {
                                    stat[0] += 1;
                                    if dx.abs() >= dy.abs() {
                                        stat[1] += seg_len as u64;
                                    } else {
                                        stat[2] += seg_len as u64;
                                    }
                                    let steps = (((dx.abs() * p.inv_bin_w)
                                        .max(dy.abs() * p.inv_bin_h)
                                        as i64)
                                        + 1)
                                    .clamp(1, 64);
                                    let part_len = (seg_len / steps).max(1) as u64;
                                    for s_i in 0..steps {
                                        let t = ((s_i as f64) + 0.5) / (steps as f64);
                                        let sx = (ax as f64) + dx * t;
                                        let sy = (ay as f64) + dy * t;
                                        if p.x0_dbu <= sx
                                            && sx <= p.x1_dbu
                                            && p.y0_dbu <= sy
                                            && sy <= p.y1_dbu
                                        {
                                            let gx = ((sx - p.x0_dbu) * p.inv_bin_w) as isize;
                                            let gy = ((sy - p.y0_dbu) * p.inv_bin_h) as isize;
                                            if gx >= 0 && gx <= max_gx && gy >= 0 && gy <= max_gy {
                                                grid[(gy as usize) * p.cols + (gx as usize)] +=
                                                    part_len;
                                            }
                                        }
                                    }
                                }
                            }
                        }
                        cur_x = Some(nx);
                        cur_y = Some(ny);
                    }
                } else {
                    i += 1;
                }
            }
            b'N' | b'n' if in_routed && match_word_ci(data, i, b"NEW") => {
                let l_start = skip_ws(data, i + 3);
                if l_start > i + 3 {
                    let mut l_end = l_start;
                    while l_end < n && is_layer_char(data[l_end]) {
                        l_end += 1;
                    }
                    if l_end > l_start {
                        cur_lid = Some(acc.select_layer(&data[l_start..l_end], n_bins));
                        cur_x = None;
                        cur_y = None;
                        i = l_end;
                        continue;
                    }
                }
                i += 3;
            }
            b'V' | b'v' if in_routed && match_word_ci(data, i, b"VIRTUAL") => {
                cur_x = None;
                cur_y = None;
                i += 7;
            }
            b'R' | b'r' if in_routed && match_word_ci(data, i, b"RECT") => {
                // Consume `RECT [MASK n] ( ... ) [( ... )]` without disturbing polyline cursor.
                // Match Python regex exactly:
                //   \bRECT\s+(?:MASK\s+\d+\s+)?\(\s*[+-]?\d+\s+[+-]?\d+\s*\)\s*\([^)]*\)
                //   |\bRECT\s+(?:MASK\s+\d+\s+)?\([^)]*\)
                // Only consume a second `(...)` when the first `(...)` contains exactly two signed integers
                // (so 4-int patch `RECT ( dx1 dy1 dx2 dy2 ) ( * 40000 )` does NOT swallow the next polyline point).
                let mut j = skip_ws(data, i + 4);
                if j > i + 4 {
                    if match_word_ci(data, j, b"MASK") {
                        let k = skip_ws(data, j + 4);
                        if k > j + 4 {
                            let mut d = k;
                            while d < n && data[d].is_ascii_digit() {
                                d += 1;
                            }
                            if d > k {
                                let k2 = skip_ws(data, d);
                                if k2 > d {
                                    j = k2;
                                }
                            }
                        }
                    }
                    if j < n && data[j] == b'(' {
                        if let Some(rel) = memchr(b')', &data[j + 1..]) {
                            let inner = &data[j + 1..j + 1 + rel];
                            let two_ints = {
                                let p0 = skip_ws(inner, 0);
                                if let Some((_, p1)) = parse_i64_tok(inner, p0) {
                                    let p2 = skip_ws(inner, p1);
                                    if p2 > p1 {
                                        if let Some((_, p3)) = parse_i64_tok(inner, p2) {
                                            skip_ws(inner, p3) == inner.len()
                                        } else {
                                            false
                                        }
                                    } else {
                                        false
                                    }
                                } else {
                                    false
                                }
                            };
                            j = j + 1 + rel + 1;
                            if two_ints {
                                let j_next = skip_ws(data, j);
                                if j_next < n && data[j_next] == b'(' {
                                    if let Some(rel2) = memchr(b')', &data[j_next + 1..]) {
                                        j = j_next + 1 + rel2 + 1;
                                    }
                                }
                            }
                            i = j;
                            continue;
                        }
                    }
                }
                i += 4;
            }
            _ => {
                i += 1;
            }
        }
    }
}

fn find_nets_span_in_bytes(data: &[u8]) -> Option<(usize, usize)> {
    // Line-start scan for `NETS ... ;` and `END NETS`
    let n = data.len();
    let mut pos = 0usize;
    let mut nets_start: Option<usize> = None;
    while pos < n {
        let line_end = memchr(b'\n', &data[pos..]).map(|r| pos + r).unwrap_or(n);
        let mut s = pos;
        while s < line_end && (data[s] == b' ' || data[s] == b'\t') {
            s += 1;
        }
        if nets_start.is_none() {
            if line_end - s >= 4
                && data[s..s + 4].eq_ignore_ascii_case(b"NETS")
                && (s + 4 == line_end || !is_ident_char(data[s + 4]))
            {
                if let Some(semi_rel) = memchr(b';', &data[s..]) {
                    nets_start = Some(s + semi_rel + 1);
                }
            }
        } else if line_end - s >= 8 && data[s..s + 3].eq_ignore_ascii_case(b"END") {
            let mut k = s + 3;
            if k < line_end && (data[k] == b' ' || data[k] == b'\t') {
                while k < line_end && (data[k] == b' ' || data[k] == b'\t') {
                    k += 1;
                }
                if line_end - k >= 4
                    && data[k..k + 4].eq_ignore_ascii_case(b"NETS")
                    && (k + 4 == line_end || !is_ident_char(data[k + 4]))
                {
                    return Some((nets_start.unwrap(), pos));
                }
            }
        }
        pos = if line_end < n { line_end + 1 } else { n };
    }
    nets_start.map(|st| (st, n))
}

#[allow(clippy::too_many_arguments)]
#[pyfunction]
#[pyo3(signature = (
    def_path,
    nets_start,
    nets_end,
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
    num_threads = 0
))]
pub fn accumulate_def_routing_nets_rs<'py>(
    py: Python<'py>,
    def_path: &str,
    nets_start: usize,
    nets_end: usize,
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
    num_threads: usize,
) -> PyResult<(Py<PyDict>, Py<PyDict>)> {
    let path_str = def_path.to_string();
    let params = AccParams {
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
        int_bin_w: (bin_w_dbu.round_ties_even() as i64).max(1) as u64,
        int_bin_h: (bin_h_dbu.round_ties_even() as i64).max(1) as u64,
    };

    let merged = py
        .allow_threads(|| -> Result<(Vec<(String, Vec<u8>)>, Vec<(String, [u64; 3])>), String> {
            let p = Path::new(&path_str);
            let is_gz = path_str.to_ascii_lowercase().ends_with(".gz");
            let eff_w = if num_threads == 0 {
                std::thread::available_parallelism()
                    .map(|n| n.get())
                    .unwrap_or(4)
                    .min(16)
            } else {
                num_threads.clamp(1, 32)
            };

            let run_on_slice = |buf: &[u8]| -> Result<SliceAcc, String> {
                let total = buf.len();
                let n_slices = if eff_w <= 1 || total < 4 * 1024 * 1024 {
                    1usize
                } else {
                    eff_w.min((total / (2 * 1024 * 1024)).max(1))
                };
                if n_slices <= 1 {
                    let mut acc = SliceAcc::new();
                    accumulate_nets_slice(buf, &params, &mut acc);
                    return Ok(acc);
                }
                let step = total / n_slices;
                let mut bounds: Vec<(usize, usize)> = Vec::with_capacity(n_slices);
                let mut cur = 0usize;
                for wi in 1..n_slices {
                    let probe = wi * step;
                    if probe <= cur || probe >= total {
                        continue;
                    }
                    if let Some(rel) = memchr(b';', &buf[probe..]) {
                        let split = probe + rel + 1;
                        if split > cur && split < total {
                            bounds.push((cur, split));
                            cur = split;
                        }
                    }
                }
                if cur < total {
                    bounds.push((cur, total));
                }
                let pool = build_pool(eff_w)?;
                let parts: Vec<SliceAcc> = pool.install(|| {
                    bounds
                        .par_iter()
                        .map(|&(s, e)| {
                            let mut local = SliceAcc::new();
                            accumulate_nets_slice(&buf[s..e], &params, &mut local);
                            local
                        })
                        .collect()
                });
                let n_bins = params.cols * params.rows;
                let mut out = SliceAcc::new();
                let mut name_to_id: FxHashMap<String, usize> = FxHashMap::default();
                for part in parts {
                    for (pi, lname) in part.layers.into_iter().enumerate() {
                        let dst_id = if let Some(&ex) = name_to_id.get(&lname) {
                            ex
                        } else {
                            let id = out.layers.len();
                            name_to_id.insert(lname.clone(), id);
                            out.layers.push(lname);
                            out.grids.push(vec![0u64; n_bins]);
                            out.stats.push([0u64; 3]);
                            id
                        };
                        let dst_g = &mut out.grids[dst_id];
                        let src_g = &part.grids[pi];
                        for bi in 0..n_bins {
                            let v = src_g[bi];
                            if v != 0 {
                                dst_g[bi] += v;
                            }
                        }
                        let st = part.stats[pi];
                        out.stats[dst_id][0] += st[0];
                        out.stats[dst_id][1] += st[1];
                        out.stats[dst_id][2] += st[2];
                    }
                }
                Ok(out)
            };

            let acc = if !is_gz && nets_end > nets_start {
                let file = File::open(p).map_err(|e| format!("failed to open {}: {e}", p.display()))?;
                let meta = file
                    .metadata()
                    .map_err(|e| format!("stat failed for {}: {e}", p.display()))?;
                if meta.len() == 0 {
                    SliceAcc::new()
                } else {
                    // SAFETY: Read-only mmap over local immutable DEF file.
                    let mmap = unsafe { Mmap::map(&file) }
                        .map_err(|e| format!("mmap failed for {}: {e}", p.display()))?;
                    let s = nets_start.min(mmap.len());
                    let e = nets_end.min(mmap.len());
                    if e > s {
                        run_on_slice(&mmap[s..e])?
                    } else {
                        SliceAcc::new()
                    }
                }
            } else {
                let bytes = read_file_bytes_maybe_gz(p)?;
                if let Some((s, e)) = find_nets_span_in_bytes(&bytes) {
                    run_on_slice(&bytes[s..e])?
                } else {
                    SliceAcc::new()
                }
            };

            let mut out_grids: Vec<(String, Vec<u8>)> = Vec::with_capacity(acc.layers.len());
            let mut out_stats: Vec<(String, [u64; 3])> = Vec::with_capacity(acc.layers.len());
            for (idx, lname) in acc.layers.into_iter().enumerate() {
                let g = &acc.grids[idx];
                let mut raw_b = Vec::with_capacity(g.len() * 8);
                for &v in g {
                    raw_b.extend_from_slice(&v.to_le_bytes());
                }
                out_grids.push((lname.clone(), raw_b));
                out_stats.push((lname, acc.stats[idx]));
            }
            Ok((out_grids, out_stats))
        })
        .map_err(PyValueError::new_err)?;

    let py_grids = PyDict::new(py);
    for (lname, raw_b) in merged.0 {
        py_grids.set_item(lname, PyBytes::new(py, &raw_b))?;
    }
    let py_stats = PyDict::new(py);
    for (lname, st) in merged.1 {
        py_stats.set_item(lname, vec![st[0], st[1], st[2]])?;
    }
    Ok((py_grids.unbind(), py_stats.unbind()))
}

// ---------------------------------------------------------------------------
// 2. EDA GCell Congestion Dump Parser (TSV/JSON, plain or `.gz`)
// ---------------------------------------------------------------------------

fn natural_metal_sort_key(name: &str) -> (u8, i64, String) {
    let up = name.to_ascii_uppercase();
    let bytes = up.as_bytes();
    if let Some(d_start) = bytes.iter().position(|b| b.is_ascii_digit()) {
        let mut d_end = d_start;
        while d_end < bytes.len() && bytes[d_end].is_ascii_digit() {
            d_end += 1;
        }
        let prefix = &up[..d_start];
        let tier = if matches!(prefix, "M" | "MET" | "METAL" | "ML") {
            0u8
        } else {
            1u8
        };
        let num = up[d_start..d_end].parse::<i64>().unwrap_or(0);
        return (tier, num, up);
    }
    (2u8, 0, up)
}

fn parse_tool_tag(line: &str) -> Option<&'static str> {
    let up = line.to_ascii_uppercase();
    let idx = up.find("TOOL")?;
    let mut rest = line[idx + 4..].trim_start();
    rest = rest.strip_prefix('=')?.trim_start();
    let tok = rest.split_whitespace().next()?.to_ascii_lowercase();
    match tok.as_str() {
        "def" => Some("def"),
        "icc2" => Some("icc2"),
        "fc" => Some("fc"),
        "innovus" => Some("innovus"),
        "mixed" => Some("mixed"),
        _ => None,
    }
}

#[pyfunction]
pub fn parse_routing_dump_rs<'py>(
    py: Python<'py>,
    dump_path: &str,
    die_bbox: (f64, f64, f64, f64),
    init_cols: usize,
    init_rows: usize,
    min_grid: usize,
    max_grid: usize,
) -> PyResult<Option<Py<PyDict>>> {
    let path_str = dump_path.to_string();
    let parsed = py
        .allow_threads(|| -> Result<Option<(String, usize, usize, Vec<(String, String, String, Option<f64>, Vec<u8>)>)>, String> {
            let p = Path::new(&path_str);
            let raw_bytes = read_file_bytes_maybe_gz(p)?;
            // Strip optional UTF-8 BOM
            let sliced = raw_bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(&raw_bytes);
            let text = String::from_utf8_lossy(sliced);

            let (die_x0, die_y0, die_x1, die_y1) = die_bbox;
            let mut cols = init_cols;
            let mut rows = init_rows;
            let mut inv_w = (cols as f64) / (die_x1 - die_x0).max(1e-6);
            let mut inv_h = (rows as f64) / (die_y1 - die_y0).max(1e-6);

            let mut source_tool = "icc2".to_string();
            let mut layer_dirs: FxHashMap<String, String> = FxHashMap::default();
            let mut layer_pitches: FxHashMap<String, f64> = FxHashMap::default();
            let mut layer_dem: FxHashMap<String, Vec<f32>> = FxHashMap::default();
            let mut layer_cap: FxHashMap<String, Vec<f32>> = FxHashMap::default();
            let mut direct_u8: FxHashMap<String, Vec<u8>> = FxHashMap::default();

            let lower = path_str.to_ascii_lowercase();
            if lower.ends_with(".json") || lower.ends_with(".json.gz") {
                let raw: serde_json::Value = serde_json::from_str(&text)
                    .map_err(|e| format!("Invalid routing dump JSON: {e}"))?;
                if let Some(t_val) = raw.get("tool").or_else(|| raw.get("source_tool")).and_then(|v| v.as_str()) {
                    let tl = t_val.trim().to_ascii_lowercase();
                    if matches!(tl.as_str(), "def" | "icc2" | "fc" | "innovus" | "mixed") {
                        source_tool = tl;
                    }
                }
                if let (Some(gc), Some(gr)) = (
                    raw.get("grid_cols").and_then(|v| v.as_i64()),
                    raw.get("grid_rows").and_then(|v| v.as_i64()),
                ) {
                    if gc > 0 && gr > 0 {
                        cols = (gc as usize).clamp(min_grid, max_grid);
                        rows = (gr as usize).clamp(min_grid, max_grid);
                        inv_w = (cols as f64) / (die_x1 - die_x0).max(1e-6);
                        inv_h = (rows as f64) / (die_y1 - die_y0).max(1e-6);
                    }
                }
                let n_bins = cols * rows;
                if let Some(layers) = raw.get("layers").and_then(|v| v.as_array()) {
                    for item in layers {
                        let Some(obj) = item.as_object() else { continue };
                        let Some(name_v) = obj.get("name").and_then(|v| v.as_str()) else { continue };
                        let lname: String = name_v.trim().chars().take(64).collect();
                        if lname.is_empty() {
                            continue;
                        }
                        let d_raw = obj
                            .get("direction")
                            .and_then(|v| v.as_str())
                            .unwrap_or("BOTH")
                            .trim()
                            .to_ascii_uppercase();
                        let dir = match d_raw.as_str() {
                            "H" => "H",
                            "V" => "V",
                            _ => "BOTH",
                        };
                        layer_dirs.insert(lname.clone(), dir.to_string());
                        if let Some(pm) = obj.get("pitch_um").and_then(|v| v.as_f64()) {
                            if pm != 0.0 {
                                layer_pitches.insert(lname.clone(), pm);
                            }
                        }
                        if let Some(vals) = obj.get("values").and_then(|v| v.as_array()) {
                            if vals.len() == n_bins {
                                let mut arr = Vec::with_capacity(n_bins);
                                for v in vals {
                                    let fv = v.as_f64().unwrap_or(0.0);
                                    arr.push(fv.round_ties_even().clamp(0.0, 255.0) as u8);
                                }
                                direct_u8.insert(lname, arr);
                            }
                        }
                    }
                }
                if let Some(cells) = raw.get("cells").and_then(|v| v.as_array()) {
                    for cell in cells {
                        let Some(obj) = cell.as_object() else { continue };
                        let Some(lv) = obj.get("layer").and_then(|v| v.as_str()) else { continue };
                        let lname: String = lv.trim().chars().take(64).collect();
                        if lname.is_empty() {
                            continue;
                        }
                        let cx = obj.get("x").and_then(|v| v.as_f64()).unwrap_or(0.0);
                        let cy = obj.get("y").and_then(|v| v.as_f64()).unwrap_or(0.0);
                        let gx = ((cx - die_x0) * inv_w).trunc() as isize;
                        let gy = ((cy - die_y0) * inv_h).trunc() as isize;
                        if gx >= 0 && (gx as usize) < cols && gy >= 0 && (gy as usize) < rows {
                            let bi = (gy as usize) * cols + (gx as usize);
                            let d_arr = layer_dem.entry(lname.clone()).or_insert_with(|| vec![0.0f32; n_bins]);
                            let c_arr = layer_cap.entry(lname).or_insert_with(|| vec![0.0f32; n_bins]);
                            let dem = obj.get("demand").and_then(|v| v.as_f64()).unwrap_or(0.0).max(0.0) as f32;
                            let cap = obj.get("capacity").and_then(|v| v.as_f64()).unwrap_or(0.0).max(0.0) as f32;
                            d_arr[bi] += dem;
                            c_arr[bi] += cap;
                        }
                    }
                }
            } else {
                let n_bins = cols * rows;
                for raw_line in text.lines() {
                    let s = raw_line.trim();
                    if s.is_empty() {
                        continue;
                    }
                    if s.starts_with('#') {
                        if let Some(t) = parse_tool_tag(s) {
                            source_tool = t.to_string();
                        }
                        continue;
                    }
                    let mut parts = s.split('\t');
                    let Some(tag) = parts.next() else { continue };
                    if tag.eq_ignore_ascii_case("LAYER") {
                        let (Some(p1), Some(p2)) = (parts.next(), parts.next()) else { continue };
                        let lname: String = p1.trim().chars().take(64).collect();
                        let d_raw = p2.trim().to_ascii_uppercase();
                        let dir = match d_raw.as_str() {
                            "H" => "H",
                            "V" => "V",
                            _ => "BOTH",
                        };
                        layer_dirs.insert(lname.clone(), dir.to_string());
                        if let Some(p3) = parts.next() {
                            let t3 = p3.trim();
                            if !t3.is_empty() {
                                if let Ok(v) = t3.parse::<f64>() {
                                    layer_pitches.insert(lname, v);
                                }
                            }
                        }
                    } else if tag.eq_ignore_ascii_case("GCELL") {
                        let (Some(p1), Some(p2), Some(p3), Some(p4), Some(p5)) = (
                            parts.next(),
                            parts.next(),
                            parts.next(),
                            parts.next(),
                            parts.next(),
                        ) else {
                            continue;
                        };
                        let lname: String = p1.trim().chars().take(64).collect();
                        let cx: f64 = p2.trim().parse().map_err(|e| format!("Invalid GCELL x: {e}"))?;
                        let cy: f64 = p3.trim().parse().map_err(|e| format!("Invalid GCELL y: {e}"))?;
                        let dem: f64 = p4.trim().parse().map_err(|e| format!("Invalid GCELL demand: {e}"))?;
                        let cap: f64 = p5.trim().parse().map_err(|e| format!("Invalid GCELL cap: {e}"))?;
                        let gx = ((cx - die_x0) * inv_w).trunc() as isize;
                        let gy = ((cy - die_y0) * inv_h).trunc() as isize;
                        if gx >= 0 && (gx as usize) < cols && gy >= 0 && (gy as usize) < rows {
                            let bi = (gy as usize) * cols + (gx as usize);
                            let d_arr = layer_dem.entry(lname.clone()).or_insert_with(|| vec![0.0f32; n_bins]);
                            let c_arr = layer_cap.entry(lname).or_insert_with(|| vec![0.0f32; n_bins]);
                            d_arr[bi] += dem.max(0.0) as f32;
                            c_arr[bi] += cap.max(0.0) as f32;
                        }
                    } else if tag.eq_ignore_ascii_case("BIN") {
                        let (Some(p1), Some(p2), Some(p3), Some(p4)) = (
                            parts.next(),
                            parts.next(),
                            parts.next(),
                            parts.next(),
                        ) else {
                            continue;
                        };
                        let lname: String = p1.trim().chars().take(64).collect();
                        let gx: isize = p2.trim().parse().map_err(|e| format!("Invalid BIN gx: {e}"))?;
                        let gy: isize = p3.trim().parse().map_err(|e| format!("Invalid BIN gy: {e}"))?;
                        let val: f64 = p4.trim().parse().map_err(|e| format!("Invalid BIN val: {e}"))?;
                        if gx >= 0 && (gx as usize) < cols && gy >= 0 && (gy as usize) < rows {
                            let arr = direct_u8.entry(lname).or_insert_with(|| vec![0u8; n_bins]);
                            arr[(gy as usize) * cols + (gx as usize)] =
                                val.round_ties_even().clamp(0.0, 255.0) as u8;
                        }
                    }
                }
            }

            let n_bins = cols * rows;
            for (lname, d_arr) in &layer_dem {
                if direct_u8.contains_key(lname) {
                    continue;
                }
                let c_arr = &layer_cap[lname];
                let mut out = vec![0u8; n_bins];
                for i in 0..n_bins {
                    let d_val = d_arr[i] as f64;
                    if d_val <= 0.0 {
                        continue;
                    }
                    let c_val = c_arr[i] as f64;
                    let pct = if c_val > 0.0 {
                        ((d_val / c_val) * 100.0 + 0.5) as i64
                    } else {
                        255
                    };
                    out[i] = if pct > 255 {
                        255
                    } else if pct == 0 {
                        1
                    } else {
                        pct as u8
                    };
                }
                direct_u8.insert(lname.clone(), out);
            }

            if direct_u8.is_empty() {
                return Ok(None);
            }

            let mut metal_names: Vec<String> = direct_u8
                .keys()
                .filter(|n| !matches!(n.to_ascii_uppercase().as_str(), "ALL" | "H" | "V"))
                .cloned()
                .collect();
            metal_names.sort_by_key(|n| natural_metal_sort_key(n));

            let mut raw_layers: Vec<(String, String, String, Option<f64>, Vec<u8>)> = Vec::new();
            if let Some(g) = direct_u8.get("ALL") {
                raw_layers.push(("ALL".to_string(), "all".to_string(), "BOTH".to_string(), None, g.clone()));
            } else if !metal_names.is_empty() {
                let mut all_u8 = vec![0u8; n_bins];
                let srcs: Vec<&[u8]> = metal_names.iter().map(|n| direct_u8[n].as_slice()).collect();
                let n_m = srcs.len() as f64;
                for i in 0..n_bins {
                    let mut tot = 0u32;
                    for g in &srcs {
                        tot += g[i] as u32;
                    }
                    if tot != 0 {
                        all_u8[i] = (((tot as f64) / n_m + 0.5) as u32).min(255) as u8;
                    }
                }
                raw_layers.push(("ALL".to_string(), "all".to_string(), "BOTH".to_string(), None, all_u8));
            }

            if let Some(g) = direct_u8.get("H") {
                raw_layers.push(("H".to_string(), "horizontal".to_string(), "H".to_string(), None, g.clone()));
            } else {
                let h_names: Vec<&String> = metal_names
                    .iter()
                    .filter(|n| layer_dirs.get(*n).map(|s| s.as_str()) == Some("H"))
                    .collect();
                if !h_names.is_empty() {
                    let mut h_u8 = vec![0u8; n_bins];
                    let srcs: Vec<&[u8]> = h_names.iter().map(|n| direct_u8[*n].as_slice()).collect();
                    let n_h = srcs.len() as f64;
                    for i in 0..n_bins {
                        let mut tot = 0u32;
                        for g in &srcs {
                            tot += g[i] as u32;
                        }
                        if tot != 0 {
                            h_u8[i] = (((tot as f64) / n_h + 0.5) as u32).min(255) as u8;
                        }
                    }
                    raw_layers.push(("H".to_string(), "horizontal".to_string(), "H".to_string(), None, h_u8));
                }
            }

            if let Some(g) = direct_u8.get("V") {
                raw_layers.push(("V".to_string(), "vertical".to_string(), "V".to_string(), None, g.clone()));
            } else {
                let v_names: Vec<&String> = metal_names
                    .iter()
                    .filter(|n| layer_dirs.get(*n).map(|s| s.as_str()) == Some("V"))
                    .collect();
                if !v_names.is_empty() {
                    let mut v_u8 = vec![0u8; n_bins];
                    let srcs: Vec<&[u8]> = v_names.iter().map(|n| direct_u8[*n].as_slice()).collect();
                    let n_v = srcs.len() as f64;
                    for i in 0..n_bins {
                        let mut tot = 0u32;
                        for g in &srcs {
                            tot += g[i] as u32;
                        }
                        if tot != 0 {
                            v_u8[i] = (((tot as f64) / n_v + 0.5) as u32).min(255) as u8;
                        }
                    }
                    raw_layers.push(("V".to_string(), "vertical".to_string(), "V".to_string(), None, v_u8));
                }
            }

            for lname in metal_names.into_iter().take(60) {
                let dir = layer_dirs
                    .get(&lname)
                    .cloned()
                    .unwrap_or_else(|| "BOTH".to_string());
                let pitch = layer_pitches.get(&lname).copied();
                let g = direct_u8.remove(&lname).unwrap();
                raw_layers.push((lname, "metal".to_string(), dir, pitch, g));
            }

            Ok(Some((source_tool, cols, rows, raw_layers)))
        })
        .map_err(PyValueError::new_err)?;

    let Some((source_tool, cols, rows, layers)) = parsed else {
        return Ok(None);
    };
    let py_out = PyDict::new(py);
    py_out.set_item("source_tool", source_tool)?;
    py_out.set_item("cols", cols)?;
    py_out.set_item("rows", rows)?;
    let py_layers = PyList::empty(py);
    for (name, kind, direction, pitch, grid_u8) in layers {
        py_layers.append((name, kind, direction, pitch, PyBytes::new(py, &grid_u8)))?;
    }
    py_out.set_item("layers", py_layers)?;
    Ok(Some(py_out.unbind()))
}
