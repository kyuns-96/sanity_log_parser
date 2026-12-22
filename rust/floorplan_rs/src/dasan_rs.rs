//! High-throughput Rust/Rayon `DASAN1` v1 lossless columnar codec (Kind 1/2/3/4, ZLIB & LZMA/XZ),
//! strict Python-parity canonical JSON serializer/deserializer, fail-closed `SecretGuard` fast-path,
//! and one-shot `SourceReader._shared_body` packet verifier.

use memchr::memmem;
use pyo3::exceptions::PyValueError;
use pyo3::prelude::*;
use pyo3::types::{PyBytes, PyDict};
use rayon::prelude::*;
use rustc_hash::{FxHashMap, FxHashSet};
use serde::de::{Deserialize, DeserializeSeed, Deserializer, MapAccess, SeqAccess, Visitor};
use serde_json::{Map, Number, Value};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fmt;

use crate::util::{
    encode_front_coded_uvar, gzip_compress_deterministic, gzip_decompress_bounded_strict,
    push_bytes_prefixed, push_uvarint, xz_decompress_bounded, zlib_compress,
    zlib_decompress_bounded_strict,
};

const DASAN_MAGIC: &[u8; 8] = b"DASAN1\x01\x00";
const DASAN_HEADER_SIZE: usize = 16;
const DASAN_VERSION: u8 = 1;
const DASAN_KIND_SOURCE_PART_RECORDS: u8 = 1;
const DASAN_KIND_PRESERVED_TEXT_PART: u8 = 2;
const DASAN_KIND_EVIDENCE_PAGE: u8 = 3;
const DASAN_KIND_GENERIC_LZMA: u8 = 4;

const CODEC_ZLIB: u8 = 1;
const CODEC_LZMA: u8 = 2;

const FTAG_JSON: u8 = 0;
const FTAG_STR_DICT: u8 = 1;
const FTAG_STR_FRONT: u8 = 2;
const FTAG_MSG_EQ_RAW: u8 = 3;

const FRONT_CODED_FIELD_KEYS: &[&str] = &[
    "object",
    "pin",
    "port",
    "net",
    "ViolationSource",
    "ViolationSink",
];

// ---------------------------------------------------------------------------
// 1. Strict JSON Deserializer (rejects duplicate keys & non-finite numbers)
// ---------------------------------------------------------------------------

struct StrictValue(Value);

struct StrictValueVisitor;

impl<'de> Visitor<'de> for StrictValueVisitor {
    type Value = StrictValue;

    fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
        f.write_str("any valid strict JSON value without duplicate keys")
    }

    fn visit_bool<E>(self, v: bool) -> Result<Self::Value, E> {
        Ok(StrictValue(Value::Bool(v)))
    }
    fn visit_i64<E>(self, v: i64) -> Result<Self::Value, E> {
        Ok(StrictValue(Value::Number(v.into())))
    }
    fn visit_u64<E>(self, v: u64) -> Result<Self::Value, E> {
        Ok(StrictValue(Value::Number(v.into())))
    }
    fn visit_f64<E: serde::de::Error>(self, v: f64) -> Result<Self::Value, E> {
        if !v.is_finite() {
            return Err(E::custom("Non-finite JSON number"));
        }
        Number::from_f64(v)
            .map(|n| StrictValue(Value::Number(n)))
            .ok_or_else(|| E::custom("Non-finite JSON number"))
    }
    fn visit_str<E>(self, v: &str) -> Result<Self::Value, E> {
        Ok(StrictValue(Value::String(v.to_owned())))
    }
    fn visit_string<E>(self, v: String) -> Result<Self::Value, E> {
        Ok(StrictValue(Value::String(v)))
    }
    fn visit_none<E>(self) -> Result<Self::Value, E> {
        Ok(StrictValue(Value::Null))
    }
    fn visit_unit<E>(self) -> Result<Self::Value, E> {
        Ok(StrictValue(Value::Null))
    }
    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
        let mut vec = Vec::new();
        while let Some(el) = seq.next_element_seed(StrictSeed)? {
            vec.push(el.0);
        }
        Ok(StrictValue(Value::Array(vec)))
    }
    fn visit_map<A: MapAccess<'de>>(self, mut access: A) -> Result<Self::Value, A::Error> {
        let mut map = Map::new();
        while let Some(k) = access.next_key::<String>()? {
            if map.contains_key(&k) {
                return Err(serde::de::Error::custom("Duplicate JSON key"));
            }
            let v = access.next_value_seed(StrictSeed)?;
            map.insert(k, v.0);
        }
        Ok(StrictValue(Value::Object(map)))
    }
}

struct StrictSeed;

impl<'de> DeserializeSeed<'de> for StrictSeed {
    type Value = StrictValue;
    fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<Self::Value, D::Error> {
        deserializer.deserialize_any(StrictValueVisitor)
    }
}

impl<'de> Deserialize<'de> for StrictValue {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        deserializer.deserialize_any(StrictValueVisitor)
    }
}

fn parse_strict_json(raw: &[u8]) -> Result<Value, String> {
    let s = std::str::from_utf8(raw).map_err(|_| "INVALID_JSON: Invalid UTF-8".to_string())?;
    let sv: StrictValue = serde_json::from_str(s).map_err(|e| {
        let msg = e.to_string();
        if msg.contains("Duplicate JSON key") || msg.contains("Non-finite JSON number") {
            format!("INVALID_JSON: {msg}")
        } else {
            format!("BUNDLE_READ_ERROR: Corrupt JSON ({msg})")
        }
    })?;
    Ok(sv.0)
}

// ---------------------------------------------------------------------------
// 2. Python-Exact Canonical JSON Serializer
// ---------------------------------------------------------------------------

#[inline]
fn push_py_json_str(out: &mut Vec<u8>, s: &str) {
    out.push(b'"');
    let bytes = s.as_bytes();
    let mut start = 0usize;
    for (i, &b) in bytes.iter().enumerate() {
        let esc: Option<&[u8]> = match b {
            b'"' => Some(b"\\\""),
            b'\\' => Some(b"\\\\"),
            0x08 => Some(b"\\b"),
            0x0C => Some(b"\\f"),
            b'\n' => Some(b"\\n"),
            b'\r' => Some(b"\\r"),
            b'\t' => Some(b"\\t"),
            0x00..=0x1F => None,
            _ => continue,
        };
        if i > start {
            out.extend_from_slice(&bytes[start..i]);
        }
        if let Some(e) = esc {
            out.extend_from_slice(e);
        } else {
            const HEX: &[u8; 16] = b"0123456789abcdef";
            out.extend_from_slice(&[
                b'\\',
                b'u',
                b'0',
                b'0',
                HEX[(b >> 4) as usize],
                HEX[(b & 0x0F) as usize],
            ]);
        }
        start = i + 1;
    }
    if start < bytes.len() {
        out.extend_from_slice(&bytes[start..]);
    }
    out.push(b'"');
}

#[inline]
fn push_py_json_f64(out: &mut Vec<u8>, v: f64) -> Result<(), String> {
    if !v.is_finite() {
        return Err("INVALID_JSON: Non-finite JSON number".to_string());
    }
    let abs = v.abs();
    if abs != 0.0 && !(1e-4..1e16).contains(&abs) {
        let s = format!("{v:e}");
        if let Some(ep) = s.find('e') {
            let mant = &s[..ep];
            let exp_n: i32 = s[ep + 1..].parse().unwrap_or(0);
            use std::fmt::Write;
            let mut tmp = String::with_capacity(32);
            let _ = write!(&mut tmp, "{mant}e{exp_n:+03}");
            out.extend_from_slice(tmp.as_bytes());
            return Ok(());
        }
        out.extend_from_slice(s.as_bytes());
        return Ok(());
    }
    let s = format!("{v}");
    out.extend_from_slice(s.as_bytes());
    if !s.contains('.') && !s.contains('e') && !s.contains('E') {
        out.extend_from_slice(b".0");
    }
    Ok(())
}

fn write_canonical_json(out: &mut Vec<u8>, val: &Value) -> Result<(), String> {
    match val {
        Value::Null => out.extend_from_slice(b"null"),
        Value::Bool(true) => out.extend_from_slice(b"true"),
        Value::Bool(false) => out.extend_from_slice(b"false"),
        Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                let mut buf = itoa::Buffer::new();
                out.extend_from_slice(buf.format(i).as_bytes());
            } else if let Some(u) = n.as_u64() {
                let mut buf = itoa::Buffer::new();
                out.extend_from_slice(buf.format(u).as_bytes());
            } else if let Some(f) = n.as_f64() {
                push_py_json_f64(out, f)?;
            } else {
                return Err("INVALID_JSON: Unsupported JSON number".to_string());
            }
        }
        Value::String(s) => push_py_json_str(out, s),
        Value::Array(arr) => {
            out.push(b'[');
            for (idx, item) in arr.iter().enumerate() {
                if idx > 0 {
                    out.push(b',');
                }
                write_canonical_json(out, item)?;
            }
            out.push(b']');
        }
        Value::Object(map) => {
            // serde_json::Map uses BTreeMap by default (UTF-8 lexicographical == Unicode codepoint order)
            out.push(b'{');
            for (idx, (k, v)) in map.iter().enumerate() {
                if idx > 0 {
                    out.push(b',');
                }
                push_py_json_str(out, k);
                out.push(b':');
                write_canonical_json(out, v)?;
            }
            out.push(b'}');
        }
    }
    Ok(())
}

fn canonical_json_vec(val: &Value) -> Result<Vec<u8>, String> {
    let mut out = Vec::with_capacity(256);
    write_canonical_json(&mut out, val)?;
    Ok(out)
}

#[inline]
fn sha256_hex_bytes(data: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut h = Sha256::new();
    Digest::update(&mut h, data);
    let dig: [u8; 32] = h.finalize().into();
    let mut hex_buf = [0u8; 64];
    for (i, &b) in dig.iter().enumerate() {
        hex_buf[i * 2] = HEX[(b >> 4) as usize];
        hex_buf[i * 2 + 1] = HEX[(b & 0x0F) as usize];
    }
    // SAFETY: strictly ASCII hex digits
    unsafe { String::from_utf8_unchecked(hex_buf.to_vec()) }
}

#[inline]
fn sha256_hex_prefixed(data: &[u8], prefix: &str) -> String {
    let mut s = String::with_capacity(prefix.len() + 64);
    s.push_str(prefix);
    s.push_str(&sha256_hex_bytes(data));
    s
}

#[inline]
fn derive_record_id_one(a: &str, b: &str, c: &str, idx: i64, buf: &mut Vec<u8>) -> String {
    buf.clear();
    buf.push(b'[');
    push_py_json_str(buf, a);
    buf.push(b',');
    push_py_json_str(buf, b);
    buf.push(b',');
    push_py_json_str(buf, c);
    buf.push(b',');
    let mut ib = itoa::Buffer::new();
    buf.extend_from_slice(ib.format(idx).as_bytes());
    buf.push(b']');
    sha256_hex_prefixed(buf, "r-")
}

fn derive_record_ids_range_par(a: &str, b: &str, c: &str, start_idx: i64, count: usize) -> Vec<String> {
    if count < 256 {
        let mut buf = Vec::with_capacity(a.len() + b.len() + c.len() + 40);
        return (0..count)
            .map(|i| derive_record_id_one(a, b, c, start_idx + (i as i64), &mut buf))
            .collect();
    }
    (0..count)
        .into_par_iter()
        .map_init(
            || Vec::with_capacity(a.len() + b.len() + c.len() + 40),
            |buf, i| derive_record_id_one(a, b, c, start_idx + (i as i64), buf),
        )
        .collect()
}

// ---------------------------------------------------------------------------
// 3. Varint / ZigZag / Front-Coding Stream Helpers
// ---------------------------------------------------------------------------

#[inline]
fn zz_enc(val: i64) -> u64 {
    if val >= 0 {
        (val as u64) << 1
    } else {
        (((-val) as u64) << 1) - 1
    }
}

#[inline]
fn zz_dec(val: u64) -> i64 {
    if (val & 1) == 0 {
        (val >> 1) as i64
    } else {
        -(((val >> 1) as i64) + 1)
    }
}

#[inline]
fn read_uvar(data: &[u8], pos: &mut usize) -> Result<u64, String> {
    let mut shift = 0u32;
    let mut val = 0u64;
    let n = data.len();
    while *pos < n {
        let b = data[*pos];
        *pos += 1;
        if shift == 63 && b > 1 {
            return Err("BUNDLE_READ_ERROR: Corrupt varint".to_string());
        }
        val |= ((b & 0x7F) as u64) << shift;
        if b < 0x80 {
            return Ok(val);
        }
        shift += 7;
        if shift > 70 {
            return Err("BUNDLE_READ_ERROR: Corrupt varint".to_string());
        }
    }
    Err("BUNDLE_READ_ERROR: Truncated varint".to_string())
}

#[inline]
fn read_bytes<'a>(data: &'a [u8], pos: &mut usize) -> Result<&'a [u8], String> {
    let len = read_uvar(data, pos)? as usize;
    let end = pos
        .checked_add(len)
        .ok_or_else(|| "BUNDLE_READ_ERROR: Truncated byte slice".to_string())?;
    if end > data.len() {
        return Err("BUNDLE_READ_ERROR: Truncated byte slice".to_string());
    }
    let sl = &data[*pos..end];
    *pos = end;
    Ok(sl)
}

#[inline]
fn read_str<'a>(data: &'a [u8], pos: &mut usize) -> Result<&'a str, String> {
    let b = read_bytes(data, pos)?;
    std::str::from_utf8(b).map_err(|_| "BUNDLE_READ_ERROR: Invalid UTF-8 in DASAN1".to_string())
}

#[inline]
fn write_str(out: &mut Vec<u8>, s: &str) {
    push_bytes_prefixed(out, s.as_bytes());
}

fn decode_hex_bytes(hex: &str) -> Result<Vec<u8>, String> {
    let b = hex.as_bytes();
    if b.len() % 2 != 0 {
        return Err("Invalid hex length".to_string());
    }
    let mut out = Vec::with_capacity(b.len() / 2);
    let nib = |c: u8| -> Result<u8, String> {
        match c {
            b'0'..=b'9' => Ok(c - b'0'),
            b'a'..=b'f' => Ok(c - b'a' + 10),
            b'A'..=b'F' => Ok(c - b'A' + 10),
            _ => Err("Invalid hex digit".to_string()),
        }
    };
    for pair in b.chunks_exact(2) {
        out.push((nib(pair[0])? << 4) | nib(pair[1])?);
    }
    Ok(out)
}

fn encode_hex_lower(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = Vec::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize]);
        out.push(HEX[(b & 0x0F) as usize]);
    }
    // SAFETY: ASCII hex
    unsafe { String::from_utf8_unchecked(out) }
}

fn decode_front_coded_strs(data: &[u8], count: usize) -> Result<Vec<String>, String> {
    let mut pos = 0usize;
    let mut prev: Vec<u8> = Vec::with_capacity(128);
    let mut out: Vec<String> = Vec::with_capacity(count);
    for _ in 0..count {
        let lcp = read_uvar(data, &mut pos)? as usize;
        let slen = read_uvar(data, &mut pos)? as usize;
        let end = pos
            .checked_add(slen)
            .ok_or_else(|| "BUNDLE_READ_ERROR: Corrupt front-coded string column".to_string())?;
        if lcp > prev.len() || end > data.len() {
            return Err("BUNDLE_READ_ERROR: Corrupt front-coded string column".to_string());
        }
        prev.truncate(lcp);
        prev.extend_from_slice(&data[pos..end]);
        pos = end;
        let s = std::str::from_utf8(&prev)
            .map_err(|_| "BUNDLE_READ_ERROR: Invalid UTF-8 in front-coded string column".to_string())?
            .to_owned();
        out.push(s);
    }
    if pos != data.len() {
        return Err("BUNDLE_READ_ERROR: Trailing bytes in front-coded string column".to_string());
    }
    Ok(out)
}

// ---------------------------------------------------------------------------
// 4. Columnar Fields Codec (Shared by Kind 1 & Kind 3)
// ---------------------------------------------------------------------------

fn encode_fields_columnar(
    fields_list: &[&Map<String, Value>],
    raw_list: &[&str],
) -> Result<Vec<u8>, String> {
    let n = fields_list.len();
    let mut schema_to_id: FxHashMap<Vec<&str>, usize> = FxHashMap::default();
    let mut schemas: Vec<Vec<&str>> = Vec::new();
    let mut row_schema_ids: Vec<usize> = Vec::with_capacity(n);
    let mut all_keys_order: Vec<&str> = Vec::new();
    let mut all_keys_seen: FxHashSet<&str> = FxHashSet::default();

    for fdict in fields_list {
        // Map is BTreeMap so keys() is already sorted!
        let ktuple: Vec<&str> = fdict.keys().map(|s| s.as_str()).collect();
        let sid = if let Some(&id) = schema_to_id.get(&ktuple) {
            id
        } else {
            let id = schemas.len();
            for &k in &ktuple {
                if all_keys_seen.insert(k) {
                    all_keys_order.push(k);
                }
            }
            schema_to_id.insert(ktuple.clone(), id);
            schemas.push(ktuple);
            id
        };
        row_schema_ids.push(sid);
    }

    let mut out = Vec::with_capacity(n * 16 + 256);
    push_uvarint(&mut out, all_keys_order.len() as u64);
    let mut key_to_idx: FxHashMap<&str, usize> = FxHashMap::default();
    for (i, &k) in all_keys_order.iter().enumerate() {
        key_to_idx.insert(k, i);
        write_str(&mut out, k);
    }
    push_uvarint(&mut out, schemas.len() as u64);
    for kt in &schemas {
        push_uvarint(&mut out, kt.len() as u64);
        for &k in kt {
            push_uvarint(&mut out, key_to_idx[k] as u64);
        }
    }
    for &sid in &row_schema_ids {
        push_uvarint(&mut out, sid as u64);
    }

    for &k in &all_keys_order {
        let mut col_vals: Vec<(usize, &Value)> = Vec::new();
        for (r_idx, fdict) in fields_list.iter().enumerate() {
            if let Some(v) = fdict.get(k) {
                col_vals.push((r_idx, v));
            }
        }
        if k == "message"
            && col_vals
                .iter()
                .all(|&(r_idx, v)| v.as_str() == Some(raw_list[r_idx]))
        {
            out.push(FTAG_MSG_EQ_RAW);
            continue;
        }
        let all_str = col_vals.iter().all(|(_, v)| v.is_string());
        if all_str && FRONT_CODED_FIELD_KEYS.contains(&k) {
            out.push(FTAG_STR_FRONT);
            let strs: Vec<&[u8]> = col_vals
                .iter()
                .map(|(_, v)| v.as_str().unwrap().as_bytes())
                .collect();
            let mut fc = Vec::with_capacity(strs.len() * 16);
            encode_front_coded_uvar(&mut fc, &strs);
            push_bytes_prefixed(&mut out, &fc);
            continue;
        }
        if all_str {
            let mut uniq: FxHashMap<&str, usize> = FxHashMap::default();
            let mut dict_list: Vec<&str> = Vec::new();
            let mut indices: Vec<usize> = Vec::with_capacity(col_vals.len());
            for &(_, v) in &col_vals {
                let s = v.as_str().unwrap();
                let idx = if let Some(&ex) = uniq.get(s) {
                    ex
                } else {
                    let id = dict_list.len();
                    uniq.insert(s, id);
                    dict_list.push(s);
                    id
                };
                indices.push(idx);
            }
            if dict_list.len() <= 64usize.max(col_vals.len() / 2) {
                out.push(FTAG_STR_DICT);
                push_uvarint(&mut out, dict_list.len() as u64);
                for &s in &dict_list {
                    write_str(&mut out, s);
                }
                let mut idx_buf = Vec::with_capacity(indices.len() * 2);
                for idx in indices {
                    push_uvarint(&mut idx_buf, idx as u64);
                }
                push_bytes_prefixed(&mut out, &idx_buf);
                continue;
            }
            out.push(FTAG_STR_FRONT);
            let strs: Vec<&[u8]> = col_vals
                .iter()
                .map(|(_, v)| v.as_str().unwrap().as_bytes())
                .collect();
            let mut fc = Vec::with_capacity(strs.len() * 16);
            encode_front_coded_uvar(&mut fc, &strs);
            push_bytes_prefixed(&mut out, &fc);
            continue;
        }
        out.push(FTAG_JSON);
        let mut jb = Vec::with_capacity(col_vals.len() * 8 + 16);
        jb.push(b'[');
        for (ci, &(_, v)) in col_vals.iter().enumerate() {
            if ci > 0 {
                jb.push(b',');
            }
            write_canonical_json(&mut jb, v)?;
        }
        jb.push(b']');
        push_bytes_prefixed(&mut out, &jb);
    }

    Ok(out)
}

fn decode_fields_columnar(
    data: &[u8],
    raw_list: &[String],
) -> Result<Vec<Map<String, Value>>, String> {
    let mut pos = 0usize;
    let n = raw_list.len();
    let n_keys = read_uvar(data, &mut pos)? as usize;
    let mut keys: Vec<String> = Vec::with_capacity(n_keys);
    for _ in 0..n_keys {
        keys.push(read_str(data, &mut pos)?.to_owned());
    }
    let n_schemas = read_uvar(data, &mut pos)? as usize;
    let mut schemas: Vec<Vec<usize>> = Vec::with_capacity(n_schemas);
    for _ in 0..n_schemas {
        let slen = read_uvar(data, &mut pos)? as usize;
        let mut kt = Vec::with_capacity(slen);
        for _ in 0..slen {
            let ki = read_uvar(data, &mut pos)? as usize;
            if ki >= n_keys {
                return Err("BUNDLE_READ_ERROR: Invalid DASAN1 field key index".to_string());
            }
            kt.push(ki);
        }
        schemas.push(kt);
    }

    let mut key_rows: Vec<Vec<usize>> = vec![Vec::new(); n_keys];
    for r_idx in 0..n {
        let sid = read_uvar(data, &mut pos)? as usize;
        if sid >= n_schemas {
            return Err("BUNDLE_READ_ERROR: Invalid DASAN1 schema index".to_string());
        }
        for &ki in &schemas[sid] {
            key_rows[ki].push(r_idx);
        }
    }

    let mut fields_list: Vec<Map<String, Value>> = (0..n).map(|_| Map::new()).collect();
    for (ki, k) in keys.iter().enumerate() {
        let rows_for_k = &key_rows[ki];
        let cnt = rows_for_k.len();
        if pos >= data.len() {
            return Err("BUNDLE_READ_ERROR: Truncated DASAN1 field column".to_string());
        }
        let tag = data[pos];
        pos += 1;
        match tag {
            FTAG_MSG_EQ_RAW => {
                for &r_idx in rows_for_k {
                    fields_list[r_idx].insert(k.clone(), Value::String(raw_list[r_idx].clone()));
                }
            }
            FTAG_STR_DICT => {
                let dlen = read_uvar(data, &mut pos)? as usize;
                let mut dvals: Vec<String> = Vec::with_capacity(dlen);
                for _ in 0..dlen {
                    dvals.push(read_str(data, &mut pos)?.to_owned());
                }
                let idx_b = read_bytes(data, &mut pos)?;
                let mut ipos = 0usize;
                for &r_idx in rows_for_k {
                    let di = read_uvar(idx_b, &mut ipos)? as usize;
                    if di >= dlen {
                        return Err("BUNDLE_READ_ERROR: Invalid DASAN1 dict index".to_string());
                    }
                    fields_list[r_idx].insert(k.clone(), Value::String(dvals[di].clone()));
                }
                if ipos != idx_b.len() {
                    return Err("BUNDLE_READ_ERROR: Trailing bytes in DASAN1 dict stream".to_string());
                }
            }
            FTAG_STR_FRONT => {
                let fc_b = read_bytes(data, &mut pos)?;
                let decoded_strs = decode_front_coded_strs(fc_b, cnt)?;
                for (&r_idx, sval) in rows_for_k.iter().zip(decoded_strs.into_iter()) {
                    fields_list[r_idx].insert(k.clone(), Value::String(sval));
                }
            }
            FTAG_JSON => {
                let jb = read_bytes(data, &mut pos)?;
                let val = parse_strict_json(jb)?;
                let Value::Array(vals) = val else {
                    return Err("BUNDLE_READ_ERROR: DASAN1 JSON field column not an array".to_string());
                };
                if vals.len() != cnt {
                    return Err("BUNDLE_READ_ERROR: DASAN1 JSON field column length mismatch".to_string());
                }
                for (&r_idx, v) in rows_for_k.iter().zip(vals.into_iter()) {
                    fields_list[r_idx].insert(k.clone(), v);
                }
            }
            _ => return Err("BUNDLE_READ_ERROR: Unknown DASAN1 field column tag".to_string()),
        }
    }
    if pos != data.len() {
        return Err("BUNDLE_READ_ERROR: Trailing bytes in DASAN1 fields block".to_string());
    }
    Ok(fields_list)
}

enum DecodedFieldCol {
    MsgEqRaw,
    StrDict {
        dict_json: Vec<Vec<u8>>,
        row_to_dict: Vec<u32>,
    },
    StrFront {
        vals: Vec<String>,
        row_to_pos: Vec<u32>,
    },
    JsonVals {
        arena: Vec<u8>,
        spans: Vec<(u32, u32)>,
        row_to_pos: Vec<u32>,
    },
}

struct DecodedFieldsDirect {
    key_prefix_tokens: Vec<Vec<u8>>,
    schemas_sorted: Vec<Vec<usize>>,
    row_schema_ids: Vec<u32>,
    cols: Vec<DecodedFieldCol>,
}

impl DecodedFieldsDirect {
    #[inline]
    fn write_row_json(&self, out: &mut Vec<u8>, r_idx: usize, raw_str: &str) {
        out.push(b'{');
        let sch = &self.schemas_sorted[self.row_schema_ids[r_idx] as usize];
        for (pos_i, &ki) in sch.iter().enumerate() {
            if pos_i > 0 {
                out.push(b',');
            }
            out.extend_from_slice(&self.key_prefix_tokens[ki]);
            match &self.cols[ki] {
                DecodedFieldCol::MsgEqRaw => push_py_json_str(out, raw_str),
                DecodedFieldCol::StrDict {
                    dict_json,
                    row_to_dict,
                } => {
                    let di = row_to_dict[r_idx] as usize;
                    out.extend_from_slice(&dict_json[di]);
                }
                DecodedFieldCol::StrFront { vals, row_to_pos } => {
                    let pi = row_to_pos[r_idx] as usize;
                    push_py_json_str(out, &vals[pi]);
                }
                DecodedFieldCol::JsonVals {
                    arena,
                    spans,
                    row_to_pos,
                } => {
                    let pi = row_to_pos[r_idx] as usize;
                    let (s, e) = spans[pi];
                    out.extend_from_slice(&arena[s as usize..e as usize]);
                }
            }
        }
        out.push(b'}');
    }
}

fn decode_fields_columnar_direct(data: &[u8], n: usize) -> Result<DecodedFieldsDirect, String> {
    let mut pos = 0usize;
    let n_keys = read_uvar(data, &mut pos)? as usize;
    let mut keys: Vec<String> = Vec::with_capacity(n_keys);
    let mut key_prefix_tokens: Vec<Vec<u8>> = Vec::with_capacity(n_keys);
    for _ in 0..n_keys {
        let k = read_str(data, &mut pos)?;
        let mut tok = Vec::with_capacity(k.len() + 3);
        push_py_json_str(&mut tok, k);
        tok.push(b':');
        key_prefix_tokens.push(tok);
        keys.push(k.to_owned());
    }
    let n_schemas = read_uvar(data, &mut pos)? as usize;
    let mut schemas: Vec<Vec<usize>> = Vec::with_capacity(n_schemas);
    let mut schemas_sorted: Vec<Vec<usize>> = Vec::with_capacity(n_schemas);
    for _ in 0..n_schemas {
        let slen = read_uvar(data, &mut pos)? as usize;
        let mut kt = Vec::with_capacity(slen);
        for _ in 0..slen {
            let ki = read_uvar(data, &mut pos)? as usize;
            if ki >= n_keys {
                return Err("BUNDLE_READ_ERROR: Invalid DASAN1 field key index".to_string());
            }
            kt.push(ki);
        }
        // Sort by UTF-8 key name; if duplicate key names exist in malformed schema, keep largest ki (matching Map::insert)
        let mut sorted = kt.clone();
        sorted.sort_by(|&a, &b| keys[a].cmp(&keys[b]).then_with(|| a.cmp(&b)));
        let mut dedup: Vec<usize> = Vec::with_capacity(sorted.len());
        for ki in sorted {
            if let Some(&last) = dedup.last() {
                if keys[last] == keys[ki] {
                    *dedup.last_mut().unwrap() = ki;
                    continue;
                }
            }
            dedup.push(ki);
        }
        schemas_sorted.push(dedup);
        schemas.push(kt);
    }

    let mut row_schema_ids: Vec<u32> = Vec::with_capacity(n);
    let mut key_rows: Vec<Vec<usize>> = vec![Vec::new(); n_keys];
    for r_idx in 0..n {
        let sid = read_uvar(data, &mut pos)? as usize;
        if sid >= n_schemas {
            return Err("BUNDLE_READ_ERROR: Invalid DASAN1 schema index".to_string());
        }
        row_schema_ids.push(sid as u32);
        for &ki in &schemas[sid] {
            key_rows[ki].push(r_idx);
        }
    }

    let mut cols: Vec<DecodedFieldCol> = Vec::with_capacity(n_keys);
    for rows_for_k in &key_rows {
        let cnt = rows_for_k.len();
        if pos >= data.len() {
            return Err("BUNDLE_READ_ERROR: Truncated DASAN1 field column".to_string());
        }
        let tag = data[pos];
        pos += 1;
        match tag {
            FTAG_MSG_EQ_RAW => {
                cols.push(DecodedFieldCol::MsgEqRaw);
            }
            FTAG_STR_DICT => {
                let dlen = read_uvar(data, &mut pos)? as usize;
                let mut dict_json: Vec<Vec<u8>> = Vec::with_capacity(dlen);
                for _ in 0..dlen {
                    let s = read_str(data, &mut pos)?;
                    let mut buf = Vec::with_capacity(s.len() + 2);
                    push_py_json_str(&mut buf, s);
                    dict_json.push(buf);
                }
                let idx_b = read_bytes(data, &mut pos)?;
                let mut ipos = 0usize;
                let mut row_to_dict = vec![0u32; n];
                for &r_idx in rows_for_k {
                    let di = read_uvar(idx_b, &mut ipos)? as usize;
                    if di >= dlen {
                        return Err("BUNDLE_READ_ERROR: Invalid DASAN1 dict index".to_string());
                    }
                    row_to_dict[r_idx] = di as u32;
                }
                if ipos != idx_b.len() {
                    return Err("BUNDLE_READ_ERROR: Trailing bytes in DASAN1 dict stream".to_string());
                }
                cols.push(DecodedFieldCol::StrDict {
                    dict_json,
                    row_to_dict,
                });
            }
            FTAG_STR_FRONT => {
                let fc_b = read_bytes(data, &mut pos)?;
                let vals = decode_front_coded_strs(fc_b, cnt)?;
                let mut row_to_pos = vec![0u32; n];
                for (ci, &r_idx) in rows_for_k.iter().enumerate() {
                    row_to_pos[r_idx] = ci as u32;
                }
                cols.push(DecodedFieldCol::StrFront { vals, row_to_pos });
            }
            FTAG_JSON => {
                let jb = read_bytes(data, &mut pos)?;
                let val = parse_strict_json(jb)?;
                let Value::Array(vals) = val else {
                    return Err("BUNDLE_READ_ERROR: DASAN1 JSON field column not an array".to_string());
                };
                if vals.len() != cnt {
                    return Err("BUNDLE_READ_ERROR: DASAN1 JSON field column length mismatch".to_string());
                }
                let mut arena = Vec::with_capacity(jb.len() + 64);
                let mut spans = Vec::with_capacity(cnt);
                for v in &vals {
                    let s = arena.len() as u32;
                    write_canonical_json(&mut arena, v)?;
                    let e = arena.len() as u32;
                    spans.push((s, e));
                }
                let mut row_to_pos = vec![0u32; n];
                for (ci, &r_idx) in rows_for_k.iter().enumerate() {
                    row_to_pos[r_idx] = ci as u32;
                }
                cols.push(DecodedFieldCol::JsonVals {
                    arena,
                    spans,
                    row_to_pos,
                });
            }
            _ => return Err("BUNDLE_READ_ERROR: Unknown DASAN1 field column tag".to_string()),
        }
    }
    if pos != data.len() {
        return Err("BUNDLE_READ_ERROR: Trailing bytes in DASAN1 fields block".to_string());
    }
    Ok(DecodedFieldsDirect {
        key_prefix_tokens,
        schemas_sorted,
        row_schema_ids,
        cols,
    })
}

// ---------------------------------------------------------------------------
// 5. DASAN1 Header & Kind 1 / Kind 2 / Kind 3 Encoders & Decoders
// ---------------------------------------------------------------------------

#[inline]
fn pack_dasan_header(kind: u8, codec: u8, raw_len: u32, comp: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(DASAN_HEADER_SIZE + comp.len());
    out.extend_from_slice(DASAN_MAGIC);
    out.push(DASAN_VERSION);
    out.push(kind);
    out.push(codec);
    out.push(0u8);
    out.extend_from_slice(&raw_len.to_le_bytes());
    out.extend_from_slice(comp);
    out
}

#[inline]
fn status_to_code(s: &str) -> Result<u8, String> {
    match s {
        "PASS" => Ok(0),
        "FAIL" => Ok(1),
        "UNKNOWN" => Ok(2),
        _ => Err(format!("Unknown check_status: {s}")),
    }
}

#[inline]
fn code_to_status(c: u8) -> Result<&'static str, String> {
    match c {
        0 => Ok("PASS"),
        1 => Ok("FAIL"),
        2 => Ok("UNKNOWN"),
        _ => Err("BUNDLE_READ_ERROR: Invalid DASAN1 check_status".to_string()),
    }
}

fn is_source_part_records_packet(v: &Value) -> bool {
    let Some(obj) = v.as_object() else { return false };
    if obj.get("protocol").and_then(|x| x.as_str()) != Some("source-collection-v2") {
        return false;
    }
    let Some(outer) = obj.get("body").and_then(|x| x.as_object()) else {
        return false;
    };
    if outer.len() != 2 || !outer.contains_key("id") || !outer.contains_key("body") {
        return false;
    }
    let Some(inner) = outer.get("body").and_then(|x| x.as_object()) else {
        return false;
    };
    if inner.len() != 3
        || !inner.contains_key("report_id")
        || !inner.contains_key("part_index")
        || !inner.contains_key("records")
    {
        return false;
    }
    inner
        .get("records")
        .and_then(|x| x.as_array())
        .map(|a| !a.is_empty())
        .unwrap_or(false)
}

fn is_preserved_text_packet(v: &Value) -> bool {
    let Some(obj) = v.as_object() else { return false };
    if obj.get("protocol").and_then(|x| x.as_str()) != Some("source-collection-v2") {
        return false;
    }
    let Some(outer) = obj.get("body").and_then(|x| x.as_object()) else {
        return false;
    };
    if outer.len() != 2 || !outer.contains_key("id") || !outer.contains_key("body") {
        return false;
    }
    let Some(inner) = outer.get("body").and_then(|x| x.as_object()) else {
        return false;
    };
    if inner.get("kind").and_then(|x| x.as_str()) != Some("preserved-text-v1") {
        return false;
    }
    inner
        .get("segments")
        .and_then(|x| x.as_array())
        .map(|a| !a.is_empty())
        .unwrap_or(false)
}

fn is_evidence_page_body(v: &Value) -> bool {
    let Some(obj) = v.as_object() else { return false };
    if obj.len() != 1 {
        return false;
    }
    let Some(recs) = obj.get("records").and_then(|x| x.as_array()) else {
        return false;
    };
    let Some(first) = recs.first().and_then(|x| x.as_object()) else {
        return false;
    };
    if first.len() != 2 || !first.contains_key("payload") || !first.contains_key("raw") {
        return false;
    }
    if !first.get("raw").map(|x| x.is_string()).unwrap_or(false) {
        return false;
    }
    let Some(p) = first.get("payload").and_then(|x| x.as_object()) else {
        return false;
    };
    const REQ: &[&str] = &[
        "record_id",
        "record_index",
        "file_id",
        "fields",
        "check_status",
        "reasons",
        "review_unit_id",
        "item_id",
        "rule_version",
        "finding_group_id",
        "line_start",
        "line_end",
    ];
    REQ.iter().all(|k| p.contains_key(*k))
}

fn encode_source_part_records(
    packet: &Value,
    raw_len: u32,
    record_id_seed: Option<&(String, String, String, i64)>,
) -> Result<Vec<u8>, String> {
    let obj = packet.as_object().ok_or("Not an object")?;
    let inner = obj["body"]["body"].as_object().ok_or("Missing inner body")?;
    let records = inner["records"].as_array().ok_or("Missing records")?;
    let n = records.len();

    let mut env_map = Map::new();
    for (k, v) in obj {
        if k != "body" {
            env_map.insert(k.clone(), v.clone());
        }
    }
    let mut meta = Map::new();
    meta.insert("env".to_string(), Value::Object(env_map));
    meta.insert("report_id".to_string(), inner["report_id"].clone());
    meta.insert("part_index".to_string(), inner["part_index"].clone());
    meta.insert("n".to_string(), Value::Number((n as u64).into()));
    let derived_ids = if let Some((ex_id, u_key, f_id, s_idx)) = record_id_seed {
        meta.insert(
            "seed".to_string(),
            Value::Array(vec![
                Value::String(ex_id.clone()),
                Value::String(u_key.clone()),
                Value::String(f_id.clone()),
                Value::Number((*s_idx).into()),
            ]),
        );
        Some(derive_record_ids_range_par(ex_id, u_key, f_id, *s_idx, n))
    } else {
        None
    };

    // Precompute per-record raw sha256 in parallel when large
    let raw_strs: Vec<&str> = records
        .iter()
        .map(|r| r.get("raw").and_then(|x| x.as_str()).ok_or("Missing raw"))
        .collect::<Result<Vec<_>, _>>()?;
    let raw_shas: Vec<String> = if n >= 256 {
        raw_strs
            .par_iter()
            .map(|s| sha256_hex_bytes(s.as_bytes()))
            .collect()
    } else {
        raw_strs
            .iter()
            .map(|s| sha256_hex_bytes(s.as_bytes()))
            .collect()
    };

    let mut flags_col = vec![0u8; n];
    let mut status_col = vec![0u8; n];
    let mut lit_ids = Vec::new();
    let mut lit_ev_ids = Vec::new();
    let mut lit_raw_shas = Vec::new();
    let mut raw_lens = Vec::with_capacity(n * 2);
    let mut raw_concat = Vec::with_capacity(n * 64);
    let mut fields_list: Vec<&Map<String, Value>> = Vec::with_capacity(n);
    let mut line_start_buf = Vec::with_capacity(n * 2);
    let mut line_span_buf = Vec::with_capacity(n);
    let mut byte_pos_buf = Vec::new();
    let mut jptr_buf = Vec::new();
    let mut eval_stat_dict: FxHashMap<&str, usize> = FxHashMap::default();
    let mut eval_stat_list: Vec<Value> = Vec::new();
    let mut eval_stat_idx = Vec::new();
    let mut reasons_dict: FxHashMap<Vec<String>, usize> = FxHashMap::default();
    let mut reasons_list: Vec<Value> = Vec::new();
    let mut reasons_idx = Vec::with_capacity(n);

    let mut prev_line = 0i64;
    let mut prev_byte = 0i64;

    for (i, rec_val) in records.iter().enumerate() {
        let rec = rec_val.as_object().ok_or("Record must be object")?;
        let mut fl = 0u8;
        let rid = rec.get("id").and_then(|x| x.as_str()).ok_or("Missing id")?;
        if let Some(ref dids) = derived_ids {
            if rid == dids[i] {
                fl |= 1 << 0;
            } else {
                write_str(&mut lit_ids, rid);
            }
        } else {
            write_str(&mut lit_ids, rid);
        }

        let ev_id = rec
            .get("evidence_id")
            .and_then(|x| x.as_str())
            .ok_or("Missing evidence_id")?;
        if ev_id == rid {
            fl |= 1 << 1;
        } else {
            write_str(&mut lit_ev_ids, ev_id);
        }

        let raw_b = raw_strs[i].as_bytes();
        push_uvarint(&mut raw_lens, raw_b.len() as u64);
        raw_concat.extend_from_slice(raw_b);

        let redacted = rec
            .get("redacted")
            .and_then(|x| x.as_bool())
            .ok_or("Missing redacted")?;
        if redacted {
            fl |= 1 << 3;
        }
        let rsha = rec
            .get("source_raw_sha256")
            .and_then(|x| x.as_str())
            .ok_or("Missing source_raw_sha256")?;
        if !redacted && rsha == raw_shas[i] {
            fl |= 1 << 2;
        } else {
            let hb = decode_hex_bytes(rsha)?;
            push_bytes_prefixed(&mut lit_raw_shas, &hb);
        }

        let st = rec
            .get("check_status")
            .and_then(|x| x.as_str())
            .ok_or("Missing check_status")?;
        status_col[i] = status_to_code(st)?;

        let ls = rec
            .get("line_start")
            .and_then(|x| x.as_i64())
            .ok_or("Missing line_start")?;
        let le = rec
            .get("line_end")
            .and_then(|x| x.as_i64())
            .ok_or("Missing line_end")?;
        if le < ls {
            return Err("Invalid line span".to_string());
        }
        push_uvarint(&mut line_start_buf, zz_enc(ls - prev_line));
        push_uvarint(&mut line_span_buf, (le - ls) as u64);
        prev_line = ls;

        if rec.contains_key("byte_start") || rec.contains_key("byte_end") {
            fl |= 1 << 4;
            let bs = rec
                .get("byte_start")
                .and_then(|x| x.as_i64())
                .ok_or("Missing byte_start")?;
            let be = rec
                .get("byte_end")
                .and_then(|x| x.as_i64())
                .ok_or("Missing byte_end")?;
            if be < bs {
                return Err("Invalid byte span".to_string());
            }
            push_uvarint(&mut byte_pos_buf, zz_enc(bs - prev_byte));
            push_uvarint(&mut byte_pos_buf, (be - bs) as u64);
            prev_byte = be;
        }

        if let Some(jp) = rec.get("json_pointer") {
            fl |= 1 << 5;
            let jps = jp.as_str().ok_or("json_pointer must be str")?;
            write_str(&mut jptr_buf, jps);
        }

        if let Some(esv) = rec.get("evaluation_status") {
            fl |= 1 << 6;
            let es = esv.as_str().ok_or("evaluation_status must be str")?;
            let ei = if let Some(&ex) = eval_stat_dict.get(es) {
                ex
            } else {
                let id = eval_stat_list.len();
                eval_stat_dict.insert(es, id);
                eval_stat_list.push(Value::String(es.to_owned()));
                id
            };
            push_uvarint(&mut eval_stat_idx, ei as u64);
        }

        let r_arr = rec
            .get("reasons")
            .and_then(|x| x.as_array())
            .ok_or("Missing reasons")?;
        let mut r_key = Vec::with_capacity(r_arr.len());
        for rv in r_arr {
            r_key.push(
                rv.as_str()
                    .ok_or("reason must be str")?
                    .to_owned(),
            );
        }
        let ri = if let Some(&ex) = reasons_dict.get(&r_key) {
            ex
        } else {
            let id = reasons_list.len();
            reasons_list.push(Value::Array(
                r_key.iter().map(|s| Value::String(s.clone())).collect(),
            ));
            reasons_dict.insert(r_key, id);
            id
        };
        push_uvarint(&mut reasons_idx, ri as u64);

        flags_col[i] = fl;
        let fdict = rec
            .get("fields")
            .and_then(|x| x.as_object())
            .ok_or("Missing fields")?;
        fields_list.push(fdict);
    }

    meta.insert("reasons_table".to_string(), Value::Array(reasons_list));
    if !eval_stat_list.is_empty() {
        meta.insert("eval_status_table".to_string(), Value::Array(eval_stat_list));
    }

    let fields_blob = encode_fields_columnar(&fields_list, &raw_strs)?;
    let meta_json = canonical_json_vec(&Value::Object(meta))?;

    let mut body = Vec::with_capacity(raw_concat.len() + fields_blob.len() + meta_json.len() + 256);
    push_bytes_prefixed(&mut body, &meta_json);
    push_bytes_prefixed(&mut body, &flags_col);
    push_bytes_prefixed(&mut body, &status_col);
    push_bytes_prefixed(&mut body, &lit_ids);
    push_bytes_prefixed(&mut body, &lit_ev_ids);
    push_bytes_prefixed(&mut body, &lit_raw_shas);
    push_bytes_prefixed(&mut body, &line_start_buf);
    push_bytes_prefixed(&mut body, &line_span_buf);
    push_bytes_prefixed(&mut body, &byte_pos_buf);
    push_bytes_prefixed(&mut body, &jptr_buf);
    push_bytes_prefixed(&mut body, &eval_stat_idx);
    push_bytes_prefixed(&mut body, &reasons_idx);
    push_bytes_prefixed(&mut body, &raw_lens);
    push_bytes_prefixed(&mut body, &raw_concat);
    push_bytes_prefixed(&mut body, &fields_blob);

    let comp = zlib_compress(&body, 6)?;
    Ok(pack_dasan_header(DASAN_KIND_SOURCE_PART_RECORDS, CODEC_ZLIB, raw_len, &comp))
}

fn decode_source_part_records_to_value(body: &[u8]) -> Result<Value, String> {
    let mut pos = 0usize;
    let meta_b = read_bytes(body, &mut pos)?;
    let meta_val = parse_strict_json(meta_b)?;
    let meta = meta_val
        .as_object()
        .ok_or("BUNDLE_READ_ERROR: DASAN1 Kind 1 meta not object")?;
    let n = meta
        .get("n")
        .and_then(|x| x.as_u64())
        .ok_or("BUNDLE_READ_ERROR: Missing n")? as usize;

    let flags_col = read_bytes(body, &mut pos)?;
    let status_col = read_bytes(body, &mut pos)?;
    let lit_ids_b = read_bytes(body, &mut pos)?;
    let lit_ev_ids_b = read_bytes(body, &mut pos)?;
    let lit_shas_b = read_bytes(body, &mut pos)?;
    let ls_b = read_bytes(body, &mut pos)?;
    let lspan_b = read_bytes(body, &mut pos)?;
    let bpos_b = read_bytes(body, &mut pos)?;
    let jptr_b = read_bytes(body, &mut pos)?;
    let eval_b = read_bytes(body, &mut pos)?;
    let reas_b = read_bytes(body, &mut pos)?;
    let raw_lens_b = read_bytes(body, &mut pos)?;
    let raw_concat_b = read_bytes(body, &mut pos)?;
    let fields_blob = read_bytes(body, &mut pos)?;
    if pos != body.len() || flags_col.len() != n || status_col.len() != n {
        return Err("BUNDLE_READ_ERROR: Corrupt DASAN1 Kind 1 layout".to_string());
    }

    let mut rl_pos = 0usize;
    let mut rc_pos = 0usize;
    let mut raw_list: Vec<String> = Vec::with_capacity(n);
    let mut raw_slices: Vec<&[u8]> = Vec::with_capacity(n);
    for _ in 0..n {
        let rlen = read_uvar(raw_lens_b, &mut rl_pos)? as usize;
        let end = rc_pos
            .checked_add(rlen)
            .ok_or("BUNDLE_READ_ERROR: Truncated DASAN1 raw text buffer")?;
        if end > raw_concat_b.len() {
            return Err("BUNDLE_READ_ERROR: Truncated DASAN1 raw text buffer".to_string());
        }
        let rb = &raw_concat_b[rc_pos..end];
        rc_pos = end;
        let rs = std::str::from_utf8(rb)
            .map_err(|_| "BUNDLE_READ_ERROR: Invalid UTF-8 in DASAN1 raw text".to_string())?;
        raw_slices.push(rb);
        raw_list.push(rs.to_owned());
    }
    if rl_pos != raw_lens_b.len() || rc_pos != raw_concat_b.len() {
        return Err("BUNDLE_READ_ERROR: Trailing bytes in DASAN1 raw text buffer".to_string());
    }

    let fields_list = decode_fields_columnar(fields_blob, &raw_list)?;

    // Parallel SHA-256 for rows with flag bit 2 set
    let derived_raw_shas: Vec<Option<String>> = if n >= 256 {
        (0..n)
            .into_par_iter()
            .map(|i| {
                if (flags_col[i] & (1 << 2)) != 0 {
                    Some(sha256_hex_bytes(raw_slices[i]))
                } else {
                    None
                }
            })
            .collect()
    } else {
        (0..n)
            .map(|i| {
                if (flags_col[i] & (1 << 2)) != 0 {
                    Some(sha256_hex_bytes(raw_slices[i]))
                } else {
                    None
                }
            })
            .collect()
    };

    let derived_ids = if let Some(seed_arr) = meta.get("seed").and_then(|x| x.as_array()) {
        if seed_arr.len() == 4 {
            let ex_id = seed_arr[0].as_str().ok_or("BUNDLE_READ_ERROR: bad seed")?;
            let u_key = seed_arr[1].as_str().ok_or("BUNDLE_READ_ERROR: bad seed")?;
            let f_id = seed_arr[2].as_str().ok_or("BUNDLE_READ_ERROR: bad seed")?;
            let s_idx = seed_arr[3].as_i64().ok_or("BUNDLE_READ_ERROR: bad seed")?;
            Some(derive_record_ids_range_par(ex_id, u_key, f_id, s_idx, n))
        } else {
            None
        }
    } else {
        None
    };

    let reasons_table = meta
        .get("reasons_table")
        .and_then(|x| x.as_array())
        .ok_or("BUNDLE_READ_ERROR: Missing reasons_table")?;
    let eval_table = meta
        .get("eval_status_table")
        .and_then(|x| x.as_array());

    let mut id_p = 0usize;
    let mut ev_p = 0usize;
    let mut sh_p = 0usize;
    let mut ls_p = 0usize;
    let mut lp_p = 0usize;
    let mut bp_p = 0usize;
    let mut jp_p = 0usize;
    let mut es_p = 0usize;
    let mut rs_p = 0usize;
    let mut prev_line = 0i64;
    let mut prev_byte = 0i64;

    let mut records: Vec<Value> = Vec::with_capacity(n);
    for (i, (raw_str, fields_map)) in raw_list.into_iter().zip(fields_list.into_iter()).enumerate()
    {
        let fl = flags_col[i];
        let rid = if (fl & (1 << 0)) != 0 {
            derived_ids
                .as_ref()
                .ok_or("BUNDLE_READ_ERROR: Missing seed for derived id")?[i]
                .clone()
        } else {
            read_str(lit_ids_b, &mut id_p)?.to_owned()
        };
        let ev_id = if (fl & (1 << 1)) != 0 {
            rid.clone()
        } else {
            read_str(lit_ev_ids_b, &mut ev_p)?.to_owned()
        };
        let redacted = (fl & (1 << 3)) != 0;
        let rsha = if let Some(ref s) = derived_raw_shas[i] {
            s.clone()
        } else {
            let hb = read_bytes(lit_shas_b, &mut sh_p)?;
            encode_hex_lower(hb)
        };
        let st_str = code_to_status(status_col[i])?;
        let dls = read_uvar(ls_b, &mut ls_p)?;
        let ls = prev_line + zz_dec(dls);
        let span = read_uvar(lspan_b, &mut lp_p)? as i64;
        let le = ls + span;
        prev_line = ls;

        let ri = read_uvar(reas_b, &mut rs_p)? as usize;
        if ri >= reasons_table.len() {
            return Err("BUNDLE_READ_ERROR: Invalid reasons index".to_string());
        }

        let mut rec = Map::new();
        rec.insert("id".to_string(), Value::String(rid));
        rec.insert("evidence_id".to_string(), Value::String(ev_id));
        rec.insert("source_raw_sha256".to_string(), Value::String(rsha));
        rec.insert("fields".to_string(), Value::Object(fields_map));
        rec.insert("check_status".to_string(), Value::String(st_str.to_string()));
        rec.insert("raw".to_string(), Value::String(raw_str));
        rec.insert("line_start".to_string(), Value::Number(ls.into()));
        rec.insert("line_end".to_string(), Value::Number(le.into()));
        rec.insert("reasons".to_string(), reasons_table[ri].clone());
        rec.insert("redacted".to_string(), Value::Bool(redacted));

        if (fl & (1 << 4)) != 0 {
            let dbs = read_uvar(bpos_b, &mut bp_p)?;
            let bs = prev_byte + zz_dec(dbs);
            let blen = read_uvar(bpos_b, &mut bp_p)? as i64;
            let be = bs + blen;
            prev_byte = be;
            rec.insert("byte_start".to_string(), Value::Number(bs.into()));
            rec.insert("byte_end".to_string(), Value::Number(be.into()));
        }
        if (fl & (1 << 5)) != 0 {
            let jp = read_str(jptr_b, &mut jp_p)?.to_owned();
            rec.insert("json_pointer".to_string(), Value::String(jp));
        }
        if (fl & (1 << 6)) != 0 {
            let ei = read_uvar(eval_b, &mut es_p)? as usize;
            let et = eval_table.ok_or("BUNDLE_READ_ERROR: Missing eval_status_table")?;
            if ei >= et.len() {
                return Err("BUNDLE_READ_ERROR: Invalid eval_status index".to_string());
            }
            rec.insert("evaluation_status".to_string(), et[ei].clone());
        }
        records.push(Value::Object(rec));
    }

    let mut inner = Map::new();
    inner.insert(
        "report_id".to_string(),
        meta.get("report_id")
            .ok_or("BUNDLE_READ_ERROR: Missing report_id")?
            .clone(),
    );
    inner.insert(
        "part_index".to_string(),
        meta.get("part_index")
            .ok_or("BUNDLE_READ_ERROR: Missing part_index")?
            .clone(),
    );
    inner.insert("records".to_string(), Value::Array(records));
    let inner_val = Value::Object(inner);
    let inner_canon = canonical_json_vec(&inner_val)?;
    let sp_id = sha256_hex_prefixed(&inner_canon, "sp-");

    let mut outer_body = Map::new();
    outer_body.insert("id".to_string(), Value::String(sp_id));
    outer_body.insert("body".to_string(), inner_val);

    let env = meta
        .get("env")
        .and_then(|x| x.as_object())
        .ok_or("BUNDLE_READ_ERROR: Missing env")?;
    let mut pkt = env.clone();
    pkt.insert("body".to_string(), Value::Object(outer_body));
    Ok(Value::Object(pkt))
}

struct DecodedSourcePartDirect {
    env_json: Vec<u8>,
    body_id: String,
    body_json: Vec<u8>,
    body_sha256: String,
    records_bytes: usize,
    pkt_canon: Vec<u8>,
    owner: Option<String>,
    part_index: Option<i64>,
    count: usize,
}

fn decode_source_part_records_direct(body: &[u8]) -> Result<DecodedSourcePartDirect, String> {
    let mut pos = 0usize;
    let meta_b = read_bytes(body, &mut pos)?;
    let meta_val = parse_strict_json(meta_b)?;
    let meta = meta_val
        .as_object()
        .ok_or("BUNDLE_READ_ERROR: DASAN1 Kind 1 meta not object")?;
    let n = meta
        .get("n")
        .and_then(|x| x.as_u64())
        .ok_or("BUNDLE_READ_ERROR: Missing n")? as usize;

    let flags_col = read_bytes(body, &mut pos)?;
    let status_col = read_bytes(body, &mut pos)?;
    let lit_ids_b = read_bytes(body, &mut pos)?;
    let lit_ev_ids_b = read_bytes(body, &mut pos)?;
    let lit_shas_b = read_bytes(body, &mut pos)?;
    let ls_b = read_bytes(body, &mut pos)?;
    let lspan_b = read_bytes(body, &mut pos)?;
    let bpos_b = read_bytes(body, &mut pos)?;
    let jptr_b = read_bytes(body, &mut pos)?;
    let eval_b = read_bytes(body, &mut pos)?;
    let reas_b = read_bytes(body, &mut pos)?;
    let raw_lens_b = read_bytes(body, &mut pos)?;
    let raw_concat_b = read_bytes(body, &mut pos)?;
    let fields_blob = read_bytes(body, &mut pos)?;
    if pos != body.len() || flags_col.len() != n || status_col.len() != n {
        return Err("BUNDLE_READ_ERROR: Corrupt DASAN1 Kind 1 layout".to_string());
    }

    let mut rl_pos = 0usize;
    let mut rc_pos = 0usize;
    let mut raw_strs: Vec<&str> = Vec::with_capacity(n);
    for _ in 0..n {
        let rlen = read_uvar(raw_lens_b, &mut rl_pos)? as usize;
        let end = rc_pos
            .checked_add(rlen)
            .ok_or("BUNDLE_READ_ERROR: Truncated DASAN1 raw text buffer")?;
        if end > raw_concat_b.len() {
            return Err("BUNDLE_READ_ERROR: Truncated DASAN1 raw text buffer".to_string());
        }
        let rb = &raw_concat_b[rc_pos..end];
        rc_pos = end;
        let rs = std::str::from_utf8(rb)
            .map_err(|_| "BUNDLE_READ_ERROR: Invalid UTF-8 in DASAN1 raw text".to_string())?;
        raw_strs.push(rs);
    }
    if rl_pos != raw_lens_b.len() || rc_pos != raw_concat_b.len() {
        return Err("BUNDLE_READ_ERROR: Trailing bytes in DASAN1 raw text buffer".to_string());
    }

    let fields_direct = decode_fields_columnar_direct(fields_blob, n)?;

    let seed_info = if let Some(seed_arr) = meta.get("seed").and_then(|x| x.as_array()) {
        if seed_arr.len() == 4 {
            let ex_id = seed_arr[0].as_str().ok_or("BUNDLE_READ_ERROR: bad seed")?;
            let u_key = seed_arr[1].as_str().ok_or("BUNDLE_READ_ERROR: bad seed")?;
            let f_id = seed_arr[2].as_str().ok_or("BUNDLE_READ_ERROR: bad seed")?;
            let s_idx = seed_arr[3].as_i64().ok_or("BUNDLE_READ_ERROR: bad seed")?;
            Some((ex_id, u_key, f_id, s_idx))
        } else {
            None
        }
    } else {
        None
    };

    let reasons_table = meta
        .get("reasons_table")
        .and_then(|x| x.as_array())
        .ok_or("BUNDLE_READ_ERROR: Missing reasons_table")?;
    let mut reasons_json: Vec<Vec<u8>> = Vec::with_capacity(reasons_table.len());
    for rv in reasons_table {
        reasons_json.push(canonical_json_vec(rv)?);
    }

    let eval_json: Option<Vec<Vec<u8>>> = match meta.get("eval_status_table").and_then(|x| x.as_array()) {
        Some(et) => {
            let mut v = Vec::with_capacity(et.len());
            for ev in et {
                v.push(canonical_json_vec(ev)?);
            }
            Some(v)
        }
        None => None,
    };

    // Pass 1: Fast sequential varint decode into flat per-row metadata
    struct RowMeta<'a> {
        fl: u8,
        st_str: &'static str,
        lit_id: Option<&'a str>,
        lit_ev_id: Option<&'a str>,
        lit_sha: Option<&'a [u8]>,
        ls: i64,
        le: i64,
        bs: i64,
        be: i64,
        jptr: Option<&'a str>,
        ri: u32,
        ei: u32,
    }

    let mut id_p = 0usize;
    let mut ev_p = 0usize;
    let mut sh_p = 0usize;
    let mut ls_p = 0usize;
    let mut lp_p = 0usize;
    let mut bp_p = 0usize;
    let mut jp_p = 0usize;
    let mut es_p = 0usize;
    let mut rs_p = 0usize;
    let mut prev_line = 0i64;
    let mut prev_byte = 0i64;

    let mut row_metas: Vec<RowMeta<'_>> = Vec::with_capacity(n);
    for i in 0..n {
        let fl = flags_col[i];
        let lit_id = if (fl & (1 << 0)) != 0 {
            if seed_info.is_none() {
                return Err("BUNDLE_READ_ERROR: Missing seed for derived id".to_string());
            }
            None
        } else {
            Some(read_str(lit_ids_b, &mut id_p)?)
        };
        let lit_ev_id = if (fl & (1 << 1)) != 0 {
            None
        } else {
            Some(read_str(lit_ev_ids_b, &mut ev_p)?)
        };
        let lit_sha = if (fl & (1 << 2)) != 0 {
            None
        } else {
            Some(read_bytes(lit_shas_b, &mut sh_p)?)
        };
        let st_str = code_to_status(status_col[i])?;
        let dls = read_uvar(ls_b, &mut ls_p)?;
        let ls = prev_line + zz_dec(dls);
        let span = read_uvar(lspan_b, &mut lp_p)? as i64;
        let le = ls + span;
        prev_line = ls;

        let ri = read_uvar(reas_b, &mut rs_p)? as usize;
        if ri >= reasons_json.len() {
            return Err("BUNDLE_READ_ERROR: Invalid reasons index".to_string());
        }
        let (bs, be) = if (fl & (1 << 4)) != 0 {
            let dbs = read_uvar(bpos_b, &mut bp_p)?;
            let bs = prev_byte + zz_dec(dbs);
            let blen = read_uvar(bpos_b, &mut bp_p)? as i64;
            let be = bs + blen;
            prev_byte = be;
            (bs, be)
        } else {
            (0, 0)
        };
        let jptr = if (fl & (1 << 5)) != 0 {
            Some(read_str(jptr_b, &mut jp_p)?)
        } else {
            None
        };
        let ei = if (fl & (1 << 6)) != 0 {
            let ei_u = read_uvar(eval_b, &mut es_p)? as usize;
            let et = eval_json
                .as_ref()
                .ok_or("BUNDLE_READ_ERROR: Missing eval_status_table")?;
            if ei_u >= et.len() {
                return Err("BUNDLE_READ_ERROR: Invalid eval_status index".to_string());
            }
            ei_u as u32
        } else {
            0
        };
        row_metas.push(RowMeta {
            fl,
            st_str,
            lit_id,
            lit_ev_id,
            lit_sha,
            ls,
            le,
            bs,
            be,
            jptr,
            ri: ri as u32,
            ei,
        });
    }

    // Build shared prefix for derived record IDs once
    let id_prefix: Option<Vec<u8>> = seed_info.map(|(ex_id, u_key, f_id, _)| {
        let mut pfx = Vec::with_capacity(ex_id.len() + u_key.len() + f_id.len() + 16);
        pfx.push(b'[');
        push_py_json_str(&mut pfx, ex_id);
        pfx.push(b',');
        push_py_json_str(&mut pfx, u_key);
        pfx.push(b',');
        push_py_json_str(&mut pfx, f_id);
        pfx.push(b',');
        pfx
    });
    let seed_start = seed_info.map(|s| s.3).unwrap_or(0);

    let write_row_range = |start: usize, end: usize| -> Vec<u8> {
        let mut buf = Vec::with_capacity((end - start) * 384);
        let mut ibuf = itoa::Buffer::new();
        let mut id_scratch = Vec::with_capacity(160);
        let mut derived_id_hex = [0u8; 66]; // "r-" + 64 hex
        derived_id_hex[0] = b'r';
        derived_id_hex[1] = b'-';
        let mut raw_sha_hex = [0u8; 64];
        const HEX: &[u8; 16] = b"0123456789abcdef";

        for i in start..end {
            if i > start {
                buf.push(b',');
            }
            let rm = &row_metas[i];
            let fl = rm.fl;
            let raw_s = raw_strs[i];

            // Derive record ID if needed
            let rid_bytes: &[u8] = if let Some(lit) = rm.lit_id {
                lit.as_bytes()
            } else {
                let pfx = id_prefix.as_ref().unwrap();
                id_scratch.clear();
                id_scratch.extend_from_slice(pfx);
                id_scratch.extend_from_slice(ibuf.format(seed_start + (i as i64)).as_bytes());
                id_scratch.push(b']');
                let mut h = Sha256::new();
                Digest::update(&mut h, &id_scratch);
                let dig: [u8; 32] = h.finalize().into();
                for (k, &b) in dig.iter().enumerate() {
                    derived_id_hex[2 + k * 2] = HEX[(b >> 4) as usize];
                    derived_id_hex[2 + k * 2 + 1] = HEX[(b & 0x0F) as usize];
                }
                &derived_id_hex
            };
            // SAFETY: either valid UTF-8 `&str` or pure ASCII `"r-" + hex`
            let rid_str = unsafe { std::str::from_utf8_unchecked(rid_bytes) };

            buf.push(b'{');
            if (fl & (1 << 4)) != 0 {
                buf.extend_from_slice(b"\"byte_end\":");
                buf.extend_from_slice(ibuf.format(rm.be).as_bytes());
                buf.extend_from_slice(b",\"byte_start\":");
                buf.extend_from_slice(ibuf.format(rm.bs).as_bytes());
                buf.extend_from_slice(b",\"check_status\":\"");
            } else {
                buf.extend_from_slice(b"\"check_status\":\"");
            }
            buf.extend_from_slice(rm.st_str.as_bytes());
            buf.push(b'"');

            if (fl & (1 << 6)) != 0 {
                buf.extend_from_slice(b",\"evaluation_status\":");
                buf.extend_from_slice(&eval_json.as_ref().unwrap()[rm.ei as usize]);
            }

            buf.extend_from_slice(b",\"evidence_id\":");
            if let Some(ev) = rm.lit_ev_id {
                push_py_json_str(&mut buf, ev);
            } else if rm.lit_id.is_some() {
                push_py_json_str(&mut buf, rid_str);
            } else {
                buf.push(b'"');
                buf.extend_from_slice(&derived_id_hex);
                buf.push(b'"');
            }

            buf.extend_from_slice(b",\"fields\":");
            fields_direct.write_row_json(&mut buf, i, raw_s);

            buf.extend_from_slice(b",\"id\":");
            if rm.lit_id.is_some() {
                push_py_json_str(&mut buf, rid_str);
            } else {
                buf.push(b'"');
                buf.extend_from_slice(&derived_id_hex);
                buf.push(b'"');
            }

            if let Some(jp) = rm.jptr {
                buf.extend_from_slice(b",\"json_pointer\":");
                push_py_json_str(&mut buf, jp);
            }

            buf.extend_from_slice(b",\"line_end\":");
            buf.extend_from_slice(ibuf.format(rm.le).as_bytes());
            buf.extend_from_slice(b",\"line_start\":");
            buf.extend_from_slice(ibuf.format(rm.ls).as_bytes());
            buf.extend_from_slice(b",\"raw\":");
            push_py_json_str(&mut buf, raw_s);
            buf.extend_from_slice(b",\"reasons\":");
            buf.extend_from_slice(&reasons_json[rm.ri as usize]);
            if (fl & (1 << 3)) != 0 {
                buf.extend_from_slice(b",\"redacted\":true,\"source_raw_sha256\":\"");
            } else {
                buf.extend_from_slice(b",\"redacted\":false,\"source_raw_sha256\":\"");
            }

            if let Some(hb) = rm.lit_sha {
                for &b in hb {
                    buf.push(HEX[(b >> 4) as usize]);
                    buf.push(HEX[(b & 0x0F) as usize]);
                }
            } else {
                let mut h = Sha256::new();
                Digest::update(&mut h, raw_s.as_bytes());
                let dig: [u8; 32] = h.finalize().into();
                for (k, &b) in dig.iter().enumerate() {
                    raw_sha_hex[k * 2] = HEX[(b >> 4) as usize];
                    raw_sha_hex[k * 2 + 1] = HEX[(b & 0x0F) as usize];
                }
                buf.extend_from_slice(&raw_sha_hex);
            }
            buf.extend_from_slice(b"\"}");
        }
        buf
    };

    // Pass 2: Parallel row canonical JSON serialization
    let records_json: Vec<u8> = if n == 0 {
        b"[]".to_vec()
    } else if n >= 256 {
        let chunk_sz = (n / rayon::current_num_threads().max(1)).clamp(128, 512);
        let mut ranges: Vec<(usize, usize)> = Vec::new();
        let mut s = 0usize;
        while s < n {
            let e = (s + chunk_sz).min(n);
            ranges.push((s, e));
            s = e;
        }
        let parts: Vec<Vec<u8>> = ranges
            .into_par_iter()
            .map(|(a, b)| write_row_range(a, b))
            .collect();
        let total_len: usize = 2 + parts.iter().map(|p| p.len()).sum::<usize>() + parts.len().saturating_sub(1);
        let mut out = Vec::with_capacity(total_len);
        out.push(b'[');
        for (pi, p) in parts.iter().enumerate() {
            if pi > 0 {
                out.push(b',');
            }
            out.extend_from_slice(p);
        }
        out.push(b']');
        out
    } else {
        let inner = write_row_range(0, n);
        let mut out = Vec::with_capacity(inner.len() + 2);
        out.push(b'[');
        out.extend_from_slice(&inner);
        out.push(b']');
        out
    };
    let records_bytes = records_json.len();

    let report_id_val = meta
        .get("report_id")
        .ok_or("BUNDLE_READ_ERROR: Missing report_id")?;
    let part_index_val = meta
        .get("part_index")
        .ok_or("BUNDLE_READ_ERROR: Missing part_index")?;
    let owner = report_id_val.as_str().map(|s| s.to_owned());
    let part_index = part_index_val.as_i64();

    // Canonical inner body: {"part_index":...,"records":...,"report_id":...}
    let mut body_json = Vec::with_capacity(records_bytes + 64);
    body_json.extend_from_slice(b"{\"part_index\":");
    write_canonical_json(&mut body_json, part_index_val)?;
    body_json.extend_from_slice(b",\"records\":");
    body_json.extend_from_slice(&records_json);
    body_json.extend_from_slice(b",\"report_id\":");
    write_canonical_json(&mut body_json, report_id_val)?;
    body_json.push(b'}');

    let body_sha256 = sha256_hex_bytes(&body_json);
    let mut body_id = String::with_capacity(3 + 64);
    body_id.push_str("sp-");
    body_id.push_str(&body_sha256);

    let env = meta
        .get("env")
        .and_then(|x| x.as_object())
        .ok_or("BUNDLE_READ_ERROR: Missing env")?;
    let mut sorted_keys: Vec<&str> = env.keys().map(|s| s.as_str()).collect();
    if !env.contains_key("body") {
        sorted_keys.push("body");
    }
    sorted_keys.sort_unstable();

    let mut env_json = Vec::with_capacity(512);
    let mut pkt_canon = Vec::with_capacity(body_json.len() + 512);
    env_json.push(b'{');
    pkt_canon.push(b'{');
    for (ki, &k) in sorted_keys.iter().enumerate() {
        if ki > 0 {
            env_json.push(b',');
            pkt_canon.push(b',');
        }
        push_py_json_str(&mut env_json, k);
        env_json.push(b':');
        push_py_json_str(&mut pkt_canon, k);
        pkt_canon.push(b':');
        if k == "body" {
            env_json.extend_from_slice(b"{}");
            pkt_canon.extend_from_slice(b"{\"body\":");
            pkt_canon.extend_from_slice(&body_json);
            pkt_canon.extend_from_slice(b",\"id\":\"");
            pkt_canon.extend_from_slice(body_id.as_bytes());
            pkt_canon.extend_from_slice(b"\"}");
        } else {
            let v = &env[k];
            let mut vb = Vec::with_capacity(64);
            write_canonical_json(&mut vb, v)?;
            env_json.extend_from_slice(&vb);
            pkt_canon.extend_from_slice(&vb);
        }
    }
    env_json.push(b'}');
    pkt_canon.push(b'}');

    Ok(DecodedSourcePartDirect {
        env_json,
        body_id,
        body_json,
        body_sha256,
        records_bytes,
        pkt_canon,
        owner,
        part_index,
        count: n,
    })
}

fn encode_preserved_text_part(packet: &Value, raw_len: u32) -> Result<Vec<u8>, String> {
    let obj = packet.as_object().ok_or("Not an object")?;
    let inner = obj["body"]["body"].as_object().ok_or("Missing inner body")?;
    let segments = inner["segments"].as_array().ok_or("Missing segments")?;
    let n = segments.len();

    let mut env_map = Map::new();
    for (k, v) in obj {
        if k != "body" {
            env_map.insert(k.clone(), v.clone());
        }
    }
    let s0 = segments[0].as_object().ok_or("Segment 0 not object")?;
    let start_line = s0["line_start"].as_i64().ok_or("Missing line_start")?;
    let start_byte = s0["byte_start"].as_i64().ok_or("Missing byte_start")?;
    let mut meta = Map::new();
    meta.insert("env".to_string(), Value::Object(env_map));
    meta.insert("source_id".to_string(), inner["source_id"].clone());
    meta.insert("part_index".to_string(), inner["part_index"].clone());
    meta.insert("n".to_string(), Value::Number((n as u64).into()));
    meta.insert("start_line".to_string(), Value::Number(start_line.into()));
    meta.insert("start_byte".to_string(), Value::Number(start_byte.into()));

    let texts: Vec<&str> = segments
        .iter()
        .map(|s| s.get("text").and_then(|x| x.as_str()).ok_or("Missing text"))
        .collect::<Result<Vec<_>, _>>()?;
    let text_shas: Vec<String> = if n >= 64 {
        texts
            .par_iter()
            .map(|t| sha256_hex_bytes(t.as_bytes()))
            .collect()
    } else {
        texts
            .iter()
            .map(|t| sha256_hex_bytes(t.as_bytes()))
            .collect()
    };

    let mut flags_col = vec![0u8; n];
    let mut line_counts = Vec::with_capacity(n * 2);
    let mut text_lens = Vec::with_capacity(n * 2);
    let mut src_lens_redacted = Vec::new();
    let mut src_shas_redacted = Vec::new();
    let mut escape_pos = Vec::new();
    let mut text_concat = Vec::with_capacity(n * 256);

    let mut cur_line = start_line;
    let mut cur_byte = start_byte;

    for (i, sv) in segments.iter().enumerate() {
        let seg = sv.as_object().ok_or("Segment not object")?;
        let mut fl = 0u8;
        let redacted = seg
            .get("redacted")
            .and_then(|x| x.as_bool())
            .ok_or("Missing redacted")?;
        if redacted {
            fl |= 1 << 0;
        }
        let ls = seg["line_start"].as_i64().ok_or("Missing line_start")?;
        let le = seg["line_end"].as_i64().ok_or("Missing line_end")?;
        let bs = seg["byte_start"].as_i64().ok_or("Missing byte_start")?;
        let be = seg["byte_end"].as_i64().ok_or("Missing byte_end")?;
        if ls != cur_line || bs != cur_byte {
            fl |= 1 << 1;
            push_uvarint(&mut escape_pos, zz_enc(ls - cur_line));
            push_uvarint(&mut escape_pos, zz_enc(bs - cur_byte));
        }
        let tb = texts[i].as_bytes();
        push_uvarint(&mut text_lens, tb.len() as u64);
        text_concat.extend_from_slice(tb);
        let lcnt = le - ls + 1;
        if lcnt < 0 {
            return Err("Invalid line_count".to_string());
        }
        push_uvarint(&mut line_counts, lcnt as u64);
        cur_line = le + 1;

        let src_len = be - bs;
        let ssha = seg["source_sha256"]
            .as_str()
            .ok_or("Missing source_sha256")?;
        if redacted || src_len != (tb.len() as i64) || ssha != text_shas[i] {
            fl |= 1 << 0;
            if src_len < 0 {
                return Err("Invalid src_len".to_string());
            }
            push_uvarint(&mut src_lens_redacted, src_len as u64);
            let hb = decode_hex_bytes(ssha)?;
            push_bytes_prefixed(&mut src_shas_redacted, &hb);
        }
        cur_byte = be;
        flags_col[i] = fl;
    }

    let meta_json = canonical_json_vec(&Value::Object(meta))?;
    let mut body = Vec::with_capacity(text_concat.len() + meta_json.len() + 256);
    push_bytes_prefixed(&mut body, &meta_json);
    push_bytes_prefixed(&mut body, &flags_col);
    push_bytes_prefixed(&mut body, &line_counts);
    push_bytes_prefixed(&mut body, &text_lens);
    push_bytes_prefixed(&mut body, &src_lens_redacted);
    push_bytes_prefixed(&mut body, &src_shas_redacted);
    push_bytes_prefixed(&mut body, &escape_pos);
    push_bytes_prefixed(&mut body, &text_concat);

    let comp = zlib_compress(&body, 6)?;
    Ok(pack_dasan_header(DASAN_KIND_PRESERVED_TEXT_PART, CODEC_ZLIB, raw_len, &comp))
}

fn decode_preserved_text_part_to_value(body: &[u8]) -> Result<Value, String> {
    let mut pos = 0usize;
    let meta_b = read_bytes(body, &mut pos)?;
    let meta_val = parse_strict_json(meta_b)?;
    let meta = meta_val
        .as_object()
        .ok_or("BUNDLE_READ_ERROR: DASAN1 Kind 2 meta not object")?;
    let n = meta
        .get("n")
        .and_then(|x| x.as_u64())
        .ok_or("BUNDLE_READ_ERROR: Missing n")? as usize;
    let source_id = meta
        .get("source_id")
        .and_then(|x| x.as_str())
        .ok_or("BUNDLE_READ_ERROR: Missing source_id")?;

    let flags_col = read_bytes(body, &mut pos)?;
    let lcnt_b = read_bytes(body, &mut pos)?;
    let tlen_b = read_bytes(body, &mut pos)?;
    let slen_b = read_bytes(body, &mut pos)?;
    let ssha_b = read_bytes(body, &mut pos)?;
    let epos_b = read_bytes(body, &mut pos)?;
    let text_concat = read_bytes(body, &mut pos)?;
    if pos != body.len() || flags_col.len() != n {
        return Err("BUNDLE_READ_ERROR: Corrupt DASAN1 Kind 2 layout".to_string());
    }

    let mut lc_p = 0usize;
    let mut tl_p = 0usize;
    let mut sl_p = 0usize;
    let mut ss_p = 0usize;
    let mut ep_p = 0usize;
    let mut tc_pos = 0usize;
    let mut cur_line = meta
        .get("start_line")
        .and_then(|x| x.as_i64())
        .ok_or("BUNDLE_READ_ERROR: Missing start_line")?;
    let mut cur_byte = meta
        .get("start_byte")
        .and_then(|x| x.as_i64())
        .ok_or("BUNDLE_READ_ERROR: Missing start_byte")?;

    struct SegRaw<'a> {
        line_start: i64,
        line_end: i64,
        byte_start: i64,
        byte_end: i64,
        redacted: bool,
        src_sha_opt: Option<String>,
        text_bytes: &'a [u8],
    }

    let mut seg_raws: Vec<SegRaw<'_>> = Vec::with_capacity(n);
    for i in 0..n {
        let fl = flags_col[i];
        if (fl & (1 << 1)) != 0 {
            let dl = read_uvar(epos_b, &mut ep_p)?;
            let db = read_uvar(epos_b, &mut ep_p)?;
            cur_line += zz_dec(dl);
            cur_byte += zz_dec(db);
        }
        let lcnt = read_uvar(lcnt_b, &mut lc_p)? as i64;
        let tlen = read_uvar(tlen_b, &mut tl_p)? as usize;
        let end_tc = tc_pos
            .checked_add(tlen)
            .ok_or("BUNDLE_READ_ERROR: Truncated DASAN1 preserved text buffer")?;
        if end_tc > text_concat.len() {
            return Err("BUNDLE_READ_ERROR: Truncated DASAN1 preserved text buffer".to_string());
        }
        let tb = &text_concat[tc_pos..end_tc];
        tc_pos = end_tc;
        let redacted = (fl & (1 << 0)) != 0;
        let (src_len, src_sha_opt) = if redacted {
            let sl = read_uvar(slen_b, &mut sl_p)? as i64;
            let sraw = read_bytes(ssha_b, &mut ss_p)?;
            (sl, Some(encode_hex_lower(sraw)))
        } else {
            (tlen as i64, None)
        };
        let line_start = cur_line;
        let line_end = cur_line + lcnt - 1;
        let byte_start = cur_byte;
        let byte_end = cur_byte + src_len;
        cur_line = line_end + 1;
        cur_byte = byte_end;
        seg_raws.push(SegRaw {
            line_start,
            line_end,
            byte_start,
            byte_end,
            redacted,
            src_sha_opt,
            text_bytes: tb,
        });
    }
    if tc_pos != text_concat.len() {
        return Err("BUNDLE_READ_ERROR: Trailing bytes in DASAN1 preserved text buffer".to_string());
    }

    let build_one = |sr: &SegRaw<'_>| -> Result<Value, String> {
        let text_str = std::str::from_utf8(sr.text_bytes)
            .map_err(|_| "BUNDLE_READ_ERROR: Invalid UTF-8 in preserved text".to_string())?;
        let text_sha = sha256_hex_bytes(sr.text_bytes);
        let src_sha = sr.src_sha_opt.clone().unwrap_or_else(|| text_sha.clone());
        let mut sv = Map::new();
        sv.insert("source_id".to_string(), Value::String(source_id.to_owned()));
        sv.insert("line_start".to_string(), Value::Number(sr.line_start.into()));
        sv.insert("line_end".to_string(), Value::Number(sr.line_end.into()));
        sv.insert("byte_start".to_string(), Value::Number(sr.byte_start.into()));
        sv.insert("byte_end".to_string(), Value::Number(sr.byte_end.into()));
        sv.insert("source_sha256".to_string(), Value::String(src_sha));
        sv.insert("text".to_string(), Value::String(text_str.to_owned()));
        sv.insert("text_sha256".to_string(), Value::String(text_sha));
        sv.insert("redacted".to_string(), Value::Bool(sr.redacted));
        let sv_canon = canonical_json_vec(&Value::Object(sv.clone()))?;
        let pe_id = sha256_hex_prefixed(&sv_canon, "pe-");
        sv.insert("id".to_string(), Value::String(pe_id));
        Ok(Value::Object(sv))
    };

    let segments: Vec<Value> = if n >= 32 {
        seg_raws
            .par_iter()
            .map(build_one)
            .collect::<Result<Vec<_>, _>>()?
    } else {
        seg_raws
            .iter()
            .map(build_one)
            .collect::<Result<Vec<_>, _>>()?
    };

    let mut inner = Map::new();
    inner.insert("kind".to_string(), Value::String("preserved-text-v1".to_string()));
    inner.insert("source_id".to_string(), Value::String(source_id.to_owned()));
    inner.insert(
        "part_index".to_string(),
        meta.get("part_index")
            .ok_or("BUNDLE_READ_ERROR: Missing part_index")?
            .clone(),
    );
    inner.insert("segments".to_string(), Value::Array(segments));
    let inner_val = Value::Object(inner);
    let inner_canon = canonical_json_vec(&inner_val)?;
    let sp_id = sha256_hex_prefixed(&inner_canon, "sp-");

    let mut outer_body = Map::new();
    outer_body.insert("id".to_string(), Value::String(sp_id));
    outer_body.insert("body".to_string(), inner_val);

    let env = meta
        .get("env")
        .and_then(|x| x.as_object())
        .ok_or("BUNDLE_READ_ERROR: Missing env")?;
    let mut pkt = env.clone();
    pkt.insert("body".to_string(), Value::Object(outer_body));
    Ok(Value::Object(pkt))
}

fn encode_evidence_page(
    value: &Value,
    raw_len: u32,
    run_id: Option<&str>,
) -> Result<Vec<u8>, String> {
    let items = value
        .as_object()
        .and_then(|m| m.get("records"))
        .and_then(|x| x.as_array())
        .ok_or("Missing records")?;
    let n = items.len();
    let p0 = items[0]["payload"].as_object().ok_or("Missing payload")?;
    let unit_id = p0["review_unit_id"].as_str().ok_or("Missing review_unit_id")?;
    let file_id = p0["file_id"].as_str().ok_or("Missing file_id")?;
    let item_id = p0["item_id"].as_str().ok_or("Missing item_id")?;
    let rule_ver = p0["rule_version"].as_str().ok_or("Missing rule_version")?;
    let first_idx = p0["record_index"].as_i64().ok_or("Missing record_index")?;

    let mut meta = Map::new();
    meta.insert("n".to_string(), Value::Number((n as u64).into()));
    meta.insert("first_index".to_string(), Value::Number(first_idx.into()));
    meta.insert("unit_id".to_string(), Value::String(unit_id.to_owned()));
    meta.insert("file_id".to_string(), Value::String(file_id.to_owned()));
    meta.insert("item_id".to_string(), Value::String(item_id.to_owned()));
    meta.insert("rule_version".to_string(), Value::String(rule_ver.to_owned()));
    let derived_ids = if let Some(rid_s) = run_id {
        meta.insert("run_id".to_string(), Value::String(rid_s.to_owned()));
        Some(derive_record_ids_range_par(rid_s, unit_id, file_id, first_idx, n))
    } else {
        None
    };

    const KNOWN_KEYS: &[&str] = &[
        "record_id",
        "record_index",
        "file_id",
        "fields",
        "check_status",
        "reasons",
        "review_unit_id",
        "item_id",
        "rule_version",
        "finding_group_id",
        "line_start",
        "line_end",
        "byte_start",
        "byte_end",
        "json_pointer",
        "evaluation_status",
    ];

    let mut flags_col = vec![0u8; n];
    let mut status_col = vec![0u8; n];
    let mut lit_ids = Vec::new();
    let mut line_start_buf = Vec::with_capacity(n * 2);
    let mut line_span_buf = Vec::with_capacity(n);
    let mut byte_pos_buf = Vec::new();
    let mut jptr_buf = Vec::new();
    let mut eval_dict: FxHashMap<&str, usize> = FxHashMap::default();
    let mut eval_list: Vec<Value> = Vec::new();
    let mut eval_idx = Vec::new();
    let mut fg_buf = Vec::new();
    let mut extra_buf = Vec::new();
    let mut reasons_dict: FxHashMap<Vec<String>, usize> = FxHashMap::default();
    let mut reasons_list: Vec<Value> = Vec::new();
    let mut reasons_idx = Vec::with_capacity(n);
    let mut raw_lens = Vec::with_capacity(n * 2);
    let mut raw_concat = Vec::with_capacity(n * 64);
    let mut raw_strs: Vec<&str> = Vec::with_capacity(n);
    let mut fields_list: Vec<&Map<String, Value>> = Vec::with_capacity(n);

    let mut prev_line = 0i64;
    let mut prev_byte = 0i64;
    let mut tmp_id_buf = Vec::with_capacity(128);

    for (i, item_v) in items.iter().enumerate() {
        let item = item_v.as_object().ok_or("Item not object")?;
        let p = item["payload"].as_object().ok_or("Missing payload")?;
        let mut fl = 0u8;
        let rec_idx = first_idx + (i as i64);
        let p_rec_id = p["record_id"].as_str().ok_or("Missing record_id")?;
        let p_uid = p["review_unit_id"].as_str().ok_or("Missing review_unit_id")?;
        let p_fid = p["file_id"].as_str().ok_or("Missing file_id")?;
        let p_iid = p["item_id"].as_str().ok_or("Missing item_id")?;
        let p_rver = p["rule_version"].as_str().ok_or("Missing rule_version")?;
        let p_ridx = p["record_index"].as_i64().ok_or("Missing record_index")?;

        if let Some(run_s) = run_id {
            let expected_rid = if p_uid == unit_id && p_fid == file_id {
                derived_ids.as_ref().unwrap()[i].as_str()
            } else {
                tmp_id_buf.clear();
                ""
            };
            let matched = if !expected_rid.is_empty() {
                p_rec_id == expected_rid
            } else {
                p_rec_id == derive_record_id_one(run_s, p_uid, p_fid, rec_idx, &mut tmp_id_buf)
            };
            if matched {
                fl |= 1 << 0;
            } else {
                write_str(&mut lit_ids, p_rec_id);
            }
        } else {
            write_str(&mut lit_ids, p_rec_id);
        }

        let raw_s = item["raw"].as_str().ok_or("Missing raw")?;
        raw_strs.push(raw_s);
        push_uvarint(&mut raw_lens, raw_s.len() as u64);
        raw_concat.extend_from_slice(raw_s.as_bytes());

        status_col[i] = status_to_code(
            p["check_status"]
                .as_str()
                .ok_or("Missing check_status")?,
        )?;
        let ls = p["line_start"].as_i64().ok_or("Missing line_start")?;
        let le = p["line_end"].as_i64().ok_or("Missing line_end")?;
        if le < ls {
            return Err("Invalid line span".to_string());
        }
        push_uvarint(&mut line_start_buf, zz_enc(ls - prev_line));
        push_uvarint(&mut line_span_buf, (le - ls) as u64);
        prev_line = ls;

        if p.contains_key("byte_start") || p.contains_key("byte_end") {
            fl |= 1 << 1;
            let bs = p["byte_start"].as_i64().ok_or("Missing byte_start")?;
            let be = p["byte_end"].as_i64().ok_or("Missing byte_end")?;
            if be < bs {
                return Err("Invalid byte span".to_string());
            }
            push_uvarint(&mut byte_pos_buf, zz_enc(bs - prev_byte));
            push_uvarint(&mut byte_pos_buf, (be - bs) as u64);
            prev_byte = be;
        }
        if let Some(jp) = p.get("json_pointer") {
            fl |= 1 << 2;
            write_str(&mut jptr_buf, jp.as_str().ok_or("json_pointer not str")?);
        }
        if let Some(esv) = p.get("evaluation_status") {
            fl |= 1 << 3;
            let es = esv.as_str().ok_or("evaluation_status not str")?;
            let ei = if let Some(&ex) = eval_dict.get(es) {
                ex
            } else {
                let id = eval_list.len();
                eval_dict.insert(es, id);
                eval_list.push(Value::String(es.to_owned()));
                id
            };
            push_uvarint(&mut eval_idx, ei as u64);
        }
        if let Some(fg) = p.get("finding_group_id") {
            if !fg.is_null() {
                fl |= 1 << 4;
                if let Some(s) = fg.as_str() {
                    write_str(&mut fg_buf, s);
                } else {
                    write_str(&mut fg_buf, &fg.to_string());
                }
            }
        }

        let mut extras = Map::new();
        for (k, v) in p {
            if !KNOWN_KEYS.contains(&k.as_str()) {
                extras.insert(k.clone(), v.clone());
            }
        }
        if p_uid != unit_id
            || p_fid != file_id
            || p_iid != item_id
            || p_rver != rule_ver
            || p_ridx != rec_idx
        {
            extras.insert("review_unit_id".to_string(), Value::String(p_uid.to_owned()));
            extras.insert("file_id".to_string(), Value::String(p_fid.to_owned()));
            extras.insert("item_id".to_string(), Value::String(p_iid.to_owned()));
            extras.insert("rule_version".to_string(), Value::String(p_rver.to_owned()));
            extras.insert("record_index".to_string(), Value::Number(p_ridx.into()));
        }
        if !extras.is_empty() {
            fl |= 1 << 5;
            let eb = canonical_json_vec(&Value::Object(extras))?;
            push_bytes_prefixed(&mut extra_buf, &eb);
        }

        let r_arr = p["reasons"].as_array().ok_or("Missing reasons")?;
        let mut r_key = Vec::with_capacity(r_arr.len());
        for rv in r_arr {
            r_key.push(rv.as_str().ok_or("reason not str")?.to_owned());
        }
        let ri = if let Some(&ex) = reasons_dict.get(&r_key) {
            ex
        } else {
            let id = reasons_list.len();
            reasons_list.push(Value::Array(
                r_key.iter().map(|s| Value::String(s.clone())).collect(),
            ));
            reasons_dict.insert(r_key, id);
            id
        };
        push_uvarint(&mut reasons_idx, ri as u64);

        flags_col[i] = fl;
        fields_list.push(p["fields"].as_object().ok_or("Missing fields")?);
    }

    meta.insert("reasons_table".to_string(), Value::Array(reasons_list));
    if !eval_list.is_empty() {
        meta.insert("eval_status_table".to_string(), Value::Array(eval_list));
    }

    let fields_blob = encode_fields_columnar(&fields_list, &raw_strs)?;
    let meta_json = canonical_json_vec(&Value::Object(meta))?;

    let mut body = Vec::with_capacity(raw_concat.len() + fields_blob.len() + meta_json.len() + 256);
    push_bytes_prefixed(&mut body, &meta_json);
    push_bytes_prefixed(&mut body, &flags_col);
    push_bytes_prefixed(&mut body, &status_col);
    push_bytes_prefixed(&mut body, &lit_ids);
    push_bytes_prefixed(&mut body, &line_start_buf);
    push_bytes_prefixed(&mut body, &line_span_buf);
    push_bytes_prefixed(&mut body, &byte_pos_buf);
    push_bytes_prefixed(&mut body, &jptr_buf);
    push_bytes_prefixed(&mut body, &eval_idx);
    push_bytes_prefixed(&mut body, &fg_buf);
    push_bytes_prefixed(&mut body, &extra_buf);
    push_bytes_prefixed(&mut body, &reasons_idx);
    push_bytes_prefixed(&mut body, &raw_lens);
    push_bytes_prefixed(&mut body, &raw_concat);
    push_bytes_prefixed(&mut body, &fields_blob);

    let comp = zlib_compress(&body, 6)?;
    Ok(pack_dasan_header(DASAN_KIND_EVIDENCE_PAGE, CODEC_ZLIB, raw_len, &comp))
}

fn decode_evidence_page_to_value(body: &[u8]) -> Result<Value, String> {
    let mut pos = 0usize;
    let meta_b = read_bytes(body, &mut pos)?;
    let meta_val = parse_strict_json(meta_b)?;
    let meta = meta_val
        .as_object()
        .ok_or("BUNDLE_READ_ERROR: DASAN1 Kind 3 meta not object")?;
    let n = meta
        .get("n")
        .and_then(|x| x.as_u64())
        .ok_or("BUNDLE_READ_ERROR: Missing n")? as usize;
    let first_idx = meta
        .get("first_index")
        .and_then(|x| x.as_i64())
        .ok_or("BUNDLE_READ_ERROR: Missing first_index")?;
    let unit_id = meta
        .get("unit_id")
        .and_then(|x| x.as_str())
        .ok_or("BUNDLE_READ_ERROR: Missing unit_id")?;
    let file_id = meta
        .get("file_id")
        .and_then(|x| x.as_str())
        .ok_or("BUNDLE_READ_ERROR: Missing file_id")?;
    let item_id = meta
        .get("item_id")
        .and_then(|x| x.as_str())
        .ok_or("BUNDLE_READ_ERROR: Missing item_id")?;
    let rule_ver = meta
        .get("rule_version")
        .and_then(|x| x.as_str())
        .ok_or("BUNDLE_READ_ERROR: Missing rule_version")?;
    let run_id = meta.get("run_id").and_then(|x| x.as_str());

    let flags_col = read_bytes(body, &mut pos)?;
    let status_col = read_bytes(body, &mut pos)?;
    let lit_ids_b = read_bytes(body, &mut pos)?;
    let ls_b = read_bytes(body, &mut pos)?;
    let lspan_b = read_bytes(body, &mut pos)?;
    let bpos_b = read_bytes(body, &mut pos)?;
    let jptr_b = read_bytes(body, &mut pos)?;
    let eval_b = read_bytes(body, &mut pos)?;
    let fg_b = read_bytes(body, &mut pos)?;
    let extra_b = read_bytes(body, &mut pos)?;
    let reas_b = read_bytes(body, &mut pos)?;
    let raw_lens_b = read_bytes(body, &mut pos)?;
    let raw_concat_b = read_bytes(body, &mut pos)?;
    let fields_blob = read_bytes(body, &mut pos)?;
    if pos != body.len() || flags_col.len() != n || status_col.len() != n {
        return Err("BUNDLE_READ_ERROR: Corrupt DASAN1 Kind 3 layout".to_string());
    }

    let mut rl_p = 0usize;
    let mut rc_pos = 0usize;
    let mut raw_list: Vec<String> = Vec::with_capacity(n);
    for _ in 0..n {
        let rlen = read_uvar(raw_lens_b, &mut rl_p)? as usize;
        let end = rc_pos
            .checked_add(rlen)
            .ok_or("BUNDLE_READ_ERROR: Truncated DASAN1 page raw buffer")?;
        if end > raw_concat_b.len() {
            return Err("BUNDLE_READ_ERROR: Truncated DASAN1 page raw buffer".to_string());
        }
        let rs = std::str::from_utf8(&raw_concat_b[rc_pos..end])
            .map_err(|_| "BUNDLE_READ_ERROR: Invalid UTF-8 in DASAN1 page raw".to_string())?;
        raw_list.push(rs.to_owned());
        rc_pos = end;
    }
    if rl_p != raw_lens_b.len() || rc_pos != raw_concat_b.len() {
        return Err("BUNDLE_READ_ERROR: Trailing bytes in DASAN1 page raw buffer".to_string());
    }

    let fields_list = decode_fields_columnar(fields_blob, &raw_list)?;
    let derived_ids = run_id.map(|r| derive_record_ids_range_par(r, unit_id, file_id, first_idx, n));

    let reasons_table = meta
        .get("reasons_table")
        .and_then(|x| x.as_array())
        .ok_or("BUNDLE_READ_ERROR: Missing reasons_table")?;
    let eval_table = meta.get("eval_status_table").and_then(|x| x.as_array());

    let mut id_p = 0usize;
    let mut ls_p = 0usize;
    let mut lp_p = 0usize;
    let mut bp_p = 0usize;
    let mut jp_p = 0usize;
    let mut es_p = 0usize;
    let mut fg_p = 0usize;
    let mut ex_p = 0usize;
    let mut rs_p = 0usize;
    let mut prev_line = 0i64;
    let mut prev_byte = 0i64;
    let mut tmp_id_buf = Vec::with_capacity(128);

    let mut records: Vec<Value> = Vec::with_capacity(n);
    for (i, (raw_str, fields_map)) in raw_list.into_iter().zip(fields_list.into_iter()).enumerate()
    {
        let fl = flags_col[i];
        let rec_idx = first_idx + (i as i64);
        let extras: Map<String, Value> = if (fl & (1 << 5)) != 0 {
            let eb = read_bytes(extra_b, &mut ex_p)?;
            let ev = parse_strict_json(eb)?;
            match ev {
                Value::Object(m) => m,
                _ => return Err("BUNDLE_READ_ERROR: Invalid DASAN1 extras".to_string()),
            }
        } else {
            Map::new()
        };

        let u_id = extras
            .get("review_unit_id")
            .and_then(|x| x.as_str())
            .unwrap_or(unit_id);
        let f_id = extras
            .get("file_id")
            .and_then(|x| x.as_str())
            .unwrap_or(file_id);
        let r_idx = extras
            .get("record_index")
            .and_then(|x| x.as_i64())
            .unwrap_or(rec_idx);

        let rid = if (fl & (1 << 0)) != 0 {
            let run_s =
                run_id.ok_or("BUNDLE_READ_ERROR: Missing run_id for derived evidence record_id")?;
            if u_id == unit_id && f_id == file_id && r_idx == rec_idx {
                derived_ids.as_ref().unwrap()[i].clone()
            } else {
                derive_record_id_one(run_s, u_id, f_id, r_idx, &mut tmp_id_buf)
            }
        } else {
            read_str(lit_ids_b, &mut id_p)?.to_owned()
        };

        let st_str = code_to_status(status_col[i])?;
        let dls = read_uvar(ls_b, &mut ls_p)?;
        let ls = prev_line + zz_dec(dls);
        let span = read_uvar(lspan_b, &mut lp_p)? as i64;
        let le = ls + span;
        prev_line = ls;

        let ri = read_uvar(reas_b, &mut rs_p)? as usize;
        if ri >= reasons_table.len() {
            return Err("BUNDLE_READ_ERROR: Invalid reasons index".to_string());
        }
        let fg_val = if (fl & (1 << 4)) != 0 {
            Value::String(read_str(fg_b, &mut fg_p)?.to_owned())
        } else {
            Value::Null
        };

        let mut payload = Map::new();
        payload.insert("record_id".to_string(), Value::String(rid));
        payload.insert("record_index".to_string(), Value::Number(r_idx.into()));
        payload.insert("file_id".to_string(), Value::String(f_id.to_owned()));
        payload.insert("line_start".to_string(), Value::Number(ls.into()));
        payload.insert("line_end".to_string(), Value::Number(le.into()));
        payload.insert("fields".to_string(), Value::Object(fields_map));
        payload.insert("check_status".to_string(), Value::String(st_str.to_string()));
        payload.insert("reasons".to_string(), reasons_table[ri].clone());
        payload.insert("review_unit_id".to_string(), Value::String(u_id.to_owned()));
        payload.insert(
            "item_id".to_string(),
            extras
                .get("item_id")
                .cloned()
                .unwrap_or_else(|| Value::String(item_id.to_owned())),
        );
        payload.insert(
            "rule_version".to_string(),
            extras
                .get("rule_version")
                .cloned()
                .unwrap_or_else(|| Value::String(rule_ver.to_owned())),
        );
        payload.insert("finding_group_id".to_string(), fg_val);

        if (fl & (1 << 1)) != 0 {
            let dbs = read_uvar(bpos_b, &mut bp_p)?;
            let bs = prev_byte + zz_dec(dbs);
            let blen = read_uvar(bpos_b, &mut bp_p)? as i64;
            let be = bs + blen;
            prev_byte = be;
            payload.insert("byte_start".to_string(), Value::Number(bs.into()));
            payload.insert("byte_end".to_string(), Value::Number(be.into()));
        }
        if (fl & (1 << 2)) != 0 {
            payload.insert(
                "json_pointer".to_string(),
                Value::String(read_str(jptr_b, &mut jp_p)?.to_owned()),
            );
        }
        if (fl & (1 << 3)) != 0 {
            let ei = read_uvar(eval_b, &mut es_p)? as usize;
            let et = eval_table.ok_or("BUNDLE_READ_ERROR: Missing eval_status_table")?;
            if ei >= et.len() {
                return Err("BUNDLE_READ_ERROR: Invalid eval_status index".to_string());
            }
            payload.insert("evaluation_status".to_string(), et[ei].clone());
        }
        for (k, v) in extras {
            payload.entry(k).or_insert(v);
        }

        let mut item = Map::new();
        item.insert("payload".to_string(), Value::Object(payload));
        item.insert("raw".to_string(), Value::String(raw_str));
        records.push(Value::Object(item));
    }

    let mut out = Map::new();
    out.insert("records".to_string(), Value::Array(records));
    Ok(Value::Object(out))
}

fn decompress_dasan_body(codec: u8, payload: &[u8], body_limit: usize) -> Result<Vec<u8>, String> {
    match codec {
        CODEC_ZLIB => zlib_decompress_bounded_strict(payload, body_limit)
            .map_err(|e| format!("BUNDLE_READ_ERROR: {e}")),
        CODEC_LZMA => xz_decompress_bounded(payload, body_limit)
            .map_err(|e| format!("BUNDLE_READ_ERROR: {e}")),
        _ => Err("BUNDLE_READ_ERROR: Unsupported compression codec".to_string()),
    }
}

fn decode_dasan_to_canonical_fast(data: &[u8], max_bytes: usize) -> Result<Vec<u8>, String> {
    if data.len() < DASAN_HEADER_SIZE || &data[..8] != DASAN_MAGIC {
        return Err("BUNDLE_READ_ERROR: Invalid DASAN1 header".to_string());
    }
    let version = data[8];
    let kind = data[9];
    let codec = data[10];
    let reserved = data[11];
    let declared_len = u32::from_le_bytes([data[12], data[13], data[14], data[15]]) as usize;
    if version != DASAN_VERSION || reserved != 0 {
        return Err("BUNDLE_READ_ERROR: Unsupported DASAN1 format version".to_string());
    }
    if declared_len == 0 || declared_len > max_bytes {
        return Err("SIZE_LIMIT: Declared DASAN1 expansion size exceeds limit".to_string());
    }
    if kind == DASAN_KIND_SOURCE_PART_RECORDS {
        let body_limit = (max_bytes.saturating_mul(2).saturating_add(1_048_576)).min(128 * 1024 * 1024);
        let raw_body = decompress_dasan_body(codec, &data[DASAN_HEADER_SIZE..], body_limit)?;
        let dec = decode_source_part_records_direct(&raw_body)?;
        if dec.pkt_canon.len() != declared_len {
            return Err("INTEGRITY_ERROR: Expanded DASAN1 logical payload size mismatch".to_string());
        }
        return Ok(dec.pkt_canon);
    }
    decode_dasan_to_value_and_canonical(data, max_bytes).map(|(_, c)| c)
}

fn decode_dasan_to_value_and_canonical(
    data: &[u8],
    max_bytes: usize,
) -> Result<(Value, Vec<u8>), String> {
    if data.len() < DASAN_HEADER_SIZE || &data[..8] != DASAN_MAGIC {
        return Err("BUNDLE_READ_ERROR: Invalid DASAN1 header".to_string());
    }
    let version = data[8];
    let kind = data[9];
    let codec = data[10];
    let reserved = data[11];
    let declared_len = u32::from_le_bytes([data[12], data[13], data[14], data[15]]) as usize;
    if version != DASAN_VERSION || reserved != 0 {
        return Err("BUNDLE_READ_ERROR: Unsupported DASAN1 format version".to_string());
    }
    if declared_len == 0 || declared_len > max_bytes {
        return Err("SIZE_LIMIT: Declared DASAN1 expansion size exceeds limit".to_string());
    }
    let body_limit = (max_bytes.saturating_mul(2).saturating_add(1_048_576)).min(128 * 1024 * 1024);
    let raw_body = decompress_dasan_body(codec, &data[DASAN_HEADER_SIZE..], body_limit)?;

    if kind == DASAN_KIND_GENERIC_LZMA {
        if raw_body.len() != declared_len {
            return Err("INTEGRITY_ERROR: Expanded DASAN1 payload size mismatch".to_string());
        }
        let val = parse_strict_json(&raw_body)?;
        if !val.is_object() {
            return Err("INVALID_JSON: Expected JSON object".to_string());
        }
        let canon = canonical_json_vec(&val)?;
        return Ok((val, canon));
    }

    let val = match kind {
        DASAN_KIND_SOURCE_PART_RECORDS => decode_source_part_records_to_value(&raw_body)?,
        DASAN_KIND_PRESERVED_TEXT_PART => decode_preserved_text_part_to_value(&raw_body)?,
        DASAN_KIND_EVIDENCE_PAGE => decode_evidence_page_to_value(&raw_body)?,
        _ => return Err("BUNDLE_READ_ERROR: Unknown DASAN1 payload kind".to_string()),
    };
    if !val.is_object() {
        return Err("INVALID_JSON: Expected JSON object".to_string());
    }
    let canon = canonical_json_vec(&val)?;
    if canon.len() != declared_len {
        return Err("INTEGRITY_ERROR: Expanded DASAN1 logical payload size mismatch".to_string());
    }
    Ok((val, canon))
}

// ---------------------------------------------------------------------------
// 6. Fail-Closed `SecretGuard` SIMD-Fast ASCII Pre-Screen
// ---------------------------------------------------------------------------

const PUBLIC_GUARD_TRIGGERS_LOWER: &[&[u8]] = &[
    b"password",
    b"passwd",
    b"pwd",
    b"secret",
    b"token",
    b"api_key",
    b"api-key",
    b"apikey",
    b"authorization",
    b"private_key",
    b"private-key",
    b"privatekey",
    b"private key",
    b"bearer",
    b"basic",
    b"postgres",
    b"hex:",
    b"raw_omitted_chars",
];

/// Returns `true` ONLY when `json_bytes` is mathematically guaranteed to pass `SecretGuard.ensure_public_json`:
/// - 100% pure ASCII bytes (`< 0x80`) and zero `\u` JSON Unicode escapes
/// - Zero occurrences of any known secret (falling back if any known secret has non-ASCII or JSON-escapable chars)
/// - Zero case-insensitive occurrences of any `SECRET_KEY` / `PATTERNS` / `PRIVATE_KEY` / `hex:` / `raw_omitted_chars` trigger.
/// Returns `false` whenever anything potentially sensitive or non-ASCII appears so the caller runs exact Python regex verification.
pub(crate) fn is_json_bytes_guaranteed_public(json_bytes: &[u8], known_secrets: &[String]) -> bool {
    // 1. Check pure ASCII (fast slice scan)
    if json_bytes.iter().any(|&b| b >= 0x80) {
        return false;
    }
    // 2. Reject any JSON `\u` escape so Unicode/hidden trigger chars go to Python
    if memmem::find(json_bytes, b"\\u").is_some() {
        return false;
    }
    // 3. Check known secrets
    for sec in known_secrets {
        if sec.is_empty() {
            continue;
        }
        let sb = sec.as_bytes();
        // If secret contains non-ASCII or JSON-escapable bytes, defer to exact Python check
        if sb.iter().any(|&b| b >= 0x80 || b < 0x20 || b == b'"' || b == b'\\') {
            return false;
        }
        if memmem::find(json_bytes, sb).is_some() {
            return false;
        }
    }
    // 4. Lowercase ASCII copy once and check all triggers with SIMD memmem
    let lowered: Vec<u8> = json_bytes.iter().map(|b| b.to_ascii_lowercase()).collect();
    for &trig in PUBLIC_GUARD_TRIGGERS_LOWER {
        if memmem::find(&lowered, trig).is_some() {
            return false;
        }
    }
    true
}

// ---------------------------------------------------------------------------
// 7. PyO3 Exports
// ---------------------------------------------------------------------------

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
            if owned.is_empty() || owned.len() > max_bytes || declared_size == 0 || declared_size > max_bytes {
                return Err("SIZE_LIMIT: Invalid compressed or declared size".to_string());
            }
            // Ultra-fast zero-Value direct path for DASAN1 Kind 1 (`SOURCE_PART` records)
            if owned.len() >= DASAN_HEADER_SIZE
                && &owned[..8] == DASAN_MAGIC
                && owned[8] == DASAN_VERSION
                && owned[9] == DASAN_KIND_SOURCE_PART_RECORDS
                && owned[11] == 0
            {
                let header_decl = u32::from_le_bytes([owned[12], owned[13], owned[14], owned[15]]) as usize;
                if header_decl == 0 || header_decl > declared_size {
                    return Err("SIZE_LIMIT: Declared DASAN1 expansion size exceeds limit".to_string());
                }
                let body_limit = (declared_size.saturating_mul(2).saturating_add(1_048_576)).min(128 * 1024 * 1024);
                let raw_body = decompress_dasan_body(owned[10], &owned[DASAN_HEADER_SIZE..], body_limit)?;
                let dec = decode_source_part_records_direct(&raw_body)?;
                if dec.pkt_canon.len() != header_decl || dec.pkt_canon.len() != declared_size {
                    return Err("INTEGRITY_ERROR: Expanded payload size mismatch".to_string());
                }
                let owner_s = dec.owner.ok_or("SHARED_SOURCE_CORRUPT: report_id must be str")?;
                let part_idx = dec.part_index.ok_or("SHARED_SOURCE_CORRUPT: part_index must be int")?;
                let packet_sha256 = sha256_hex_bytes(&dec.pkt_canon);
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
            let (pkt_val, pkt_canon) = if owned.len() >= DASAN_HEADER_SIZE && &owned[..8] == DASAN_MAGIC {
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
            if outer_body.len() != 2 || !outer_body.contains_key("id") || !outer_body.contains_key("body") {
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

            // Build envelope JSON with `"body": {}` for O(1) Python validate_packet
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

            // Canonical inner body JSON + optional `records` exact byte length
            let (body_json, records_bytes, is_preserved, owner, part_index, count) = if inner_obj.len() == 3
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
                (raw, Some(recs_json.len()), false, owner_s, part_idx, recs_arr.len())
            } else {
                let raw = canonical_json_vec(inner_val)?;
                let is_pt = inner_obj.get("kind").and_then(|x| x.as_str()) == Some("preserved-text-v1");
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

            let body_sha256 = sha256_hex_bytes(&body_json);
            let packet_sha256 = sha256_hex_bytes(&pkt_canon);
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
