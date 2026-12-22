//! Universal block-aware raw-space binary delta codec (`DAFPDLT1` v1) for ALL 11 CAS pack families.
//!
//! Handles all 11 binary pack families (chunks + indices) transparently with 100% bit-exact
//! reconstruction and zero frontend or DDL changes:
//! - 16-byte `DAFP*` zlib-block packs (`DAFPCELL`, `DAFPNAME`, `DAFPPIN1`, `DAFPPMK1`,
//!   `DAFPCTS1`, `DAFPRTG1`, `DAFPSCAN`, `DAFPSDC1`, `DAFPNETL`)
//! - 16-byte `DAFPNET1` (`net_route_pack`, zlib/raw chunks & indices)
//! - 16-byte `DATIM1\x00\x01` / `DATIM2\x00\x01` RFC-1952 gzip packs (`timing_pack`)
//! - Generic raw binary fallback
//!
//! Every `DAFPDLT1` encode self-verifies bit-for-bit static-`libz` recompression before accepting
//! any raw-space delta block, guaranteeing `sha256(reconstruct(base, delta)) == orig_sha256`.

use flate2::{Decompress, FlushDecompress, Status};
use pyo3::exceptions::PyValueError;
use pyo3::prelude::*;
use pyo3::types::PyBytes;
use rayon::prelude::*;
use rustc_hash::FxHashMap;
use sha2::{Digest, Sha256};

use crate::util::{
    blake2b_var, build_pool, gzip_compress_deterministic, gzip_decompress_bounded_strict,
    push_uvarint, xz_compress, xz_decompress_bounded, zlib_compress, zlib_decompress_bounded_strict,
};

pub const CAS_DELTA_MAGIC: &[u8; 8] = b"DAFPDLT1";
pub const CAS_DELTA_VERSION: u16 = 1;
pub const CAS_DELTA_HEADER_SIZE: usize = 92;

const MAX_RECONSTRUCT_BYTES: usize = 32 * 1024 * 1024;
const MAX_DELTA_BODY_BYTES: usize = 32 * 1024 * 1024;

const CODEC_RAW: u8 = 0;
const CODEC_ZLIB: u8 = 1;
const CODEC_GZIP: u8 = 2;

const OP_COPY_BASE_SLICE: u8 = 0;
const OP_LITERAL_SLICE: u8 = 1;
const OP_RAW_XDELTA_ZLIB: u8 = 2;
const OP_RAW_XOR_ZLIB: u8 = 3;
const OP_RAW_XDELTA_GZIP: u8 = 4;
const OP_RAW_XOR_GZIP: u8 = 5;

const XDELTA_OP_ADD: u8 = 0;
const XDELTA_OP_COPY: u8 = 1;

const SKETCH_LEN: usize = 16;
const SKETCH_SALTS: [u64; SKETCH_LEN] = [
    0x9E37_79B9_7F4A_7C15,
    0xBF58_476D_1CE4_E5B9,
    0x94D0_49BB_1331_11EB,
    0xD6E8_FEB8_6659_FD93,
    0xA5A3_564E_27F8_862D,
    0x2545_F491_4F6C_DD1D,
    0xC4CE_B9FE_1A85_EC53,
    0xFF51_AFD7_ED55_8CCD,
    0x517C_C1B7_2722_0A95,
    0x6A09_E667_F3BC_C908,
    0xBB67_AE85_84CA_A73B,
    0x3C6E_F372_FE94_F82B,
    0xA54F_F53A_5F1D_36F1,
    0x510E_527F_ADE6_82D1,
    0x9B05_688C_2B3E_6C1F,
    0x1F83_D9AB_FB41_BD6B,
];

const MINI_SKETCH_LEN: usize = 8;

const ZLIB_PACK_MAGICS: [&[u8; 8]; 10] = [
    b"DAFPCELL",
    b"DAFPNAME",
    b"DAFPPIN1",
    b"DAFPPMK1",
    b"DAFPCTS1",
    b"DAFPRTG1",
    b"DAFPSCAN",
    b"DAFPSCN1",
    b"DAFPSDC1",
    b"DAFPNETL",
];

const DAFPNET1_MAGIC: &[u8; 8] = b"DAFPNET1";
const DATIM1_MAGIC: &[u8; 8] = b"DATIM1\x00\x01";
const DATIM2_MAGIC: &[u8; 8] = b"DATIM2\x00\x01";

#[inline]
fn mix64(mut x: u64) -> u64 {
    x ^= x >> 30;
    x = x.wrapping_mul(0xBF58_476D_1CE4_E5B9);
    x ^= x >> 27;
    x = x.wrapping_mul(0x94D0_49BB_1331_11EB);
    x ^ (x >> 31)
}

#[inline]
fn hash_bytes_64(data: &[u8]) -> u64 {
    u64::from_le_bytes(blake2b_var::<8>(data))
}

#[inline]
fn sha256_bytes(data: &[u8]) -> [u8; 32] {
    let mut h = Sha256::new();
    h.update(data);
    let dig = h.finalize();
    let mut out = [0u8; 32];
    out.copy_from_slice(&dig);
    out
}

#[inline]
fn read_uvarint(buf: &[u8], pos: &mut usize) -> Result<u64, String> {
    let mut val = 0u64;
    let mut shift = 0u32;
    loop {
        if *pos >= buf.len() {
            return Err("Unexpected EOF reading uvarint.".to_string());
        }
        let b = buf[*pos];
        *pos += 1;
        val |= ((b & 0x7F) as u64) << shift;
        if (b & 0x80) == 0 {
            return Ok(val);
        }
        shift += 7;
        if shift >= 64 {
            return Err("Malformed uvarint overflow.".to_string());
        }
    }
}

/// Inflate a single zlib stream starting at `input[0..]` and return `(bytes_consumed, raw_bytes)`.
fn inflate_one_zlib_stream(input: &[u8], max_out: usize) -> Result<(usize, Vec<u8>), String> {
    let mut dec = Decompress::new(true);
    let mut out = Vec::with_capacity((input.len().min(65536)) * 2);
    let mut tmp = [0u8; 32768];
    let mut in_pos = 0usize;
    loop {
        let before_in = dec.total_in();
        let before_out = dec.total_out();
        let status = dec
            .decompress(&input[in_pos..], &mut tmp, FlushDecompress::None)
            .map_err(|e| format!("zlib inflate error: {e}"))?;
        let consumed = (dec.total_in() - before_in) as usize;
        let produced = (dec.total_out() - before_out) as usize;
        in_pos += consumed;
        if produced > 0 {
            if out.len() + produced > max_out {
                return Err("Inflated zlib block exceeds size limit.".to_string());
            }
            out.extend_from_slice(&tmp[..produced]);
        }
        match status {
            Status::StreamEnd => return Ok((in_pos, out)),
            Status::Ok => {
                if consumed == 0 && produced == 0 {
                    return Err("Truncated zlib stream.".to_string());
                }
            }
            Status::BufError => {
                if in_pos >= input.len() && produced == 0 {
                    return Err("Truncated zlib stream (BufError).".to_string());
                }
            }
        }
    }
}

/// Inflate a single RFC-1952 gzip stream (window_bits = 16 + 15).
fn inflate_one_gzip_stream(input: &[u8], max_out: usize) -> Result<(usize, Vec<u8>), String> {
    // Use flate2::read::GzDecoder on a slice cursor for exact RFC-1952 header/trailer handling.
    let mut cur = std::io::Cursor::new(input);
    let mut dec = flate2::read::GzDecoder::new(&mut cur);
    let mut out = Vec::with_capacity((input.len().min(65536)) * 2);
    let mut buf = [0u8; 32768];
    loop {
        let n = std::io::Read::read(&mut dec, &mut buf).map_err(|e| format!("gzip inflate error: {e}"))?;
        if n == 0 {
            break;
        }
        if out.len() + n > max_out {
            return Err("Inflated gzip block exceeds size limit.".to_string());
        }
        out.extend_from_slice(&buf[..n]);
    }
    let consumed = cur.position() as usize;
    Ok((consumed, out))
}

struct PartBlock {
    off: usize,
    len: usize,
    codec: u8,
    comp_sha: [u8; 32],
    raw: Vec<u8>,
    mini_sketch: [u64; MINI_SKETCH_LEN],
}

fn compute_mini_sketch(raw: &[u8]) -> [u64; MINI_SKETCH_LEN] {
    let mut sk = [u64::MAX; MINI_SKETCH_LEN];
    if raw.is_empty() {
        return sk;
    }
    let win = 16usize.min(raw.len());
    let n_windows = raw.len().saturating_sub(win) + 1;
    let stride = (n_windows / 512).max(1);
    let mut pos = 0usize;
    while pos + win <= raw.len() {
        let h = hash_bytes_64(&raw[pos..pos + win]);
        for k in 0..MINI_SKETCH_LEN {
            let v = mix64(h ^ SKETCH_SALTS[k]);
            if v < sk[k] {
                sk[k] = v;
            }
        }
        pos += stride;
    }
    sk
}

/// Automatically unpack any supported CAS part container into `(prefix_len, blocks)` without needing an index.
fn unpack_part_blocks(data: &[u8]) -> (usize, Vec<PartBlock>) {
    if data.len() >= 16 {
        let magic = &data[..8];
        // 1) DATIM1\x00\x01 or DATIM2\x00\x01: 16-byte header + single RFC-1952 gzip body
        if (magic == DATIM1_MAGIC || magic == DATIM2_MAGIC) && data[9] == 1 {
            if let Ok((consumed, raw)) = inflate_one_gzip_stream(&data[16..], MAX_RECONSTRUCT_BYTES) {
                if consumed == data.len() - 16 {
                    let csha = sha256_bytes(&data[16..]);
                    let msk = compute_mini_sketch(&raw);
                    return (
                        16,
                        vec![PartBlock {
                            off: 16,
                            len: consumed,
                            codec: CODEC_GZIP,
                            comp_sha: csha,
                            raw,
                            mini_sketch: msk,
                        }],
                    );
                }
            }
        }
        // 1.5) DAFPNET1 (`net_route_pack`): 16-byte header (byte 10 = codec: 0=raw, 1=zlib, 2=lzma) + single body
        if magic == DAFPNET1_MAGIC {
            let nr_codec = data[10];
            let nr_blen = u32::from_le_bytes([data[12], data[13], data[14], data[15]]) as usize;
            if 16 + nr_blen == data.len() && nr_blen > 0 {
                if nr_codec == 1 {
                    if let Ok((consumed, raw)) = inflate_one_zlib_stream(&data[16..], MAX_RECONSTRUCT_BYTES) {
                        if consumed == nr_blen {
                            let csha = sha256_bytes(&data[16..]);
                            let msk = compute_mini_sketch(&raw);
                            return (
                                16,
                                vec![PartBlock {
                                    off: 16,
                                    len: consumed,
                                    codec: CODEC_ZLIB,
                                    comp_sha: csha,
                                    raw,
                                    mini_sketch: msk,
                                }],
                            );
                        }
                    }
                } else if nr_codec == 0 {
                    let body = &data[16..];
                    let csha = sha256_bytes(body);
                    let msk = compute_mini_sketch(body);
                    return (
                        16,
                        vec![PartBlock {
                            off: 16,
                            len: nr_blen,
                            codec: CODEC_RAW,
                            comp_sha: csha,
                            raw: body.to_vec(),
                            mini_sketch: msk,
                        }],
                    );
                }
            }
        }
        // 2) DAFP* 16-byte frame header + concatenated zlib streams
        if ZLIB_PACK_MAGICS.iter().any(|m| m.as_slice() == magic) {
            let mut blocks = Vec::new();
            let mut pos = 16usize;
            let mut ok_all = true;
            while pos < data.len() {
                match inflate_one_zlib_stream(&data[pos..], MAX_RECONSTRUCT_BYTES) {
                    Ok((consumed, raw)) if consumed > 0 => {
                        let csha = sha256_bytes(&data[pos..pos + consumed]);
                        let msk = compute_mini_sketch(&raw);
                        blocks.push(PartBlock {
                            off: pos,
                            len: consumed,
                            codec: CODEC_ZLIB,
                            comp_sha: csha,
                            raw,
                            mini_sketch: msk,
                        });
                        pos += consumed;
                    }
                    _ => {
                        ok_all = false;
                        break;
                    }
                }
            }
            if ok_all && !blocks.is_empty() {
                return (16, blocks);
            }
            // Partial fallback: treat remaining bytes as one raw tail block if prefix blocks decoded
            if !blocks.is_empty() && pos < data.len() {
                let tail = &data[pos..];
                let csha = sha256_bytes(tail);
                let msk = compute_mini_sketch(tail);
                blocks.push(PartBlock {
                    off: pos,
                    len: tail.len(),
                    codec: CODEC_RAW,
                    comp_sha: csha,
                    raw: tail.to_vec(),
                    mini_sketch: msk,
                });
                return (16, blocks);
            }
        }
    }
    // Generic fallback: single raw block
    let csha = sha256_bytes(data);
    let msk = compute_mini_sketch(data);
    (
        0,
        vec![PartBlock {
            off: 0,
            len: data.len(),
            codec: CODEC_RAW,
            comp_sha: csha,
            raw: data.to_vec(),
            mini_sketch: msk,
        }],
    )
}

fn compute_part_sketch_internal(data: &[u8]) -> [u64; SKETCH_LEN] {
    let mut sk = [u64::MAX; SKETCH_LEN];
    if data.is_empty() {
        return sk;
    }
    let (_, blocks) = unpack_part_blocks(data);
    let total_raw: usize = blocks.iter().map(|b| b.raw.len()).sum();
    let target_samples = 2048usize;
    let raw_stride = (total_raw / target_samples).max(1);

    let mut feed = |h: u64| {
        for k in 0..SKETCH_LEN {
            let v = mix64(h ^ SKETCH_SALTS[k]);
            if v < sk[k] {
                sk[k] = v;
            }
        }
    };

    for blk in &blocks {
        // Include exact block hash so identical blocks produce immediate sketch overlap
        let bh = u64::from_le_bytes(blk.comp_sha[..8].try_into().unwrap());
        feed(bh);
        let raw = &blk.raw;
        if raw.len() >= 24 {
            let mut pos = 0usize;
            while pos + 24 <= raw.len() {
                feed(hash_bytes_64(&raw[pos..pos + 24]));
                pos += raw_stride;
            }
        } else if !raw.is_empty() {
            feed(hash_bytes_64(raw));
        }
    }
    sk
}

// ── Fast 2-way Hash-Table XDelta (COPY + ADD) ────────────────────────────────

const HT_BITS: usize = 16;
const HT_SIZE: usize = 1 << HT_BITS;
const HT_MASK: usize = HT_SIZE - 1;
const MIN_MATCH: usize = 12;

#[inline]
fn hash8(slice: &[u8]) -> usize {
    let v = u64::from_le_bytes(slice[..8].try_into().unwrap());
    ((v.wrapping_mul(0x9E37_79B9_7F4A_7C15)) >> (64 - HT_BITS)) as usize & HT_MASK
}

fn xdelta_encode(base: &[u8], target: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(target.len() / 8 + 64);
    if base.len() < MIN_MATCH || target.len() < MIN_MATCH {
        if !target.is_empty() {
            out.push(XDELTA_OP_ADD);
            push_uvarint(&mut out, target.len() as u64);
            out.extend_from_slice(target);
        }
        return out;
    }

    // Build 2-way hash table over `base` (fixed 512 KiB RAM regardless of input size)
    let mut slot0 = vec![u32::MAX; HT_SIZE];
    let mut slot1 = vec![u32::MAX; HT_SIZE];
    // For huge blocks (> 2 MiB), index every 4 bytes to keep build time < 2 ms; else every 1 byte
    let index_step = if base.len() > 2 * 1024 * 1024 { 4 } else { 1 };
    let mut bp = 0usize;
    let base_limit = base.len() - MIN_MATCH;
    while bp <= base_limit {
        let h = hash8(&base[bp..]);
        slot1[h] = slot0[h];
        slot0[h] = bp as u32;
        bp += index_step;
    }

    let mut pos = 0usize;
    let mut lit_start = 0usize;
    let tlen = target.len();
    let blen = base.len();

    let flush_lit = |out: &mut Vec<u8>, target: &[u8], s: usize, e: usize| {
        if e > s {
            out.push(XDELTA_OP_ADD);
            push_uvarint(out, (e - s) as u64);
            out.extend_from_slice(&target[s..e]);
        }
    };

    while pos + MIN_MATCH <= tlen {
        let h = hash8(&target[pos..]);
        let mut best_off = 0usize;
        let mut best_len = 0usize;
        for &cand in &[slot0[h], slot1[h]] {
            if cand == u32::MAX {
                continue;
            }
            let cpos = cand as usize;
            if cpos + MIN_MATCH > blen {
                continue;
            }
            if base[cpos..cpos + 8] != target[pos..pos + 8] {
                continue;
            }
            // Extend forward as far as bytes match
            let max_fwd = (blen - cpos).min(tlen - pos);
            let mut mlen = 8usize;
            while mlen + 8 <= max_fwd && base[cpos + mlen..cpos + mlen + 8] == target[pos + mlen..pos + mlen + 8] {
                mlen += 8;
            }
            while mlen < max_fwd && base[cpos + mlen] == target[pos + mlen] {
                mlen += 1;
            }
            if mlen > best_len {
                best_len = mlen;
                best_off = cpos;
            }
        }
        if best_len >= MIN_MATCH {
            // Also extend backward into the pending literal run if possible
            let mut back = 0usize;
            while back < (pos - lit_start) && best_off > back && base[best_off - back - 1] == target[pos - back - 1] {
                back += 1;
            }
            let match_tpos = pos - back;
            let match_bpos = best_off - back;
            let match_len = best_len + back;
            flush_lit(&mut out, target, lit_start, match_tpos);
            out.push(XDELTA_OP_COPY);
            push_uvarint(&mut out, match_bpos as u64);
            push_uvarint(&mut out, match_len as u64);
            pos = match_tpos + match_len;
            lit_start = pos;
        } else {
            pos += 1;
        }
    }
    flush_lit(&mut out, target, lit_start, tlen);
    out
}

fn xdelta_apply(base: &[u8], patch: &[u8], expected_max: usize) -> Result<Vec<u8>, String> {
    let mut out = Vec::with_capacity(base.len().min(expected_max));
    let mut pos = 0usize;
    while pos < patch.len() {
        let op = patch[pos];
        pos += 1;
        match op {
            XDELTA_OP_ADD => {
                let len_u64 = read_uvarint(patch, &mut pos)?;
                let len = usize::try_from(len_u64).map_err(|_| "XDelta ADD out of bounds.".to_string())?;
                if len > patch.len().saturating_sub(pos) || len > expected_max.saturating_sub(out.len()) {
                    return Err("XDelta ADD out of bounds.".to_string());
                }
                out.extend_from_slice(&patch[pos..pos + len]);
                pos += len;
            }
            XDELTA_OP_COPY => {
                let boff = usize::try_from(read_uvarint(patch, &mut pos)?)
                    .map_err(|_| "XDelta COPY out of bounds.".to_string())?;
                let len = usize::try_from(read_uvarint(patch, &mut pos)?)
                    .map_err(|_| "XDelta COPY out of bounds.".to_string())?;
                if boff > base.len()
                    || len > base.len().saturating_sub(boff)
                    || len > expected_max.saturating_sub(out.len())
                {
                    return Err("XDelta COPY out of bounds.".to_string());
                }
                out.extend_from_slice(&base[boff..boff + len]);
            }
            _ => return Err(format!("Unknown XDelta op {op}.")),
        }
    }
    Ok(out)
}

/// Recompress `raw` using static `libz` and verify exact bit-for-bit equality with `orig_comp`.
fn verify_recompress_level(codec: u8, raw: &[u8], orig_comp: &[u8]) -> Option<u8> {
    for &lvl in &[6u32, 1u32, 9u32] {
        let cand = match codec {
            CODEC_ZLIB => zlib_compress(raw, lvl).ok(),
            CODEC_GZIP => gzip_compress_deterministic(raw, lvl).ok(),
            _ => None,
        };
        if let Some(c) = cand {
            if c.as_slice() == orig_comp {
                return Some(lvl as u8);
            }
        }
    }
    None
}

fn encode_cas_delta_internal(base_bytes: &[u8], child_bytes: &[u8], max_ratio: f64) -> Result<Option<Vec<u8>>, String> {
    if base_bytes.is_empty() || child_bytes.is_empty() {
        return Ok(None);
    }
    if child_bytes.len() > MAX_RECONSTRUCT_BYTES {
        return Ok(None);
    }
    let base_sha = sha256_bytes(base_bytes);
    let child_sha = sha256_bytes(child_bytes);
    if base_sha == child_sha {
        return Ok(None);
    }

    let (_, base_blocks) = unpack_part_blocks(base_bytes);
    let (child_prefix_len, child_blocks) = unpack_part_blocks(child_bytes);

    // Exact compressed block index for O(1) zero-cost copies
    let mut exact_base: FxHashMap<([u8; 32], usize), usize> = FxHashMap::default();
    exact_base.reserve(base_blocks.len());
    for (bi, b) in base_blocks.iter().enumerate() {
        exact_base.entry((b.comp_sha, b.len)).or_insert(bi);
    }

    // Build body: prefix_bytes + block_table + data_blob
    let mut table_buf = Vec::with_capacity(child_blocks.len() * 24 + 64);
    let mut data_blob = Vec::with_capacity(child_bytes.len() / 4 + 64);

    for (ci, cb) in child_blocks.iter().enumerate() {
        let child_slice = &child_bytes[cb.off..cb.off + cb.len];
        table_buf.extend_from_slice(&(cb.off as u32).to_le_bytes());
        table_buf.extend_from_slice(&(cb.len as u32).to_le_bytes());

        // 1) Exact compressed block match -> 0-cost COPY_BASE_SLICE
        if let Some(&bi) = exact_base.get(&(cb.comp_sha, cb.len)) {
            let bb = &base_blocks[bi];
            table_buf.push(OP_COPY_BASE_SLICE);
            table_buf.extend_from_slice(&(bb.off as u32).to_le_bytes());
            table_buf.extend_from_slice(&(bb.len as u32).to_le_bytes());
            continue;
        }

        // 2) Raw-space delta for ZLIB / GZIP blocks (with bit-exact recompression self-verification!)
        let mut emitted_delta = false;
        if (cb.codec == CODEC_ZLIB || cb.codec == CODEC_GZIP) && !cb.raw.is_empty() && !base_blocks.is_empty() {
            // Find best matching base block of same codec by mini-sketch overlap (favoring same index on ties)
            let mut best_bi: Option<usize> = None;
            let mut best_score = 0usize;
            if ci < base_blocks.len() && base_blocks[ci].codec == cb.codec && !base_blocks[ci].raw.is_empty() {
                let mut sc = 0usize;
                for k in 0..MINI_SKETCH_LEN {
                    if base_blocks[ci].mini_sketch[k] == cb.mini_sketch[k] {
                        sc += 1;
                    }
                }
                // Even if mini-sketch is 0 (e.g. single-block routing/timing grid), same-index single block is a strong candidate
                if sc > 0 || (base_blocks.len() == 1 && child_blocks.len() == 1) {
                    best_bi = Some(ci);
                    best_score = sc;
                }
            }
            if best_score < MINI_SKETCH_LEN && base_blocks.len() > 1 {
                // Scan nearby window first, or all blocks if <= 128
                let scan_all = base_blocks.len() <= 128;
                let lo = if scan_all { 0 } else { ci.saturating_sub(32) };
                let hi = if scan_all { base_blocks.len() } else { (ci + 33).min(base_blocks.len()) };
                for bi in lo..hi {
                    if bi == ci || base_blocks[bi].codec != cb.codec || base_blocks[bi].raw.is_empty() {
                        continue;
                    }
                    let mut sc = 0usize;
                    for k in 0..MINI_SKETCH_LEN {
                        if base_blocks[bi].mini_sketch[k] == cb.mini_sketch[k] {
                            sc += 1;
                        }
                    }
                    if sc > best_score {
                        best_score = sc;
                        best_bi = Some(bi);
                    }
                }
            }

            if let Some(bi) = best_bi {
                let bb = &base_blocks[bi];
                if let Some(zlevel) = verify_recompress_level(cb.codec, &cb.raw, child_slice) {
                    let xpatch = xdelta_encode(&bb.raw, &cb.raw);
                    let mut chosen_op = if cb.codec == CODEC_ZLIB {
                        OP_RAW_XDELTA_ZLIB
                    } else {
                        OP_RAW_XDELTA_GZIP
                    };
                    let mut chosen_payload = xpatch;

                    // If identical raw length (e.g. 512x512 routing grid), also compare byte-XOR
                    if bb.raw.len() == cb.raw.len() {
                        let mut xored = vec![0u8; cb.raw.len()];
                        for i in 0..cb.raw.len() {
                            xored[i] = bb.raw[i] ^ cb.raw[i];
                        }
                        let x_comp_len = zlib_compress(&chosen_payload, 1).map(|v| v.len()).unwrap_or(usize::MAX);
                        let xor_comp_len = zlib_compress(&xored, 1).map(|v| v.len()).unwrap_or(usize::MAX);
                        if xor_comp_len < x_comp_len {
                            chosen_op = if cb.codec == CODEC_ZLIB {
                                OP_RAW_XOR_ZLIB
                            } else {
                                OP_RAW_XOR_GZIP
                            };
                            chosen_payload = xored;
                        }
                    }

                    // Keep delta only if its compressed representation beats literal compressed slice
                    let est_comp = zlib_compress(&chosen_payload, 1).map(|v| v.len()).unwrap_or(usize::MAX);
                    if est_comp + 24 < child_slice.len() {
                        let poff = data_blob.len() as u32;
                        let plen = chosen_payload.len() as u32;
                        data_blob.extend_from_slice(&chosen_payload);
                        table_buf.push(chosen_op);
                        table_buf.extend_from_slice(&(bb.off as u32).to_le_bytes());
                        table_buf.extend_from_slice(&(bb.len as u32).to_le_bytes());
                        table_buf.push(zlevel);
                        table_buf.extend_from_slice(&poff.to_le_bytes());
                        table_buf.extend_from_slice(&plen.to_le_bytes());
                        emitted_delta = true;
                    }
                }
            }
        }

        // 3) Fallback: verbatim LITERAL_SLICE
        if !emitted_delta {
            let doff = data_blob.len() as u32;
            let dlen = child_slice.len() as u32;
            data_blob.extend_from_slice(child_slice);
            table_buf.push(OP_LITERAL_SLICE);
            table_buf.extend_from_slice(&doff.to_le_bytes());
            table_buf.extend_from_slice(&dlen.to_le_bytes());
        }
    }

    let mut raw_body = Vec::with_capacity(child_prefix_len + table_buf.len() + data_blob.len());
    raw_body.extend_from_slice(&child_bytes[..child_prefix_len]);
    raw_body.extend_from_slice(&table_buf);
    raw_body.extend_from_slice(&data_blob);

    let comp_body = zlib_compress(&raw_body, 6)?;
    let total_len = CAS_DELTA_HEADER_SIZE + comp_body.len();
    let cap_bytes = ((child_bytes.len() as f64) * max_ratio) as usize;
    if total_len > cap_bytes || total_len + 64 >= child_bytes.len() {
        return Ok(None);
    }

    let mut frame = Vec::with_capacity(total_len);
    frame.extend_from_slice(CAS_DELTA_MAGIC);
    frame.extend_from_slice(&CAS_DELTA_VERSION.to_le_bytes());
    frame.extend_from_slice(&0u16.to_le_bytes()); // flags
    frame.extend_from_slice(&base_sha);
    frame.extend_from_slice(&(child_bytes.len() as u32).to_le_bytes());
    frame.extend_from_slice(&child_sha);
    frame.extend_from_slice(&(child_prefix_len as u32).to_le_bytes());
    frame.extend_from_slice(&(child_blocks.len() as u32).to_le_bytes());
    frame.push(2u8); // payload_codec = zlib
    frame.extend_from_slice(&[0u8; 3]);
    debug_assert_eq!(frame.len(), CAS_DELTA_HEADER_SIZE);
    frame.extend_from_slice(&comp_body);
    Ok(Some(frame))
}

fn apply_one_delta(base_bytes: &[u8], delta_frame: &[u8]) -> Result<Vec<u8>, String> {
    if delta_frame.len() < CAS_DELTA_HEADER_SIZE || &delta_frame[..8] != CAS_DELTA_MAGIC {
        return Err("Invalid DAFPDLT1 header magic.".to_string());
    }
    let version = u16::from_le_bytes([delta_frame[8], delta_frame[9]]);
    if version != CAS_DELTA_VERSION {
        return Err(format!("Unsupported DAFPDLT1 version {version}."));
    }
    let expected_base_sha = &delta_frame[12..44];
    let orig_byte_len = u32::from_le_bytes(delta_frame[44..48].try_into().unwrap()) as usize;
    let expected_orig_sha = &delta_frame[48..80];
    let prefix_len = u32::from_le_bytes(delta_frame[80..84].try_into().unwrap()) as usize;
    let block_count = u32::from_le_bytes(delta_frame[84..88].try_into().unwrap()) as usize;
    let payload_codec = delta_frame[88];
    if orig_byte_len > MAX_RECONSTRUCT_BYTES {
        return Err("DAFPDLT1 reconstructed size exceeds limit.".to_string());
    }
    let actual_base_sha = sha256_bytes(base_bytes);
    if actual_base_sha.as_slice() != expected_base_sha {
        return Err("DAFPDLT1 base SHA-256 mismatch.".to_string());
    }

    let raw_body = match payload_codec {
        2 => {
            let (_, raw) = inflate_one_zlib_stream(&delta_frame[CAS_DELTA_HEADER_SIZE..], MAX_DELTA_BODY_BYTES)?;
            raw
        }
        0 => delta_frame[CAS_DELTA_HEADER_SIZE..].to_vec(),
        _ => return Err(format!("Unsupported DAFPDLT1 payload codec {payload_codec}.")),
    };
    if prefix_len > raw_body.len() {
        return Err("DAFPDLT1 prefix_len out of bounds.".to_string());
    }

    // Parse block table first so we know where data_blob starts
    let mut tpos = prefix_len;
    struct ParsedOp {
        orig_off: usize,
        orig_len: usize,
        op: u8,
        a: usize,
        b: usize,
        zlevel: u8,
        c: usize,
        d: usize,
    }
    let max_possible_blocks = raw_body.len().saturating_sub(prefix_len) / 17;
    if block_count > max_possible_blocks {
        return Err("DAFPDLT1 block_count exceeds body size.".to_string());
    }
    let mut ops = Vec::with_capacity(block_count);
    for _ in 0..block_count {
        if tpos + 9 > raw_body.len() {
            return Err("Truncated DAFPDLT1 block table.".to_string());
        }
        let orig_off = u32::from_le_bytes(raw_body[tpos..tpos + 4].try_into().unwrap()) as usize;
        let orig_len = u32::from_le_bytes(raw_body[tpos + 4..tpos + 8].try_into().unwrap()) as usize;
        let op = raw_body[tpos + 8];
        tpos += 9;
        match op {
            OP_COPY_BASE_SLICE | OP_LITERAL_SLICE => {
                if tpos + 8 > raw_body.len() {
                    return Err("Truncated DAFPDLT1 block op.".to_string());
                }
                let a = u32::from_le_bytes(raw_body[tpos..tpos + 4].try_into().unwrap()) as usize;
                let b = u32::from_le_bytes(raw_body[tpos + 4..tpos + 8].try_into().unwrap()) as usize;
                tpos += 8;
                ops.push(ParsedOp {
                    orig_off,
                    orig_len,
                    op,
                    a,
                    b,
                    zlevel: 0,
                    c: 0,
                    d: 0,
                });
            }
            OP_RAW_XDELTA_ZLIB | OP_RAW_XOR_ZLIB | OP_RAW_XDELTA_GZIP | OP_RAW_XOR_GZIP => {
                if tpos + 17 > raw_body.len() {
                    return Err("Truncated DAFPDLT1 raw delta op.".to_string());
                }
                let a = u32::from_le_bytes(raw_body[tpos..tpos + 4].try_into().unwrap()) as usize;
                let b = u32::from_le_bytes(raw_body[tpos + 4..tpos + 8].try_into().unwrap()) as usize;
                let zlevel = raw_body[tpos + 8];
                let c = u32::from_le_bytes(raw_body[tpos + 9..tpos + 13].try_into().unwrap()) as usize;
                let d = u32::from_le_bytes(raw_body[tpos + 13..tpos + 17].try_into().unwrap()) as usize;
                tpos += 17;
                ops.push(ParsedOp {
                    orig_off,
                    orig_len,
                    op,
                    a,
                    b,
                    zlevel,
                    c,
                    d,
                });
            }
            _ => return Err(format!("Unknown DAFPDLT1 block op {op}.")),
        }
    }
    let data_blob = &raw_body[tpos..];

    let mut out = vec![0u8; orig_byte_len];
    if prefix_len > orig_byte_len {
        return Err("DAFPDLT1 prefix exceeds orig_byte_len.".to_string());
    }
    out[..prefix_len].copy_from_slice(&raw_body[..prefix_len]);

    let mut base_raw_cache: FxHashMap<(usize, usize, u8), Vec<u8>> = FxHashMap::default();
    for p in ops {
        if p.orig_off + p.orig_len > orig_byte_len {
            return Err("DAFPDLT1 target slice out of bounds.".to_string());
        }
        match p.op {
            OP_COPY_BASE_SLICE => {
                if p.b != p.orig_len || p.a + p.b > base_bytes.len() {
                    return Err("DAFPDLT1 COPY_BASE_SLICE out of bounds.".to_string());
                }
                out[p.orig_off..p.orig_off + p.orig_len].copy_from_slice(&base_bytes[p.a..p.a + p.b]);
            }
            OP_LITERAL_SLICE => {
                if p.b != p.orig_len || p.a + p.b > data_blob.len() {
                    return Err("DAFPDLT1 LITERAL_SLICE out of bounds.".to_string());
                }
                out[p.orig_off..p.orig_off + p.orig_len].copy_from_slice(&data_blob[p.a..p.a + p.b]);
            }
            OP_RAW_XDELTA_ZLIB | OP_RAW_XOR_ZLIB | OP_RAW_XDELTA_GZIP | OP_RAW_XOR_GZIP => {
                if p.a + p.b > base_bytes.len() || p.c + p.d > data_blob.len() {
                    return Err("DAFPDLT1 raw delta slice out of bounds.".to_string());
                }
                let is_gzip = p.op == OP_RAW_XDELTA_GZIP || p.op == OP_RAW_XOR_GZIP;
                let codec_key = if is_gzip { CODEC_GZIP } else { CODEC_ZLIB };
                let base_raw = match base_raw_cache.entry((p.a, p.b, codec_key)) {
                    std::collections::hash_map::Entry::Occupied(e) => e.into_mut(),
                    std::collections::hash_map::Entry::Vacant(v) => {
                        let (_, r) = if is_gzip {
                            inflate_one_gzip_stream(&base_bytes[p.a..p.a + p.b], MAX_RECONSTRUCT_BYTES)?
                        } else {
                            inflate_one_zlib_stream(&base_bytes[p.a..p.a + p.b], MAX_RECONSTRUCT_BYTES)?
                        };
                        v.insert(r)
                    }
                };
                let patch_slice = &data_blob[p.c..p.c + p.d];
                let child_raw = if p.op == OP_RAW_XOR_ZLIB || p.op == OP_RAW_XOR_GZIP {
                    if patch_slice.len() != base_raw.len() {
                        return Err("DAFPDLT1 XOR length mismatch.".to_string());
                    }
                    let mut buf = vec![0u8; base_raw.len()];
                    for i in 0..base_raw.len() {
                        buf[i] = base_raw[i] ^ patch_slice[i];
                    }
                    buf
                } else {
                    xdelta_apply(base_raw, patch_slice, MAX_RECONSTRUCT_BYTES)?
                };
                if p.zlevel > 9 {
                    return Err(format!("Invalid DAFPDLT1 compression level {}.", p.zlevel));
                }
                let recomp = if is_gzip {
                    gzip_compress_deterministic(&child_raw, p.zlevel as u32)?
                } else {
                    zlib_compress(&child_raw, p.zlevel as u32)?
                };
                if recomp.len() != p.orig_len {
                    return Err(format!(
                        "DAFPDLT1 recompressed block length mismatch ({} != {}).",
                        recomp.len(),
                        p.orig_len
                    ));
                }
                out[p.orig_off..p.orig_off + p.orig_len].copy_from_slice(&recomp);
            }
            _ => return Err(format!("Unsupported DAFPDLT1 op {}.", p.op)),
        }
    }

    let final_sha = sha256_bytes(&out);
    if final_sha.as_slice() != expected_orig_sha {
        return Err("DAFPDLT1 reconstructed SHA-256 verification failed.".to_string());
    }
    Ok(out)
}

// ── PyO3 Entrypoints ─────────────────────────────────────────────────────────

#[pyfunction]
#[pyo3(signature = (data, level = 6))]
pub fn zlib_compress_rs<'py>(py: Python<'py>, data: &[u8], level: u32) -> PyResult<Py<PyBytes>> {
    let out = py
        .allow_threads(|| zlib_compress(data, level))
        .map_err(PyValueError::new_err)?;
    Ok(PyBytes::new(py, &out).unbind())
}

#[pyfunction]
#[pyo3(signature = (data, level = 6))]
pub fn gzip_compress_rs<'py>(py: Python<'py>, data: &[u8], level: u32) -> PyResult<Py<PyBytes>> {
    let out = py
        .allow_threads(|| gzip_compress_deterministic(data, level))
        .map_err(PyValueError::new_err)?;
    Ok(PyBytes::new(py, &out).unbind())
}

#[pyfunction]
pub fn zlib_decompress_bounded_rs<'py>(
    py: Python<'py>,
    data: &[u8],
    max_bytes: usize,
) -> PyResult<Py<PyBytes>> {
    let out = py
        .allow_threads(|| zlib_decompress_bounded_strict(data, max_bytes))
        .map_err(PyValueError::new_err)?;
    Ok(PyBytes::new(py, &out).unbind())
}

#[pyfunction]
pub fn gzip_decompress_bounded_rs<'py>(
    py: Python<'py>,
    data: &[u8],
    max_bytes: usize,
) -> PyResult<Py<PyBytes>> {
    let out = py
        .allow_threads(|| gzip_decompress_bounded_strict(data, max_bytes))
        .map_err(PyValueError::new_err)?;
    Ok(PyBytes::new(py, &out).unbind())
}

#[pyfunction]
#[pyo3(signature = (data, preset = 6, dict_size = 0))]
pub fn xz_compress_rs<'py>(
    py: Python<'py>,
    data: &[u8],
    preset: u32,
    dict_size: u32,
) -> PyResult<Py<PyBytes>> {
    let out = py
        .allow_threads(|| xz_compress(data, preset, dict_size))
        .map_err(PyValueError::new_err)?;
    Ok(PyBytes::new(py, &out).unbind())
}

#[pyfunction]
pub fn xz_decompress_bounded_rs<'py>(
    py: Python<'py>,
    data: &[u8],
    max_bytes: usize,
) -> PyResult<Py<PyBytes>> {
    let out = py
        .allow_threads(|| xz_decompress_bounded(data, max_bytes))
        .map_err(PyValueError::new_err)?;
    Ok(PyBytes::new(py, &out).unbind())
}

#[pyfunction]
pub fn compute_cas_part_sketch_rs(py: Python<'_>, part_bytes: &[u8]) -> PyResult<Vec<u64>> {
    let sk = py.allow_threads(|| compute_part_sketch_internal(part_bytes));
    Ok(sk.to_vec())
}

#[pyfunction]
#[pyo3(signature = (parts, workers = 0))]
pub fn compute_cas_part_sketches_batch_rs(
    py: Python<'_>,
    parts: Vec<Py<PyBytes>>,
    workers: usize,
) -> PyResult<Vec<Vec<u64>>> {
    if parts.is_empty() {
        return Ok(Vec::new());
    }
    let owned: Vec<Vec<u8>> = parts.iter().map(|b| b.as_bytes(py).to_vec()).collect();
    let res = py
        .allow_threads(|| -> Result<Vec<Vec<u64>>, String> {
            let eff = if workers == 0 {
                std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4).min(16)
            } else {
                workers.clamp(1, 32)
            };
            if eff <= 1 || owned.len() <= 2 {
                return Ok(owned.iter().map(|b| compute_part_sketch_internal(b).to_vec()).collect());
            }
            let pool = build_pool(eff)?;
            Ok(pool.install(|| {
                owned
                    .par_iter()
                    .map(|b| compute_part_sketch_internal(b).to_vec())
                    .collect()
            }))
        })
        .map_err(PyValueError::new_err)?;
    Ok(res)
}

#[pyfunction]
#[pyo3(signature = (base_bytes, child_bytes, max_ratio = 0.65))]
pub fn encode_cas_delta_rs<'py>(
    py: Python<'py>,
    base_bytes: &[u8],
    child_bytes: &[u8],
    max_ratio: f64,
) -> PyResult<Option<Py<PyBytes>>> {
    let res = py
        .allow_threads(|| encode_cas_delta_internal(base_bytes, child_bytes, max_ratio))
        .map_err(PyValueError::new_err)?;
    Ok(res.map(|b| PyBytes::new(py, &b).unbind()))
}

#[pyfunction]
#[pyo3(signature = (pairs, max_ratio = 0.65, workers = 0))]
pub fn encode_cas_delta_batch_rs<'py>(
    py: Python<'py>,
    pairs: Vec<(Py<PyBytes>, Py<PyBytes>)>,
    max_ratio: f64,
    workers: usize,
) -> PyResult<Vec<Option<Py<PyBytes>>>> {
    if pairs.is_empty() {
        return Ok(Vec::new());
    }
    let owned: Vec<(Vec<u8>, Vec<u8>)> = pairs
        .iter()
        .map(|(base_b, child_b)| (base_b.as_bytes(py).to_vec(), child_b.as_bytes(py).to_vec()))
        .collect();
    let encoded = py
        .allow_threads(|| -> Result<Vec<Option<Vec<u8>>>, String> {
            let eff = if workers == 0 {
                std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4).min(16)
            } else {
                workers.clamp(1, 32)
            };
            if eff <= 1 || owned.len() <= 1 {
                return owned
                    .iter()
                    .map(|(b, c)| encode_cas_delta_internal(b, c, max_ratio))
                    .collect();
            }
            let pool = build_pool(eff)?;
            pool.install(|| {
                owned
                    .par_iter()
                    .map(|(b, c)| encode_cas_delta_internal(b, c, max_ratio))
                    .collect()
            })
        })
        .map_err(PyValueError::new_err)?;
    Ok(encoded
        .into_iter()
        .map(|opt| opt.map(|v| PyBytes::new(py, &v).unbind()))
        .collect())
}

#[pyfunction]
pub fn reconstruct_cas_delta_chain_rs<'py>(
    py: Python<'py>,
    base_bytes: &[u8],
    delta_frames: Vec<Py<PyBytes>>,
) -> PyResult<Py<PyBytes>> {
    let owned_deltas: Vec<Vec<u8>> = delta_frames.iter().map(|b| b.as_bytes(py).to_vec()).collect();
    let mut cur_buf = base_bytes.to_vec();
    let res = py
        .allow_threads(|| -> Result<Vec<u8>, String> {
            for df in &owned_deltas {
                cur_buf = apply_one_delta(&cur_buf, df)?;
            }
            Ok(cur_buf)
        })
        .map_err(PyValueError::new_err)?;
    Ok(PyBytes::new(py, &res).unbind())
}

#[pyfunction]
#[pyo3(signature = (chains, workers = 0))]
pub fn reconstruct_cas_delta_chains_batch_rs<'py>(
    py: Python<'py>,
    chains: Vec<(Py<PyBytes>, Vec<Py<PyBytes>>)>,
    workers: usize,
) -> PyResult<Vec<Py<PyBytes>>> {
    if chains.is_empty() {
        return Ok(Vec::new());
    }
    let owned: Vec<(Vec<u8>, Vec<Vec<u8>>)> = chains
        .iter()
        .map(|(base_b, deltas)| {
            (
                base_b.as_bytes(py).to_vec(),
                deltas.iter().map(|d| d.as_bytes(py).to_vec()).collect(),
            )
        })
        .collect();
    let decoded = py
        .allow_threads(|| -> Result<Vec<Vec<u8>>, String> {
            let eff = if workers == 0 {
                std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4).min(16)
            } else {
                workers.clamp(1, 32)
            };
            let run_one = |(base_b, deltas): &(Vec<u8>, Vec<Vec<u8>>)| -> Result<Vec<u8>, String> {
                let mut cur = base_b.clone();
                for df in deltas {
                    cur = apply_one_delta(&cur, df)?;
                }
                Ok(cur)
            };
            if eff <= 1 || owned.len() <= 1 {
                return owned.iter().map(run_one).collect();
            }
            let pool = build_pool(eff)?;
            pool.install(|| owned.par_iter().map(run_one).collect())
        })
        .map_err(PyValueError::new_err)?;
    Ok(decoded.into_iter().map(|v| PyBytes::new(py, &v).unbind()).collect())
}

#[pyfunction]
pub fn inspect_cas_delta_header_rs(delta_frame: &[u8]) -> PyResult<(String, usize, String)> {
    if delta_frame.len() < CAS_DELTA_HEADER_SIZE || &delta_frame[..8] != CAS_DELTA_MAGIC {
        return Err(PyValueError::new_err("Invalid DAFPDLT1 frame."));
    }
    let version = u16::from_le_bytes([delta_frame[8], delta_frame[9]]);
    if version != CAS_DELTA_VERSION {
        return Err(PyValueError::new_err(format!("Unsupported DAFPDLT1 version {version}.")));
    }
    let base_sha = hex_encode(&delta_frame[12..44]);
    let orig_len = u32::from_le_bytes(delta_frame[44..48].try_into().unwrap()) as usize;
    let orig_sha = hex_encode(&delta_frame[48..80]);
    Ok((base_sha, orig_len, orig_sha))
}

fn hex_encode(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut s = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        s.push(HEX[(b >> 4) as usize] as char);
        s.push(HEX[(b & 0x0F) as usize] as char);
    }
    s
}
