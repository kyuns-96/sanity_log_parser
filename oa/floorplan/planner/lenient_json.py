"""Lenient JSON extraction, truncation repair, and scalar coercion helpers for weak/local LLMs."""
from __future__ import annotations

import json
from math import isfinite
import re
from typing import Any

from common.sanity_common import ReviewError

_RE_THINK_BLOCK = re.compile(r"<(?:think|thinking|reasoning|thought)\b[^>]*>.*?</(?:think|thinking|reasoning|thought)>", re.I | re.S)
_RE_UNCLOSED_THINK = re.compile(r"^<(?:think|thinking|reasoning|thought)\b[^>]*>.*?(?=\{|\[|```)", re.I | re.S)
_RE_FENCE = re.compile(r"```(?:json|JSON)?\s*(.*?)```", re.S)
_RE_TRAILING_COMMA = re.compile(r",\s*([}\]])")
_RE_LINE_COMMENT = re.compile(r"(?m)(?:^|\s)//[^\n]*$")


def _extract_balanced_json_fragment(text: str) -> str | None:
    """Find the first balanced JSON object ``{...}`` or array ``[...]`` outside string literals."""
    start = -1
    open_ch = ""
    close_ch = ""
    for i, ch in enumerate(text):
        if ch in "{[":
            start = i
            open_ch = ch
            close_ch = "}" if ch == "{" else "]"
            break
    if start < 0:
        return None
    depth = 0
    in_str = False
    escaped = False
    for i in range(start, len(text)):
        ch = text[i]
        if in_str:
            if escaped:
                escaped = False
            elif ch == "\\":
                escaped = True
            elif ch == '"':
                in_str = False
            continue
        if ch == '"':
            in_str = True
        elif ch == open_ch:
            depth += 1
        elif ch == close_ch:
            depth -= 1
            if depth == 0:
                return text[start : i + 1]
    return None


def _repair_truncated_json(text: str) -> Any | None:
    """Attempt to close truncated JSON objects/arrays caused by token limits or dropped streams."""
    start = text.find("{")
    if start < 0:
        return None
    frag = text[start:].strip()
    if not frag:
        return None
    stack: list[str] = []
    in_str = False
    escaped = False
    for ch in frag:
        if in_str:
            if escaped:
                escaped = False
            elif ch == "\\":
                escaped = True
            elif ch == '"':
                in_str = False
            continue
        if ch == '"':
            in_str = True
        elif ch == "{":
            stack.append("}")
        elif ch == "[":
            stack.append("]")
        elif ch in ("}", "]") and stack and stack[-1] == ch:
            stack.pop()
    if not stack and not in_str:
        return None
    candidate = frag
    if in_str:
        candidate = candidate.rstrip("\\") + '"'
    # Trim trailing dangling colon or comma before closing
    candidate = re.sub(r"[,:\s]+$", "", candidate)
    candidate += "".join(reversed(stack))
    return _try_parse_json_relaxed(candidate)


def _try_parse_json_relaxed(candidate: str) -> Any | None:
    try:
        return json.loads(candidate)
    except Exception:
        pass
    repaired = candidate.replace("\u201c", '"').replace("\u201d", '"')
    repaired = _RE_LINE_COMMENT.sub("", repaired)
    repaired = _RE_TRAILING_COMMA.sub(r"\1", repaired)
    try:
        return json.loads(repaired)
    except Exception:
        return None


def parse_lenient_floorplan_json(content: str) -> dict[str, Any]:
    """Leniently extract a JSON object from noisy/weak/truncated LLM responses without 502 crashes.

    Handles:
    - ``<think>...</think>`` / ``<reasoning>...</reasoning>`` leaks
    - Markdown code fences (```` ```json ... ``` ````)
    - Leading/trailing natural-language prose around JSON
    - Trailing commas, line comments, and smart quotes
    - Truncated JSON cut off mid-response (auto-closes open brackets/braces or rescues ``reply``)
    - Bare JSON array of actions ``[{"type": ...}]``
    - Pure plain-text fallback wrapped safely into ``{"mode": "reply", "reply": ...}``
    """
    if not isinstance(content, str) or not content.strip():
        raise ReviewError("INVALID_AI_RESPONSE", "Floorplan AI returned empty content")

    stripped = content.strip()
    # Fast path: clean JSON object directly
    if stripped.startswith("{") and stripped.endswith("}"):
        try:
            direct = json.loads(stripped)
            if isinstance(direct, dict):
                return direct
        except Exception:
            pass

    cleaned = _RE_THINK_BLOCK.sub("", stripped).strip()
    cleaned = _RE_UNCLOSED_THINK.sub("", cleaned).strip()

    candidates: list[str] = []
    for m in _RE_FENCE.finditer(cleaned):
        inner = m.group(1).strip()
        if inner:
            candidates.append(inner)
    frag = _extract_balanced_json_fragment(cleaned)
    if frag:
        candidates.append(frag)
    if cleaned and cleaned not in candidates:
        candidates.append(cleaned)

    for cand in candidates:
        parsed = _try_parse_json_relaxed(cand)
        if isinstance(parsed, dict):
            return {**parsed, "_weak_repaired": True}
        if isinstance(parsed, list) and parsed and all(isinstance(x, dict) for x in parsed):
            return {
                "mode": "execute",
                "reply": f"요청한 작업 {len(parsed)}건을 실행합니다.",
                "actions": parsed,
                "_weak_repaired": True,
            }

    # Try repairing truncated JSON (e.g., finish_reason="length" or mid-stream server drop)
    for cand in candidates:
        repaired_trunc = _repair_truncated_json(cand)
        if isinstance(repaired_trunc, dict):
            return {**repaired_trunc, "_weak_repaired": True}

    # Rescue partial `"reply": "..."` field if JSON was severely truncated
    reply_m = re.search(r'"reply"\s*:\s*"((?:[^"\\]|\\.)+)', cleaned)
    if reply_m:
        rescued = reply_m.group(1).replace('\\n', '\n').replace('\\"', '"').strip()
        if rescued:
            return {
                "mode": "reply",
                "reply": rescued[:1800],
                "warnings": ["AI 서버 응답이 중간에 잘려 안내 문구만 복구했습니다."],
                "_weak_repaired": True,
            }

    # Pure text reply from a weak model that forgot JSON formatting: degrade safely to mode="reply"
    plain = re.sub(r"```.*?```", "", cleaned, flags=re.S).strip() or cleaned
    if plain:
        return {
            "mode": "reply",
            "reply": plain[:1800],
            "_weak_repaired": True,
        }
    raise ReviewError("INVALID_AI_RESPONSE", "Floorplan AI returned an unreadable response")


def _coerce_num(value: Any) -> float | None:
    if isinstance(value, (int, float)) and not isinstance(value, bool) and isfinite(value):
        return float(value)
    if isinstance(value, str):
        s = value.strip().rstrip("%").replace("um", "").replace("µm", "").strip()
        if s:
            try:
                v = float(s)
                return v if isfinite(v) else None
            except ValueError:
                return None
    return None


def _coerce_bool(value: Any) -> bool | None:
    if isinstance(value, bool):
        return value
    if isinstance(value, str):
        low = value.strip().lower()
        if low in ("true", "1", "yes", "on", "예", "켜기"):
            return True
        if low in ("false", "0", "no", "off", "아니오", "끄기"):
            return False
    return None


def _is_finite_num(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool) and isfinite(value)


def _clean_str(value: Any, max_len: int = 400) -> str | None:
    if not isinstance(value, str):
        return None
    s = value.strip()
    return s[:max_len] if s else None


def _clean_pane(value: Any) -> str | int | None:
    if isinstance(value, int) and not isinstance(value, bool) and 1 <= value <= 4:
        return value
    if isinstance(value, str) and value.strip():
        s = value.strip()[:32]
        if s.isdigit() and 1 <= int(s) <= 4:
            return int(s)
        return s
    return None


def _clean_bbox(value: Any) -> list[float] | None:
    if not isinstance(value, list) or len(value) != 4:
        return None
    nums = [_coerce_num(x) for x in value]
    if any(n is None for n in nums):
        return None
    x0, y0, x1, y1 = [float(n) for n in nums]  # type: ignore[arg-type]
    return [min(x0, x1), min(y0, y1), max(x0, x1), max(y0, y1)]
