"""Cross-version / cross-ECO deterministic GCA & sanity violation diffing.

Compares the current report against a prior version/ECO (or PoR) report of the
same block + item_id using exact and normalized-pattern signatures, attaching
the baseline's confirmed group judgment and rule exception to carried-over
violations so engineers focus review effort on genuinely NEW violations.
"""
from __future__ import annotations

from collections import Counter, OrderedDict
import threading

from common.sanity_clustering_advice import evidence
from common.sanity_common import digest
from common.sanity_precluster import (
    batch_record_signatures, record_exact_signature, record_pattern_signature, record_signature_parts,
)
from common.sanity_submission import source_digest
from oa.sanity_workspace_clustering import WorkspaceClusteringStore
from oa.sanity_workspace_core import record_id
from oa.sanity_workspace_sources import hydrate_readonly

# Immutable pair-level signature matching cache keyed by (cur_id, cur_sha, base_id, base_sha).
# Mutable baseline/current judgments and active partition grouping are overlaid per request.
_DIFF_PAIR_CACHE: "OrderedDict[tuple, dict]" = OrderedDict()
_DIFF_PAIR_LOCK = threading.Lock()
_DIFF_PAIR_MAX = 16


def _load_report_records(db, report_payload: dict) -> list[dict]:
    if report_payload.get("source_storage") == "PARTS_V2":
        report_payload = hydrate_readonly(db, report_payload)
    return evidence({"report": report_payload})


def _pair_match_data(db, current_report: dict, base_report: dict) -> dict:
    key = (
        current_report["id"], source_digest(current_report),
        base_report["id"], source_digest(base_report),
    )
    with _DIFF_PAIR_LOCK:
        cached = _DIFF_PAIR_CACHE.get(key)
        if cached is not None:
            _DIFF_PAIR_CACHE.move_to_end(key)
            return cached

    cur_records = _load_report_records(db, current_report)
    base_records = _load_report_records(db, base_report)

    base_parts_list, base_exact_sigs, base_pat_sigs = batch_record_signatures(
        base_records, base_report, include_exact=True, include_pattern=True
    )
    base_exact_rids: dict[str, list[str]] = {}
    base_pat_rids: dict[str, list[str]] = {}
    base_exact_counts: Counter[str] = Counter()
    base_exact_meta: dict[str, dict] = {}

    for idx, rec in enumerate(base_records):
        rid = rec["id"]
        exact_sig = base_exact_sigs[idx]
        pat_sig = base_pat_sigs[idx]
        parts = base_parts_list[idx]
        base_exact_counts[exact_sig] += 1
        base_exact_rids.setdefault(exact_sig, []).append(rid)
        base_pat_rids.setdefault(pat_sig, []).append(rid)
        if exact_sig not in base_exact_meta:
            base_exact_meta[exact_sig] = {
                "rule_code": parts["rule_code"],
                "mode": parts["mode"],
                "object": parts["object"],
                "template": parts["template"],
            }

    rule_stats: dict[str, dict] = {}
    cur_matches: list[tuple[str, str, str | None]] = []
    seen_base_exact: set[str] = set()
    new_count = carried_count = exact_count = pattern_count = 0

    cur_parts_list, cur_exact_sigs, cur_pat_sigs = batch_record_signatures(
        cur_records, current_report, include_exact=True, include_pattern=True
    )
    for idx, rec in enumerate(cur_records):
        exact_sig = cur_exact_sigs[idx]
        pat_sig = cur_pat_sigs[idx]
        parts = cur_parts_list[idx]
        code = parts["rule_code"] or "UNSPECIFIED"
        stat = rule_stats.setdefault(code, {"rule_code": code, "new": 0, "carried_over": 0, "resolved": 0})
        if exact_sig in base_exact_rids:
            seen_base_exact.add(exact_sig)
            carried_count += 1
            exact_count += 1
            stat["carried_over"] += 1
            cur_matches.append((rec["id"], "EXACT", exact_sig))
        elif pat_sig in base_pat_rids:
            carried_count += 1
            pattern_count += 1
            stat["carried_over"] += 1
            cur_matches.append((rec["id"], "PATTERN", pat_sig))
        else:
            new_count += 1
            stat["new"] += 1
            cur_matches.append((rec["id"], "NEW", None))

    resolved_count = 0
    resolved_raw: list[tuple[str, dict, int]] = []
    for sig, count in base_exact_counts.items():
        if sig not in seen_base_exact:
            resolved_count += count
            meta = base_exact_meta[sig]
            code = meta["rule_code"] or "UNSPECIFIED"
            stat = rule_stats.setdefault(code, {"rule_code": code, "new": 0, "carried_over": 0, "resolved": 0})
            stat["resolved"] += count
            if len(resolved_raw) < 25:
                resolved_raw.append((sig, meta, count))

    by_rule = sorted(rule_stats.values(), key=lambda r: (-r["new"], -r["carried_over"], r["rule_code"]))
    entry = {
        "total": len(cur_records),
        "new_count": new_count,
        "carried_count": carried_count,
        "exact_count": exact_count,
        "pattern_count": pattern_count,
        "resolved_count": resolved_count,
        "by_rule": by_rule,
        "base_exact_rids": base_exact_rids,
        "base_pat_rids": base_pat_rids,
        "cur_matches": cur_matches,
        "resolved_raw": resolved_raw,
    }
    with _DIFF_PAIR_LOCK:
        _DIFF_PAIR_CACHE[key] = entry
        _DIFF_PAIR_CACHE.move_to_end(key)
        while len(_DIFF_PAIR_CACHE) > _DIFF_PAIR_MAX:
            _DIFF_PAIR_CACHE.popitem(last=False)
    return entry


def _baseline_judgments(db, report_id: str) -> dict[str, dict]:
    """Return baseline group judgments keyed by group_id."""
    rows = db.execute(
        "SELECT e.payload FROM {oa} h JOIN {oa} e ON e.record_id=h.workspace_pipeline_event_ref "
        "WHERE h.record_type='WS_GROUP_REVIEW' AND h.workspace_pipeline_report_ref=%s",
        (record_id("WS_REPORT", report_id),),
    ).fetchall()
    result = {}
    for row in rows:
        ev = row["payload"]
        gid = ev.get("group_id")
        if gid:
            result[gid] = {
                "group_id": gid,
                "label": (ev.get("group_snapshot") or {}).get("label", gid),
                "conclusion": ev.get("conclusion"),
                "reason": (ev.get("reason") or "")[:300],
                "exception": ev.get("exception"),
                "record_ids": (ev.get("group_snapshot") or {}).get("record_ids") or [],
            }
    return result


def list_baseline_candidates(ws, user_id: str, block_id: str, current_report: dict) -> list[dict]:
    """List other reports in the same block & item_id ordered by relevance (PoR first, then latest)."""
    block, _ = ws.access(user_id, block_id)
    por_version_id = (block.get("state") or {}).get("por_version_id")
    item_id = current_report.get("item_id")
    current_id = current_report["id"]
    rows = ws.db.execute(
        "SELECT r.payload, r.created_at, v.payload AS version_payload "
        "FROM {oa} r LEFT JOIN {oa} v ON v.record_id=r.workspace_version_ref "
        "WHERE r.record_type='WS_REPORT' AND r.workspace_block_ref=%s "
        "AND r.payload->>'item_id'=%s AND r.payload->>'id'<>%s "
        "ORDER BY r.created_at DESC LIMIT 30",
        (record_id("WS_BLOCK", block_id), item_id, current_id),
    ).fetchall()
    candidates = []
    for row in rows:
        payload = row["payload"]
        ver = row["version_payload"] or {}
        is_por = bool(por_version_id and payload.get("version_id") == por_version_id)
        candidates.append({
            "report_id": payload["id"],
            "version_id": payload.get("version_id"),
            "eco": payload.get("eco"),
            "net_ver": ver.get("net_ver"),
            "revision": ver.get("revision"),
            "layout": ver.get("layout"),
            "record_count": payload.get("record_count", 0),
            "is_por": is_por,
            "created_at": row["created_at"].isoformat() if row["created_at"] else None,
        })
    candidates.sort(key=lambda item: (not item["is_por"], item["created_at"] or ""), reverse=False)
    # Put PoR first, then newest created_at descending
    por_items = [c for c in candidates if c["is_por"]]
    other_items = sorted([c for c in candidates if not c["is_por"]], key=lambda c: c["created_at"] or "", reverse=True)
    return por_items + other_items


def compute_diff(
    ws,
    user_id: str,
    block_id: str,
    version_id: str,
    report_id: str,
    *,
    baseline_report_id: str | None = None,
    include_record_map: bool = False,
) -> dict:
    """Compute cross-version/ECO GCA violation diff for a report."""
    current_report = ws.report(user_id, block_id, version_id, report_id, hydrate_source=False)
    baselines = list_baseline_candidates(ws, user_id, block_id, current_report)
    if not baselines:
        return {
            "available": False,
            "reason": "NO_BASELINE",
            "baselines": [],
            "baseline": None,
            "summary": {"total": current_report.get("record_count", 0), "new": current_report.get("record_count", 0),
                        "carried_over": 0, "resolved": 0, "exact_matches": 0, "pattern_matches": 0},
            "by_rule": [],
            "by_group": {},
            "resolved_samples": [],
        }

    chosen = None
    if baseline_report_id:
        chosen = next((b for b in baselines if b["report_id"] == baseline_report_id), None)
    if chosen is None:
        chosen = baselines[0]

    base_report = ws.report(user_id, block_id, chosen["version_id"], chosen["report_id"], hydrate_source=False)
    pair = _pair_match_data(ws.db, current_report, base_report)

    base_judgments = _baseline_judgments(ws.db, base_report["id"])
    # Map baseline record_id -> judgment
    base_rec_judgment: dict[str, dict] = {}
    for j in base_judgments.values():
        summary_j = {
            "group_id": j["group_id"],
            "label": j["label"],
            "conclusion": j["conclusion"],
            "reason": j["reason"],
            "has_exception": j["exception"] is not None,
            "exception": j["exception"],
        }
        for rid in j["record_ids"]:
            base_rec_judgment[rid] = summary_j

    def _sig_judgment(sig_map: dict[str, list[str]], sig: str) -> dict | None:
        for brid in sig_map.get(sig, ()):
            j = base_rec_judgment.get(brid)
            if j is not None:
                return j
        return None

    exact_judgment_cache: dict[str, dict | None] = {}
    pat_judgment_cache: dict[str, dict | None] = {}
    record_status: dict[str, dict] = {}
    for rid, kind, sig in pair["cur_matches"]:
        if kind == "EXACT":
            if sig not in exact_judgment_cache:
                exact_judgment_cache[sig] = _sig_judgment(pair["base_exact_rids"], sig)
            record_status[rid] = {
                "status": "CARRIED_OVER",
                "match_kind": "EXACT",
                "prior": exact_judgment_cache[sig],
            }
        elif kind == "PATTERN":
            if sig not in pat_judgment_cache:
                pat_judgment_cache[sig] = _sig_judgment(pair["base_pat_rids"], sig)
            record_status[rid] = {
                "status": "CARRIED_OVER",
                "match_kind": "PATTERN",
                "prior": pat_judgment_cache[sig],
            }
        else:
            record_status[rid] = {"status": "NEW", "match_kind": None, "prior": None}

    resolved_samples = []
    for sig, meta, count in pair["resolved_raw"]:
        if sig not in exact_judgment_cache:
            exact_judgment_cache[sig] = _sig_judgment(pair["base_exact_rids"], sig)
        resolved_samples.append({**meta, "prior_judgment": exact_judgment_cache[sig], "count": count})

    new_count = pair["new_count"]
    carried_count = pair["carried_count"]
    exact_count = pair["exact_count"]
    pattern_count = pair["pattern_count"]
    resolved_count = pair["resolved_count"]

    # Per-group summary for current report's active partition (if any)
    by_group: dict[str, dict] = {}
    eligible_carry_over_groups = 0
    eligible_carry_over_records = 0
    eligible_exact_groups = 0
    eligible_exact_records = 0
    current_cluster, _ = WorkspaceClusteringStore(ws.db, ws=ws).current(report_id)
    current_judgments = _baseline_judgments(ws.db, report_id) if current_cluster else {}
    if current_cluster and current_cluster.get("groups"):
        for grp in current_cluster["groups"]:
            rids = grp.get("record_ids", [])
            g_new = g_carried = g_exact = g_pattern = g_judged = 0
            prior_conclusions: Counter[str] = Counter()
            prior_sample = None
            for rid in rids:
                info = record_status.get(rid)
                if not info or info["status"] == "NEW":
                    g_new += 1
                else:
                    g_carried += 1
                    if info.get("match_kind") == "EXACT":
                        g_exact += 1
                    else:
                        g_pattern += 1
                    prior = info.get("prior")
                    if prior and prior.get("conclusion") in ("PASS", "FAIL"):
                        g_judged += 1
                        prior_conclusions[prior["conclusion"]] += 1
                        if prior_sample is None:
                            prior_sample = prior
            unanimous = (
                bool(rids)
                and g_new == 0
                and g_judged == len(rids)
                and len(prior_conclusions) == 1
            )
            cur_j = current_judgments.get(grp["id"])
            already_judged = bool(
                cur_j
                and cur_j.get("conclusion") in ("PASS", "FAIL")
                and sorted(cur_j.get("record_ids") or []) == sorted(rids)
            )
            carry_pending = bool(unanimous and not already_judged)
            carry_conclusion = next(iter(prior_conclusions)) if unanimous else None
            carry_exact_only = bool(unanimous and g_exact == len(rids))
            if carry_pending:
                eligible_carry_over_groups += 1
                eligible_carry_over_records += len(rids)
                if carry_exact_only:
                    eligible_exact_groups += 1
                    eligible_exact_records += len(rids)
            by_group[grp["id"]] = {
                "new_count": g_new,
                "carried_over_count": g_carried,
                "exact_count": g_exact,
                "pattern_count": g_pattern,
                "status": "NEW" if g_carried == 0 else "CARRIED_OVER" if g_new == 0 else "MIXED",
                "prior_conclusions": dict(prior_conclusions),
                "prior_sample": prior_sample,
                "carry_over_eligible": unanimous,
                "carry_over_pending": carry_pending,
                "carry_over_exact_only": carry_exact_only,
                "carry_over_conclusion": carry_conclusion,
            }

    by_rule = pair["by_rule"]
    result = {
        "available": True,
        "baselines": baselines,
        "baseline": chosen,
        "summary": {
            "total": pair["total"],
            "new": new_count,
            "carried_over": carried_count,
            "resolved": resolved_count,
            "exact_matches": exact_count,
            "pattern_matches": pattern_count,
            "eligible_carry_over_groups": eligible_carry_over_groups,
            "eligible_carry_over_records": eligible_carry_over_records,
            "eligible_exact_groups": eligible_exact_groups,
            "eligible_exact_records": eligible_exact_records,
        },
        "by_rule": by_rule,
        "by_group": by_group,
        "resolved_samples": resolved_samples,
    }
    if include_record_map:
        result["record_status"] = record_status
    return result
