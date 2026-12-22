"""Lossless columnar binary + LZMA pack (`DASAN1` v1) for Sanity/GCA/Preserved-Text DB blobs.

Pure stdlib leaf module (Zero-DDL; stored transparently inside existing `BYTEA` columns
`sanity_vwp_to_oa.payload_gzip`, `sanity_vwp_data.payload_bytes`, and
`sanity_vwp_data.page_bytes`, dispatched via 8-byte magic while legacy `\\x1f\\x8b` gzip
blobs remain 100% readable).

Four lossless modes:
- Kind 1 (`DASAN_KIND_SOURCE_PART_RECORDS`): `SOURCE_PART` record pages.
  * Strips 100% derivable cryptographic hashes (`id` via per-part 3-string seed,
    `evidence_id == id`, unredacted `source_raw_sha256 == sha256(raw)`, `body.id`).
  * Eliminates `fields["message"] == raw` duplication.
  * Columnar encoding: schema templates, string dictionaries, front-coded hierarchical
    object paths, zigzag-delta line/byte offsets, contiguous `raw` UTF-8 buffer + LZMA.
- Kind 2 (`DASAN_KIND_PRESERVED_TEXT_PART`): `preserved-text-v1` (e.g. 120 MB SDC/rpt).
  * Strips derivable `body.id`, `segment.id`, `segment.source_id`, `segment.text_sha256`,
    and unredacted `segment.source_sha256`.
  * Contiguous line/byte offset delta encoding + flat UTF-8 text buffer + bounded-dict LZMA.
- Kind 3 (`DASAN_KIND_EVIDENCE_PAGE`): `SOURCE_EVIDENCE_PAGE` (012 VWP private pages).
  * Hoists page-constant metadata (`run_id`, `review_unit_id`, `file_id`, `item_id`,
    `rule_version`, `first_record_index`) once per 256-record page.
  * Strips derivable `record_id` hashes and `fields["message"] == raw` duplicates.
  * Columnar fields + contiguous raw buffer + LZMA.
- Kind 4 (`DASAN_KIND_GENERIC_LZMA`): Bounded-dict LZMA framing for general JSON objects
  whenever strictly smaller than standard gzip.
"""
from __future__ import annotations

import hashlib
import json
import math
import struct
from typing import Any

from common.binary_codec import (
    BinaryCodecError,
    CODEC_LZMA,
    CODEC_ZLIB,
    compress_zlib_best,
    decode_front_coded,
    decompress_zlib_or_lzma_bounded,
    encode_front_coded,
    get_rust_accel_optional as get_rust_accel,
    read_bytes,
    read_uvar,
    write_bytes,
    write_uvar,
    zz_dec,
    zz_enc,
)

DASAN_MAGIC = b"DASAN1\x01\x00"
# magic(8), version(u8), kind(u8), codec(u8), reserved(u8), uncompressed_json_len(u32)
DASAN_HEADER = struct.Struct("<8sBBBBI")
DASAN_HEADER_SIZE = DASAN_HEADER.size  # 16 bytes

DASAN_VERSION = 1
DASAN_KIND_SOURCE_PART_RECORDS = 1
DASAN_KIND_PRESERVED_TEXT_PART = 2
DASAN_KIND_EVIDENCE_PAGE = 3
DASAN_KIND_GENERIC_LZMA = 4

DASAN_CODEC_ZLIB = CODEC_ZLIB
DASAN_CODEC_LZMA = CODEC_LZMA

_STATUS_TO_CODE = {"PASS": 0, "FAIL": 1, "UNKNOWN": 2}
_CODE_TO_STATUS = ("PASS", "FAIL", "UNKNOWN")

# High-cardinality hierarchical field names benefit from front-coding rather than dictionary interning.
_FRONT_CODED_FIELD_KEYS = frozenset({"object", "pin", "port", "net", "ViolationSource", "ViolationSink"})

# Field value storage tags
_FTAG_JSON = 0
_FTAG_STR_DICT = 1
_FTAG_STR_FRONT = 2
_FTAG_MSG_EQ_RAW = 3


class BinaryPackError(ValueError):
    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code


def is_dasan_pack(data: bytes | memoryview | None) -> bool:
    if not data or len(data) < DASAN_HEADER_SIZE:
        return False
    return bytes(data[:8]) == DASAN_MAGIC


def _canonical_json(value: Any) -> bytes:
    return json.dumps(
        value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False
    ).encode("utf-8")


def _digest(value: Any) -> str:
    return hashlib.sha256(_canonical_json(value)).hexdigest()


def _sha_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _object_pairs(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    out: dict[str, Any] = {}
    for k, v in pairs:
        if k in out:
            raise BinaryPackError("INVALID_JSON", "Duplicate JSON key")
        out[k] = v
    return out


def _finite(val: str) -> float:
    num = float(val)
    if not math.isfinite(num):
        raise BinaryPackError("INVALID_JSON", "Non-finite JSON number")
    return num


def _reject_const(_val: str) -> Any:
    raise BinaryPackError("INVALID_JSON", "Non-finite JSON number")


def _loads_strict(raw: bytes) -> Any:
    try:
        return json.loads(
            raw.decode("utf-8"),
            object_pairs_hook=_object_pairs,
            parse_constant=_reject_const,
            parse_float=_finite,
        )
    except BinaryPackError:
        raise
    except (ValueError, UnicodeError, RecursionError) as exc:
        raise BinaryPackError("BUNDLE_READ_ERROR", "Corrupt JSON inside DASAN1") from exc


# ── Varint & Framing Primitives ──────────────────────────────────────────────

_w_uvar = write_uvar
_zz_enc = zz_enc
_zz_dec = zz_dec
_w_bytes = write_bytes
_compress_best = compress_zlib_best


def _r_uvar(view: memoryview, pos: int) -> tuple[int, int]:
    try:
        return read_uvar(view, pos)
    except BinaryCodecError as exc:
        raise BinaryPackError("BUNDLE_READ_ERROR", str(exc)) from exc


def _r_bytes(view: memoryview, pos: int) -> tuple[bytes, int]:
    try:
        return read_bytes(view, pos)
    except BinaryCodecError as exc:
        raise BinaryPackError("BUNDLE_READ_ERROR", str(exc)) from exc


def _w_str(buf: bytearray, text: str) -> None:
    _w_bytes(buf, text.encode("utf-8"))


def _r_str(view: memoryview, pos: int) -> tuple[str, int]:
    raw, pos = _r_bytes(view, pos)
    try:
        return raw.decode("utf-8"), pos
    except UnicodeError as exc:
        raise BinaryPackError("BUNDLE_READ_ERROR", "Invalid UTF-8 in DASAN1") from exc


def _decompress_bounded(codec: int, payload: bytes, max_len: int) -> bytes:
    try:
        return decompress_zlib_or_lzma_bounded(codec, payload, max_len)
    except BinaryCodecError as exc:
        raise BinaryPackError("BUNDLE_READ_ERROR", str(exc)) from exc


# ── Columnar Fields Codec (Shared by Kind 1 & Kind 3) ────────────────────────


def _encode_fields_columnar(fields_list: list[dict[str, Any]], raw_list: list[str]) -> bytes:
    n = len(fields_list)
    # 1. Schema templates: unique sorted key tuples
    schema_to_id: dict[tuple[str, ...], int] = {}
    schemas: list[tuple[str, ...]] = []
    row_schema_ids: list[int] = []
    all_keys_order: list[str] = []
    all_keys_seen: set[str] = set()

    for fdict in fields_list:
        ktuple = tuple(sorted(fdict.keys()))
        sid = schema_to_id.get(ktuple)
        if sid is None:
            sid = len(schemas)
            schema_to_id[ktuple] = sid
            schemas.append(ktuple)
            for k in ktuple:
                if k not in all_keys_seen:
                    all_keys_seen.add(k)
                    all_keys_order.append(k)
        row_schema_ids.append(sid)

    out = bytearray()
    # Write key table + schema table
    _w_uvar(out, len(all_keys_order))
    key_to_idx = {k: i for i, k in enumerate(all_keys_order)}
    for k in all_keys_order:
        _w_str(out, k)
    _w_uvar(out, len(schemas))
    for ktuple in schemas:
        _w_uvar(out, len(ktuple))
        for k in ktuple:
            _w_uvar(out, key_to_idx[k])

    # Write row schema IDs
    for sid in row_schema_ids:
        _w_uvar(out, sid)

    # 2. For each key, gather values across rows that include that key (in row order)
    for k in all_keys_order:
        col_vals: list[tuple[int, Any]] = []
        for r_idx, fdict in enumerate(fields_list):
            if k in fdict:
                col_vals.append((r_idx, fdict[k]))

        # Special fast check: if key == "message" and all values equal raw_list[r_idx]
        if k == "message" and all(isinstance(v, str) and v == raw_list[r_idx] for r_idx, v in col_vals):
            out.append(_FTAG_MSG_EQ_RAW)
            continue

        all_str = all(isinstance(v, str) for _, v in col_vals)
        if all_str and k in _FRONT_CODED_FIELD_KEYS:
            out.append(_FTAG_STR_FRONT)
            _w_bytes(out, encode_front_coded([v for _, v in col_vals]))
            continue

        if all_str:
            # Check cardinality; use string dict if low/medium cardinality, else front-coded
            uniq: dict[str, int] = {}
            dict_list: list[str] = []
            indices: list[int] = []
            for _, v in col_vals:
                idx = uniq.get(v)
                if idx is None:
                    idx = len(dict_list)
                    uniq[v] = idx
                    dict_list.append(v)
                indices.append(idx)
            if len(dict_list) <= max(64, len(col_vals) // 2):
                out.append(_FTAG_STR_DICT)
                _w_uvar(out, len(dict_list))
                for s in dict_list:
                    _w_str(out, s)
                idx_buf = bytearray()
                for idx in indices:
                    _w_uvar(idx_buf, idx)
                _w_bytes(out, bytes(idx_buf))
                continue
            out.append(_FTAG_STR_FRONT)
            _w_bytes(out, encode_front_coded([v for _, v in col_vals]))
            continue

        # General JSON values (ints, bools, nulls, lists, dicts, mixed)
        out.append(_FTAG_JSON)
        _w_bytes(out, _canonical_json([v for _, v in col_vals]))

    return bytes(out)


def _decode_fields_columnar(data: bytes, raw_list: list[str]) -> list[dict[str, Any]]:
    view = memoryview(data)
    pos = 0
    n = len(raw_list)
    n_keys, pos = _r_uvar(view, pos)
    keys: list[str] = []
    for _ in range(n_keys):
        k, pos = _r_str(view, pos)
        keys.append(k)
    n_schemas, pos = _r_uvar(view, pos)
    schemas: list[tuple[str, ...]] = []
    for _ in range(n_schemas):
        slen, pos = _r_uvar(view, pos)
        kt: list[str] = []
        for _ in range(slen):
            ki, pos = _r_uvar(view, pos)
            if ki >= n_keys:
                raise BinaryPackError("BUNDLE_READ_ERROR", "Invalid DASAN1 field key index")
            kt.append(keys[ki])
        schemas.append(tuple(kt))

    row_schema_ids: list[int] = []
    for _ in range(n):
        sid, pos = _r_uvar(view, pos)
        if sid >= n_schemas:
            raise BinaryPackError("BUNDLE_READ_ERROR", "Invalid DASAN1 schema index")
        row_schema_ids.append(sid)

    # Precompute which rows contain each key
    key_rows: dict[str, list[int]] = {k: [] for k in keys}
    for r_idx, sid in enumerate(row_schema_ids):
        for k in schemas[sid]:
            key_rows[k].append(r_idx)

    fields_list: list[dict[str, Any]] = [{} for _ in range(n)]
    for k in keys:
        rows_for_k = key_rows[k]
        cnt = len(rows_for_k)
        if pos >= len(view):
            raise BinaryPackError("BUNDLE_READ_ERROR", "Truncated DASAN1 field column")
        tag = view[pos]
        pos += 1
        if tag == _FTAG_MSG_EQ_RAW:
            for r_idx in rows_for_k:
                fields_list[r_idx][k] = raw_list[r_idx]
        elif tag == _FTAG_STR_DICT:
            dlen, pos = _r_uvar(view, pos)
            dvals: list[str] = []
            for _ in range(dlen):
                s, pos = _r_str(view, pos)
                dvals.append(s)
            idx_b, pos = _r_bytes(view, pos)
            iview = memoryview(idx_b)
            ipos = 0
            for r_idx in rows_for_k:
                di, ipos = _r_uvar(iview, ipos)
                if di >= dlen:
                    raise BinaryPackError("BUNDLE_READ_ERROR", "Invalid DASAN1 dict index")
                fields_list[r_idx][k] = dvals[di]
            if ipos != len(iview):
                raise BinaryPackError("BUNDLE_READ_ERROR", "Trailing bytes in DASAN1 dict stream")
        elif tag == _FTAG_STR_FRONT:
            fc_b, pos = _r_bytes(view, pos)
            try:
                decoded_strs = decode_front_coded(fc_b, cnt)
            except BinaryCodecError as exc:
                raise BinaryPackError("BUNDLE_READ_ERROR", str(exc)) from exc
            for r_idx, s_val in zip(rows_for_k, decoded_strs):
                fields_list[r_idx][k] = s_val
        elif tag == _FTAG_JSON:
            jb, pos = _r_bytes(view, pos)
            vals = _loads_strict(jb)
            if not isinstance(vals, list) or len(vals) != cnt:
                raise BinaryPackError("BUNDLE_READ_ERROR", "DASAN1 JSON field column length mismatch")
            for r_idx, val in zip(rows_for_k, vals):
                fields_list[r_idx][k] = val
        else:
            raise BinaryPackError("BUNDLE_READ_ERROR", "Unknown DASAN1 field column tag")

    if pos != len(view):
        raise BinaryPackError("BUNDLE_READ_ERROR", "Trailing bytes in DASAN1 fields block")
    return fields_list


# ── Kind 1: SOURCE_PART Records Codec ────────────────────────────────────────


def _is_source_part_records_packet(value: Any) -> bool:
    if not isinstance(value, dict) or value.get("protocol") != "source-collection-v2":
        return False
    outer_body = value.get("body")
    if not isinstance(outer_body, dict) or set(outer_body) != {"id", "body"}:
        return False
    inner = outer_body.get("body")
    if not isinstance(inner, dict) or set(inner) != {"report_id", "part_index", "records"}:
        return False
    recs = inner.get("records")
    return isinstance(recs, list) and len(recs) >= 1


def _encode_source_part_records(
    packet: dict[str, Any],
    raw_len: int,
    *,
    record_id_seed: tuple[str, str, str, int] | None = None,
) -> bytes:
    outer_body = packet["body"]
    inner = outer_body["body"]
    records: list[dict[str, Any]] = inner["records"]
    n = len(records)

    envelope = {k: v for k, v in packet.items() if k != "body"}
    meta: dict[str, Any] = {
        "env": envelope,
        "report_id": inner["report_id"],
        "part_index": inner["part_index"],
        "n": n,
    }
    if record_id_seed is not None:
        meta["seed"] = list(record_id_seed)

    flags_col = bytearray(n)
    # bit 0: id derived from seed
    # bit 1: evidence_id == id
    # bit 2: source_raw_sha256 derived from sha256(raw)
    # bit 3: redacted == True
    # bit 4: has byte_start/byte_end
    # bit 5: has json_pointer
    # bit 6: has evaluation_status

    lit_ids = bytearray()
    lit_ev_ids = bytearray()
    lit_raw_shas = bytearray()
    raw_lens = bytearray()
    raw_concat = bytearray()
    raw_list: list[str] = []
    fields_list: list[dict[str, Any]] = []
    status_col = bytearray(n)
    line_start_buf = bytearray()
    line_span_buf = bytearray()
    byte_pos_buf = bytearray()
    jptr_buf = bytearray()
    eval_stat_dict: dict[str, int] = {}
    eval_stat_list: list[str] = []
    eval_stat_idx = bytearray()
    reasons_dict: dict[tuple[str, ...], int] = {}
    reasons_list: list[list[str]] = []
    reasons_idx = bytearray()

    prev_line = 0
    prev_byte = 0
    exec_id = unit_key = file_id = ""
    start_idx = 0
    derived_ids: list[str] | None = None
    if record_id_seed is not None:
        exec_id, unit_key, file_id, start_idx = record_id_seed
        rs = get_rust_accel()
        if (
            rs is not None
            and hasattr(rs, "derive_sanity_record_ids_range_rs")
            and n >= 16
            and isinstance(exec_id, str)
            and isinstance(unit_key, str)
            and isinstance(file_id, str)
        ):
            try:
                derived_ids = rs.derive_sanity_record_ids_range_rs(exec_id, unit_key, file_id, start_idx, n, 0)
            except (OverflowError, ValueError, UnicodeEncodeError):
                derived_ids = None

    for i, rec in enumerate(records):
        fl = 0
        rid = rec["id"]
        if record_id_seed is not None and rid == (
            derived_ids[i] if derived_ids is not None else "r-" + _digest([exec_id, unit_key, file_id, start_idx + i])
        ):
            fl |= 1 << 0
        else:
            _w_str(lit_ids, rid)

        if rec["evidence_id"] == rid:
            fl |= 1 << 1
        else:
            _w_str(lit_ev_ids, rec["evidence_id"])

        raw_str = rec["raw"]
        raw_b = raw_str.encode("utf-8")
        raw_list.append(raw_str)
        _w_uvar(raw_lens, len(raw_b))
        raw_concat.extend(raw_b)

        redacted = bool(rec["redacted"])
        if redacted:
            fl |= 1 << 3
        rsha = rec["source_raw_sha256"]
        if not redacted and rsha == _sha_bytes(raw_b):
            fl |= 1 << 2
        else:
            _w_bytes(lit_raw_shas, bytes.fromhex(rsha))

        status_col[i] = _STATUS_TO_CODE[rec["check_status"]]

        ls = rec["line_start"]
        le = rec["line_end"]
        _w_uvar(line_start_buf, _zz_enc(ls - prev_line))
        _w_uvar(line_span_buf, le - ls)
        prev_line = ls

        if "byte_start" in rec or "byte_end" in rec:
            fl |= 1 << 4
            bs = rec["byte_start"]
            be = rec["byte_end"]
            _w_uvar(byte_pos_buf, _zz_enc(bs - prev_byte))
            _w_uvar(byte_pos_buf, be - bs)
            prev_byte = be

        if "json_pointer" in rec:
            fl |= 1 << 5
            _w_str(jptr_buf, rec["json_pointer"])

        if "evaluation_status" in rec:
            fl |= 1 << 6
            es = rec["evaluation_status"]
            ei = eval_stat_dict.get(es)
            if ei is None:
                ei = len(eval_stat_list)
                eval_stat_dict[es] = ei
                eval_stat_list.append(es)
            _w_uvar(eval_stat_idx, ei)

        rt = tuple(rec["reasons"])
        ri = reasons_dict.get(rt)
        if ri is None:
            ri = len(reasons_list)
            reasons_dict[rt] = ri
            reasons_list.append(list(rt))
        _w_uvar(reasons_idx, ri)

        flags_col[i] = fl
        fields_list.append(rec["fields"])

    meta["reasons_table"] = reasons_list
    if eval_stat_list:
        meta["eval_status_table"] = eval_stat_list

    fields_blob = _encode_fields_columnar(fields_list, raw_list)

    body = bytearray()
    _w_bytes(body, _canonical_json(meta))
    _w_bytes(body, bytes(flags_col))
    _w_bytes(body, bytes(status_col))
    _w_bytes(body, bytes(lit_ids))
    _w_bytes(body, bytes(lit_ev_ids))
    _w_bytes(body, bytes(lit_raw_shas))
    _w_bytes(body, bytes(line_start_buf))
    _w_bytes(body, bytes(line_span_buf))
    _w_bytes(body, bytes(byte_pos_buf))
    _w_bytes(body, bytes(jptr_buf))
    _w_bytes(body, bytes(eval_stat_idx))
    _w_bytes(body, bytes(reasons_idx))
    _w_bytes(body, bytes(raw_lens))
    _w_bytes(body, bytes(raw_concat))
    _w_bytes(body, fields_blob)

    codec, comp = _compress_best(bytes(body))
    return DASAN_HEADER.pack(DASAN_MAGIC, DASAN_VERSION, DASAN_KIND_SOURCE_PART_RECORDS, codec, 0, raw_len) + comp


def _decode_source_part_records(body: bytes) -> dict[str, Any]:
    view = memoryview(body)
    pos = 0
    meta_b, pos = _r_bytes(view, pos)
    meta = _loads_strict(meta_b)
    n = int(meta["n"])
    seed = meta.get("seed")
    exec_id = unit_key = file_id = ""
    start_idx = 0
    if seed is not None:
        exec_id, unit_key, file_id, start_idx = seed[0], seed[1], seed[2], int(seed[3])

    flags_col, pos = _r_bytes(view, pos)
    status_col, pos = _r_bytes(view, pos)
    lit_ids_b, pos = _r_bytes(view, pos)
    lit_ev_ids_b, pos = _r_bytes(view, pos)
    lit_shas_b, pos = _r_bytes(view, pos)
    ls_b, pos = _r_bytes(view, pos)
    lspan_b, pos = _r_bytes(view, pos)
    bpos_b, pos = _r_bytes(view, pos)
    jptr_b, pos = _r_bytes(view, pos)
    eval_b, pos = _r_bytes(view, pos)
    reas_b, pos = _r_bytes(view, pos)
    raw_lens_b, pos = _r_bytes(view, pos)
    raw_concat_b, pos = _r_bytes(view, pos)
    fields_blob, pos = _r_bytes(view, pos)
    if pos != len(view) or len(flags_col) != n or len(status_col) != n:
        raise BinaryPackError("BUNDLE_READ_ERROR", "Corrupt DASAN1 Kind 1 layout")

    # Reconstruct raw strings first (needed for fields["message"] == raw & sha256)
    rl_view = memoryview(raw_lens_b)
    rl_pos = 0
    rc_pos = 0
    raw_list: list[str] = []
    raw_bytes_list: list[bytes] = []
    for _ in range(n):
        rlen, rl_pos = _r_uvar(rl_view, rl_pos)
        end = rc_pos + rlen
        if end > len(raw_concat_b):
            raise BinaryPackError("BUNDLE_READ_ERROR", "Truncated DASAN1 raw text buffer")
        rb = raw_concat_b[rc_pos:end]
        rc_pos = end
        raw_bytes_list.append(rb)
        raw_list.append(rb.decode("utf-8"))
    if rl_pos != len(rl_view) or rc_pos != len(raw_concat_b):
        raise BinaryPackError("BUNDLE_READ_ERROR", "Trailing bytes in DASAN1 raw text buffer")

    fields_list = _decode_fields_columnar(fields_blob, raw_list)

    id_v, id_p = memoryview(lit_ids_b), 0
    ev_v, ev_p = memoryview(lit_ev_ids_b), 0
    sh_v, sh_p = memoryview(lit_shas_b), 0
    ls_v, ls_p = memoryview(ls_b), 0
    lp_v, lp_p = memoryview(lspan_b), 0
    bp_v, bp_p = memoryview(bpos_b), 0
    jp_v, jp_p = memoryview(jptr_b), 0
    es_v, es_p = memoryview(eval_b), 0
    rs_v, rs_p = memoryview(reas_b), 0

    reasons_table: list[list[str]] = meta["reasons_table"]
    eval_table: list[str] = meta.get("eval_status_table") or []
    prev_line = 0
    prev_byte = 0
    records: list[dict[str, Any]] = []

    derived_ids: list[str] | None = None
    if seed is not None and n >= 16:
        rs = get_rust_accel()
        if (
            rs is not None
            and hasattr(rs, "derive_sanity_record_ids_range_rs")
            and isinstance(exec_id, str)
            and isinstance(unit_key, str)
            and isinstance(file_id, str)
        ):
            try:
                derived_ids = rs.derive_sanity_record_ids_range_rs(exec_id, unit_key, file_id, start_idx, n, 0)
            except (OverflowError, ValueError, UnicodeEncodeError):
                derived_ids = None

    for i in range(n):
        fl = flags_col[i]
        if fl & (1 << 0):
            rid = (
                derived_ids[i]
                if derived_ids is not None
                else "r-" + _digest([exec_id, unit_key, file_id, start_idx + i])
            )
        else:
            rid, id_p = _r_str(id_v, id_p)
        if fl & (1 << 1):
            ev_id = rid
        else:
            ev_id, ev_p = _r_str(ev_v, ev_p)

        redacted = bool(fl & (1 << 3))
        if fl & (1 << 2):
            rsha = _sha_bytes(raw_bytes_list[i])
        else:
            raw_sha_b, sh_p = _r_bytes(sh_v, sh_p)
            rsha = raw_sha_b.hex()

        st_code = status_col[i]
        if st_code >= 3:
            raise BinaryPackError("BUNDLE_READ_ERROR", "Invalid DASAN1 check_status")
        dls, ls_p = _r_uvar(ls_v, ls_p)
        ls = prev_line + _zz_dec(dls)
        span, lp_p = _r_uvar(lp_v, lp_p)
        le = ls + span
        prev_line = ls

        ri, rs_p = _r_uvar(rs_v, rs_p)
        rec: dict[str, Any] = {
            "id": rid,
            "evidence_id": ev_id,
            "source_raw_sha256": rsha,
            "fields": fields_list[i],
            "check_status": _CODE_TO_STATUS[st_code],
            "raw": raw_list[i],
            "line_start": ls,
            "line_end": le,
            "reasons": list(reasons_table[ri]),
            "redacted": redacted,
        }
        if fl & (1 << 4):
            dbs, bp_p = _r_uvar(bp_v, bp_p)
            bs = prev_byte + _zz_dec(dbs)
            blen, bp_p = _r_uvar(bp_v, bp_p)
            be = bs + blen
            prev_byte = be
            rec["byte_start"] = bs
            rec["byte_end"] = be
        if fl & (1 << 5):
            rec["json_pointer"], jp_p = _r_str(jp_v, jp_p)
        if fl & (1 << 6):
            ei, es_p = _r_uvar(es_v, es_p)
            rec["evaluation_status"] = eval_table[ei]
        records.append(rec)

    inner = {
        "report_id": meta["report_id"],
        "part_index": meta["part_index"],
        "records": records,
    }
    return {**meta["env"], "body": {"id": "sp-" + _digest(inner), "body": inner}}


# ── Kind 2: PRESERVED_TEXT_PART Codec (120 MB+ SDC/rpt!) ─────────────────────


def _is_preserved_text_packet(value: Any) -> bool:
    if not isinstance(value, dict) or value.get("protocol") != "source-collection-v2":
        return False
    outer_body = value.get("body")
    if not isinstance(outer_body, dict) or set(outer_body) != {"id", "body"}:
        return False
    inner = outer_body.get("body")
    if not isinstance(inner, dict) or inner.get("kind") != "preserved-text-v1":
        return False
    segs = inner.get("segments")
    return isinstance(segs, list) and len(segs) >= 1


def _encode_preserved_text_part(packet: dict[str, Any], raw_len: int) -> bytes:
    inner = packet["body"]["body"]
    segments: list[dict[str, Any]] = inner["segments"]
    n = len(segments)
    envelope = {k: v for k, v in packet.items() if k != "body"}
    meta = {
        "env": envelope,
        "source_id": inner["source_id"],
        "part_index": inner["part_index"],
        "n": n,
        "start_line": segments[0]["line_start"],
        "start_byte": segments[0]["byte_start"],
    }

    flags_col = bytearray(n)
    # bit 0: redacted == True
    # bit 1: non-contiguous line_start/byte_start escape
    line_counts = bytearray()
    text_lens = bytearray()
    src_lens_redacted = bytearray()
    src_shas_redacted = bytearray()
    escape_pos = bytearray()
    text_concat = bytearray()

    cur_line = segments[0]["line_start"]
    cur_byte = segments[0]["byte_start"]

    for i, seg in enumerate(segments):
        fl = 0
        redacted = bool(seg["redacted"])
        if redacted:
            fl |= 1 << 0
        if seg["line_start"] != cur_line or seg["byte_start"] != cur_byte:
            fl |= 1 << 1
            _w_uvar(escape_pos, _zz_enc(seg["line_start"] - cur_line))
            _w_uvar(escape_pos, _zz_enc(seg["byte_start"] - cur_byte))
            cur_line = seg["line_start"]
            cur_byte = seg["byte_start"]

        tb = seg["text"].encode("utf-8")
        _w_uvar(text_lens, len(tb))
        text_concat.extend(tb)
        lcnt = seg["line_end"] - seg["line_start"] + 1
        _w_uvar(line_counts, lcnt)
        cur_line = seg["line_end"] + 1

        src_len = seg["byte_end"] - seg["byte_start"]
        if redacted or src_len != len(tb) or seg["source_sha256"] != _sha_bytes(tb):
            fl |= 1 << 0
            _w_uvar(src_lens_redacted, src_len)
            _w_bytes(src_shas_redacted, bytes.fromhex(seg["source_sha256"]))
        cur_byte = seg["byte_end"]
        flags_col[i] = fl

    body = bytearray()
    _w_bytes(body, _canonical_json(meta))
    _w_bytes(body, bytes(flags_col))
    _w_bytes(body, bytes(line_counts))
    _w_bytes(body, bytes(text_lens))
    _w_bytes(body, bytes(src_lens_redacted))
    _w_bytes(body, bytes(src_shas_redacted))
    _w_bytes(body, bytes(escape_pos))
    _w_bytes(body, bytes(text_concat))

    codec, comp = _compress_best(bytes(body))
    return DASAN_HEADER.pack(DASAN_MAGIC, DASAN_VERSION, DASAN_KIND_PRESERVED_TEXT_PART, codec, 0, raw_len) + comp


def _decode_preserved_text_part(body: bytes) -> dict[str, Any]:
    view = memoryview(body)
    pos = 0
    meta_b, pos = _r_bytes(view, pos)
    meta = _loads_strict(meta_b)
    n = int(meta["n"])
    source_id = meta["source_id"]

    flags_col, pos = _r_bytes(view, pos)
    lcnt_b, pos = _r_bytes(view, pos)
    tlen_b, pos = _r_bytes(view, pos)
    slen_b, pos = _r_bytes(view, pos)
    ssha_b, pos = _r_bytes(view, pos)
    epos_b, pos = _r_bytes(view, pos)
    text_concat, pos = _r_bytes(view, pos)
    if pos != len(view) or len(flags_col) != n:
        raise BinaryPackError("BUNDLE_READ_ERROR", "Corrupt DASAN1 Kind 2 layout")

    lc_v, lc_p = memoryview(lcnt_b), 0
    tl_v, tl_p = memoryview(tlen_b), 0
    sl_v, sl_p = memoryview(slen_b), 0
    ss_v, ss_p = memoryview(ssha_b), 0
    ep_v, ep_p = memoryview(epos_b), 0
    tc_pos = 0

    cur_line = int(meta["start_line"])
    cur_byte = int(meta["start_byte"])
    segments: list[dict[str, Any]] = []

    for i in range(n):
        fl = flags_col[i]
        if fl & (1 << 1):
            dl, ep_p = _r_uvar(ep_v, ep_p)
            db, ep_p = _r_uvar(ep_v, ep_p)
            cur_line += _zz_dec(dl)
            cur_byte += _zz_dec(db)

        lcnt, lc_p = _r_uvar(lc_v, lc_p)
        tlen, tl_p = _r_uvar(tl_v, tl_p)
        end_tc = tc_pos + tlen
        if end_tc > len(text_concat):
            raise BinaryPackError("BUNDLE_READ_ERROR", "Truncated DASAN1 preserved text buffer")
        tb = text_concat[tc_pos:end_tc]
        tc_pos = end_tc
        text_str = tb.decode("utf-8")
        text_sha = _sha_bytes(tb)

        redacted = bool(fl & (1 << 0))
        if redacted:
            src_len, sl_p = _r_uvar(sl_v, sl_p)
            src_sha_raw, ss_p = _r_bytes(ss_v, ss_p)
            src_sha = src_sha_raw.hex()
        else:
            src_len = tlen
            src_sha = text_sha

        line_start = cur_line
        line_end = cur_line + lcnt - 1
        byte_start = cur_byte
        byte_end = cur_byte + src_len
        cur_line = line_end + 1
        cur_byte = byte_end

        seg_val = {
            "source_id": source_id,
            "line_start": line_start,
            "line_end": line_end,
            "byte_start": byte_start,
            "byte_end": byte_end,
            "source_sha256": src_sha,
            "text": text_str,
            "text_sha256": text_sha,
            "redacted": redacted,
        }
        segments.append({"id": "pe-" + _digest(seg_val), **seg_val})

    if tc_pos != len(text_concat):
        raise BinaryPackError("BUNDLE_READ_ERROR", "Trailing bytes in DASAN1 preserved text buffer")

    inner = {
        "kind": "preserved-text-v1",
        "source_id": source_id,
        "part_index": meta["part_index"],
        "segments": segments,
    }
    return {**meta["env"], "body": {"id": "sp-" + _digest(inner), "body": inner}}


# ── Kind 3: SOURCE_EVIDENCE_PAGE Codec (012 VWP Private Pages) ───────────────


def _is_evidence_page_body(value: Any) -> bool:
    if not isinstance(value, dict) or set(value) != {"records"}:
        return False
    recs = value.get("records")
    if not isinstance(recs, list) or not recs:
        return False
    first = recs[0]
    return (
        isinstance(first, dict)
        and set(first) == {"payload", "raw"}
        and isinstance(first["payload"], dict)
        and isinstance(first["raw"], str)
        and {"record_id", "record_index", "file_id", "fields", "check_status", "reasons",
             "review_unit_id", "item_id", "rule_version", "finding_group_id", "line_start", "line_end"}
        <= set(first["payload"])
    )


def _encode_evidence_page(value: dict[str, Any], raw_len: int, *, run_id: str | None = None) -> bytes:
    items: list[dict[str, Any]] = value["records"]
    n = len(items)
    p0 = items[0]["payload"]
    unit_id = p0["review_unit_id"]
    file_id = p0["file_id"]
    item_id = p0["item_id"]
    rule_ver = p0["rule_version"]
    first_idx = int(p0["record_index"])

    meta: dict[str, Any] = {
        "n": n,
        "first_index": first_idx,
        "unit_id": unit_id,
        "file_id": file_id,
        "item_id": item_id,
        "rule_version": rule_ver,
    }
    if run_id is not None:
        meta["run_id"] = run_id

    flags_col = bytearray(n)
    # bit 0: record_id derived from [run_id, unit_id, file_id, record_index]
    # bit 1: has byte_start/byte_end
    # bit 2: has json_pointer
    # bit 3: has evaluation_status
    # bit 4: non-null finding_group_id
    # bit 5: extra/overridden constant keys (rare escape)

    status_col = bytearray(n)
    lit_ids = bytearray()
    line_start_buf = bytearray()
    line_span_buf = bytearray()
    byte_pos_buf = bytearray()
    jptr_buf = bytearray()
    eval_dict: dict[str, int] = {}
    eval_list: list[str] = []
    eval_idx = bytearray()
    fg_buf = bytearray()
    extra_buf = bytearray()
    reasons_dict: dict[tuple[str, ...], int] = {}
    reasons_list: list[list[str]] = []
    reasons_idx = bytearray()
    raw_lens = bytearray()
    raw_concat = bytearray()
    raw_list: list[str] = []
    fields_list: list[dict[str, Any]] = []

    known_keys = {
        "record_id", "record_index", "file_id", "fields", "check_status", "reasons",
        "review_unit_id", "item_id", "rule_version", "finding_group_id",
        "line_start", "line_end", "byte_start", "byte_end", "json_pointer", "evaluation_status",
    }
    prev_line = 0
    prev_byte = 0
    derived_ids: list[str] | None = None
    if run_id is not None and n >= 16:
        rs = get_rust_accel()
        if (
            rs is not None
            and hasattr(rs, "derive_sanity_record_ids_range_rs")
            and isinstance(run_id, str)
            and isinstance(unit_id, str)
            and isinstance(file_id, str)
        ):
            try:
                derived_ids = rs.derive_sanity_record_ids_range_rs(run_id, unit_id, file_id, first_idx, n, 0)
            except (OverflowError, ValueError, UnicodeEncodeError):
                derived_ids = None

    for i, item in enumerate(items):
        p = item["payload"]
        fl = 0
        rec_idx = first_idx + i
        if run_id is not None:
            expected_rid = (
                derived_ids[i]
                if (derived_ids is not None and p["review_unit_id"] == unit_id and p["file_id"] == file_id)
                else "r-" + _digest([run_id, p["review_unit_id"], p["file_id"], rec_idx])
            )
            if p["record_id"] == expected_rid:
                fl |= 1 << 0
            else:
                _w_str(lit_ids, p["record_id"])
        else:
            _w_str(lit_ids, p["record_id"])

        raw_str = item["raw"]
        rb = raw_str.encode("utf-8")
        raw_list.append(raw_str)
        _w_uvar(raw_lens, len(rb))
        raw_concat.extend(rb)

        status_col[i] = _STATUS_TO_CODE[p["check_status"]]
        ls = p["line_start"]
        le = p["line_end"]
        _w_uvar(line_start_buf, _zz_enc(ls - prev_line))
        _w_uvar(line_span_buf, le - ls)
        prev_line = ls

        if "byte_start" in p or "byte_end" in p:
            fl |= 1 << 1
            bs, be = p["byte_start"], p["byte_end"]
            _w_uvar(byte_pos_buf, _zz_enc(bs - prev_byte))
            _w_uvar(byte_pos_buf, be - bs)
            prev_byte = be

        if "json_pointer" in p:
            fl |= 1 << 2
            _w_str(jptr_buf, p["json_pointer"])

        if "evaluation_status" in p:
            fl |= 1 << 3
            es = p["evaluation_status"]
            ei = eval_dict.get(es)
            if ei is None:
                ei = len(eval_list)
                eval_dict[es] = ei
                eval_list.append(es)
            _w_uvar(eval_idx, ei)

        if p["finding_group_id"] is not None:
            fl |= 1 << 4
            _w_str(fg_buf, str(p["finding_group_id"]))

        extras = {k: v for k, v in p.items() if k not in known_keys}
        if (p["review_unit_id"] != unit_id or p["file_id"] != file_id
                or p["item_id"] != item_id or p["rule_version"] != rule_ver or p["record_index"] != rec_idx):
            extras.update({
                "review_unit_id": p["review_unit_id"], "file_id": p["file_id"],
                "item_id": p["item_id"], "rule_version": p["rule_version"], "record_index": p["record_index"],
            })
        if extras:
            fl |= 1 << 5
            _w_bytes(extra_buf, _canonical_json(extras))

        rt = tuple(p["reasons"])
        ri = reasons_dict.get(rt)
        if ri is None:
            ri = len(reasons_list)
            reasons_dict[rt] = ri
            reasons_list.append(list(rt))
        _w_uvar(reasons_idx, ri)

        flags_col[i] = fl
        fields_list.append(p["fields"])

    meta["reasons_table"] = reasons_list
    if eval_list:
        meta["eval_status_table"] = eval_list

    fields_blob = _encode_fields_columnar(fields_list, raw_list)

    body = bytearray()
    _w_bytes(body, _canonical_json(meta))
    _w_bytes(body, bytes(flags_col))
    _w_bytes(body, bytes(status_col))
    _w_bytes(body, bytes(lit_ids))
    _w_bytes(body, bytes(line_start_buf))
    _w_bytes(body, bytes(line_span_buf))
    _w_bytes(body, bytes(byte_pos_buf))
    _w_bytes(body, bytes(jptr_buf))
    _w_bytes(body, bytes(eval_idx))
    _w_bytes(body, bytes(fg_buf))
    _w_bytes(body, bytes(extra_buf))
    _w_bytes(body, bytes(reasons_idx))
    _w_bytes(body, bytes(raw_lens))
    _w_bytes(body, bytes(raw_concat))
    _w_bytes(body, fields_blob)

    codec, comp = _compress_best(bytes(body))
    return DASAN_HEADER.pack(DASAN_MAGIC, DASAN_VERSION, DASAN_KIND_EVIDENCE_PAGE, codec, 0, raw_len) + comp


def _decode_evidence_page(body: bytes) -> dict[str, Any]:
    view = memoryview(body)
    pos = 0
    meta_b, pos = _r_bytes(view, pos)
    meta = _loads_strict(meta_b)
    n = int(meta["n"])
    first_idx = int(meta["first_index"])
    unit_id = meta["unit_id"]
    file_id = meta["file_id"]
    item_id = meta["item_id"]
    rule_ver = meta["rule_version"]
    run_id = meta.get("run_id")

    flags_col, pos = _r_bytes(view, pos)
    status_col, pos = _r_bytes(view, pos)
    lit_ids_b, pos = _r_bytes(view, pos)
    ls_b, pos = _r_bytes(view, pos)
    lspan_b, pos = _r_bytes(view, pos)
    bpos_b, pos = _r_bytes(view, pos)
    jptr_b, pos = _r_bytes(view, pos)
    eval_b, pos = _r_bytes(view, pos)
    fg_b, pos = _r_bytes(view, pos)
    extra_b, pos = _r_bytes(view, pos)
    reas_b, pos = _r_bytes(view, pos)
    raw_lens_b, pos = _r_bytes(view, pos)
    raw_concat_b, pos = _r_bytes(view, pos)
    fields_blob, pos = _r_bytes(view, pos)
    if pos != len(view) or len(flags_col) != n or len(status_col) != n:
        raise BinaryPackError("BUNDLE_READ_ERROR", "Corrupt DASAN1 Kind 3 layout")

    rl_v, rl_p = memoryview(raw_lens_b), 0
    rc_pos = 0
    raw_list: list[str] = []
    for _ in range(n):
        rlen, rl_p = _r_uvar(rl_v, rl_p)
        end = rc_pos + rlen
        if end > len(raw_concat_b):
            raise BinaryPackError("BUNDLE_READ_ERROR", "Truncated DASAN1 page raw buffer")
        raw_list.append(raw_concat_b[rc_pos:end].decode("utf-8"))
        rc_pos = end
    if rl_p != len(rl_v) or rc_pos != len(raw_concat_b):
        raise BinaryPackError("BUNDLE_READ_ERROR", "Trailing bytes in DASAN1 page raw buffer")

    fields_list = _decode_fields_columnar(fields_blob, raw_list)

    id_v, id_p = memoryview(lit_ids_b), 0
    ls_v, ls_p = memoryview(ls_b), 0
    lp_v, lp_p = memoryview(lspan_b), 0
    bp_v, bp_p = memoryview(bpos_b), 0
    jp_v, jp_p = memoryview(jptr_b), 0
    es_v, es_p = memoryview(eval_b), 0
    fg_v, fg_p = memoryview(fg_b), 0
    ex_v, ex_p = memoryview(extra_b), 0
    rs_v, rs_p = memoryview(reas_b), 0

    reasons_table: list[list[str]] = meta["reasons_table"]
    eval_table: list[str] = meta.get("eval_status_table") or []
    prev_line = 0
    prev_byte = 0
    records: list[dict[str, Any]] = []
    derived_ids: list[str] | None = None
    if run_id is not None and n >= 16:
        rs = get_rust_accel()
        if (
            rs is not None
            and hasattr(rs, "derive_sanity_record_ids_range_rs")
            and isinstance(run_id, str)
            and isinstance(unit_id, str)
            and isinstance(file_id, str)
        ):
            try:
                derived_ids = rs.derive_sanity_record_ids_range_rs(run_id, unit_id, file_id, first_idx, n, 0)
            except (OverflowError, ValueError, UnicodeEncodeError):
                derived_ids = None

    for i in range(n):
        fl = flags_col[i]
        rec_idx = first_idx + i
        extras: dict[str, Any] = {}
        if fl & (1 << 5):
            ex_b, ex_p = _r_bytes(ex_v, ex_p)
            extras = _loads_strict(ex_b)

        u_id = extras.get("review_unit_id", unit_id)
        f_id = extras.get("file_id", file_id)
        r_idx = extras.get("record_index", rec_idx)
        if fl & (1 << 0):
            if run_id is None:
                raise BinaryPackError("BUNDLE_READ_ERROR", "Missing run_id for derived evidence record_id")
            if derived_ids is not None and u_id == unit_id and f_id == file_id and r_idx == rec_idx:
                rid = derived_ids[i]
            else:
                rid = "r-" + _digest([run_id, u_id, f_id, r_idx])
        else:
            rid, id_p = _r_str(id_v, id_p)

        st_code = status_col[i]
        if st_code >= 3:
            raise BinaryPackError("BUNDLE_READ_ERROR", "Invalid DASAN1 page status")
        dls, ls_p = _r_uvar(ls_v, ls_p)
        ls = prev_line + _zz_dec(dls)
        span, lp_p = _r_uvar(lp_v, lp_p)
        le = ls + span
        prev_line = ls

        ri, rs_p = _r_uvar(rs_v, rs_p)
        fg_id = None
        if fl & (1 << 4):
            fg_id, fg_p = _r_str(fg_v, fg_p)

        payload: dict[str, Any] = {
            "record_id": rid,
            "record_index": r_idx,
            "file_id": f_id,
            "line_start": ls,
            "line_end": le,
            "fields": fields_list[i],
            "check_status": _CODE_TO_STATUS[st_code],
            "reasons": list(reasons_table[ri]),
            "review_unit_id": u_id,
            "item_id": extras.get("item_id", item_id),
            "rule_version": extras.get("rule_version", rule_ver),
            "finding_group_id": fg_id,
        }
        if fl & (1 << 1):
            dbs, bp_p = _r_uvar(bp_v, bp_p)
            bs = prev_byte + _zz_dec(dbs)
            blen, bp_p = _r_uvar(bp_v, bp_p)
            be = bs + blen
            prev_byte = be
            payload["byte_start"] = bs
            payload["byte_end"] = be
        if fl & (1 << 2):
            payload["json_pointer"], jp_p = _r_str(jp_v, jp_p)
        if fl & (1 << 3):
            ei, es_p = _r_uvar(es_v, es_p)
            payload["evaluation_status"] = eval_table[ei]
        for k, v in extras.items():
            if k not in payload:
                payload[k] = v
        records.append({"payload": payload, "raw": raw_list[i]})

    return {"records": records}


# ── Public Pack / Unpack Entrypoints ─────────────────────────────────────────


def _parse_rust_dasan_error(exc: ValueError) -> BinaryPackError:
    text = str(exc)
    code, sep, msg = text.partition(": ")
    if sep and code in ("BUNDLE_READ_ERROR", "SIZE_LIMIT", "INTEGRITY_ERROR", "INVALID_JSON"):
        return BinaryPackError(code, msg)
    return BinaryPackError("BUNDLE_READ_ERROR", text)


def encode_dasan_json(
    value: Any,
    raw_canonical: bytes,
    gzip_fallback: bytes | None,
    *,
    record_id_seed: tuple[str, str, str, int] | None = None,
    evidence_run_id: str | None = None,
) -> bytes:
    """Return the smallest lossless encoding of `value` (`DASAN1` Kind 1/2/3/4 or `gzip_fallback`)."""
    raw_len = len(raw_canonical)
    rs = get_rust_accel()
    if rs is not None and hasattr(rs, "encode_dasan_from_json_rs"):
        try:
            seed_arg = (
                (str(record_id_seed[0]), str(record_id_seed[1]), str(record_id_seed[2]), int(record_id_seed[3]))
                if record_id_seed is not None
                else None
            )
            ev_arg = str(evidence_run_id) if evidence_run_id is not None else None
            return bytes(rs.encode_dasan_from_json_rs(raw_canonical, gzip_fallback, seed_arg, ev_arg))
        except Exception:
            if gzip_fallback is not None:
                return gzip_fallback

    if gzip_fallback is None:
        import gzip as _gzip
        gzip_fallback = _gzip.compress(raw_canonical, mtime=0)
    if raw_len < 512 or raw_len > 0xFFFFFFFF:
        return gzip_fallback

    best = gzip_fallback
    try:
        candidate: bytes | None = None
        if _is_source_part_records_packet(value):
            candidate = _encode_source_part_records(value, raw_len, record_id_seed=record_id_seed)
        elif _is_preserved_text_packet(value):
            candidate = _encode_preserved_text_part(value, raw_len)
        elif _is_evidence_page_body(value):
            candidate = _encode_evidence_page(value, raw_len, run_id=evidence_run_id)

        if candidate is not None and len(candidate) < len(best):
            # Exact bit-for-bit canonical JSON round-trip check
            decoded = decode_dasan_json(candidate, raw_len)
            if _canonical_json(decoded) == raw_canonical:
                best = candidate
    except Exception:
        return gzip_fallback
    return best


def decode_dasan_json_with_canonical(data: bytes, max_bytes: int) -> tuple[dict[str, Any], bytes]:
    """Decode `DASAN1` returning `(obj, canonical_json_bytes)` with zero redundant Python serialization."""
    rs = get_rust_accel()
    if rs is not None and hasattr(rs, "decode_dasan_to_json_rs"):
        try:
            canon = bytes(rs.decode_dasan_to_json_rs(data, int(max_bytes)))
        except ValueError as exc:
            raise _parse_rust_dasan_error(exc) from exc
        # Rust StrictValue already validated UTF-8, unique keys, and finite floats.
        obj = json.loads(canon)
        if not isinstance(obj, dict):
            raise BinaryPackError("INVALID_JSON", "Expected JSON object")
        return obj, canon
    obj = decode_dasan_json(data, max_bytes)
    return obj, _canonical_json(obj)


def decode_dasan_json(data: bytes, max_bytes: int) -> dict[str, Any]:
    """Decode a `DASAN1` binary payload back into its exact logical JSON dict."""
    rs = get_rust_accel()
    if rs is not None and hasattr(rs, "decode_dasan_to_json_rs"):
        try:
            canon = bytes(rs.decode_dasan_to_json_rs(data, int(max_bytes)))
        except ValueError as exc:
            raise _parse_rust_dasan_error(exc) from exc
        obj = json.loads(canon)
        if not isinstance(obj, dict):
            raise BinaryPackError("INVALID_JSON", "Expected JSON object")
        return obj
    if not is_dasan_pack(data):
        raise BinaryPackError("BUNDLE_READ_ERROR", "Invalid DASAN1 header")
    _, version, kind, codec, reserved, declared_len = DASAN_HEADER.unpack_from(data, 0)
    if version != DASAN_VERSION or reserved != 0:
        raise BinaryPackError("BUNDLE_READ_ERROR", "Unsupported DASAN1 format version")
    if declared_len <= 0 or declared_len > max_bytes:
        raise BinaryPackError("SIZE_LIMIT", "Declared DASAN1 expansion size exceeds limit")

    body_limit = min(max_bytes * 2 + 1048576, 128 * 1024 * 1024)
    raw_body = _decompress_bounded(codec, data[DASAN_HEADER_SIZE:], body_limit)

    if kind == DASAN_KIND_GENERIC_LZMA:
        if len(raw_body) != declared_len:
            raise BinaryPackError("INTEGRITY_ERROR", "Expanded DASAN1 payload size mismatch")
        obj = _loads_strict(raw_body)
        if not isinstance(obj, dict):
            raise BinaryPackError("INVALID_JSON", "Expected JSON object")
        return obj
    if kind == DASAN_KIND_SOURCE_PART_RECORDS:
        obj = _decode_source_part_records(raw_body)
    elif kind == DASAN_KIND_PRESERVED_TEXT_PART:
        obj = _decode_preserved_text_part(raw_body)
    elif kind == DASAN_KIND_EVIDENCE_PAGE:
        obj = _decode_evidence_page(raw_body)
    else:
        raise BinaryPackError("BUNDLE_READ_ERROR", "Unknown DASAN1 payload kind")

    if not isinstance(obj, dict):
        raise BinaryPackError("INVALID_JSON", "Expected JSON object")
    if len(_canonical_json(obj)) != declared_len:
        raise BinaryPackError("INTEGRITY_ERROR", "Expanded DASAN1 logical payload size mismatch")
    return obj
