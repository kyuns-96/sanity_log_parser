use pyo3::exceptions::PyValueError;
use pyo3::prelude::*;
use pyo3::types::{PyBytes, PyList};
use rayon::prelude::*;

use crate::util::{
    build_pool, encode_front_coded_uvar, push_svarint, push_uvarint, zlib_compress,
};

/// Parallel Rust row-wise Sub-delta + zlib + stats encoder for `DAFPRTG1` routing layers.
/// Returns `[(comp_bytes, peak, mean, p95, hotspot, overflow), ...]`
#[pyfunction]
#[pyo3(signature = (layers_u8, cols, rows, compress_level, num_threads))]
pub fn encode_routing_layers_rs<'py>(
    py: Python<'py>,
    layers_u8: Vec<Vec<u8>>,
    cols: usize,
    rows: usize,
    compress_level: u32,
    num_threads: usize,
) -> PyResult<Py<PyList>> {
    let expected = cols * rows;
    let res = py
        .allow_threads(|| -> Result<Vec<(Vec<u8>, u8, f64, u8, usize, usize)>, String> {
            let pool = build_pool(num_threads)?;
            pool.install(|| {
                layers_u8
                    .par_iter()
                    .map(|grid| {
                        if grid.len() != expected {
                            return Err(format!(
                                "Expected {} bytes for {}x{} routing grid, got {}.",
                                expected,
                                cols,
                                rows,
                                grid.len()
                            ));
                        }
                        let mut delta = vec![0u8; expected];
                        let mut hist = [0usize; 256];
                        for y in 0..rows {
                            let off = y * cols;
                            let mut prev = 0u8;
                            for x in 0..cols {
                                let cur = grid[off + x];
                                hist[cur as usize] += 1;
                                delta[off + x] = cur.wrapping_sub(prev);
                                prev = cur;
                            }
                        }
                        let comp = zlib_compress(&delta, compress_level)?;
                        let non_zero = expected.saturating_sub(hist[0]);
                        if non_zero == 0 {
                            return Ok((comp, 0u8, 0.0f64, 0u8, 0usize, 0usize));
                        }
                        let mut peak = 0u8;
                        let mut total: u64 = 0;
                        let mut hotspot = 0usize;
                        let mut overflow = 0usize;
                        for v in 1..=255usize {
                            let cnt = hist[v];
                            if cnt > 0 {
                                peak = v as u8;
                                total += (v as u64) * (cnt as u64);
                                if v >= 85 {
                                    hotspot += cnt;
                                }
                                if v > 100 {
                                    overflow += cnt;
                                }
                            }
                        }
                        let target = ((non_zero * 95 + 99) / 100).max(1);
                        let mut acc = 0usize;
                        let mut p95 = peak;
                        for v in 1..=255usize {
                            acc += hist[v];
                            if acc >= target {
                                p95 = v as u8;
                                break;
                            }
                        }
                        let mean = ((total as f64) / (non_zero as f64) * 10.0).round() / 10.0;
                        Ok((comp, peak, mean, p95, hotspot, overflow))
                    })
                    .collect()
            })
        })
        .map_err(PyValueError::new_err)?;

    let out = PyList::empty(py);
    for (comp, peak, mean, p95, hotspot, overflow) in res {
        out.append((PyBytes::new(py, &comp).unbind(), peak, mean, p95, hotspot, overflow))?;
    }
    Ok(out.unbind())
}

/// Parallel Rust PMK (`DAFPPMK1`) block encoder.
/// Input per block: `(parents: Vec<Vec<u8>>, parent_ids_le: Vec<u8>, leaves: Vec<Vec<u8>>, xs_le: Vec<u8>, ys_le: Vec<u8>, sids_le: Vec<u8>, kinds: Vec<u8>)`
#[pyfunction]
#[pyo3(signature = (blocks, compress_level, num_threads))]
pub fn encode_pmk_blocks_rs<'py>(
    py: Python<'py>,
    blocks: Vec<(Vec<Vec<u8>>, Vec<u8>, Vec<Vec<u8>>, Vec<u8>, Vec<u8>, Vec<u8>, Vec<u8>)>,
    compress_level: u32,
    num_threads: usize,
) -> PyResult<Py<PyList>> {
    let res = py
        .allow_threads(|| -> Result<Vec<(Vec<u8>, usize)>, String> {
            let pool = build_pool(num_threads)?;
            pool.install(|| {
                blocks
                    .par_iter()
                    .map(|(parents, pids_le, leaves, xs_le, ys_le, sids_le, kinds)| {
                        let n_cells = leaves.len();
                        let n_parents = parents.len();
                        let mut raw = Vec::with_capacity(
                            12 + n_parents * 32 + pids_le.len() + n_cells * 16 + xs_le.len() + ys_le.len() + sids_le.len() + kinds.len(),
                        );
                        raw.extend_from_slice(&(n_cells as u32).to_le_bytes());
                        raw.extend_from_slice(&(n_parents as u32).to_le_bytes());
                        raw.extend_from_slice(&0u32.to_le_bytes());
                        for pb in parents {
                            raw.extend_from_slice(&(pb.len() as u16).to_le_bytes());
                            raw.extend_from_slice(pb);
                        }
                        raw.extend_from_slice(pids_le);
                        let mut prev: &[u8] = &[];
                        for lb in leaves {
                            let max_p = prev.len().min(lb.len()).min(65535);
                            let mut plen = 0usize;
                            while plen < max_p && prev[plen] == lb[plen] {
                                plen += 1;
                            }
                            let suf = &lb[plen..];
                            raw.extend_from_slice(&(plen as u16).to_le_bytes());
                            raw.extend_from_slice(&(suf.len() as u16).to_le_bytes());
                            raw.extend_from_slice(suf);
                            prev = lb;
                        }
                        raw.extend_from_slice(xs_le);
                        raw.extend_from_slice(ys_le);
                        raw.extend_from_slice(sids_le);
                        raw.extend_from_slice(kinds);
                        let comp = zlib_compress(&raw, compress_level)?;
                        Ok((comp, raw.len()))
                    })
                    .collect()
            })
        })
        .map_err(PyValueError::new_err)?;

    let out = PyList::empty(py);
    for (comp, rlen) in res {
        out.append((PyBytes::new(py, &comp).unbind(), rlen))?;
    }
    Ok(out.unbind())
}

/// Fast Rust `PINT` v1 template table encoder for `DAFPPIN1`.
#[pyfunction]
#[pyo3(signature = (templates_dbu, coord_gcd_dbu, compress_level))]
pub fn encode_pin_templates_rs<'py>(
    py: Python<'py>,
    templates_dbu: Vec<(i64, i64, Vec<(String, u8, u8, Vec<(u8, bool, Vec<i64>)>)>)>,
    coord_gcd_dbu: i64,
    compress_level: u32,
) -> PyResult<(Py<PyBytes>, usize, usize, usize, usize)> {
    let (comp, raw_len, p_cnt, r_cnt, k_cnt) = py
        .allow_threads(|| -> Result<(Vec<u8>, usize, usize, usize, usize), String> {
            let g = coord_gcd_dbu.max(1);
            let mut pin_names: Vec<String> = Vec::new();
            let mut seen_pn = rustc_hash::FxHashSet::default();
            for (_, _, pins) in &templates_dbu {
                for (pn, _, _, _) in pins {
                    if seen_pn.insert(pn.clone()) {
                        pin_names.push(pn.clone());
                    }
                }
            }
            pin_names.sort();
            let mut pn_id: rustc_hash::FxHashMap<&str, u64> = rustc_hash::FxHashMap::default();
            for (i, pn) in pin_names.iter().enumerate() {
                pn_id.insert(pn.as_str(), i as u64);
            }

            let t_cnt = templates_dbu.len();
            let mut tmpl_w = Vec::with_capacity(t_cnt);
            let mut tmpl_h = Vec::with_capacity(t_cnt);
            let mut tmpl_pc = Vec::with_capacity(t_cnt);
            let mut pin_nids = Vec::new();
            let mut pin_flags = Vec::new();
            let mut pin_sc = Vec::new();
            let mut shape_meta = Vec::new();
            let mut rect_x0 = Vec::new();
            let mut rect_y0 = Vec::new();
            let mut rect_w = Vec::new();
            let mut rect_h = Vec::new();
            let mut poly_pt_counts = Vec::new();
            let mut poly_dx = Vec::new();
            let mut poly_dy = Vec::new();

            for (w_dbu, h_dbu, pins) in &templates_dbu {
                tmpl_w.push((w_dbu / g).max(0) as u64);
                tmpl_h.push((h_dbu / g).max(0) as u64);
                tmpl_pc.push(pins.len() as u64);
                for (pn, dc, uc, shapes) in pins {
                    pin_nids.push(pn_id[pn.as_str()]);
                    pin_flags.push((dc & 3) | ((uc & 3) << 2));
                    pin_sc.push(shapes.len() as u64);
                    for (lidx, is_poly, coords) in shapes {
                        shape_meta.push((lidx & 0x7F) | if *is_poly { 0x80 } else { 0 });
                        if !*is_poly {
                            let x0 = coords[0].div_euclid(g);
                            let y0 = coords[1].div_euclid(g);
                            let x1 = coords[2].div_euclid(g);
                            let y1 = coords[3].div_euclid(g);
                            rect_x0.push(x0);
                            rect_y0.push(y0);
                            rect_w.push((x1 - x0).max(0) as u64);
                            rect_h.push((y1 - y0).max(0) as u64);
                        } else {
                            let n_pts = coords.len() >> 1;
                            poly_pt_counts.push(n_pts as u64);
                            let mut px = 0i64;
                            let mut py = 0i64;
                            for k in 0..n_pts {
                                let cx = coords[k * 2].div_euclid(g);
                                let cy = coords[k * 2 + 1].div_euclid(g);
                                poly_dx.push(cx - px);
                                poly_dy.push(cy - py);
                                px = cx;
                                py = cy;
                            }
                        }
                    }
                }
            }

            let p_cnt = pin_nids.len();
            let r_cnt = rect_x0.len();
            let k_cnt = poly_pt_counts.len();

            let mut raw = Vec::with_capacity(24 + p_cnt * 8 + r_cnt * 12);
            raw.extend_from_slice(b"PINT");
            raw.extend_from_slice(&1u32.to_le_bytes());
            raw.extend_from_slice(&(t_cnt as u32).to_le_bytes());
            raw.extend_from_slice(&(p_cnt as u32).to_le_bytes());
            raw.extend_from_slice(&(r_cnt as u32).to_le_bytes());
            raw.extend_from_slice(&(k_cnt as u32).to_le_bytes());

            push_uvarint(&mut raw, pin_names.len() as u64);
            for pn in &pin_names {
                push_uvarint(&mut raw, pn.len() as u64);
            }
            for pn in &pin_names {
                raw.extend_from_slice(pn.as_bytes());
            }
            for &v in &tmpl_w { push_uvarint(&mut raw, v); }
            for &v in &tmpl_h { push_uvarint(&mut raw, v); }
            for &v in &tmpl_pc { push_uvarint(&mut raw, v); }
            for &v in &pin_nids { push_uvarint(&mut raw, v); }
            raw.extend_from_slice(&pin_flags);
            for &v in &pin_sc { push_uvarint(&mut raw, v); }
            raw.extend_from_slice(&shape_meta);
            for &v in &rect_x0 { push_svarint(&mut raw, v); }
            for &v in &rect_y0 { push_svarint(&mut raw, v); }
            for &v in &rect_w { push_uvarint(&mut raw, v); }
            for &v in &rect_h { push_uvarint(&mut raw, v); }
            for &v in &poly_pt_counts { push_uvarint(&mut raw, v); }
            for &v in &poly_dx { push_svarint(&mut raw, v); }
            for &v in &poly_dy { push_svarint(&mut raw, v); }

            let comp = zlib_compress(&raw, compress_level)?;
            Ok((comp, raw.len(), p_cnt, r_cnt, k_cnt))
        })
        .map_err(PyValueError::new_err)?;
    Ok((PyBytes::new(py, &comp).unbind(), raw_len, p_cnt, r_cnt, k_cnt))
}

/// Fast Rust front-coded UTF-8 string column encoder for `DAAP1` / `DATIM1` / `DAFPNETL`.
#[pyfunction]
#[pyo3(signature = (items))]
pub fn encode_front_coded_uvar_rs<'py>(
    py: Python<'py>,
    items: Vec<String>,
) -> PyResult<Py<PyBytes>> {
    let encoded = py.allow_threads(|| {
        let slices: Vec<&[u8]> = items.iter().map(|s| s.as_bytes()).collect();
        let mut out = Vec::with_capacity(items.len() * 16);
        encode_front_coded_uvar(&mut out, &slices);
        out
    });
    Ok(PyBytes::new(py, &encoded).unbind())
}
