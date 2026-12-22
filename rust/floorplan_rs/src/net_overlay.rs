//! Bounded-depth ECO overlay kernels for `DAFPNET1` net-route packs:
//! 1. Canonical per-net BLAKE2b-64 geometry hashing (100% independent of chunking/gcd/via calibration).
//! 2. `NETD` v1 digest shard encoding/decoding (`DAFPNET1` artifact_type = 4) and `TOMB` v1 1-bit
//!    per-ancestor-layer tombstone bitset encoding (`DAFPNET1` artifact_type = 3).
//! 3. High-throughput Rust OA chunk decoder (`decode_net_route_chunk_into_arrays_rs`) with direct
//!    zlib inflate, 1-bit tombstone skip, and zero-copy float32 WebGL SoA emission.

use blake2::digest::{Update, VariableOutput};
use blake2::Blake2bVar;
use flate2::read::ZlibDecoder;
use pyo3::exceptions::PyValueError;
use pyo3::prelude::*;
use pyo3::types::{PyBytes, PyDict, PyList};
use rayon::prelude::*;
use rustc_hash::{FxHashMap, FxHashSet};
use std::collections::{HashMap, HashSet};
use std::io::Read;

use crate::net_encode::{parse_remaps, unpack_net, ShardRemap, UnpackedNet};
use crate::nets_parse::RsNetRouteStore;
use crate::util::{build_pool, push_uvarint, round5, sha256_hex, xz_decompress_bounded, zlib_compress};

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
fn zlib_decompress_bounded(comp: &[u8], max_bytes: usize) -> Result<Vec<u8>, String> {
    let mut dec = ZlibDecoder::new(comp);
    let mut out = Vec::with_capacity((comp.len().saturating_mul(3)).min(max_bytes));
    let mut buf = [0u8; 65536];
    loop {
        let n = dec.read(&mut buf).map_err(|e| format!("zlib inflate error: {e}"))?;
        if n == 0 {
            break;
        }
        if out.len() + n > max_bytes {
            return Err("Decompressed DAFPNET1 payload exceeds size limit.".to_string());
        }
        out.extend_from_slice(&buf[..n]);
    }
    Ok(out)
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
        1 => zlib_decompress_bounded(body, MAX_INFLATE_BYTES),
        2 => xz_decompress_bounded(body, MAX_INFLATE_BYTES),
        _ => Err(format!("Unsupported codec {codec} in Rust DAFPNET1 reader.")),
    }
}

#[inline]
pub(crate) fn read_uvarint(data: &[u8], pos: &mut usize) -> Result<u64, String> {
    let mut val: u64 = 0;
    let mut shift: u32 = 0;
    let len = data.len();
    loop {
        if *pos >= len {
            return Err("Truncated uvarint in DAFPNET1 stream.".to_string());
        }
        let b = data[*pos];
        *pos += 1;
        val |= ((b & 0x7F) as u64) << shift;
        if (b & 0x80) == 0 {
            return Ok(val);
        }
        shift += 7;
        if shift >= 64 {
            return Err("Overflow in uvarint.".to_string());
        }
    }
}

#[inline]
pub(crate) fn read_svarint(data: &[u8], pos: &mut usize) -> Result<i64, String> {
    let z = read_uvarint(data, pos)?;
    Ok(((z >> 1) as i64) ^ (-((z & 1) as i64)))
}

#[inline]
pub(crate) fn skip_uvarints(data: &[u8], pos: &mut usize, count: usize) -> Result<(), String> {
    let len = data.len();
    let mut p = *pos;
    for _ in 0..count {
        loop {
            if p >= len {
                return Err("Truncated uvarint skip in DAFPNET1 stream.".to_string());
            }
            let b = data[p];
            p += 1;
            if (b & 0x80) == 0 {
                break;
            }
        }
    }
    *pos = p;
    Ok(())
}

pub(crate) fn read_str_table(data: &[u8], pos: &mut usize) -> Result<Vec<String>, String> {
    let cnt = read_uvarint(data, pos)? as usize;
    if cnt == 0 {
        return Ok(Vec::new());
    }
    if cnt > data.len().saturating_sub(*pos) {
        return Err("Corrupt string table count in DAFPNET1 stream.".to_string());
    }
    let mut lens = Vec::with_capacity(cnt);
    for _ in 0..cnt {
        lens.push(read_uvarint(data, pos)? as usize);
    }
    let mut out = Vec::with_capacity(cnt);
    for l in lens {
        if l > data.len().saturating_sub(*pos) {
            return Err("Truncated string table in DAFPNET1 stream.".to_string());
        }
        let s = String::from_utf8_lossy(&data[*pos..*pos + l]).into_owned();
        *pos += l;
        out.push(s);
    }
    Ok(out)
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

    // H-segments sorted by canonical layer name + raw DBU coords + taper width bits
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

    // V-segments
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

    // D-segments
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

    // Resolved vias sorted by canonical (fl_name, tl_name, vx, vy, via_master_name)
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

    // Front-coded net names (sorted lexicographically)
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
    let mut raw = Vec::with_capacity(8 + num_layers * 16 + layer_bitsets.iter().map(|b| b.len()).sum::<usize>());
    raw.extend_from_slice(TOMB_MAGIC);
    raw.extend_from_slice(&TOMB_VERSION.to_le_bytes());
    raw.extend_from_slice(&(num_layers as u16).to_le_bytes());
    for k in 0..num_layers {
        let n_cnt = layer_net_counts[k];
        let d_cnt = layer_dead_counts[k].min(n_cnt);
        raw.extend_from_slice(&n_cnt.to_le_bytes());
        raw.extend_from_slice(&d_cnt.to_le_bytes());
        if d_cnt == 0 {
            raw.push(0u8); // ALL ALIVE
        } else if d_cnt == n_cnt {
            raw.push(2u8); // ALL DEAD
        } else {
            raw.push(1u8); // BITSET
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

        // Flatten parent entries into one contiguous Vec so lookups borrow slices cleanly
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
                return Err(format!("Digest origin_layer {lk} exceeds ancestor layer count {num_layers}."));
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
                        survivors.push((name_b.to_vec(), cur_h, pe.origin_layer, pe.origin_flat_idx));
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
            let n0 = if lidx == 0 { 0 } else { sh.name_ends[lidx - 1] as usize };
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

// ── 3. High-Throughput Rust OA Chunk Decoder (Zero-Copy Float32 SoA) ─────────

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
    let res = py.allow_threads(|| -> Result<(Vec<u8>, Vec<u8>, Vec<String>, usize, usize, usize, bool), String> {
        let owned_raw: Vec<u8>;
        let mv: &[u8] = if is_framed {
            owned_raw = unpack_net_route_frame_raw(chunk_bytes, NET_ROUTE_ARTIFACT_TYPE_CHUNK)?;
            &owned_raw
        } else {
            chunk_bytes
        };

        if mv.len() < 36 || &mv[0..4] != NET_ROUTE_CHUNK_BODY_MAGIC {
            return Err("Corrupt DAFPNET1 chunk body header.".to_string());
        }
        let ver = u32::from_le_bytes([mv[4], mv[5], mv[6], mv[7]]);
        if !(1..=4).contains(&ver) {
            return Err(format!("Unsupported NETC chunk version {ver}."));
        }
        let net_count = u32::from_le_bytes([mv[8], mv[9], mv[10], mv[11]]) as usize;
        let h_cnt = u32::from_le_bytes([mv[12], mv[13], mv[14], mv[15]]) as usize;
        let v_cnt = u32::from_le_bytes([mv[16], mv[17], mv[18], mv[19]]) as usize;
        let d_cnt = u32::from_le_bytes([mv[20], mv[21], mv[22], mv[23]]) as usize;
        let via_exc_cnt = u32::from_le_bytes([mv[24], mv[25], mv[26], mv[27]]) as usize;
        let ndr_exc_cnt = u32::from_le_bytes([mv[28], mv[29], mv[30], mv[31]]) as usize;
        let taper_exc_cnt = u32::from_le_bytes([mv[32], mv[33], mv[34], mv[35]]) as usize;
        let mut pos = 36usize;

        if net_count == 0 {
            return Ok((Vec::new(), Vec::new(), Vec::new(), 0, 0, 0, false));
        }

        // Fast check: if skip_bitset marks every net in this chunk dead, return immediately!
        if let Some(bs) = skip_bitset {
            let mut any_alive = false;
            for ni in 0..net_count {
                let bi = skip_bit_offset + ni;
                let byte_i = bi >> 3;
                if byte_i >= bs.len() || ((bs[byte_i] >> (bi & 7)) & 1) == 0 {
                    any_alive = true;
                    break;
                }
            }
            if !any_alive {
                return Ok((Vec::new(), Vec::new(), Vec::new(), 0, 0, 0, false));
            }
        }

        // Stream 0: local tables
        let chunk_coord_gcd = read_uvarint(mv, &mut pos)?.max(1);
        let local_layer_names = read_str_table(mv, &mut pos)?;
        let local_ndr_names = read_str_table(mv, &mut pos)?;
        let _local_via_names = read_str_table(mv, &mut pos)?;
        let taper_tbl_cnt = read_uvarint(mv, &mut pos)? as usize;
        let t_bytes = taper_tbl_cnt
            .checked_mul(4)
            .ok_or_else(|| "Truncated taper width table in DAFPNET1 chunk.".to_string())?;
        if t_bytes > mv.len().saturating_sub(pos) {
            return Err("Truncated taper width table in DAFPNET1 chunk.".to_string());
        }
        let mut local_taper_vals: Vec<f64> = Vec::with_capacity(taper_tbl_cnt);
        if taper_tbl_cnt > 0 {
            for i in 0..taper_tbl_cnt {
                let o = pos + i * 4;
                let fv = f32::from_le_bytes([mv[o], mv[o + 1], mv[o + 2], mv[o + 3]]);
                local_taper_vals.push(fv as f64);
            }
            pos += t_bytes;
        }

        let mut spec_cnt = 0usize;
        let mut spec_fl: &[u8] = &[];
        let mut spec_tl: &[u8] = &[];
        if ver >= 2 && via_exc_cnt > 0 {
            spec_cnt = read_uvarint(mv, &mut pos)? as usize;
            if spec_cnt > 0 {
                let spec_bytes = spec_cnt
                    .checked_mul(2)
                    .ok_or_else(|| "Truncated via spec table in DAFPNET1 chunk.".to_string())?;
                if spec_bytes > mv.len().saturating_sub(pos) {
                    return Err("Truncated via spec table in DAFPNET1 chunk.".to_string());
                }
                spec_fl = &mv[pos..pos + spec_cnt];
                pos += spec_cnt;
                spec_tl = &mv[pos..pos + spec_cnt];
                pos += spec_cnt;
                skip_uvarints(mv, &mut pos, spec_cnt)?;
            }
        }

        let mut global_layer_id_by_name: FxHashMap<&str, u32> = FxHashMap::default();
        for (i, nm) in global_metal_layers.iter().enumerate() {
            global_layer_id_by_name.insert(nm.as_str(), i as u32);
        }
        let mut local_to_global_layer = [0u32; 256];
        for i in 0..256 {
            local_to_global_layer[i] = if i < local_layer_names.len() {
                global_layer_id_by_name
                    .get(local_layer_names[i].as_str())
                    .copied()
                    .unwrap_or(i as u32)
            } else {
                i as u32
            };
        }

        // Stream 1: front-coded net names + anchors + v4 bboxes
        let mut prefix_lens: Vec<usize> = Vec::with_capacity(net_count.min(mv.len()));
        for _ in 0..net_count {
            prefix_lens.push(read_uvarint(mv, &mut pos)? as usize);
        }
        let mut suffix_lens: Vec<usize> = Vec::with_capacity(net_count.min(mv.len()));
        let mut total_suf: usize = 0;
        for _ in 0..net_count {
            let sl = read_uvarint(mv, &mut pos)? as usize;
            suffix_lens.push(sl);
            total_suf = total_suf
                .checked_add(sl)
                .ok_or_else(|| "Corrupt front-coded net names in DAFPNET1 chunk.".to_string())?;
        }
        if total_suf > mv.len().saturating_sub(pos) {
            return Err("Corrupt front-coded net names in DAFPNET1 chunk.".to_string());
        }

        let need_names = target_nets.is_some() || net_prefix.is_some() || max_net_names > 0;
        let has_name_filter = target_nets.is_some() || net_prefix.is_some();
        let mut names: Vec<String> = Vec::new();
        let mut name_match_mask: Option<Vec<u8>> = None;

        if need_names {
            names.reserve(net_count);
            let mut m_mask = if has_name_filter { vec![0u8; net_count] } else { Vec::new() };
            let mut any_nm_match = false;
            let mut prev_b: Vec<u8> = Vec::new();
            let pfx_str = net_prefix.as_deref();
            for i in 0..net_count {
                let plen = prefix_lens[i];
                let slen = suffix_lens[i];
                if plen > prev_b.len() {
                    return Err("Corrupt prefix len in DAFPNET1 chunk.".to_string());
                }
                prev_b.truncate(plen);
                prev_b.extend_from_slice(&mv[pos..pos + slen]);
                pos += slen;
                let nm = String::from_utf8_lossy(&prev_b).into_owned();
                if has_name_filter && !check_tombstoned(skip_bitset, skip_bit_offset + i) {
                    let ok_t = target_nets.as_ref().map_or(true, |s| s.contains(&nm));
                    let ok_p = pfx_str.map_or(true, |p| nm.starts_with(p));
                    if ok_t && ok_p {
                        m_mask[i] = 1;
                        any_nm_match = true;
                    }
                }
                names.push(nm);
            }
            if has_name_filter {
                if !any_nm_match {
                    return Ok((Vec::new(), Vec::new(), Vec::new(), 0, 0, 0, false));
                }
                name_match_mask = Some(m_mask);
            }
        } else {
            pos += total_suf;
        }

        let mut anchor_xd: Vec<i64> = Vec::with_capacity(net_count);
        for _ in 0..net_count {
            anchor_xd.push(read_svarint(mv, &mut pos)?);
        }
        let mut anchor_yd: Vec<i64> = Vec::with_capacity(net_count);
        for _ in 0..net_count {
            anchor_yd.push(read_svarint(mv, &mut pos)?);
        }
        let mut net_bw: Vec<i64> = Vec::new();
        let mut net_bh: Vec<i64> = Vec::new();
        if ver >= 4 {
            net_bw.reserve(net_count);
            net_bh.reserve(net_count);
            for _ in 0..net_count {
                net_bw.push(read_uvarint(mv, &mut pos)? as i64);
            }
            for _ in 0..net_count {
                net_bh.push(read_uvarint(mv, &mut pos)? as i64);
            }
        }

        let scale = base_coord_scale * (chunk_coord_gcd as f64);
        let has_bbox = bbox_um.is_some();
        let (q_bx0, q_by0, q_bx1, q_by1) = if let Some((bx0, by0, bx1, by1)) = bbox_um {
            (
                (bx0 / scale).floor() as i64,
                (by0 / scale).floor() as i64,
                (bx1 / scale).ceil() as i64,
                (by1 / scale).ceil() as i64,
            )
        } else {
            (0i64, 0i64, 0i64, 0i64)
        };

        // Combined active_net_mask: applies tombstone skip + name filter + v4 bbox early exit BEFORE decoding segments!
        let mut active_mask: Vec<u8> = vec![0u8; net_count];
        let mut any_active = false;
        if has_bbox && ver >= 4 {
            let mut ax = 0i64;
            let mut ay = 0i64;
            for ni in 0..net_count {
                ax += anchor_xd[ni];
                ay += anchor_yd[ni];
                if check_tombstoned(skip_bitset, skip_bit_offset + ni) {
                    continue;
                }
                if let Some(ref mm) = name_match_mask {
                    if mm[ni] == 0 {
                        continue;
                    }
                }
                if ax <= q_bx1 && ay <= q_by1 && ax + net_bw[ni] >= q_bx0 && ay + net_bh[ni] >= q_by0 {
                    active_mask[ni] = 1;
                    any_active = true;
                }
            }
        } else {
            for ni in 0..net_count {
                if check_tombstoned(skip_bitset, skip_bit_offset + ni) {
                    continue;
                }
                if let Some(ref mm) = name_match_mask {
                    if mm[ni] == 0 {
                        continue;
                    }
                }
                active_mask[ni] = 1;
                any_active = true;
            }
        }
        if !any_active {
            return Ok((Vec::new(), Vec::new(), Vec::new(), 0, 0, 0, false));
        }

        // Stream 2: NDR exceptions
        let mut ndr_by_net: FxHashMap<usize, u8> = FxHashMap::default();
        if ndr_exc_cnt > 0 {
            let mut ndr_d = Vec::with_capacity(ndr_exc_cnt);
            for _ in 0..ndr_exc_cnt {
                ndr_d.push(read_uvarint(mv, &mut pos)? as usize);
            }
            if pos + ndr_exc_cnt > mv.len() {
                return Err("Truncated NDR stream in DAFPNET1 chunk.".to_string());
            }
            let ndr_vals = &mv[pos..pos + ndr_exc_cnt];
            pos += ndr_exc_cnt;
            let mut cur_n = 0usize;
            for i in 0..ndr_exc_cnt {
                cur_n += ndr_d[i];
                if cur_n < net_count && active_mask[cur_n] != 0 {
                    ndr_by_net.insert(cur_n, ndr_vals[i]);
                }
            }
        }

        // Stream 3: segment counts per net
        let mut h_counts = Vec::with_capacity(net_count.min(mv.len()));
        let mut h_sum = 0usize;
        for _ in 0..net_count {
            let c = read_uvarint(mv, &mut pos)? as usize;
            h_sum = h_sum
                .checked_add(c)
                .ok_or_else(|| "Corrupt H segment count sum in DAFPNET1 chunk.".to_string())?;
            h_counts.push(c);
        }
        if h_sum > h_cnt {
            return Err("H segment count sum exceeds chunk header h_cnt.".to_string());
        }
        let mut v_counts = Vec::with_capacity(net_count.min(mv.len()));
        let mut v_sum = 0usize;
        for _ in 0..net_count {
            let c = read_uvarint(mv, &mut pos)? as usize;
            v_sum = v_sum
                .checked_add(c)
                .ok_or_else(|| "Corrupt V segment count sum in DAFPNET1 chunk.".to_string())?;
            v_counts.push(c);
        }
        if v_sum > v_cnt {
            return Err("V segment count sum exceeds chunk header v_cnt.".to_string());
        }
        let d_counts = if d_cnt > 0 {
            let mut v = Vec::with_capacity(net_count.min(mv.len()));
            let mut d_sum = 0usize;
            for _ in 0..net_count {
                let c = read_uvarint(mv, &mut pos)? as usize;
                d_sum = d_sum
                    .checked_add(c)
                    .ok_or_else(|| "Corrupt D segment count sum in DAFPNET1 chunk.".to_string())?;
                v.push(c);
            }
            if d_sum > d_cnt {
                return Err("D segment count sum exceeds chunk header d_cnt.".to_string());
            }
            v
        } else {
            vec![0usize; net_count]
        };

        // Stream 4: H-segments
        if pos + h_cnt > mv.len() {
            return Err("Truncated H layers in DAFPNET1 chunk.".to_string());
        }
        let h_layers = &mv[pos..pos + h_cnt];
        pos += h_cnt;
        let mut h_yd = Vec::with_capacity(h_cnt);
        for _ in 0..h_cnt {
            h_yd.push(read_svarint(mv, &mut pos)?);
        }
        let mut h_xd = Vec::with_capacity(h_cnt);
        for _ in 0..h_cnt {
            h_xd.push(read_svarint(mv, &mut pos)?);
        }
        let mut h_ln = Vec::with_capacity(h_cnt);
        for _ in 0..h_cnt {
            h_ln.push(read_uvarint(mv, &mut pos)? as i64);
        }

        // Stream 5: V-segments
        if pos + v_cnt > mv.len() {
            return Err("Truncated V layers in DAFPNET1 chunk.".to_string());
        }
        let v_layers = &mv[pos..pos + v_cnt];
        pos += v_cnt;
        let mut v_xd = Vec::with_capacity(v_cnt);
        for _ in 0..v_cnt {
            v_xd.push(read_svarint(mv, &mut pos)?);
        }
        let mut v_yd = Vec::with_capacity(v_cnt);
        for _ in 0..v_cnt {
            v_yd.push(read_svarint(mv, &mut pos)?);
        }
        let mut v_ln = Vec::with_capacity(v_cnt);
        for _ in 0..v_cnt {
            v_ln.push(read_uvarint(mv, &mut pos)? as i64);
        }

        // Stream 6: D-segments
        if pos + d_cnt > mv.len() {
            return Err("Truncated D layers in DAFPNET1 chunk.".to_string());
        }
        let d_layers = &mv[pos..pos + d_cnt];
        pos += d_cnt;
        let mut d_x0d = Vec::with_capacity(d_cnt);
        for _ in 0..d_cnt {
            d_x0d.push(read_svarint(mv, &mut pos)?);
        }
        let mut d_y0d = Vec::with_capacity(d_cnt);
        for _ in 0..d_cnt {
            d_y0d.push(read_svarint(mv, &mut pos)?);
        }
        let mut d_dxv = Vec::with_capacity(d_cnt);
        for _ in 0..d_cnt {
            d_dxv.push(read_svarint(mv, &mut pos)?);
        }
        let mut d_dyv = Vec::with_capacity(d_cnt);
        for _ in 0..d_cnt {
            d_dyv.push(read_svarint(mv, &mut pos)?);
        }

        // Stream 7: Via exceptions
        let mut v1_vias_by_net: FxHashMap<usize, Vec<(u8, u8, i64, i64)>> = FxHashMap::default();
        let mut ep_vias_by_net: FxHashMap<usize, Vec<(usize, usize)>> = FxHashMap::default();
        let mut int_vias_by_net: FxHashMap<usize, Vec<(usize, usize, i64)>> = FxHashMap::default();
        let mut coord_vias_by_net: FxHashMap<usize, Vec<(usize, i64, i64)>> = FxHashMap::default();

        if via_exc_cnt > 0 && include_vias {
            if ver == 1 {
                let mut vn_d = Vec::with_capacity(via_exc_cnt);
                for _ in 0..via_exc_cnt {
                    vn_d.push(read_uvarint(mv, &mut pos)? as usize);
                }
                skip_uvarints(mv, &mut pos, via_exc_cnt)?;
                if pos + via_exc_cnt * 2 > mv.len() {
                    return Err("Truncated v1 via layers.".to_string());
                }
                let v_fl = &mv[pos..pos + via_exc_cnt];
                pos += via_exc_cnt;
                let v_tl = &mv[pos..pos + via_exc_cnt];
                pos += via_exc_cnt;
                let mut v_xr = Vec::with_capacity(via_exc_cnt);
                for _ in 0..via_exc_cnt {
                    v_xr.push(read_uvarint(mv, &mut pos)? as i64);
                }
                let mut v_yr = Vec::with_capacity(via_exc_cnt);
                for _ in 0..via_exc_cnt {
                    v_yr.push(read_uvarint(mv, &mut pos)? as i64);
                }
                let mut cur_vn = 0usize;
                for i in 0..via_exc_cnt {
                    cur_vn += vn_d[i];
                    if cur_vn < net_count && active_mask[cur_vn] != 0 {
                        v1_vias_by_net
                            .entry(cur_vn)
                            .or_default()
                            .push((v_fl[i], v_tl[i], v_xr[i], v_yr[i]));
                    }
                }
            } else {
                let ep_cnt = read_uvarint(mv, &mut pos)? as usize;
                let int_cnt = read_uvarint(mv, &mut pos)? as usize;
                let coord_cnt = read_uvarint(mv, &mut pos)? as usize;
                if ep_cnt + int_cnt + coord_cnt != via_exc_cnt {
                    return Err("Corrupt v2 via exception tier counts.".to_string());
                }
                if ep_cnt > 0 {
                    let mut en_d = Vec::with_capacity(ep_cnt);
                    for _ in 0..ep_cnt {
                        en_d.push(read_uvarint(mv, &mut pos)? as usize);
                    }
                    let mut es_ids = Vec::with_capacity(ep_cnt);
                    for _ in 0..ep_cnt {
                        es_ids.push(read_uvarint(mv, &mut pos)? as usize);
                    }
                    let mut e_refs = Vec::with_capacity(ep_cnt);
                    for _ in 0..ep_cnt {
                        e_refs.push(read_uvarint(mv, &mut pos)? as usize);
                    }
                    let mut cur_vn = 0usize;
                    let mut prev_vn: isize = -1;
                    let mut cur_ep = 0usize;
                    for i in 0..ep_cnt {
                        cur_vn += en_d[i];
                        let ref_val = if ver >= 3 {
                            if (cur_vn as isize) != prev_vn {
                                cur_ep = 0;
                                prev_vn = cur_vn as isize;
                            }
                            cur_ep += e_refs[i];
                            cur_ep
                        } else {
                            e_refs[i]
                        };
                        if cur_vn < net_count && active_mask[cur_vn] != 0 {
                            ep_vias_by_net.entry(cur_vn).or_default().push((es_ids[i], ref_val));
                        }
                    }
                }
                if int_cnt > 0 {
                    let mut in_d = Vec::with_capacity(int_cnt);
                    for _ in 0..int_cnt {
                        in_d.push(read_uvarint(mv, &mut pos)? as usize);
                    }
                    let mut is_ids = Vec::with_capacity(int_cnt);
                    for _ in 0..int_cnt {
                        is_ids.push(read_uvarint(mv, &mut pos)? as usize);
                    }
                    let mut i_segs = Vec::with_capacity(int_cnt);
                    for _ in 0..int_cnt {
                        i_segs.push(read_uvarint(mv, &mut pos)? as usize);
                    }
                    let mut i_offs = Vec::with_capacity(int_cnt);
                    for _ in 0..int_cnt {
                        i_offs.push(read_uvarint(mv, &mut pos)? as i64);
                    }
                    let mut cur_vn = 0usize;
                    let mut prev_vn: isize = -1;
                    let mut cur_si = 0usize;
                    for i in 0..int_cnt {
                        cur_vn += in_d[i];
                        let si_val = if ver >= 3 {
                            if (cur_vn as isize) != prev_vn {
                                cur_si = 0;
                                prev_vn = cur_vn as isize;
                            }
                            cur_si += i_segs[i];
                            cur_si
                        } else {
                            i_segs[i]
                        };
                        if cur_vn < net_count && active_mask[cur_vn] != 0 {
                            int_vias_by_net
                                .entry(cur_vn)
                                .or_default()
                                .push((is_ids[i], si_val, i_offs[i]));
                        }
                    }
                }
                if coord_cnt > 0 {
                    let mut cn_d = Vec::with_capacity(coord_cnt);
                    for _ in 0..coord_cnt {
                        cn_d.push(read_uvarint(mv, &mut pos)? as usize);
                    }
                    let mut cs_ids = Vec::with_capacity(coord_cnt);
                    for _ in 0..coord_cnt {
                        cs_ids.push(read_uvarint(mv, &mut pos)? as usize);
                    }
                    let mut c_dx = Vec::with_capacity(coord_cnt);
                    for _ in 0..coord_cnt {
                        c_dx.push(read_svarint(mv, &mut pos)?);
                    }
                    let mut c_dy = Vec::with_capacity(coord_cnt);
                    for _ in 0..coord_cnt {
                        c_dy.push(read_svarint(mv, &mut pos)?);
                    }
                    let mut cur_vn = 0usize;
                    for i in 0..coord_cnt {
                        cur_vn += cn_d[i];
                        if cur_vn < net_count && active_mask[cur_vn] != 0 {
                            coord_vias_by_net
                                .entry(cur_vn)
                                .or_default()
                                .push((cs_ids[i], c_dx[i], c_dy[i]));
                        }
                    }
                }
            }
        } else if via_exc_cnt > 0 && taper_exc_cnt > 0 {
            if ver == 1 {
                skip_uvarints(mv, &mut pos, via_exc_cnt * 2)?;
                pos += via_exc_cnt * 2;
                skip_uvarints(mv, &mut pos, via_exc_cnt * 2)?;
            } else {
                let ep_cnt = read_uvarint(mv, &mut pos)? as usize;
                let int_cnt = read_uvarint(mv, &mut pos)? as usize;
                let coord_cnt = read_uvarint(mv, &mut pos)? as usize;
                if ep_cnt > 0 {
                    skip_uvarints(mv, &mut pos, ep_cnt * 3)?;
                }
                if int_cnt > 0 {
                    skip_uvarints(mv, &mut pos, int_cnt * 4)?;
                }
                if coord_cnt > 0 {
                    skip_uvarints(mv, &mut pos, coord_cnt * 4)?;
                }
            }
        }

        // Stream 8: Taper width exceptions
        let mut taper_map: FxHashMap<(u8, usize), f64> = FxHashMap::default();
        if taper_exc_cnt > 0 {
            if pos + taper_exc_cnt > mv.len() {
                return Err("Truncated taper kinds.".to_string());
            }
            let t_kinds = &mv[pos..pos + taper_exc_cnt];
            pos += taper_exc_cnt;
            let mut t_idx_d = Vec::with_capacity(taper_exc_cnt);
            for _ in 0..taper_exc_cnt {
                t_idx_d.push(read_uvarint(mv, &mut pos)? as usize);
            }
            let mut t_w_ids = Vec::with_capacity(taper_exc_cnt);
            for _ in 0..taper_exc_cnt {
                t_w_ids.push(read_uvarint(mv, &mut pos)? as usize);
            }
            let mut prev_k: i32 = -1;
            let mut prev_si: usize = 0;
            for i in 0..taper_exc_cnt {
                let k = t_kinds[i];
                if (k as i32) != prev_k {
                    prev_k = k as i32;
                    prev_si = 0;
                }
                prev_si += t_idx_d[i];
                let tw_i = t_w_ids[i];
                if tw_i < local_taper_vals.len() {
                    taper_map.insert((k, prev_si), local_taper_vals[tw_i]);
                }
            }
        }

        let mut dlw = [0.05f64; 256];
        for (i, &w) in layer_default_widths_um.iter().enumerate().take(256) {
            dlw[i] = w;
        }
        let mut ndr_width_cache: FxHashMap<(u8, u8), f64> = FxHashMap::default();
        let resolve_ndr_width = |lndr_id: u8, ll: u8, gidx: u32, cache: &mut FxHashMap<(u8, u8), f64>| -> f64 {
            if let Some(&w) = cache.get(&(lndr_id, ll)) {
                return w;
            }
            let mut w = dlw[(gidx as usize).min(255)];
            if lndr_id >= 1 && (lndr_id as usize) <= local_ndr_names.len() {
                let rname = &local_ndr_names[(lndr_id - 1) as usize];
                if let Some((def_w, lmap)) = ndr_layer_widths.get(rname) {
                    let lname_up = if (ll as usize) < local_layer_names.len() {
                        local_layer_names[ll as usize].to_ascii_uppercase()
                    } else {
                        format!("M{}", ll + 1)
                    };
                    if let Some(&lw) = lmap.get(&lname_up) {
                        if lw > 0.0 {
                            w = lw;
                        }
                    } else if let Some(dw) = def_w {
                        if *dw > 0.0 {
                            w = *dw;
                        }
                    }
                }
            }
            cache.insert((lndr_id, ll), w);
            w
        };

        let layer_filter_set: Option<FxHashSet<u32>> = layer_indices.map(|v| v.into_iter().collect());
        let bare_set: FxHashSet<(u32, u32)> = bare_default_pairs.into_iter().collect();
        let orient_set: FxHashSet<(u32, u32, u8)> = oriented_default_keys.into_iter().collect();
        let width_set: FxHashSet<(u32, u32, u8, u8)> = width_default_keys.into_iter().collect();
        let via_relevant_layers: Option<FxHashSet<u32>> = if let Some(ref lf) = layer_filter_set {
            if include_vias && !default_via_pairs.is_empty() {
                let mut s = FxHashSet::default();
                for &(fl, tl) in &default_via_pairs {
                    if lf.contains(&fl) || lf.contains(&tl) {
                        s.insert(fl);
                        s.insert(tl);
                    }
                }
                Some(s)
            } else {
                None
            }
        } else {
            None
        };

        let mut spec_gfl = Vec::with_capacity(spec_cnt);
        let mut spec_gtl = Vec::with_capacity(spec_cnt);
        if ver >= 2 && spec_cnt > 0 {
            for s_i in 0..spec_cnt {
                let mut ga = local_to_global_layer[spec_fl[s_i] as usize];
                let mut gb = local_to_global_layer[spec_tl[s_i] as usize];
                if ga > gb {
                    std::mem::swap(&mut ga, &mut gb);
                }
                spec_gfl.push(ga);
                spec_gtl.push(gb);
            }
        }

        let track_implicit = include_vias && !default_via_pairs.is_empty();
        let has_taper = !taper_map.is_empty();

        let mut seg_bytes: Vec<u8> = Vec::with_capacity(((h_cnt + v_cnt + d_cnt).min(max_segments)) * 24);
        let mut via_bytes: Vec<u8> = Vec::with_capacity(if include_vias { 4096 } else { 0 });
        let mut sample_names: Vec<String> = Vec::new();
        let mut matched_nets = 0usize;
        let mut added_segs = 0usize;
        let mut added_vias = 0usize;
        let mut truncated = false;

        let mut h_off = 0usize;
        let mut v_off = 0usize;
        let mut d_off = 0usize;
        let mut cur_ax = 0i64;
        let mut cur_ay = 0i64;

        for ni in 0..net_count {
            cur_ax += anchor_xd[ni];
            cur_ay += anchor_yd[ni];
            let hc = h_counts[ni];
            let vc = v_counts[ni];
            let dc = d_counts[ni];

            if active_mask[ni] == 0 {
                h_off += hc;
                v_off += vc;
                d_off += dc;
                continue;
            }
            if has_bbox && ver < 4 && (cur_ax > q_bx1 || cur_ay > q_by1) {
                h_off += hc;
                v_off += vc;
                d_off += dc;
                continue;
            }
            if matched_nets >= max_nets || added_segs >= max_segments {
                truncated = true;
                break;
            }

            let lndr_id = ndr_by_net.get(&ni).copied().unwrap_or(0);
            let ndr_name_opt: Option<&str> = if lndr_id >= 1 && (lndr_id as usize) <= local_ndr_names.len() {
                Some(local_ndr_names[(lndr_id - 1) as usize].as_str())
            } else {
                None
            };
            let tag = tag_override.unwrap_or(if ndr_name_opt.is_some() {
                NET_ROUTE_TAG_NDR
            } else {
                NET_ROUTE_TAG_NORMAL
            });
            let tag_shift = tag << 8;

            let seg_start_len = seg_bytes.len();
            let via_start_len = via_bytes.len();
            let mut cur_hx = cur_ax;
            let mut cur_hy = cur_ay;
            let mut cur_vx = cur_ax;
            let mut cur_vy = cur_ay;
            let mut cur_dx = cur_ax;
            let mut cur_dy = cur_ay;

            let net_ep_vias = if include_vias && ver >= 2 { ep_vias_by_net.get(&ni) } else { None };
            let net_int_vias = if include_vias && ver >= 2 { int_vias_by_net.get(&ni) } else { None };
            let need_seg_refs = net_ep_vias.is_some() || net_int_vias.is_some();
            let mut seg_refs: Vec<(i64, i64, i64, i64)> = if need_seg_refs {
                Vec::with_capacity(hc + vc + dc)
            } else {
                Vec::new()
            };

            let mut ep_by_glayer: FxHashMap<u32, FxHashSet<(i64, i64)>> = FxHashMap::default();
            let mut h_by_ly: FxHashMap<(u32, i64), Vec<(i64, i64)>> = FxHashMap::default();
            let mut v_by_lx: FxHashMap<(u32, i64), Vec<(i64, i64)>> = FxHashMap::default();

            for j in h_off..h_off + hc {
                cur_hy += h_yd[j];
                cur_hx += h_xd[j];
                let x0_q = cur_hx;
                let x1_q = x0_q + h_ln[j];
                let y_q = cur_hy;
                if need_seg_refs {
                    seg_refs.push((x0_q, y_q, x1_q, y_q));
                }
                if has_bbox && (x1_q < q_bx0 || x0_q > q_bx1 || y_q < q_by0 || y_q > q_by1) {
                    continue;
                }
                let ll = h_layers[j];
                let gidx = local_to_global_layer[ll as usize];
                if track_implicit && via_relevant_layers.as_ref().map_or(true, |s| s.contains(&gidx)) {
                    let pts = ep_by_glayer.entry(gidx).or_default();
                    pts.insert((x0_q, y_q));
                    pts.insert((x1_q, y_q));
                    h_by_ly.entry((gidx, y_q)).or_default().push((x0_q, x1_q));
                }
                if let Some(ref lf) = layer_filter_set {
                    if !lf.contains(&gidx) {
                        continue;
                    }
                }
                if added_segs >= max_segments {
                    truncated = true;
                    break;
                }
                let w_u = if has_taper {
                    taper_map.get(&(0u8, j)).copied().unwrap_or_else(|| {
                        if lndr_id == 0 {
                            dlw[(gidx as usize).min(255)]
                        } else {
                            resolve_ndr_width(lndr_id, ll, gidx, &mut ndr_width_cache)
                        }
                    })
                } else if lndr_id == 0 {
                    dlw[(gidx as usize).min(255)]
                } else {
                    resolve_ndr_width(lndr_id, ll, gidx, &mut ndr_width_cache)
                };
                let y_u = (y_q as f64 * scale) as f32;
                push_f32_le(&mut seg_bytes, (x0_q as f64 * scale) as f32);
                push_f32_le(&mut seg_bytes, y_u);
                push_f32_le(&mut seg_bytes, (x1_q as f64 * scale) as f32);
                push_f32_le(&mut seg_bytes, y_u);
                push_f32_le(&mut seg_bytes, w_u as f32);
                push_f32_le(&mut seg_bytes, ((gidx & 0xFF) | tag_shift) as f32);
                added_segs += 1;
            }

            if !truncated {
                for j in v_off..v_off + vc {
                    cur_vx += v_xd[j];
                    cur_vy += v_yd[j];
                    let x_q = cur_vx;
                    let y0_q = cur_vy;
                    let y1_q = y0_q + v_ln[j];
                    if need_seg_refs {
                        seg_refs.push((x_q, y0_q, x_q, y1_q));
                    }
                    if has_bbox && (x_q < q_bx0 || x_q > q_bx1 || y1_q < q_by0 || y0_q > q_by1) {
                        continue;
                    }
                    let ll = v_layers[j];
                    let gidx = local_to_global_layer[ll as usize];
                    if track_implicit && via_relevant_layers.as_ref().map_or(true, |s| s.contains(&gidx)) {
                        let pts = ep_by_glayer.entry(gidx).or_default();
                        pts.insert((x_q, y0_q));
                        pts.insert((x_q, y1_q));
                        v_by_lx.entry((gidx, x_q)).or_default().push((y0_q, y1_q));
                    }
                    if let Some(ref lf) = layer_filter_set {
                        if !lf.contains(&gidx) {
                            continue;
                        }
                    }
                    if added_segs >= max_segments {
                        truncated = true;
                        break;
                    }
                    let w_u = if has_taper {
                        taper_map.get(&(1u8, j)).copied().unwrap_or_else(|| {
                            if lndr_id == 0 {
                                dlw[(gidx as usize).min(255)]
                            } else {
                                resolve_ndr_width(lndr_id, ll, gidx, &mut ndr_width_cache)
                            }
                        })
                    } else if lndr_id == 0 {
                        dlw[(gidx as usize).min(255)]
                    } else {
                        resolve_ndr_width(lndr_id, ll, gidx, &mut ndr_width_cache)
                    };
                    let x_u = (x_q as f64 * scale) as f32;
                    push_f32_le(&mut seg_bytes, x_u);
                    push_f32_le(&mut seg_bytes, (y0_q as f64 * scale) as f32);
                    push_f32_le(&mut seg_bytes, x_u);
                    push_f32_le(&mut seg_bytes, (y1_q as f64 * scale) as f32);
                    push_f32_le(&mut seg_bytes, w_u as f32);
                    push_f32_le(&mut seg_bytes, ((gidx & 0xFF) | tag_shift) as f32);
                    added_segs += 1;
                }
            }

            if !truncated && dc > 0 {
                for j in d_off..d_off + dc {
                    cur_dx += d_x0d[j];
                    cur_dy += d_y0d[j];
                    let x0_q = cur_dx;
                    let y0_q = cur_dy;
                    let x1_q = x0_q + d_dxv[j];
                    let y1_q = y0_q + d_dyv[j];
                    if need_seg_refs {
                        seg_refs.push((x0_q, y0_q, x1_q, y1_q));
                    }
                    if has_bbox
                        && (x0_q.max(x1_q) < q_bx0
                            || x0_q.min(x1_q) > q_bx1
                            || y0_q.max(y1_q) < q_by0
                            || y0_q.min(y1_q) > q_by1)
                    {
                        continue;
                    }
                    let ll = d_layers[j];
                    let gidx = local_to_global_layer[ll as usize];
                    if track_implicit && via_relevant_layers.as_ref().map_or(true, |s| s.contains(&gidx)) {
                        let pts = ep_by_glayer.entry(gidx).or_default();
                        pts.insert((x0_q, y0_q));
                        pts.insert((x1_q, y1_q));
                    }
                    if let Some(ref lf) = layer_filter_set {
                        if !lf.contains(&gidx) {
                            continue;
                        }
                    }
                    if added_segs >= max_segments {
                        truncated = true;
                        break;
                    }
                    let w_u = if has_taper {
                        taper_map.get(&(2u8, j)).copied().unwrap_or_else(|| {
                            if lndr_id == 0 {
                                dlw[(gidx as usize).min(255)]
                            } else {
                                resolve_ndr_width(lndr_id, ll, gidx, &mut ndr_width_cache)
                            }
                        })
                    } else if lndr_id == 0 {
                        dlw[(gidx as usize).min(255)]
                    } else {
                        resolve_ndr_width(lndr_id, ll, gidx, &mut ndr_width_cache)
                    };
                    push_f32_le(&mut seg_bytes, (x0_q as f64 * scale) as f32);
                    push_f32_le(&mut seg_bytes, (y0_q as f64 * scale) as f32);
                    push_f32_le(&mut seg_bytes, (x1_q as f64 * scale) as f32);
                    push_f32_le(&mut seg_bytes, (y1_q as f64 * scale) as f32);
                    push_f32_le(&mut seg_bytes, w_u as f32);
                    push_f32_le(&mut seg_bytes, ((gidx & 0xFF) | tag_shift) as f32);
                    added_segs += 1;
                }
            }

            h_off += hc;
            v_off += vc;
            d_off += dc;

            if include_vias && !truncated {
                let mut explicit_coords: FxHashSet<(u32, u32, i64, i64)> = FxHashSet::default();
                let mut emit_via = |fl: u32, tl: u32, vx: i64, vy: i64| {
                    if has_bbox && (vx < q_bx0 || vx > q_bx1 || vy < q_by0 || vy > q_by1) {
                        return;
                    }
                    if let Some(ref lf) = layer_filter_set {
                        if !lf.contains(&fl) && !lf.contains(&tl) {
                            return;
                        }
                    }
                    push_f32_le(&mut via_bytes, (vx as f64 * scale) as f32);
                    push_f32_le(&mut via_bytes, (vy as f64 * scale) as f32);
                    push_f32_le(&mut via_bytes, (fl & 0xFF) as f32);
                    push_f32_le(&mut via_bytes, ((tl & 0xFF) | tag_shift) as f32);
                    added_vias += 1;
                };

                if ver == 1 {
                    if let Some(nv) = v1_vias_by_net.get(&ni) {
                        for &(lfl, ltl, vxr, vyr) in nv {
                            let vx = cur_ax + vxr;
                            let vy = cur_ay + vyr;
                            let mut fl = local_to_global_layer[lfl as usize];
                            let mut tl = local_to_global_layer[ltl as usize];
                            if fl > tl {
                                std::mem::swap(&mut fl, &mut tl);
                            }
                            explicit_coords.insert((fl, tl, vx, vy));
                            emit_via(fl, tl, vx, vy);
                        }
                    }
                } else {
                    if let Some(ev) = net_ep_vias {
                        for &(sp_id, ep_ref) in ev {
                            let seg_idx = ep_ref >> 1;
                            if sp_id < spec_cnt && seg_idx < seg_refs.len() {
                                let (sx0, sy0, sx1, sy1) = seg_refs[seg_idx];
                                let (vx, vy) = if (ep_ref & 1) != 0 { (sx1, sy1) } else { (sx0, sy0) };
                                let fl = spec_gfl[sp_id];
                                let tl = spec_gtl[sp_id];
                                explicit_coords.insert((fl, tl, vx, vy));
                                emit_via(fl, tl, vx, vy);
                            }
                        }
                    }
                    if let Some(iv) = net_int_vias {
                        for &(sp_id, seg_idx, off_g) in iv {
                            if sp_id < spec_cnt && seg_idx < seg_refs.len() {
                                let (sx0, sy0, _, _) = seg_refs[seg_idx];
                                let (vx, vy) = if seg_idx < hc {
                                    (sx0 + off_g, sy0)
                                } else {
                                    (sx0, sy0 + off_g)
                                };
                                let fl = spec_gfl[sp_id];
                                let tl = spec_gtl[sp_id];
                                explicit_coords.insert((fl, tl, vx, vy));
                                emit_via(fl, tl, vx, vy);
                            }
                        }
                    }
                    if let Some(cv) = coord_vias_by_net.get(&ni) {
                        let mut cx = cur_ax;
                        let mut cy = cur_ay;
                        for &(sp_id, dx_g, dy_g) in cv {
                            cx += dx_g;
                            cy += dy_g;
                            if sp_id < spec_cnt {
                                let fl = spec_gfl[sp_id];
                                let tl = spec_gtl[sp_id];
                                explicit_coords.insert((fl, tl, cx, cy));
                                emit_via(fl, tl, cx, cy);
                            }
                        }
                    }
                }

                // Implicit corner & T-junction vias
                if !ep_by_glayer.is_empty() {
                    let pt_on_layer = |layer: u32, vx: i64, vy: i64| -> bool {
                        if let Some(hs) = h_by_ly.get(&(layer, vy)) {
                            for &(x0, x1) in hs {
                                if x0 <= vx && vx <= x1 {
                                    return true;
                                }
                            }
                        }
                        if let Some(vs) = v_by_lx.get(&(layer, vx)) {
                            for &(y0, y1) in vs {
                                if y0 <= vy && vy <= y1 {
                                    return true;
                                }
                            }
                        }
                        false
                    };
                    for &(fl, tl) in &default_via_pairs {
                        let (Some(pts_a), Some(pts_b)) = (ep_by_glayer.get(&fl), ep_by_glayer.get(&tl)) else {
                            continue;
                        };
                        if let Some(ref lf) = layer_filter_set {
                            if !lf.contains(&fl) && !lf.contains(&tl) {
                                continue;
                            }
                        }
                        let has_bare = bare_set.contains(&(fl, tl));
                        let mut common: FxHashSet<(i64, i64)> = FxHashSet::default();
                        for &(vx, vy) in pts_a {
                            if pts_b.contains(&(vx, vy)) || pt_on_layer(tl, vx, vy) {
                                common.insert((vx, vy));
                            }
                        }
                        for &(vx, vy) in pts_b {
                            if !common.contains(&(vx, vy)) && pt_on_layer(fl, vx, vy) {
                                common.insert((vx, vy));
                            }
                        }
                        for (vx, vy) in common {
                            if explicit_coords.contains(&(fl, tl, vx, vy)) {
                                continue;
                            }
                            if !has_bare {
                                let oc = orient_code_pair(fl, tl, vx, vy, &h_by_ly, &v_by_lx);
                                let mut matched = oc != 0 && orient_set.contains(&(fl, tl, oc));
                                if !matched && !width_set.is_empty() {
                                    let ndr_r = ndr_name_opt.and_then(|nm| ndr_rank_by_name.get(nm));
                                    let r_fl = ndr_r.and_then(|r| r.get(fl as usize).copied()).unwrap_or(0);
                                    let r_tl = ndr_r.and_then(|r| r.get(tl as usize).copied()).unwrap_or(0);
                                    let wc = r_fl * 5 + r_tl;
                                    matched = (oc != 0 && width_set.contains(&(fl, tl, oc, wc)))
                                        || width_set.contains(&(fl, tl, 0, wc));
                                }
                                if !matched {
                                    continue;
                                }
                            }
                            emit_via(fl, tl, vx, vy);
                        }
                    }
                }
            }

            let wrote_anything = seg_bytes.len() > seg_start_len || via_bytes.len() > via_start_len;
            if (has_bbox || layer_filter_set.is_some()) && !wrote_anything {
                continue;
            }
            matched_nets += 1;
            if !names.is_empty() && sample_names.len() < max_net_names {
                sample_names.push(names[ni].clone());
            }
            if truncated {
                break;
            }
        }

        Ok((seg_bytes, via_bytes, sample_names, matched_nets, added_segs, added_vias, truncated))
    });

    let (seg_bytes, via_bytes, sample_names, matched_nets, added_segs, added_vias, truncated) =
        res.map_err(PyValueError::new_err)?;
    let out = PyDict::new(py);
    out.set_item("seg_f32_bytes", PyBytes::new(py, &seg_bytes))?;
    out.set_item("via_f32_bytes", PyBytes::new(py, &via_bytes))?;
    let py_names = PyList::new(py, &sample_names)?;
    out.set_item("sample_names", py_names)?;
    out.set_item("matched_nets", matched_nets)?;
    out.set_item("added_segs", added_segs)?;
    out.set_item("added_vias", added_vias)?;
    out.set_item("truncated", truncated)?;
    Ok(out.unbind())
}
