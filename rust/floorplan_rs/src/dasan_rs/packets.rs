use rayon::prelude::*;
use rustc_hash::FxHashMap;
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};

use crate::util::{
    build_sanity_record_id_hasher, decode_hex_bytes, derive_sanity_record_ids_range_par,
    encode_hex_lower, finish_sanity_record_id, push_bytes_prefixed, push_py_json_str, push_uvarint,
    sha256_hex, sha256_hex_prefixed, xz_decompress_bounded, zlib_compress,
    zlib_decompress_bounded_strict, zz_dec, zz_enc,
};

use super::canon_json::{canonical_json_vec, parse_strict_json, write_canonical_json};
use super::columnar::{
    decode_fields_columnar, decode_fields_columnar_direct, encode_fields_columnar,
    read_dasan_bytes, read_dasan_str, read_dasan_uvar, write_dasan_str,
};
use super::{
    CODEC_LZMA, CODEC_ZLIB, DASAN_HEADER_SIZE, DASAN_KIND_EVIDENCE_PAGE, DASAN_KIND_GENERIC_LZMA,
    DASAN_KIND_PRESERVED_TEXT_PART, DASAN_KIND_SOURCE_PART_RECORDS, DASAN_MAGIC, DASAN_VERSION,
};

#[inline]
fn derive_record_id_one(exec_id: &str, unit_key: &str, fid: &str, idx: i64) -> String {
    let base = build_sanity_record_id_hasher(exec_id, unit_key, fid);
    finish_sanity_record_id(&base, idx)
}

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

pub(super) fn is_source_part_records_packet(v: &Value) -> bool {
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

pub(super) fn is_preserved_text_packet(v: &Value) -> bool {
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

pub(super) fn is_evidence_page_body(v: &Value) -> bool {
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

pub(super) fn encode_source_part_records(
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
        Some(derive_sanity_record_ids_range_par(
            ex_id, u_key, f_id, *s_idx, n,
        ))
    } else {
        None
    };

    let raw_strs: Vec<&str> = records
        .iter()
        .map(|r| r.get("raw").and_then(|x| x.as_str()).ok_or("Missing raw"))
        .collect::<Result<Vec<_>, _>>()?;
    let raw_shas: Vec<String> = if n >= 256 {
        raw_strs
            .par_iter()
            .map(|s| sha256_hex(s.as_bytes()))
            .collect()
    } else {
        raw_strs.iter().map(|s| sha256_hex(s.as_bytes())).collect()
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
                write_dasan_str(&mut lit_ids, rid);
            }
        } else {
            write_dasan_str(&mut lit_ids, rid);
        }

        let ev_id = rec
            .get("evidence_id")
            .and_then(|x| x.as_str())
            .ok_or("Missing evidence_id")?;
        if ev_id == rid {
            fl |= 1 << 1;
        } else {
            write_dasan_str(&mut lit_ev_ids, ev_id);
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
            write_dasan_str(&mut jptr_buf, jps);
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
            r_key.push(rv.as_str().ok_or("reason must be str")?.to_owned());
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
    Ok(pack_dasan_header(
        DASAN_KIND_SOURCE_PART_RECORDS,
        CODEC_ZLIB,
        raw_len,
        &comp,
    ))
}

pub(super) struct DecodedSourcePartDirect {
    pub(super) env_json: Vec<u8>,
    pub(super) body_id: String,
    pub(super) body_json: Vec<u8>,
    pub(super) body_sha256: String,
    pub(super) records_bytes: usize,
    pub(super) pkt_canon: Vec<u8>,
    pub(super) owner: Option<String>,
    pub(super) part_index: Option<i64>,
    pub(super) count: usize,
}

pub(super) fn decode_source_part_records_direct(
    body: &[u8],
) -> Result<DecodedSourcePartDirect, String> {
    let mut pos = 0usize;
    let meta_b = read_dasan_bytes(body, &mut pos)?;
    let meta_val = parse_strict_json(meta_b)?;
    let meta = meta_val
        .as_object()
        .ok_or("BUNDLE_READ_ERROR: DASAN1 Kind 1 meta not object")?;
    let n = meta
        .get("n")
        .and_then(|x| x.as_u64())
        .ok_or("BUNDLE_READ_ERROR: Missing n")? as usize;

    let flags_col = read_dasan_bytes(body, &mut pos)?;
    let status_col = read_dasan_bytes(body, &mut pos)?;
    let lit_ids_b = read_dasan_bytes(body, &mut pos)?;
    let lit_ev_ids_b = read_dasan_bytes(body, &mut pos)?;
    let lit_shas_b = read_dasan_bytes(body, &mut pos)?;
    let ls_b = read_dasan_bytes(body, &mut pos)?;
    let lspan_b = read_dasan_bytes(body, &mut pos)?;
    let bpos_b = read_dasan_bytes(body, &mut pos)?;
    let jptr_b = read_dasan_bytes(body, &mut pos)?;
    let eval_b = read_dasan_bytes(body, &mut pos)?;
    let reas_b = read_dasan_bytes(body, &mut pos)?;
    let raw_lens_b = read_dasan_bytes(body, &mut pos)?;
    let raw_concat_b = read_dasan_bytes(body, &mut pos)?;
    let fields_blob = read_dasan_bytes(body, &mut pos)?;
    if pos != body.len() || flags_col.len() != n || status_col.len() != n {
        return Err("BUNDLE_READ_ERROR: Corrupt DASAN1 Kind 1 layout".to_string());
    }

    let mut rl_pos = 0usize;
    let mut rc_pos = 0usize;
    let mut raw_strs: Vec<&str> = Vec::with_capacity(n);
    for _ in 0..n {
        let rlen = read_dasan_uvar(raw_lens_b, &mut rl_pos)? as usize;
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

    let eval_json: Option<Vec<Vec<u8>>> =
        match meta.get("eval_status_table").and_then(|x| x.as_array()) {
            Some(et) => {
                let mut v = Vec::with_capacity(et.len());
                for ev in et {
                    v.push(canonical_json_vec(ev)?);
                }
                Some(v)
            }
            None => None,
        };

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
            Some(read_dasan_str(lit_ids_b, &mut id_p)?)
        };
        let lit_ev_id = if (fl & (1 << 1)) != 0 {
            None
        } else {
            Some(read_dasan_str(lit_ev_ids_b, &mut ev_p)?)
        };
        let lit_sha = if (fl & (1 << 2)) != 0 {
            None
        } else {
            Some(read_dasan_bytes(lit_shas_b, &mut sh_p)?)
        };
        let st_str = code_to_status(status_col[i])?;
        let dls = read_dasan_uvar(ls_b, &mut ls_p)?;
        let ls = prev_line + zz_dec(dls);
        let span = read_dasan_uvar(lspan_b, &mut lp_p)? as i64;
        let le = ls + span;
        prev_line = ls;

        let ri = read_dasan_uvar(reas_b, &mut rs_p)? as usize;
        if ri >= reasons_json.len() {
            return Err("BUNDLE_READ_ERROR: Invalid reasons index".to_string());
        }
        let (bs, be) = if (fl & (1 << 4)) != 0 {
            let dbs = read_dasan_uvar(bpos_b, &mut bp_p)?;
            let bs = prev_byte + zz_dec(dbs);
            let blen = read_dasan_uvar(bpos_b, &mut bp_p)? as i64;
            let be = bs + blen;
            prev_byte = be;
            (bs, be)
        } else {
            (0, 0)
        };
        let jptr = if (fl & (1 << 5)) != 0 {
            Some(read_dasan_str(jptr_b, &mut jp_p)?)
        } else {
            None
        };
        let ei = if (fl & (1 << 6)) != 0 {
            let ei_u = read_dasan_uvar(eval_b, &mut es_p)? as usize;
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

    let id_hasher: Option<Sha256> =
        seed_info.map(|(ex_id, u_key, f_id, _)| build_sanity_record_id_hasher(ex_id, u_key, f_id));
    let seed_start = seed_info.map(|s| s.3).unwrap_or(0);

    let write_row_range = |start: usize, end: usize| -> Vec<u8> {
        let mut buf = Vec::with_capacity((end - start) * 384);
        let mut ibuf = itoa::Buffer::new();
        let mut raw_sha_hex = [0u8; 64];
        const HEX: &[u8; 16] = b"0123456789abcdef";

        for i in start..end {
            if i > start {
                buf.push(b',');
            }
            let rm = &row_metas[i];
            let fl = rm.fl;
            let raw_s = raw_strs[i];

            let derived_id_str: String;
            let rid_str: &str = if let Some(lit) = rm.lit_id {
                lit
            } else {
                derived_id_str =
                    finish_sanity_record_id(id_hasher.as_ref().unwrap(), seed_start + (i as i64));
                derived_id_str.as_str()
            };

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
                buf.extend_from_slice(rid_str.as_bytes());
                buf.push(b'"');
            }

            buf.extend_from_slice(b",\"fields\":");
            fields_direct.write_row_json(&mut buf, i, raw_s);

            buf.extend_from_slice(b",\"id\":");
            if rm.lit_id.is_some() {
                push_py_json_str(&mut buf, rid_str);
            } else {
                buf.push(b'"');
                buf.extend_from_slice(rid_str.as_bytes());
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
        let total_len: usize =
            2 + parts.iter().map(|p| p.len()).sum::<usize>() + parts.len().saturating_sub(1);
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

    let mut body_json = Vec::with_capacity(records_bytes + 64);
    body_json.extend_from_slice(b"{\"part_index\":");
    write_canonical_json(&mut body_json, part_index_val)?;
    body_json.extend_from_slice(b",\"records\":");
    body_json.extend_from_slice(&records_json);
    body_json.extend_from_slice(b",\"report_id\":");
    write_canonical_json(&mut body_json, report_id_val)?;
    body_json.push(b'}');

    let body_sha256 = sha256_hex(&body_json);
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

pub(super) fn encode_preserved_text_part(packet: &Value, raw_len: u32) -> Result<Vec<u8>, String> {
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
            .map(|t| sha256_hex(t.as_bytes()))
            .collect()
    } else {
        texts.iter().map(|t| sha256_hex(t.as_bytes())).collect()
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
    Ok(pack_dasan_header(
        DASAN_KIND_PRESERVED_TEXT_PART,
        CODEC_ZLIB,
        raw_len,
        &comp,
    ))
}

fn decode_preserved_text_part_to_value(body: &[u8]) -> Result<Value, String> {
    let mut pos = 0usize;
    let meta_b = read_dasan_bytes(body, &mut pos)?;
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

    let flags_col = read_dasan_bytes(body, &mut pos)?;
    let lcnt_b = read_dasan_bytes(body, &mut pos)?;
    let tlen_b = read_dasan_bytes(body, &mut pos)?;
    let slen_b = read_dasan_bytes(body, &mut pos)?;
    let ssha_b = read_dasan_bytes(body, &mut pos)?;
    let epos_b = read_dasan_bytes(body, &mut pos)?;
    let text_concat = read_dasan_bytes(body, &mut pos)?;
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
            let dl = read_dasan_uvar(epos_b, &mut ep_p)?;
            let db = read_dasan_uvar(epos_b, &mut ep_p)?;
            cur_line += zz_dec(dl);
            cur_byte += zz_dec(db);
        }
        let lcnt = read_dasan_uvar(lcnt_b, &mut lc_p)? as i64;
        let tlen = read_dasan_uvar(tlen_b, &mut tl_p)? as usize;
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
            let sl = read_dasan_uvar(slen_b, &mut sl_p)? as i64;
            let sraw = read_dasan_bytes(ssha_b, &mut ss_p)?;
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
        let text_sha = sha256_hex(sr.text_bytes);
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
    inner.insert(
        "kind".to_string(),
        Value::String("preserved-text-v1".to_string()),
    );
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

pub(super) fn encode_evidence_page(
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
        Some(derive_sanity_record_ids_range_par(
            rid_s, unit_id, file_id, first_idx, n,
        ))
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
            let matched = if p_uid == unit_id && p_fid == file_id {
                p_rec_id == derived_ids.as_ref().unwrap()[i].as_str()
            } else {
                p_rec_id == derive_record_id_one(run_s, p_uid, p_fid, rec_idx)
            };
            if matched {
                fl |= 1 << 0;
            } else {
                write_dasan_str(&mut lit_ids, p_rec_id);
            }
        } else {
            write_dasan_str(&mut lit_ids, p_rec_id);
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
            write_dasan_str(&mut jptr_buf, jp.as_str().ok_or("json_pointer not str")?);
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
                    write_dasan_str(&mut fg_buf, s);
                } else {
                    write_dasan_str(&mut fg_buf, &fg.to_string());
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
    Ok(pack_dasan_header(
        DASAN_KIND_EVIDENCE_PAGE,
        CODEC_ZLIB,
        raw_len,
        &comp,
    ))
}

fn decode_evidence_page_to_value(body: &[u8]) -> Result<Value, String> {
    let mut pos = 0usize;
    let meta_b = read_dasan_bytes(body, &mut pos)?;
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

    let flags_col = read_dasan_bytes(body, &mut pos)?;
    let status_col = read_dasan_bytes(body, &mut pos)?;
    let lit_ids_b = read_dasan_bytes(body, &mut pos)?;
    let ls_b = read_dasan_bytes(body, &mut pos)?;
    let lspan_b = read_dasan_bytes(body, &mut pos)?;
    let bpos_b = read_dasan_bytes(body, &mut pos)?;
    let jptr_b = read_dasan_bytes(body, &mut pos)?;
    let eval_b = read_dasan_bytes(body, &mut pos)?;
    let fg_b = read_dasan_bytes(body, &mut pos)?;
    let extra_b = read_dasan_bytes(body, &mut pos)?;
    let reas_b = read_dasan_bytes(body, &mut pos)?;
    let raw_lens_b = read_dasan_bytes(body, &mut pos)?;
    let raw_concat_b = read_dasan_bytes(body, &mut pos)?;
    let fields_blob = read_dasan_bytes(body, &mut pos)?;
    if pos != body.len() || flags_col.len() != n || status_col.len() != n {
        return Err("BUNDLE_READ_ERROR: Corrupt DASAN1 Kind 3 layout".to_string());
    }

    let mut rl_p = 0usize;
    let mut rc_pos = 0usize;
    let mut raw_list: Vec<String> = Vec::with_capacity(n);
    for _ in 0..n {
        let rlen = read_dasan_uvar(raw_lens_b, &mut rl_p)? as usize;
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
    let derived_ids =
        run_id.map(|r| derive_sanity_record_ids_range_par(r, unit_id, file_id, first_idx, n));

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

    let mut records: Vec<Value> = Vec::with_capacity(n);
    for (i, (raw_str, fields_map)) in raw_list.into_iter().zip(fields_list.into_iter()).enumerate()
    {
        let fl = flags_col[i];
        let rec_idx = first_idx + (i as i64);
        let extras: Map<String, Value> = if (fl & (1 << 5)) != 0 {
            let eb = read_dasan_bytes(extra_b, &mut ex_p)?;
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
                derive_record_id_one(run_s, u_id, f_id, r_idx)
            }
        } else {
            read_dasan_str(lit_ids_b, &mut id_p)?.to_owned()
        };

        let st_str = code_to_status(status_col[i])?;
        let dls = read_dasan_uvar(ls_b, &mut ls_p)?;
        let ls = prev_line + zz_dec(dls);
        let span = read_dasan_uvar(lspan_b, &mut lp_p)? as i64;
        let le = ls + span;
        prev_line = ls;

        let ri = read_dasan_uvar(reas_b, &mut rs_p)? as usize;
        if ri >= reasons_table.len() {
            return Err("BUNDLE_READ_ERROR: Invalid reasons index".to_string());
        }
        let fg_val = if (fl & (1 << 4)) != 0 {
            Value::String(read_dasan_str(fg_b, &mut fg_p)?.to_owned())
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
            let dbs = read_dasan_uvar(bpos_b, &mut bp_p)?;
            let bs = prev_byte + zz_dec(dbs);
            let blen = read_dasan_uvar(bpos_b, &mut bp_p)? as i64;
            let be = bs + blen;
            prev_byte = be;
            payload.insert("byte_start".to_string(), Value::Number(bs.into()));
            payload.insert("byte_end".to_string(), Value::Number(be.into()));
        }
        if (fl & (1 << 2)) != 0 {
            payload.insert(
                "json_pointer".to_string(),
                Value::String(read_dasan_str(jptr_b, &mut jp_p)?.to_owned()),
            );
        }
        if (fl & (1 << 3)) != 0 {
            let ei = read_dasan_uvar(eval_b, &mut es_p)? as usize;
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

pub(super) fn decompress_dasan_body(
    codec: u8,
    payload: &[u8],
    body_limit: usize,
) -> Result<Vec<u8>, String> {
    match codec {
        CODEC_ZLIB => zlib_decompress_bounded_strict(payload, body_limit)
            .map_err(|e| format!("BUNDLE_READ_ERROR: {e}")),
        CODEC_LZMA => xz_decompress_bounded(payload, body_limit)
            .map_err(|e| format!("BUNDLE_READ_ERROR: {e}")),
        _ => Err("BUNDLE_READ_ERROR: Unsupported compression codec".to_string()),
    }
}

pub(super) fn decode_dasan_to_canonical_fast(
    data: &[u8],
    max_bytes: usize,
) -> Result<Vec<u8>, String> {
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
        let body_limit =
            (max_bytes.saturating_mul(2).saturating_add(1_048_576)).min(128 * 1024 * 1024);
        let raw_body = decompress_dasan_body(codec, &data[DASAN_HEADER_SIZE..], body_limit)?;
        let dec = decode_source_part_records_direct(&raw_body)?;
        if dec.pkt_canon.len() != declared_len {
            return Err(
                "INTEGRITY_ERROR: Expanded DASAN1 logical payload size mismatch".to_string(),
            );
        }
        return Ok(dec.pkt_canon);
    }
    decode_dasan_to_value_and_canonical(data, max_bytes).map(|(_, c)| c)
}

pub(super) fn decode_dasan_to_value_and_canonical(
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
    let body_limit =
        (max_bytes.saturating_mul(2).saturating_add(1_048_576)).min(128 * 1024 * 1024);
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
