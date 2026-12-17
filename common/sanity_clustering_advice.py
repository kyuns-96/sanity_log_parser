"""Pure clustering SDK contract and validation, shared without OA stores or DB."""
from abc import ABC, abstractmethod
from collections import Counter
import re

from common.sanity_clustering import assignment, check, validate_rules
from common.sanity_common import digest
from common.sanity_integration_contracts import AdvisorContext, ClusteringCase, ClusteringProposalV2
import common.sanity_workspace_rationale as rationale

# Resource guards, not the expected/business report size.
MAX_RECORDS, MAX_GROUPS = 1000000, 1000000
_GROUP_ID_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,99}")
_HARMLESS_GROUP_KEYS = frozenset(("count", "record_count", "size", "rule_code", "code"))


def evidence(context):
    records = context["report"].get("records", [])
    check(len(records) <= MAX_RECORDS, "CLUSTER_LIMIT", "Explicitly extend the complete-input limit")
    check(len(records) == context["report"].get("record_count"), "STATE_CORRUPT")
    ids = [record.get("id") for record in records]
    check(all(isinstance(key, str) and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}", key) for key in ids)
          and len(set(ids)) == len(ids), "STATE_CORRUPT", "Evidence IDs must be unique and original")
    return records


def _partition_fail(code, field, *, diagnostics=False, message="Every original evidence must occur in exactly one group", **details):
    if diagnostics:
        from common.sanity_validation_diagnostics import raise_partition
        raise_partition(code, field, message=message, **details)
    check(False, "INVALID_PARTITION", message)


def partition(groups, records, *, diagnostics=False):
    if not isinstance(groups, list):
        _partition_fail("PARTITION_GROUPS_TYPE", "groups", diagnostics=diagnostics)
    if not (1 <= len(groups) <= MAX_GROUPS):
        _partition_fail("PARTITION_GROUPS_COUNT", "groups", diagnostics=diagnostics, actual_count=len(groups))
    expected, seen, result, names = {record["id"] for record in records}, [], [], set()
    for group_index, group in enumerate(groups):
        if not isinstance(group, dict) or set(group) != {"id", "label", "record_ids"}:
            _partition_fail("PARTITION_GROUP_SHAPE", "groups", diagnostics=diagnostics, group_index=group_index)
        key, label, ids = group["id"], group["label"], group["record_ids"]
        if not isinstance(key, str) or not _GROUP_ID_RE.fullmatch(key):
            _partition_fail("PARTITION_GROUP_ID", "id", diagnostics=diagnostics, group_index=group_index,
                            actual_length=len(key) if isinstance(key, str) else None)
        if key in names:
            _partition_fail("PARTITION_GROUP_ID_DUPLICATE", "id", diagnostics=diagnostics, group_index=group_index)
        if not isinstance(label, str) or not (1 <= len(label.strip()) <= 120):
            _partition_fail("PARTITION_LABEL", "label", diagnostics=diagnostics, group_index=group_index,
                            actual_length=len(label.strip()) if isinstance(label, str) else None)
        if not isinstance(ids, list):
            _partition_fail("PARTITION_RECORD_IDS_TYPE", "record_ids", diagnostics=diagnostics, group_index=group_index)
        if not ids:
            _partition_fail("PARTITION_RECORD_IDS_EMPTY", "record_ids", diagnostics=diagnostics, group_index=group_index, actual_count=0)
        if not all(isinstance(rid, str) for rid in ids):
            _partition_fail("PARTITION_RECORD_ID_TYPE", "record_ids", diagnostics=diagnostics, group_index=group_index, actual_count=len(ids))
        names.add(key); seen.extend(ids)
        result.append({"id": key, "label": label.strip(), "record_ids": sorted(ids)})
    seen_set = set(seen)
    if len(seen) != len(seen_set) or seen_set != expected:
        counts = Counter(seen)
        duplicates = sorted(rid for rid, cnt in counts.items() if cnt > 1)
        missing = sorted(expected - seen_set)
        unknown = sorted(seen_set - expected)
        code = ("PARTITION_DUPLICATE_IDS" if duplicates else
                "PARTITION_MISSING_IDS" if missing else
                "PARTITION_UNKNOWN_IDS")
        _partition_fail(
            code, "record_ids", diagnostics=diagnostics,
            expected_count=len(expected), actual_count=len(seen),
            missing_count=len(missing), duplicate_count=len(duplicates), unknown_count=len(unknown),
            mismatch={"missing": missing, "duplicates": duplicates, "unknown": unknown},
        )
    return sorted(result, key=lambda group: group["id"])


def normalize_clustering_reply(value, records, *, real_to_alias=None, citations=None):
    """Lossless, meaning-preserving cleanup of superficial model formatting quirks.

    Never fabricates missing records, never breaks cross-group duplicate ties,
    never drops unknown/hallucinated IDs, and never weakens rule-code isolation.
    """
    if not isinstance(value, dict):
        return value, citations

    out = dict(value)
    out_citations = [dict(c) if isinstance(c, dict) else c for c in citations] if isinstance(citations, list) else citations
    alias_map = real_to_alias or {}
    expected = {r["id"] for r in records if isinstance(r, dict) and isinstance(r.get("id"), str)}

    def _map_id(rid):
        if not isinstance(rid, str):
            return rid
        cleaned = rid.strip()
        return alias_map.get(cleaned, cleaned)

    # 1. Optional lossless conversion from record->group `assignments` map to `groups[*].record_ids`.
    if isinstance(out.get("assignments"), dict) and isinstance(out.get("groups"), list):
        raw_groups = out["groups"]
        if (raw_groups and all(isinstance(g, dict) and isinstance(g.get("id"), str)
                               and (not g.get("record_ids")) for g in raw_groups)):
            by_gid = {g["id"]: [] for g in raw_groups}
            all_valid = True
            for raw_rid, raw_gid in out["assignments"].items():
                if not isinstance(raw_rid, str) or not isinstance(raw_gid, str):
                    all_valid = False
                    break
                if raw_gid in by_gid:
                    by_gid[raw_gid].append(_map_id(raw_rid))
                else:
                    all_valid = False
                    break
            if all_valid:
                out["groups"] = [{**g, "record_ids": by_gid[g["id"]]} for g in raw_groups]
                out.pop("assignments", None)

    raw_groups = out.get("groups")
    if not isinstance(raw_groups, list):
        return out, out_citations

    # 2. Build 1:1 safe local group-ID map for non-ASCII/special-char/overlong temporary IDs.
    used_valid_ids = {
        g["id"] for g in raw_groups
        if isinstance(g, dict) and isinstance(g.get("id"), str) and _GROUP_ID_RE.fullmatch(g["id"])
    }
    gid_map = {}
    seq = 1
    for g in raw_groups:
        if not isinstance(g, dict) or not isinstance(g.get("id"), str):
            continue
        raw_id = g["id"]
        if _GROUP_ID_RE.fullmatch(raw_id) or raw_id in gid_map:
            continue
        stripped = raw_id.strip()
        if not stripped:
            continue
        if _GROUP_ID_RE.fullmatch(stripped) and stripped not in used_valid_ids:
            safe_id = stripped
        else:
            while f"g{seq}" in used_valid_ids:
                seq += 1
            safe_id = f"g{seq}"
            seq += 1
        used_valid_ids.add(safe_id)
        gid_map[raw_id] = safe_id

    # 3. Clean group shape (known harmless metadata keys), label length (<=120), IDs, and intra-group duplicates.
    new_groups = []
    for g in raw_groups:
        if not isinstance(g, dict):
            new_groups.append(g)
            continue
        item = dict(g)
        if {"id", "label", "record_ids"} <= set(item) <= {"id", "label", "record_ids"} | _HARMLESS_GROUP_KEYS:
            item = {"id": item["id"], "label": item["label"], "record_ids": item["record_ids"]}
        if isinstance(item.get("id"), str) and item["id"] in gid_map:
            item["id"] = gid_map[item["id"]]
        if isinstance(item.get("label"), str):
            compact = " ".join(item["label"].split())
            if compact:
                item["label"] = compact[:120].rstrip() if len(compact) > 120 else compact
        if isinstance(item.get("record_ids"), list) and all(isinstance(rid, str) for rid in item["record_ids"]):
            mapped = [_map_id(rid) for rid in item["record_ids"]]
            # Deduplicate strictly within the same group; cross-group duplicates remain untouched.
            item["record_ids"] = list(dict.fromkeys(mapped))
        new_groups.append(item)

    # 4. Drop empty placeholder groups ONLY when the remaining groups already form an exact 100% partition.
    empty_ids = set()
    non_empty = []
    for g in new_groups:
        if isinstance(g, dict) and isinstance(g.get("record_ids"), list) and len(g["record_ids"]) == 0:
            if isinstance(g.get("id"), str):
                empty_ids.add(g["id"])
        else:
            non_empty.append(g)
    if empty_ids and non_empty:
        remaining_seen = [
            rid for g in non_empty
            if isinstance(g, dict) and isinstance(g.get("record_ids"), list)
            for rid in g["record_ids"] if isinstance(rid, str)
        ]
        if len(remaining_seen) == len(set(remaining_seen)) and set(remaining_seen) == expected:
            new_groups = non_empty
        else:
            empty_ids = set()

    out["groups"] = new_groups
    members_by_gid = {
        g["id"]: set(g["record_ids"])
        for g in new_groups
        if isinstance(g, dict) and isinstance(g.get("id"), str)
        and isinstance(g.get("record_ids"), list) and all(isinstance(r, str) for r in g["record_ids"])
    }

    # 5. Synchronize group_rationales (group_id mapping, evidence_id mapping, empty-group drop).
    if isinstance(out.get("group_rationales"), list):
        new_rats = []
        used_case_ids = set()
        for rat in out["group_rationales"]:
            if not isinstance(rat, dict):
                new_rats.append(rat)
                continue
            item = dict(rat)
            if isinstance(item.get("group_id"), str) and item["group_id"] in gid_map:
                item["group_id"] = gid_map[item["group_id"]]
            if empty_ids and item.get("group_id") in empty_ids:
                continue
            if isinstance(item.get("evidence_ids"), list) and all(isinstance(eid, str) for eid in item["evidence_ids"]):
                mapped_eids = [_map_id(eid) for eid in item["evidence_ids"]]
                members = members_by_gid.get(item.get("group_id"))
                # Only dedup/cap to 20 representative IDs when every cited ID belongs to this group.
                if members is not None and mapped_eids and set(mapped_eids) <= members:
                    item["evidence_ids"] = list(dict.fromkeys(mapped_eids))[:20]
                else:
                    item["evidence_ids"] = mapped_eids
            if isinstance(item.get("reference_groups"), list):
                for ref in item["reference_groups"]:
                    if isinstance(ref, dict) and isinstance(ref.get("case_id"), str):
                        used_case_ids.add(ref["case_id"])
            new_rats.append(item)
        out["group_rationales"] = new_rats
        if empty_ids and isinstance(out.get("reference_ids"), list):
            out["reference_ids"] = [cid for cid in out["reference_ids"] if cid in used_case_ids]

    # 6. Synchronize preserved_citations target_id with normalized/dropped group IDs.
    if isinstance(out_citations, list):
        new_cites = []
        for cite in out_citations:
            if not isinstance(cite, dict):
                new_cites.append(cite)
                continue
            item = dict(cite)
            if isinstance(item.get("target_id"), str) and item["target_id"] in gid_map:
                item["target_id"] = gid_map[item["target_id"]]
            if empty_ids and item.get("target_id") in empty_ids:
                continue
            new_cites.append(item)
        out_citations = new_cites

    return out, out_citations


def identity_fields_valid(fields, records):
    check(records, "CLUSTER_BLOCKED", "No received evidence to group")
    validate_rules([{"identity_fields": fields, "where": {}, "reason": "Workspace grouping identity",
                     "evidence_ids": [records[0]["id"]]}])
    check(not any(record["fields"].get("mode") for record in records) or "mode" in fields,
          "INVALID_CLUSTER", "Known modes must remain part of clustering identity")
    return sorted(fields)


def signature(record, fields, scope, report_rule):
    rule = {"identity_fields": fields, "where": {}, "reason": "Confirmed identity", "evidence_ids": [record["id"]]}
    value = assignment(record["fields"], scope, [rule])
    return digest([report_rule, value["identity"]]) if value["group_id"] else None


class ClusteringAdvisor(ABC):
    @abstractmethod
    def propose(self, context: AdvisorContext, cases: list[ClusteringCase],
                identity_fields: list[str]) -> ClusteringProposalV2:
        """Return a V2 proposal without changing inputs or recording approval.

        No prior case is required. Assign every original record exactly once and
        supply its group's rationale. Each group must contain one rule code;
        label it as RULE_CODE · short description. The caller validates new company outputs
        with validate_clustering_advice(..., require_rationales=True). This hook
        does not connect a company SDK to the OA workspace or a VWP worker.
        """


def validate_clustering_advice(value, context, cases, *, require_rationales=False):
    keys = {"groups", "reason", "reference_ids"}
    check(isinstance(value, dict) and set(value) in (keys, keys | {"group_rationales"}), "INVALID_ADVICE")
    if require_rationales and "group_rationales" not in value:
        from common.sanity_validation_diagnostics import raise_rationale
        raise_rationale('RATIONALE_MISSING', 'group_rationales')
    check(isinstance(value["reason"], str) and 1 <= len(value["reason"].strip()) <= 2000, "INVALID_ADVICE")
    refs = value["reference_ids"]
    check(isinstance(refs, list) and all(isinstance(key, str) for key in refs)
          and len(set(refs)) == len(refs) and set(refs) <= {case["id"] for case in cases}, "INVALID_ADVICE")
    check(len(refs) <= 100, "CASE_LIMIT")
    records = evidence(context)
    from common.sanity_rule_groups import enforce, split_modes
    groups, split_rationales = split_modes(partition(value["groups"], records, diagnostics=require_rationales),
                                           value.get("group_rationales"), records)
    groups = enforce(groups, records, context['report'])
    if "group_rationales" in value:
        value = {**value, "group_rationales": split_rationales}
        rationale.validate_group_rationales(value["group_rationales"], groups, cases, refs, diagnostics=require_rationales)
    return {**value, "groups": groups}
