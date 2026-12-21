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
                        let mean = ((total as f64) / (non_zero as f64) * 10.0).round_ties_even() / 10.0;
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

fn encode_u8_rect_delta_zlib(
    grid: &[u8],
    stride: usize,
    x0: usize,
    y0: usize,
    tw: usize,
    th: usize,
    compress_level: u32,
) -> Result<Vec<u8>, String> {
    let mut delta = vec![0u8; tw * th];
    for ly in 0..th {
        let src_off = (y0 + ly) * stride + x0;
        let dst_off = ly * tw;
        let mut prev = 0u8;
        for lx in 0..tw {
            let cur = grid[src_off + lx];
            delta[dst_off + lx] = cur.wrapping_sub(prev);
            prev = cur;
        }
    }
    zlib_compress(&delta, compress_level)
}

/// Parallel Rust 2-level tiled pyramid encoder for `DAFPRTG1` v2 routing layers:
/// - Computes exact full-resolution stats `(peak, mean, p95, hotspot, overflow)`
/// - Builds peak-preserving Max-pool L0 overview (`ov_cols x ov_rows`) delta-zlib block
/// - Encodes non-empty L1 `tile_size x tile_size` spatial tiles as `(tx, ty, tw, th, comp_bytes)`
/// Returns `[(ov_comp, peak, mean, p95, hotspot, overflow, [(tx, ty, tw, th, tile_comp), ...]), ...]`.
#[pyfunction]
#[pyo3(signature = (layers_u8, cols, rows, ov_cols, ov_rows, tile_size, compress_level, num_threads))]
#[allow(clippy::too_many_arguments)]
pub fn encode_routing_tiles_rs<'py>(
    py: Python<'py>,
    layers_u8: Vec<Vec<u8>>,
    cols: usize,
    rows: usize,
    ov_cols: usize,
    ov_rows: usize,
    tile_size: usize,
    compress_level: u32,
    num_threads: usize,
) -> PyResult<Py<PyList>> {
    if cols == 0 || rows == 0 || ov_cols == 0 || ov_rows == 0 {
        return Err(PyValueError::new_err(
            "Routing grid and overview dimensions must be positive.",
        ));
    }
    let expected = cols
        .checked_mul(rows)
        .ok_or_else(|| PyValueError::new_err("Routing grid dimensions overflow."))?;
    let ov_len = ov_cols
        .checked_mul(ov_rows)
        .ok_or_else(|| PyValueError::new_err("Routing overview dimensions overflow."))?;
    let ts = tile_size.max(64);
    let n_tx = cols.div_ceil(ts);
    let n_ty = rows.div_ceil(ts);
    type TileOut = (usize, usize, usize, usize, Vec<u8>);
    type LayerTiledOut = (Vec<u8>, u8, f64, u8, usize, usize, Vec<TileOut>);

    let res = py
        .allow_threads(|| -> Result<Vec<LayerTiledOut>, String> {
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
                        // 1. Exact full-res histogram stats
                        let mut hist = [0usize; 256];
                        for &cur in grid.iter() {
                            hist[cur as usize] += 1;
                        }
                        let non_zero = expected.saturating_sub(hist[0]);
                        let (peak, mean, p95, hotspot, overflow) = if non_zero == 0 {
                            (0u8, 0.0f64, 0u8, 0usize, 0usize)
                        } else {
                            let mut pk = 0u8;
                            let mut tot: u64 = 0;
                            let mut hot = 0usize;
                            let mut ovf = 0usize;
                            for v in 1..=255usize {
                                let cnt = hist[v];
                                if cnt > 0 {
                                    pk = v as u8;
                                    tot += (v as u64) * (cnt as u64);
                                    if v >= 85 {
                                        hot += cnt;
                                    }
                                    if v > 100 {
                                        ovf += cnt;
                                    }
                                }
                            }
                            let target = ((non_zero * 95 + 99) / 100).max(1);
                            let mut acc = 0usize;
                            let mut p95_v = pk;
                            for v in 1..=255usize {
                                acc += hist[v];
                                if acc >= target {
                                    p95_v = v as u8;
                                    break;
                                }
                            }
                            let mn = ((tot as f64) / (non_zero as f64) * 10.0).round_ties_even() / 10.0;
                            (pk, mn, p95_v, hot, ovf)
                        };

                        // 2. Peak-preserving Max-pool L0 overview
                        let mut ov = vec![0u8; ov_len];
                        for oy in 0..ov_rows {
                            let y0 = (oy * rows) / ov_rows;
                            let y1 = (((oy + 1) * rows) / ov_rows).max(y0 + 1).min(rows);
                            let dst_row = oy * ov_cols;
                            for ox in 0..ov_cols {
                                let x0 = (ox * cols) / ov_cols;
                                let x1 = (((ox + 1) * cols) / ov_cols).max(x0 + 1).min(cols);
                                let mut mx = 0u8;
                                for sy in y0..y1 {
                                    let srow = sy * cols;
                                    for sx in x0..x1 {
                                        let v = grid[srow + sx];
                                        if v > mx {
                                            mx = v;
                                        }
                                    }
                                }
                                ov[dst_row + ox] = mx;
                            }
                        }
                        let ov_comp = encode_u8_rect_delta_zlib(&ov, ov_cols, 0, 0, ov_cols, ov_rows, compress_level)?;

                        // 3. Non-empty L1 spatial tiles (512x512)
                        let tile_coords: Vec<(usize, usize)> = (0..n_ty)
                            .flat_map(|ty| (0..n_tx).map(move |tx| (tx, ty)))
                            .collect();
                        let tiles: Result<Vec<Option<TileOut>>, String> = tile_coords
                            .par_iter()
                            .map(|&(tx, ty)| {
                                let x0 = tx * ts;
                                let y0 = ty * ts;
                                let tw = (cols - x0).min(ts);
                                let th = (rows - y0).min(ts);
                                let mut any_nz = false;
                                'scan: for ly in 0..th {
                                    let srow = (y0 + ly) * cols + x0;
                                    for lx in 0..tw {
                                        if grid[srow + lx] != 0 {
                                            any_nz = true;
                                            break 'scan;
                                        }
                                    }
                                }
                                if !any_nz {
                                    return Ok(None);
                                }
                                let comp = encode_u8_rect_delta_zlib(grid, cols, x0, y0, tw, th, compress_level)?;
                                Ok(Some((tx, ty, tw, th, comp)))
                            })
                            .collect();
                        let non_empty_tiles: Vec<TileOut> = tiles?.into_iter().flatten().collect();
                        Ok((ov_comp, peak, mean, p95, hotspot, overflow, non_empty_tiles))
                    })
                    .collect()
            })
        })
        .map_err(PyValueError::new_err)?;

    let out = PyList::empty(py);
    for (ov_comp, peak, mean, p95, hotspot, overflow, tiles) in res {
        let py_tiles = PyList::empty(py);
        for (tx, ty, tw, th, tcomp) in tiles {
            py_tiles.append((tx, ty, tw, th, PyBytes::new(py, &tcomp).unbind()))?;
        }
        out.append((
            PyBytes::new(py, &ov_comp).unbind(),
            peak,
            mean,
            p95,
            hotspot,
            overflow,
            py_tiles.unbind(),
        ))?;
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
                            if pb.len() > u16::MAX as usize {
                                return Err("PMK parent path exceeds 65535 bytes.".to_string());
                            }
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
                            if suf.len() > u16::MAX as usize {
                                return Err("PMK leaf suffix exceeds 65535 bytes.".to_string());
                            }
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
                            if coords.len() < 4 {
                                return Err("Pin rect requires 4 coordinates.".to_string());
                            }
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

/// Symmetric fast Rust front-coded UTF-8 string column decoder for `DAAP1` / `DASAN1` / `common/binary_codec.py`.
#[pyfunction]
#[pyo3(signature = (data, count))]
pub fn decode_front_coded_uvar_rs(
    py: Python<'_>,
    data: &[u8],
    count: usize,
) -> PyResult<Vec<String>> {
    let owned = data.to_vec();
    let res = py.allow_threads(|| -> Result<Vec<String>, String> {
        let len = owned.len();
        if count > len / 2 {
            return Err("Corrupt front-coded string stream.".to_string());
        }
        let mut out: Vec<String> = Vec::with_capacity(count);
        let mut pos = 0usize;
        let mut prev: Vec<u8> = Vec::with_capacity(128);
        let read_uv = |buf: &[u8], p: &mut usize| -> Result<usize, String> {
            let mut val: u64 = 0;
            let mut shift = 0u32;
            loop {
                if *p >= buf.len() {
                    return Err("Truncated varint in front-coded stream.".to_string());
                }
                let b = buf[*p];
                *p += 1;
                if shift == 63 && b > 1 {
                    return Err("Varint overflow in front-coded stream.".to_string());
                }
                val |= ((b & 0x7F) as u64) << shift;
                if (b & 0x80) == 0 {
                    return usize::try_from(val)
                        .map_err(|_| "Varint overflow in front-coded stream.".to_string());
                }
                shift += 7;
                if shift > 63 {
                    return Err("Varint overflow in front-coded stream.".to_string());
                }
            }
        };
        for _ in 0..count {
            let lcp = read_uv(&owned, &mut pos)?;
            let slen = read_uv(&owned, &mut pos)?;
            if lcp > prev.len() || slen > len.saturating_sub(pos) {
                return Err("Corrupt front-coded string stream.".to_string());
            }
            prev.truncate(lcp);
            prev.extend_from_slice(&owned[pos..pos + slen]);
            pos += slen;
            let s = std::str::from_utf8(&prev)
                .map_err(|e| format!("Invalid UTF-8 in front-coded string: {e}"))?
                .to_owned();
            out.push(s);
        }
        if pos != len {
            return Err("Trailing bytes in front-coded string stream.".to_string());
        }
        Ok(out)
    });
    res.map_err(PyValueError::new_err)
}

/// Parallel Rust normalization (`u32` or `u64` LE DBU length grids -> `u8` 0..255%) + ALL/H/V aggregate builder
/// for `common/floorplan/routing_extractor.py:_finalize_routing_pack_from_grids`.
#[pyfunction]
#[pyo3(signature = (grid_bytes_list, bin_caps, dirs, n_bins, num_threads))]
pub fn normalize_and_aggregate_routing_grids_rs<'py>(
    py: Python<'py>,
    grid_bytes_list: Vec<Py<PyBytes>>,
    bin_caps: Vec<Option<f64>>,
    dirs: Vec<u8>,
    n_bins: usize,
    num_threads: usize,
) -> PyResult<(Vec<Py<PyBytes>>, Py<PyBytes>, Py<PyBytes>, Py<PyBytes>)> {
    enum GridBuf {
        U32(Vec<u8>),
        U64(Vec<u8>),
    }
    impl GridBuf {
        #[inline]
        fn read_u64(&self, idx: usize) -> u64 {
            match self {
                Self::U32(buf) => {
                    let o = idx * 4;
                    u32::from_le_bytes([buf[o], buf[o + 1], buf[o + 2], buf[o + 3]]) as u64
                }
                Self::U64(buf) => {
                    let o = idx * 8;
                    u64::from_le_bytes([
                        buf[o],
                        buf[o + 1],
                        buf[o + 2],
                        buf[o + 3],
                        buf[o + 4],
                        buf[o + 5],
                        buf[o + 6],
                        buf[o + 7],
                    ])
                }
            }
        }
    }

    let n_layers = grid_bytes_list.len();
    if bin_caps.len() != n_layers || dirs.len() != n_layers {
        return Err(PyValueError::new_err("Mismatched layer metadata lengths."));
    }
    let expected_u32 = n_bins.checked_mul(4).ok_or_else(|| PyValueError::new_err("n_bins overflow"))?;
    let expected_u64 = n_bins.checked_mul(8).ok_or_else(|| PyValueError::new_err("n_bins overflow"))?;
    let owned_grids: Vec<GridBuf> = grid_bytes_list
        .iter()
        .map(|b| {
            let sl = b.as_bytes(py);
            if sl.len() == expected_u64 {
                Ok(GridBuf::U64(sl.to_vec()))
            } else if sl.len() == expected_u32 {
                Ok(GridBuf::U32(sl.to_vec()))
            } else {
                Err(PyValueError::new_err(format!(
                    "Expected {expected_u32} (u32) or {expected_u64} (u64) grid bytes, got {}",
                    sl.len()
                )))
            }
        })
        .collect::<PyResult<Vec<_>>>()?;

    let res = py.allow_threads(|| -> Result<(Vec<Vec<u8>>, Vec<u8>, Vec<u8>, Vec<u8>), String> {
        let eff = if num_threads == 0 {
            std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4).min(16)
        } else {
            num_threads.clamp(1, 32)
        };
        let pool = build_pool(eff)?;

        let metal_u8: Vec<Vec<u8>> = pool.install(|| {
            (0..n_layers)
                .into_par_iter()
                .map(|li| {
                    let g = &owned_grids[li];
                    let mut out = vec![0u8; n_bins];
                    if let Some(cap) = bin_caps[li] {
                        if cap > 0.0 {
                            let scale = 100.0 / cap;
                            for i in 0..n_bins {
                                let v = g.read_u64(i);
                                if v != 0 {
                                    let pct = ((v as f64) * scale + 0.5) as u64;
                                    out[i] = if pct > 255 {
                                        255
                                    } else if pct == 0 {
                                        1
                                    } else {
                                        pct as u8
                                    };
                                }
                            }
                            return out;
                        }
                    }
                    // Fallback when TRACKS pitch missing: map P99 non-zero bin to 90%
                    let mut nz: Vec<u64> = Vec::new();
                    for i in 0..n_bins {
                        let v = g.read_u64(i);
                        if v != 0 {
                            nz.push(v);
                        }
                    }
                    if nz.is_empty() {
                        return out;
                    }
                    let k = ((nz.len() as f64) * 0.99) as usize;
                    let k_clamped = k.min(nz.len() - 1);
                    let (_, p99_ref, _) = nz.select_nth_unstable(k_clamped);
                    let p99 = *p99_ref;
                    if p99 == 0 {
                        return out;
                    }
                    let scale = 90.0 / (p99 as f64);
                    for i in 0..n_bins {
                        let v = g.read_u64(i);
                        if v != 0 {
                            let pct = ((v as f64) * scale + 0.5) as u64;
                            out[i] = if pct > 255 {
                                255
                            } else if pct == 0 {
                                1
                            } else {
                                pct as u8
                            };
                        }
                    }
                    out
                })
                .collect()
        });

        let build_agg = |subset: &[usize]| -> Vec<u8> {
            let mut out = vec![0u8; n_bins];
            if subset.is_empty() || n_bins == 0 {
                return out;
            }
            let all_have_cap = subset.iter().all(|&i| bin_caps[i].map_or(false, |c| c > 0.0));
            if all_have_cap {
                let total_cap: f64 = subset.iter().map(|&i| bin_caps[i].unwrap_or(0.0)).sum();
                let scale = 100.0 / total_cap.max(1e-6);
                let chunk_sz = (n_bins / (eff * 2).max(1)).max(4096);
                pool.install(|| {
                    out.par_chunks_mut(chunk_sz).enumerate().for_each(|(ci, ch)| {
                        let base = ci * chunk_sz;
                        for (off, dst) in ch.iter_mut().enumerate() {
                            let idx = base + off;
                            let mut s_dbu: u128 = 0;
                            for &li in subset {
                                s_dbu += owned_grids[li].read_u64(idx) as u128;
                            }
                            if s_dbu != 0 {
                                let pct = ((s_dbu as f64) * scale + 0.5) as u64;
                                *dst = if pct > 255 {
                                    255
                                } else if pct == 0 {
                                    1
                                } else {
                                    pct as u8
                                };
                            }
                        }
                    });
                });
            } else {
                let n_g = subset.len() as f64;
                let chunk_sz = (n_bins / (eff * 2).max(1)).max(4096);
                pool.install(|| {
                    out.par_chunks_mut(chunk_sz).enumerate().for_each(|(ci, ch)| {
                        let base = ci * chunk_sz;
                        for (off, dst) in ch.iter_mut().enumerate() {
                            let idx = base + off;
                            let mut s_pct: u32 = 0;
                            for &li in subset {
                                s_pct += metal_u8[li][idx] as u32;
                            }
                            if s_pct != 0 {
                                let v = ((s_pct as f64) / n_g + 0.5) as u32;
                                *dst = v.min(255) as u8;
                            }
                        }
                    });
                });
            }
            out
        };

        let all_idx: Vec<usize> = (0..n_layers).collect();
        let h_idx: Vec<usize> = (0..n_layers).filter(|&i| dirs[i] == 0).collect();
        let v_idx: Vec<usize> = (0..n_layers).filter(|&i| dirs[i] == 1).collect();
        let all_u8 = build_agg(&all_idx);
        let h_u8 = build_agg(&h_idx);
        let v_u8 = build_agg(&v_idx);
        Ok((metal_u8, all_u8, h_u8, v_u8))
    });

    let (metal_u8, all_u8, h_u8, v_u8) = res.map_err(PyValueError::new_err)?;
    let py_metals: Vec<Py<PyBytes>> = metal_u8.into_iter().map(|v| PyBytes::new(py, &v).unbind()).collect();
    Ok((
        py_metals,
        PyBytes::new(py, &all_u8).unbind(),
        PyBytes::new(py, &h_u8).unbind(),
        PyBytes::new(py, &v_u8).unbind(),
    ))
}
