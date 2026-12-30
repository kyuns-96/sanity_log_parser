use flate2::read::ZlibDecoder;
use memchr::memmem;
use pyo3::exceptions::PyValueError;
use pyo3::prelude::*;
use pyo3::types::{PyBytes, PyDict, PyList};
use rayon::prelude::*;
use rustc_hash::FxHashMap;
use std::io::Read;

use crate::util::{build_pool, zlib_compress};

const CELL_PACK_SIZE_MASK: u16 = 0x3FFF;
const MAX_CHUNK_CELLS_PER_BLOCK: usize = 32_768;
pub(crate) const COVERAGE_LONG_SIDE: usize = 1024;
pub(crate) const VT_RASTER_LONG_SIDE: usize = 512;
pub(crate) const ATTR_RASTER_MAX_LONG_SIDE: usize = 2048;
pub(crate) const KIND_ATTR_RASTER_LONG_SIDE: usize = 512;

/// Square-pixel dimensions for on-demand Combi/FF split Vth & Drive rasters (long side <= 512px).
pub(crate) fn compute_kind_attr_raster_dims(die_w_dbu: i64, die_h_dbu: i64) -> (usize, usize) {
    let dw = die_w_dbu.max(1) as f64;
    let dh = die_h_dbu.max(1) as f64;
    let long_side = KIND_ATTR_RASTER_LONG_SIDE;
    if die_w_dbu >= die_h_dbu {
        (
            long_side,
            ((long_side as f64 * (dh / dw)).round_ties_even() as usize).max(1),
        )
    } else {
        (
            ((long_side as f64 * (dw / dh)).round_ties_even() as usize).max(1),
            long_side,
        )
    }
}

/// Canonical 4-way cell kind raster channels (mutually exclusive partition of std-cells):
/// 0=comb (kind==0 && !clk), 1=ff (kind==1), 2=lat (kind==2), 3=clk (kind==0 && clk).
pub(crate) const KIND_RASTER_CHANNELS: [(&str, u8); 4] = [
    ("comb", 0),
    ("ff", 1),
    ("lat", 2),
    ("clk", 3),
];

/// Split Combi vs F/F Vth raster channels `(name, is_ff, vt_code)`.
pub(crate) const KIND_VT_RASTER_CHANNELS: [(&str, bool, u8); 18] = [
    ("comb_lvt", false, 1),
    ("comb_lvt_llp", false, 5),
    ("comb_rvt", false, 2),
    ("comb_rvt_llp", false, 6),
    ("comb_hvt", false, 3),
    ("comb_hvt_llp", false, 7),
    ("comb_slvt", false, 4),
    ("comb_slvt_llp", false, 8),
    ("comb_other", false, 0),
    ("ff_lvt", true, 1),
    ("ff_lvt_llp", true, 5),
    ("ff_rvt", true, 2),
    ("ff_rvt_llp", true, 6),
    ("ff_hvt", true, 3),
    ("ff_hvt_llp", true, 7),
    ("ff_slvt", true, 4),
    ("ff_slvt_llp", true, 8),
    ("ff_other", true, 0),
];

/// Split Combi vs F/F Drive raster channels `(name, is_ff, drv_code)` where drv_code:
/// 1=sub1x, 2=d1_d3, 3=d4_d7, 4=d8_plus, 0=other.
pub(crate) const KIND_DRIVE_RASTER_CHANNELS: [(&str, bool, u8); 10] = [
    ("comb_sub1x", false, 1),
    ("comb_d1_d3", false, 2),
    ("comb_d4_d7", false, 3),
    ("comb_d8_plus", false, 4),
    ("comb_other", false, 0),
    ("ff_sub1x", true, 1),
    ("ff_d1_d3", true, 2),
    ("ff_d4_d7", true, 3),
    ("ff_d8_plus", true, 4),
    ("ff_other", true, 0),
];

#[inline]
pub(crate) fn classify_cell_kind_bucket(packed_sid: u16, attr: u8, has_cell_kinds: bool, has_cell_attrs: bool) -> usize {
    let kind = if has_cell_kinds { ((packed_sid >> 14) & 3) as u8 } else { 0 };
    if kind == 1 {
        1 // ff
    } else if kind == 2 {
        2 // lat
    } else if has_cell_attrs && (attr & 0x80) != 0 {
        3 // clk
    } else {
        0 // comb
    }
}

/// Aspect-ratio-matched square-pixel Vth/Drive raster dimensions targeting <= ~5.0 um/px.
/// Matches `common.floorplan.cell_pack.compute_attr_raster_dims` verbatim.
pub(crate) fn compute_attr_raster_dims(die_w_dbu: i64, die_h_dbu: i64, dbu: f64) -> (usize, usize) {
    let dw = die_w_dbu.max(1) as f64;
    let dh = die_h_dbu.max(1) as f64;
    let long_um = dw.max(dh) / dbu.max(1.0);
    let long_side = if long_um <= 2560.0 {
        VT_RASTER_LONG_SIDE
    } else if long_um <= 5120.0 {
        1024usize
    } else {
        ATTR_RASTER_MAX_LONG_SIDE
    };
    if die_w_dbu >= die_h_dbu {
        (
            long_side,
            ((long_side as f64 * (dh / dw)).round_ties_even() as usize).max(1),
        )
    } else {
        (
            ((long_side as f64 * (dw / dh)).round_ties_even() as usize).max(1),
            long_side,
        )
    }
}

/// Canonical Vth raster channel order `(channel_name, vt_code)` matching `_VT_CLASS_TO_CODE`.
pub(crate) const VT_RASTER_CHANNELS: [(&str, u8); 9] = [
    ("lvt", 1),
    ("lvt_llp", 5),
    ("rvt", 2),
    ("rvt_llp", 6),
    ("hvt", 3),
    ("hvt_llp", 7),
    ("slvt", 4),
    ("slvt_llp", 8),
    ("other", 0),
];

/// Canonical Drive raster channel order `(channel_name, channel_idx)` matching `DRIVE_RASTER_CHANNEL_ORDER`.
/// idx 0=sub1x(drv=1), 1=d1_d3(drv=2), 2=d4_d7(drv=3), 3=d8_plus(drv=4),
///     4=clk_d4_d7(drv=3 & clk), 5=clk_d8_plus(drv=4 & clk), 6=clk_other(drv in 1..=2 & clk), 7=other(drv=0).
pub(crate) const DRIVE_RASTER_CHANNELS: [(&str, u8); 8] = [
    ("sub1x", 0),
    ("d1_d3", 1),
    ("d4_d7", 2),
    ("d8_plus", 3),
    ("clk_d4_d7", 4),
    ("clk_d8_plus", 5),
    ("clk_other", 6),
    ("other", 7),
];

#[inline]
fn bytes_to_u16_vec(b: &[u8]) -> Vec<u16> {
    let n = b.len() / 2;
    let mut out = Vec::with_capacity(n);
    for i in 0..n {
        out.push(u16::from_le_bytes([b[i * 2], b[i * 2 + 1]]));
    }
    out
}

pub(crate) fn encode_chunk_cell_only_pub(
    xs: &[u16],
    ys: &[u16],
    sids: &[u16],
    attrs: Option<&[u8]>,
    compress_level: u32,
) -> Result<Vec<u8>, String> {
    encode_chunk_cell_only(xs, ys, sids, attrs, compress_level)
}

pub(crate) fn encode_chunk_cell_and_pins_pub(
    xs: &[u16],
    ys: &[u16],
    sids: &[u16],
    attrs: Option<&[u8]>,
    tids: &[u16],
    orients: &[u8],
    compress_level: u32,
) -> Result<(Vec<u8>, Vec<u8>, usize), String> {
    encode_chunk_cell_and_pins(xs, ys, sids, attrs, tids, orients, compress_level)
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn compute_node_coverage_pub(
    chunks: &[(i32, i32, &[u16], &[u16], &[u16])],
    die_bbox_dbu: (i64, i64, i64, i64),
    chunk_span_dbu: (i64, i64),
    pos_quantum_dbu: i64,
    size_table_dbu: &[(i64, i64)],
    size_area_ratio: &[f64],
    raster: (usize, usize),
    compress_level: u32,
    has_cell_kinds: bool,
) -> Result<Option<(usize, usize, usize, usize, Vec<u8>)>, String> {
    let owned: Vec<(i32, i32, Vec<u16>, Vec<u16>, Vec<u16>)> = chunks
        .iter()
        .map(|&(cx, cy, xs, ys, sids)| (cx, cy, xs.to_vec(), ys.to_vec(), sids.to_vec()))
        .collect();
    compute_node_coverage(
        &owned,
        die_bbox_dbu,
        chunk_span_dbu,
        pos_quantum_dbu,
        size_table_dbu,
        size_area_ratio,
        raster,
        compress_level,
        has_cell_kinds,
    )
}

fn encode_chunk_cell_only(
    xs: &[u16],
    ys: &[u16],
    sids: &[u16],
    attrs: Option<&[u8]>,
    compress_level: u32,
) -> Result<Vec<u8>, String> {
    let n = xs.len();
    if n == 0 {
        return Ok(Vec::new());
    }
    let has_attrs = attrs.map(|a| a.len() == n).unwrap_or(false);
    let mut raw = Vec::with_capacity(n * if has_attrs { 7 } else { 6 });
    if n > 1 {
        if let Some(a_slice) = attrs.filter(|a| a.len() == n) {
            let mut packed: Vec<u64> = Vec::with_capacity(n);
            for i in 0..n {
                packed.push(
                    ((ys[i] as u64) << 40)
                        | ((xs[i] as u64) << 24)
                        | ((sids[i] as u64) << 8)
                        | (a_slice[i] as u64),
                );
            }
            packed.sort_unstable();
            for &v in &packed {
                raw.extend_from_slice(&(((v >> 24) & 0xFFFF) as u16).to_le_bytes());
            }
            for &v in &packed {
                raw.extend_from_slice(&(((v >> 40) & 0xFFFF) as u16).to_le_bytes());
            }
            for &v in &packed {
                raw.extend_from_slice(&(((v >> 8) & 0xFFFF) as u16).to_le_bytes());
            }
            for &v in &packed {
                raw.push((v & 0xFF) as u8);
            }
        } else {
            let mut packed: Vec<u64> = Vec::with_capacity(n);
            for i in 0..n {
                packed.push(((ys[i] as u64) << 32) | ((xs[i] as u64) << 16) | (sids[i] as u64));
            }
            packed.sort_unstable();
            for &v in &packed {
                raw.extend_from_slice(&(((v >> 16) & 0xFFFF) as u16).to_le_bytes());
            }
            for &v in &packed {
                raw.extend_from_slice(&(((v >> 32) & 0xFFFF) as u16).to_le_bytes());
            }
            for &v in &packed {
                raw.extend_from_slice(&((v & 0xFFFF) as u16).to_le_bytes());
            }
        }
    } else {
        raw.extend_from_slice(&xs[0].to_le_bytes());
        raw.extend_from_slice(&ys[0].to_le_bytes());
        raw.extend_from_slice(&sids[0].to_le_bytes());
        if let Some(a_slice) = attrs.filter(|a| a.len() == n) {
            raw.push(a_slice[0]);
        }
    }
    zlib_compress(&raw, compress_level)
}

fn encode_chunk_cell_and_pins(
    xs: &[u16],
    ys: &[u16],
    sids: &[u16],
    attrs: Option<&[u8]>,
    tids: &[u16],
    orients: &[u8],
    compress_level: u32,
) -> Result<(Vec<u8>, Vec<u8>, usize), String> {
    let n = xs.len();
    if n == 0 {
        return Ok((Vec::new(), Vec::new(), 0));
    }
    let has_attrs = attrs.map(|a| a.len() == n).unwrap_or(false);
    let mut cell_raw = Vec::with_capacity(n * if has_attrs { 7 } else { 6 });
    let mut pin_raw = Vec::with_capacity(n * 2 + ((n + 1) >> 1));
    let mut sorted_o: Vec<u8> = Vec::with_capacity(n);

    if n > 1 {
        if let Some(a_slice) = attrs.filter(|a| a.len() == n) {
            // Keep exact v2 primary sort order (y_q, x_q, size_idx, tid, orient) so DAFPPIN1 stays 1:1 aligned.
            let mut packed: Vec<u128> = Vec::with_capacity(n);
            for i in 0..n {
                let v = ((ys[i] as u128) << 59)
                    | ((xs[i] as u128) << 43)
                    | ((sids[i] as u128) << 27)
                    | ((tids[i] as u128) << 11)
                    | (((orients[i] & 7) as u128) << 8)
                    | (a_slice[i] as u128);
                packed.push(v);
            }
            packed.sort_unstable();
            for &v in &packed {
                cell_raw.extend_from_slice(&(((v >> 43) & 0xFFFF) as u16).to_le_bytes());
            }
            for &v in &packed {
                cell_raw.extend_from_slice(&(((v >> 59) & 0xFFFF) as u16).to_le_bytes());
            }
            for &v in &packed {
                cell_raw.extend_from_slice(&(((v >> 27) & 0xFFFF) as u16).to_le_bytes());
            }
            for &v in &packed {
                cell_raw.push((v & 0xFF) as u8);
            }
            for &v in &packed {
                pin_raw.extend_from_slice(&(((v >> 11) & 0xFFFF) as u16).to_le_bytes());
                sorted_o.push(((v >> 8) & 7) as u8);
            }
        } else {
            let mut packed: Vec<u128> = Vec::with_capacity(n);
            for i in 0..n {
                let v = ((ys[i] as u128) << 51)
                    | ((xs[i] as u128) << 35)
                    | ((sids[i] as u128) << 19)
                    | ((tids[i] as u128) << 3)
                    | ((orients[i] & 7) as u128);
                packed.push(v);
            }
            packed.sort_unstable();
            for &v in &packed {
                cell_raw.extend_from_slice(&(((v >> 35) & 0xFFFF) as u16).to_le_bytes());
            }
            for &v in &packed {
                cell_raw.extend_from_slice(&(((v >> 51) & 0xFFFF) as u16).to_le_bytes());
            }
            for &v in &packed {
                cell_raw.extend_from_slice(&(((v >> 19) & 0xFFFF) as u16).to_le_bytes());
            }
            for &v in &packed {
                pin_raw.extend_from_slice(&(((v >> 3) & 0xFFFF) as u16).to_le_bytes());
                sorted_o.push((v & 7) as u8);
            }
        }
    } else {
        cell_raw.extend_from_slice(&xs[0].to_le_bytes());
        cell_raw.extend_from_slice(&ys[0].to_le_bytes());
        cell_raw.extend_from_slice(&sids[0].to_le_bytes());
        if let Some(a_slice) = attrs.filter(|a| a.len() == n) {
            cell_raw.push(a_slice[0]);
        }
        pin_raw.extend_from_slice(&tids[0].to_le_bytes());
        sorted_o.push(orients[0] & 7);
    }

    let mut i = 0;
    while i + 1 < n {
        pin_raw.push((sorted_o[i] & 0x07) | ((sorted_o[i + 1] & 0x07) << 4));
        i += 2;
    }
    if (n & 1) != 0 {
        pin_raw.push(sorted_o[n - 1] & 0x07);
    }

    let pin_raw_len = pin_raw.len();
    let cell_comp = zlib_compress(&cell_raw, compress_level)?;
    let pin_comp = zlib_compress(&pin_raw, compress_level)?;
    Ok((cell_comp, pin_comp, pin_raw_len))
}

#[allow(clippy::too_many_arguments)]
fn compute_node_coverage(
    chunks: &[(i32, i32, Vec<u16>, Vec<u16>, Vec<u16>)],
    die_bbox_dbu: (i64, i64, i64, i64),
    chunk_span_dbu: (i64, i64),
    pos_quantum_dbu: i64,
    size_table_dbu: &[(i64, i64)],
    size_area_ratio: &[f64],
    raster: (usize, usize),
    compress_level: u32,
    has_cell_kinds: bool,
) -> Result<Option<(usize, usize, usize, usize, Vec<u8>)>, String> {
    let (rw, rh) = raster;
    let (x0, y0, x1, y1) = die_bbox_dbu;
    let die_w = (x1 - x0).max(1) as f64;
    let die_h = (y1 - y0).max(1) as f64;
    let pix_w = die_w / (rw as f64);
    let pix_h = die_h / (rh as f64);
    let inv_pix_w = (rw as f64) / die_w;
    let inv_pix_h = (rh as f64) / die_h;
    let pix_area = pix_w * pix_h;
    let (span_x, span_y) = chunk_span_dbu;
    let q = pos_quantum_dbu;
    let sid_mask = if has_cell_kinds { CELL_PACK_SIZE_MASK } else { 0xFFFF };
    let max_x_i = (rw as i32) - 1;
    let max_y_i = (rh as i32) - 1;

    // Compute tight ROI from node chunk grid bounds (+ max cell size pad) so 1024px+ coverage uses minimal RAM.
    let mut min_cx = i32::MAX;
    let mut max_cx = i32::MIN;
    let mut min_cy = i32::MAX;
    let mut max_cy = i32::MIN;
    let mut any_cells = false;
    for (cx, cy, xs, _, _) in chunks {
        if xs.is_empty() {
            continue;
        }
        any_cells = true;
        if *cx < min_cx { min_cx = *cx; }
        if *cx > max_cx { max_cx = *cx; }
        if *cy < min_cy { min_cy = *cy; }
        if *cy > max_cy { max_cy = *cy; }
    }
    if !any_cells {
        return Ok(None);
    }
    let mut max_cw = 0i64;
    let mut max_ch = 0i64;
    for &(w, h) in size_table_dbu {
        if w > max_cw { max_cw = w; }
        if h > max_ch { max_ch = h; }
    }
    let roi_x0 = ((((min_cx as i64) * span_x) as f64 * inv_pix_w).floor() as i32 - 2).clamp(0, max_x_i);
    let roi_x1 = (((((max_cx as i64 + 1) * span_x + max_cw) as f64) * inv_pix_w).ceil() as i32 + 2).clamp(roi_x0, max_x_i);
    let roi_y0 = ((((min_cy as i64) * span_y) as f64 * inv_pix_h).floor() as i32 - 2).clamp(0, max_y_i);
    let roi_y1 = (((((max_cy as i64 + 1) * span_y + max_ch) as f64) * inv_pix_h).ceil() as i32 + 2).clamp(roi_y0, max_y_i);
    let roi_w = (roi_x1 - roi_x0 + 1) as usize;
    let roi_h = (roi_y1 - roi_y0 + 1) as usize;

    let mut cov_buf = vec![0.0f32; roi_w * roi_h];
    let mut touched: Vec<usize> = Vec::new();
    let mut min_px = rw as i32;
    let mut max_px = -1i32;
    let mut min_py = rh as i32;
    let mut max_py = -1i32;

    for (cx, cy, xs, ys, sids) in chunks {
        let base_x = (*cx as i64) * span_x;
        let base_y = (*cy as i64) * span_y;
        for i in 0..xs.len() {
            let sid = (sids[i] & sid_mask) as usize;
            if sid >= size_table_dbu.len() || sid >= size_area_ratio.len() {
                continue;
            }
            let (w_dbu, h_dbu) = size_table_dbu[sid];
            let lx = (base_x + (xs[i] as i64) * q) as f64;
            let ly = (base_y + (ys[i] as i64) * q) as f64;
            if (w_dbu as f64) <= pix_w && (h_dbu as f64) <= pix_h {
                let px = (((lx + ((w_dbu >> 1) as f64)) * inv_pix_w) as i32).clamp(roi_x0, roi_x1);
                let py = (((ly + ((h_dbu >> 1) as f64)) * inv_pix_h) as i32).clamp(roi_y0, roi_y1);
                let pidx = ((py - roi_y0) as usize) * roi_w + ((px - roi_x0) as usize);
                if cov_buf[pidx] == 0.0 {
                    touched.push(pidx);
                }
                cov_buf[pidx] = ((cov_buf[pidx] as f64) + size_area_ratio[sid]) as f32;
                if px < min_px { min_px = px; }
                if px > max_px { max_px = px; }
                if py < min_py { min_py = py; }
                if py > max_py { max_py = py; }
            } else {
                let rx = lx + (w_dbu as f64);
                let ty = ly + (h_dbu as f64);
                let px0 = ((lx * inv_pix_w) as i32).clamp(roi_x0, roi_x1);
                let px1 = ((rx * inv_pix_w) as i32).clamp(roi_x0, roi_x1);
                let py0 = ((ly * inv_pix_h) as i32).clamp(roi_y0, roi_y1);
                let py1 = ((ty * inv_pix_h) as i32).clamp(roi_y0, roi_y1);
                for py in py0..=py1 {
                    let py_lo = (py as f64) * pix_h;
                    let oy = ty.min(py_lo + pix_h) - ly.max(py_lo);
                    if oy <= 0.0 {
                        continue;
                    }
                    let row_off = ((py - roi_y0) as usize) * roi_w;
                    for px in px0..=px1 {
                        let px_lo = (px as f64) * pix_w;
                        let ox = rx.min(px_lo + pix_w) - lx.max(px_lo);
                        if ox > 0.0 {
                            let pidx = row_off + ((px - roi_x0) as usize);
                            if cov_buf[pidx] == 0.0 {
                                touched.push(pidx);
                            }
                            cov_buf[pidx] = ((cov_buf[pidx] as f64) + (ox * oy) / pix_area) as f32;
                        }
                    }
                }
                if px0 < min_px { min_px = px0; }
                if px1 > max_px { max_px = px1; }
                if py0 < min_py { min_py = py0; }
                if py1 > max_py { max_py = py1; }
            }
        }
    }

    if max_px < min_px || max_py < min_py {
        return Ok(None);
    }
    let min_px_u = min_px as usize;
    let min_py_u = min_py as usize;
    let bw = (max_px - min_px + 1) as usize;
    let bh = (max_py - min_py + 1) as usize;
    let mut out = vec![0u8; bw * bh];
    for pidx in touched {
        let val = cov_buf[pidx] as f64;
        if val > 0.0 {
            let local_y = pidx / roi_w;
            let local_x = pidx - local_y * roi_w;
            let py = (roi_y0 as usize) + local_y;
            let px = (roi_x0 as usize) + local_x;
            // Python `round(x)` uses round-half-to-even (`f64::round_ties_even`)
            let iv = (val * 255.0).round_ties_even() as i32;
            out[(py - min_py_u) * bw + (px - min_px_u)] = iv.clamp(1, 255) as u8;
        }
    }
    let comp = zlib_compress(&out, compress_level)?;
    Ok(Some((min_px_u, min_py_u, bw, bh, comp)))
}

/// Compute square-physical-pixel global Vth raster blocks `(channel_name, bx, by, bw, bh, zlib_bytes)`.
/// Only emits channels with non-zero area, and returns empty `Vec` if no classified Vth (`1..=8`) exists.
#[allow(clippy::too_many_arguments)]
pub(crate) fn compute_vt_raster_blocks_pub(
    chunks: &[(i32, i32, &[u16], &[u16], &[u16], &[u8])],
    die_bbox_dbu: (i64, i64, i64, i64),
    chunk_span_dbu: (i64, i64),
    pos_quantum_dbu: i64,
    size_table_dbu: &[(i64, i64)],
    raster: (usize, usize),
    compress_level: u32,
    has_cell_kinds: bool,
) -> Result<Vec<(String, usize, usize, usize, usize, Vec<u8>)>, String> {
    let (vw, vh) = raster;
    let (x0, y0, x1, y1) = die_bbox_dbu;
    let die_w = (x1 - x0).max(1) as f64;
    let die_h = (y1 - y0).max(1) as f64;
    let pix_w = die_w / (vw as f64);
    let pix_h = die_h / (vh as f64);
    let inv_pix_w = (vw as f64) / die_w;
    let inv_pix_h = (vh as f64) / die_h;
    let pix_area = (pix_w * pix_h).max(1.0);
    let size_area_ratio: Vec<f64> = size_table_dbu
        .iter()
        .map(|&(w, h)| ((w as f64) * (h as f64)) / pix_area)
        .collect();
    let (span_x, span_y) = chunk_span_dbu;
    let q = pos_quantum_dbu;
    let sid_mask = if has_cell_kinds { CELL_PACK_SIZE_MASK } else { 0xFFFF };
    let max_x_i = (vw as i32) - 1;
    let max_y_i = (vh as i32) - 1;

    let per_ch: Result<Vec<Option<(u8, String, usize, usize, usize, usize, Vec<u8>)>>, String> =
        VT_RASTER_CHANNELS
            .par_iter()
            .map(|&(ch_name, vt_target)| {
                let mut cov_buf = vec![0.0f32; vw * vh];
                let mut touched: Vec<usize> = Vec::new();
                let mut min_px = vw as i32;
                let mut max_px = -1i32;
                let mut min_py = vh as i32;
                let mut max_py = -1i32;

                for &(cx, cy, xs, ys, sids, attrs) in chunks {
                    if attrs.len() != xs.len() {
                        continue;
                    }
                    let base_x = (cx as i64) * span_x;
                    let base_y = (cy as i64) * span_y;
                    for i in 0..xs.len() {
                        if (attrs[i] & 0x0F) != vt_target {
                            continue;
                        }
                        let sid = (sids[i] & sid_mask) as usize;
                        if sid >= size_table_dbu.len() {
                            continue;
                        }
                        let (w_dbu, h_dbu) = size_table_dbu[sid];
                        let lx = (base_x + (xs[i] as i64) * q) as f64;
                        let ly = (base_y + (ys[i] as i64) * q) as f64;
                        if (w_dbu as f64) <= pix_w && (h_dbu as f64) <= pix_h {
                            let px = (((lx + ((w_dbu >> 1) as f64)) * inv_pix_w) as i32)
                                .clamp(0, max_x_i);
                            let py = (((ly + ((h_dbu >> 1) as f64)) * inv_pix_h) as i32)
                                .clamp(0, max_y_i);
                            let pidx = (py as usize) * vw + (px as usize);
                            if cov_buf[pidx] == 0.0 {
                                touched.push(pidx);
                            }
                            cov_buf[pidx] = ((cov_buf[pidx] as f64) + size_area_ratio[sid]) as f32;
                            if px < min_px { min_px = px; }
                            if px > max_px { max_px = px; }
                            if py < min_py { min_py = py; }
                            if py > max_py { max_py = py; }
                        } else {
                            let rx = lx + (w_dbu as f64);
                            let ty = ly + (h_dbu as f64);
                            let px0 = ((lx * inv_pix_w) as i32).clamp(0, max_x_i);
                            let px1 = ((rx * inv_pix_w) as i32).clamp(0, max_x_i);
                            let py0 = ((ly * inv_pix_h) as i32).clamp(0, max_y_i);
                            let py1 = ((ty * inv_pix_h) as i32).clamp(0, max_y_i);
                            for py in py0..=py1 {
                                let py_lo = (py as f64) * pix_h;
                                let oy = ty.min(py_lo + pix_h) - ly.max(py_lo);
                                if oy <= 0.0 {
                                    continue;
                                }
                                let row_off = (py as usize) * vw;
                                for px in px0..=px1 {
                                    let px_lo = (px as f64) * pix_w;
                                    let ox = rx.min(px_lo + pix_w) - lx.max(px_lo);
                                    if ox > 0.0 {
                                        let pidx = row_off + (px as usize);
                                        if cov_buf[pidx] == 0.0 {
                                            touched.push(pidx);
                                        }
                                        cov_buf[pidx] =
                                            ((cov_buf[pidx] as f64) + (ox * oy) / pix_area) as f32;
                                    }
                                }
                            }
                            if px0 < min_px { min_px = px0; }
                            if px1 > max_px { max_px = px1; }
                            if py0 < min_py { min_py = py0; }
                            if py1 > max_py { max_py = py1; }
                        }
                    }
                }

                if max_px < min_px || max_py < min_py {
                    return Ok(None);
                }
                let min_px_u = min_px as usize;
                let min_py_u = min_py as usize;
                let bw = (max_px - min_px + 1) as usize;
                let bh = (max_py - min_py + 1) as usize;
                let mut out = vec![0u8; bw * bh];
                for pidx in touched {
                    let val = cov_buf[pidx] as f64;
                    if val > 0.0 {
                        let py = pidx / vw;
                        let px = pidx - py * vw;
                        let iv = (val * 255.0).round_ties_even() as i32;
                        out[(py - min_py_u) * bw + (px - min_px_u)] = iv.clamp(1, 255) as u8;
                    }
                }
                let comp = zlib_compress(&out, compress_level)?;
                Ok(Some((vt_target, ch_name.to_string(), min_px_u, min_py_u, bw, bh, comp)))
            })
            .collect();

    let items: Vec<_> = per_ch?.into_iter().flatten().collect();
    // Only emit vt_raster when at least one classified Vth channel (vt_code 1..=8) is non-empty.
    if !items.iter().any(|(vt, _, _, _, _, _, _)| *vt != 0) {
        return Ok(Vec::new());
    }
    Ok(items
        .into_iter()
        .map(|(_, nm, bx, by, bw, bh, comp)| (nm, bx, by, bw, bh, comp))
        .collect())
}

/// Compute square-physical-pixel global Drive strength raster blocks `(channel_name, bx, by, bw, bh, zlib_bytes)`.
/// Emits only when at least one classified Drive channel (`sub1x`/`d1_d3`/`d4_d7`/`d8_plus`) is non-empty.
#[allow(clippy::too_many_arguments)]
pub(crate) fn compute_drive_raster_blocks_pub(
    chunks: &[(i32, i32, &[u16], &[u16], &[u16], &[u8])],
    die_bbox_dbu: (i64, i64, i64, i64),
    chunk_span_dbu: (i64, i64),
    pos_quantum_dbu: i64,
    size_table_dbu: &[(i64, i64)],
    raster: (usize, usize),
    compress_level: u32,
    has_cell_kinds: bool,
) -> Result<Vec<(String, usize, usize, usize, usize, Vec<u8>)>, String> {
    let (dw_r, dh_r) = raster;
    let (x0, y0, x1, y1) = die_bbox_dbu;
    let die_w = (x1 - x0).max(1) as f64;
    let die_h = (y1 - y0).max(1) as f64;
    let pix_w = die_w / (dw_r as f64);
    let pix_h = die_h / (dh_r as f64);
    let inv_pix_w = (dw_r as f64) / die_w;
    let inv_pix_h = (dh_r as f64) / die_h;
    let pix_area = (pix_w * pix_h).max(1.0);
    let size_area_ratio: Vec<f64> = size_table_dbu
        .iter()
        .map(|&(w, h)| ((w as f64) * (h as f64)) / pix_area)
        .collect();
    let (span_x, span_y) = chunk_span_dbu;
    let q = pos_quantum_dbu;
    let sid_mask = if has_cell_kinds { CELL_PACK_SIZE_MASK } else { 0xFFFF };
    let max_x_i = (dw_r as i32) - 1;
    let max_y_i = (dh_r as i32) - 1;

    let per_ch: Result<Vec<Option<(u8, String, usize, usize, usize, usize, Vec<u8>)>>, String> =
        DRIVE_RASTER_CHANNELS
            .par_iter()
            .map(|&(ch_name, ch_idx)| {
                let mut cov_buf = vec![0.0f32; dw_r * dh_r];
                let mut touched: Vec<usize> = Vec::new();
                let mut min_px = dw_r as i32;
                let mut max_px = -1i32;
                let mut min_py = dh_r as i32;
                let mut max_py = -1i32;

                for &(cx, cy, xs, ys, sids, attrs) in chunks {
                    if attrs.len() != xs.len() {
                        continue;
                    }
                    let base_x = (cx as i64) * span_x;
                    let base_y = (cy as i64) * span_y;
                    for i in 0..xs.len() {
                        let attr = attrs[i];
                        let drv = (attr >> 4) & 0x07;
                        let is_clk = (attr & 0x80) != 0;
                        let matched = match ch_idx {
                            0 => drv == 1,
                            1 => drv == 2,
                            2 => drv == 3,
                            3 => drv == 4,
                            4 => is_clk && drv == 3,
                            5 => is_clk && drv == 4,
                            6 => is_clk && (drv == 1 || drv == 2),
                            7 => drv == 0 || drv > 4,
                            _ => false,
                        };
                        if !matched {
                            continue;
                        }
                        let sid = (sids[i] & sid_mask) as usize;
                        if sid >= size_table_dbu.len() {
                            continue;
                        }
                        let (w_dbu, h_dbu) = size_table_dbu[sid];
                        let lx = (base_x + (xs[i] as i64) * q) as f64;
                        let ly = (base_y + (ys[i] as i64) * q) as f64;
                        if (w_dbu as f64) <= pix_w && (h_dbu as f64) <= pix_h {
                            let px = (((lx + ((w_dbu >> 1) as f64)) * inv_pix_w) as i32)
                                .clamp(0, max_x_i);
                            let py = (((ly + ((h_dbu >> 1) as f64)) * inv_pix_h) as i32)
                                .clamp(0, max_y_i);
                            let pidx = (py as usize) * dw_r + (px as usize);
                            if cov_buf[pidx] == 0.0 {
                                touched.push(pidx);
                            }
                            cov_buf[pidx] = ((cov_buf[pidx] as f64) + size_area_ratio[sid]) as f32;
                            if px < min_px { min_px = px; }
                            if px > max_px { max_px = px; }
                            if py < min_py { min_py = py; }
                            if py > max_py { max_py = py; }
                        } else {
                            let rx = lx + (w_dbu as f64);
                            let ty = ly + (h_dbu as f64);
                            let px0 = ((lx * inv_pix_w) as i32).clamp(0, max_x_i);
                            let px1 = ((rx * inv_pix_w) as i32).clamp(0, max_x_i);
                            let py0 = ((ly * inv_pix_h) as i32).clamp(0, max_y_i);
                            let py1 = ((ty * inv_pix_h) as i32).clamp(0, max_y_i);
                            for py in py0..=py1 {
                                let py_lo = (py as f64) * pix_h;
                                let oy = ty.min(py_lo + pix_h) - ly.max(py_lo);
                                if oy <= 0.0 {
                                    continue;
                                }
                                let row_off = (py as usize) * dw_r;
                                for px in px0..=px1 {
                                    let px_lo = (px as f64) * pix_w;
                                    let ox = rx.min(px_lo + pix_w) - lx.max(px_lo);
                                    if ox > 0.0 {
                                        let pidx = row_off + (px as usize);
                                        if cov_buf[pidx] == 0.0 {
                                            touched.push(pidx);
                                        }
                                        cov_buf[pidx] =
                                            ((cov_buf[pidx] as f64) + (ox * oy) / pix_area) as f32;
                                    }
                                }
                            }
                            if px0 < min_px { min_px = px0; }
                            if px1 > max_px { max_px = px1; }
                            if py0 < min_py { min_py = py0; }
                            if py1 > max_py { max_py = py1; }
                        }
                    }
                }

                if max_px < min_px || max_py < min_py {
                    return Ok(None);
                }
                let min_px_u = min_px as usize;
                let min_py_u = min_py as usize;
                let bw = (max_px - min_px + 1) as usize;
                let bh = (max_py - min_py + 1) as usize;
                let mut out = vec![0u8; bw * bh];
                for pidx in touched {
                    let val = cov_buf[pidx] as f64;
                    if val > 0.0 {
                        let py = pidx / dw_r;
                        let px = pidx - py * dw_r;
                        let iv = (val * 255.0).round_ties_even() as i32;
                        out[(py - min_py_u) * bw + (px - min_px_u)] = iv.clamp(1, 255) as u8;
                    }
                }
                let comp = zlib_compress(&out, compress_level)?;
                Ok(Some((ch_idx, ch_name.to_string(), min_px_u, min_py_u, bw, bh, comp)))
            })
            .collect();

    let items: Vec<_> = per_ch?.into_iter().flatten().collect();
    // Only emit drive_raster when at least one classified Drive channel (0..=3) is non-empty.
    if !items.iter().any(|(ci, _, _, _, _, _, _)| *ci < 4) {
        return Ok(Vec::new());
    }
    Ok(items
        .into_iter()
        .map(|(_, nm, bx, by, bw, bh, comp)| (nm, bx, by, bw, bh, comp))
        .collect())
}

/// Shared filtered channel rasterizer producing `(bx, by, bw, bh, zlib_bytes)` for one predicate.
#[allow(clippy::too_many_arguments)]
fn rasterize_filtered_channel<F>(
    chunks: &[(i32, i32, &[u16], &[u16], &[u16], &[u8])],
    die_bbox_dbu: (i64, i64, i64, i64),
    chunk_span_dbu: (i64, i64),
    pos_quantum_dbu: i64,
    size_table_dbu: &[(i64, i64)],
    size_area_ratio: &[f64],
    raster: (usize, usize),
    compress_level: u32,
    sid_mask: u16,
    pred: F,
) -> Result<Option<(usize, usize, usize, usize, Vec<u8>)>, String>
where
    F: Fn(u16, u8) -> bool,
{
    let (rw, rh) = raster;
    let (x0, y0, x1, y1) = die_bbox_dbu;
    let die_w = (x1 - x0).max(1) as f64;
    let die_h = (y1 - y0).max(1) as f64;
    let pix_w = die_w / (rw as f64);
    let pix_h = die_h / (rh as f64);
    let inv_pix_w = (rw as f64) / die_w;
    let inv_pix_h = (rh as f64) / die_h;
    let pix_area = (pix_w * pix_h).max(1.0);
    let (span_x, span_y) = chunk_span_dbu;
    let q = pos_quantum_dbu;
    let max_x_i = (rw as i32) - 1;
    let max_y_i = (rh as i32) - 1;

    let mut cov_buf = vec![0.0f32; rw * rh];
    let mut touched: Vec<usize> = Vec::new();
    let mut min_px = rw as i32;
    let mut max_px = -1i32;
    let mut min_py = rh as i32;
    let mut max_py = -1i32;

    for &(cx, cy, xs, ys, sids, attrs) in chunks {
        let has_attrs = attrs.len() == xs.len();
        let base_x = (cx as i64) * span_x;
        let base_y = (cy as i64) * span_y;
        for i in 0..xs.len() {
            let a = if has_attrs { attrs[i] } else { 0 };
            if !pred(sids[i], a) {
                continue;
            }
            let sid = (sids[i] & sid_mask) as usize;
            if sid >= size_table_dbu.len() {
                continue;
            }
            let (w_dbu, h_dbu) = size_table_dbu[sid];
            let lx = (base_x + (xs[i] as i64) * q) as f64;
            let ly = (base_y + (ys[i] as i64) * q) as f64;
            if (w_dbu as f64) <= pix_w && (h_dbu as f64) <= pix_h {
                let px = (((lx + ((w_dbu >> 1) as f64)) * inv_pix_w) as i32).clamp(0, max_x_i);
                let py = (((ly + ((h_dbu >> 1) as f64)) * inv_pix_h) as i32).clamp(0, max_y_i);
                let pidx = (py as usize) * rw + (px as usize);
                if cov_buf[pidx] == 0.0 {
                    touched.push(pidx);
                }
                cov_buf[pidx] = ((cov_buf[pidx] as f64) + size_area_ratio[sid]) as f32;
                if px < min_px { min_px = px; }
                if px > max_px { max_px = px; }
                if py < min_py { min_py = py; }
                if py > max_py { max_py = py; }
            } else {
                let rx = lx + (w_dbu as f64);
                let ty = ly + (h_dbu as f64);
                let px0 = ((lx * inv_pix_w) as i32).clamp(0, max_x_i);
                let px1 = ((rx * inv_pix_w) as i32).clamp(0, max_x_i);
                let py0 = ((ly * inv_pix_h) as i32).clamp(0, max_y_i);
                let py1 = ((ty * inv_pix_h) as i32).clamp(0, max_y_i);
                for py in py0..=py1 {
                    let py_lo = (py as f64) * pix_h;
                    let oy = ty.min(py_lo + pix_h) - ly.max(py_lo);
                    if oy <= 0.0 {
                        continue;
                    }
                    let row_off = (py as usize) * rw;
                    for px in px0..=px1 {
                        let px_lo = (px as f64) * pix_w;
                        let ox = rx.min(px_lo + pix_w) - lx.max(px_lo);
                        if ox > 0.0 {
                            let pidx = row_off + (px as usize);
                            if cov_buf[pidx] == 0.0 {
                                touched.push(pidx);
                            }
                            cov_buf[pidx] = ((cov_buf[pidx] as f64) + (ox * oy) / pix_area) as f32;
                        }
                    }
                }
                if px0 < min_px { min_px = px0; }
                if px1 > max_px { max_px = px1; }
                if py0 < min_py { min_py = py0; }
                if py1 > max_py { max_py = py1; }
            }
        }
    }

    if max_px < min_px || max_py < min_py {
        return Ok(None);
    }
    let min_px_u = min_px as usize;
    let min_py_u = min_py as usize;
    let bw = (max_px - min_px + 1) as usize;
    let bh = (max_py - min_py + 1) as usize;
    let mut out = vec![0u8; bw * bh];
    for pidx in touched {
        let val = cov_buf[pidx] as f64;
        if val > 0.0 {
            let py = pidx / rw;
            let px = pidx - py * rw;
            let iv = (val * 255.0).round_ties_even() as i32;
            out[(py - min_py_u) * bw + (px - min_px_u)] = iv.clamp(1, 255) as u8;
        }
    }
    let comp = zlib_compress(&out, compress_level)?;
    Ok(Some((min_px_u, min_py_u, bw, bh, comp)))
}

/// Compute pixel-aligned 4-channel cell-kind coverage raster (`comb`, `ff`, `lat`, `clk`).
#[allow(clippy::too_many_arguments)]
pub(crate) fn compute_kind_raster_blocks_pub(
    chunks: &[(i32, i32, &[u16], &[u16], &[u16], &[u8])],
    die_bbox_dbu: (i64, i64, i64, i64),
    chunk_span_dbu: (i64, i64),
    pos_quantum_dbu: i64,
    size_table_dbu: &[(i64, i64)],
    raster: (usize, usize),
    compress_level: u32,
    has_cell_kinds: bool,
) -> Result<Vec<(String, usize, usize, usize, usize, Vec<u8>)>, String> {
    if !has_cell_kinds || chunks.is_empty() {
        return Ok(Vec::new());
    }
    let (rw, rh) = raster;
    let (x0, y0, x1, y1) = die_bbox_dbu;
    let pix_area = (((x1 - x0).max(1) as f64 / rw as f64) * ((y1 - y0).max(1) as f64 / rh as f64)).max(1.0);
    let size_area_ratio: Vec<f64> = size_table_dbu
        .iter()
        .map(|&(w, h)| ((w as f64) * (h as f64)) / pix_area)
        .collect();
    let per_ch: Result<Vec<Option<(String, usize, usize, usize, usize, Vec<u8>)>>, String> =
        KIND_RASTER_CHANNELS
            .par_iter()
            .map(|&(ch_name, target_b)| {
                let b_u = target_b as usize;
                let res = rasterize_filtered_channel(
                    chunks,
                    die_bbox_dbu,
                    chunk_span_dbu,
                    pos_quantum_dbu,
                    size_table_dbu,
                    &size_area_ratio,
                    raster,
                    compress_level,
                    CELL_PACK_SIZE_MASK,
                    |sid, attr| classify_cell_kind_bucket(sid, attr, true, true) == b_u,
                )?;
                Ok(res.map(|(bx, by, bw, bh, comp)| (ch_name.to_string(), bx, by, bw, bh, comp)))
            })
            .collect();
    Ok(per_ch?.into_iter().flatten().collect())
}

/// Compute on-demand Combi vs F/F split Vth raster blocks (512px max long side).
#[allow(clippy::too_many_arguments)]
pub(crate) fn compute_kind_vt_raster_blocks_pub(
    chunks: &[(i32, i32, &[u16], &[u16], &[u16], &[u8])],
    die_bbox_dbu: (i64, i64, i64, i64),
    chunk_span_dbu: (i64, i64),
    pos_quantum_dbu: i64,
    size_table_dbu: &[(i64, i64)],
    raster: (usize, usize),
    compress_level: u32,
    has_cell_kinds: bool,
) -> Result<Vec<(String, usize, usize, usize, usize, Vec<u8>)>, String> {
    if !has_cell_kinds || chunks.is_empty() {
        return Ok(Vec::new());
    }
    let (rw, rh) = raster;
    let (x0, y0, x1, y1) = die_bbox_dbu;
    let pix_area = (((x1 - x0).max(1) as f64 / rw as f64) * ((y1 - y0).max(1) as f64 / rh as f64)).max(1.0);
    let size_area_ratio: Vec<f64> = size_table_dbu
        .iter()
        .map(|&(w, h)| ((w as f64) * (h as f64)) / pix_area)
        .collect();
    let per_ch: Result<Vec<Option<(u8, String, usize, usize, usize, usize, Vec<u8>)>>, String> =
        KIND_VT_RASTER_CHANNELS
            .par_iter()
            .map(|&(ch_name, is_ff, vt_target)| {
                let target_b = if is_ff { 1usize } else { 0usize };
                let res = rasterize_filtered_channel(
                    chunks,
                    die_bbox_dbu,
                    chunk_span_dbu,
                    pos_quantum_dbu,
                    size_table_dbu,
                    &size_area_ratio,
                    raster,
                    compress_level,
                    CELL_PACK_SIZE_MASK,
                    |sid, attr| {
                        (attr & 0x0F) == vt_target
                            && classify_cell_kind_bucket(sid, attr, true, true) == target_b
                    },
                )?;
                Ok(res.map(|(bx, by, bw, bh, comp)| (vt_target, ch_name.to_string(), bx, by, bw, bh, comp)))
            })
            .collect();
    let items: Vec<_> = per_ch?.into_iter().flatten().collect();
    if !items.iter().any(|(vt, _, _, _, _, _, _)| *vt != 0) {
        return Ok(Vec::new());
    }
    Ok(items
        .into_iter()
        .map(|(_, nm, bx, by, bw, bh, comp)| (nm, bx, by, bw, bh, comp))
        .collect())
}

/// Compute on-demand Combi vs F/F split Drive raster blocks (512px max long side).
#[allow(clippy::too_many_arguments)]
pub(crate) fn compute_kind_drive_raster_blocks_pub(
    chunks: &[(i32, i32, &[u16], &[u16], &[u16], &[u8])],
    die_bbox_dbu: (i64, i64, i64, i64),
    chunk_span_dbu: (i64, i64),
    pos_quantum_dbu: i64,
    size_table_dbu: &[(i64, i64)],
    raster: (usize, usize),
    compress_level: u32,
    has_cell_kinds: bool,
) -> Result<Vec<(String, usize, usize, usize, usize, Vec<u8>)>, String> {
    if !has_cell_kinds || chunks.is_empty() {
        return Ok(Vec::new());
    }
    let (rw, rh) = raster;
    let (x0, y0, x1, y1) = die_bbox_dbu;
    let pix_area = (((x1 - x0).max(1) as f64 / rw as f64) * ((y1 - y0).max(1) as f64 / rh as f64)).max(1.0);
    let size_area_ratio: Vec<f64> = size_table_dbu
        .iter()
        .map(|&(w, h)| ((w as f64) * (h as f64)) / pix_area)
        .collect();
    let per_ch: Result<Vec<Option<(u8, String, usize, usize, usize, usize, Vec<u8>)>>, String> =
        KIND_DRIVE_RASTER_CHANNELS
            .par_iter()
            .map(|&(ch_name, is_ff, drv_target)| {
                let target_b = if is_ff { 1usize } else { 0usize };
                let res = rasterize_filtered_channel(
                    chunks,
                    die_bbox_dbu,
                    chunk_span_dbu,
                    pos_quantum_dbu,
                    size_table_dbu,
                    &size_area_ratio,
                    raster,
                    compress_level,
                    CELL_PACK_SIZE_MASK,
                    |sid, attr| {
                        let drv = (attr >> 4) & 0x07;
                        let matched_drv = if drv_target == 0 { drv == 0 || drv > 4 } else { drv == drv_target };
                        matched_drv && classify_cell_kind_bucket(sid, attr, true, true) == target_b
                    },
                )?;
                Ok(res.map(|(bx, by, bw, bh, comp)| (drv_target, ch_name.to_string(), bx, by, bw, bh, comp)))
            })
            .collect();
    let items: Vec<_> = per_ch?.into_iter().flatten().collect();
    if !items.iter().any(|(d, _, _, _, _, _, _)| *d != 0) {
        return Ok(Vec::new());
    }
    Ok(items
        .into_iter()
        .map(|(_, nm, bx, by, bw, bh, comp)| (nm, bx, by, bw, bh, comp))
        .collect())
}

#[derive(Clone)]
struct KindCompAcc {
    counts: [u64; 4],
    areas: [f64; 4],
    vt_areas: [[f64; 9]; 4],
    drv_areas: [[f64; 5]; 4],
}

impl Default for KindCompAcc {
    fn default() -> Self {
        Self {
            counts: [0; 4],
            areas: [0.0; 4],
            vt_areas: [[0.0; 9]; 4],
            drv_areas: [[0.0; 5]; 4],
        }
    }
}

impl KindCompAcc {
    fn merge_from(&mut self, other: &KindCompAcc) {
        for k in 0..4 {
            self.counts[k] += other.counts[k];
            self.areas[k] += other.areas[k];
            for v in 0..9 {
                self.vt_areas[k][v] += other.vt_areas[k][v];
            }
            for d in 0..5 {
                self.drv_areas[k][d] += other.drv_areas[k][d];
            }
        }
    }
}

/// Fast Rayon-parallel streaming composition aggregator over existing `DAFPCELL` v2/v3 chunks.
/// Decodes only `size_idx` and optional `attr` arrays to compute exact global & per-node
/// `comb / ff / lat / clk` counts, areas (`um2`), Vth breakdown, and Drive breakdown.
#[pyfunction]
#[pyo3(signature = (chunks, size_table_dbu, dbu, has_cell_kinds, has_cell_attrs, num_threads=4))]
pub fn aggregate_cell_pack_composition_rs<'py>(
    py: Python<'py>,
    chunks: Vec<(usize, Vec<u8>, usize)>,
    size_table_dbu: Vec<(i64, i64)>,
    dbu: f64,
    has_cell_kinds: bool,
    has_cell_attrs: bool,
    num_threads: usize,
) -> PyResult<PyObject> {
    let inv_dbu2 = 1.0 / (dbu.max(1.0) * dbu.max(1.0));
    let size_area_um2: Vec<f64> = size_table_dbu
        .iter()
        .map(|&(w, h)| (w as f64) * (h as f64) * inv_dbu2)
        .collect();
    let sid_mask: u16 = if has_cell_kinds { CELL_PACK_SIZE_MASK } else { 0xFFFF };
    let n_threads = num_threads.clamp(1, 16);

    let agg_res = py.allow_threads(|| -> Result<(KindCompAcc, FxHashMap<usize, KindCompAcc>), String> {
        let pool = build_pool(n_threads)?;
        pool.install(|| {
            let per_chunk: Result<Vec<(usize, KindCompAcc)>, String> = chunks
                .par_iter()
                .map(|(nid, comp_bytes, cell_count)| {
                    let n = *cell_count;
                    if n == 0 || comp_bytes.is_empty() {
                        return Ok((*nid, KindCompAcc::default()));
                    }
                    let max_raw = n.saturating_mul(7).saturating_add(64);
                    let mut dec = ZlibDecoder::new(comp_bytes.as_slice());
                    let mut raw = Vec::with_capacity(n * if has_cell_attrs { 7 } else { 6 });
                    let mut limited = dec.by_ref().take((max_raw + 1) as u64);
                    limited.read_to_end(&mut raw).map_err(|e| format!("Chunk zlib decode failed: {e}"))?;
                    if raw.len() > max_raw {
                        return Err("Chunk decompressed payload exceeds expected cell-pack size".to_string());
                    }
                    let min_len = n * 6;
                    if raw.len() < min_len {
                        return Err(format!("Truncated chunk payload: {} < {}", raw.len(), min_len));
                    }
                    let chunk_has_attrs = has_cell_attrs && raw.len() >= n * 7;
                    let sid_base = n * 4;
                    let attr_base = n * 6;
                    let mut acc = KindCompAcc::default();
                    let st_len = size_area_um2.len();
                    for i in 0..n {
                        let off = sid_base + i * 2;
                        let raw_sid = u16::from_le_bytes([raw[off], raw[off + 1]]);
                        let sid = (raw_sid & sid_mask) as usize;
                        if sid >= st_len {
                            continue;
                        }
                        let area = size_area_um2[sid];
                        let attr = if chunk_has_attrs { raw[attr_base + i] } else { 0 };
                        let kb = classify_cell_kind_bucket(raw_sid, attr, has_cell_kinds, chunk_has_attrs);
                        acc.counts[kb] += 1;
                        acc.areas[kb] += area;
                        if chunk_has_attrs {
                            let vt = (attr & 0x0F) as usize;
                            acc.vt_areas[kb][if vt <= 8 { vt } else { 0 }] += area;
                            let drv = ((attr >> 4) & 0x07) as usize;
                            acc.drv_areas[kb][if drv <= 4 { drv } else { 0 }] += area;
                        }
                    }
                    Ok((*nid, acc))
                })
                .collect();
            let items = per_chunk?;
            let mut totals = KindCompAcc::default();
            let mut by_node: FxHashMap<usize, KindCompAcc> = FxHashMap::default();
            for (nid, acc) in items {
                totals.merge_from(&acc);
                by_node.entry(nid).or_default().merge_from(&acc);
            }
            Ok((totals, by_node))
        })
    });

    let (totals, by_node) = agg_res.map_err(PyValueError::new_err)?;
    let acc_to_py = |acc: &KindCompAcc| -> PyResult<PyObject> {
        let d = PyDict::new(py);
        d.set_item("counts", acc.counts.to_vec())?;
        d.set_item("areas", acc.areas.to_vec())?;
        d.set_item(
            "vt_areas",
            acc.vt_areas.iter().map(|r| r.to_vec()).collect::<Vec<_>>(),
        )?;
        d.set_item(
            "drv_areas",
            acc.drv_areas.iter().map(|r| r.to_vec()).collect::<Vec<_>>(),
        )?;
        Ok(d.unbind().into_any())
    };
    let out = PyDict::new(py);
    out.set_item("totals", acc_to_py(&totals)?)?;
    let py_nodes = PyDict::new(py);
    for (nid, acc) in &by_node {
        py_nodes.set_item(*nid, acc_to_py(acc)?)?;
    }
    out.set_item("nodes", py_nodes)?;
    Ok(out.unbind().into_any())
}

struct NodeInput {
    nd_id: i32,
    chunks: Vec<(i32, i32, Vec<u16>, Vec<u16>, Vec<u16>)>,
    attrs: Vec<Option<Vec<u8>>>,
    pins: Vec<Option<(Vec<u16>, Vec<u8>)>>,
}

struct NodeOutput {
    nd_id: i32,
    cov: Option<(usize, usize, usize, usize, Vec<u8>)>,
    encoded_chunks: Vec<(i32, i32, Vec<u8>, usize, Option<(Vec<u8>, usize)>)>,
}

#[pyfunction]
#[allow(clippy::too_many_arguments)]
#[pyo3(signature = (
    node_inputs,
    die_bbox_dbu,
    chunk_span_dbu,
    pos_quantum_dbu,
    size_table_dbu,
    size_area_ratio,
    raster,
    compress_level,
    has_cell_kinds,
    num_threads,
    node_attrs=None,
    vt_raster=None,
    drive_raster=None
))]
pub fn encode_cell_pack_rs<'py>(
    py: Python<'py>,
    node_inputs: Vec<(
        i32,
        Vec<(i32, i32, Vec<u8>, Vec<u8>, Vec<u8>, Option<(Vec<u8>, Vec<u8>)>)>,
    )>,
    die_bbox_dbu: (i64, i64, i64, i64),
    chunk_span_dbu: (i64, i64),
    pos_quantum_dbu: i64,
    size_table_dbu: Vec<(i64, i64)>,
    size_area_ratio: Vec<f64>,
    raster: (usize, usize),
    compress_level: u32,
    has_cell_kinds: bool,
    num_threads: usize,
    node_attrs: Option<Vec<Vec<Option<Vec<u8>>>>>,
    vt_raster: Option<(usize, usize)>,
    drive_raster: Option<(usize, usize)>,
) -> PyResult<PyObject> {
    let parsed_nodes: Vec<NodeInput> = node_inputs
        .into_iter()
        .enumerate()
        .map(|(ni, (nd_id, raw_chunks))| {
            let mut chunks = Vec::with_capacity(raw_chunks.len());
            let mut attrs = Vec::with_capacity(raw_chunks.len());
            let mut pins = Vec::with_capacity(raw_chunks.len());
            let na_row = node_attrs.as_ref().and_then(|v| v.get(ni));
            for (ci, (cx, cy, xb, yb, sb, pin_opt)) in raw_chunks.into_iter().enumerate() {
                chunks.push((cx, cy, bytes_to_u16_vec(&xb), bytes_to_u16_vec(&yb), bytes_to_u16_vec(&sb)));
                attrs.push(na_row.and_then(|r| r.get(ci)).and_then(|o| o.clone()));
                pins.push(pin_opt.map(|(tb, ob)| (bytes_to_u16_vec(&tb), ob)));
            }
            NodeInput { nd_id, chunks, attrs, pins }
        })
        .collect();

    let want_vt_tuple = vt_raster.is_some();
    let want_drv_tuple = drive_raster.is_some();
    type AttrRasterBlocks = Vec<(String, usize, usize, usize, usize, Vec<u8>)>;
    let res = py.allow_threads(|| -> Result<(Vec<NodeOutput>, AttrRasterBlocks, AttrRasterBlocks), String> {
        let pool = build_pool(num_threads)?;
        pool.install(|| {
            let mut all_ch: Vec<(i32, i32, &[u16], &[u16], &[u16], &[u8])> = Vec::new();
            if vt_raster.is_some() || drive_raster.is_some() {
                for node in &parsed_nodes {
                    for ((cx, cy, xs, ys, sids), attr_opt) in node.chunks.iter().zip(node.attrs.iter()) {
                        if let Some(a) = attr_opt {
                            all_ch.push((*cx, *cy, xs.as_slice(), ys.as_slice(), sids.as_slice(), a.as_slice()));
                        }
                    }
                }
            }
            let vt_blocks = if let Some(vr) = vt_raster {
                if all_ch.is_empty() {
                    Vec::new()
                } else {
                    compute_vt_raster_blocks_pub(
                        &all_ch,
                        die_bbox_dbu,
                        chunk_span_dbu,
                        pos_quantum_dbu,
                        &size_table_dbu,
                        vr,
                        compress_level,
                        has_cell_kinds,
                    )?
                }
            } else {
                Vec::new()
            };
            let drv_blocks = if let Some(dr) = drive_raster {
                if all_ch.is_empty() {
                    Vec::new()
                } else {
                    compute_drive_raster_blocks_pub(
                        &all_ch,
                        die_bbox_dbu,
                        chunk_span_dbu,
                        pos_quantum_dbu,
                        &size_table_dbu,
                        dr,
                        compress_level,
                        has_cell_kinds,
                    )?
                }
            } else {
                Vec::new()
            };

            let node_outs: Result<Vec<NodeOutput>, String> = parsed_nodes
                .par_iter()
                .map(|node| {
                    let cov = compute_node_coverage(
                        &node.chunks,
                        die_bbox_dbu,
                        chunk_span_dbu,
                        pos_quantum_dbu,
                        &size_table_dbu,
                        &size_area_ratio,
                        raster,
                        compress_level,
                        has_cell_kinds,
                    )?;
                    let encoded_chunks: Result<Vec<Vec<_>>, String> = (0..node.chunks.len())
                        .into_par_iter()
                        .map(|ci| {
                            let (cx, cy, xs, ys, sids) = &node.chunks[ci];
                            let attr_opt = node.attrs[ci].as_deref();
                            let pin_opt = &node.pins[ci];
                            let n = xs.len();
                            let mut sub_out = Vec::new();
                            if n <= MAX_CHUNK_CELLS_PER_BLOCK {
                                if let Some((tids, ors)) = pin_opt {
                                    let (cb, pb, plen) = encode_chunk_cell_and_pins(
                                        xs, ys, sids, attr_opt, tids, ors, compress_level,
                                    )?;
                                    sub_out.push((*cx, *cy, cb, n, Some((pb, plen))));
                                } else {
                                    let cb = encode_chunk_cell_only(xs, ys, sids, attr_opt, compress_level)?;
                                    sub_out.push((*cx, *cy, cb, n, None));
                                }
                            } else {
                                let mut start = 0;
                                while start < n {
                                    let end = (start + MAX_CHUNK_CELLS_PER_BLOCK).min(n);
                                    let a_sub = attr_opt.map(|a| &a[start..end]);
                                    if let Some((tids, ors)) = pin_opt {
                                        let (cb, pb, plen) = encode_chunk_cell_and_pins(
                                            &xs[start..end],
                                            &ys[start..end],
                                            &sids[start..end],
                                            a_sub,
                                            &tids[start..end],
                                            &ors[start..end],
                                            compress_level,
                                        )?;
                                        sub_out.push((*cx, *cy, cb, end - start, Some((pb, plen))));
                                    } else {
                                        let cb = encode_chunk_cell_only(
                                            &xs[start..end],
                                            &ys[start..end],
                                            &sids[start..end],
                                            a_sub,
                                            compress_level,
                                        )?;
                                        sub_out.push((*cx, *cy, cb, end - start, None));
                                    }
                                    start = end;
                                }
                            }
                            Ok(sub_out)
                        })
                        .collect();
                    let flat_chunks = encoded_chunks?.into_iter().flatten().collect();
                    Ok(NodeOutput {
                        nd_id: node.nd_id,
                        cov,
                        encoded_chunks: flat_chunks,
                    })
                })
                .collect();
            Ok((node_outs?, vt_blocks, drv_blocks))
        })
    });

    let (node_outs, vt_blocks, drv_blocks) = res.map_err(PyValueError::new_err)?;
    let py_out = PyList::empty(py);
    for no in node_outs {
        let py_cov = match no.cov {
            Some((bx, by, bw, bh, cb)) => Some((bx, by, bw, bh, PyBytes::new(py, &cb).unbind())),
            None => None,
        };
        let py_chunks = PyList::empty(py);
        for (cx, cy, cb, cnt, pin_opt) in no.encoded_chunks {
            let py_pin = pin_opt.map(|(pb, plen)| (PyBytes::new(py, &pb).unbind(), plen));
            py_chunks.append((cx, cy, PyBytes::new(py, &cb).unbind(), cnt, py_pin))?;
        }
        py_out.append((no.nd_id, py_cov, py_chunks))?;
    }
    if want_drv_tuple {
        let py_vt = PyList::empty(py);
        for (nm, bx, by, bw, bh, cb) in vt_blocks {
            py_vt.append((nm, bx, by, bw, bh, PyBytes::new(py, &cb).unbind()))?;
        }
        let py_drv = PyList::empty(py);
        for (nm, bx, by, bw, bh, cb) in drv_blocks {
            py_drv.append((nm, bx, by, bw, bh, PyBytes::new(py, &cb).unbind()))?;
        }
        Ok((py_out.unbind(), py_vt.unbind(), py_drv.unbind()).into_pyobject(py)?.into_any().unbind())
    } else if want_vt_tuple {
        let py_vt = PyList::empty(py);
        for (nm, bx, by, bw, bh, cb) in vt_blocks {
            py_vt.append((nm, bx, by, bw, bh, PyBytes::new(py, &cb).unbind()))?;
        }
        Ok((py_out.unbind(), py_vt.unbind()).into_pyobject(py)?.into_any().unbind())
    } else {
        Ok(py_out.into_any().unbind())
    }
}

#[inline]
fn common_prefix_len(a: &[u8], b: &[u8], cap: usize) -> usize {
    let lim = a.len().min(b.len()).min(cap);
    let mut i = 0;
    while i < lim && a[i] == b[i] {
        i += 1;
    }
    i
}

#[derive(Clone, Copy)]
pub(crate) enum NameCoordSlice<'a> {
    LeBytes(&'a [u8]),
    U16(&'a [u16]),
}

pub(crate) type EncodedCellNameBlock = (Vec<u8>, usize, usize, usize, usize, (u16, u16, u16, u16));

/// Shared `DAFPNAME` v1 single-block encoder used by both `encode_cell_name_blocks_rs` and `def_components`.
pub(crate) fn encode_one_cell_name_block<'a, I>(
    runs: I,
    n_parents: usize,
    n_cells: usize,
    compress_level: u32,
) -> Result<EncodedCellNameBlock, String>
where
    I: IntoIterator<Item = (&'a [u8], &'a [Vec<u8>], NameCoordSlice<'a>, NameCoordSlice<'a>, &'a [u8])>,
{
    if n_cells == 0 || n_parents == 0 {
        return Err("Cannot encode an empty cell name block.".to_string());
    }
    let mut p_buf: Vec<u8> = Vec::with_capacity(n_parents * 20);
    let mut prev_p: &[u8] = &[];
    let mut counts: Vec<u32> = Vec::with_capacity(n_parents);
    let mut leaf_buf: Vec<u8> = Vec::with_capacity(n_cells * 12);
    let mut all_xs: Vec<u8> = Vec::with_capacity(n_cells * 2);
    let mut all_ys: Vec<u8> = Vec::with_capacity(n_cells * 2);
    let mut kind_packed = vec![0u8; (n_cells + 3) / 4];

    let mut min_x = u16::MAX;
    let mut min_y = u16::MAX;
    let mut max_x = 0u16;
    let mut max_y = 0u16;
    let mut ff_count = 0usize;
    let mut lat_count = 0usize;
    let mut cell_idx = 0usize;

    for (pb_full, leaves_b, xs_src, ys_src, kinds_b) in runs {
        let p_b = &pb_full[..pb_full.len().min(65535)];
        let lcp_p = common_prefix_len(prev_p, p_b, 65535);
        let suf_p = &p_b[lcp_p..];
        p_buf.extend_from_slice(&(lcp_p as u16).to_le_bytes());
        p_buf.extend_from_slice(&(suf_p.len() as u16).to_le_bytes());
        p_buf.extend_from_slice(suf_p);
        prev_p = p_b;

        let cnt = leaves_b.len();
        counts.push(cnt as u32);
        if let NameCoordSlice::LeBytes(xb) = xs_src {
            all_xs.extend_from_slice(xb);
        }
        if let NameCoordSlice::LeBytes(yb) = ys_src {
            all_ys.extend_from_slice(yb);
        }

        let mut prev_l: &[u8] = &[];
        for i in 0..cnt {
            let lb_full = &leaves_b[i];
            let lb = &lb_full[..lb_full.len().min(65535)];
            let lcp_l = common_prefix_len(prev_l, lb, 255);
            let suf_l = &lb[lcp_l..];
            leaf_buf.push(lcp_l as u8);
            leaf_buf.extend_from_slice(&(suf_l.len() as u16).to_le_bytes());
            leaf_buf.extend_from_slice(suf_l);
            prev_l = lb;

            let xv = match xs_src {
                NameCoordSlice::LeBytes(xb) => u16::from_le_bytes([xb[i * 2], xb[i * 2 + 1]]),
                NameCoordSlice::U16(xu) => {
                    let v = xu[i];
                    all_xs.extend_from_slice(&v.to_le_bytes());
                    v
                }
            };
            let yv = match ys_src {
                NameCoordSlice::LeBytes(yb) => u16::from_le_bytes([yb[i * 2], yb[i * 2 + 1]]),
                NameCoordSlice::U16(yu) => {
                    let v = yu[i];
                    all_ys.extend_from_slice(&v.to_le_bytes());
                    v
                }
            };
            if xv < min_x { min_x = xv; }
            if xv > max_x { max_x = xv; }
            if yv < min_y { min_y = yv; }
            if yv > max_y { max_y = yv; }

            let kv = kinds_b[i] & 3;
            if kv == 1 {
                ff_count += 1;
            } else if kv == 2 {
                lat_count += 1;
            }
            if kv != 0 {
                kind_packed[cell_idx >> 2] |= kv << ((cell_idx & 3) * 2);
            }
            cell_idx += 1;
        }
    }

    let raw_len = 12 + p_buf.len() + counts.len() * 4 + leaf_buf.len() + all_xs.len() + all_ys.len() + kind_packed.len();
    let mut raw = Vec::with_capacity(raw_len);
    raw.extend_from_slice(&(n_cells as u32).to_le_bytes());
    raw.extend_from_slice(&(n_parents as u32).to_le_bytes());
    raw.extend_from_slice(&0u32.to_le_bytes());
    raw.extend_from_slice(&p_buf);
    for c in counts {
        raw.extend_from_slice(&c.to_le_bytes());
    }
    raw.extend_from_slice(&leaf_buf);
    raw.extend_from_slice(&all_xs);
    raw.extend_from_slice(&all_ys);
    raw.extend_from_slice(&kind_packed);

    let comp = zlib_compress(&raw, compress_level)?;
    Ok((comp, raw.len(), n_cells, ff_count, lat_count, (min_x, min_y, max_x, max_y)))
}

#[pyfunction]
#[pyo3(signature = (blocks, compress_level, num_threads))]
pub fn encode_cell_name_blocks_rs<'py>(
    py: Python<'py>,
    blocks: Vec<Vec<(String, Vec<Vec<u8>>, Vec<u8>, Vec<u8>, Vec<u8>)>>,
    compress_level: u32,
    num_threads: usize,
) -> PyResult<Py<PyList>> {
    let res = py.allow_threads(|| -> Result<Vec<EncodedCellNameBlock>, String> {
        let pool = build_pool(num_threads)?;
        pool.install(|| {
            blocks
                .par_iter()
                .map(|runs| {
                    let n_parents = runs.len();
                    let n_cells: usize = runs.iter().map(|r| r.1.len()).sum();
                    encode_one_cell_name_block(
                        runs.iter().map(|(p_str, leaves_b, xs_b, ys_b, kinds_b)| {
                            (
                                p_str.as_bytes(),
                                leaves_b.as_slice(),
                                NameCoordSlice::LeBytes(xs_b.as_slice()),
                                NameCoordSlice::LeBytes(ys_b.as_slice()),
                                kinds_b.as_slice(),
                            )
                        }),
                        n_parents,
                        n_cells,
                        compress_level,
                    )
                })
                .collect()
        })
    });

    let blocks_out = res.map_err(PyValueError::new_err)?;
    let py_out = PyList::empty(py);
    for (comp, raw_len, n_cells, ff_c, lat_c, bbox_q) in blocks_out {
        py_out.append((PyBytes::new(py, &comp).unbind(), raw_len, n_cells, ff_c, lat_c, bbox_q))?;
    }
    Ok(py_out.unbind())
}

// ── Native Rust DAFPNAME v1 Streaming Cell & Deep-Hierarchy Search Kernel ─────────────────────────

const MAX_CELL_NAME_BLOCK_RAW_BYTES: usize = 16 * 1024 * 1024;
const MAX_MODULE_GROUPS_PER_BATCH: usize = 2048;

#[inline]
fn copy_lower_ascii(src: &[u8], dst: &mut Vec<u8>) {
    dst.clear();
    dst.reserve(src.len());
    for &b in src {
        dst.push(b.to_ascii_lowercase());
    }
}

/// Linear two-pointer ASCII glob matcher (`*` = 0+ chars, `?` = 1 char), immune to ReDoS.
#[inline]
fn glob_match_bytes(pat: &[u8], text: &[u8]) -> bool {
    let (mut pi, mut ti) = (0usize, 0usize);
    let mut star_p: Option<usize> = None;
    let mut star_t: usize = 0;
    while ti < text.len() {
        if pi < pat.len() && (pat[pi] == b'?' || pat[pi] == text[ti]) {
            pi += 1;
            ti += 1;
        } else if pi < pat.len() && pat[pi] == b'*' {
            star_p = Some(pi);
            pi += 1;
            star_t = ti;
        } else if let Some(sp) = star_p {
            pi = sp + 1;
            star_t += 1;
            ti = star_t;
        } else {
            return false;
        }
    }
    while pi < pat.len() && pat[pi] == b'*' {
        pi += 1;
    }
    pi == pat.len()
}

fn compile_glob_bytes(raw_lower: &[u8], wrap_stars: bool) -> Vec<u8> {
    let mut out = Vec::with_capacity(raw_lower.len() + if wrap_stars { 2 } else { 0 });
    if wrap_stars {
        out.push(b'*');
    }
    for &b in raw_lower {
        if b == b'*' && out.last() == Some(&b'*') {
            continue;
        }
        out.push(b);
    }
    if wrap_stars && out.last() != Some(&b'*') {
        out.push(b'*');
    }
    out
}

struct CompiledToken {
    lower: Vec<u8>,
    has_wildcard: bool,
    has_sep: bool,
    glob_full: Vec<u8>,
    glob_substr: Vec<u8>,
    parent_tail: Vec<u8>,
    leaf_prefix: Vec<u8>,
    finder: Option<memmem::Finder<'static>>,
    trailing_sep: bool,
    trimmed_no_trail: Vec<u8>,
}

impl CompiledToken {
    fn new(raw_lower: Vec<u8>, sep: &[u8]) -> Self {
        let has_wildcard = raw_lower.contains(&b'*') || raw_lower.contains(&b'?');
        let sep_pos = if sep.is_empty() {
            None
        } else {
            raw_lower.windows(sep.len()).rposition(|w| w == sep)
        };
        let has_sep = sep_pos.is_some();
        let trailing_sep = !sep.is_empty() && raw_lower.ends_with(sep);
        let mut trimmed_no_trail = raw_lower.clone();
        while !sep.is_empty() && trimmed_no_trail.ends_with(sep) {
            let new_len = trimmed_no_trail.len() - sep.len();
            trimmed_no_trail.truncate(new_len);
        }
        let (glob_full, glob_substr) = if has_wildcard {
            (
                compile_glob_bytes(&raw_lower, false),
                compile_glob_bytes(&raw_lower, true),
            )
        } else {
            (Vec::new(), Vec::new())
        };
        let (parent_tail, leaf_prefix) = if !has_wildcard {
            if let Some(pos) = sep_pos {
                (raw_lower[..pos].to_vec(), raw_lower[pos + sep.len()..].to_vec())
            } else {
                (Vec::new(), Vec::new())
            }
        } else {
            (Vec::new(), Vec::new())
        };
        let finder = if !has_wildcard && !raw_lower.is_empty() {
            Some(memmem::Finder::new(&raw_lower).into_owned())
        } else {
            None
        };
        Self {
            lower: raw_lower,
            has_wildcard,
            has_sep,
            glob_full,
            glob_substr,
            parent_tail,
            leaf_prefix,
            finder,
            trailing_sep,
            trimmed_no_trail,
        }
    }

    #[inline]
    fn matches_slice(&self, hay: &[u8]) -> bool {
        if self.has_wildcard {
            glob_match_bytes(&self.glob_substr, hay)
        } else if let Some(ref f) = self.finder {
            f.find(hay).is_some()
        } else {
            true
        }
    }

    #[inline]
    fn matches_exact(&self, hay: &[u8]) -> bool {
        if self.has_wildcard {
            glob_match_bytes(&self.glob_full, hay)
        } else {
            hay == self.lower.as_slice()
        }
    }
}

struct CompiledSearchQuery {
    sep: Vec<u8>,
    scope_lower: Vec<u8>,
    tokens: Vec<CompiledToken>,
    kind_mask: u8,
    bbox_q: Option<(u16, u16, u16, u16)>,
    keep_cap: usize,
    max_per_parent_desc: usize,
    collect_modules: bool,
}

#[derive(Clone)]
struct CellSearchHit {
    score: u16,
    parent: String,
    leaf: String,
    xq: u16,
    yq: u16,
    kind: u8,
}

#[derive(Clone)]
struct ModuleAgg {
    score: u16,
    cell_count: u64,
    min_xq: u16,
    min_yq: u16,
    max_xq: u16,
    max_yq: u16,
}

struct BlockScanAccum {
    hits: Vec<CellSearchHit>,
    modules: FxHashMap<String, ModuleAgg>,
    total_matches: u64,
    high_tier_matches: u64,
    failed_blocks: usize,
    min_kept_score: u16,
}

impl BlockScanAccum {
    fn new(keep_cap: usize) -> Self {
        Self {
            hits: Vec::with_capacity(keep_cap.min(256)),
            modules: FxHashMap::default(),
            total_matches: 0,
            high_tier_matches: 0,
            failed_blocks: 0,
            min_kept_score: 0,
        }
    }

    #[inline]
    fn push_hit(
        &mut self,
        score: u16,
        parent: &[u8],
        leaf: &[u8],
        xq: u16,
        yq: u16,
        kind: u8,
        keep_cap: usize,
    ) {
        if self.hits.len() >= keep_cap && score < self.min_kept_score {
            return;
        }
        self.hits.push(CellSearchHit {
            score,
            parent: String::from_utf8_lossy(parent).into_owned(),
            leaf: String::from_utf8_lossy(leaf).into_owned(),
            xq,
            yq,
            kind,
        });
        if self.hits.len() >= keep_cap * 2 {
            self.compact(keep_cap);
        }
    }

    fn sort_hits(&mut self) {
        self.hits.sort_unstable_by(|a, b| {
            b.score
                .cmp(&a.score)
                .then_with(|| (a.parent.len() + a.leaf.len()).cmp(&(b.parent.len() + b.leaf.len())))
                .then_with(|| a.parent.cmp(&b.parent))
                .then_with(|| a.leaf.cmp(&b.leaf))
        });
    }

    fn compact(&mut self, keep_cap: usize) {
        if self.hits.len() <= keep_cap {
            return;
        }
        self.sort_hits();
        self.hits.truncate(keep_cap);
        if let Some(last) = self.hits.last() {
            self.min_kept_score = last.score;
        }
    }

    fn finalize(&mut self, limit: usize) {
        self.sort_hits();
        self.hits.truncate(limit);
    }

    fn record_module(
        &mut self,
        mod_path: &[u8],
        score: u16,
        cell_count: u64,
        min_xq: u16,
        min_yq: u16,
        max_xq: u16,
        max_yq: u16,
    ) {
        if mod_path.is_empty() || cell_count == 0 {
            return;
        }
        let key = String::from_utf8_lossy(mod_path);
        if let Some(existing) = self.modules.get_mut(key.as_ref()) {
            existing.cell_count += cell_count;
            if score > existing.score {
                existing.score = score;
            }
            if min_xq < existing.min_xq { existing.min_xq = min_xq; }
            if min_yq < existing.min_yq { existing.min_yq = min_yq; }
            if max_xq > existing.max_xq { existing.max_xq = max_xq; }
            if max_yq > existing.max_yq { existing.max_yq = max_yq; }
        } else if self.modules.len() < MAX_MODULE_GROUPS_PER_BATCH {
            self.modules.insert(
                key.into_owned(),
                ModuleAgg {
                    score,
                    cell_count,
                    min_xq,
                    min_yq,
                    max_xq,
                    max_yq,
                },
            );
        }
    }

    fn merge_from(&mut self, other: BlockScanAccum, keep_cap: usize) {
        self.total_matches += other.total_matches;
        self.high_tier_matches += other.high_tier_matches;
        self.failed_blocks += other.failed_blocks;
        self.hits.extend(other.hits);
        if self.hits.len() >= keep_cap * 2 {
            self.compact(keep_cap);
        }
        for (path, agg) in other.modules {
            if let Some(ex) = self.modules.get_mut(&path) {
                ex.cell_count += agg.cell_count;
                if agg.score > ex.score { ex.score = agg.score; }
                if agg.min_xq < ex.min_xq { ex.min_xq = agg.min_xq; }
                if agg.min_yq < ex.min_yq { ex.min_yq = agg.min_yq; }
                if agg.max_xq > ex.max_xq { ex.max_xq = agg.max_xq; }
                if agg.max_yq > ex.max_yq { ex.max_yq = agg.max_yq; }
            } else if self.modules.len() < MAX_MODULE_GROUPS_PER_BATCH {
                self.modules.insert(path, agg);
            }
        }
    }
}

/// Find matching module prefix(es) inside `p_raw` / `p_lower` for deep hierarchy aggregation.
fn collect_matching_module_prefixes(
    p_raw: &[u8],
    p_lower: &[u8],
    q: &CompiledSearchQuery,
    out: &mut Vec<(usize, u16)>, // (byte_end_in_p_raw, score)
) {
    out.clear();
    if p_lower.is_empty() || q.tokens.is_empty() {
        return;
    }
    let sep = q.sep.as_slice();
    let sep_len = sep.len();
    if sep_len == 0 {
        return;
    }
    if q.tokens.len() == 1 {
        let tok = &q.tokens[0];
        if !tok.has_wildcard && !tok.has_sep {
            // Walk hierarchy segments: record each prefix whose terminal segment matches `tok.lower`.
            let mut seg_start = 0usize;
            while seg_start <= p_lower.len() {
                let rel_end = p_lower[seg_start..]
                    .windows(sep_len)
                    .position(|w| w == sep)
                    .unwrap_or(p_lower.len() - seg_start);
                let seg_end = seg_start + rel_end;
                let seg = &p_lower[seg_start..seg_end];
                if !seg.is_empty() {
                    let sc = if seg == tok.lower.as_slice() {
                        400u16
                    } else if seg.starts_with(tok.lower.as_slice()) {
                        300u16
                    } else if tok.matches_slice(seg) {
                        200u16
                    } else {
                        0u16
                    };
                    if sc > 0 && seg_end <= p_raw.len() {
                        out.push((seg_end, sc));
                    }
                }
                if seg_end + sep_len > p_lower.len() {
                    break;
                }
                seg_start = seg_end + sep_len;
            }
            return;
        }
        if !tok.has_wildcard && tok.has_sep {
            let needle = if tok.trimmed_no_trail.is_empty() {
                tok.lower.as_slice()
            } else {
                tok.trimmed_no_trail.as_slice()
            };
            if needle.is_empty() {
                return;
            }
            if let Some(pos) = memmem::find(p_lower, needle) {
                let after = pos + needle.len();
                let end = if after >= p_lower.len() {
                    p_lower.len()
                } else if p_lower[after..].starts_with(sep) {
                    after
                } else {
                    p_lower[after..]
                        .windows(sep_len)
                        .position(|w| w == sep)
                        .map(|r| after + r)
                        .unwrap_or(p_lower.len())
                };
                if end > 0 && end <= p_raw.len() {
                    let prefix = &p_lower[..end];
                    let sc = if prefix == needle {
                        450u16
                    } else if pos >= sep_len && &p_lower[pos - sep_len..pos] == sep && after == end {
                        400u16
                    } else {
                        260u16
                    };
                    out.push((end, sc));
                }
            }
            return;
        }
    }

    // Wildcard or multi-token: find shortest hierarchy prefix where ALL tokens match.
    let mut seg_start = 0usize;
    while seg_start <= p_lower.len() {
        let rel_end = p_lower[seg_start..]
            .windows(sep_len)
            .position(|w| w == sep)
            .unwrap_or(p_lower.len() - seg_start);
        let seg_end = seg_start + rel_end;
        let pref = &p_lower[..seg_end];
        if !pref.is_empty() && q.tokens.iter().all(|t| t.matches_slice(pref)) {
            let exact_last = q.tokens.len() == 1 && q.tokens[0].matches_exact(&p_lower[seg_start..seg_end]);
            let sc = if exact_last { 380u16 } else { 240u16 };
            if seg_end <= p_raw.len() {
                out.push((seg_end, sc));
            }
            break;
        }
        if seg_end + sep_len > p_lower.len() {
            break;
        }
        seg_start = seg_end + sep_len;
    }
}

fn scan_single_cell_name_block(
    compressed: &[u8],
    q: &CompiledSearchQuery,
    acc: &mut BlockScanAccum,
    raw_buf: &mut Vec<u8>,
    parent_raw: &mut Vec<u8>,
    parent_lower: &mut Vec<u8>,
    leaf_raw: &mut Vec<u8>,
    leaf_lower: &mut Vec<u8>,
    full_lower: &mut Vec<u8>,
    mod_prefixes: &mut Vec<(usize, u16)>,
) {
    raw_buf.clear();
    {
        let mut dec = ZlibDecoder::new(compressed);
        let mut chunk = [0u8; 32_768];
        loop {
            match dec.read(&mut chunk) {
                Ok(0) => break,
                Ok(n) => {
                    if raw_buf.len() + n > MAX_CELL_NAME_BLOCK_RAW_BYTES {
                        acc.failed_blocks += 1;
                        return;
                    }
                    raw_buf.extend_from_slice(&chunk[..n]);
                }
                Err(_) => {
                    acc.failed_blocks += 1;
                    return;
                }
            }
        }
    }

    let raw = raw_buf.as_slice();
    if raw.len() < 12 {
        acc.failed_blocks += 1;
        return;
    }
    let n_cells = u32::from_le_bytes([raw[0], raw[1], raw[2], raw[3]]) as usize;
    let n_parents = u32::from_le_bytes([raw[4], raw[5], raw[6], raw[7]]) as usize;
    if n_cells == 0 || n_parents == 0 {
        return;
    }

    // Pass 1: Locate parent buffer end, counts table, leaf buffer, xs, ys, kinds.
    let mut off = 12usize;
    let parents_start = off;
    for _ in 0..n_parents {
        if off + 4 > raw.len() {
            acc.failed_blocks += 1;
            return;
        }
        let suf_len = u16::from_le_bytes([raw[off + 2], raw[off + 3]]) as usize;
        off += 4 + suf_len;
        if off > raw.len() {
            acc.failed_blocks += 1;
            return;
        }
    }
    let counts_off = off;
    let counts_bytes = match n_parents.checked_mul(4) {
        Some(v) => v,
        None => {
            acc.failed_blocks += 1;
            return;
        }
    };
    let leaves_start = counts_off + counts_bytes;
    let xy_bytes = match n_cells.checked_mul(4) {
        Some(v) => v,
        None => {
            acc.failed_blocks += 1;
            return;
        }
    };
    let kind_bytes = (n_cells + 3) >> 2;
    let tail_bytes = xy_bytes + kind_bytes;
    if leaves_start + tail_bytes > raw.len() {
        acc.failed_blocks += 1;
        return;
    }
    let xs_off = raw.len() - tail_bytes;
    let ys_off = xs_off + n_cells * 2;
    let kinds_off = ys_off + n_cells * 2;
    if leaves_start > xs_off {
        acc.failed_blocks += 1;
        return;
    }

    let sep = q.sep.as_slice();
    let sep_len = sep.len();
    let scope_lower = q.scope_lower.as_slice();
    let has_scope = !scope_lower.is_empty();
    let want_mask = q.kind_mask;
    let bbox_q = q.bbox_q;
    let n_tokens = q.tokens.len();

    let mut p_off = parents_start;
    let mut l_off = leaves_start;
    let mut cell_idx = 0usize;
    parent_raw.clear();

    for pi in 0..n_parents {
        let lcp_p = u16::from_le_bytes([raw[p_off], raw[p_off + 1]]) as usize;
        let suf_p = u16::from_le_bytes([raw[p_off + 2], raw[p_off + 3]]) as usize;
        p_off += 4;
        if lcp_p > parent_raw.len() {
            acc.failed_blocks += 1;
            return;
        }
        parent_raw.truncate(lcp_p);
        parent_raw.extend_from_slice(&raw[p_off..p_off + suf_p]);
        p_off += suf_p;

        let c_base = counts_off + pi * 4;
        let cnt = u32::from_le_bytes([raw[c_base], raw[c_base + 1], raw[c_base + 2], raw[c_base + 3]]) as usize;
        if cell_idx + cnt > n_cells {
            acc.failed_blocks += 1;
            return;
        }
        if cnt == 0 {
            continue;
        }

        copy_lower_ascii(parent_raw, parent_lower);

        // Scope prefix check: skip entire parent run in O(1) without decoding leaves!
        if has_scope {
            let ok = parent_lower.as_slice() == scope_lower
                || (parent_lower.len() > scope_lower.len() + sep_len
                    && parent_lower.starts_with(scope_lower)
                    && &parent_lower[scope_lower.len()..scope_lower.len() + sep_len] == sep);
            if !ok {
                for _ in 0..cnt {
                    if l_off + 3 > xs_off {
                        acc.failed_blocks += 1;
                        return;
                    }
                    let sl = u16::from_le_bytes([raw[l_off + 1], raw[l_off + 2]]) as usize;
                    l_off += 3 + sl;
                }
                cell_idx += cnt;
                continue;
            }
        }

        // Mode 0: Match-all (empty query or `*`)
        if n_tokens == 0 {
            leaf_raw.clear();
            for j in 0..cnt {
                if l_off + 3 > xs_off {
                    acc.failed_blocks += 1;
                    return;
                }
                let lcp_l = raw[l_off] as usize;
                let sl = u16::from_le_bytes([raw[l_off + 1], raw[l_off + 2]]) as usize;
                l_off += 3;
                if lcp_l > leaf_raw.len() || l_off + sl > xs_off {
                    acc.failed_blocks += 1;
                    return;
                }
                leaf_raw.truncate(lcp_l);
                leaf_raw.extend_from_slice(&raw[l_off..l_off + sl]);
                l_off += sl;

                let ci = cell_idx + j;
                let kv = (raw[kinds_off + (ci >> 2)] >> ((ci & 3) * 2)) & 3;
                if ((want_mask >> kv) & 1) == 0 {
                    continue;
                }
                let xq = u16::from_le_bytes([raw[xs_off + ci * 2], raw[xs_off + ci * 2 + 1]]);
                let yq = u16::from_le_bytes([raw[ys_off + ci * 2], raw[ys_off + ci * 2 + 1]]);
                if let Some((bx0, by0, bx1, by1)) = bbox_q {
                    if xq < bx0 || xq > bx1 || yq < by0 || yq > by1 {
                        continue;
                    }
                }
                acc.total_matches += 1;
                acc.push_hit(100, parent_raw, leaf_raw, xq, yq, kv, q.keep_cap);
            }
            cell_idx += cnt;
            continue;
        }

        // Mode 1: Single plain keyword (no sep, no wildcard) — 90% of queries!
        if n_tokens == 1 && !q.tokens[0].has_wildcard && !q.tokens[0].has_sep {
            let tok = &q.tokens[0];
            let p_matches = tok.matches_slice(parent_lower);
            let p_seg_exact = if p_matches {
                parent_lower.as_slice() == tok.lower.as_slice()
                    || (parent_lower.len() > tok.lower.len() + sep_len
                        && parent_lower.ends_with(tok.lower.as_slice())
                        && &parent_lower[parent_lower.len() - tok.lower.len() - sep_len..parent_lower.len() - tok.lower.len()] == sep)
            } else {
                false
            };
            if p_matches && q.collect_modules {
                collect_matching_module_prefixes(parent_raw, parent_lower, q, mod_prefixes);
            } else {
                mod_prefixes.clear();
            }
            let mut mod_cnt = 0u64;
            let mut mod_min_x = u16::MAX;
            let mut mod_min_y = u16::MAX;
            let mut mod_max_x = 0u16;
            let mut mod_max_y = 0u16;
            let mut parent_desc_emitted = 0usize;
            let p_only_score: u16 = if p_seg_exact { 150 } else { 100 };

            leaf_raw.clear();
            for j in 0..cnt {
                if l_off + 3 > xs_off {
                    acc.failed_blocks += 1;
                    return;
                }
                let lcp_l = raw[l_off] as usize;
                let sl = u16::from_le_bytes([raw[l_off + 1], raw[l_off + 2]]) as usize;
                l_off += 3;
                if lcp_l > leaf_raw.len() || l_off + sl > xs_off {
                    acc.failed_blocks += 1;
                    return;
                }
                leaf_raw.truncate(lcp_l);
                leaf_raw.extend_from_slice(&raw[l_off..l_off + sl]);
                l_off += sl;

                let ci = cell_idx + j;
                let kv = (raw[kinds_off + (ci >> 2)] >> ((ci & 3) * 2)) & 3;
                if ((want_mask >> kv) & 1) == 0 {
                    continue;
                }
                let xq = u16::from_le_bytes([raw[xs_off + ci * 2], raw[xs_off + ci * 2 + 1]]);
                let yq = u16::from_le_bytes([raw[ys_off + ci * 2], raw[ys_off + ci * 2 + 1]]);
                if let Some((bx0, by0, bx1, by1)) = bbox_q {
                    if xq < bx0 || xq > bx1 || yq < by0 || yq > by1 {
                        continue;
                    }
                }

                if p_matches {
                    mod_cnt += 1;
                    if xq < mod_min_x { mod_min_x = xq; }
                    if yq < mod_min_y { mod_min_y = yq; }
                    if xq > mod_max_x { mod_max_x = xq; }
                    if yq > mod_max_y { mod_max_y = yq; }
                }

                copy_lower_ascii(leaf_raw, leaf_lower);
                let leaf_score: u16 = if tok.matches_slice(leaf_lower) {
                    if leaf_lower.as_slice() == tok.lower.as_slice() {
                        if parent_lower.is_empty() { 500 } else { 400 }
                    } else if leaf_lower.starts_with(tok.lower.as_slice()) {
                        300
                    } else {
                        200
                    }
                } else {
                    0
                };

                if leaf_score > 0 {
                    acc.total_matches += 1;
                    if leaf_score >= 400 {
                        acc.high_tier_matches += 1;
                    }
                    acc.push_hit(leaf_score, parent_raw, leaf_raw, xq, yq, kv, q.keep_cap);
                } else if p_matches {
                    acc.total_matches += 1;
                    if q.max_per_parent_desc == 0 || parent_desc_emitted < q.max_per_parent_desc {
                        parent_desc_emitted += 1;
                        acc.push_hit(p_only_score, parent_raw, leaf_raw, xq, yq, kv, q.keep_cap);
                    }
                }
            }
            if mod_cnt > 0 && !mod_prefixes.is_empty() {
                for &(end_pos, sc) in mod_prefixes.iter() {
                    acc.record_module(&parent_raw[..end_pos], sc, mod_cnt, mod_min_x, mod_min_y, mod_max_x, mod_max_y);
                }
            }
            cell_idx += cnt;
            continue;
        }

        // Mode 2: Single plain path with separator (e.g. `u_alu/u_pipe/reg_0` or `u_alu/`)
        if n_tokens == 1 && !q.tokens[0].has_wildcard && q.tokens[0].has_sep {
            let tok = &q.tokens[0];
            let p_matches = tok.matches_slice(parent_lower);
            let p_tail_match = !parent_lower.is_empty()
                && (tok.parent_tail.is_empty() || parent_lower.ends_with(tok.parent_tail.as_slice()));

            if !p_matches && !p_tail_match {
                // O(1) parent skip without copying/lowercasing leaves!
                for _ in 0..cnt {
                    if l_off + 3 > xs_off {
                        acc.failed_blocks += 1;
                        return;
                    }
                    let sl = u16::from_le_bytes([raw[l_off + 1], raw[l_off + 2]]) as usize;
                    l_off += 3 + sl;
                }
                cell_idx += cnt;
                continue;
            }

            if (p_matches || (tok.trailing_sep && p_tail_match)) && q.collect_modules {
                collect_matching_module_prefixes(parent_raw, parent_lower, q, mod_prefixes);
            } else {
                mod_prefixes.clear();
            }
            let mut mod_cnt = 0u64;
            let mut mod_min_x = u16::MAX;
            let mut mod_min_y = u16::MAX;
            let mut mod_max_x = 0u16;
            let mut mod_max_y = 0u16;
            let mut parent_desc_emitted = 0usize;
            let exact_parent_tail_boundary = p_tail_match
                && (parent_lower.as_slice() == tok.parent_tail.as_slice()
                    || (parent_lower.len() > tok.parent_tail.len() + sep_len
                        && &parent_lower[parent_lower.len() - tok.parent_tail.len() - sep_len..parent_lower.len() - tok.parent_tail.len()] == sep));

            leaf_raw.clear();
            for j in 0..cnt {
                if l_off + 3 > xs_off {
                    acc.failed_blocks += 1;
                    return;
                }
                let lcp_l = raw[l_off] as usize;
                let sl = u16::from_le_bytes([raw[l_off + 1], raw[l_off + 2]]) as usize;
                l_off += 3;
                if lcp_l > leaf_raw.len() || l_off + sl > xs_off {
                    acc.failed_blocks += 1;
                    return;
                }
                leaf_raw.truncate(lcp_l);
                leaf_raw.extend_from_slice(&raw[l_off..l_off + sl]);
                l_off += sl;

                let ci = cell_idx + j;
                let kv = (raw[kinds_off + (ci >> 2)] >> ((ci & 3) * 2)) & 3;
                if ((want_mask >> kv) & 1) == 0 {
                    continue;
                }
                let xq = u16::from_le_bytes([raw[xs_off + ci * 2], raw[xs_off + ci * 2 + 1]]);
                let yq = u16::from_le_bytes([raw[ys_off + ci * 2], raw[ys_off + ci * 2 + 1]]);
                if let Some((bx0, by0, bx1, by1)) = bbox_q {
                    if xq < bx0 || xq > bx1 || yq < by0 || yq > by1 {
                        continue;
                    }
                }

                if p_matches || (tok.trailing_sep && p_tail_match) {
                    mod_cnt += 1;
                    if xq < mod_min_x { mod_min_x = xq; }
                    if yq < mod_min_y { mod_min_y = yq; }
                    if xq > mod_max_x { mod_max_x = xq; }
                    if yq > mod_max_y { mod_max_y = yq; }
                }

                let mut score = 0u16;
                if p_tail_match {
                    if tok.leaf_prefix.is_empty() {
                        // Trailing separator (e.g. `u_alu/`): direct child match
                        score = if exact_parent_tail_boundary { 260 } else { 220 };
                    } else {
                        copy_lower_ascii(leaf_raw, leaf_lower);
                        if leaf_lower.starts_with(tok.leaf_prefix.as_slice()) {
                            if leaf_lower.as_slice() == tok.leaf_prefix.as_slice() {
                                if parent_lower.as_slice() == tok.parent_tail.as_slice() {
                                    score = 500;
                                } else if exact_parent_tail_boundary {
                                    score = 450;
                                } else {
                                    score = 380;
                                }
                            } else {
                                score = if exact_parent_tail_boundary { 350 } else { 300 };
                            }
                        }
                    }
                }

                if score > 0 {
                    acc.total_matches += 1;
                    if score >= 450 {
                        acc.high_tier_matches += 1;
                    }
                    acc.push_hit(score, parent_raw, leaf_raw, xq, yq, kv, q.keep_cap);
                } else if p_matches {
                    acc.total_matches += 1;
                    if q.max_per_parent_desc == 0 || tok.trailing_sep || parent_desc_emitted < q.max_per_parent_desc {
                        parent_desc_emitted += 1;
                        acc.push_hit(140, parent_raw, leaf_raw, xq, yq, kv, q.keep_cap);
                    }
                }
            }
            if mod_cnt > 0 && !mod_prefixes.is_empty() {
                for &(end_pos, sc) in mod_prefixes.iter() {
                    acc.record_module(&parent_raw[..end_pos], sc, mod_cnt, mod_min_x, mod_min_y, mod_max_x, mod_max_y);
                }
            }
            cell_idx += cnt;
            continue;
        }

        // Mode 3: Wildcard OR Multi-Token AND query
        let all_parent_match = q.tokens.iter().all(|t| t.matches_slice(parent_lower));
        if all_parent_match && q.collect_modules {
            collect_matching_module_prefixes(parent_raw, parent_lower, q, mod_prefixes);
        } else {
            mod_prefixes.clear();
        }
        // Track which tokens are still unsatisfied by parent_lower alone
        let mut unmet_mask: u64 = 0;
        let use_bitmask = n_tokens <= 64;
        let mut parent_sat_vec: Vec<bool> = Vec::new();
        if use_bitmask {
            for (ti, tok) in q.tokens.iter().enumerate() {
                if !tok.matches_slice(parent_lower) {
                    unmet_mask |= 1u64 << ti;
                }
            }
        } else {
            parent_sat_vec = q.tokens.iter().map(|tok| tok.matches_slice(parent_lower)).collect();
        }
        full_lower.clear();
        if !parent_lower.is_empty() {
            full_lower.extend_from_slice(parent_lower);
            full_lower.extend_from_slice(sep);
        }
        let full_base_len = full_lower.len();

        let mut mod_cnt = 0u64;
        let mut mod_min_x = u16::MAX;
        let mut mod_min_y = u16::MAX;
        let mut mod_max_x = 0u16;
        let mut mod_max_y = 0u16;
        let mut parent_desc_emitted = 0usize;

        leaf_raw.clear();
        for j in 0..cnt {
            if l_off + 3 > xs_off {
                acc.failed_blocks += 1;
                return;
            }
            let lcp_l = raw[l_off] as usize;
            let sl = u16::from_le_bytes([raw[l_off + 1], raw[l_off + 2]]) as usize;
            l_off += 3;
            if lcp_l > leaf_raw.len() || l_off + sl > xs_off {
                acc.failed_blocks += 1;
                return;
            }
            leaf_raw.truncate(lcp_l);
            leaf_raw.extend_from_slice(&raw[l_off..l_off + sl]);
            l_off += sl;

            let ci = cell_idx + j;
            let kv = (raw[kinds_off + (ci >> 2)] >> ((ci & 3) * 2)) & 3;
            if ((want_mask >> kv) & 1) == 0 {
                continue;
            }
            let xq = u16::from_le_bytes([raw[xs_off + ci * 2], raw[xs_off + ci * 2 + 1]]);
            let yq = u16::from_le_bytes([raw[ys_off + ci * 2], raw[ys_off + ci * 2 + 1]]);
            if let Some((bx0, by0, bx1, by1)) = bbox_q {
                if xq < bx0 || xq > bx1 || yq < by0 || yq > by1 {
                    continue;
                }
            }

            if all_parent_match {
                mod_cnt += 1;
                if xq < mod_min_x { mod_min_x = xq; }
                if yq < mod_min_y { mod_min_y = yq; }
                if xq > mod_max_x { mod_max_x = xq; }
                if yq > mod_max_y { mod_max_y = yq; }
            }

            copy_lower_ascii(leaf_raw, leaf_lower);
            full_lower.truncate(full_base_len);
            full_lower.extend_from_slice(leaf_lower);

            let mut matched = true;
            let mut leaf_direct_score = 0u16;
            if n_tokens == 1 {
                let tok = &q.tokens[0];
                if tok.matches_exact(full_lower) {
                    leaf_direct_score = 480;
                } else if tok.matches_exact(leaf_lower) {
                    leaf_direct_score = 400;
                } else if tok.matches_slice(leaf_lower) {
                    leaf_direct_score = 260;
                } else if all_parent_match {
                    leaf_direct_score = 0;
                } else if tok.matches_slice(full_lower) {
                    leaf_direct_score = 220;
                } else {
                    matched = false;
                }
            } else {
                for (ti, tok) in q.tokens.iter().enumerate() {
                    let parent_sat = if use_bitmask {
                        ((unmet_mask >> ti) & 1) == 0
                    } else {
                        parent_sat_vec[ti]
                    };
                    if !parent_sat {
                        let ok = if !tok.has_sep && !tok.has_wildcard {
                            tok.matches_slice(leaf_lower)
                        } else {
                            tok.matches_slice(leaf_lower) || tok.matches_slice(full_lower)
                        };
                        if !ok {
                            matched = false;
                            break;
                        }
                        if tok.matches_exact(leaf_lower) {
                            leaf_direct_score = leaf_direct_score.max(400);
                        } else if !tok.has_wildcard && leaf_lower.starts_with(tok.lower.as_slice()) {
                            leaf_direct_score = leaf_direct_score.max(320);
                        } else {
                            leaf_direct_score = leaf_direct_score.max(240);
                        }
                    } else if tok.matches_exact(leaf_lower) {
                        leaf_direct_score = leaf_direct_score.max(360);
                    } else if tok.matches_slice(leaf_lower) {
                        leaf_direct_score = leaf_direct_score.max(240);
                    }
                }
            }

            if !matched {
                continue;
            }
            acc.total_matches += 1;
            if leaf_direct_score > 0 {
                if leaf_direct_score >= 400 {
                    acc.high_tier_matches += 1;
                }
                acc.push_hit(leaf_direct_score, parent_raw, leaf_raw, xq, yq, kv, q.keep_cap);
            } else if q.max_per_parent_desc == 0 || parent_desc_emitted < q.max_per_parent_desc {
                parent_desc_emitted += 1;
                acc.push_hit(120, parent_raw, leaf_raw, xq, yq, kv, q.keep_cap);
            }
        }
        if mod_cnt > 0 && !mod_prefixes.is_empty() {
            for &(end_pos, sc) in mod_prefixes.iter() {
                acc.record_module(&parent_raw[..end_pos], sc, mod_cnt, mod_min_x, mod_min_y, mod_max_x, mod_max_y);
            }
        }
        cell_idx += cnt;
    }
}

#[pyfunction]
#[pyo3(signature = (blocks, query, hier_sep, scope_prefix, kind_mask, bbox_q, limit, max_per_parent_desc, collect_modules, num_threads))]
pub fn search_cell_name_blocks_rs<'py>(
    py: Python<'py>,
    blocks: Vec<Vec<u8>>,
    query: &str,
    hier_sep: &str,
    scope_prefix: &str,
    kind_mask: u8,
    bbox_q: Option<(u16, u16, u16, u16)>,
    limit: usize,
    max_per_parent_desc: usize,
    collect_modules: bool,
    num_threads: usize,
) -> PyResult<Py<PyDict>> {
    let eff_limit = limit.clamp(1, 2000);
    let keep_cap = (eff_limit * 2).max(200).min(2000);
    let sep_bytes = if hier_sep.is_empty() { b"/".to_vec() } else { hier_sep.as_bytes().to_vec() };
    let scope_clean = scope_prefix.trim().replace('\\', "");
    let scope_trimmed = scope_clean.trim_matches(|c| hier_sep.contains(c));
    let scope_lower = scope_trimmed.to_ascii_lowercase().into_bytes();

    let clean_q = query.trim().replace('\\', "");
    let mut tokens: Vec<CompiledToken> = Vec::new();
    for part in clean_q.split_ascii_whitespace() {
        let mut p = part;
        if !hier_sep.is_empty() {
            while let Some(stripped) = p.strip_prefix(hier_sep) {
                p = stripped;
            }
        }
        if p.is_empty() || p == "*" {
            continue;
        }
        tokens.push(CompiledToken::new(p.to_ascii_lowercase().into_bytes(), &sep_bytes));
    }

    let compiled = CompiledSearchQuery {
        sep: sep_bytes,
        scope_lower,
        tokens,
        kind_mask: kind_mask & 7,
        bbox_q,
        keep_cap,
        max_per_parent_desc,
        collect_modules,
    };

    let merged = py.allow_threads(|| -> Result<BlockScanAccum, String> {
        let eff_threads = num_threads.clamp(1, 8);
        if eff_threads <= 1 || blocks.len() <= 2 {
            let mut acc = BlockScanAccum::new(compiled.keep_cap);
            let mut raw_buf = Vec::with_capacity(256 * 1024);
            let mut parent_raw = Vec::with_capacity(256);
            let mut parent_lower = Vec::with_capacity(256);
            let mut leaf_raw = Vec::with_capacity(256);
            let mut leaf_lower = Vec::with_capacity(256);
            let mut full_lower = Vec::with_capacity(512);
            let mut mod_prefixes = Vec::with_capacity(8);
            for blk in &blocks {
                scan_single_cell_name_block(
                    blk,
                    &compiled,
                    &mut acc,
                    &mut raw_buf,
                    &mut parent_raw,
                    &mut parent_lower,
                    &mut leaf_raw,
                    &mut leaf_lower,
                    &mut full_lower,
                    &mut mod_prefixes,
                );
            }
            acc.finalize(eff_limit);
            return Ok(acc);
        }

        let pool = build_pool(eff_threads)?;
        let chunk_sz = (blocks.len() + eff_threads - 1) / eff_threads;
        let partials: Vec<BlockScanAccum> = pool.install(|| {
            blocks
                .par_chunks(chunk_sz.max(1))
                .map(|slice| {
                    let mut acc = BlockScanAccum::new(compiled.keep_cap);
                    let mut raw_buf = Vec::with_capacity(256 * 1024);
                    let mut parent_raw = Vec::with_capacity(256);
                    let mut parent_lower = Vec::with_capacity(256);
                    let mut leaf_raw = Vec::with_capacity(256);
                    let mut leaf_lower = Vec::with_capacity(256);
                    let mut full_lower = Vec::with_capacity(512);
                    let mut mod_prefixes = Vec::with_capacity(8);
                    for blk in slice {
                        scan_single_cell_name_block(
                            blk,
                            &compiled,
                            &mut acc,
                            &mut raw_buf,
                            &mut parent_raw,
                            &mut parent_lower,
                            &mut leaf_raw,
                            &mut leaf_lower,
                            &mut full_lower,
                            &mut mod_prefixes,
                        );
                    }
                    acc.compact(compiled.keep_cap);
                    acc
                })
                .collect()
        });
        let mut total = BlockScanAccum::new(compiled.keep_cap);
        for p in partials {
            total.merge_from(p, compiled.keep_cap);
        }
        total.finalize(eff_limit);
        Ok(total)
    }).map_err(PyValueError::new_err)?;

    let out = PyDict::new(py);
    let items_list = PyList::empty(py);
    for h in &merged.hits {
        items_list.append((h.score, h.parent.as_str(), h.leaf.as_str(), h.xq, h.yq, h.kind))?;
    }
    let mut mod_vec: Vec<(String, ModuleAgg)> = merged.modules.into_iter().collect();
    mod_vec.sort_unstable_by(|a, b| {
        b.1.score
            .cmp(&a.1.score)
            .then_with(|| b.1.cell_count.cmp(&a.1.cell_count))
            .then_with(|| a.0.len().cmp(&b.0.len()))
            .then_with(|| a.0.cmp(&b.0))
    });
    mod_vec.truncate(64);
    let mods_list = PyList::empty(py);
    for (path, m) in mod_vec {
        mods_list.append((m.score, path, m.cell_count, m.min_xq, m.min_yq, m.max_xq, m.max_yq))?;
    }

    out.set_item("items", items_list)?;
    out.set_item("modules", mods_list)?;
    out.set_item("total_matches", merged.total_matches)?;
    out.set_item("high_tier_matches", merged.high_tier_matches)?;
    out.set_item("failed_blocks", merged.failed_blocks)?;
    Ok(out.unbind())
}

// ── Compact Full-Depth Hierarchy Tree Codec (`HTR1` v1) for `DAFPNAME` ──────────────────────────

const HTR1_MAGIC: &[u8; 4] = b"HTR1";
const HTR1_VERSION: u32 = 1;
const MAX_HTR1_BODY_BYTES: usize = 3_670_016 - 16;

/// Build a compact zlib-compressed `HTR1` v1 full-depth hierarchy tree block from per-parent stats:
/// `(parent_path, cell_count, ff_count, lat_count, min_x_q, min_y_q, max_x_q, max_y_q)`.
///
/// Nodes are emitted in deterministic preorder DFS sorted by `(cell_count DESC, name UTF-8 ASC)`,
/// storing only short segment names (`\0`-joined) + columnar TypedArray-ready SoA columns.
/// Returns `Ok(Some((compressed_bytes, raw_len, node_count, max_depth)))` or `Ok(None)` if empty/too large.
pub(crate) fn encode_cell_name_hier_tree_pub(
    parent_stats: &[(String, u32, u32, u32, u16, u16, u16, u16)],
    sep: &str,
    compress_level: u32,
) -> Result<Option<(Vec<u8>, usize, usize, usize)>, String> {
    if parent_stats.is_empty() {
        return Ok(None);
    }
    let eff_sep = if sep.is_empty() { "/" } else { sep };

    struct TrieNode {
        name: String,
        cells: u32,
        ff: u32,
        lat: u32,
        x0: u16,
        y0: u16,
        x1: u16,
        y1: u16,
        children: Vec<usize>,
    }

    let mut nodes: Vec<TrieNode> = Vec::with_capacity(parent_stats.len().saturating_mul(2).min(262_144) + 1);
    nodes.push(TrieNode {
        name: String::new(),
        cells: 0,
        ff: 0,
        lat: 0,
        x0: u16::MAX,
        y0: u16::MAX,
        x1: 0,
        y1: 0,
        children: Vec::new(),
    });
    let mut child_lookup: FxHashMap<(usize, String), usize> = FxHashMap::default();
    child_lookup.reserve(parent_stats.len());
    let mut max_depth = 0usize;

    for (p_str, cnt, ff, lat, x0, y0, x1, y1) in parent_stats {
        if *cnt == 0 {
            continue;
        }
        let segs: Vec<&str> = if p_str.is_empty() {
            Vec::new()
        } else {
            p_str.split(eff_sep).filter(|s| !s.is_empty()).collect()
        };
        let is_top = segs.is_empty();
        if !is_top && segs.len() > max_depth {
            max_depth = segs.len();
        }
        let mut cur = 0usize;
        let iter_segs: Vec<&str> = if is_top { vec!["(top)"] } else { segs };
        for raw_seg in iter_segs {
            let clean_seg = if raw_seg.contains('\0') {
                raw_seg.replace('\0', "")
            } else {
                raw_seg.to_string()
            };
            if clean_seg.is_empty() {
                continue;
            }
            let next_id = if let Some(&existing) = child_lookup.get(&(cur, clean_seg.clone())) {
                existing
            } else {
                let nid = nodes.len();
                nodes.push(TrieNode {
                    name: clean_seg.clone(),
                    cells: 0,
                    ff: 0,
                    lat: 0,
                    x0: u16::MAX,
                    y0: u16::MAX,
                    x1: 0,
                    y1: 0,
                    children: Vec::new(),
                });
                nodes[cur].children.push(nid);
                child_lookup.insert((cur, clean_seg), nid);
                nid
            };
            let nd = &mut nodes[next_id];
            nd.cells = nd.cells.saturating_add(*cnt);
            nd.ff = nd.ff.saturating_add(*ff);
            nd.lat = nd.lat.saturating_add(*lat);
            if *x0 < nd.x0 { nd.x0 = *x0; }
            if *y0 < nd.y0 { nd.y0 = *y0; }
            if *x1 > nd.x1 { nd.x1 = *x1; }
            if *y1 > nd.y1 { nd.y1 = *y1; }
            cur = next_id;
        }
    }

    let n_total = nodes.len().saturating_sub(1);
    if n_total == 0 {
        return Ok(None);
    }

    // Sort sibling lists deterministically by (subtree_cells DESC, name UTF-8 ASC)
    let sort_keys: Vec<(u32, &[u8])> = nodes.iter().map(|nd| (nd.cells, nd.name.as_bytes())).collect();
    let mut children_sorted: Vec<Vec<usize>> = nodes
        .iter()
        .map(|nd| {
            let mut ch = nd.children.clone();
            if ch.len() > 1 {
                ch.sort_unstable_by(|&a, &b| {
                    sort_keys[b]
                        .0
                        .cmp(&sort_keys[a].0)
                        .then_with(|| sort_keys[a].1.cmp(sort_keys[b].1))
                });
            }
            ch
        })
        .collect();

    // Iterative preorder DFS emission
    let mut parent_ids: Vec<i32> = Vec::with_capacity(n_total);
    let mut cell_counts: Vec<u32> = Vec::with_capacity(n_total);
    let mut ff_counts: Vec<u32> = Vec::with_capacity(n_total);
    let mut lat_counts: Vec<u32> = Vec::with_capacity(n_total);
    let mut bx0: Vec<u16> = Vec::with_capacity(n_total);
    let mut by0: Vec<u16> = Vec::with_capacity(n_total);
    let mut bx1: Vec<u16> = Vec::with_capacity(n_total);
    let mut by1: Vec<u16> = Vec::with_capacity(n_total);
    let mut name_blob: Vec<u8> = Vec::with_capacity(n_total * 14);

    let mut stack: Vec<(usize, i32)> = Vec::with_capacity(64);
    for &root_cid in children_sorted[0].iter().rev() {
        stack.push((root_cid, -1i32));
    }
    while let Some((tid, out_parent)) = stack.pop() {
        let out_id = parent_ids.len() as i32;
        let nd = &nodes[tid];
        parent_ids.push(out_parent);
        cell_counts.push(nd.cells);
        ff_counts.push(nd.ff);
        lat_counts.push(nd.lat);
        let (rx0, ry0, rx1, ry1) = if nd.x0 <= nd.x1 && nd.y0 <= nd.y1 {
            (nd.x0, nd.y0, nd.x1, nd.y1)
        } else {
            (0, 0, 0, 0)
        };
        bx0.push(rx0);
        by0.push(ry0);
        bx1.push(rx1);
        by1.push(ry1);
        if out_id > 0 {
            name_blob.push(0);
        }
        name_blob.extend_from_slice(nd.name.as_bytes());

        let kids = std::mem::take(&mut children_sorted[tid]);
        for &cid in kids.iter().rev() {
            stack.push((cid, out_id));
        }
    }

    let n_emit = parent_ids.len();
    if n_emit == 0 {
        return Ok(None);
    }
    let raw_len = 16 + n_emit * (4 + 4 + 4 + 4 + 2 + 2 + 2 + 2) + 4 + name_blob.len();
    let mut raw = Vec::with_capacity(raw_len);
    raw.extend_from_slice(HTR1_MAGIC);
    raw.extend_from_slice(&HTR1_VERSION.to_le_bytes());
    raw.extend_from_slice(&(n_emit as u32).to_le_bytes());
    raw.extend_from_slice(&0u32.to_le_bytes());
    for v in parent_ids {
        raw.extend_from_slice(&v.to_le_bytes());
    }
    for v in cell_counts {
        raw.extend_from_slice(&v.to_le_bytes());
    }
    for v in ff_counts {
        raw.extend_from_slice(&v.to_le_bytes());
    }
    for v in lat_counts {
        raw.extend_from_slice(&v.to_le_bytes());
    }
    for v in bx0 {
        raw.extend_from_slice(&v.to_le_bytes());
    }
    for v in by0 {
        raw.extend_from_slice(&v.to_le_bytes());
    }
    for v in bx1 {
        raw.extend_from_slice(&v.to_le_bytes());
    }
    for v in by1 {
        raw.extend_from_slice(&v.to_le_bytes());
    }
    raw.extend_from_slice(&(name_blob.len() as u32).to_le_bytes());
    raw.extend_from_slice(&name_blob);

    let comp = zlib_compress(&raw, compress_level)?;
    if comp.len() > MAX_HTR1_BODY_BYTES {
        return Ok(None);
    }
    Ok(Some((comp, raw.len(), n_emit, max_depth.min(512))))
}
