//! High-throughput Rust/Rayon `DASAN1` v1 lossless columnar codec (Kind 1/2/3/4, ZLIB & LZMA/XZ),
//! strict Python-parity canonical JSON serializer/deserializer, fail-closed `SecretGuard` fast-path,
//! and one-shot `SourceReader._shared_body` packet verifier.

mod canon_json;
mod columnar;
mod packets;
mod secret_guard;

use pyo3::exceptions::PyValueError;
use pyo3::prelude::*;
use pyo3::types::{PyBytes, PyDict};
use serde_json::{Map, Value};
use std::collections::BTreeMap;

use crate::util::{
    gzip_compress_deterministic, gzip_decompress_bounded_strict, sha256_hex, sha256_hex_prefixed,
};

use canon_json::{canonical_json_vec, parse_strict_json, write_canonical_json};
use packets::{
    decode_dasan_to_canonical_fast, decode_dasan_to_value_and_canonical,
    decode_source_part_records_direct, decompress_dasan_body, encode_evidence_page,
    encode_preserved_text_part, encode_source_part_records, is_evidence_page_body,
    is_preserved_text_packet, is_source_part_records_packet,
};
use secret_guard::is_json_bytes_guaranteed_public;

pub(super) const DASAN_MAGIC: &[u8; 8] = b"DASAN1\x01\x00";
pub(super) const DASAN_HEADER_SIZE: usize = 16;
pub(super) const DASAN_VERSION: u8 = 1;
pub(super) const DASAN_KIND_SOURCE_PART_RECORDS: u8 = 1;
pub(super) const DASAN_KIND_PRESERVED_TEXT_PART: u8 = 2;
pub(super) const DASAN_KIND_EVIDENCE_PAGE: u8 = 3;
pub(super) const DASAN_KIND_GENERIC_LZMA: u8 = 4;

pub(super) const CODEC_ZLIB: u8 = 1;
pub(super) const CODEC_LZMA: u8 = 2;

pub(super) const FTAG_JSON: u8 = 0;
pub(super) const FTAG_STR_DICT: u8 = 1;
pub(super) const FTAG_STR_FRONT: u8 = 2;
pub(super) const FTAG_MSG_EQ_RAW: u8 = 3;

pub(super) const FRONT_CODED_FIELD_KEYS: &[&str] = &[
    "object",
    "pin",
    "port",
    "net",
    "ViolationSource",
    "ViolationSink",
];

#[pyfunction]
#[pyo3(signature = (raw_canonical, gzip_fallback = None, record_id_seed = None, evidence_run_id = None))]
pub fn encode_dasan_from_json_rs<'py>(
    py: Python<'py>,
    raw_canonical: &[u8],
    gzip_fallback: Option<&[u8]>,
    record_id_seed: Option<(String, String, String, i64)>,
    evidence_run_id: Option<String>,
) -> PyResult<Py<PyBytes>> {
    let raw_owned = raw_canonical.to_vec();
    let gz_owned = gzip_fallback.map(|b| b.to_vec());
    let out = py
        .allow_threads(|| -> Result<Vec<u8>, String> {
            let raw_len = raw_owned.len();
            if raw_len < 512 || raw_len > (u32::MAX as usize) {
                return match gz_owned {
                    Some(g) => Ok(g),
                    None => gzip_compress_deterministic(&raw_owned, 6),
                };
            }
            let try_dasan = || -> Option<Vec<u8>> {
                let val = parse_strict_json(&raw_owned).ok()?;
                let cand = if is_source_part_records_packet(&val) {
                    encode_source_part_records(&val, raw_len as u32, record_id_seed.as_ref()).ok()?
                } else if is_preserved_text_packet(&val) {
                    encode_preserved_text_part(&val, raw_len as u32).ok()?
                } else if is_evidence_page_body(&val) {
                    encode_evidence_page(&val, raw_len as u32, evidence_run_id.as_deref()).ok()?
                } else {
                    return None;
                };
                // Exact bit-for-bit canonical JSON round-trip self-check inside Rust
                let decoded_canon = decode_dasan_to_canonical_fast(&cand, raw_len).ok()?;
                if decoded_canon == raw_owned {
                    Some(cand)
                } else {
                    None
                }
            };
            let (gz_res, cand_opt) = match gz_owned {
                Some(g) => (Ok(g), try_dasan()),
                None => rayon::join(
                    || gzip_compress_deterministic(&raw_owned, 6),
                    try_dasan,
                ),
            };
            let gz = gz_res?;
            if let Some(cand) = cand_opt {
                if cand.len() < gz.len() {
                    return Ok(cand);
                }
            }
            Ok(gz)
        })
        .map_err(PyValueError::new_err)?;
    Ok(PyBytes::new(py, &out).unbind())
}

#[pyfunction]
pub fn decode_dasan_to_json_rs<'py>(
    py: Python<'py>,
    data: &[u8],
    max_bytes: usize,
) -> PyResult<Py<PyBytes>> {
    let owned = data.to_vec();
    let canon = py
        .allow_threads(|| decode_dasan_to_canonical_fast(&owned, max_bytes))
        .map_err(PyValueError::new_err)?;
    Ok(PyBytes::new(py, &canon).unbind())
}

#[pyfunction]
pub fn check_public_json_bytes_rs(
    py: Python<'_>,
    json_bytes: &[u8],
    known_secrets: Vec<String>,
) -> bool {
    let owned = json_bytes.to_vec();
    py.allow_threads(|| is_json_bytes_guaranteed_public(&owned, &known_secrets))
}

/// One-shot GIL-free unpack + canonical body/packet hashing + SecretGuard pre-screen
/// for `oa/sanity_source_reader.py:SourceReader._shared_body`.
#[pyfunction]
pub fn unpack_source_part_bytes_rs<'py>(
    py: Python<'py>,
    compressed: &[u8],
    declared_size: usize,
    max_bytes: usize,
    known_secrets: Vec<String>,
) -> PyResult<Py<PyDict>> {
    let owned = compressed.to_vec();
    let res = py
        .allow_threads(|| -> Result<_, String> {
            if owned.is_empty()
                || owned.len() > max_bytes
                || declared_size == 0
                || declared_size > max_bytes
            {
                return Err("SIZE_LIMIT: Invalid compressed or declared size".to_string());
            }
            // Ultra-fast zero-Value direct path for DASAN1 Kind 1 (`SOURCE_PART` records)
            if owned.len() >= DASAN_HEADER_SIZE
                && &owned[..8] == DASAN_MAGIC
                && owned[8] == DASAN_VERSION
                && owned[9] == DASAN_KIND_SOURCE_PART_RECORDS
                && owned[11] == 0
            {
                let header_decl =
                    u32::from_le_bytes([owned[12], owned[13], owned[14], owned[15]]) as usize;
                if header_decl == 0 || header_decl > declared_size {
                    return Err("SIZE_LIMIT: Declared DASAN1 expansion size exceeds limit".to_string());
                }
                let body_limit =
                    (declared_size.saturating_mul(2).saturating_add(1_048_576)).min(128 * 1024 * 1024);
                let raw_body = decompress_dasan_body(owned[10], &owned[DASAN_HEADER_SIZE..], body_limit)?;
                let dec = decode_source_part_records_direct(&raw_body)?;
                if dec.pkt_canon.len() != header_decl || dec.pkt_canon.len() != declared_size {
                    return Err("INTEGRITY_ERROR: Expanded payload size mismatch".to_string());
                }
                let owner_s = dec.owner.ok_or("SHARED_SOURCE_CORRUPT: report_id must be str")?;
                let part_idx = dec
                    .part_index
                    .ok_or("SHARED_SOURCE_CORRUPT: part_index must be int")?;
                let packet_sha256 = sha256_hex(&dec.pkt_canon);
                let mut msg_buf = Vec::with_capacity(17 + dec.pkt_canon.len());
                msg_buf.extend_from_slice(b"[\"SOURCE_PART\",");
                msg_buf.extend_from_slice(&dec.pkt_canon);
                msg_buf.push(b']');
                let expected_message_id = sha256_hex_prefixed(&msg_buf, "s-");
                let is_public_clean = is_json_bytes_guaranteed_public(&dec.pkt_canon, &known_secrets);
                return Ok((
                    dec.env_json,
                    dec.body_id,
                    dec.body_json,
                    dec.body_sha256,
                    Some(dec.records_bytes),
                    dec.pkt_canon.len(),
                    packet_sha256,
                    expected_message_id,
                    false,
                    owner_s,
                    part_idx,
                    dec.count,
                    is_public_clean,
                ));
            }
            let (pkt_val, pkt_canon) =
                if owned.len() >= DASAN_HEADER_SIZE && &owned[..8] == DASAN_MAGIC {
                    let (v, c) = decode_dasan_to_value_and_canonical(&owned, declared_size)?;
                    if c.len() != declared_size {
                        return Err("INTEGRITY_ERROR: Expanded payload size mismatch".to_string());
                    }
                    (v, c)
                } else {
                    let raw = gzip_decompress_bounded_strict(&owned, max_bytes)
                        .map_err(|e| format!("BUNDLE_READ_ERROR: {e}"))?;
                    if raw.len() != declared_size {
                        return Err("INTEGRITY_ERROR: Expanded payload size mismatch".to_string());
                    }
                    let v = parse_strict_json(&raw)?;
                    if !v.is_object() {
                        return Err("INVALID_JSON: Expected JSON object".to_string());
                    }
                    let c = canonical_json_vec(&v)?;
                    (v, c)
                };

            let pkt_obj = pkt_val
                .as_object()
                .ok_or("SHARED_SOURCE_CORRUPT: Packet not object")?;
            let outer_body = pkt_obj
                .get("body")
                .and_then(|x| x.as_object())
                .ok_or("SHARED_SOURCE_CORRUPT: Missing body")?;
            if outer_body.len() != 2
                || !outer_body.contains_key("id")
                || !outer_body.contains_key("body")
            {
                return Err("SHARED_SOURCE_CORRUPT: Invalid outer body keys".to_string());
            }
            let body_id = outer_body
                .get("id")
                .and_then(|x| x.as_str())
                .ok_or("SHARED_SOURCE_CORRUPT: body.id must be str")?
                .to_owned();
            let inner_val = outer_body
                .get("body")
                .ok_or("SHARED_SOURCE_CORRUPT: Missing inner body")?;
            let inner_obj = inner_val
                .as_object()
                .ok_or("SHARED_SOURCE_CORRUPT: inner body must be object")?;

            let mut env_map: BTreeMap<String, Value> = BTreeMap::new();
            for (k, v) in pkt_obj {
                if k == "body" {
                    env_map.insert(k.clone(), Value::Object(Map::new()));
                } else {
                    env_map.insert(k.clone(), v.clone());
                }
            }
            let mut env_val_map = Map::new();
            for (k, v) in env_map {
                env_val_map.insert(k, v);
            }
            let env_json = canonical_json_vec(&Value::Object(env_val_map))?;

            let (body_json, records_bytes, is_preserved, owner, part_index, count) =
                if inner_obj.len() == 3
                    && inner_obj.contains_key("report_id")
                    && inner_obj.contains_key("part_index")
                    && inner_obj.contains_key("records")
                {
                    let recs_val = &inner_obj["records"];
                    let recs_arr = recs_val
                        .as_array()
                        .ok_or("SHARED_SOURCE_CORRUPT: records must be list")?;
                    let recs_json = canonical_json_vec(recs_val)?;
                    let pi_val = &inner_obj["part_index"];
                    let rid_val = &inner_obj["report_id"];
                    let owner_s = rid_val
                        .as_str()
                        .ok_or("SHARED_SOURCE_CORRUPT: report_id must be str")?
                        .to_owned();
                    let part_idx = pi_val
                        .as_i64()
                        .ok_or("SHARED_SOURCE_CORRUPT: part_index must be int")?;
                    let mut raw = Vec::with_capacity(recs_json.len() + 64);
                    raw.extend_from_slice(b"{\"part_index\":");
                    write_canonical_json(&mut raw, pi_val)?;
                    raw.extend_from_slice(b",\"records\":");
                    raw.extend_from_slice(&recs_json);
                    raw.extend_from_slice(b",\"report_id\":");
                    write_canonical_json(&mut raw, rid_val)?;
                    raw.push(b'}');
                    (
                        raw,
                        Some(recs_json.len()),
                        false,
                        owner_s,
                        part_idx,
                        recs_arr.len(),
                    )
                } else {
                    let raw = canonical_json_vec(inner_val)?;
                    let is_pt =
                        inner_obj.get("kind").and_then(|x| x.as_str()) == Some("preserved-text-v1");
                    let owner_s = if is_pt {
                        inner_obj
                            .get("source_id")
                            .and_then(|x| x.as_str())
                            .ok_or("SHARED_SOURCE_CORRUPT: missing source_id")?
                            .to_owned()
                    } else {
                        inner_obj
                            .get("report_id")
                            .and_then(|x| x.as_str())
                            .ok_or("SHARED_SOURCE_CORRUPT: missing report_id")?
                            .to_owned()
                    };
                    let part_idx = inner_obj
                        .get("part_index")
                        .and_then(|x| x.as_i64())
                        .ok_or("SHARED_SOURCE_CORRUPT: missing part_index")?;
                    let cnt = if is_pt {
                        inner_obj
                            .get("segments")
                            .and_then(|x| x.as_array())
                            .ok_or("SHARED_SOURCE_CORRUPT: missing segments")?
                            .len()
                    } else {
                        inner_obj
                            .get("records")
                            .and_then(|x| x.as_array())
                            .ok_or("SHARED_SOURCE_CORRUPT: missing records")?
                            .len()
                    };
                    (raw, None, is_pt, owner_s, part_idx, cnt)
                };

            let body_sha256 = sha256_hex(&body_json);
            let packet_sha256 = sha256_hex(&pkt_canon);
            let mut msg_buf = Vec::with_capacity(17 + pkt_canon.len());
            msg_buf.extend_from_slice(b"[\"SOURCE_PART\",");
            msg_buf.extend_from_slice(&pkt_canon);
            msg_buf.push(b']');
            let expected_message_id = sha256_hex_prefixed(&msg_buf, "s-");
            let is_public_clean = is_json_bytes_guaranteed_public(&pkt_canon, &known_secrets);

            Ok((
                env_json,
                body_id,
                body_json,
                body_sha256,
                records_bytes,
                pkt_canon.len(),
                packet_sha256,
                expected_message_id,
                is_preserved,
                owner,
                part_index,
                count,
                is_public_clean,
            ))
        })
        .map_err(PyValueError::new_err)?;

    let py_out = PyDict::new(py);
    py_out.set_item("envelope_json", PyBytes::new(py, &res.0))?;
    py_out.set_item("body_id", res.1)?;
    py_out.set_item("body_json", PyBytes::new(py, &res.2))?;
    py_out.set_item("body_sha256", res.3)?;
    py_out.set_item("records_bytes", res.4)?;
    py_out.set_item("encoded_len", res.5)?;
    py_out.set_item("packet_sha256", res.6)?;
    py_out.set_item("expected_message_id", res.7)?;
    py_out.set_item("is_preserved", res.8)?;
    py_out.set_item("owner", res.9)?;
    py_out.set_item("part_index", res.10)?;
    py_out.set_item("count", res.11)?;
    py_out.set_item("is_public_clean", res.12)?;
    Ok(py_out.unbind())
}
