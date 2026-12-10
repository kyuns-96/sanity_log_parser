"""Deterministic group homogeneity, facet distribution, outlier & snippet analyzer.

Powers the Day-1 'Group Anatomy' (구성 증명서) panel so an engineer can verify a
large group (e.g. 14,000 violations) in seconds by inspecting:
  - exact pattern homogeneity percentage & dominant template
  - fixed (100% invariant) vs varying fields across all members
  - split-ready facet distributions (hierarchy, rule code, mode/context, pattern)
  - automatically selected diagnostic/outlier samples (dominant, rarest, extremes)
  - targeted masked preserved SDC/report snippets matching the group's anchors
"""
from __future__ import annotations

from collections import Counter

from common.sanity_precluster import (
    hierarchy_prefix,
    record_pattern_signature,
    record_signature_parts,
)
from common.sanity_preserved_snippets import collect_record_anchors

_CONTEXT_KEYS = (
    "mode", "scenario", "corner", "power_domain", "domain", "clock", "layer", "module", "category",
)
_TARGET_KEYS = (
    "object", "check_point", "target", "endpoint", "pin", "net", "signal",
    "instance", "cell", "module", "power_domain", "layer", "file", "rule",
)
_DISPLAY_FIELD_LIMIT = 14


def _str_val(value) -> str:
    if value is None:
        return ""
    text = str(value).strip()
    return text


def _record_target(record: dict) -> str:
    fields = record.get("fields") or {}
    for key in _TARGET_KEYS:
        val = _str_val(fields.get(key))
        if val:
            return val
    return str(record.get("id") or "")


def _record_context(record: dict) -> str:
    fields = record.get("fields") or {}
    for key in _CONTEXT_KEYS:
        val = _str_val(fields.get(key))
        if val:
            return val
    return ""


def _sample_entry(role: str, record: dict, parts: dict) -> dict:
    fields = record.get("fields") or {}
    raw = str(record.get("raw") or "")
    first_line = next((ln.strip() for ln in raw.splitlines() if ln.strip()), "")
    preview = _str_val(fields.get("message")) or first_line or _record_target(record)
    return {
        "role": role,
        "id": record["id"],
        "target": _record_target(record),
        "code": parts["rule_code"],
        "mode": _record_context(record),
        "line_start": record.get("line_start", 0),
        "line_end": record.get("line_end", 0),
        "preview": preview[:240],
        "raw": raw[:2000],
        "raw_truncated": len(raw) > 2000,
    }


def extract_structured_snippets(
    preserved_evidence: list[dict],
    records: list[dict],
    *,
    context_lines: int = 3,
    max_snippets: int = 4,
    max_text_chars: int = 420,
) -> list[dict]:
    """Return structured matched lines from masked preserved sources for side-by-side display."""
    if not preserved_evidence or not records:
        return []
    anchors = collect_record_anchors(records)
    anchor_lowers = [a.lower() for a in anchors]
    if not anchor_lowers:
        return []
    # Pure-C str.lower() + Boyer-Moore-Horspool `in`/`find` skips non-matching segments
    # ~15x faster than re.IGNORECASE alternations and never splits 1M+ SDC lines in Python.
    ranked_lowers = sorted(anchor_lowers, key=len, reverse=True)
    hits: list[tuple[int, str, dict]] = []
    for source in preserved_evidence:
        source_id = source.get("source_id") or ""
        for seg in source.get("segments") or []:
            text = seg.get("text") or ""
            if not text:
                continue
            low_text = text.lower()
            matched_toks = [tok for tok in ranked_lowers if tok in low_text]
            if not matched_toks:
                continue
            best_hits = 0
            best_ls = -1
            best_le = -1
            seen_ls: set[int] = set()
            for tok in matched_toks:
                pos = low_text.find(tok)
                per_tok = 0
                while pos != -1 and len(seen_ls) < 16 and per_tok < 4:
                    ls = low_text.rfind("\n", 0, pos) + 1
                    le = low_text.find("\n", pos + len(tok))
                    if le == -1:
                        le = len(low_text)
                    if ls not in seen_ls:
                        seen_ls.add(ls)
                        line_low = low_text[ls:le]
                        score = sum(1 for t in matched_toks if t in line_low)
                        if score > best_hits:
                            best_hits = score
                            best_ls = ls
                            best_le = le
                    per_tok += 1
                    pos = low_text.find(tok, le + 1)
                if len(seen_ls) >= 16:
                    break
            if best_hits <= 0 or best_ls < 0:
                continue
            center_idx = text.count("\n", 0, best_ls)
            win_lo = best_ls
            lo_idx = center_idx
            for _ in range(context_lines):
                if win_lo <= 0:
                    break
                prev_nl = text.rfind("\n", 0, win_lo - 1)
                win_lo = prev_nl + 1
                lo_idx -= 1
            win_hi = best_le
            hi_idx = center_idx
            tlen = len(text)
            for _ in range(context_lines):
                if win_hi + 1 >= tlen:
                    break
                next_nl = text.find("\n", win_hi + 1)
                win_hi = tlen if next_nl == -1 else next_nl
                hi_idx += 1
            line_start = int(seg.get("line_start") or 1)
            snippet_text = "\n".join(text[win_lo:win_hi].splitlines())[:max_text_chars]
            label = seg.get("display_name") or source_id or seg.get("id") or ""
            hits.append((
                best_hits,
                str(seg.get("id") or ""),
                {
                    "segment_id": seg.get("id") or "",
                    "source_id": source_id,
                    "source_label": label,
                    "line_start": line_start + lo_idx,
                    "line_end": line_start + hi_idx,
                    "text": snippet_text,
                    "score": best_hits,
                },
            ))
    hits.sort(key=lambda item: (-item[0], item[1]))
    return [entry for _, _, entry in hits[:max_snippets]]


def analyze_group_anatomy(
    records: list[dict],
    report: dict,
    *,
    preserved_evidence: list[dict] | None = None,
) -> dict:
    """Compute homogeneity, facets, fixed/varying fields, outlier samples, and SDC snippets."""
    total = len(records)
    if total == 0:
        return {
            "record_count": 0,
            "homogeneity_pct": 100,
            "pattern_count": 0,
            "dominant_template": None,
            "fixed_fields": [],
            "varying_fields": [],
            "facets": {"hierarchy": [], "code": [], "mode": [], "severity": [], "pattern": []},
            "outlier_samples": [],
            "preserved_snippets": [],
        }

    pattern_counts: Counter[str] = Counter()
    pattern_meta: dict[str, dict] = {}
    pattern_first_rec: dict[str, tuple[dict, dict]] = {}
    hier_counts: Counter[str] = Counter()
    code_counts: Counter[str] = Counter()
    mode_counts: Counter[str] = Counter()
    sev_counts: Counter[str] = Counter()

    # Track field constancy across records (cap tracked keys to keep memory bounded).
    field_values: dict[str, Counter[str]] = {}
    deepest: tuple[int, dict, dict] | None = None
    shallowest: tuple[int, dict, dict] | None = None

    for rec in records:
        parts = record_signature_parts(rec, report)
        pat_key = record_pattern_signature(rec, report)
        pattern_counts[pat_key] += 1
        if pat_key not in pattern_meta:
            pattern_meta[pat_key] = {
                "key": pat_key,
                "rule_code": parts["rule_code"],
                "hierarchy_prefix": parts["hierarchy_prefix"],
                "object_template": parts["object_normalized"],
                "message_template": parts["template"],
                "sample_object": _record_target(rec),
            }
            pattern_first_rec[pat_key] = (rec, parts)

        hpref = parts["hierarchy_prefix"] or hierarchy_prefix(_record_target(rec)) or "(root)"
        hier_counts[hpref] += 1
        if parts["rule_code"]:
            code_counts[parts["rule_code"]] += 1
        ctx_val = _record_context(rec)
        if ctx_val:
            mode_counts[ctx_val] += 1
        sev_val = _str_val((rec.get("fields") or {}).get("severity")).upper()
        if sev_val:
            sev_counts[sev_val] += 1

        # Track path depth / length extremes for diagnostic outlier sampling.
        target = _record_target(rec)
        depth_metric = target.count("/") * 1000 + len(target)
        if deepest is None or depth_metric > deepest[0]:
            deepest = (depth_metric, rec, parts)
        if shallowest is None or depth_metric < shallowest[0]:
            shallowest = (depth_metric, rec, parts)

        fields = rec.get("fields") or {}
        for k, v in fields.items():
            if k == "message":
                continue
            if k not in field_values:
                if len(field_values) >= _DISPLAY_FIELD_LIMIT:
                    continue
                field_values[k] = Counter()
            sv = _str_val(v)
            if sv:
                counter = field_values[k]
                if len(counter) < 64 or sv in counter:
                    counter[sv] += 1
                else:
                    counter["__overflow__"] += 1

    ranked_patterns = pattern_counts.most_common()
    dom_key, dom_count = ranked_patterns[0]
    dom_info = pattern_meta[dom_key]
    homogeneity_pct = round((dom_count / total) * 100)
    dominant_template = {
        **dom_info,
        "count": dom_count,
        "pct": homogeneity_pct,
    }

    fixed_fields = []
    varying_fields = []
    for k, counter in field_values.items():
        if len(counter) == 1 and "__overflow__" not in counter:
            val, cnt = next(iter(counter.items()))
            if cnt == total:
                fixed_fields.append({"key": k, "value": val[:120]})
                continue
        overflow = counter.get("__overflow__", 0)
        distinct = len([x for x in counter if x != "__overflow__"]) + (1 if overflow else 0)
        samples = [val[:80] for val, _ in counter.most_common(4) if val != "__overflow__"]
        varying_fields.append({
            "key": k,
            "distinct_count": distinct,
            "overflow": bool(overflow),
            "samples": samples,
        })

    def _facet_list(counter: Counter[str], limit: int) -> list[dict]:
        return [
            {"value": val, "count": cnt, "pct": round((cnt / total) * 100)}
            for val, cnt in counter.most_common(limit)
        ]

    pattern_facets = [
        {
            "value": key,
            "label": (
                f"{pattern_meta[key]['rule_code'] + ' · ' if pattern_meta[key]['rule_code'] else ''}"
                f"{pattern_meta[key]['object_template'] or pattern_meta[key]['message_template'] or key[:12]}"
            )[:120],
            "hierarchy_prefix": pattern_meta[key]["hierarchy_prefix"],
            "sample_object": pattern_meta[key]["sample_object"][:120],
            "count": cnt,
            "pct": round((cnt / total) * 100),
        }
        for key, cnt in ranked_patterns[:8]
    ]

    # Select diagnostic outlier samples: dominant, rarest outlier, deepest, shallowest.
    outliers: list[dict] = []
    seen_ids: set[str] = set()

    def _add_sample(role: str, pair: tuple[dict, dict] | None) -> None:
        if not pair:
            return
        rec, parts = pair
        if rec["id"] in seen_ids:
            return
        seen_ids.add(rec["id"])
        outliers.append(_sample_entry(role, rec, parts))

    _add_sample("대표 (최빈 패턴)", pattern_first_rec.get(dom_key))
    if len(ranked_patterns) > 1:
        rarest_key = ranked_patterns[-1][0]
        _add_sample("이상치 (비주류 패턴)", pattern_first_rec.get(rarest_key))
    if deepest:
        _add_sample("경계 (최장 경로)", (deepest[1], deepest[2]))
    if shallowest:
        _add_sample("경계 (최단 경로)", (shallowest[1], shallowest[2]))

    snippets = extract_structured_snippets(preserved_evidence or [], records)

    return {
        "record_count": total,
        "homogeneity_pct": homogeneity_pct,
        "pattern_count": len(ranked_patterns),
        "dominant_template": dominant_template,
        "fixed_fields": fixed_fields,
        "varying_fields": varying_fields,
        "facets": {
            "hierarchy": _facet_list(hier_counts, 12),
            "code": _facet_list(code_counts, 10),
            "mode": _facet_list(mode_counts, 10),
            "severity": _facet_list(sev_counts, 6),
            "pattern": pattern_facets,
        },
        "outlier_samples": outliers,
        "preserved_snippets": snippets,
    }
