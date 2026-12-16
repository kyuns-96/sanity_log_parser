//! Bounded-depth ECO overlay for unified `DAFPNETL` v2 netlist packs (`NLDG` v1 + `NLTB` v1).
//!
//! Mirrors `net_overlay.rs` for connectivity graphs:
//! - Canonical per-net BLAKE2b-64 hash covering `(net_name, net_flags, sorted connections +
//!   connected instance master/logic_kind/quantized coords + pin_dir_role + pin_offsets)`.
//! - Canonical per-orphan BLAKE2b-64 hash covering `(inst_name, master, logic_kind, x_um, y_um)`.
//! - `NLDG` v1 (`artifact_type = 4`, zlib) compact 12-byte/item digest shards (`<= 250,000` items/shard,
//!   strictly `<= 3.4 MiB` compressed) for active anchors (`depth < max_depth`).
//! - `NLTB` v1 (`artifact_type = 3`, zlib) per-ancestor-layer 1-bit tombstone bitsets for both
//!   ancestor nets and ancestor orphans (`0=ALL_ALIVE`, `1=BITSET`, `2=ALL_DEAD`).

use flate2::read::ZlibDecoder;
use pyo3::exceptions::PyValueError;
use pyo3::prelude::*;
use pyo3::types::{PyBytes, PyDict, PyList};
use rayon::prelude::*;
use rustc_hash::FxHashMap;
use std::collections::HashMap;
use std::io::Read;

use crate::netlist_extract::{
    encode_nlc2_chunk_pub, parse_def_netlist_to_parsed_pub, ParsedDefNetlist,
    CDC_MAX_CHUNK_RAW_BYTES, CDC_MIN_CHUNK_RAW_BYTES, CDC_TARGET_CHUNK_RAW_BYTES,
    NETLIST_PACK_FORMAT_VERSION, NETLIST_PACK_MAGIC,
};
use crate::util::{
    blake2b_var, build_pool, pack_dafp_frame, quantize_coord_u16, sha256_hex, should_cut_cdc_key,
    zlib_compress,
};

pub const NETLIST_ARTIFACT_TYPE_TOMBSTONE: u16 = 3;
pub const NETLIST_ARTIFACT_TYPE_DIGEST: u16 = 4;

const NLDG_MAGIC: &[u8; 4] = b"NLDG";
const NLDG_VERSION: u16 = 1;
const NLDG_MAX_ITEMS_PER_SHARD: usize = 250_000;

const NLTB_MAGIC: &[u8; 4] = b"NLTB";
const NLTB_VERSION: u16 = 1;

const TOMB_MODE_ALL_ALIVE: u8 = 0;
const TOMB_MODE_BITSET: u8 = 1;
const TOMB_MODE_ALL_DEAD: u8 = 2;

const MAX_DIGEST_RAW_BYTES: usize = 32 * 1024 * 1024;

#[inline]
fn pack_layer_idx(depth: u8, idx: u32) -> u32 {
    (((depth as u32) & 0x0F) << 28) | (idx & 0x0FFF_FFFF)
}

#[inline]
fn unpack_layer_idx(v: u32) -> (u8, u32) {
    (((v >> 28) & 0x0F) as u8, v & 0x0FFF_FFFF)
}

fn canonical_net_hash(
    net_name: &str,
    net_flags: u8,
    conns: &[(String, String, u8, i64, i64)],
    inst_meta: &FxHashMap<String, (String, u8, f64, f64)>,
    has_coords: bool,
    has_pin_offsets: bool,
    die_bbox: (f64, f64, f64, f64),
) -> u64 {
    let mut buf = Vec::with_capacity(64 + net_name.len() + conns.len() * 48);
    buf.extend_from_slice(b"NLN2\0");
    buf.extend_from_slice(&(net_name.len() as u32).to_le_bytes());
    buf.extend_from_slice(net_name.as_bytes());
    buf.push(net_flags);
    buf.push(if has_coords { 1 } else { 0 } | if has_pin_offsets { 2 } else { 0 });

    // Sort connections canonically so DEF/Verilog statement order never causes spurious diffs
    let mut order: Vec<usize> = (0..conns.len()).collect();
    order.sort_unstable_by(|&a, &b| {
        let ca = &conns[a];
        let cb = &conns[b];
        ca.0.cmp(&cb.0)
            .then_with(|| ca.1.cmp(&cb.1))
            .then_with(|| ca.2.cmp(&cb.2))
            .then_with(|| ca.3.cmp(&cb.3))
            .then_with(|| ca.4.cmp(&cb.4))
    });
    buf.extend_from_slice(&(order.len() as u32).to_le_bytes());
    let (bx0, by0, bx1, by1) = die_bbox;
    for idx in order {
        let (iname, pname, dr, dx_q, dy_q) = &conns[idx];
        buf.extend_from_slice(&(iname.len() as u32).to_le_bytes());
        buf.extend_from_slice(iname.as_bytes());
        if let Some((master, lk, cx, cy)) = inst_meta.get(iname) {
            buf.extend_from_slice(&(master.len() as u32).to_le_bytes());
            buf.extend_from_slice(master.as_bytes());
            buf.push(*lk);
            if has_coords {
                buf.extend_from_slice(&quantize_coord_u16(*cx, bx0, bx1).to_le_bytes());
                buf.extend_from_slice(&quantize_coord_u16(*cy, by0, by1).to_le_bytes());
            }
        } else {
            buf.extend_from_slice(&0u32.to_le_bytes());
            buf.push(0u8);
        }
        buf.extend_from_slice(&(pname.len() as u32).to_le_bytes());
        buf.extend_from_slice(pname.as_bytes());
        buf.push(*dr);
        if has_pin_offsets {
            buf.extend_from_slice(&dx_q.to_le_bytes());
            buf.extend_from_slice(&dy_q.to_le_bytes());
        }
    }
    u64::from_le_bytes(blake2b_var::<8>(&buf))
}

fn canonical_orphan_hash(row: &(String, String, u8, f64, f64), has_coords: bool) -> u64 {
    let mut buf = Vec::with_capacity(64 + row.0.len() + row.1.len());
    buf.extend_from_slice(b"NLO2\0");
    buf.extend_from_slice(&(row.0.len() as u32).to_le_bytes());
    buf.extend_from_slice(row.0.as_bytes());
    buf.extend_from_slice(&(row.1.len() as u32).to_le_bytes());
    buf.extend_from_slice(row.1.as_bytes());
    buf.push(row.2);
    if has_coords {
        // round3 coords already stored on orphan_rows -> quantize to exact millis (i64)
        let xm = (row.3 * 1000.0).round() as i64;
        let ym = (row.4 * 1000.0).round() as i64;
        buf.extend_from_slice(&xm.to_le_bytes());
        buf.extend_from_slice(&ym.to_le_bytes());
    }
    u64::from_le_bytes(blake2b_var::<8>(&buf))
}

fn unpack_netlist_digest_shard(frame: &[u8]) -> Result<(Vec<(u64, u32)>, Vec<(u64, u32)>), String> {
    if frame.len() < 16 || &frame[..8] != NETLIST_PACK_MAGIC {
        return Err("Invalid DAFPNETL digest frame header.".to_string());
    }
    let ver = u16::from_le_bytes([frame[8], frame[9]]);
    let atype = u16::from_le_bytes([frame[10], frame[11]]);
    let blen = u32::from_le_bytes(frame[12..16].try_into().unwrap()) as usize;
    if ver != NETLIST_PACK_FORMAT_VERSION || atype != NETLIST_ARTIFACT_TYPE_DIGEST || frame.len() != 16 + blen {
        return Err("Malformed DAFPNETL digest frame.".to_string());
    }
    let mut dec = ZlibDecoder::new(&frame[16..]);
    let mut raw = Vec::new();
    dec.by_ref()
        .take((MAX_DIGEST_RAW_BYTES + 1) as u64)
        .read_to_end(&mut raw)
        .map_err(|e| format!("Digest shard inflate failed: {e}"))?;
    if raw.len() > MAX_DIGEST_RAW_BYTES || raw.len() < 16 || &raw[..4] != NLDG_MAGIC {
        return Err("Invalid NLDG header.".to_string());
    }
    let nver = u16::from_le_bytes([raw[4], raw[5]]);
    if nver != NLDG_VERSION {
        return Err(format!("Unsupported NLDG version {nver}."));
    }
    let n_nets = u32::from_le_bytes(raw[8..12].try_into().unwrap()) as usize;
    let n_orphs = u32::from_le_bytes(raw[12..16].try_into().unwrap()) as usize;
    let expected_len = 16 + (n_nets + n_orphs) * 12;
    if raw.len() != expected_len {
        return Err(format!("NLDG payload length mismatch ({} != {}).", raw.len(), expected_len));
    }
    let mut nets = Vec::with_capacity(n_nets);
    let mut pos = 16usize;
    for _ in 0..n_nets {
        let h = u64::from_le_bytes(raw[pos..pos + 8].try_into().unwrap());
        let loc = u32::from_le_bytes(raw[pos + 8..pos + 12].try_into().unwrap());
        nets.push((h, loc));
        pos += 12;
    }
    let mut orphs = Vec::with_capacity(n_orphs);
    for _ in 0..n_orphs {
        let h = u64::from_le_bytes(raw[pos..pos + 8].try_into().unwrap());
        let loc = u32::from_le_bytes(raw[pos + 8..pos + 12].try_into().unwrap());
        orphs.push((h, loc));
        pos += 12;
    }
    Ok((nets, orphs))
}

fn build_netlist_digest_shards(
    net_entries: &[(u64, u32)],
    orphan_entries: &[(u64, u32)],
) -> Result<Vec<(String, Vec<u8>, usize)>, String> {
    let total = net_entries.len() + orphan_entries.len();
    if total == 0 {
        // Emit 1 empty shard so anchor always has a valid digest
        let mut raw = Vec::with_capacity(16);
        raw.extend_from_slice(NLDG_MAGIC);
        raw.extend_from_slice(&NLDG_VERSION.to_le_bytes());
        raw.extend_from_slice(&0u16.to_le_bytes());
        raw.extend_from_slice(&0u32.to_le_bytes());
        raw.extend_from_slice(&0u32.to_le_bytes());
        let comp = zlib_compress(&raw, 6)?;
        let framed = pack_dafp_frame(NETLIST_PACK_MAGIC, NETLIST_PACK_FORMAT_VERSION, NETLIST_ARTIFACT_TYPE_DIGEST, &comp);
        let sha = sha256_hex(&framed);
        return Ok(vec![(sha, framed, 0)]);
    }

    let mut shards = Vec::new();
    let mut ni = 0usize;
    let mut oi = 0usize;
    while ni < net_entries.len() || oi < orphan_entries.len() {
        let rem_nets = net_entries.len() - ni;
        let take_nets = rem_nets.min(NLDG_MAX_ITEMS_PER_SHARD);
        let room = NLDG_MAX_ITEMS_PER_SHARD - take_nets;
        let take_orphs = (orphan_entries.len() - oi).min(room);
        let cnt = take_nets + take_orphs;
        let mut raw = Vec::with_capacity(16 + cnt * 12);
        raw.extend_from_slice(NLDG_MAGIC);
        raw.extend_from_slice(&NLDG_VERSION.to_le_bytes());
        raw.extend_from_slice(&0u16.to_le_bytes());
        raw.extend_from_slice(&(take_nets as u32).to_le_bytes());
        raw.extend_from_slice(&(take_orphs as u32).to_le_bytes());
        for &(h, loc) in &net_entries[ni..ni + take_nets] {
            raw.extend_from_slice(&h.to_le_bytes());
            raw.extend_from_slice(&loc.to_le_bytes());
        }
        for &(h, loc) in &orphan_entries[oi..oi + take_orphs] {
            raw.extend_from_slice(&h.to_le_bytes());
            raw.extend_from_slice(&loc.to_le_bytes());
        }
        let comp = zlib_compress(&raw, 6)?;
        let framed = pack_dafp_frame(NETLIST_PACK_MAGIC, NETLIST_PACK_FORMAT_VERSION, NETLIST_ARTIFACT_TYPE_DIGEST, &comp);
        let sha = sha256_hex(&framed);
        shards.push((sha, framed, cnt));
        ni += take_nets;
        oi += take_orphs;
    }
    Ok(shards)
}

fn encode_tombstone_section(out: &mut Vec<u8>, layer_counts: &[usize], dead_bits: &[Vec<u8>], dead_counts: &[usize]) {
    for k in 0..layer_counts.len() {
        let total = layer_counts[k];
        let dc = dead_counts[k];
        out.extend_from_slice(&(total as u32).to_le_bytes());
        if total == 0 || dc == 0 {
            out.push(TOMB_MODE_ALL_ALIVE);
            out.extend_from_slice(&0u32.to_le_bytes());
        } else if dc >= total {
            out.push(TOMB_MODE_ALL_DEAD);
            out.extend_from_slice(&0u32.to_le_bytes());
        } else {
            out.push(TOMB_MODE_BITSET);
            out.extend_from_slice(&(dead_bits[k].len() as u32).to_le_bytes());
            out.extend_from_slice(&dead_bits[k]);
        }
    }
}

#[pyclass]
pub struct RsNetlistOverlayPlan {
    changed_net_indices: Vec<usize>,
    changed_orphan_indices: Vec<usize>,
    unchanged_net_entries: Vec<(u64, u32)>,
    unchanged_orphan_entries: Vec<(u64, u32)>,
    #[pyo3(get)]
    pub tombstone_sha256: String,
    tombstone_bytes_vec: Vec<u8>,
    #[pyo3(get)]
    pub total_nets: usize,
    #[pyo3(get)]
    pub unchanged_nets: usize,
    #[pyo3(get)]
    pub changed_nets: usize,
    #[pyo3(get)]
    pub deleted_nets: usize,
    #[pyo3(get)]
    pub total_orphans: usize,
    #[pyo3(get)]
    pub unchanged_orphans: usize,
    #[pyo3(get)]
    pub changed_orphans: usize,
    #[pyo3(get)]
    pub deleted_orphans: usize,
    #[pyo3(get)]
    pub changed_ratio: f64,
    #[pyo3(get)]
    pub ancestor_net_counts: Vec<usize>,
    #[pyo3(get)]
    pub ancestor_orphan_counts: Vec<usize>,
}

#[pymethods]
impl RsNetlistOverlayPlan {
    #[getter]
    fn tombstone_bytes<'py>(&self, py: Python<'py>) -> Py<PyBytes> {
        PyBytes::new(py, &self.tombstone_bytes_vec).unbind()
    }
}

#[pyclass]
pub struct RsNetlistStore {
    parsed: ParsedDefNetlist,
    net_hashes: Vec<u64>,
    orphan_hashes: Vec<u64>,
}

#[pymethods]
impl RsNetlistStore {
    #[getter]
    fn top_module(&self) -> String {
        self.parsed.top_module.clone()
    }

    #[getter]
    fn die_bbox_um(&self) -> Option<(f64, f64, f64, f64)> {
        self.parsed.die_bbox
    }

    #[getter]
    fn has_coords(&self) -> bool {
        self.parsed.has_coords
    }

    #[getter]
    fn net_count(&self) -> usize {
        self.parsed.sorted_nets.len()
    }

    #[getter]
    fn orphan_count(&self) -> usize {
        self.parsed.orphan_rows.len()
    }

    #[pyo3(signature = (num_threads = 4))]
    fn compute_canonical_hashes(&mut self, py: Python<'_>, num_threads: usize) -> PyResult<()> {
        if self.net_hashes.len() == self.parsed.sorted_nets.len()
            && self.orphan_hashes.len() == self.parsed.orphan_rows.len()
        {
            return Ok(());
        }
        let parsed = &self.parsed;
        let (nh, oh) = py
            .allow_threads(|| -> Result<(Vec<u64>, Vec<u64>), String> {
                let pool = build_pool(num_threads.max(1).min(32))?;
                let bbox = parsed.die_bbox.unwrap_or((0.0, 0.0, 1.0, 1.0));
                pool.install(|| {
                    let nh: Vec<u64> = parsed
                        .sorted_nets
                        .par_iter()
                        .map(|(nm, fl, conns)| {
                            canonical_net_hash(
                                nm,
                                *fl,
                                conns,
                                &parsed.inst_meta,
                                parsed.has_coords,
                                parsed.has_any_pin_offset,
                                bbox,
                            )
                        })
                        .collect();
                    let oh: Vec<u64> = parsed
                        .orphan_rows
                        .par_iter()
                        .map(|row| canonical_orphan_hash(row, parsed.has_coords))
                        .collect();
                    Ok((nh, oh))
                })
            })
            .map_err(PyValueError::new_err)?;
        self.net_hashes = nh;
        self.orphan_hashes = oh;
        Ok(())
    }

    #[pyo3(signature = (digest_frames, ancestor_net_counts, ancestor_orphan_counts))]
    fn diff_against_digest_shards(
        &mut self,
        py: Python<'_>,
        digest_frames: Vec<Py<PyBytes>>,
        ancestor_net_counts: Vec<usize>,
        ancestor_orphan_counts: Vec<usize>,
    ) -> PyResult<RsNetlistOverlayPlan> {
        if self.net_hashes.len() != self.parsed.sorted_nets.len()
            || self.orphan_hashes.len() != self.parsed.orphan_rows.len()
        {
            self.compute_canonical_hashes(py, 4)?;
        }
        if ancestor_net_counts.len() != ancestor_orphan_counts.len() {
            return Err(PyValueError::new_err(
                "ancestor_net_counts and ancestor_orphan_counts must have identical depth.",
            ));
        }
        let owned_frames: Vec<Vec<u8>> = digest_frames.iter().map(|b| b.as_bytes(py).to_vec()).collect();
        let net_hashes = &self.net_hashes;
        let orphan_hashes = &self.orphan_hashes;

        py.allow_threads(|| -> Result<RsNetlistOverlayPlan, String> {
            let depth = ancestor_net_counts.len();
            // Load parent live digest hashes -> (layer_depth, flat_idx)
            let mut anc_net_map: FxHashMap<u64, Vec<u32>> = FxHashMap::default();
            let mut anc_orph_map: FxHashMap<u64, Vec<u32>> = FxHashMap::default();
            let mut anc_live_net_total = 0usize;
            let mut anc_live_orph_total = 0usize;

            for df in &owned_frames {
                let (nets, orphs) = unpack_netlist_digest_shard(df)?;
                anc_live_net_total += nets.len();
                anc_live_orph_total += orphs.len();
                anc_net_map.reserve(nets.len());
                anc_orph_map.reserve(orphs.len());
                for (h, loc) in nets {
                    anc_net_map.entry(h).or_default().push(loc);
                }
                for (h, loc) in orphs {
                    anc_orph_map.entry(h).or_default().push(loc);
                }
            }

            // Match current nets against parent live digest
            let mut changed_net_indices: Vec<usize> = Vec::new();
            let mut unchanged_net_entries: Vec<(u64, u32)> = Vec::new();
            for (i, &h) in net_hashes.iter().enumerate() {
                if let Some(locs) = anc_net_map.get_mut(&h) {
                    if let Some(loc) = locs.pop() {
                        unchanged_net_entries.push((h, loc));
                        continue;
                    }
                }
                changed_net_indices.push(i);
            }

            // Remaining unmatched entries in anc_net_map are dead (deleted or modified) -> set 1-bit tombstones!
            let mut net_dead_bits: Vec<Vec<u8>> = ancestor_net_counts.iter().map(|&c| vec![0u8; (c + 7) >> 3]).collect();
            let mut net_dead_counts = vec![0usize; depth];
            let mut deleted_or_replaced_nets = 0usize;
            for locs in anc_net_map.values() {
                for &loc in locs {
                    let (ld, fidx) = unpack_layer_idx(loc);
                    let lk = ld as usize;
                    let fi = fidx as usize;
                    if lk < depth && fi < ancestor_net_counts[lk] {
                        let byte_i = fi >> 3;
                        let bit = 1u8 << (fi & 7);
                        if (net_dead_bits[lk][byte_i] & bit) == 0 {
                            net_dead_bits[lk][byte_i] |= bit;
                            net_dead_counts[lk] += 1;
                            deleted_or_replaced_nets += 1;
                        }
                    }
                }
            }

            // Match current orphans against parent live digest
            let mut changed_orphan_indices: Vec<usize> = Vec::new();
            let mut unchanged_orphan_entries: Vec<(u64, u32)> = Vec::new();
            for (i, &h) in orphan_hashes.iter().enumerate() {
                if let Some(locs) = anc_orph_map.get_mut(&h) {
                    if let Some(loc) = locs.pop() {
                        unchanged_orphan_entries.push((h, loc));
                        continue;
                    }
                }
                changed_orphan_indices.push(i);
            }

            let mut orph_dead_bits: Vec<Vec<u8>> = ancestor_orphan_counts.iter().map(|&c| vec![0u8; (c + 7) >> 3]).collect();
            let mut orph_dead_counts = vec![0usize; depth];
            let mut deleted_or_replaced_orphs = 0usize;
            for locs in anc_orph_map.values() {
                for &loc in locs {
                    let (ld, fidx) = unpack_layer_idx(loc);
                    let lk = ld as usize;
                    let fi = fidx as usize;
                    if lk < depth && fi < ancestor_orphan_counts[lk] {
                        let byte_i = fi >> 3;
                        let bit = 1u8 << (fi & 7);
                        if (orph_dead_bits[lk][byte_i] & bit) == 0 {
                            orph_dead_bits[lk][byte_i] |= bit;
                            orph_dead_counts[lk] += 1;
                            deleted_or_replaced_orphs += 1;
                        }
                    }
                }
            }

            // Encode NLTB v1 tombstone frame
            let mut tomb_raw = Vec::with_capacity(12 + depth * 16);
            tomb_raw.extend_from_slice(NLTB_MAGIC);
            tomb_raw.extend_from_slice(&NLTB_VERSION.to_le_bytes());
            tomb_raw.extend_from_slice(&(depth as u16).to_le_bytes());
            tomb_raw.extend_from_slice(&(depth as u16).to_le_bytes());
            tomb_raw.extend_from_slice(&0u16.to_le_bytes());
            encode_tombstone_section(&mut tomb_raw, &ancestor_net_counts, &net_dead_bits, &net_dead_counts);
            encode_tombstone_section(&mut tomb_raw, &ancestor_orphan_counts, &orph_dead_bits, &orph_dead_counts);
            let tomb_comp = zlib_compress(&tomb_raw, 6)?;
            let tomb_framed = pack_dafp_frame(
                NETLIST_PACK_MAGIC,
                NETLIST_PACK_FORMAT_VERSION,
                NETLIST_ARTIFACT_TYPE_TOMBSTONE,
                &tomb_comp,
            );
            let tomb_sha = sha256_hex(&tomb_framed);

            let n_changed_nets = changed_net_indices.len();
            let n_changed_orphans = changed_orphan_indices.len();
            let total_items = (net_hashes.len() + orphan_hashes.len()).max(1);
            let changed_items = n_changed_nets + n_changed_orphans;
            let changed_ratio = (changed_items as f64) / (total_items as f64);

            // Compute pure deletions (anchor live count - unchanged)
            let _ = (anc_live_net_total, anc_live_orph_total);
            Ok(RsNetlistOverlayPlan {
                changed_net_indices,
                changed_orphan_indices,
                unchanged_net_entries,
                unchanged_orphan_entries,
                tombstone_sha256: tomb_sha,
                tombstone_bytes_vec: tomb_framed,
                total_nets: net_hashes.len(),
                unchanged_nets: net_hashes.len() - n_changed_nets,
                changed_nets: n_changed_nets,
                deleted_nets: deleted_or_replaced_nets,
                total_orphans: orphan_hashes.len(),
                unchanged_orphans: orphan_hashes.len() - n_changed_orphans,
                changed_orphans: n_changed_orphans,
                deleted_orphans: deleted_or_replaced_orphs,
                changed_ratio,
                ancestor_net_counts,
                ancestor_orphan_counts,
            })
        })
        .map_err(PyValueError::new_err)
    }

    #[pyo3(signature = (overlay_plan = None, build_digest = false, new_layer_depth = 0, num_threads = 4))]
    fn encode_pack<'py>(
        &mut self,
        py: Python<'py>,
        overlay_plan: Option<&RsNetlistOverlayPlan>,
        build_digest: bool,
        new_layer_depth: u8,
        num_threads: usize,
    ) -> PyResult<Py<PyDict>> {
        if build_digest
            && (self.net_hashes.len() != self.parsed.sorted_nets.len()
                || self.orphan_hashes.len() != self.parsed.orphan_rows.len())
        {
            self.compute_canonical_hashes(py, num_threads)?;
        }

        let parsed = &self.parsed;
        let net_hashes = &self.net_hashes;
        let orphan_hashes = &self.orphan_hashes;

        let (cdc_parts, own_orphans, digest_shards, own_net_count, own_orphan_count) = py
            .allow_threads(|| -> Result<_, String> {
                let bbox = parsed.die_bbox.unwrap_or((0.0, 0.0, 1.0, 1.0));
                let own_nets_owned: Vec<(String, u8, Vec<(String, String, u8, i64, i64)>)>;
                let own_nets_slice: &[(String, u8, Vec<(String, String, u8, i64, i64)>)];
                let own_orphans: Vec<(String, String, u8, f64, f64)>;

                if let Some(plan) = overlay_plan {
                    own_nets_owned = plan
                        .changed_net_indices
                        .iter()
                        .map(|&i| parsed.sorted_nets[i].clone())
                        .collect();
                    own_nets_slice = &own_nets_owned;
                    own_orphans = plan
                        .changed_orphan_indices
                        .iter()
                        .map(|&i| parsed.orphan_rows[i].clone())
                        .collect();
                } else {
                    own_nets_slice = &parsed.sorted_nets;
                    own_orphans = parsed.orphan_rows.clone();
                }

                // Cut CDC chunks over own_nets_slice
                let mut chunk_ranges: Vec<(usize, usize)> = Vec::new();
                let mut cur_start = 0usize;
                let mut cur_est = 0usize;
                for (idx, (nm, _, conns)) in own_nets_slice.iter().enumerate() {
                    let est = 28 + nm.len() + conns.len() * 28;
                    if idx > cur_start
                        && (cur_est + est > CDC_MAX_CHUNK_RAW_BYTES
                            || should_cut_cdc_key(
                                nm.as_bytes(),
                                cur_est,
                                CDC_MIN_CHUNK_RAW_BYTES,
                                CDC_TARGET_CHUNK_RAW_BYTES,
                                CDC_MAX_CHUNK_RAW_BYTES,
                            ))
                    {
                        chunk_ranges.push((cur_start, idx));
                        cur_start = idx;
                        cur_est = 0;
                    }
                    cur_est += est;
                }
                if cur_start < own_nets_slice.len() {
                    chunk_ranges.push((cur_start, own_nets_slice.len()));
                }

                let pool = build_pool(num_threads.max(1).min(32))?;
                let cdc_parts: Vec<(String, usize, Vec<u8>, String, usize, usize, String, String)> =
                    pool.install(|| -> Result<Vec<_>, String> {
                        chunk_ranges
                            .par_iter()
                            .enumerate()
                            .map(|(cidx, &(s, e))| {
                                let sub = &own_nets_slice[s..e];
                                let (_, raw_len, framed, sha) = encode_nlc2_chunk_pub(
                                    sub,
                                    &parsed.inst_meta,
                                    parsed.has_coords,
                                    parsed.has_any_pin_offset,
                                    bbox,
                                )?;
                                Ok((
                                    "cdc_chunk".to_string(),
                                    cidx,
                                    framed,
                                    sha,
                                    raw_len,
                                    e - s,
                                    sub[0].0.clone(),
                                    sub[sub.len() - 1].0.clone(),
                                ))
                            })
                            .collect()
                    })?;

                let mut digest_shards: Vec<(String, Vec<u8>, usize)> = Vec::new();
                if build_digest {
                    let mut d_nets: Vec<(u64, u32)> = Vec::with_capacity(parsed.sorted_nets.len());
                    let mut d_orphs: Vec<(u64, u32)> = Vec::with_capacity(parsed.orphan_rows.len());
                    if let Some(plan) = overlay_plan {
                        d_nets.extend_from_slice(&plan.unchanged_net_entries);
                        for (own_idx, &orig_i) in plan.changed_net_indices.iter().enumerate() {
                            d_nets.push((net_hashes[orig_i], pack_layer_idx(new_layer_depth, own_idx as u32)));
                        }
                        d_orphs.extend_from_slice(&plan.unchanged_orphan_entries);
                        for (own_idx, &orig_i) in plan.changed_orphan_indices.iter().enumerate() {
                            d_orphs.push((orphan_hashes[orig_i], pack_layer_idx(new_layer_depth, own_idx as u32)));
                        }
                    } else {
                        for (own_idx, &h) in net_hashes.iter().enumerate() {
                            d_nets.push((h, pack_layer_idx(new_layer_depth, own_idx as u32)));
                        }
                        for (own_idx, &h) in orphan_hashes.iter().enumerate() {
                            d_orphs.push((h, pack_layer_idx(new_layer_depth, own_idx as u32)));
                        }
                    }
                    digest_shards = build_netlist_digest_shards(&d_nets, &d_orphs)?;
                }

                let own_net_cnt = own_nets_slice.len();
                let own_orphan_cnt = own_orphans.len();
                Ok((cdc_parts, own_orphans, digest_shards, own_net_cnt, own_orphan_cnt))
            })
            .map_err(PyValueError::new_err)?;

        let out = PyDict::new(py);
        out.set_item("top_module", &parsed.top_module)?;
        out.set_item("die_bbox_um", parsed.die_bbox)?;
        out.set_item("has_coords", parsed.has_coords)?;
        out.set_item("instance_count", parsed.instance_count)?;
        out.set_item("net_count", parsed.sorted_nets.len())?;
        out.set_item("port_count", parsed.port_count)?;
        out.set_item("pin_connection_count", parsed.pin_connection_count)?;
        out.set_item("logic_kind_counts", &parsed.logic_kind_counts)?;
        out.set_item("top_hierarchies", &parsed.top_hierarchies)?;
        out.set_item("top_masters", &parsed.top_masters)?;
        out.set_item("high_fanout_nets", &parsed.high_fanout_nets)?;
        out.set_item("floating_net_count", parsed.floating_net_count)?;
        out.set_item("ports_meta", &parsed.ports_meta)?;
        let py_parts = PyList::empty(py);
        for (kind, cidx, framed, sha, raw_len, ncnt, fnm, lnm) in cdc_parts {
            py_parts.append((kind, cidx, PyBytes::new(py, &framed).unbind(), sha, raw_len, ncnt, fnm, lnm))?;
        }
        out.set_item("cdc_parts", py_parts)?;
        out.set_item("orphan_rows", own_orphans)?;
        out.set_item("own_net_count", own_net_count)?;
        out.set_item("own_orphan_count", own_orphan_count)?;
        let py_digs = PyList::empty(py);
        for (dsha, dbytes, dcnt) in digest_shards {
            py_digs.append((dsha, PyBytes::new(py, &dbytes).unbind(), dcnt))?;
        }
        out.set_item("digest_shards", py_digs)?;
        Ok(out.unbind())
    }
}

#[allow(clippy::too_many_arguments)]
#[pyfunction]
#[pyo3(signature = (
    def_path,
    comp_ranges,
    pin_ranges,
    net_ranges,
    lef_sizes,
    lef_is_block,
    lef_pin_dirs,
    lef_pin_centers,
    lef_cell_kinds,
    lib_logic_kinds,
    lib_pin_meta,
    scene_macros,
    scene_ports,
    top_module_in,
    dbu_in,
    die_bbox_in,
    include_clock_nets,
    max_net_pins,
    num_threads
))]
pub fn parse_def_netlist_store_rs(
    py: Python<'_>,
    def_path: String,
    comp_ranges: Vec<(usize, usize)>,
    pin_ranges: Vec<(usize, usize)>,
    net_ranges: Vec<(usize, usize)>,
    lef_sizes: HashMap<String, (f64, f64)>,
    lef_is_block: Vec<String>,
    lef_pin_dirs: HashMap<String, HashMap<String, u8>>,
    lef_pin_centers: HashMap<String, HashMap<String, (f64, f64)>>,
    lef_cell_kinds: HashMap<String, u8>,
    lib_logic_kinds: HashMap<String, u8>,
    lib_pin_meta: HashMap<String, HashMap<String, (u8, u8)>>,
    scene_macros: Vec<(String, String, f64, f64, f64, f64, u8)>,
    scene_ports: Vec<(String, u8, f64, f64)>,
    top_module_in: String,
    dbu_in: f64,
    die_bbox_in: Option<(f64, f64, f64, f64)>,
    include_clock_nets: bool,
    max_net_pins: usize,
    num_threads: usize,
) -> PyResult<RsNetlistStore> {
    let parsed = parse_def_netlist_to_parsed_pub(
        py,
        def_path,
        comp_ranges,
        pin_ranges,
        net_ranges,
        lef_sizes,
        lef_is_block,
        lef_pin_dirs,
        lef_pin_centers,
        lef_cell_kinds,
        lib_logic_kinds,
        lib_pin_meta,
        scene_macros,
        scene_ports,
        top_module_in,
        dbu_in,
        die_bbox_in,
        include_clock_nets,
        max_net_pins,
        num_threads,
    )?;
    Ok(RsNetlistStore {
        parsed,
        net_hashes: Vec::new(),
        orphan_hashes: Vec::new(),
    })
}

/// Build an `RsNetlistStore` directly from Python (for Verilog / general netlists) so both DEF and Verilog
/// share the exact same Rust canonical hashing, overlay diff, digest, and tombstone codecs.
#[allow(clippy::too_many_arguments)]
#[pyfunction]
#[pyo3(signature = (
    top_module,
    sorted_nets,
    orphan_rows,
    inst_meta_in,
    has_coords,
    has_any_pin_offset,
    die_bbox_um
))]
pub fn create_netlist_store_from_python_rs(
    top_module: String,
    sorted_nets: Vec<(String, u8, Vec<(String, String, u8, i64, i64)>)>,
    orphan_rows: Vec<(String, String, u8, f64, f64)>,
    inst_meta_in: HashMap<String, (String, u8, f64, f64)>,
    has_coords: bool,
    has_any_pin_offset: bool,
    die_bbox_um: Option<(f64, f64, f64, f64)>,
) -> PyResult<RsNetlistStore> {
    let mut inst_meta: FxHashMap<String, (String, u8, f64, f64)> = FxHashMap::default();
    inst_meta.reserve(inst_meta_in.len());
    for (k, v) in inst_meta_in {
        inst_meta.insert(k, v);
    }
    let inst_cnt = inst_meta.len();
    let pin_conn_cnt: usize = sorted_nets.iter().map(|(_, _, cs)| cs.len()).sum();
    Ok(RsNetlistStore {
        parsed: ParsedDefNetlist {
            top_module,
            die_bbox: die_bbox_um,
            has_coords,
            has_any_pin_offset,
            instance_count: inst_cnt,
            port_count: 0,
            pin_connection_count: pin_conn_cnt,
            logic_kind_counts: Vec::new(),
            top_hierarchies: Vec::new(),
            top_masters: Vec::new(),
            high_fanout_nets: Vec::new(),
            floating_net_count: 0,
            ports_meta: Vec::new(),
            inst_meta,
            sorted_nets,
            orphan_rows,
        },
        net_hashes: Vec::new(),
        orphan_hashes: Vec::new(),
    })
}
