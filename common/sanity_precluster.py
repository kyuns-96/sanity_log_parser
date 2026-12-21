"""Deterministic 1st-pass log template normalization and pattern pre-clustering.

Compresses high-volume EDA sanity reports (e.g. 10,000-100,000 PrimeTime GCA
violations) into bounded deterministic pattern buckets before LLM semantic
grouping, while guaranteeing 100% lossless expansion back to every original
record ID. Also provides reusable signatures for cross-version/ECO diffing and
anonymized pattern summaries for historical knowledge reuse.
"""
from __future__ import annotations

from collections import Counter
import re

from common.binary_codec import get_rust_accel_optional as get_rust_accel
from common.sanity_common import digest
from common.sanity_rule_groups import rule_code

_INDEX_BRACKET = re.compile(r"\[\s*[0-9]+(?:\s*:\s*[0-9]+)?\s*\]")
_HEX_LITERAL = re.compile(r"\b0[xX][0-9a-fA-F]+\b")
_FLOAT_UNIT = re.compile(r"(?<![A-Za-z0-9_])-?[0-9]+\.[0-9]+(?:[eE][+-]?[0-9]+)?(?:[pnmu]?s|MHz|GHz|kHz|V|mV)?\b")
_TRAILING_DIGITS = re.compile(r"(?<=[A-Za-z_])[0-9]+(?=[/_.:'\s,);\]}]|$)")
_STANDALONE_NUM = re.compile(r"(?<![A-Za-z0-9_])-?[0-9]+(?![A-Za-z0-9_])")
_WHITESPACE = re.compile(r"\s+")
_QUOTED_OBJ = re.compile(r"'([^']{1,240})'")
_IDENT_TOKEN = re.compile(r"[A-Za-z][A-Za-z0-9_]{2,63}")


def normalize_object_path(value: str | None) -> str:
    """Normalize an EDA pin/cell/net/port path by generalizing bit/instance indices."""
    if not value or not isinstance(value, str):
        return ""
    text = value.strip()
    if not text:
        return ""
    text = _INDEX_BRACKET.sub("[<N>]", text)
    text = _TRAILING_DIGITS.sub("<N>", text)
    return text


def hierarchy_prefix(value: str | None, *, depth: int = 2) -> str:
    """Extract normalized top-level hierarchy prefix (up to `depth` segments)."""
    norm = normalize_object_path(value)
    if not norm:
        return ""
    parts = [part for part in norm.split("/") if part]
    if len(parts) <= 1:
        return parts[0] if parts else ""
    return "/".join(parts[: min(depth, len(parts) - 1)])


def normalize_message(text: str | None, *, max_chars: int = 240) -> str:
    """Collapse instance indices, numbers, and whitespace into a stable message template."""
    if not text or not isinstance(text, str):
        return ""
    first_lines = "\n".join(line.strip() for line in text.splitlines()[:4] if line.strip())
    if not first_lines:
        return ""
    # Generalize quoted pin/net paths inside GCA messages while keeping leaf pin token.
    def _norm_quoted(match: re.Match[str]) -> str:
        inner = match.group(1)
        if "/" in inner:
            parts = [p for p in inner.split("/") if p]
            if len(parts) >= 2:
                return f"'{normalize_object_path(parts[0])}/.../{normalize_object_path(parts[-1])}'"
        return f"'{normalize_object_path(inner)}'"

    out = _QUOTED_OBJ.sub(_norm_quoted, first_lines)
    out = _INDEX_BRACKET.sub("[<N>]", out)
    out = _HEX_LITERAL.sub("<HEX>", out)
    out = _FLOAT_UNIT.sub("<NUM>", out)
    out = _TRAILING_DIGITS.sub("<N>", out)
    out = _STANDALONE_NUM.sub("<N>", out)
    out = _WHITESPACE.sub(" ", out).strip()
    return out[:max_chars]


def _extract_object(record: dict) -> str:
    fields = record.get("fields") or {}
    for key in ("object", "pin", "port", "clock", "net", "ViolationSource", "Strategy"):
        val = fields.get(key)
        if isinstance(val, str) and val.strip():
            return val.strip()
    raw = record.get("raw") or ""
    match = _QUOTED_OBJ.search(raw)
    return match.group(1).strip() if match else ""


def _short_path(path: str, max_segments: int) -> str:
    parts = [part for part in path.split("/") if part]
    tail = parts[-max_segments:]
    return ("…/" if len(parts) > len(tail) else "") + "/".join(tail)


def target_patterns(records: list[dict], *, sample: int = 2000, max_segments: int = 5, limit: int = 5) -> list[dict]:
    """Rule-based group title source: the group's target paths as globs, largest first.

    Each target path is normalized (indices → *) and identical globs are counted.
    The first entry titles the group; the rest say how many other path patterns
    share the same grouping reason. Without targets the message template is used."""
    if not records:
        return []
    step = max(1, len(records) // sample)
    picked = records[::step]
    counts = Counter(normalize_object_path(_extract_object(record)).replace("<N>", "*") for record in picked)
    counts.pop("", None)
    if not counts:
        fields = records[0].get("fields") or {}
        text = normalize_message(str(fields.get("message") or records[0].get("raw") or ""), max_chars=80)
        return [{"pattern": text, "count": len(records)}] if text else []
    scale = len(records) / len(picked)
    ranked = sorted(counts.items(), key=lambda item: (-item[1], item[0]))
    return [{"pattern": _short_path(path, max_segments), "count": round(count * scale)} for path, count in ranked[:limit]] + (
        [{"pattern": "", "count": 0, "more": len(ranked) - limit}] if len(ranked) > limit else [])


def record_signature_parts(record: dict, report: dict) -> dict:
    """Return structured deterministic signature components for a single parsed record."""
    fields = record.get("fields") or {}
    code = rule_code(record, report)
    mode = str(fields.get("mode") or fields.get("scenario") or "").strip()
    severity = str(fields.get("severity") or "").strip().upper()
    obj = _extract_object(record)
    prefix = hierarchy_prefix(obj, depth=2)
    msg_source = fields.get("message") or record.get("raw") or ""
    template = normalize_message(str(msg_source))
    return {
        "rule_code": code,
        "mode": mode,
        "severity": severity,
        "hierarchy_prefix": prefix,
        "template": template,
        "object": obj,
        "object_normalized": normalize_object_path(obj),
    }


def record_exact_signature(record: dict, report: dict) -> str:
    """Exact cross-version violation identity (matches same pin/object + rule + mode)."""
    parts = record_signature_parts(record, report)
    return digest([
        parts["rule_code"],
        parts["mode"],
        parts["object"] or parts["template"],
        parts["template"],
    ])


def record_pattern_signature(record: dict, report: dict) -> str:
    """Pattern-level signature (groups equivalent violations across bit/instance indices)."""
    parts = record_signature_parts(record, report)
    return digest([
        parts["rule_code"],
        parts["mode"],
        parts["severity"],
        parts["hierarchy_prefix"],
        parts["template"],
    ])


def batch_record_signatures(
    records: list[dict],
    report: dict,
    *,
    include_exact: bool = True,
    include_pattern: bool = True,
) -> tuple[list[dict], list[str], list[str]]:
    """Compute `(parts_list, exact_sigs, pattern_sigs)` for a batch of records in one pass.

    Uses the Rust/Rayon `normalize_and_sign_records_rs` kernel when available, with a
    100% equivalent pure-Python fallback.
    """
    n = len(records)
    if n == 0:
        return [], [], []

    # Cache validated `fields["code"]` strings to avoid repeated per-char control checks.
    code_cache: dict[str, str] = {}
    obj_keys = ("object", "pin", "port", "clock", "net", "ViolationSource", "Strategy")

    rs = get_rust_accel()
    if rs is not None and hasattr(rs, "normalize_and_sign_records_rs"):
        codes: list[str] = []
        modes: list[str] = []
        severities: list[str] = []
        objs: list[str] = []
        raws_for_obj: list[str] = []
        msgs: list[str] = []
        for rec in records:
            fields = rec.get("fields") or {}
            raw_code = fields.get("code")
            if isinstance(raw_code, str) and raw_code in code_cache:
                code = code_cache[raw_code]
            else:
                code = rule_code(rec, report)
                if isinstance(raw_code, str):
                    code_cache[raw_code] = code
            codes.append(code)
            modes.append(str(fields.get("mode") or fields.get("scenario") or "").strip())
            severities.append(str(fields.get("severity") or "").strip().upper())
            found_obj = ""
            for key in obj_keys:
                val = fields.get(key)
                if isinstance(val, str) and val.strip():
                    found_obj = val.strip()
                    break
            objs.append(found_obj)
            raw_val = rec.get("raw") or ""
            raws_for_obj.append(raw_val if (not found_obj and isinstance(raw_val, str)) else "")
            msg_src = fields.get("message") or raw_val
            msgs.append(msg_src if isinstance(msg_src, str) else str(msg_src))

        res_objs, obj_norms, prefixes, templates, exact_sigs, pattern_sigs = (
            rs.normalize_and_sign_records_rs(
                codes,
                modes,
                severities,
                objs,
                raws_for_obj,
                msgs,
                240,
                include_exact,
                include_pattern,
                0,
            )
        )
        parts_list = [
            {
                "rule_code": codes[i],
                "mode": modes[i],
                "severity": severities[i],
                "hierarchy_prefix": prefixes[i],
                "template": templates[i],
                "object": res_objs[i],
                "object_normalized": obj_norms[i],
            }
            for i in range(n)
        ]
        return parts_list, exact_sigs, pattern_sigs

    parts_list = []
    exact_sigs = []
    pattern_sigs = []
    exact_cache: dict[tuple[str, str, str, str], str] = {}
    pat_cache: dict[tuple[str, str, str, str, str], str] = {}
    for rec in records:
        parts = record_signature_parts(rec, report)
        parts_list.append(parts)
        if include_exact:
            ek = (
                parts["rule_code"],
                parts["mode"],
                parts["object"] or parts["template"],
                parts["template"],
            )
            es = exact_cache.get(ek)
            if es is None:
                es = digest(list(ek))
                exact_cache[ek] = es
            exact_sigs.append(es)
        if include_pattern:
            pk = (
                parts["rule_code"],
                parts["mode"],
                parts["severity"],
                parts["hierarchy_prefix"],
                parts["template"],
            )
            ps = pat_cache.get(pk)
            if ps is None:
                ps = digest(list(pk))
                pat_cache[pk] = ps
            pattern_sigs.append(ps)
    return parts_list, exact_sigs, pattern_sigs


def precluster_records(
    records: list[dict],
    report: dict,
    *,
    max_samples: int = 3,
    _precomputed: tuple[list[dict], list[str], list[str]] | None = None,
) -> list[dict]:
    """Deterministically compress records into pattern buckets sorted by (rule_code, mode, count desc)."""
    if not records:
        return []
    if _precomputed is not None and len(_precomputed[0]) == len(records) and len(_precomputed[2]) == len(records):
        parts_list, _, pattern_sigs = _precomputed
    else:
        parts_list, _, pattern_sigs = batch_record_signatures(
            records, report, include_exact=False, include_pattern=True
        )
    buckets: dict[str, dict] = {}
    for index, record in enumerate(records):
        parts = parts_list[index]
        sig = pattern_sigs[index]
        bucket = buckets.get(sig)
        if bucket is None:
            bucket = {
                "signature": sig,
                "rule_code": parts["rule_code"],
                "mode": parts["mode"],
                "severity": parts["severity"],
                "hierarchy_prefix": parts["hierarchy_prefix"],
                "template": parts["template"],
                "member_indices": [],
                "sample_objects": [],
                "sample_records": [],
                "modes": set(),
            }
            buckets[sig] = bucket
        bucket["member_indices"].append(index)
        if parts["mode"]:
            bucket["modes"].add(parts["mode"])
        if parts["object"] and len(bucket["sample_objects"]) < max_samples and parts["object"] not in bucket["sample_objects"]:
            bucket["sample_objects"].append(parts["object"])
        if len(bucket["sample_records"]) < max_samples:
            raw_excerpt = (record.get("raw") or "")[:400]
            bucket["sample_records"].append({
                "index": index,
                "id": record["id"],
                "object": parts["object"],
                "mode": parts["mode"],
                "severity": parts["severity"],
                "raw_excerpt": raw_excerpt,
            })

    ordered = sorted(
        buckets.values(),
        key=lambda item: (item["rule_code"], item["mode"], -len(item["member_indices"]), item["signature"]),
    )
    result = []
    for pos, bucket in enumerate(ordered):
        result.append({
            "id": f"p{pos}",
            "signature": bucket["signature"],
            "rule_code": bucket["rule_code"],
            "mode": bucket["mode"],
            "severity": bucket["severity"],
            "hierarchy_prefix": bucket["hierarchy_prefix"],
            "template": bucket["template"],
            "count": len(bucket["member_indices"]),
            "member_indices": bucket["member_indices"],
            "sample_objects": bucket["sample_objects"],
            "sample_records": bucket["sample_records"],
            "modes": sorted(bucket["modes"]),
        })
    return result


def should_precluster(records: list[dict], buckets: list[dict], *, min_records: int = 24, max_ratio: float = 0.7) -> bool:
    """Enable deterministic pre-clustering when volume and template compression justify it."""
    if len(records) < min_records or not buckets:
        return False
    return len(buckets) <= max(1, int(len(records) * max_ratio))


def summarize_group_patterns(records: list[dict], report: dict, *, max_patterns: int = 5) -> dict:
    """Build an anonymized, non-raw technical pattern summary safe for Shared Knowledge DTOs."""
    if not records:
        return {}
    buckets = precluster_records(records, report, max_samples=0)
    rule_codes = sorted({b["rule_code"] for b in buckets if b["rule_code"]})
    modes = sorted({m for b in buckets for m in b["modes"] if m})
    severities = sorted({b["severity"] for b in buckets if b["severity"]})
    top = sorted(buckets, key=lambda b: (-b["count"], b["signature"]))[:max_patterns]
    templates = [
        {
            "rule_code": b["rule_code"],
            "mode": b["mode"],
            "severity": b["severity"],
            "hierarchy_prefix": b["hierarchy_prefix"],
            "template": b["template"],
            "count": b["count"],
        }
        for b in top
    ]
    return {
        "rule_codes": rule_codes[:20],
        "modes": modes[:20],
        "severities": severities[:10],
        "pattern_count": len(buckets),
        "top_templates": templates,
    }


def extract_technical_tokens(text: str, *, limit: int = 12) -> list[str]:
    """Extract high-signal technical tokens for semantic merge bucket grouping."""
    stopwords = {
        "the", "and", "for", "with", "from", "that", "this", "not", "are", "was",
        "violation", "warning", "error", "info", "check", "rule", "group", "mode",
    }
    counts: Counter[str] = Counter()
    for tok in _IDENT_TOKEN.findall(text or ""):
        low = tok.lower()
        if low not in stopwords:
            counts[low] += 1
    return [tok for tok, _ in counts.most_common(limit)]
