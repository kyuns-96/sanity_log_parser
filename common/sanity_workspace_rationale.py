"""Versioned, group-specific classification evidence; no database or model calls."""
from collections import OrderedDict
import copy
import base64
import hashlib
import json
import threading
import zlib

from common.binary_codec import (
    BinaryCodecError,
    CODEC_LZMA,
    CODEC_ZLIB,
    compress_zlib_deterministic,
    decompress_zlib_or_lzma_bounded,
    get_rust_accel_optional as get_rust_accel,
    read_uvar,
    write_uvar,
)
from common.sanity_clustering import check
from common.sanity_common import canonical_json, digest, ReviewError

STATES = ("MISSING", "DRAFT", "CONFIRMED", "STALE")
CONTENT_KEYS = {"reason", "evidence_ids", "reference_groups"}
MAX_RATIONALE_BYTES = 128 * 1024 * 1024
PACK_THRESHOLD = 1000
GROUP_MEMBERS_PACK_THRESHOLD = 64
PACKED_KEYS = {"rationale_encoding", "rationale_chunks", "rationale_bytes"}
GROUP_PACKED_KEYS = {"groups_encoding", "group_members_packed", "group_members_bytes"}
_MEMBERS_CACHE_LOCK = threading.RLock()
_MEMBERS_CACHE: OrderedDict[tuple[str, tuple[int, ...]], tuple[tuple[str, ...], ...]] = OrderedDict()
_MEMBERS_CACHE_MAX_ENTRIES = 16
_MEMBERS_CACHE_MAX_IDS = 250_000
_MEMBERS_CACHE_TOTAL_IDS = 0


def bucket(key):
    return hashlib.sha256(key.encode()).hexdigest()[:2]


_w_uvar = write_uvar


def _r_uvar(view: memoryview, pos: int) -> tuple[int, int]:
    try:
        return read_uvar(view, pos)
    except BinaryCodecError:
        raise ReviewError("STATE_CORRUPT", "Invalid varint in group membership stream") from None


def _pack_group_members(event, report=None):
    """Compress WS_CLUSTER_EVENT groups[*].record_ids into deterministic record-index deltas.

    Preserves `groups[*].id` and `groups[*].label` in JSONB so existing SQL group-membership
    checks (`jsonb_array_elements(e.payload->'groups') g WHERE g->>'id'=%s`) remain unchanged.
    """
    groups = event.get("groups")
    if not isinstance(groups, list):
        return event
    total_ids = sum(len(g.get("record_ids") or ()) for g in groups if isinstance(g, dict))
    if total_ids < GROUP_MEMBERS_PACK_THRESHOLD:
        return event
    # Only pack when every group has canonical sorted record_ids so unpack is 100% order-preserving.
    for g in groups:
        rids = g.get("record_ids") if isinstance(g, dict) else None
        if not isinstance(rids, list) or rids != sorted(rids):
            return event

    # Build exact O(1) lookup from deterministic r-<sha256> to 1-based record_index when report is PARTS_V2.
    seed = None
    id_to_index = {}
    if isinstance(report, dict) and report.get("source_storage") == "PARTS_V2":
        exec_id = report.get("execution_id")
        unit_key = report.get("source_unit_key")
        raw_sha = report.get("raw_sha256")
        rec_count = report.get("record_count")
        if isinstance(exec_id, str) and isinstance(unit_key, str) and isinstance(rec_count, int) and rec_count > 0:
            fid = "f-" + digest([exec_id, raw_sha])
            seed = [exec_id, unit_key, fid]
            recs = report.get("records")
            rs = get_rust_accel()
            derived_ids = None
            if rs is not None and hasattr(rs, "derive_sanity_record_ids_range_rs") and rec_count >= 16:
                try:
                    derived_ids = rs.derive_sanity_record_ids_range_rs(exec_id, unit_key, fid, 1, rec_count, 0)
                except (OverflowError, ValueError, UnicodeEncodeError):
                    derived_ids = None
            if isinstance(recs, list) and len(recs) == rec_count:
                if derived_ids is not None:
                    for idx, (r, expected_rid) in enumerate(zip(recs, derived_ids), 1):
                        rid = r.get("id") if isinstance(r, dict) else None
                        if rid and rid == expected_rid:
                            id_to_index[rid] = idx
                else:
                    for idx, r in enumerate(recs, 1):
                        rid = r.get("id") if isinstance(r, dict) else None
                        if rid and rid == "r-" + digest([exec_id, unit_key, fid, idx]):
                            id_to_index[rid] = idx
            else:
                if derived_ids is not None:
                    for idx, expected_rid in enumerate(derived_ids, 1):
                        id_to_index[expected_rid] = idx
                else:
                    for idx in range(1, rec_count + 1):
                        id_to_index["r-" + digest([exec_id, unit_key, fid, idx])] = idx

    idx_stream = bytearray()
    lit_groups = []
    any_derived = False
    raw_member_bytes = 0
    for g in groups:
        rids = g["record_ids"]
        raw_member_bytes += sum(len(r) + 3 for r in rids)
        derived_indices = []
        literals = []
        for r in rids:
            idx = id_to_index.get(r)
            if idx is not None:
                derived_indices.append(idx)
            else:
                literals.append(r)
        if derived_indices:
            any_derived = True
            derived_indices.sort()
        _w_uvar(idx_stream, len(derived_indices))
        prev = 0
        for idx in derived_indices:
            _w_uvar(idx_stream, idx - prev)
            prev = idx
        lit_groups.append(literals)

    payload_obj = {
        "seed": seed if any_derived else None,
        "lit": lit_groups if any(lit_groups) else None,
        "idx": base64.b64encode(bytes(idx_stream)).decode("ascii"),
    }
    raw_blob = canonical_json(payload_obj)
    check(raw_member_bytes <= MAX_RATIONALE_BYTES, "CLUSTER_LIMIT", "Explicit group membership byte budget exceeded")
    comp_bytes = compress_zlib_deterministic(raw_blob, level=6)
    encoded_str = "zlib:" + base64.b64encode(comp_bytes).decode("ascii")
    if len(encoded_str) + 128 >= raw_member_bytes:
        return event
    slim_groups = [{**{k: v for k, v in g.items() if k != "record_ids"}, "record_count": len(g["record_ids"])} for g in groups]
    return {
        **event,
        "groups": slim_groups,
        "groups_encoding": "compact-members-v1",
        "group_members_packed": encoded_str,
        "group_members_bytes": raw_member_bytes,
    }


def _unpack_group_members(event):
    global _MEMBERS_CACHE_TOTAL_IDS
    if "groups_encoding" not in event:
        return event
    check(event.get("groups_encoding") == "compact-members-v1", "STATE_CORRUPT")
    packed = event.get("group_members_packed")
    groups = event.get("groups")
    mbytes = event.get("group_members_bytes")
    check(isinstance(packed, str) and isinstance(groups, list)
          and type(mbytes) is int and 0 <= mbytes <= MAX_RATIONALE_BYTES, "STATE_CORRUPT")
    expected_counts = []
    for g in groups:
        check(isinstance(g, dict), "STATE_CORRUPT")
        cnt = g.get("record_count")
        check(type(cnt) is int and cnt >= 0, "STATE_CORRUPT")
        expected_counts.append(cnt)
    cache_key = (hashlib.sha256(packed.encode("ascii", "replace")).hexdigest(), tuple(expected_counts))
    with _MEMBERS_CACHE_LOCK:
        cached = _MEMBERS_CACHE.get(cache_key)
        if cached is not None:
            _MEMBERS_CACHE.move_to_end(cache_key)
            restored_groups = [
                {**{k: v for k, v in g.items() if k != "record_count"}, "record_ids": list(cached[gi])}
                for gi, g in enumerate(groups)
            ]
            return {**{k: v for k, v in event.items() if k not in GROUP_PACKED_KEYS}, "groups": restored_groups}
    try:
        if packed.startswith("lzma:"):
            raw_blob = decompress_zlib_or_lzma_bounded(
                CODEC_LZMA, base64.b64decode(packed[5:], validate=True), MAX_RATIONALE_BYTES
            )
        elif packed.startswith("zlib:"):
            raw_blob = decompress_zlib_or_lzma_bounded(
                CODEC_ZLIB, base64.b64decode(packed[5:], validate=True), MAX_RATIONALE_BYTES
            )
        else:
            check(False, "STATE_CORRUPT")
        obj = json.loads(raw_blob)
        check(isinstance(obj, dict) and "idx" in obj, "STATE_CORRUPT")
        seed = obj.get("seed")
        lit_groups = obj.get("lit")
        idx_bytes = base64.b64decode(obj["idx"], validate=True)
    except ReviewError:
        raise
    except (ValueError, TypeError, zlib.error, UnicodeError):
        raise ReviewError("STATE_CORRUPT", "Invalid stored group membership chunk") from None

    iview = memoryview(idx_bytes)
    ipos = 0
    group_derived_indices: list[list[int]] = []
    all_derived_indices: list[int] = []
    for gi, _g in enumerate(groups):
        d_cnt, ipos = _r_uvar(iview, ipos)
        g_indices: list[int] = []
        if d_cnt > 0:
            check(isinstance(seed, list) and len(seed) == 3, "STATE_CORRUPT")
            cur = 0
            for _ in range(d_cnt):
                delta, ipos = _r_uvar(iview, ipos)
                cur += delta
                check(cur > 0, "STATE_CORRUPT")
                g_indices.append(cur)
            all_derived_indices.extend(g_indices)
        group_derived_indices.append(g_indices)
    check(ipos == len(iview), "STATE_CORRUPT")

    all_derived_rids: list[str] | None = None
    if all_derived_indices:
        exec_id, unit_key, fid = seed
        rs = get_rust_accel()
        if (
            rs is not None
            and hasattr(rs, "derive_sanity_record_ids_batch_rs")
            and isinstance(exec_id, str)
            and isinstance(unit_key, str)
            and isinstance(fid, str)
        ):
            try:
                all_derived_rids = rs.derive_sanity_record_ids_batch_rs(
                    exec_id, unit_key, fid, all_derived_indices, 0
                )
            except (OverflowError, ValueError, UnicodeEncodeError):
                all_derived_rids = None

    restored_groups = []
    cached_tuples = []
    total_ids = 0
    d_offset = 0
    for gi, g in enumerate(groups):
        g_indices = group_derived_indices[gi]
        if g_indices:
            if all_derived_rids is not None:
                d_end = d_offset + len(g_indices)
                rids = all_derived_rids[d_offset:d_end]
                d_offset = d_end
            else:
                exec_id, unit_key, fid = seed
                rids = ["r-" + digest([exec_id, unit_key, fid, cur]) for cur in g_indices]
        else:
            rids = []
        if lit_groups is not None:
            check(isinstance(lit_groups, list) and len(lit_groups) == len(groups)
                  and isinstance(lit_groups[gi], list), "STATE_CORRUPT")
            rids.extend(lit_groups[gi])
        rids.sort()
        check(len(rids) == expected_counts[gi], "STATE_CORRUPT")
        total_ids += len(rids)
        cached_tuples.append(tuple(rids))
        restored_groups.append({**{k: v for k, v in g.items() if k != "record_count"}, "record_ids": rids})
    if total_ids <= _MEMBERS_CACHE_MAX_IDS:
        entry = tuple(cached_tuples)
        with _MEMBERS_CACHE_LOCK:
            old = _MEMBERS_CACHE.pop(cache_key, None)
            if old is not None:
                _MEMBERS_CACHE_TOTAL_IDS -= sum(len(x) for x in old)
            _MEMBERS_CACHE[cache_key] = entry
            _MEMBERS_CACHE_TOTAL_IDS += total_ids
            while len(_MEMBERS_CACHE) > _MEMBERS_CACHE_MAX_ENTRIES or _MEMBERS_CACHE_TOTAL_IDS > _MEMBERS_CACHE_MAX_IDS:
                _, evicted = _MEMBERS_CACHE.popitem(last=False)
                _MEMBERS_CACHE_TOTAL_IDS -= sum(len(x) for x in evicted)
    return {**{k: v for k, v in event.items() if k not in GROUP_PACKED_KEYS}, "groups": restored_groups}


def pack(event, *, report=None):
    """Bound JSONB construction memory for many groups/members without new tables.

    The index retains exact group-key lookup in SQL; rationales and large group
    record_ids lists are stored in compact compressed chunks while API/advisor
    callers always receive the ordinary logical event.
    """
    event = _pack_group_members(event, report=report)
    rows = event.get("rationales", {})
    if len(rows) < PACK_THRESHOLD:
        return event
    chunks, index, size = {}, {}, 0
    for key, row in rows.items():
        name = bucket(key)
        chunks.setdefault(name, {})[key] = row
        index[key] = name
    encoded = {}
    for name, values in chunks.items():
        raw = canonical_json(values)
        size += len(raw)
        check(size <= MAX_RATIONALE_BYTES, "CLUSTER_LIMIT", "Explicit rationale byte budget exceeded")
        encoded[name] = base64.b64encode(zlib.compress(raw, level=3)).decode("ascii")
    return {**event, "rationales": index, "rationale_encoding": "bucket-zlib-v1",
            "rationale_chunks": encoded, "rationale_bytes": size}


def unpack_chunk(value):
    try:
        check(isinstance(value, str) and len(value) <= MAX_RATIONALE_BYTES, "STATE_CORRUPT")
        raw = decompress_zlib_or_lzma_bounded(
            CODEC_ZLIB, base64.b64decode(value, validate=True), MAX_RATIONALE_BYTES
        )
        rows = json.loads(raw)
        check(isinstance(rows, dict), "STATE_CORRUPT")
        return rows, len(raw)
    except (ValueError, TypeError, zlib.error, UnicodeError):
        raise ReviewError("STATE_CORRUPT", "Invalid stored rationale chunk") from None


def unpack_group(key, name, value):
    check(isinstance(name, str) and name == bucket(key), "STATE_CORRUPT")
    rows, _ = unpack_chunk(value)
    check(key in rows and isinstance(rows[key], dict), "STATE_CORRUPT")
    return rows[key]


def unpack(event):
    event = _unpack_group_members(event)
    if "rationale_encoding" not in event:
        return event
    check(event["rationale_encoding"] == "bucket-zlib-v1", "STATE_CORRUPT")
    index, chunks = event.get("rationales"), event.get("rationale_chunks")
    check(isinstance(index, dict) and isinstance(chunks, dict) and len(chunks) <= 256
          and type(event.get("rationale_bytes")) is int
          and 0 <= event["rationale_bytes"] <= MAX_RATIONALE_BYTES, "STATE_CORRUPT")
    rows, size = {}, 0
    for name, value in chunks.items():
        values, length = unpack_chunk(value)
        size += length
        check(size <= MAX_RATIONALE_BYTES and all(isinstance(key, str) and bucket(key) == name
              and index.get(key) == name and isinstance(row, dict) for key, row in values.items()), "STATE_CORRUPT")
        rows.update(values)
    check(size == event["rationale_bytes"] and set(rows) == set(index), "STATE_CORRUPT")
    return {**{key: value for key, value in event.items() if key not in PACKED_KEYS}, "rationales": rows}


def _rationale_check(ok, code, field, *, diagnostics=False, group_index=None,
                     actual_count=None, actual_length=None, message="Invalid classification contract"):
    if ok:
        return
    if diagnostics:
        from common.sanity_validation_diagnostics import raise_rationale
        raise_rationale(code, field, group_index=group_index, actual_count=actual_count, actual_length=actual_length)
    check(False, "INVALID_RATIONALE", message)


def validate_content(value, group, cases, *, diagnostics=False, group_index=None):
    def require(ok, code, field, **details):
        _rationale_check(ok, code, field, diagnostics=diagnostics, group_index=group_index, **details)
    require(isinstance(value, dict) and set(value) in (CONTENT_KEYS, CONTENT_KEYS | {'summary'}),
            'RATIONALE_ENTRY_SHAPE', 'group_rationales')
    reason, ids, refs = value["reason"], value["evidence_ids"], value["reference_groups"]
    reason_length = min(len(reason.strip()),1000000) if isinstance(reason,str) else None
    require(isinstance(reason, str) and 1 <= len(reason.strip()) <= 2000,
            'RATIONALE_REASON', 'reason', actual_length=reason_length)
    if 'summary' in value:
        summary = value['summary']
        summary_length = min(len(summary.strip()),1000000) if isinstance(summary,str) else None
        require(isinstance(summary,str) and 1 <= len(summary.strip()) <= 120,
                'RATIONALE_SUMMARY', 'summary', actual_length=summary_length)
    members = set(group["record_ids"])
    evidence_message = 'Representative IDs must belong to this group'
    require(isinstance(ids,list), 'RATIONALE_EVIDENCE_TYPE', 'evidence_ids', message=evidence_message)
    require(1 <= len(ids) <= 20, 'RATIONALE_EVIDENCE_COUNT', 'evidence_ids',
            actual_count=min(len(ids),1000000), message=evidence_message)
    require(all(isinstance(key,str) for key in ids), 'RATIONALE_EVIDENCE_ITEM_TYPE', 'evidence_ids', message=evidence_message)
    require(len(set(ids)) == len(ids), 'RATIONALE_EVIDENCE_DUPLICATE', 'evidence_ids', message=evidence_message)
    require(set(ids) <= members, 'RATIONALE_EVIDENCE_OUTSIDE_GROUP', 'evidence_ids', message=evidence_message)
    require(isinstance(refs,list), 'RATIONALE_REFERENCE_TYPE', 'reference_groups')
    require(len(refs) <= 20, 'RATIONALE_REFERENCE_COUNT', 'reference_groups', actual_count=min(len(refs),1000000))
    catalog = {case["id"]: case for case in cases}
    seen = set()
    for ref in refs:
        require(isinstance(ref,dict) and set(ref) == {"case_id", "group_id", "reason"},
                'RATIONALE_REFERENCE_ENTRY_SHAPE','reference_groups')
        require(isinstance(ref["case_id"],str) and isinstance(ref["group_id"],str)
              and isinstance(ref["reason"],str) and 1 <= len(ref["reason"].strip()) <= 500,
              'RATIONALE_REFERENCE_ENTRY_VALUE','reference_groups')
        pair = (ref["case_id"], ref["group_id"])
        case = catalog.get(ref["case_id"])
        reference_message = 'Historical group must be an available confirmed example'
        require(case is not None,'RATIONALE_REFERENCE_CASE_UNKNOWN','reference_groups',message=reference_message)
        require(any(g["id"] == ref["group_id"] for g in case["groups"]),
                'RATIONALE_REFERENCE_GROUP_UNKNOWN','reference_groups',message=reference_message)
        require(pair not in seen,'RATIONALE_REFERENCE_DUPLICATE','reference_groups',message=reference_message)
        seen.add(pair)
    return {"reason": reason.strip(), **({'summary':' '.join(value['summary'].split())} if 'summary' in value else {}),
            "evidence_ids": list(ids),
            "reference_groups": [{**ref, "reason": ref["reason"].strip()} for ref in refs]}


def validate_group_rationales(values, groups, cases, reference_ids, *, diagnostics=False):
    _rationale_check(isinstance(values,list) and len(values)==len(groups), 'RATIONALE_COUNT', 'group_rationales',
                     diagnostics=diagnostics, actual_count=min(len(values),1000000) if isinstance(values,list) else None)
    index, result = {group["id"]: group for group in groups}, {}
    used = set()
    for group_index,value in enumerate(values):
        _rationale_check(isinstance(value,dict) and set(value) in
                         (CONTENT_KEYS | {'group_id'}, CONTENT_KEYS | {'group_id','summary'}),
                         'RATIONALE_ENTRY_SHAPE','group_rationales',diagnostics=diagnostics,group_index=group_index)
        key = value["group_id"]
        _rationale_check(isinstance(key,str) and key in index and key not in result,
                         'RATIONALE_GROUP_ID','group_id',diagnostics=diagnostics,group_index=group_index)
        content = validate_content({k: v for k,v in value.items() if k != 'group_id'}, index[key], cases,
                                   diagnostics=diagnostics,group_index=group_index)
        used.update(ref["case_id"] for ref in content["reference_groups"])
        result[key] = content
    _rationale_check(used == set(reference_ids),'RATIONALE_REFERENCES_MISMATCH','reference_ids',
                     diagnostics=diagnostics,message='Global references must equal the per-group references')
    return result


def binding(event, group):
    return {"source_sha256": event["source_sha256"], "cluster_event_id": event["id"],
            "cluster_revision": event["revision"], "group_id": group["id"], "label": group["label"],
            "membership_sha256": digest(sorted(group["record_ids"]))}


def state(event, group, valid_case_ids=None):
    row = event.get("rationales", {}).get(group["id"])
    if not row or not row.get("content"):
        return "MISSING"
    bound = row.get("binding", {})
    current = binding(event, group)
    if (row.get("status") == "STALE" or bound != current
            or not set(row["content"]["evidence_ids"]) <= set(group["record_ids"])
            or valid_case_ids is not None and any(ref["case_id"] not in valid_case_ids
                                                 for ref in row["content"]["reference_groups"])):
        return "STALE"
    return "CONFIRMED" if row.get("status") == "CONFIRMED" else "DRAFT"


def counts(event, valid_case_ids=None):
    result = dict.fromkeys(STATES, 0)
    for group in event["groups"] if event else []:
        result[state(event, group, valid_case_ids)] += 1
    return result


def complete(event):
    return bool(event and event["groups"] and counts(event)["CONFIRMED"] == len(event["groups"]))


def brief(event, group, valid_case_ids=None):
    row = event.get("rationales", {}).get(group["id"], {})
    content = row.get('content', {})
    reason = content.get("reason", "")
    return {"status": state(event, group, valid_case_ids), "reason": reason[:160],
            **({'summary':content['summary']} if 'summary' in content else {}),
            "reason_truncated": len(reason) > 160, "reason_omitted_chars": max(0, len(reason)-160), "source": row.get("source"),
            "evidence_count": len(row.get("content", {}).get("evidence_ids", []))}


def carry(old, event, proposed=None):
    """An unchanged group carries its review with an explicit lineage link."""
    result = {}
    for group in event["groups"]:
        key = group["id"]
        if proposed is not None:
            content = proposed[key]
            source = "AI" if event["model_called"] else "REFERENCE_ENGINE"
            # Until a human changes the content, the immutable proposal event
            # already owns this exact content. Do not duplicate it 100,000 times.
            result[key] = {"content": content, "proposal": {
                "source": source, "event_id": event["id"]}, "source": source, "status": "DRAFT",
                "binding": binding(event, group)}
        elif old and key in old.get("rationales", {}):
            # Content and proposal are immutable values. Copy only the envelope;
            # a SAVE creates a new content object and copies proposal before edit.
            row = dict(old["rationales"][key])
            before = row.get("binding", {})
            after = binding(event, group)
            same = all(before.get(k) == after[k] for k in
                       ("source_sha256", "group_id", "label", "membership_sha256"))
            row["previous_event_id"] = old["id"]
            if same and row["status"] != "STALE":
                row["binding"] = after
            else:
                row["status"] = "STALE"
            result[key] = row
    return result


def adopt(row, event, group):
    row.update(status="CONFIRMED", binding=binding(event, group),
               reviewed_by=event["actor"], reviewed_at=event["at"])


def materialized(row):
    if row is None:
        return None
    result = copy.deepcopy(row)
    for key, default in (("reviewed_by", None), ("reviewed_at", None),
                         ("change_reason", ""), ("previous_event_id", None)):
        result.setdefault(key, default)
    if result.get("proposal") and "content" not in result["proposal"]:
        result["proposal"]["content"] = copy.deepcopy(result["content"])
    return result


def examples(case):
    """Do not fabricate rationale/approval for archived, pre-V2 examples."""
    result = []
    for group in case["groups"]:
        row = materialized(case.get("rationales", {}).get(group["id"]))
        # Model input needs the grouping feedback, not synthetic account names or
        # import-time clocks. Full actor/time audit remains in immutable events.
        if row:
            row = {key: value for key, value in row.items() if key not in
                   ("reviewed_by", "reviewed_at", "edited_by", "edited_at")}
        result.append({"group_id": group["id"], "status": state(case, group), "rationale": row})
    return result
