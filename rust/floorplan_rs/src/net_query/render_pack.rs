use pyo3::exceptions::PyValueError;
use pyo3::prelude::*;
use pyo3::types::PyBytes;
use std::fmt::Write as FmtWrite;

use crate::util::round4;

use super::types::PySlice;

const NRB_MAGIC: &[u8; 8] = b"DAFPNRB1";
const NRB_HEADER_BYTES: usize = 40;
const NRB_FLAG_TRUNCATED: u32 = 1;
const NRB_FLAG_PREBUCKETED: u32 = 2;
const NRB_MAX_METAL_SLOTS: usize = 24;
const NRB_TILE_GRID: usize = 8;
const NRB_LOCAL_TILES: usize = NRB_TILE_GRID * NRB_TILE_GRID; // 64
const NRB_SPAN_TILE: usize = NRB_LOCAL_TILES; // 64 (dedicated long-wire bucket)
const NRB_WIRE_TILE_STRIDE: usize = NRB_LOCAL_TILES + 1; // 65

#[inline]
fn fmt_min_coord(s: &mut String, v: f32) {
    let val = if v.is_finite() {
        ((v as f64) * 1000.0).floor() / 1000.0
    } else {
        0.0
    };
    let _ = write!(s, "{val}");
}

#[inline]
fn fmt_max_coord(s: &mut String, v: f32) {
    let val = if v.is_finite() {
        ((v as f64) * 1000.0).ceil() / 1000.0
    } else {
        0.0
    };
    let _ = write!(s, "{val}");
}

#[inline]
fn read_f32_le(buf: &[u8], off: usize) -> f32 {
    f32::from_le_bytes([buf[off], buf[off + 1], buf[off + 2], buf[off + 3]])
}

/// Counting-sort SoA segment & via byte chunks into spatially coherent `(diffGroup, layer, 8x8 tile + span)`
/// buckets and emit a complete `DAFPNRB1` binary payload in ONE GIL-free contiguous allocation.
#[allow(clippy::too_many_arguments)]
#[pyfunction]
#[pyo3(signature = (
    seg_chunks,
    via_chunks,
    net_count,
    chunks_read,
    chunks_total,
    truncated,
    is_diff_mode,
    meta_json_bytes,
    prebucket = true
))]
pub fn pack_net_route_render_binary_rs<'py>(
    py: Python<'py>,
    seg_chunks: Vec<Py<PyBytes>>,
    via_chunks: Vec<Py<PyBytes>>,
    net_count: usize,
    chunks_read: usize,
    chunks_total: usize,
    truncated: bool,
    is_diff_mode: bool,
    meta_json_bytes: &[u8],
    prebucket: bool,
) -> PyResult<Py<PyBytes>> {
    let seg_slices: Vec<PySlice> = seg_chunks
        .iter()
        .map(|b| PySlice::from_bytes(b.as_bytes(py)))
        .collect();
    let via_slices: Vec<PySlice> = via_chunks
        .iter()
        .map(|b| PySlice::from_bytes(b.as_bytes(py)))
        .collect();
    let meta_in = PySlice::from_bytes(meta_json_bytes);

    let payload = py
        .allow_threads(|| -> Result<Vec<u8>, String> {
            let mut total_seg_bytes = 0usize;
            for s in &seg_slices {
                let len = s.as_slice().len();
                if len % 24 != 0 {
                    return Err("Segment byte chunk length must be a multiple of 24.".to_string());
                }
                total_seg_bytes += len;
            }
            let mut total_via_bytes = 0usize;
            for s in &via_slices {
                let len = s.as_slice().len();
                if len % 16 != 0 {
                    return Err("Via byte chunk length must be a multiple of 16.".to_string());
                }
                total_via_bytes += len;
            }
            let seg_count = total_seg_bytes / 24;
            let via_count = total_via_bytes / 16;

            let meta_raw = meta_in.as_slice();
            let mut extra_json = String::new();
            let did_prebucket = prebucket;

            let mut out = Vec::with_capacity(
                NRB_HEADER_BYTES + total_seg_bytes + total_via_bytes + meta_raw.len() + 16_384,
            );
            out.resize(NRB_HEADER_BYTES + total_seg_bytes + total_via_bytes, 0u8);

            if !prebucket {
                let mut dst = NRB_HEADER_BYTES;
                for s in &seg_slices {
                    let b = s.as_slice();
                    out[dst..dst + b.len()].copy_from_slice(b);
                    dst += b.len();
                }
                for s in &via_slices {
                    let b = s.as_slice();
                    out[dst..dst + b.len()].copy_from_slice(b);
                    dst += b.len();
                }
            } else {
                let diff_groups: usize = if is_diff_mode { 2 } else { 1 };
                let mut max_wire_w: f32 = 0.0;

                let mut wire_buckets_json = String::new();
                if seg_count > 0 {
                    let mut g_min_x = f32::INFINITY;
                    let mut g_min_y = f32::INFINITY;
                    let mut g_max_x = f32::NEG_INFINITY;
                    let mut g_max_y = f32::NEG_INFINITY;

                    for s in &seg_slices {
                        let b = s.as_slice();
                        let n = b.len() / 24;
                        for i in 0..n {
                            let o = i * 24;
                            let x0 = read_f32_le(b, o);
                            let y0 = read_f32_le(b, o + 4);
                            let x1 = read_f32_le(b, o + 8);
                            let y1 = read_f32_le(b, o + 12);
                            let w = read_f32_le(b, o + 16);
                            if w > max_wire_w {
                                max_wire_w = w;
                            }
                            let (lx0, lx1) = if x0 < x1 { (x0, x1) } else { (x1, x0) };
                            let (ly0, ly1) = if y0 < y1 { (y0, y1) } else { (y1, y0) };
                            if lx0 < g_min_x {
                                g_min_x = lx0;
                            }
                            if ly0 < g_min_y {
                                g_min_y = ly0;
                            }
                            if lx1 > g_max_x {
                                g_max_x = lx1;
                            }
                            if ly1 > g_max_y {
                                g_max_y = ly1;
                            }
                        }
                    }

                    let span_x = (g_max_x - g_min_x).max(1e-4);
                    let span_y = (g_max_y - g_min_y).max(1e-4);
                    let inv_span_x = (NRB_TILE_GRID as f32) / span_x;
                    let inv_span_y = (NRB_TILE_GRID as f32) / span_y;
                    let span_lim_x = (span_x / (NRB_TILE_GRID as f32)) * 1.5;
                    let span_lim_y = (span_y / (NRB_TILE_GRID as f32)) * 1.5;
                    let total_buckets = diff_groups * NRB_MAX_METAL_SLOTS * NRB_WIRE_TILE_STRIDE;

                    let mut counts = vec![0u32; total_buckets];
                    let mut b_min_x = vec![f32::INFINITY; total_buckets];
                    let mut b_min_y = vec![f32::INFINITY; total_buckets];
                    let mut b_max_x = vec![f32::NEG_INFINITY; total_buckets];
                    let mut b_max_y = vec![f32::NEG_INFINITY; total_buckets];
                    let mut assign = vec![0u16; seg_count];

                    let mut idx = 0usize;
                    for s in &seg_slices {
                        let b = s.as_slice();
                        let n = b.len() / 24;
                        for i in 0..n {
                            let o = i * 24;
                            let x0 = read_f32_le(b, o);
                            let y0 = read_f32_le(b, o + 4);
                            let x1 = read_f32_le(b, o + 8);
                            let y1 = read_f32_le(b, o + 12);
                            let packed = read_f32_le(b, o + 20).round() as i32;
                            let slot =
                                (packed & 0xFF).clamp(0, (NRB_MAX_METAL_SLOTS - 1) as i32) as usize;
                            let tag = (packed >> 8) & 0xFF;
                            let dg = if is_diff_mode && tag != 0 { 1 } else { 0 };
                            let (lx0, lx1) = if x0 < x1 { (x0, x1) } else { (x1, x0) };
                            let (ly0, ly1) = if y0 < y1 { (y0, y1) } else { (y1, y0) };
                            let tile = if (lx1 - lx0) > span_lim_x || (ly1 - ly0) > span_lim_y {
                                NRB_SPAN_TILE
                            } else {
                                let mx = (x0 + x1) * 0.5;
                                let my = (y0 + y1) * 0.5;
                                let tx = (((mx - g_min_x) * inv_span_x).floor() as i32)
                                    .clamp(0, (NRB_TILE_GRID - 1) as i32)
                                    as usize;
                                let ty = (((my - g_min_y) * inv_span_y).floor() as i32)
                                    .clamp(0, (NRB_TILE_GRID - 1) as i32)
                                    as usize;
                                ty * NRB_TILE_GRID + tx
                            };
                            let bid = (dg * NRB_MAX_METAL_SLOTS + slot) * NRB_WIRE_TILE_STRIDE + tile;
                            assign[idx] = bid as u16;
                            idx += 1;
                            counts[bid] += 1;
                            if lx0 < b_min_x[bid] {
                                b_min_x[bid] = lx0;
                            }
                            if ly0 < b_min_y[bid] {
                                b_min_y[bid] = ly0;
                            }
                            if lx1 > b_max_x[bid] {
                                b_max_x[bid] = lx1;
                            }
                            if ly1 > b_max_y[bid] {
                                b_max_y[bid] = ly1;
                            }
                        }
                    }

                    let mut write_cursor = vec![0usize; total_buckets];
                    let mut cur = 0usize;
                    let mut first_b = true;
                    for bid in 0..total_buckets {
                        let c = counts[bid] as usize;
                        write_cursor[bid] = cur;
                        if c > 0 {
                            let layer_group = bid / NRB_WIRE_TILE_STRIDE;
                            let dg = layer_group / NRB_MAX_METAL_SLOTS;
                            let slot = layer_group % NRB_MAX_METAL_SLOTS;
                            let lmask = 1u32 << slot;
                            let is_ctx = if is_diff_mode && dg == 0 { 1u32 } else { 0u32 };
                            if !first_b {
                                wire_buckets_json.push(',');
                            }
                            first_b = false;
                            let _ = write!(wire_buckets_json, "{cur},{c},{lmask},{is_ctx},");
                            fmt_min_coord(&mut wire_buckets_json, b_min_x[bid]);
                            wire_buckets_json.push(',');
                            fmt_min_coord(&mut wire_buckets_json, b_min_y[bid]);
                            wire_buckets_json.push(',');
                            fmt_max_coord(&mut wire_buckets_json, b_max_x[bid]);
                            wire_buckets_json.push(',');
                            fmt_max_coord(&mut wire_buckets_json, b_max_y[bid]);
                            cur += c;
                        }
                    }

                    let seg_dst_buf =
                        &mut out[NRB_HEADER_BYTES..NRB_HEADER_BYTES + total_seg_bytes];
                    let mut s_idx = 0usize;
                    for s in &seg_slices {
                        let b = s.as_slice();
                        let n = b.len() / 24;
                        for i in 0..n {
                            let bid = assign[s_idx] as usize;
                            s_idx += 1;
                            let dst_off = write_cursor[bid] * 24;
                            write_cursor[bid] += 1;
                            let src_off = i * 24;
                            seg_dst_buf[dst_off..dst_off + 24]
                                .copy_from_slice(&b[src_off..src_off + 24]);
                        }
                    }
                }

                let mut via_buckets_json = String::new();
                if via_count > 0 {
                    let mut g_min_x = f32::INFINITY;
                    let mut g_min_y = f32::INFINITY;
                    let mut g_max_x = f32::NEG_INFINITY;
                    let mut g_max_y = f32::NEG_INFINITY;
                    for s in &via_slices {
                        let b = s.as_slice();
                        let n = b.len() / 16;
                        for i in 0..n {
                            let o = i * 16;
                            let x = read_f32_le(b, o);
                            let y = read_f32_le(b, o + 4);
                            if x < g_min_x {
                                g_min_x = x;
                            }
                            if y < g_min_y {
                                g_min_y = y;
                            }
                            if x > g_max_x {
                                g_max_x = x;
                            }
                            if y > g_max_y {
                                g_max_y = y;
                            }
                        }
                    }

                    let span_x = (g_max_x - g_min_x).max(1e-4);
                    let span_y = (g_max_y - g_min_y).max(1e-4);
                    let inv_span_x = (NRB_TILE_GRID as f32) / span_x;
                    let inv_span_y = (NRB_TILE_GRID as f32) / span_y;
                    let total_buckets = diff_groups * NRB_MAX_METAL_SLOTS * NRB_LOCAL_TILES;

                    let mut counts = vec![0u32; total_buckets];
                    let mut b_lmask = vec![0u32; total_buckets];
                    let mut b_min_x = vec![f32::INFINITY; total_buckets];
                    let mut b_min_y = vec![f32::INFINITY; total_buckets];
                    let mut b_max_x = vec![f32::NEG_INFINITY; total_buckets];
                    let mut b_max_y = vec![f32::NEG_INFINITY; total_buckets];
                    let mut assign = vec![0u16; via_count];

                    let mut idx = 0usize;
                    for s in &via_slices {
                        let b = s.as_slice();
                        let n = b.len() / 16;
                        for i in 0..n {
                            let o = i * 16;
                            let x = read_f32_le(b, o);
                            let y = read_f32_le(b, o + 4);
                            let fl = (read_f32_le(b, o + 8).round() as i32 & 0xFF)
                                .clamp(0, (NRB_MAX_METAL_SLOTS - 1) as i32)
                                as usize;
                            let packed = read_f32_le(b, o + 12).round() as i32;
                            let tl = (packed & 0xFF)
                                .clamp(0, (NRB_MAX_METAL_SLOTS - 1) as i32)
                                as usize;
                            let tag = (packed >> 8) & 0xFF;
                            let dg = if is_diff_mode && tag != 0 { 1 } else { 0 };
                            let primary_slot = fl.max(tl);
                            let tx = (((x - g_min_x) * inv_span_x).floor() as i32)
                                .clamp(0, (NRB_TILE_GRID - 1) as i32)
                                as usize;
                            let ty = (((y - g_min_y) * inv_span_y).floor() as i32)
                                .clamp(0, (NRB_TILE_GRID - 1) as i32)
                                as usize;
                            let bid =
                                (dg * NRB_MAX_METAL_SLOTS + primary_slot) * NRB_LOCAL_TILES
                                    + ty * NRB_TILE_GRID
                                    + tx;
                            assign[idx] = bid as u16;
                            idx += 1;
                            counts[bid] += 1;
                            b_lmask[bid] |= (1u32 << fl) | (1u32 << tl);
                            if x < b_min_x[bid] {
                                b_min_x[bid] = x;
                            }
                            if y < b_min_y[bid] {
                                b_min_y[bid] = y;
                            }
                            if x > b_max_x[bid] {
                                b_max_x[bid] = x;
                            }
                            if y > b_max_y[bid] {
                                b_max_y[bid] = y;
                            }
                        }
                    }

                    let mut write_cursor = vec![0usize; total_buckets];
                    let mut cur = 0usize;
                    let mut first_b = true;
                    for bid in 0..total_buckets {
                        let c = counts[bid] as usize;
                        write_cursor[bid] = cur;
                        if c > 0 {
                            let layer_group = bid / NRB_LOCAL_TILES;
                            let dg = layer_group / NRB_MAX_METAL_SLOTS;
                            let lmask = b_lmask[bid];
                            let is_ctx = if is_diff_mode && dg == 0 { 1u32 } else { 0u32 };
                            if !first_b {
                                via_buckets_json.push(',');
                            }
                            first_b = false;
                            let _ = write!(via_buckets_json, "{cur},{c},{lmask},{is_ctx},");
                            fmt_min_coord(&mut via_buckets_json, b_min_x[bid]);
                            via_buckets_json.push(',');
                            fmt_min_coord(&mut via_buckets_json, b_min_y[bid]);
                            via_buckets_json.push(',');
                            fmt_max_coord(&mut via_buckets_json, b_max_x[bid]);
                            via_buckets_json.push(',');
                            fmt_max_coord(&mut via_buckets_json, b_max_y[bid]);
                            cur += c;
                        }
                    }

                    let via_base = NRB_HEADER_BYTES + total_seg_bytes;
                    let via_dst_buf = &mut out[via_base..via_base + total_via_bytes];
                    let mut v_idx = 0usize;
                    for s in &via_slices {
                        let b = s.as_slice();
                        let n = b.len() / 16;
                        for i in 0..n {
                            let bid = assign[v_idx] as usize;
                            v_idx += 1;
                            let dst_off = write_cursor[bid] * 16;
                            write_cursor[bid] += 1;
                            let src_off = i * 16;
                            via_dst_buf[dst_off..dst_off + 16]
                                .copy_from_slice(&b[src_off..src_off + 16]);
                        }
                    }
                }

                let max_w_clean = if max_wire_w.is_finite() && max_wire_w > 0.0 {
                    round4(max_wire_w as f64)
                } else {
                    0.1
                };
                let _ = write!(
                    extra_json,
                    "\"bucket_grid\":{NRB_TILE_GRID},\"max_wire_width_um\":{max_w_clean},\"wire_buckets_flat\":[{wire_buckets_json}],\"via_buckets_flat\":[{via_buckets_json}]"
                );
            }

            let meta_start = out.len();
            if did_prebucket {
                let mut trim_end = meta_raw.len();
                while trim_end > 0 && meta_raw[trim_end - 1].is_ascii_whitespace() {
                    trim_end -= 1;
                }
                if trim_end >= 2 && meta_raw[trim_end - 1] == b'}' {
                    let prefix = &meta_raw[..trim_end - 1];
                    out.extend_from_slice(prefix);
                    let mut has_fields = false;
                    for &ch in prefix.iter().rev() {
                        if !ch.is_ascii_whitespace() {
                            has_fields = ch != b'{';
                            break;
                        }
                    }
                    if has_fields {
                        out.push(b',');
                    }
                    out.extend_from_slice(extra_json.as_bytes());
                    out.push(b'}');
                } else {
                    out.extend_from_slice(meta_raw);
                }
            } else {
                out.extend_from_slice(meta_raw);
            }
            let meta_len = (out.len() - meta_start) as u32;

            let flags = (if truncated { NRB_FLAG_TRUNCATED } else { 0u32 })
                | (if did_prebucket { NRB_FLAG_PREBUCKETED } else { 0u32 });
            out[0..8].copy_from_slice(NRB_MAGIC);
            out[8..12].copy_from_slice(&1u32.to_le_bytes());
            out[12..16].copy_from_slice(&flags.to_le_bytes());
            out[16..20].copy_from_slice(&(seg_count as u32).to_le_bytes());
            out[20..24].copy_from_slice(&(via_count as u32).to_le_bytes());
            out[24..28].copy_from_slice(&(net_count as u32).to_le_bytes());
            out[28..32].copy_from_slice(&(chunks_read as u32).to_le_bytes());
            out[32..36].copy_from_slice(&(chunks_total as u32).to_le_bytes());
            out[36..40].copy_from_slice(&meta_len.to_le_bytes());
            Ok(out)
        })
        .map_err(PyValueError::new_err)?;

    drop(seg_chunks);
    drop(via_chunks);
    Ok(PyBytes::new(py, &payload).unbind())
}
