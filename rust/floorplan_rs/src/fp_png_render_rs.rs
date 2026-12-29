//! Zero-dependency pure-Rust high-contrast diagnostic PNG renderer & `PINT` v1 pin template decoder
//! for Golden-10 VLM + Bay/Bank Auto-Placement (`manylinux_2_28`, `abi3-py39`, static `zlib`).
use crate::auto_place_types::{
    expand_rects_halo, macro_body_rects_local, normalize_def_orient, oriented_size, round4,
    shift_rects, transform_local_point,
};
use crate::util::{zlib_compress, zlib_decompress_bounded_strict};
use base64::Engine as _;
use flate2::Crc;
use pyo3::exceptions::PyValueError;
use pyo3::prelude::*;
use pyo3::types::PyBytes;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

const MAX_PINT_UNCOMPRESSED: usize = 32 * 1024 * 1024;

// ---------------------------------------------------------------------------
// 1. Bit-Exact `PINT` v1 Binary Pin Template Decoder (parity with pack_encoders.rs)
// ---------------------------------------------------------------------------

#[inline]
fn read_uvarint(data: &[u8], pos: &mut usize) -> Result<u64, String> {
    let mut val = 0u64;
    let mut shift = 0u32;
    loop {
        if *pos >= data.len() {
            return Err("Unexpected EOF reading uvarint in PINT block.".to_string());
        }
        let b = data[*pos];
        *pos += 1;
        val |= ((b & 0x7F) as u64) << shift;
        if (b & 0x80) == 0 {
            return Ok(val);
        }
        shift += 7;
        if shift >= 64 {
            return Err("uvarint overflow in PINT block.".to_string());
        }
    }
}

#[inline]
fn read_svarint(data: &[u8], pos: &mut usize) -> Result<i64, String> {
    let u = read_uvarint(data, pos)?;
    Ok(((u >> 1) as i64) ^ (-((u & 1) as i64)))
}

#[derive(Debug, Clone, Serialize)]
pub struct DecodedPinSpec {
    pub name: String,
    pub direction: String,
    pub role: String,
    pub layer: String,
    pub rel_x_um: f64,
    pub rel_y_um: f64,
    pub edge: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct DecodedPinTemplateSummary {
    pub template_id: usize,
    pub width_um: f64,
    pub height_um: f64,
    pub pin_count: usize,
    pub edge_counts: BTreeMap<String, usize>,
    pub primary_pin_edge: String,
    pub pins: Vec<DecodedPinSpec>,
}

fn classify_pin_edge(rx: f64, ry: f64, w: f64, h: f64) -> &'static str {
    if w <= 1e-6 || h <= 1e-6 {
        return "center";
    }
    let dl = rx.max(0.0);
    let dr = (w - rx).max(0.0);
    let db = ry.max(0.0);
    let dt = (h - ry).max(0.0);
    let md = dl.min(dr).min(db).min(dt);
    let edge_band = (w.min(h) * 0.28).max(4.0);
    if md > edge_band {
        return "center";
    }
    if (md - dl).abs() <= 1e-6 {
        "left"
    } else if (md - dr).abs() <= 1e-6 {
        "right"
    } else if (md - db).abs() <= 1e-6 {
        "bottom"
    } else {
        "top"
    }
}

/// Decodes zlib-compressed `PINT` v1 binary template block into macro pin edge summaries (JSON).
#[pyfunction]
#[pyo3(signature = (compressed_pint, coord_gcd_dbu, dbu, pin_layers, max_pins_per_template=128))]
pub fn decode_pin_templates_summary_rs(
    compressed_pint: &[u8],
    coord_gcd_dbu: i64,
    dbu: i64,
    pin_layers: Vec<String>,
    max_pins_per_template: usize,
) -> PyResult<String> {
    let raw = zlib_decompress_bounded_strict(compressed_pint, MAX_PINT_UNCOMPRESSED)
        .map_err(PyValueError::new_err)?;
    if raw.len() < 24 || &raw[0..4] != b"PINT" {
        return Err(PyValueError::new_err("Invalid PINT v1 header."));
    }
    let version = u32::from_le_bytes([raw[4], raw[5], raw[6], raw[7]]);
    if version != 1 {
        return Err(PyValueError::new_err(format!("Unsupported PINT version {version}")));
    }
    let t_cnt = u32::from_le_bytes([raw[8], raw[9], raw[10], raw[11]]) as usize;
    let p_cnt = u32::from_le_bytes([raw[12], raw[13], raw[14], raw[15]]) as usize;
    let r_cnt = u32::from_le_bytes([raw[16], raw[17], raw[18], raw[19]]) as usize;
    let k_cnt = u32::from_le_bytes([raw[20], raw[21], raw[22], raw[23]]) as usize;

    let mut pos = 24usize;
    let name_cnt = read_uvarint(&raw, &mut pos).map_err(PyValueError::new_err)? as usize;
    let mut name_lens = Vec::with_capacity(name_cnt);
    for _ in 0..name_cnt {
        name_lens.push(read_uvarint(&raw, &mut pos).map_err(PyValueError::new_err)? as usize);
    }
    let mut pin_names = Vec::with_capacity(name_cnt);
    for len in name_lens {
        if pos + len > raw.len() {
            return Err(PyValueError::new_err("Truncated pin names in PINT block."));
        }
        let s = String::from_utf8_lossy(&raw[pos..pos + len]).to_string();
        pos += len;
        pin_names.push(s);
    }

    let mut tmpl_w = Vec::with_capacity(t_cnt);
    let mut tmpl_h = Vec::with_capacity(t_cnt);
    let mut tmpl_pc = Vec::with_capacity(t_cnt);
    for _ in 0..t_cnt { tmpl_w.push(read_uvarint(&raw, &mut pos).map_err(PyValueError::new_err)?); }
    for _ in 0..t_cnt { tmpl_h.push(read_uvarint(&raw, &mut pos).map_err(PyValueError::new_err)?); }
    for _ in 0..t_cnt { tmpl_pc.push(read_uvarint(&raw, &mut pos).map_err(PyValueError::new_err)? as usize); }

    let mut pin_nids = Vec::with_capacity(p_cnt);
    for _ in 0..p_cnt { pin_nids.push(read_uvarint(&raw, &mut pos).map_err(PyValueError::new_err)? as usize); }
    if pos + p_cnt > raw.len() {
        return Err(PyValueError::new_err("Truncated pin_flags in PINT block."));
    }
    let pin_flags = &raw[pos..pos + p_cnt];
    pos += p_cnt;

    let mut pin_sc = Vec::with_capacity(p_cnt);
    let mut total_shapes = 0usize;
    for _ in 0..p_cnt {
        let sc = read_uvarint(&raw, &mut pos).map_err(PyValueError::new_err)? as usize;
        total_shapes += sc;
        pin_sc.push(sc);
    }
    if pos + total_shapes > raw.len() {
        return Err(PyValueError::new_err("Truncated shape_meta in PINT block."));
    }
    let shape_meta = &raw[pos..pos + total_shapes];
    pos += total_shapes;

    let mut rect_x0 = Vec::with_capacity(r_cnt);
    let mut rect_y0 = Vec::with_capacity(r_cnt);
    let mut rect_w = Vec::with_capacity(r_cnt);
    let mut rect_h = Vec::with_capacity(r_cnt);
    for _ in 0..r_cnt { rect_x0.push(read_svarint(&raw, &mut pos).map_err(PyValueError::new_err)?); }
    for _ in 0..r_cnt { rect_y0.push(read_svarint(&raw, &mut pos).map_err(PyValueError::new_err)?); }
    for _ in 0..r_cnt { rect_w.push(read_uvarint(&raw, &mut pos).map_err(PyValueError::new_err)?); }
    for _ in 0..r_cnt { rect_h.push(read_uvarint(&raw, &mut pos).map_err(PyValueError::new_err)?); }

    let mut poly_pt_counts = Vec::with_capacity(k_cnt);
    let mut total_poly_pts = 0usize;
    for _ in 0..k_cnt {
        let n_pts = read_uvarint(&raw, &mut pos).map_err(PyValueError::new_err)? as usize;
        total_poly_pts += n_pts;
        poly_pt_counts.push(n_pts);
    }
    let mut poly_dx = Vec::with_capacity(total_poly_pts);
    let mut poly_dy = Vec::with_capacity(total_poly_pts);
    for _ in 0..total_poly_pts { poly_dx.push(read_svarint(&raw, &mut pos).map_err(PyValueError::new_err)?); }
    for _ in 0..total_poly_pts { poly_dy.push(read_svarint(&raw, &mut pos).map_err(PyValueError::new_err)?); }

    let scale = (coord_gcd_dbu.max(1) as f64) / (dbu.max(1) as f64);
    let dir_table = ["INPUT", "OUTPUT", "INOUT", "FEEDTHRU"];
    let use_table = ["SIGNAL", "CLOCK", "ANALOG", "OTHER"];

    let mut p_idx = 0usize;
    let mut s_idx = 0usize;
    let mut r_idx = 0usize;
    let mut k_idx = 0usize;
    let mut poly_pt_idx = 0usize;

    let mut summaries = Vec::with_capacity(t_cnt);
    for tid in 0..t_cnt {
        let w_um = round4(tmpl_w[tid] as f64 * scale);
        let h_um = round4(tmpl_h[tid] as f64 * scale);
        let pc = tmpl_pc[tid];
        let mut edge_counts: BTreeMap<String, usize> = BTreeMap::new();
        for e in ["left", "right", "bottom", "top", "center"] {
            edge_counts.insert(e.to_string(), 0);
        }
        let mut pins_out = Vec::with_capacity(pc.min(max_pins_per_template));
        for _ in 0..pc {
            if p_idx >= p_cnt {
                break;
            }
            let nid = pin_nids[p_idx];
            let flags = pin_flags[p_idx];
            let sc = pin_sc[p_idx];
            p_idx += 1;
            let pname = pin_names.get(nid).cloned().unwrap_or_default();
            let dir_s = dir_table[(flags & 3) as usize];
            let use_s = use_table[((flags >> 2) & 3) as usize];

            let mut sum_x = 0.0f64;
            let mut sum_y = 0.0f64;
            let mut cnt_s = 0usize;
            let mut first_layer = String::new();

            for _ in 0..sc {
                if s_idx >= total_shapes {
                    break;
                }
                let meta = shape_meta[s_idx];
                s_idx += 1;
                let lidx = (meta & 0x7F) as usize;
                let is_poly = (meta & 0x80) != 0;
                if first_layer.is_empty() {
                    if let Some(ln) = pin_layers.get(lidx) {
                        first_layer = ln.clone();
                    }
                }
                if !is_poly {
                    if r_idx < r_cnt {
                        let cx = (rect_x0[r_idx] as f64 + 0.5 * rect_w[r_idx] as f64) * scale;
                        let cy = (rect_y0[r_idx] as f64 + 0.5 * rect_h[r_idx] as f64) * scale;
                        sum_x += cx;
                        sum_y += cy;
                        cnt_s += 1;
                        r_idx += 1;
                    }
                } else if k_idx < k_cnt {
                    let n_pts = poly_pt_counts[k_idx];
                    k_idx += 1;
                    let mut px = 0i64;
                    let mut py = 0i64;
                    let mut sx = 0.0f64;
                    let mut sy = 0.0f64;
                    for _ in 0..n_pts {
                        if poly_pt_idx < total_poly_pts {
                            px += poly_dx[poly_pt_idx];
                            py += poly_dy[poly_pt_idx];
                            poly_pt_idx += 1;
                        }
                        sx += px as f64 * scale;
                        sy += py as f64 * scale;
                    }
                    if n_pts > 0 {
                        sum_x += sx / n_pts as f64;
                        sum_y += sy / n_pts as f64;
                        cnt_s += 1;
                    }
                }
            }
            let rx = if cnt_s > 0 { round4(sum_x / cnt_s as f64) } else { round4(0.5 * w_um) };
            let ry = if cnt_s > 0 { round4(sum_y / cnt_s as f64) } else { round4(0.5 * h_um) };
            let edge = classify_pin_edge(rx, ry, w_um, h_um);
            *edge_counts.entry(edge.to_string()).or_insert(0) += 1;
            if pins_out.len() < max_pins_per_template {
                pins_out.push(DecodedPinSpec {
                    name: pname,
                    direction: dir_s.to_string(),
                    role: use_s.to_lowercase(),
                    layer: first_layer,
                    rel_x_um: rx,
                    rel_y_um: ry,
                    edge: edge.to_string(),
                });
            }
        }
        let primary_edge = ["left", "right", "bottom", "top"]
            .iter()
            .max_by_key(|&&e| edge_counts.get(e).copied().unwrap_or(0))
            .copied()
            .filter(|&e| edge_counts.get(e).copied().unwrap_or(0) > 0)
            .unwrap_or("center")
            .to_string();
        summaries.push(DecodedPinTemplateSummary {
            template_id: tid,
            width_um: w_um,
            height_um: h_um,
            pin_count: pc,
            edge_counts,
            primary_pin_edge: primary_edge,
            pins: pins_out,
        });
    }

    serde_json::to_string(&summaries).map_err(|e| PyValueError::new_err(e.to_string()))
}

// ---------------------------------------------------------------------------
// 2. Pure-Rust High-Contrast Diagnostic RGBA PNG Renderer (Zero New Crates)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Deserialize, Serialize, Default)]
pub struct RenderMacroItem {
    #[serde(default)]
    pub inst_name: String,
    #[serde(default)]
    pub label: String,
    #[serde(default)]
    pub kind: String,
    #[serde(default)]
    pub bank_id: String,
    pub x: f64,
    pub y: f64,
    pub width_um: f64,
    pub height_um: f64,
    #[serde(default = "default_orient_n")]
    pub orient: String,
    #[serde(default)]
    pub halo_um: [f64; 4],
    #[serde(default)]
    pub polygon: Vec<[f64; 2]>,
    /// Active pin sides in world coordinates: ["left", "right", "bottom", "top"]
    #[serde(default)]
    pub pin_edges: Vec<String>,
    #[serde(default)]
    pub locked: bool,
}

fn default_orient_n() -> String {
    "N".to_string()
}

#[derive(Debug, Clone, Deserialize, Serialize, Default)]
pub struct RenderBayItem {
    pub bay_id: String,
    #[serde(default)]
    pub label: String,
    pub bbox: [f64; 4],
    #[serde(default)]
    pub is_analog_cavity: bool,
}

#[derive(Debug, Clone, Deserialize, Serialize, Default)]
pub struct RenderFlylineItem {
    pub x0: f64,
    pub y0: f64,
    pub x1: f64,
    pub y1: f64,
    #[serde(default = "default_one")]
    pub weight: f64,
}

fn default_one() -> f64 {
    1.0
}

#[derive(Debug, Clone, Deserialize, Serialize, Default)]
pub struct RenderPortItem {
    pub x: f64,
    pub y: f64,
    #[serde(default)]
    pub side: String,
    #[serde(default)]
    pub label: String,
}

#[derive(Debug, Clone, Deserialize, Serialize, Default)]
pub struct RenderDiagnosticSpec {
    #[serde(default = "default_png_size")]
    pub width: u32,
    #[serde(default = "default_png_size")]
    pub height: u32,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub subtitle: String,
    /// "golden" | "empty_bays" | "candidate"
    #[serde(default)]
    pub mode: String,
    pub die_bbox: [f64; 4],
    #[serde(default)]
    pub die_polygon: Vec<[f64; 2]>,
    #[serde(default)]
    pub macros: Vec<RenderMacroItem>,
    #[serde(default)]
    pub bays: Vec<RenderBayItem>,
    #[serde(default)]
    pub flylines: Vec<RenderFlylineItem>,
    #[serde(default)]
    pub ports: Vec<RenderPortItem>,
    /// Golden congestion hotspots >= 85%: [x0, y0, x1, y1, pct]
    #[serde(default)]
    pub congestion_hotspots: Vec<[f64; 5]>,
    /// Candidate warning boxes (sliver/channel/oob): [x0, y0, x1, y1]
    #[serde(default)]
    pub warning_boxes: Vec<[f64; 4]>,
}

fn default_png_size() -> u32 {
    1024
}

struct Canvas {
    w: usize,
    h: usize,
    rgba: Vec<u8>,
}

impl Canvas {
    fn new(w: usize, h: usize, bg: [u8; 4]) -> Self {
        let mut rgba = vec![0u8; w * h * 4];
        for px in rgba.chunks_exact_mut(4) {
            px.copy_from_slice(&bg);
        }
        Self { w, h, rgba }
    }

    #[inline]
    fn blend_px(&mut self, x: i32, y: i32, col: [u8; 4]) {
        if x < 0 || y < 0 || x >= self.w as i32 || y >= self.h as i32 || col[3] == 0 {
            return;
        }
        let idx = ((y as usize) * self.w + (x as usize)) * 4;
        let a = col[3] as u32;
        if a == 255 {
            self.rgba[idx] = col[0];
            self.rgba[idx + 1] = col[1];
            self.rgba[idx + 2] = col[2];
            self.rgba[idx + 3] = 255;
            return;
        }
        let inv = 255 - a;
        self.rgba[idx] = ((col[0] as u32 * a + self.rgba[idx] as u32 * inv) / 255) as u8;
        self.rgba[idx + 1] = ((col[1] as u32 * a + self.rgba[idx + 1] as u32 * inv) / 255) as u8;
        self.rgba[idx + 2] = ((col[2] as u32 * a + self.rgba[idx + 2] as u32 * inv) / 255) as u8;
        self.rgba[idx + 3] = 255;
    }

    fn fill_rect(&mut self, x0: i32, y0: i32, x1: i32, y1: i32, col: [u8; 4]) {
        let lx = x0.min(x1).max(0);
        let rx = x0.max(x1).min(self.w as i32 - 1);
        let ty = y0.min(y1).max(0);
        let by = y0.max(y1).min(self.h as i32 - 1);
        for y in ty..=by {
            for x in lx..=rx {
                self.blend_px(x, y, col);
            }
        }
    }

    fn fill_rect_hatched(&mut self, x0: i32, y0: i32, x1: i32, y1: i32, fill: [u8; 4], hatch: [u8; 4], step: i32) {
        let lx = x0.min(x1).max(0);
        let rx = x0.max(x1).min(self.w as i32 - 1);
        let ty = y0.min(y1).max(0);
        let by = y0.max(y1).min(self.h as i32 - 1);
        let st = step.max(4);
        for y in ty..=by {
            for x in lx..=rx {
                self.blend_px(x, y, fill);
                if ((x + y).rem_euclid(st)) < 2 {
                    self.blend_px(x, y, hatch);
                }
            }
        }
    }

    fn stroke_rect(&mut self, x0: i32, y0: i32, x1: i32, y1: i32, col: [u8; 4], thick: i32, dashed: bool) {
        let lx = x0.min(x1);
        let rx = x0.max(x1);
        let ty = y0.min(y1);
        let by = y0.max(y1);
        self.draw_line(lx, ty, rx, ty, col, thick, dashed);
        self.draw_line(rx, ty, rx, by, col, thick, dashed);
        self.draw_line(rx, by, lx, by, col, thick, dashed);
        self.draw_line(lx, by, lx, ty, col, thick, dashed);
    }

    fn draw_line(&mut self, x0: i32, y0: i32, x1: i32, y1: i32, col: [u8; 4], thick: i32, dashed: bool) {
        let dx = (x1 - x0) as f64;
        let dy = (y1 - y0) as f64;
        let steps = dx.abs().max(dy.abs()).ceil() as i32;
        if steps <= 0 {
            self.blend_px(x0, y0, col);
            return;
        }
        let half = (thick.max(1) - 1) / 2;
        for s in 0..=steps {
            if dashed && ((s / 6) % 2 == 1) {
                continue;
            }
            let t = s as f64 / steps as f64;
            let px = (x0 as f64 + dx * t).round() as i32;
            let py = (y0 as f64 + dy * t).round() as i32;
            for oy in -half..=(thick.max(1) - 1 - half) {
                for ox in -half..=(thick.max(1) - 1 - half) {
                    self.blend_px(px + ox, py + oy, col);
                }
            }
        }
    }

    fn fill_polygon(&mut self, pts: &[(f64, f64)], col: [u8; 4]) {
        if pts.len() < 3 {
            return;
        }
        let mut min_y = f64::INFINITY;
        let mut max_y = f64::NEG_INFINITY;
        for &(_, y) in pts {
            min_y = min_y.min(y);
            max_y = max_y.max(y);
        }
        let y_start = (min_y.floor() as i32).max(0);
        let y_end = (max_y.ceil() as i32).min(self.h as i32 - 1);
        let n = pts.len();
        let mut hits: Vec<f64> = Vec::with_capacity(16);
        for y in y_start..=y_end {
            let ym = y as f64 + 0.5;
            hits.clear();
            for i in 0..n {
                let (x1, y1) = pts[i];
                let (x2, y2) = pts[(i + 1) % n];
                if (y1 <= ym && ym < y2) || (y2 <= ym && ym < y1) {
                    let x = x1 + ((ym - y1) * (x2 - x1)) / (y2 - y1);
                    hits.push(x);
                }
            }
            hits.sort_by(|a, b| a.total_cmp(b));
            for pair in hits.chunks_exact(2) {
                let x_start = (pair[0].ceil() as i32).max(0);
                let x_end = (pair[1].floor() as i32).min(self.w as i32 - 1);
                for x in x_start..=x_end {
                    self.blend_px(x, y, col);
                }
            }
        }
    }

    fn stroke_polygon(&mut self, pts: &[(f64, f64)], col: [u8; 4], thick: i32, dashed: bool) {
        let n = pts.len();
        if n < 2 {
            return;
        }
        for i in 0..n {
            let a = pts[i];
            let b = pts[(i + 1) % n];
            self.draw_line(
                a.0.round() as i32,
                a.1.round() as i32,
                b.0.round() as i32,
                b.1.round() as i32,
                col,
                thick,
                dashed,
            );
        }
    }

    fn draw_text(&mut self, x: i32, y: i32, text: &str, col: [u8; 4], scale: i32) {
        let sc = scale.max(1);
        let mut cx = x;
        for ch in text.chars() {
            let glyph = bitmap_glyph_5x7(ch);
            for (row, &bits) in glyph.iter().enumerate() {
                for col_i in 0..5 {
                    if (bits & (1 << (4 - col_i))) != 0 {
                        self.fill_rect(
                            cx + col_i * sc,
                            y + (row as i32) * sc,
                            cx + (col_i + 1) * sc - 1,
                            y + ((row as i32) + 1) * sc - 1,
                            col,
                        );
                    }
                }
            }
            cx += 6 * sc;
        }
    }

    fn draw_text_centered(&mut self, cx: i32, cy: i32, text: &str, col: [u8; 4], scale: i32) {
        let sc = scale.max(1);
        let tw = (text.chars().count() as i32) * 6 * sc - sc;
        let th = 7 * sc;
        self.draw_text(cx - tw / 2, cy - th / 2, text, col, sc);
    }

    fn blit_from(&mut self, src: &Canvas, dst_x: usize, dst_y: usize) {
        for sy in 0..src.h {
            if dst_y + sy >= self.h {
                break;
            }
            let copy_w = src.w.min(self.w.saturating_sub(dst_x));
            let s_off = sy * src.w * 4;
            let d_off = ((dst_y + sy) * self.w + dst_x) * 4;
            self.rgba[d_off..d_off + copy_w * 4].copy_from_slice(&src.rgba[s_off..s_off + copy_w * 4]);
        }
    }

    fn encode_png(&self) -> Result<Vec<u8>, String> {
        let mut raw_scanlines = Vec::with_capacity((self.w * 4 + 1) * self.h);
        for y in 0..self.h {
            raw_scanlines.push(0u8); // filter type 0 (None)
            let off = y * self.w * 4;
            raw_scanlines.extend_from_slice(&self.rgba[off..off + self.w * 4]);
        }
        let idat = zlib_compress(&raw_scanlines, 6)?;
        let mut out = Vec::with_capacity(64 + idat.len());
        out.extend_from_slice(b"\x89PNG\r\n\x1a\n");

        let mut ihdr = Vec::with_capacity(13);
        ihdr.extend_from_slice(&(self.w as u32).to_be_bytes());
        ihdr.extend_from_slice(&(self.h as u32).to_be_bytes());
        ihdr.push(8); // bit depth
        ihdr.push(6); // RGBA
        ihdr.push(0); // compression
        ihdr.push(0); // filter
        ihdr.push(0); // interlace
        push_png_chunk(&mut out, b"IHDR", &ihdr);
        push_png_chunk(&mut out, b"IDAT", &idat);
        push_png_chunk(&mut out, b"IEND", &[]);
        Ok(out)
    }
}

fn push_png_chunk(out: &mut Vec<u8>, ctype: &[u8; 4], data: &[u8]) {
    out.extend_from_slice(&(data.len() as u32).to_be_bytes());
    out.extend_from_slice(ctype);
    out.extend_from_slice(data);
    let mut crc = Crc::new();
    crc.update(ctype);
    crc.update(data);
    out.extend_from_slice(&crc.sum().to_be_bytes());
}

fn bitmap_glyph_5x7(ch: char) -> [u8; 7] {
    match ch.to_ascii_uppercase() {
        '0' => [0b01110, 0b10001, 0b10011, 0b10101, 0b11001, 0b10001, 0b01110],
        '1' => [0b00100, 0b01100, 0b00100, 0b00100, 0b00100, 0b00100, 0b01110],
        '2' => [0b01110, 0b10001, 0b00001, 0b00110, 0b01000, 0b10000, 0b11111],
        '3' => [0b11110, 0b00001, 0b00001, 0b01110, 0b00001, 0b00001, 0b11110],
        '4' => [0b00010, 0b00110, 0b01010, 0b10010, 0b11111, 0b00010, 0b00010],
        '5' => [0b11111, 0b10000, 0b11110, 0b00001, 0b00001, 0b10001, 0b01110],
        '6' => [0b00110, 0b01000, 0b10000, 0b11110, 0b10001, 0b10001, 0b01110],
        '7' => [0b11111, 0b00001, 0b00010, 0b00100, 0b01000, 0b01000, 0b01000],
        '8' => [0b01110, 0b10001, 0b10001, 0b01110, 0b10001, 0b10001, 0b01110],
        '9' => [0b01110, 0b10001, 0b10001, 0b01111, 0b00001, 0b00010, 0b01100],
        'A' => [0b01110, 0b10001, 0b10001, 0b11111, 0b10001, 0b10001, 0b10001],
        'B' => [0b11110, 0b10001, 0b10001, 0b11110, 0b10001, 0b10001, 0b11110],
        'C' => [0b01110, 0b10001, 0b10000, 0b10000, 0b10000, 0b10001, 0b01110],
        'D' => [0b11100, 0b10010, 0b10001, 0b10001, 0b10001, 0b10010, 0b11100],
        'E' => [0b11111, 0b10000, 0b10000, 0b11110, 0b10000, 0b10000, 0b11111],
        'F' => [0b11111, 0b10000, 0b10000, 0b11110, 0b10000, 0b10000, 0b10000],
        'G' => [0b01110, 0b10001, 0b10000, 0b10111, 0b10001, 0b10001, 0b01110],
        'H' => [0b10001, 0b10001, 0b10001, 0b11111, 0b10001, 0b10001, 0b10001],
        'I' => [0b01110, 0b00100, 0b00100, 0b00100, 0b00100, 0b00100, 0b01110],
        'J' => [0b00111, 0b00010, 0b00010, 0b00010, 0b10010, 0b10010, 0b01100],
        'K' => [0b10001, 0b10010, 0b10100, 0b11000, 0b10100, 0b10010, 0b10001],
        'L' => [0b10000, 0b10000, 0b10000, 0b10000, 0b10000, 0b10000, 0b11111],
        'M' => [0b10001, 0b11011, 0b10101, 0b10001, 0b10001, 0b10001, 0b10001],
        'N' => [0b10001, 0b11001, 0b10101, 0b10011, 0b10001, 0b10001, 0b10001],
        'O' => [0b01110, 0b10001, 0b10001, 0b10001, 0b10001, 0b10001, 0b01110],
        'P' => [0b11110, 0b10001, 0b10001, 0b11110, 0b10000, 0b10000, 0b10000],
        'Q' => [0b01110, 0b10001, 0b10001, 0b10001, 0b10101, 0b10010, 0b01101],
        'R' => [0b11110, 0b10001, 0b10001, 0b11110, 0b10100, 0b10010, 0b10001],
        'S' => [0b01111, 0b10000, 0b10000, 0b01110, 0b00001, 0b00001, 0b11110],
        'T' => [0b11111, 0b00100, 0b00100, 0b00100, 0b00100, 0b00100, 0b00100],
        'U' => [0b10001, 0b10001, 0b10001, 0b10001, 0b10001, 0b10001, 0b01110],
        'V' => [0b10001, 0b10001, 0b10001, 0b10001, 0b10001, 0b01010, 0b00100],
        'W' => [0b10001, 0b10001, 0b10001, 0b10001, 0b10101, 0b11011, 0b10001],
        'X' => [0b10001, 0b10001, 0b01010, 0b00100, 0b01010, 0b10001, 0b10001],
        'Y' => [0b10001, 0b10001, 0b01010, 0b00100, 0b00100, 0b00100, 0b00100],
        'Z' => [0b11111, 0b00001, 0b00010, 0b00100, 0b01000, 0b10000, 0b11111],
        '-' => [0b00000, 0b00000, 0b00000, 0b11111, 0b00000, 0b00000, 0b00000],
        '_' => [0b00000, 0b00000, 0b00000, 0b00000, 0b00000, 0b00000, 0b11111],
        '.' => [0b00000, 0b00000, 0b00000, 0b00000, 0b00000, 0b01100, 0b01100],
        ':' => [0b00000, 0b01100, 0b01100, 0b00000, 0b01100, 0b01100, 0b00000],
        '/' => [0b00001, 0b00010, 0b00010, 0b00100, 0b01000, 0b01000, 0b10000],
        '(' => [0b00010, 0b00100, 0b01000, 0b01000, 0b01000, 0b00100, 0b00010],
        ')' => [0b01000, 0b00100, 0b00010, 0b00010, 0b00010, 0b00100, 0b01000],
        '%' => [0b11001, 0b11010, 0b00010, 0b00100, 0b01000, 0b01011, 0b10011],
        '=' => [0b00000, 0b00000, 0b11111, 0b00000, 0b11111, 0b00000, 0b00000],
        '|' => [0b00100, 0b00100, 0b00100, 0b00100, 0b00100, 0b00100, 0b00100],
        '+' => [0b00000, 0b00100, 0b00100, 0b11111, 0b00100, 0b00100, 0b00000],
        '#' => [0b01010, 0b11111, 0b01010, 0b01010, 0b11111, 0b01010, 0b00000],
        ',' => [0b00000, 0b00000, 0b00000, 0b00000, 0b00100, 0b00100, 0b01000],
        _ => [0; 7],
    }
}

fn bank_color(bank_id: &str) -> [u8; 4] {
    const PALETTE: [[u8; 4]; 8] = [
        [14, 165, 233, 195],  // sky
        [20, 184, 166, 195],  // teal
        [34, 197, 94, 195],   // green
        [59, 130, 246, 195],  // blue
        [99, 102, 241, 195],  // indigo
        [245, 158, 11, 195],  // amber
        [236, 72, 153, 195],  // pink
        [6, 182, 212, 195],   // cyan
    ];
    let mut h: u32 = 2166136261;
    for b in bank_id.as_bytes() {
        h ^= *b as u32;
        h = h.wrapping_mul(16777619);
    }
    PALETTE[(h as usize) % PALETTE.len()]
}

fn render_spec_into_canvas(spec: &RenderDiagnosticSpec, w_override: Option<u32>, h_override: Option<u32>) -> Canvas {
    let w = w_override.unwrap_or(spec.width).clamp(256, 2048) as usize;
    let h = h_override.unwrap_or(spec.height).clamp(256, 2048) as usize;
    let mut c = Canvas::new(w, h, [8, 13, 26, 255]);

    // Header banner
    let header_h = if w >= 700 { 44usize } else { 32usize };
    let footer_h = 24usize;
    c.fill_rect(0, 0, w as i32 - 1, header_h as i32 - 1, [15, 23, 42, 255]);
    c.draw_line(0, header_h as i32, w as i32 - 1, header_h as i32, [30, 41, 59, 255], 1, false);
    let title = if spec.title.is_empty() { "FLOORPLAN DIAGNOSTIC" } else { spec.title.as_str() };
    let tsc = if w >= 700 { 2 } else { 1 };
    c.draw_text(12, 8, &title[..title.len().min(60)], [248, 250, 252, 255], tsc);
    if !spec.subtitle.is_empty() && w >= 700 {
        c.draw_text(12, 27, &spec.subtitle[..spec.subtitle.len().min(96)], [148, 163, 184, 255], 1);
    }

    let [x0, y0, x1, y1] = spec.die_bbox;
    let die_w = (x1 - x0).max(1.0);
    let die_h = (y1 - y0).max(1.0);
    let pad = 26.0;
    let avail_w = (w as f64 - 2.0 * pad).max(64.0);
    let avail_h = (h as f64 - header_h as f64 - footer_h as f64 - 2.0 * pad).max(64.0);
    let scale = (avail_w / die_w).min(avail_h / die_h);
    let ox = (w as f64 - die_w * scale) * 0.5;
    let oy = header_h as f64 + (h as f64 - header_h as f64 - footer_h as f64 - die_h * scale) * 0.5;

    let tx = |wx: f64| -> f64 { ox + (wx - x0) * scale };
    let ty = |wy: f64| -> f64 { oy + (y1 - wy) * scale };

    // Ghost die outer bbox (so notches stand out!)
    c.stroke_rect(
        tx(x0).round() as i32,
        ty(y1).round() as i32,
        tx(x1).round() as i32,
        ty(y0).round() as i32,
        [51, 65, 85, 255],
        1,
        true,
    );

    // Die polygon fill
    let die_poly_pts: Vec<(f64, f64)> = if spec.die_polygon.len() >= 3 {
        spec.die_polygon.iter().map(|&[px, py]| (tx(px), ty(py))).collect()
    } else {
        vec![(tx(x0), ty(y0)), (tx(x1), ty(y0)), (tx(x1), ty(y1)), (tx(x0), ty(y1))]
    };
    c.fill_polygon(&die_poly_pts, [17, 27, 46, 255]);

    // 1) Named Bays (for empty_bays & subtle background in candidate)
    for bay in &spec.bays {
        let [bx0, by0, bx1, by1] = bay.bbox;
        let px0 = tx(bx0).round() as i32;
        let py0 = ty(by1).round() as i32;
        let px1 = tx(bx1).round() as i32;
        let py1 = ty(by0).round() as i32;
        let fill = if bay.is_analog_cavity {
            [168, 85, 247, 26]
        } else {
            [56, 189, 248, 22]
        };
        let border = if bay.is_analog_cavity {
            [192, 132, 252, 180]
        } else {
            [56, 189, 248, 170]
        };
        c.fill_rect(px0, py0, px1, py1, fill);
        c.stroke_rect(px0, py0, px1, py1, border, 1, true);
        let lbl = if bay.label.is_empty() { bay.bay_id.as_str() } else { bay.label.as_str() };
        if (px1 - px0) >= 34 && (py1 - py0) >= 18 {
            let bsc = if (px1 - px0) >= 90 && (py1 - py0) >= 36 && spec.mode == "empty_bays" { 2 } else { 1 };
            c.draw_text_centered((px0 + px1) / 2, (py0 + py1) / 2, lbl, [224, 242, 254, 235], bsc);
        }
    }

    // 2) Golden mode: routing congestion hotspots (>= 85%) in crisp red contours
    for &[hx0, hy0, hx1, hy1, _pct] in &spec.congestion_hotspots {
        c.fill_rect_hatched(
            tx(hx0).round() as i32,
            ty(hy1).round() as i32,
            tx(hx1).round() as i32,
            ty(hy0).round() as i32,
            [239, 68, 68, 45],
            [248, 113, 113, 150],
            8,
        );
        c.stroke_rect(
            tx(hx0).round() as i32,
            ty(hy1).round() as i32,
            tx(hx1).round() as i32,
            ty(hy0).round() as i32,
            [248, 113, 113, 220],
            1,
            false,
        );
    }

    // 3) Analog / Hard IPs first (exact polygon + exact dashed halo sub-rects)
    for m in &spec.macros {
        if m.kind.eq_ignore_ascii_case("sram") {
            continue;
        }
        let o = normalize_def_orient(&m.orient);
        let (ow, oh) = oriented_size(m.width_um, m.height_um, o);
        let local_b = macro_body_rects_local(&m.polygon, m.width_um, m.height_um, o);
        let world_b = shift_rects(&local_b, m.x, m.y);
        let world_h = expand_rects_halo(&world_b, m.halo_um);

        for &hr in &world_h {
            c.fill_rect(
                tx(hr[0]).round() as i32,
                ty(hr[3]).round() as i32,
                tx(hr[2]).round() as i32,
                ty(hr[1]).round() as i32,
                [168, 85, 247, 36],
            );
            c.stroke_rect(
                tx(hr[0]).round() as i32,
                ty(hr[3]).round() as i32,
                tx(hr[2]).round() as i32,
                ty(hr[1]).round() as i32,
                [192, 132, 252, 150],
                1,
                true,
            );
        }
        if m.polygon.len() >= 3 {
            let wpoly: Vec<(f64, f64)> = m
                .polygon
                .iter()
                .map(|&[u, v]| {
                    let (wx, wy) = transform_local_point(u, v, m.width_um, m.height_um, o, m.x, m.y);
                    (tx(wx), ty(wy))
                })
                .collect();
            c.fill_polygon(&wpoly, [109, 40, 217, 175]);
            c.stroke_polygon(&wpoly, [221, 214, 254, 255], 2, false);
        } else {
            c.fill_rect(
                tx(m.x).round() as i32,
                ty(m.y + oh).round() as i32,
                tx(m.x + ow).round() as i32,
                ty(m.y).round() as i32,
                [109, 40, 217, 175],
            );
            c.stroke_rect(
                tx(m.x).round() as i32,
                ty(m.y + oh).round() as i32,
                tx(m.x + ow).round() as i32,
                ty(m.y).round() as i32,
                [221, 214, 254, 255],
                2,
                false,
            );
        }
        let lbl = if !m.label.is_empty() { m.label.as_str() } else { "ANALOG" };
        // Place label inside the largest sub-rect of this Analog IP so it never lands in a concave cavity
        if let Some(best_r) = world_b
            .iter()
            .max_by(|a, b| ((a[2] - a[0]) * (a[3] - a[1])).total_cmp(&((b[2] - b[0]) * (b[3] - b[1]))))
        {
            let cx = tx(0.5 * (best_r[0] + best_r[2])).round() as i32;
            let cy = ty(0.5 * (best_r[1] + best_r[3])).round() as i32;
            c.draw_text_centered(cx, cy, &lbl[..lbl.len().min(16)], [245, 243, 255, 255], 1);
        }
    }

    // 4) SRAMs colored by bank_id + bright yellow pin-edge bars (#facc15)
    for m in &spec.macros {
        if !m.kind.eq_ignore_ascii_case("sram") {
            continue;
        }
        let o = normalize_def_orient(&m.orient);
        let (ow, oh) = oriented_size(m.width_um, m.height_um, o);
        let col = bank_color(if m.bank_id.is_empty() { &m.inst_name } else { &m.bank_id });
        let [hl, hb, hr, ht] = m.halo_um;
        if hl > 0.0 || hb > 0.0 || hr > 0.0 || ht > 0.0 {
            c.stroke_rect(
                tx(m.x - hl).round() as i32,
                ty(m.y + oh + ht).round() as i32,
                tx(m.x + ow + hr).round() as i32,
                ty(m.y - hb).round() as i32,
                [col[0], col[1], col[2], 110],
                1,
                true,
            );
        }
        let rx0 = tx(m.x).round() as i32;
        let ry0 = ty(m.y + oh).round() as i32;
        let rx1 = tx(m.x + ow).round() as i32;
        let ry1 = ty(m.y).round() as i32;
        c.fill_rect(rx0, ry0, rx1, ry1, col);
        c.stroke_rect(rx0, ry0, rx1, ry1, [224, 242, 254, 230], 1, false);

        // Bright yellow pin-edge bars (3px thick) so VLM sees pin facing at a glance!
        let pin_col = [250, 204, 21, 255];
        for pe in &m.pin_edges {
            match pe.as_str() {
                "left" => c.fill_rect(rx0, ry0 + 2, (rx0 + 3).min(rx1), ry1 - 2, pin_col),
                "right" => c.fill_rect((rx1 - 3).max(rx0), ry0 + 2, rx1, ry1 - 2, pin_col),
                "top" => c.fill_rect(rx0 + 2, ry0, rx1 - 2, (ry0 + 3).min(ry1), pin_col),
                "bottom" => c.fill_rect(rx0 + 2, (ry1 - 3).max(ry0), rx1 - 2, ry1, pin_col),
                _ => {}
            }
        }
        let lbl = if !m.label.is_empty() { m.label.as_str() } else { m.bank_id.as_str() };
        if !lbl.is_empty() && (rx1 - rx0) >= 24 && (ry1 - ry0) >= 12 {
            c.draw_text_centered((rx0 + rx1) / 2, (ry0 + ry1) / 2, &lbl[..lbl.len().min(6)], [255, 255, 255, 255], 1);
        }
    }

    // 5) Top-12 Dataflow Flylines
    let max_w = spec.flylines.iter().map(|f| f.weight).fold(1.0f64, f64::max);
    for f in spec.flylines.iter().take(12) {
        let alpha = (90.0 + 130.0 * (f.weight / max_w).clamp(0.0, 1.0)) as u8;
        c.draw_line(
            tx(f.x0).round() as i32,
            ty(f.y0).round() as i32,
            tx(f.x1).round() as i32,
            ty(f.y1).round() as i32,
            [34, 211, 238, alpha],
            if f.weight >= max_w * 0.6 { 2 } else { 1 },
            false,
        );
    }

    // 6) Candidate warning boxes (sliver / channel / oob)
    for &[wx0, wy0, wx1, wy1] in &spec.warning_boxes {
        c.fill_rect_hatched(
            tx(wx0).round() as i32,
            ty(wy1).round() as i32,
            tx(wx1).round() as i32,
            ty(wy0).round() as i32,
            [239, 68, 68, 55],
            [252, 165, 165, 210],
            6,
        );
        c.stroke_rect(
            tx(wx0).round() as i32,
            ty(wy1).round() as i32,
            tx(wx1).round() as i32,
            ty(wy0).round() as i32,
            [239, 68, 68, 255],
            2,
            false,
        );
    }

    // 7) Boundary IO ports
    for p in spec.ports.iter().take(48) {
        let px = tx(p.x).round() as i32;
        let py = ty(p.y).round() as i32;
        c.fill_rect(px - 3, py - 3, px + 3, py + 3, [251, 146, 60, 255]);
    }

    // Re-stroke Die polygon crisply on top
    c.stroke_polygon(&die_poly_pts, [56, 189, 248, 255], 2, false);

    // Legend footer
    let fy = (h - footer_h + 7) as i32;
    c.draw_text(
        12,
        fy,
        "CYAN:DIE  PURPLE:ANALOG  COLOR:SRAM-BANK  YELLOW-BAR:PIN-EDGE  RED:WARN/CONG",
        [148, 163, 184, 255],
        1,
    );
    c
}

/// Renders a single diagnostic floorplan PNG (`bytes`) from JSON spec.
#[pyfunction]
#[pyo3(signature = (spec_json))]
pub fn render_floorplan_diagnostic_png_rs<'py>(
    py: Python<'py>,
    spec_json: &str,
) -> PyResult<Py<PyBytes>> {
    let spec: RenderDiagnosticSpec = serde_json::from_str(spec_json)
        .map_err(|e| PyValueError::new_err(format!("Invalid render spec JSON: {e}")))?;
    let png = py
        .allow_threads(|| {
            let canvas = render_spec_into_canvas(&spec, None, None);
            canvas.encode_png()
        })
        .map_err(PyValueError::new_err)?;
    Ok(PyBytes::new(py, &png).into())
}

/// Renders up to 4 diagnostic specs into a single 2x2 composite PNG (for single-image VLM mode)
/// and returns `(png_bytes, base64_data_uri)`.
#[pyfunction]
#[pyo3(signature = (specs_json, panel_width=768, panel_height=768))]
pub fn render_floorplan_composite_png_rs<'py>(
    py: Python<'py>,
    specs_json: Vec<String>,
    panel_width: u32,
    panel_height: u32,
) -> PyResult<(Py<PyBytes>, String)> {
    if specs_json.is_empty() {
        return Err(PyValueError::new_err("At least one render spec is required."));
    }
    let mut specs = Vec::with_capacity(specs_json.len().min(4));
    for s in specs_json.iter().take(4) {
        let sp: RenderDiagnosticSpec = serde_json::from_str(s)
            .map_err(|e| PyValueError::new_err(format!("Invalid panel spec JSON: {e}")))?;
        specs.push(sp);
    }
    let pw = panel_width.clamp(320, 1024);
    let ph = panel_height.clamp(320, 1024);

    let (png, data_uri) = py
        .allow_threads(|| -> Result<(Vec<u8>, String), String> {
            let cols = if specs.len() == 1 { 1 } else { 2 };
            let rows = if specs.len() <= 2 { 1 } else { 2 };
            let gap = 8usize;
            let total_w = cols * pw as usize + (cols - 1) * gap;
            let total_h = rows * ph as usize + (rows - 1) * gap;
            let mut root = Canvas::new(total_w, total_h, [30, 41, 59, 255]);
            for (idx, sp) in specs.iter().enumerate() {
                let c = render_spec_into_canvas(sp, Some(pw), Some(ph));
                let col = idx % cols;
                let row = idx / cols;
                root.blit_from(&c, col * (pw as usize + gap), row * (ph as usize + gap));
            }
            let png = root.encode_png()?;
            let b64 = base64::engine::general_purpose::STANDARD.encode(&png);
            Ok((png, format!("data:image/png;base64,{b64}")))
        })
        .map_err(PyValueError::new_err)?;
    Ok((PyBytes::new(py, &png).into(), data_uri))
}
