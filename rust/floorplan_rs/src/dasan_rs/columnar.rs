use rustc_hash::{FxHashMap, FxHashSet};
use serde_json::{Map, Value};

use crate::util::{
    decode_front_coded_uvar, encode_front_coded_uvar, push_bytes_prefixed, push_py_json_str,
    push_uvarint, read_bytes_prefixed, read_str_prefixed, read_uvarint,
};

use super::canon_json::{parse_strict_json, write_canonical_json};
use super::{FRONT_CODED_FIELD_KEYS, FTAG_JSON, FTAG_MSG_EQ_RAW, FTAG_STR_DICT, FTAG_STR_FRONT};

#[inline]
pub(super) fn read_dasan_uvar(data: &[u8], pos: &mut usize) -> Result<u64, String> {
    read_uvarint(data, pos).map_err(|e| format!("BUNDLE_READ_ERROR: {e}"))
}

#[inline]
pub(super) fn read_dasan_bytes<'a>(data: &'a [u8], pos: &mut usize) -> Result<&'a [u8], String> {
    read_bytes_prefixed(data, pos).map_err(|e| format!("BUNDLE_READ_ERROR: {e}"))
}

#[inline]
pub(super) fn read_dasan_str<'a>(data: &'a [u8], pos: &mut usize) -> Result<&'a str, String> {
    read_str_prefixed(data, pos).map_err(|e| format!("BUNDLE_READ_ERROR: {e} in DASAN1"))
}

#[inline]
pub(super) fn write_dasan_str(out: &mut Vec<u8>, s: &str) {
    push_bytes_prefixed(out, s.as_bytes());
}

#[inline]
fn decode_dasan_front_coded(data: &[u8], count: usize) -> Result<Vec<String>, String> {
    decode_front_coded_uvar(data, count).map_err(|e| format!("BUNDLE_READ_ERROR: {e}"))
}

pub(super) fn encode_fields_columnar(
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
        write_dasan_str(&mut out, k);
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
                    write_dasan_str(&mut out, s);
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

pub(super) fn decode_fields_columnar(
    data: &[u8],
    raw_list: &[String],
) -> Result<Vec<Map<String, Value>>, String> {
    let mut pos = 0usize;
    let n = raw_list.len();
    let n_keys = read_dasan_uvar(data, &mut pos)? as usize;
    let mut keys: Vec<String> = Vec::with_capacity(n_keys);
    for _ in 0..n_keys {
        keys.push(read_dasan_str(data, &mut pos)?.to_owned());
    }
    let n_schemas = read_dasan_uvar(data, &mut pos)? as usize;
    let mut schemas: Vec<Vec<usize>> = Vec::with_capacity(n_schemas);
    for _ in 0..n_schemas {
        let slen = read_dasan_uvar(data, &mut pos)? as usize;
        let mut kt = Vec::with_capacity(slen);
        for _ in 0..slen {
            let ki = read_dasan_uvar(data, &mut pos)? as usize;
            if ki >= n_keys {
                return Err("BUNDLE_READ_ERROR: Invalid DASAN1 field key index".to_string());
            }
            kt.push(ki);
        }
        schemas.push(kt);
    }

    let mut key_rows: Vec<Vec<usize>> = vec![Vec::new(); n_keys];
    for r_idx in 0..n {
        let sid = read_dasan_uvar(data, &mut pos)? as usize;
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
                let dlen = read_dasan_uvar(data, &mut pos)? as usize;
                let mut dvals: Vec<String> = Vec::with_capacity(dlen);
                for _ in 0..dlen {
                    dvals.push(read_dasan_str(data, &mut pos)?.to_owned());
                }
                let idx_b = read_dasan_bytes(data, &mut pos)?;
                let mut ipos = 0usize;
                for &r_idx in rows_for_k {
                    let di = read_dasan_uvar(idx_b, &mut ipos)? as usize;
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
                let fc_b = read_dasan_bytes(data, &mut pos)?;
                let decoded_strs = decode_dasan_front_coded(fc_b, cnt)?;
                for (&r_idx, sval) in rows_for_k.iter().zip(decoded_strs.into_iter()) {
                    fields_list[r_idx].insert(k.clone(), Value::String(sval));
                }
            }
            FTAG_JSON => {
                let jb = read_dasan_bytes(data, &mut pos)?;
                let val = parse_strict_json(jb)?;
                let Value::Array(vals) = val else {
                    return Err(
                        "BUNDLE_READ_ERROR: DASAN1 JSON field column not an array".to_string()
                    );
                };
                if vals.len() != cnt {
                    return Err(
                        "BUNDLE_READ_ERROR: DASAN1 JSON field column length mismatch".to_string()
                    );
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

pub(super) enum DecodedFieldCol {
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

pub(super) struct DecodedFieldsDirect {
    key_prefix_tokens: Vec<Vec<u8>>,
    schemas_sorted: Vec<Vec<usize>>,
    row_schema_ids: Vec<u32>,
    cols: Vec<DecodedFieldCol>,
}

impl DecodedFieldsDirect {
    #[inline]
    pub(super) fn write_row_json(&self, out: &mut Vec<u8>, r_idx: usize, raw_str: &str) {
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

pub(super) fn decode_fields_columnar_direct(
    data: &[u8],
    n: usize,
) -> Result<DecodedFieldsDirect, String> {
    let mut pos = 0usize;
    let n_keys = read_dasan_uvar(data, &mut pos)? as usize;
    let mut keys: Vec<String> = Vec::with_capacity(n_keys);
    let mut key_prefix_tokens: Vec<Vec<u8>> = Vec::with_capacity(n_keys);
    for _ in 0..n_keys {
        let k = read_dasan_str(data, &mut pos)?;
        let mut tok = Vec::with_capacity(k.len() + 3);
        push_py_json_str(&mut tok, k);
        tok.push(b':');
        key_prefix_tokens.push(tok);
        keys.push(k.to_owned());
    }
    let n_schemas = read_dasan_uvar(data, &mut pos)? as usize;
    let mut schemas: Vec<Vec<usize>> = Vec::with_capacity(n_schemas);
    let mut schemas_sorted: Vec<Vec<usize>> = Vec::with_capacity(n_schemas);
    for _ in 0..n_schemas {
        let slen = read_dasan_uvar(data, &mut pos)? as usize;
        let mut kt = Vec::with_capacity(slen);
        for _ in 0..slen {
            let ki = read_dasan_uvar(data, &mut pos)? as usize;
            if ki >= n_keys {
                return Err("BUNDLE_READ_ERROR: Invalid DASAN1 field key index".to_string());
            }
            kt.push(ki);
        }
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
        let sid = read_dasan_uvar(data, &mut pos)? as usize;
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
                let dlen = read_dasan_uvar(data, &mut pos)? as usize;
                let mut dict_json: Vec<Vec<u8>> = Vec::with_capacity(dlen);
                for _ in 0..dlen {
                    let s = read_dasan_str(data, &mut pos)?;
                    let mut buf = Vec::with_capacity(s.len() + 2);
                    push_py_json_str(&mut buf, s);
                    dict_json.push(buf);
                }
                let idx_b = read_dasan_bytes(data, &mut pos)?;
                let mut ipos = 0usize;
                let mut row_to_dict = vec![0u32; n];
                for &r_idx in rows_for_k {
                    let di = read_dasan_uvar(idx_b, &mut ipos)? as usize;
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
                let fc_b = read_dasan_bytes(data, &mut pos)?;
                let vals = decode_dasan_front_coded(fc_b, cnt)?;
                let mut row_to_pos = vec![0u32; n];
                for (ci, &r_idx) in rows_for_k.iter().enumerate() {
                    row_to_pos[r_idx] = ci as u32;
                }
                cols.push(DecodedFieldCol::StrFront { vals, row_to_pos });
            }
            FTAG_JSON => {
                let jb = read_dasan_bytes(data, &mut pos)?;
                let val = parse_strict_json(jb)?;
                let Value::Array(vals) = val else {
                    return Err(
                        "BUNDLE_READ_ERROR: DASAN1 JSON field column not an array".to_string()
                    );
                };
                if vals.len() != cnt {
                    return Err(
                        "BUNDLE_READ_ERROR: DASAN1 JSON field column length mismatch".to_string()
                    );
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
