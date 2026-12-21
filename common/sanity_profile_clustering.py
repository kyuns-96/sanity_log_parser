"""Rule-level profile extraction, zero-wait deterministic triage grouping, and AI rule application.

Instead of asking an LLM to copy 10,000+ record IDs across dozens of leaf calls
(which causes latency and repeated INVALID_PARTITION errors), this module:
  1. Summarizes each rule_code into a compact statistical & template profile.
  2. Builds zero-wait deterministic triage groups (reusing prior confirmed ECO groups when available).
  3. Deterministically executes declarative AI grouping rules returned per rule_code,
     guaranteeing 100% lossless record coverage and strict rule_code isolation.
"""
from __future__ import annotations

from collections import Counter, defaultdict
import re
from typing import Any

from common.sanity_common import digest
from common.sanity_precluster import (
    batch_record_signatures,
    hierarchy_prefix,
    precluster_records,
    record_signature_parts,
)
from common.sanity_rule_groups import rule_code as extract_rule_code

_PATH_TOKEN_RE = re.compile(r"[A-Za-z][A-Za-z0-9_]{2,31}")
_TRAILING_NUM_RE = re.compile(r"\d+$")
_GENERIC_PATH_TOKENS = frozenset({
    "top", "sub", "inst", "cell", "pin", "net", "port", "reg", "ff", "buf", "inv",
    "mux", "and", "or", "nand", "nor", "xor", "out", "in", "data", "sig", "wire",
    "u_top", "u_core", "core", "block", "blk", "chip", "soc", "sys", "wrapper",
    "wrap", "logic", "ctrl", "ctl", "unit", "mod", "module", "gen", "bit", "bus",
})


def _extract_domain_tokens(obj: str) -> list[str]:
    """Extract meaningful sub-module / domain tokens from an EDA object path."""
    if not obj:
        return []
    seen: set[str] = set()
    out: list[str] = []
    # Prefer normalized path segments and underscore-split words (e.g. u_sram_0 -> sram)
    for seg in obj.split("/")[:4]:
        for raw_tok in _PATH_TOKEN_RE.findall(seg):
            cleaned = _TRAILING_NUM_RE.sub("", raw_tok).lower().strip("_")
            if cleaned.startswith("u_") and len(cleaned) > 3:
                cleaned = cleaned[2:]
            if len(cleaned) < 2 or cleaned in _GENERIC_PATH_TOKENS or cleaned in seen:
                continue
            seen.add(cleaned)
            out.append(cleaned)
    return out


def _group_by_rule(records: list[dict], report: dict) -> dict[str, list[dict]]:
    by_rule: dict[str, list[dict]] = {}
    for rec in records:
        code = extract_rule_code(rec, report)
        by_rule.setdefault(code, []).append(rec)
    return by_rule


def _clean_label(rule_code: str, desc: str) -> str:
    body = " ".join((desc or "").split()).strip()
    for sep in (" · ", " - ", ": ", " "):
        if body.startswith(rule_code + sep):
            body = body[len(rule_code + sep) :].strip()
            break
    if body == rule_code or not body:
        body = "패턴 그룹"
    prefix = f"{rule_code} · "
    return (prefix + body[: max(1, 120 - len(prefix))].rstrip())[:120]


def _make_group_id(prefix: str, rule_code: str, key: Any, used: set[str]) -> str:
    base = f"{prefix}-{digest([rule_code, key])[:24]}"
    gid = base
    seq = 1
    while gid in used:
        gid = f"{base}-{seq}"
        seq += 1
    used.add(gid)
    return gid


def _representative_ids(recs: list[dict], limit: int = 5) -> list[str]:
    return [r["id"] for r in recs[: max(1, min(limit, 20))]]


def _prior_match_group(info: dict | None, rule_code: str) -> tuple[str, str, str] | None:
    """Return (prior_group_id, prior_label, conclusion) if a CARRIED_OVER record has a confirmed prior."""
    if not info or info.get("status") != "CARRIED_OVER":
        return None
    prior = info.get("prior")
    if not isinstance(prior, dict):
        return None
    conclusion = prior.get("conclusion")
    gid = prior.get("group_id")
    if conclusion not in ("PASS", "FAIL") or not isinstance(gid, str) or not gid:
        return None
    label = str(prior.get("label") or gid)
    return (gid, label, conclusion)


def partition_carry_over_records(
    records: list[dict],
    report: dict,
    diff_record_status: dict[str, dict] | None,
) -> tuple[list[dict], list[dict], list[dict]]:
    """Separate records with confirmed prior ECO judgments into carry-over groups.

    Returns ``(carry_groups, carry_rationales, remaining_records)``.
    Every returned group respects strict ``rule_code`` isolation.
    """
    if not diff_record_status:
        return [], [], list(records)

    carry_buckets: dict[tuple[str, str], dict] = {}
    remaining: list[dict] = []
    for rec in records:
        code = extract_rule_code(rec, report)
        prior_key = _prior_match_group(diff_record_status.get(rec["id"]), code)
        if prior_key is None:
            remaining.append(rec)
            continue
        prior_gid, prior_label, prior_conclusion = prior_key
        key = (code, prior_gid)
        bucket = carry_buckets.get(key)
        if bucket is None:
            bucket = {
                "rule_code": code,
                "prior_gid": prior_gid,
                "prior_label": prior_label,
                "conclusion": prior_conclusion,
                "exact_count": 0,
                "pattern_count": 0,
                "records": [],
                "prior_reason": str((diff_record_status[rec["id"]].get("prior") or {}).get("reason") or ""),
            }
            carry_buckets[key] = bucket
        bucket["records"].append(rec)
        if diff_record_status[rec["id"]].get("match_kind") == "EXACT":
            bucket["exact_count"] += 1
        else:
            bucket["pattern_count"] += 1

    groups: list[dict] = []
    rationales: list[dict] = []
    used_ids: set[str] = set()
    for (_, _), bucket in sorted(
        carry_buckets.items(),
        key=lambda item: (item[1]["rule_code"], -len(item[1]["records"]), item[1]["prior_gid"]),
    ):
        recs = bucket["records"]
        code = bucket["rule_code"]
        gid = _make_group_id("co", code, [bucket["prior_gid"], len(recs)], used_ids)
        label = _clean_label(code, bucket["prior_label"])
        match_desc = (
            f"EXACT 일치 {bucket['exact_count']}건"
            if bucket["pattern_count"] == 0
            else f"EXACT {bucket['exact_count']}건 · 패턴 일치 {bucket['pattern_count']}건"
        )
        summary = f"[이전 ECO {bucket['conclusion']} 일치] {match_desc} (총 {len(recs)}건)"[:120]
        prior_note = f" 직전 근거: {bucket['prior_reason'][:300]}" if bucket["prior_reason"] else ""
        reason = (
            f"이전 기준 버전에서 '{bucket['prior_label']}'({bucket['conclusion']})로 확정된 위반과 "
            f"동일한 {code} 로그 {len(recs)}건({match_desc})을 자동 매핑했습니다.{prior_note} "
            "조건 변화가 없는지 확인 후 1클릭 승계 또는 개별 검토를 진행하세요."
        )[:2000]
        groups.append({"id": gid, "label": label, "record_ids": sorted(r["id"] for r in recs)})
        rationales.append({
            "group_id": gid,
            "summary": summary,
            "reason": reason,
            "evidence_ids": _representative_ids(recs),
            "reference_groups": [],
        })
    return groups, rationales, remaining


def build_rule_profiles(
    records: list[dict],
    report: dict,
    *,
    diff_record_status: dict[str, dict] | None = None,
    max_patterns: int = 15,
    max_hierarchies: int = 12,
    max_tokens: int = 12,
) -> list[dict]:
    """Build compact per-rule statistical & pattern profiles suitable for 1-shot AI grouping."""
    by_rule = _group_by_rule(records, report)
    profiles: list[dict] = []

    for code, rule_records in sorted(by_rule.items(), key=lambda kv: (-len(kv[1]), kv[0])):
        total = len(rule_records)
        precomputed = batch_record_signatures(
            rule_records, report, include_exact=False, include_pattern=True
        )
        parts_list = precomputed[0]
        buckets = precluster_records(rule_records, report, max_samples=2, _precomputed=precomputed)
        hier_counts: Counter[str] = Counter()
        mode_counts: Counter[str] = Counter()
        sev_counts: Counter[str] = Counter()
        token_counts: Counter[str] = Counter()
        new_cnt = carried_cnt = 0

        for idx, rec in enumerate(rule_records):
            parts = parts_list[idx]
            hp = parts["hierarchy_prefix"] or hierarchy_prefix(parts["object"], depth=1) or "(root)"
            hier_counts[hp] += 1
            if parts["mode"]:
                mode_counts[parts["mode"]] += 1
            if parts["severity"]:
                sev_counts[parts["severity"]] += 1
            for tok in _extract_domain_tokens(parts["object"]):
                token_counts[tok] += 1
            if diff_record_status is not None:
                st = diff_record_status.get(rec["id"])
                if st and st.get("status") == "CARRIED_OVER":
                    carried_cnt += 1
                else:
                    new_cnt += 1

        def _top_list(counter: Counter[str], limit: int) -> list[dict]:
            return [
                {"value": k, "count": c, "pct": round((c / total) * 100)}
                for k, c in counter.most_common(limit)
            ]

        ranked_buckets = sorted(buckets, key=lambda b: (-b["count"], b["signature"]))
        top_patterns = []
        covered_by_top = 0
        for idx, b in enumerate(ranked_buckets[:max_patterns]):
            covered_by_top += b["count"]
            sample_raw = (b["sample_records"][0]["raw_excerpt"][:200] if b["sample_records"] else "")
            top_patterns.append({
                "pattern_id": f"p{idx}",
                "signature": b["signature"],
                "count": b["count"],
                "pct": round((b["count"] / total) * 100),
                "mode": b["mode"],
                "severity": b["severity"],
                "hierarchy_prefix": b["hierarchy_prefix"],
                "template": b["template"][:200],
                "sample_objects": b["sample_objects"][:3],
                "sample_raw": sample_raw,
            })

        profiles.append({
            "rule_code": code,
            "total_count": total,
            "new_count": new_cnt if diff_record_status is not None else total,
            "carried_over_count": carried_cnt,
            "pattern_count": len(ranked_buckets),
            "top_hierarchies": _top_list(hier_counts, max_hierarchies),
            "top_modes": _top_list(mode_counts, 8),
            "top_severities": _top_list(sev_counts, 6),
            "top_tokens": _top_list(token_counts, max_tokens),
            "top_patterns": top_patterns,
            "remaining_pattern_count": max(0, len(ranked_buckets) - len(top_patterns)),
            "remaining_record_count": max(0, total - covered_by_top),
            "_records": rule_records,
            "_ranked_buckets": ranked_buckets,
            "_rec_parts": parts_list,
        })
    return profiles


def public_rule_profile(profile: dict) -> dict:
    """Strip internal record/bucket references before sending a profile to an AI model or API."""
    return {k: v for k, v in profile.items() if not k.startswith("_")}


def build_deterministic_rule_groups(
    code: str,
    rule_records: list[dict],
    report: dict,
    *,
    used_ids: set[str],
    max_groups: int = 12,
    tag_prefix: str = "",
) -> tuple[list[dict], list[dict]]:
    """Build bounded, human-readable deterministic groups for a single rule_code."""
    buckets = precluster_records(rule_records, report, max_samples=3)
    ranked = sorted(buckets, key=lambda b: (-b["count"], b["signature"]))
    total = len(rule_records)

    # First pass: if bucket count exceeds cap, consolidate by (mode, hierarchy_prefix).
    clusters: list[dict] = []
    if len(ranked) <= max_groups:
        for b in ranked:
            recs = [rule_records[i] for i in b["member_indices"]]
            clusters.append({
                "key": b["signature"],
                "mode": b["mode"],
                "hierarchy": b["hierarchy_prefix"],
                "template": b["template"],
                "sample_objects": b["sample_objects"],
                "pattern_count": 1,
                "records": recs,
            })
    else:
        grouped_map: dict[tuple[str, str], dict] = {}
        for b in ranked:
            recs = [rule_records[i] for i in b["member_indices"]]
            key = (b["mode"] or "", b["hierarchy_prefix"] or "(root)")
            entry = grouped_map.get(key)
            if entry is None:
                entry = {
                    "key": list(key),
                    "mode": b["mode"],
                    "hierarchy": b["hierarchy_prefix"],
                    "template": b["template"],
                    "sample_objects": list(b["sample_objects"]),
                    "pattern_count": 0,
                    "records": [],
                }
                grouped_map[key] = entry
            entry["records"].extend(recs)
            entry["pattern_count"] += 1
            for obj in b["sample_objects"]:
                if obj not in entry["sample_objects"] and len(entry["sample_objects"]) < 3:
                    entry["sample_objects"].append(obj)
        ordered = sorted(grouped_map.values(), key=lambda item: (-len(item["records"]), str(item["key"])))
        if len(ordered) <= max_groups:
            clusters = ordered
        else:
            clusters = ordered[: max_groups - 1]
            tail_recs: list[dict] = []
            tail_patterns = 0
            tail_samples: list[str] = []
            for item in ordered[max_groups - 1 :]:
                tail_recs.extend(item["records"])
                tail_patterns += item["pattern_count"]
                for obj in item["sample_objects"]:
                    if obj not in tail_samples and len(tail_samples) < 3:
                        tail_samples.append(obj)
            clusters.append({
                "key": "tail",
                "mode": "",
                "hierarchy": "",
                "template": f"소수 계층·패턴 {tail_patterns}종 묶음",
                "sample_objects": tail_samples,
                "pattern_count": tail_patterns,
                "records": tail_recs,
                "is_tail": True,
            })

    groups: list[dict] = []
    rationales: list[dict] = []
    for cl in clusters:
        recs = cl["records"]
        gid = _make_group_id("qt", code, [cl["key"], len(recs)], used_ids)
        pct = round((len(recs) / total) * 100) if total else 0
        if cl.get("is_tail"):
            desc = f"{tag_prefix}기타 소수 패턴 ({cl['pattern_count']}종)"
        else:
            parts = []
            if tag_prefix:
                parts.append(tag_prefix.strip())
            if cl["hierarchy"] and cl["hierarchy"] != "(root)":
                parts.append(cl["hierarchy"])
            elif cl["sample_objects"]:
                parts.append(cl["sample_objects"][0][:40])
            if cl["mode"]:
                parts.append(f"[{cl['mode']}]")
            if not parts:
                parts.append((cl["template"] or "공통 패턴")[:50])
            desc = " ".join(parts)
        label = _clean_label(code, desc)
        summary_tpl = (cl["template"] or "동일 규칙 패턴")[:60]
        summary = f"{len(recs)}건 ({pct}%) · {summary_tpl}"[:120]
        sample_str = ", ".join(cl["sample_objects"][:3]) if cl["sample_objects"] else "-"
        mode_str = cl["mode"] or "공통/미지정"
        hier_str = cl["hierarchy"] or "(루트)"
        reason = (
            f"[{code}] 계층 `{hier_str}`, 모드 `{mode_str}` 기준 자동 분류 그룹입니다 "
            f"(총 {len(recs)}건 / 규칙 내 {pct}%, 패턴 {cl['pattern_count']}종). "
            f"대표 대상: {sample_str}. 대표 메시지 템플릿: {cl['template'][:240]}. "
            "동일 근본 원인 및 Waiver 가능 여부는 구성 증명서·회로도·SDC로 최종 확인하세요."
        )[:2000]
        groups.append({"id": gid, "label": label, "record_ids": sorted(r["id"] for r in recs)})
        rationales.append({
            "group_id": gid,
            "summary": summary,
            "reason": reason,
            "evidence_ids": _representative_ids(recs),
            "reference_groups": [],
        })
    return groups, rationales


def build_deterministic_triage_groups(
    records: list[dict],
    report: dict,
    *,
    diff_record_status: dict[str, dict] | None = None,
    max_groups_per_rule: int = 12,
) -> tuple[dict, dict]:
    """Zero-wait complete partition reusing confirmed prior ECO groups + bounded pattern clusters."""
    carry_groups, carry_rats, remaining = partition_carry_over_records(records, report, diff_record_status)
    used_ids = {g["id"] for g in carry_groups}
    all_groups = list(carry_groups)
    all_rats = list(carry_rats)

    by_rule = _group_by_rule(remaining, report)
    tag = "[신규] " if diff_record_status and carry_groups else ""
    for code, rule_records in sorted(by_rule.items(), key=lambda kv: (-len(kv[1]), kv[0])):
        g_list, r_list = build_deterministic_rule_groups(
            code, rule_records, report, used_ids=used_ids, max_groups=max_groups_per_rule, tag_prefix=tag
        )
        all_groups.extend(g_list)
        all_rats.extend(r_list)

    carry_rec_count = sum(len(g["record_ids"]) for g in carry_groups)
    reason_text = (
        f"Rule·계층·모드·메시지 템플릿 기준 즉시 자동 분류 결과입니다 "
        f"(전체 {len(records)}건 → {len(all_groups)}개 그룹"
        + (f", 이전 버전 확정 일치 {len(carry_groups)}개 그룹/{carry_rec_count}건 자동 매핑" if carry_groups else "")
        + "). 큰 덩어리부터 확인·분리·판정을 진행하세요."
    )
    advice = {
        "groups": all_groups,
        "group_rationales": all_rats,
        "reference_ids": [],
        "reason": reason_text[:2000],
    }
    stats = {
        "total_records": len(records),
        "group_count": len(all_groups),
        "rule_count": len(_group_by_rule(records, report)),
        "carry_over_groups": len(carry_groups),
        "carry_over_records": carry_rec_count,
        "new_or_unmatched_records": len(remaining),
    }
    return advice, stats


def _clean_str_list(raw: Any, *, limit: int = 20, max_len: int = 120) -> list[str]:
    if not isinstance(raw, list):
        return []
    out: list[str] = []
    for item in raw:
        if isinstance(item, str):
            val = item.strip()
            if val and val not in out:
                out.append(val[:max_len])
                if len(out) >= limit:
                    break
    return out


def apply_profile_ai_plan(
    profile: dict,
    ai_plan: dict,
    report: dict,
    *,
    used_ids: set[str],
    tag_prefix: str = "",
) -> tuple[list[dict], list[dict]]:
    """Deterministically execute an AI-proposed declarative grouping plan for one rule_code.

    Guarantees 100% lossless record assignment with 0 missing and 0 duplicate IDs.
    """
    code = profile["rule_code"]
    rule_records: list[dict] = profile["_records"]
    ranked_buckets: list[dict] = profile["_ranked_buckets"]
    top_patterns: list[dict] = profile["top_patterns"]

    # Map short pattern_id ("p0"..) -> set of local indices inside rule_records
    sig_to_indices = {b["signature"]: set(b["member_indices"]) for b in ranked_buckets}
    pid_to_indices = {
        p["pattern_id"]: sig_to_indices.get(p["signature"], set())
        for p in top_patterns
    }

    # Precompute lowercase searchable attributes per record in this rule
    cached_parts = profile.get("_rec_parts")
    if not isinstance(cached_parts, list) or len(cached_parts) != len(rule_records):
        cached_parts = batch_record_signatures(
            rule_records, report, include_exact=False, include_pattern=False
        )[0]
    rec_meta = []
    for idx, rec in enumerate(rule_records):
        parts = cached_parts[idx]
        rec_meta.append({
            "obj_low": (parts["object"] or "").lower(),
            "hier_low": (parts["hierarchy_prefix"] or hierarchy_prefix(parts["object"], depth=1) or "").lower(),
            "mode_low": (parts["mode"] or "").lower(),
            "msg_low": (parts["template"] or str(rec.get("raw") or "")[:300]).lower(),
        })

    unassigned = set(range(len(rule_records)))
    groups: list[dict] = []
    rationales: list[dict] = []
    total = len(rule_records)

    raw_specs = ai_plan.get("groups") if isinstance(ai_plan, dict) else None
    if not isinstance(raw_specs, list):
        raw_specs = []

    risk_tags = {"HIGH": "[고위험] ", "MEDIUM": "", "LOW": "[Waiver 후보] "}

    for spec_idx, spec in enumerate(raw_specs[:12]):
        if not isinstance(spec, dict) or not unassigned:
            continue
        match = spec.get("match") if isinstance(spec.get("match"), dict) else {}
        pat_ids = _clean_str_list(match.get("pattern_ids"), limit=20, max_len=16)
        hier_prefixes = [h.lower() for h in _clean_str_list(match.get("hierarchy_prefixes"), limit=15, max_len=160)]
        obj_keywords = [k.lower() for k in _clean_str_list(match.get("object_keywords"), limit=15, max_len=80)]
        msg_keywords = [k.lower() for k in _clean_str_list(match.get("message_keywords"), limit=15, max_len=100)]
        modes = [m.lower() for m in _clean_str_list(match.get("modes"), limit=10, max_len=80)]

        matched_idx: set[int] = set()
        for pid in pat_ids:
            matched_idx.update(pid_to_indices.get(pid, set()) & unassigned)

        has_attr_filter = bool(hier_prefixes or obj_keywords or msg_keywords or modes)
        if has_attr_filter:
            for idx in list(unassigned):
                if idx in matched_idx:
                    continue
                m = rec_meta[idx]
                if hier_prefixes and not any(
                    m["hier_low"].startswith(hp) or m["obj_low"].startswith(hp) for hp in hier_prefixes
                ):
                    continue
                if obj_keywords and not any(kw in m["obj_low"] for kw in obj_keywords):
                    continue
                if msg_keywords and not any(kw in m["msg_low"] for kw in msg_keywords):
                    continue
                if modes and m["mode_low"] not in modes:
                    continue
                matched_idx.add(idx)

        if not matched_idx:
            continue

        unassigned -= matched_idx
        assigned_recs = [rule_records[i] for i in sorted(matched_idx)]
        risk = str(spec.get("risk") or "MEDIUM").upper()
        if risk not in risk_tags:
            risk = "MEDIUM"
        raw_label = str(spec.get("label") or f"패턴 그룹 {spec_idx + 1}").strip()
        label = _clean_label(code, f"{tag_prefix}{raw_label}")
        gid = _make_group_id("ai", code, [spec_idx, raw_label, len(assigned_recs)], used_ids)
        pct = round((len(assigned_recs) / total) * 100) if total else 0
        raw_summary = " ".join(str(spec.get("summary") or raw_label).split()).strip()
        summary = f"{risk_tags[risk]}{raw_summary}"[:120]
        raw_reason = str(spec.get("reason") or f"{code} 규칙 프로파일 기반 AI 분류 그룹입니다.").strip()
        action_hint = str(spec.get("suggested_action") or "").strip().upper()
        action_note = (
            " (AI 제안: Waiver/예외 후보)" if action_hint == "WAIVER_CANDIDATE"
            else " (AI 제안: 실제 설계/SDC 수정 확인 필요)" if action_hint in ("FIX_CANDIDATE", "BUG_SUSPECT")
            else ""
        )
        reason = f"{raw_reason}{action_note} [규칙 내 {len(assigned_recs)}건 / {pct}% 매칭]"[:2000]
        groups.append({"id": gid, "label": label, "record_ids": sorted(r["id"] for r in assigned_recs)})
        rationales.append({
            "group_id": gid,
            "summary": summary,
            "reason": reason,
            "evidence_ids": _representative_ids(assigned_recs),
            "reference_groups": [],
        })

    if unassigned:
        rem_recs = [rule_records[i] for i in sorted(unassigned)]
        # If AI matched nothing at all, fall back to deterministic rule grouping so the user still gets clean clusters.
        if not groups:
            return build_deterministic_rule_groups(
                code, rule_records, report, used_ids=used_ids, max_groups=10, tag_prefix=tag_prefix
            )
        fb_label = str((ai_plan or {}).get("fallback_label") or "기타 개별·특이 패턴").strip()
        fb_reason = str((ai_plan or {}).get("fallback_reason") or "").strip()
        gid = _make_group_id("ai", code, ["fallback", len(rem_recs)], used_ids)
        pct = round((len(rem_recs) / total) * 100) if total else 0
        groups.append({
            "id": gid,
            "label": _clean_label(code, f"{tag_prefix}{fb_label}"),
            "record_ids": sorted(r["id"] for r in rem_recs),
        })
        rationales.append({
            "group_id": gid,
            "summary": f"주요 규칙 외 잔여 {len(rem_recs)}건 ({pct}%) · 개별 원인 확인 권장"[:120],
            "reason": (
                (fb_reason + " " if fb_reason else "")
                + f"위 AI 분류 조건에 매칭되지 않은 {code} 잔여 {len(rem_recs)}건({pct}%)을 누락 없이 모았습니다. "
                "특이 케이스 또는 신규 패턴일 수 있으므로 구성 증명서로 확인하세요."
            )[:2000],
            "evidence_ids": _representative_ids(rem_recs),
            "reference_groups": [],
        })

    return groups, rationales
