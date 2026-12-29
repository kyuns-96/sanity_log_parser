//! Bounded-depth ECO overlay kernels for `DAFPNET1` net-route packs:
//! 1. Canonical per-net BLAKE2b-64 geometry hashing (100% independent of chunking/gcd/via calibration).
//! 2. `NETD` v1 digest shard encoding/decoding (`DAFPNET1` artifact_type = 4) and `TOMB` v1 1-bit
//!    per-ancestor-layer tombstone bitset encoding (`DAFPNET1` artifact_type = 3).
//! 3. High-throughput Rust OA single-chunk decoder (`decode_net_route_chunk_into_arrays_rs`)
//!    backed by the unified `net_query::netc_decoder` kernel.

use blake2::digest::{Update, VariableOutput};
use blake2::Blake2bVar;
use pyo3::exceptions::PyValueError;
use pyo3::prelude::*;
use pyo3::types::{PyBytes, PyDict, PyList};
use rayon::prelude::*;
use rustc_hash::FxHashMap;
use std::collections::{HashMap, HashSet};

use crate::net_encode::{parse_remaps, unpack_net, ShardRemap, UnpackedNet};
use crate::net_query::netc_decoder::decode_single_chunk_soa;
use crate::net_query::types::LayerMeta;
use crate::nets_parse::RsNetRouteStore;
use crate::util::{
    build_pool, push_uvarint, read_uvarint, round5, sha256_hex, xz_decompress_bounded,
    zlib_compress, zlib_decompress_bounded_strict,
};

const NET_ROUTE_PACK_MAGIC: &[u8; 8] = b"DAFPNET1";
const NET_ROUTE_PACK_FORMAT_VERSION: u8 = 1;
pub(crate) const NET_ROUTE_ARTIFACT_TYPE_CHUNK: u8 = 2;
pub const NET_ROUTE_ARTIFACT_TYPE_TOMBSTONE: u8 = 3;
pub const NET_ROUTE_ARTIFACT_TYPE_DIGEST: u8 = 4;

pub(crate) const NET_ROUTE_CHUNK_BODY_MAGIC: &[u8; 4] = b"NETC";
const TOMB_MAGIC: &[u8; 4] = b"TOMB";
const TOMB_VERSION: u16 = 1;
const DIGEST_MAGIC: &[u8; 4] = b"NETD";
const DIGEST_VERSION: u16 = 1;
pub const DEFAULT_DIGEST_MAX_NETS_PER_SHARD: usize = 500_000;

const MAX_INFLATE_BYTES: usize = 64 * 1024 * 1024;
pub(crate) const NET_ROUTE_TAG_NORMAL: u32 = 0;
pub(crate) const NET_ROUTE_TAG_ADDED: u32 = 1;
pub(crate) const NET_ROUTE_TAG_REMOVED: u32 = 2;
pub(crate) const NET_ROUTE_TAG_MODIFIED_NEW: u32 = 3;
pub(crate) const NET_ROUTE_TAG_MODIFIED_OLD: u32 = 4;
pub(crate) const NET_ROUTE_TAG_NDR: u32 = 5;

#[inline]
fn pack_net_route_frame_zlib(artifact_type: u8, raw_body: &[u8]) -> Result<(Vec<u8>, String), String> {
    let comp = zlib_compress(raw_body, 6)?;
    let mut framed = Vec::with_capacity(16 + comp.len());
    framed.extend_from_slice(NET_ROUTE_PACK_MAGIC);
    framed.push(NET_ROUTE_PACK_FORMAT_VERSION);
    framed.push(artifact_type);
    framed.push(1u8); // codec = zlib
    framed.push(0u8);
    framed.extend_from_slice(&(comp.len() as u32).to_le_bytes());
    framed.extend_from_slice(&comp);
    let sha = sha256_hex(&framed);
    Ok((framed, sha))
}

#[inline]
pub(crate) fn unpack_net_route_frame_raw(framed: &[u8], expected_type: u8) -> Result<Vec<u8>, String> {
    if framed.len() < 16 || &framed[0..8] != NET_ROUTE_PACK_MAGIC {
        return Err("Invalid DAFPNET1 frame magic.".to_string());
    }
    let ver = framed[8];
    let atype = framed[9];
    let codec = framed[10];
    if ver != NET_ROUTE_PACK_FORMAT_VERSION || atype != expected_type {
        return Err(format!("Unexpected DAFPNET1 frame version={ver} type={atype}."));
    }
    let blen = u32::from_le_bytes([framed[12], framed[13], framed[14], framed[15]]) as usize;
    if 16 + blen != framed.len() {
        return Err("DAFPNET1 frame length mismatch.".to_string());
    }
    let body = &framed[16..];
    match codec {
        0 => {
            if body.len() > MAX_INFLATE_BYTES {
                return Err("DAFPNET1 raw payload exceeds size limit.".to_string());
            }
            Ok(body.to_vec())
        }
        1 => zlib_decompress_bounded_strict(body, MAX_INFLATE_BYTES),
        2 => xz_decompress_bounded(body, MAX_INFLATE_BYTES),
        _ => Err(format!("Unsupported codec {codec} in Rust DAFPNET1 reader.")),
    }
}

// ── 1. Canonical Per-Net BLAKE2b-64 Geometry Hash ────────────────────────────

fn canonical_net_hash64(
    net: &UnpackedNet<'_>,
    metal_layers: &[String],
    ndr_name_by_id: &FxHashMap<u32, String>,
    via_masters: &[String],
    taper_bits: &[u64],
) -> u64 {
    let mut hasher = Blake2bVar::new(8).expect("blake2b 8B");
    let ndr_s: &str = if net.ndr_id > 0 {
        ndr_name_by_id.get(&net.ndr_id).map(|s| s.as_str()).unwrap_or("")
    } else {
        ""
    };
    hasher.update(&(ndr_s.len() as u32).to_le_bytes());
    hasher.update(ndr_s.as_bytes());

    let layer_str = |lidx: u32| -> &str {
        metal_layers.get(lidx as usize).map(|s| s.as_str()).unwrap_or("")
    };
    let taper_key = |tw: i32| -> u64 {
        if tw >= 0 {
            taper_bits.get(tw as usize).copied().unwrap_or(0)
        } else {
            0
        }
    };

    let mut h_items: Vec<(&str, i64, i64, i64, u64)> = net
        .h_segs
        .iter()
        .map(|s| (layer_str(s.lidx), s.y, s.x0, s.len, taper_key(s.taper)))
        .collect();
    if h_items.len() > 1 {
        h_items.sort_unstable();
    }
    hasher.update(&(h_items.len() as u32).to_le_bytes());
    for (ln, y, x0, len, tb) in h_items {
        hasher.update(&(ln.len() as u16).to_le_bytes());
        hasher.update(ln.as_bytes());
        hasher.update(&y.to_le_bytes());
        hasher.update(&x0.to_le_bytes());
        hasher.update(&len.to_le_bytes());
        hasher.update(&tb.to_le_bytes());
    }

    let mut v_items: Vec<(&str, i64, i64, i64, u64)> = net
        .v_segs
        .iter()
        .map(|s| (layer_str(s.lidx), s.x, s.y0, s.len, taper_key(s.taper)))
        .collect();
    if v_items.len() > 1 {
        v_items.sort_unstable();
    }
    hasher.update(&(v_items.len() as u32).to_le_bytes());
    for (ln, x, y0, len, tb) in v_items {
        hasher.update(&(ln.len() as u16).to_le_bytes());
        hasher.update(ln.as_bytes());
        hasher.update(&x.to_le_bytes());
        hasher.update(&y0.to_le_bytes());
        hasher.update(&len.to_le_bytes());
        hasher.update(&tb.to_le_bytes());
    }

    let mut d_items: Vec<(&str, i64, i64, i64, i64, u64)> = net
        .d_segs
        .iter()
        .map(|s| (layer_str(s.lidx), s.x0, s.y0, s.x1, s.y1, taper_key(s.taper)))
        .collect();
    if d_items.len() > 1 {
        d_items.sort_unstable();
    }
    hasher.update(&(d_items.len() as u32).to_le_bytes());
    for (ln, x0, y0, x1, y1, tb) in d_items {
        hasher.update(&(ln.len() as u16).to_le_bytes());
        hasher.update(ln.as_bytes());
        hasher.update(&x0.to_le_bytes());
        hasher.update(&y0.to_le_bytes());
        hasher.update(&x1.to_le_bytes());
        hasher.update(&y1.to_le_bytes());
        hasher.update(&tb.to_le_bytes());
    }

    let mut via_items: Vec<(&str, &str, i64, i64, &str)> = net
        .vias
        .iter()
        .map(|&(fl, tl, vx, vy, vm)| {
            let vnm = via_masters.get(vm as usize).map(|s| s.as_str()).unwrap_or("");
            (layer_str(fl), layer_str(tl), vx, vy, vnm)
        })
        .collect();
    if via_items.len() > 1 {
        via_items.sort_unstable();
    }
    hasher.update(&(via_items.len() as u32).to_le_bytes());
    for (fln, tln, vx, vy, vnm) in via_items {
        hasher.update(&(fln.len() as u16).to_le_bytes());
        hasher.update(fln.as_bytes());
        hasher.update(&(tln.len() as u16).to_le_bytes());
        hasher.update(tln.as_bytes());
        hasher.update(&vx.to_le_bytes());
        hasher.update(&vy.to_le_bytes());
        hasher.update(&(vnm.len() as u16).to_le_bytes());
        hasher.update(vnm.as_bytes());
    }

    let mut out = [0u8; 8];
    hasher.finalize_variable(&mut out).expect("blake2b 8B finalize");
    u64::from_le_bytes(out)
}

#[allow(clippy::too_many_arguments)]
pub fn compute_canonical_hashes_impl<'py>(
    store: &mut RsNetRouteStore,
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
    let parsed_remaps = parse_remaps(remaps);
    let mut ndr_fx: FxHashMap<u32, String> = FxHashMap::default();
    for (k, v) in ndr_name_by_id {
        ndr_fx.insert(k, v);
    }
    let taper_bits: Vec<u64> = taper_widths_um.iter().map(|&w| round5(w).to_bits()).collect();
    let shards = &store.shards;

    let res = py.allow_threads(|| -> Result<(Vec<Vec<u64>>, usize), String> {
        let pool = build_pool(num_threads)?;
        let per_shard: Vec<Vec<u64>> = pool.install(|| {
            shards
                .par_iter()
                .enumerate()
                .map(|(wid, sh)| {
                    let remap = &parsed_remaps[wid];
                    let n = sh.ndr_ids.len();
                    let mut hs = Vec::with_capacity(n);
                    for idx in 0..n {
                        let net = unpack_net(sh, idx, remap);
                        hs.push(canonical_net_hash64(
                            &net,
                            &metal_layers,
                            &ndr_fx,
                            &via_masters,
                            &taper_bits,
                        ));
                    }
                    hs
                })
                .collect()
        });
        let total: usize = per_shard.iter().map(|v| v.len()).sum();
        Ok((per_shard, total))
    });

    let (hashes, total) = res.map_err(PyValueError::new_err)?;
    store.canonical_hashes = hashes;
    Ok(total)
}

pub(crate) fn compute_canonical_hashes_internal(
    shards: &[crate::nets_parse::ParsedShard],
    remaps: &[ShardRemap],
    metal_layers: &[String],
    ndr_fx: &FxHashMap<u32, String>,
    via_masters: &[String],
    taper_widths_um: &[f64],
    pool: &rayon::ThreadPool,
) -> Vec<Vec<u64>> {
    let taper_bits: Vec<u64> = taper_widths_um.iter().map(|&w| round5(w).to_bits()).collect();
    pool.install(|| {
        shards
            .par_iter()
            .enumerate()
            .map(|(wid, sh)| {
                let remap = &remaps[wid];
                let n = sh.ndr_ids.len();
                let mut hs = Vec::with_capacity(n);
                for idx in 0..n {
                    let net = unpack_net(sh, idx, remap);
                    hs.push(canonical_net_hash64(&net, metal_layers, ndr_fx, via_masters, &taper_bits));
                }
                hs
            })
            .collect()
    })
}

// ── 2. NETD v1 Digest & TOMB v1 Tombstone Binary Codecs ──────────────────────

pub(crate) struct DigestEntry {
    pub name: Vec<u8>,
    pub hash64: u64,
    pub origin_layer: u8,
    pub origin_flat_idx: u32,
}

fn encode_digest_shard(entries: &[DigestEntry]) -> Result<(String, Vec<u8>, usize), String> {
    let n = entries.len();
    let mut raw = Vec::with_capacity(12 + n * 24);
    raw.extend_from_slice(DIGEST_MAGIC);
    raw.extend_from_slice(&DIGEST_VERSION.to_le_bytes());
    raw.extend_from_slice(&0u16.to_le_bytes());
    raw.extend_from_slice(&(n as u32).to_le_bytes());

    let mut prev: &[u8] = &[];
    for e in entries {
        let cur = e.name.as_slice();
        let lim = prev.len().min(cur.len());
        let mut p = 0usize;
        while p < lim && prev[p] == cur[p] {
            p += 1;
        }
        let suf = &cur[p..];
        push_uvarint(&mut raw, p as u64);
        push_uvarint(&mut raw, suf.len() as u64);
        raw.extend_from_slice(suf);
        prev = cur;
    }
    for e in entries {
        raw.extend_from_slice(&e.hash64.to_le_bytes());
    }
    for e in entries {
        raw.push(e.origin_layer);
    }
    for e in entries {
        raw.extend_from_slice(&e.origin_flat_idx.to_le_bytes());
    }
    let (framed, sha) = pack_net_route_frame_zlib(NET_ROUTE_ARTIFACT_TYPE_DIGEST, &raw)?;
    Ok((sha, framed, n))
}

fn decode_digest_shard(framed: &[u8]) -> Result<Vec<DigestEntry>, String> {
    let raw = unpack_net_route_frame_raw(framed, NET_ROUTE_ARTIFACT_TYPE_DIGEST)?;
    if raw.len() < 12 || &raw[0..4] != DIGEST_MAGIC {
        return Err("Invalid NETD digest header.".to_string());
    }
    let ver = u16::from_le_bytes([raw[4], raw[5]]);
    if ver != DIGEST_VERSION {
        return Err(format!("Unsupported NETD digest version {ver}."));
    }
    let n = u32::from_le_bytes([raw[8], raw[9], raw[10], raw[11]]) as usize;
    let mut pos = 12usize;
    let mut names: Vec<Vec<u8>> = Vec::with_capacity(n);
    let mut prev: Vec<u8> = Vec::new();
    for _ in 0..n {
        let plen = read_uvarint(&raw, &mut pos)? as usize;
        let slen = read_uvarint(&raw, &mut pos)? as usize;
        if plen > prev.len() || pos + slen > raw.len() {
            return Err("Corrupt front-coded names in NETD digest.".to_string());
        }
        let mut cur = Vec::with_capacity(plen + slen);
        cur.extend_from_slice(&prev[..plen]);
        cur.extend_from_slice(&raw[pos..pos + slen]);
        pos += slen;
        prev = cur.clone();
        names.push(cur);
    }
    let tail_need = n.checked_mul(13).ok_or_else(|| "NETD entry count overflow.".to_string())?;
    if pos + tail_need != raw.len() {
        return Err("Truncated or trailing bytes in NETD digest.".to_string());
    }
    let hashes_off = pos;
    let layers_off = hashes_off + n * 8;
    let idxs_off = layers_off + n;

    let mut out = Vec::with_capacity(n);
    for (i, name) in names.into_iter().enumerate() {
        let h_off = hashes_off + i * 8;
        let hash64 = u64::from_le_bytes([
            raw[h_off], raw[h_off + 1], raw[h_off + 2], raw[h_off + 3],
            raw[h_off + 4], raw[h_off + 5], raw[h_off + 6], raw[h_off + 7],
        ]);
        let origin_layer = raw[layers_off + i];
        let x_off = idxs_off + i * 4;
        let origin_flat_idx = u32::from_le_bytes([
            raw[x_off], raw[x_off + 1], raw[x_off + 2], raw[x_off + 3],
        ]);
        out.push(DigestEntry {
            name,
            hash64,
            origin_layer,
            origin_flat_idx,
        });
    }
    Ok(out)
}

fn encode_tombstone_frame(
    layer_net_counts: &[u32],
    layer_bitsets: &[Vec<u8>],
    layer_dead_counts: &[u32],
) -> Result<(Vec<u8>, String, bool), String> {
    let num_layers = layer_net_counts.len();
    let any_dead = layer_dead_counts.iter().any(|&c| c > 0);
    if !any_dead {
        return Ok((Vec::new(), String::new(), false));
    }
    let mut raw = Vec::with_capacity(
        8 + num_layers * 16 + layer_bitsets.iter().map(|b| b.len()).sum::<usize>(),
    );
    raw.extend_from_slice(TOMB_MAGIC);
    raw.extend_from_slice(&TOMB_VERSION.to_le_bytes());
    raw.extend_from_slice(&(num_layers as u16).to_le_bytes());
    for k in 0..num_layers {
        let n_cnt = layer_net_counts[k];
        let d_cnt = layer_dead_counts[k].min(n_cnt);
        raw.extend_from_slice(&n_cnt.to_le_bytes());
        raw.extend_from_slice(&d_cnt.to_le_bytes());
        if d_cnt == 0 {
            raw.push(0u8);
        } else if d_cnt == n_cnt {
            raw.push(2u8);
        } else {
            raw.push(1u8);
            raw.extend_from_slice(&layer_bitsets[k]);
        }
    }
    let (framed, sha) = pack_net_route_frame_zlib(NET_ROUTE_ARTIFACT_TYPE_TOMBSTONE, &raw)?;
    Ok((framed, sha, true))
}

#[pyclass]
pub struct RsOverlayDiffPlan {
    pub changed_refs: Vec<(usize, usize)>,
    pub survivors: Vec<(Vec<u8>, u64, u8, u32)>,
    pub tombstone_frame: Vec<u8>,
    #[pyo3(get)]
    pub tombstone_sha256: String,
    #[pyo3(get)]
    pub has_tombstones: bool,
    #[pyo3(get)]
    pub total_nets: usize,
    #[pyo3(get)]
    pub parent_net_count: usize,
    #[pyo3(get)]
    pub unchanged_count: usize,
    #[pyo3(get)]
    pub modified_count: usize,
    #[pyo3(get)]
    pub added_count: usize,
    #[pyo3(get)]
    pub deleted_count: usize,
}

#[pymethods]
impl RsOverlayDiffPlan {
    #[getter]
    pub fn changed_count(&self) -> usize {
        self.changed_refs.len()
    }

    #[getter]
    pub fn changed_ratio(&self) -> f64 {
        let denom = self.total_nets.max(self.parent_net_count).max(1) as f64;
        (self.changed_refs.len() as f64) / denom
    }

    pub fn tombstone_bytes<'py>(&self, py: Python<'py>) -> Py<PyBytes> {
        PyBytes::new(py, &self.tombstone_frame).unbind()
    }
}

pub fn diff_against_digest_shards_impl(
    store: &RsNetRouteStore,
    py: Python<'_>,
    digest_frames: Vec<Vec<u8>>,
    ancestor_layer_net_counts: Vec<u32>,
    num_threads: usize,
) -> PyResult<RsOverlayDiffPlan> {
    if store.canonical_hashes.len() != store.shards.len() {
        return Err(PyValueError::new_err(
            "compute_canonical_hashes must be called before diff_against_digest_shards.",
        ));
    }
    let shards = &store.shards;
    let chashes = &store.canonical_hashes;

    let res = py.allow_threads(|| -> Result<RsOverlayDiffPlan, String> {
        let pool = build_pool(num_threads)?;
        let decoded_shards: Result<Vec<Vec<DigestEntry>>, String> = pool.install(|| {
            digest_frames
                .par_iter()
                .map(|fr| decode_digest_shard(fr))
                .collect()
        });
        let decoded_shards = decoded_shards?;
        let parent_net_count: usize = decoded_shards.iter().map(|v| v.len()).sum();

        let mut parent_entries: Vec<DigestEntry> = Vec::with_capacity(parent_net_count);
        for mut v in decoded_shards {
            parent_entries.append(&mut v);
        }

        let mut parent_map: FxHashMap<&[u8], usize> = FxHashMap::default();
        parent_map.reserve(parent_entries.len());
        for (pi, ent) in parent_entries.iter().enumerate() {
            parent_map.insert(ent.name.as_slice(), pi);
        }

        let num_layers = ancestor_layer_net_counts.len();
        let mut layer_bitsets: Vec<Vec<u8>> = ancestor_layer_net_counts
            .iter()
            .map(|&cnt| vec![0u8; ((cnt as usize) + 7) / 8])
            .collect();
        let mut layer_dead_counts: Vec<u32> = vec![0u32; num_layers];

        let mut set_dead = |layer: u8, fidx: u32| -> Result<(), String> {
            let lk = layer as usize;
            if lk >= num_layers {
                return Err(format!(
                    "Digest origin_layer {lk} exceeds ancestor layer count {num_layers}."
                ));
            }
            let fi = fidx as usize;
            if fi >= ancestor_layer_net_counts[lk] as usize {
                return Err(format!(
                    "Digest origin_flat_idx {fi} out of bounds for layer {lk} (count={}).",
                    ancestor_layer_net_counts[lk]
                ));
            }
            let byte_i = fi >> 3;
            let mask = 1u8 << (fi & 7);
            if (layer_bitsets[lk][byte_i] & mask) == 0 {
                layer_bitsets[lk][byte_i] |= mask;
                layer_dead_counts[lk] += 1;
            }
            Ok(())
        };

        let mut seen_parent = vec![false; parent_entries.len()];
        let mut changed_refs: Vec<(usize, usize)> = Vec::new();
        let mut survivors: Vec<(Vec<u8>, u64, u8, u32)> = Vec::new();
        let mut total_nets = 0usize;
        let mut unchanged_count = 0usize;
        let mut modified_count = 0usize;
        let mut added_count = 0usize;

        for (wid, sh) in shards.iter().enumerate() {
            let n_sh = sh.ndr_ids.len();
            let h_vec = &chashes[wid];
            let mut prev_n = 0usize;
            for idx in 0..n_sh {
                let n1 = sh.name_ends[idx] as usize;
                let name_b = &sh.names_blob[prev_n..n1];
                prev_n = n1;
                let cur_h = h_vec[idx];
                total_nets += 1;
                if let Some(&pi) = parent_map.get(name_b) {
                    seen_parent[pi] = true;
                    let pe = &parent_entries[pi];
                    if pe.hash64 == cur_h {
                        unchanged_count += 1;
                        survivors.push((
                            name_b.to_vec(),
                            cur_h,
                            pe.origin_layer,
                            pe.origin_flat_idx,
                        ));
                    } else {
                        modified_count += 1;
                        changed_refs.push((wid, idx));
                        set_dead(pe.origin_layer, pe.origin_flat_idx)?;
                    }
                } else {
                    added_count += 1;
                    changed_refs.push((wid, idx));
                }
            }
        }

        let mut deleted_count = 0usize;
        for (pi, &was_seen) in seen_parent.iter().enumerate() {
            if !was_seen {
                deleted_count += 1;
                let pe = &parent_entries[pi];
                set_dead(pe.origin_layer, pe.origin_flat_idx)?;
            }
        }

        let (tombstone_frame, tombstone_sha256, has_tombstones) =
            encode_tombstone_frame(&ancestor_layer_net_counts, &layer_bitsets, &layer_dead_counts)?;

        Ok(RsOverlayDiffPlan {
            changed_refs,
            survivors,
            tombstone_frame,
            tombstone_sha256,
            has_tombstones,
            total_nets,
            parent_net_count,
            unchanged_count,
            modified_count,
            added_count,
            deleted_count,
        })
    });

    res.map_err(PyValueError::new_err)
}

pub(crate) fn build_digest_shards_for_plan(
    shards: &[crate::nets_parse::ParsedShard],
    chashes: &[Vec<u64>],
    new_layer_depth: u8,
    chunk_plan: &[(Option<u16>, Vec<(usize, usize)>)],
    survivors: Option<&[(Vec<u8>, u64, u8, u32)]>,
    max_nets_per_shard: usize,
    pool: &rayon::ThreadPool,
) -> Result<Vec<(String, Vec<u8>, usize)>, String> {
    let own_cnt: usize = chunk_plan.iter().map(|(_, refs)| refs.len()).sum();
    let surv_cnt = survivors.map_or(0, |s| s.len());
    let mut entries: Vec<DigestEntry> = Vec::with_capacity(own_cnt + surv_cnt);

    let mut flat_idx: u32 = 0;
    for (_, refs) in chunk_plan {
        for &(wid, lidx) in refs {
            let sh = &shards[wid];
            let n0 = if lidx == 0 {
                0
            } else {
                sh.name_ends[lidx - 1] as usize
            };
            let n1 = sh.name_ends[lidx] as usize;
            entries.push(DigestEntry {
                name: sh.names_blob[n0..n1].to_vec(),
                hash64: chashes[wid][lidx],
                origin_layer: new_layer_depth,
                origin_flat_idx: flat_idx,
            });
            flat_idx = flat_idx
                .checked_add(1)
                .ok_or_else(|| "Flat net index overflow (> u32::MAX).".to_string())?;
        }
    }
    if let Some(sv) = survivors {
        for (nm, h64, ol, ofi) in sv {
            entries.push(DigestEntry {
                name: nm.clone(),
                hash64: *h64,
                origin_layer: *ol,
                origin_flat_idx: *ofi,
            });
        }
    }
    if entries.is_empty() {
        return Ok(Vec::new());
    }

    pool.install(|| {
        entries.par_sort_unstable_by(|a, b| a.name.cmp(&b.name));
    });

    let shard_cap = max_nets_per_shard.max(10_000);
    let slices: Vec<&[DigestEntry]> = entries.chunks(shard_cap).collect();
    pool.install(|| slices.par_iter().map(|sl| encode_digest_shard(sl)).collect())
}

// ── 3. High-Throughput Rust OA Single-Chunk Decoder (Unified Sink) ───────────

#[inline]
pub(crate) fn check_tombstoned(skip_bitset: Option<&[u8]>, bit_idx: usize) -> bool {
    if let Some(bs) = skip_bitset {
        let byte_i = bit_idx >> 3;
        if byte_i < bs.len() {
            return ((bs[byte_i] >> (bit_idx & 7)) & 1) != 0;
        }
    }
    false
}

#[inline]
pub(crate) fn orient_code_pair(
    fl: u32,
    tl: u32,
    vx: i64,
    vy: i64,
    h_by_ly: &FxHashMap<(u32, i64), Vec<(i64, i64)>>,
    v_by_lx: &FxHashMap<(u32, i64), Vec<(i64, i64)>>,
) -> u8 {
    let mut fl_h = false;
    let mut fl_v = false;
    if let Some(hs) = h_by_ly.get(&(fl, vy)) {
        for &(x0, x1) in hs {
            if x0 <= vx && vx <= x1 {
                fl_h = true;
                break;
            }
        }
    }
    if let Some(vs) = v_by_lx.get(&(fl, vx)) {
        for &(y0, y1) in vs {
            if y0 <= vy && vy <= y1 {
                fl_v = true;
                break;
            }
        }
    }
    let mut tl_h = false;
    let mut tl_v = false;
    if let Some(hs) = h_by_ly.get(&(tl, vy)) {
        for &(x0, x1) in hs {
            if x0 <= vx && vx <= x1 {
                tl_h = true;
                break;
            }
        }
    }
    if let Some(vs) = v_by_lx.get(&(tl, vx)) {
        for &(y0, y1) in vs {
            if y0 <= vy && vy <= y1 {
                tl_v = true;
                break;
            }
        }
    }
    if fl_h && !fl_v {
        if tl_v && !tl_h {
            return 2; // "HV"
        }
        if tl_h && !tl_v {
            return 1; // "H"
        }
    } else if fl_v && !fl_h {
        if tl_h && !tl_v {
            return 4; // "VH"
        }
        if tl_v && !tl_h {
            return 3; // "V"
        }
    }
    0
}

#[inline]
pub(crate) fn push_f32_le(buf: &mut Vec<u8>, v: f32) {
    buf.extend_from_slice(&v.to_le_bytes());
}

#[allow(clippy::too_many_arguments)]
#[pyfunction]
#[pyo3(signature = (
    chunk_bytes,
    is_framed,
    base_coord_scale,
    global_metal_layers,
    layer_default_widths_um,
    ndr_layer_widths,
    default_via_pairs,
    bare_default_pairs,
    oriented_default_keys,
    width_default_keys,
    ndr_rank_by_name,
    target_nets,
    net_prefix,
    bbox_um,
    layer_indices,
    include_vias,
    max_nets,
    max_segments,
    max_net_names,
    tag_override,
    skip_bitset,
    skip_bit_offset
))]
pub fn decode_net_route_chunk_into_arrays_rs<'py>(
    py: Python<'py>,
    chunk_bytes: &[u8],
    is_framed: bool,
    base_coord_scale: f64,
    global_metal_layers: Vec<String>,
    layer_default_widths_um: Vec<f64>,
    ndr_layer_widths: HashMap<String, (Option<f64>, HashMap<String, f64>)>,
    default_via_pairs: Vec<(u32, u32)>,
    bare_default_pairs: Vec<(u32, u32)>,
    oriented_default_keys: Vec<(u32, u32, u8)>,
    width_default_keys: Vec<(u32, u32, u8, u8)>,
    ndr_rank_by_name: HashMap<String, Vec<u8>>,
    target_nets: Option<HashSet<String>>,
    net_prefix: Option<String>,
    bbox_um: Option<(f64, f64, f64, f64)>,
    layer_indices: Option<Vec<u32>>,
    include_vias: bool,
    max_nets: usize,
    max_segments: usize,
    max_net_names: usize,
    tag_override: Option<u32>,
    skip_bitset: Option<&[u8]>,
    skip_bit_offset: usize,
) -> PyResult<Py<PyDict>> {
    let meta = LayerMeta::from_single_chunk_args(
        base_coord_scale,
        global_metal_layers,
        layer_default_widths_um,
        ndr_layer_widths,
        default_via_pairs,
        bare_default_pairs,
        oriented_default_keys,
        width_default_keys,
        ndr_rank_by_name,
    );
    let c_out = py
        .allow_threads(|| {
            decode_single_chunk_soa(
                chunk_bytes,
                is_framed,
                &meta,
                target_nets.as_ref(),
                net_prefix.as_deref(),
                bbox_um,
                layer_indices.as_deref(),
                include_vias,
                max_nets,
                max_segments,
                max_net_names,
                tag_override,
                skip_bitset,
                skip_bit_offset,
            )
        })
        .map_err(PyValueError::new_err)?;

    let out = PyDict::new(py);
    out.set_item("seg_f32_bytes", PyBytes::new(py, &c_out.seg_bytes))?;
    out.set_item("via_f32_bytes", PyBytes::new(py, &c_out.via_bytes))?;
    out.set_item("sample_names", PyList::new(py, &c_out.sample_names)?)?;
    out.set_item("matched_nets", c_out.matched_nets)?;
    out.set_item("added_segs", c_out.added_segs)?;
    out.set_item("added_vias", c_out.added_vias)?;
    out.set_item("truncated", c_out.truncated)?;
    Ok(out.unbind())
}
