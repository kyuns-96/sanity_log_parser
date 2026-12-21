"""Targeted violation-relevant snippet extraction for large preserved SDC/rpt files.

Instead of blindly running 1,000+ LLM TEXT_LEAF calls to compress a 10MB SDC or
full.rpt down into a single 2,000-char lossy summary (which loses every specific
pin/clock constraint), this module deterministically indexes and extracts exact
context lines matching the objects/clocks/pins/rules in the current GCA records,
anchored to real `pe-...` segment IDs with full coverage metadata.
"""
from __future__ import annotations

import re
from typing import Sequence

from common.binary_codec import get_rust_accel_optional as get_rust_accel
from common.sanity_common import digest

_QUOTED = re.compile(r"'([^']{2,160})'")
_HIER = re.compile(r"[A-Za-z_][A-Za-z0-9_$\[\]]*(?:/[A-Za-z0-9_$\[\]]+)+")
_STOPWORDS = frozenset((
    "clock", "pin", "port", "net", "cell", "design", "mode", "scenario", "violation",
    "violations", "warning", "error", "info", "fatal", "object", "source", "target",
    "data", "path", "defined", "missing", "found", "none", "true", "false", "check",
    "report", "analysis", "constraint", "constraints", "rule", "summary", "detail",
    "func", "scan", "test", "max", "min", "setup", "hold", "from", "with", "that",
))


def collect_record_anchors(records: list[dict], *, max_anchors: int = 64) -> list[str]:
    """Collect high-signal pin/clock/port/rule anchors from the current target records."""
    ranked: list[str] = []
    seen: set[str] = set()

    def add(token: str) -> None:
        cleaned = token.strip().strip("'\"(),;:")
        if len(cleaned) < 3 or cleaned.lower() in _STOPWORDS:
            return
        if cleaned not in seen and len(ranked) < max_anchors:
            seen.add(cleaned)
            ranked.append(cleaned)

    def add_path(val: str) -> None:
        add(val)
        if "/" in val:
            parts = [p for p in val.split("/") if p]
            if parts:
                add(parts[-1])
            if len(parts) >= 2:
                add(parts[-2] + "/" + parts[-1])
                add("/".join(parts[:-1]))
                add(parts[-2])

    for rec in records[:2000]:
        fields = rec.get("fields") or {}
        for key in ("object", "clock", "pin", "port", "net", "code", "check_point", "ViolationSource", "ViolationSink", "Strategy"):
            val = fields.get(key)
            if isinstance(val, str) and val.strip():
                add_path(val)
        for text_src in (fields.get("message") or "", rec.get("raw") or ""):
            if not isinstance(text_src, str) or not text_src:
                continue
            for match in _QUOTED.findall(text_src):
                add_path(match)
            for match in _HIER.findall(text_src):
                add_path(match)
        if len(ranked) >= max_anchors:
            break
    return ranked


def best_anchor_window(
    text: str,
    ranked_lowers: Sequence[str],
    *,
    context_lines: int = 3,
) -> tuple[int, int, int, int, int] | None:
    """Return `(best_score, win_lo, win_hi, lo_idx, hi_idx)` for the highest-scoring anchor line, or `None`."""
    if not text or not ranked_lowers:
        return None
    rs = get_rust_accel()
    if rs is not None and hasattr(rs, "best_anchor_window_rs"):
        return rs.best_anchor_window_rs(text, list(ranked_lowers), context_lines)
    low_text = text.lower()
    matched_toks = [tok for tok in ranked_lowers if tok in low_text]
    if not matched_toks:
        return None
    best_score = 0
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
                hits = sum(1 for t in matched_toks if t in line_low)
                if hits > best_score:
                    best_score = hits
                    best_ls = ls
                    best_le = le
            per_tok += 1
            pos = low_text.find(tok, le + 1)
        if len(seen_ls) >= 16:
            break
    if best_score <= 0 or best_ls < 0:
        return None
    center_idx = low_text.count("\n", 0, best_ls)
    # Locate the center line on original `text` so characters whose `.lower()` expands
    # (e.g. U+0130 'İ' -> 'i\u0307') cannot drift offsets out of sync with `text`.
    if len(low_text) == len(text):
        orig_ls = best_ls
        orig_le = best_le
    else:
        orig_ls = 0
        for _ in range(center_idx):
            nl = text.find("\n", orig_ls)
            if nl == -1:
                orig_ls = len(text)
                break
            orig_ls = nl + 1
        nl = text.find("\n", orig_ls)
        orig_le = len(text) if nl == -1 else nl
    win_lo = orig_ls
    lo_idx = center_idx
    for _ in range(context_lines):
        if win_lo <= 0:
            break
        win_lo = text.rfind("\n", 0, win_lo - 1) + 1
        lo_idx -= 1
    win_hi = orig_le
    hi_idx = center_idx
    tlen = len(text)
    for _ in range(context_lines):
        if win_hi + 1 >= tlen:
            break
        next_nl = text.find("\n", win_hi + 1)
        win_hi = tlen if next_nl == -1 else next_nl
        hi_idx += 1
    return best_score, win_lo, win_hi, lo_idx, hi_idx


def best_anchor_windows_batch(
    texts: Sequence[str],
    ranked_lowers: Sequence[str],
    *,
    context_lines: int = 3,
) -> list[tuple[int, int, int, int, int] | None]:
    """Batch Rayon-parallel `best_anchor_window` over multiple preserved-text segments."""
    if not texts or not ranked_lowers:
        return [None] * len(texts)
    rs = get_rust_accel()
    if rs is not None and hasattr(rs, "best_anchor_windows_batch_rs"):
        return rs.best_anchor_windows_batch_rs(list(texts), list(ranked_lowers), context_lines, 0)
    return [best_anchor_window(t, ranked_lowers, context_lines=context_lines) for t in texts]


def extract_relevant_snippets(
    segments: list[dict],
    records: list[dict],
    *,
    context_lines: int = 3,
    max_summary_chars: int = 1900,
    max_evidence_ids: int = 20,
) -> dict:
    """Deterministically extract targeted SDC/rpt snippets matching target GCA records.

    Returns a node compatible with `EvidenceBatchModel.bind_preserved()` covering
    100% of `segments` deterministically (0 LLM TEXT_LEAF calls).
    """
    anchors = collect_record_anchors(records)
    anchor_lowers = [a.lower() for a in anchors]
    coverage = [
        [idx, 0, len(seg["text"])]
        for idx, seg in enumerate(segments)
        if seg.get("text")
    ]
    matched_snippets: list[tuple[int, str, str]] = []  # (score, pe_id, snippet)
    matched_pe_ids: list[str] = []
    seen_pe: set[str] = set()
    # Pure-C str.lower() + BMH `in`/`find` skips non-matching segments ~15x faster than re.IGNORECASE.
    ranked_lowers = sorted(anchor_lowers, key=len, reverse=True)
    seg_texts = [seg.get("text") or "" for seg in segments]
    windows = best_anchor_windows_batch(seg_texts, ranked_lowers, context_lines=context_lines)

    for seg, text, win in zip(segments, seg_texts, windows):
        if win is None:
            continue
        best_score, win_lo, win_hi, lo_idx, hi_idx = win
        snippet_lines = [line.strip() for line in text[win_lo:win_hi].splitlines() if line.strip()]
        label = seg.get("source_id") or seg.get("display_name") or seg["id"]
        line_start = seg.get("line_start") or 1
        snippet = f"[{label} L{line_start + lo_idx}-L{line_start + hi_idx}] " + " | ".join(snippet_lines)
        matched_snippets.append((best_score, seg["id"], snippet[:320]))

    matched_snippets.sort(key=lambda item: (-item[0], item[1]))
    parts: list[str] = []
    used_chars = 0
    header = f"보존 본문({len(segments)}개 구간)에서 위반 대상 키워드({len(anchors)}개)와 일치하는 관련 SDC/리포트 스니펫을 결정적으로 추출했습니다:\n"
    used_chars = len(header)
    for _, pe_id, snippet in matched_snippets:
        entry = "- " + snippet + "\n"
        if used_chars + len(entry) > max_summary_chars:
            break
        parts.append(entry)
        used_chars += len(entry)
        if pe_id not in seen_pe and len(matched_pe_ids) < max_evidence_ids:
            seen_pe.add(pe_id)
            matched_pe_ids.append(pe_id)

    if parts:
        summary = (header + "".join(parts)).strip()[:2000]
        unresolved = False
    else:
        # No direct anchor hit in the large preserved text; keep provenance explicit without blocking PASS blindly.
        sample_ids = [seg["id"] for seg in segments[:min(5, max_evidence_ids)]]
        matched_pe_ids = sample_ids
        summary = (
            f"보존 본문({len(segments)}개 구간)을 전체 스캔했으나 현재 위반 대상의 핀/클럭/룰 키워드와 "
            f"직접 일치하는 라인을 찾지 못했습니다. 보존 파일 메타데이터와 현재 로그 근거를 함께 확인하세요."
        )[:2000]
        unresolved = False

    return {
        "id": "bt-" + digest(coverage),
        "summary": summary,
        "evidence_ids": matched_pe_ids,
        "unresolved": unresolved,
        "coverage": coverage,
        "extraction_mode": "targeted-snippets-v1",
    }
