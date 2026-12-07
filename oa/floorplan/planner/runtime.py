"""OA Advisor connection, live SSE streaming parser, Python compute loop, and request execution."""
from __future__ import annotations

import codecs
from copy import copy
from dataclasses import replace
import json
import queue
import re
import threading
import time
from typing import Any, Callable, Iterator, Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field

from common.area_power.errors import DomainError
from common.sanity_ai_reasoning import ReasoningSettings
from common.sanity_common import ReviewError, canonical_json
from common.sanity_db import Database as HostDatabase
from oa.sanity_ai_connections import ConnectionStore, is_vwp
from oa.sanity_ai_model import OAAdvisor, OASettings

from ..ai_python_sandbox import MAX_CODE_CHARS as PY_MAX_CODE_CHARS
from ..ai_python_sandbox import run_sandboxed_python, sandbox_enabled
from .catalog import (
    COMPUTE_START_BUDGET_S,
    FLOORPLAN_AI_PROMPT_VERSION,
    FLOORPLAN_COMMAND_SCHEMA_VERSION,
    INTERACTIVE_MAX_OUTPUT_TOKENS,
    MAX_COMPUTE_RESULT_CHARS,
    MAX_COMPUTE_STEPS,
    MAX_CONTEXT_BYTES,
    MAX_HOPS,
    MAX_QUERY_RESULTS_BYTES,
    TOP_AI_PROMPT_VERSION,
    TOP_COMMAND_SCHEMA_VERSION,
    TRANSIENT_RETRY_CODES,
    TRANSIENT_RETRY_DELAYS,
    _LOG,
)
from .lenient_json import _clean_str, parse_lenient_floorplan_json
from .prompts import _prune_context_digest, build_floorplan_planner_prompt
from .sanitize_guards import validate_and_guard_plan
from .weak_normalizer import _normalize_weak_model_envelope, _unwrap_tool_call_dict

class FloorplanChatTurn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    role: Literal["user", "assistant"]
    text: str = Field(min_length=1, max_length=2000)
    mode: str | None = Field(default=None, max_length=32)


class FloorplanAiPlanInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    message: str = Field(min_length=1, max_length=4000)
    context_digest: dict[str, Any]
    conversation_history: list[FloorplanChatTurn] = Field(default_factory=list, max_length=12)
    query_results: list[dict[str, Any]] = Field(default_factory=list, max_length=16)
    hop: int = Field(default=0, ge=0, le=MAX_HOPS)
    workspace_mode: Literal["review", "top_planner"] = "review"
    connection_id: str | None = Field(default=None, max_length=80)
    model_id: str | None = Field(default=None, max_length=200)
    project_id: UUID | None = None


def review_error_to_domain(error: ReviewError) -> DomainError:
    code = str(getattr(error, "code", "AI_CALL_FAILED") or "AI_CALL_FAILED")
    if code == "UNAUTHORIZED":
        status = 401
    elif code in {"ACCOUNT_NOT_LINKED", "ACCOUNT_DISABLED", "FORBIDDEN"}:
        status = 403
    elif code.endswith("NOT_FOUND"):
        status = 404
    elif code in {"AI_INPUT_LIMIT", "AI_OUTPUT_LIMIT"}:
        status = 413
    elif code in {
        "AI_NOT_CONFIGURED",
        "AI_CONFIG",
        "AI_TOKEN_STORE_NOT_CONFIGURED",
        "AI_TOKEN_UNAVAILABLE",
        "AI_CONNECTION_UNAVAILABLE",
        "AI_OA_CONNECTION_REQUIRED",
        "AI_CONNECT_FAILED",
    }:
        status = 503
    elif code in {
        "AI_USER_TOKEN_REQUIRED",
        "AI_USER_TOKEN_EXPIRED",
        "AI_CREDENTIAL_SCOPE_CHANGED",
        "AI_AUTH_FAILED",
    }:
        status = 409
    elif code in {"AI_CALL_FAILED", "AI_OUTCOME_UNKNOWN", "INVALID_AI_RESPONSE"}:
        status = 502
    else:
        status = 400
    return DomainError(str(error), code=code.lower(), status_code=status)


def _prepare_interactive_advisor(advisor: OAAdvisor) -> tuple[OAAdvisor, str | None]:
    """Downgrade batch-oriented heavy reasoning for interactive Floorplan commands.

    Never injects unsupported reasoning fields when ``settings.reasoning`` is unset.
    """
    settings = getattr(advisor, "settings", None)
    if not isinstance(settings, OASettings):
        return advisor, None
    reasoning = settings.reasoning
    if reasoning is None or reasoning.mode != "on":
        return advisor, None

    if reasoning.protocol == "chat_template":
        fast = ReasoningSettings(mode="off", protocol="chat_template", effort="default")
        cloned = copy(advisor)
        cloned.settings = replace(settings, reasoning=fast)
        return cloned, "chat_template:on->off"

    if reasoning.protocol == "openai" and reasoning.effort in ("medium", "high", "xhigh", "max"):
        fast = ReasoningSettings(mode="on", protocol="openai", effort="low")
        cloned = copy(advisor)
        cloned.settings = replace(settings, reasoning=fast)
        return cloned, f"openai:{reasoning.effort}->low"

    return advisor, None


def _host_db_for_identity(identity: object):
    access = getattr(identity, "access", None)
    if access is not None and getattr(access, "db", None) is not None:
        return access.db, None
    host = HostDatabase("oa")
    host.__enter__()
    tx = host.transaction()
    tx.__enter__()
    return host, (tx, host)


def _close_host_db(handle) -> None:
    if handle is None:
        return
    tx, host = handle
    try:
        tx.__exit__(None, None, None)
    finally:
        host.__exit__(None, None, None)


def list_oa_floorplan_models(identity: object) -> dict[str, Any]:
    """Return non-secret list of OA-direct AI connections/models available to this user."""
    user_id = getattr(identity, "user_id", "")
    auth_method = getattr(identity, "auth_method", None)
    db, handle = _host_db_for_identity(identity)
    try:
        store = ConnectionStore(db)
        oa_items: list[dict[str, Any]] = []
        vwp_skipped = 0
        if auth_method == "sso":
            for conn in store.user_connections(user_id, include_disabled=False):
                if conn.get("execution_site") == "vwp":
                    vwp_skipped += 1
                    continue
                oa_items.append({
                    "id": conn["id"],
                    "label": conn["label"],
                    "model": conn["model"],
                    "models": conn["models"],
                    "credential_ready": bool(conn.get("credential_ready")),
                    "credential_error": conn.get("credential_error"),
                    "issuance_url": conn.get("issuance_url"),
                })

        legacy_models: list[str] = []
        legacy_default_model: str | None = None
        if not oa_items:
            default_adv = store.default_advisor()
            if default_adv is not None:
                legacy_models = list(default_adv.model_choices())
                legacy_default_model = default_adv.settings.model

        ready_conn = next((c for c in oa_items if c["credential_ready"]), None)
        first_conn = ready_conn or (oa_items[0] if oa_items else None)
        available = bool(ready_conn is not None or legacy_default_model)
        notice = None
        if not available:
            if first_conn is not None and first_conn.get("credential_error"):
                notice = first_conn["credential_error"]
            elif vwp_skipped > 0:
                notice = "AI_OA_CONNECTION_REQUIRED"
            else:
                notice = "AI_NOT_CONFIGURED"

        return {
            "available": available,
            "connections": oa_items,
            "default_connection_id": first_conn["id"] if first_conn else None,
            "default_model_id": first_conn["model"] if first_conn else legacy_default_model,
            "legacy_env_ready": bool(legacy_default_model),
            "legacy_models": legacy_models,
            "notice": notice,
        }
    finally:
        _close_host_db(handle)


def resolve_oa_floorplan_advisor(
    identity: object,
    *,
    connection_id: str | None = None,
    model_id: str | None = None,
) -> OAAdvisor:
    """Resolve and credential-bind an OA-direct ``OAAdvisor`` inside a short DB scope.

    Caller MUST exit the DB transaction BEFORE invoking ``advisor.infer_json(...)``.
    """
    user_id = getattr(identity, "user_id", "")
    auth_method = getattr(identity, "auth_method", None)
    db, handle = _host_db_for_identity(identity)
    try:
        store = ConnectionStore(db)
        if connection_id:
            if auth_method != "sso":
                raise ReviewError("AI_AUTHENTICATED_REQUEST_REQUIRED", "SSO authentication is required for managed AI connections")
            value = store.get(connection_id)
            if is_vwp(value["config"]):
                raise ReviewError("AI_OA_CONNECTION_REQUIRED", "Interactive Floorplan AI requires an OA direct AI connection")
            store.authorize_user(connection_id, user_id)
            advisor = store.advisor(connection_id, model_id)
            token, _ = store.tokens(value).get_token(user_id)
            return advisor.with_user_token(token)

        if auth_method == "sso":
            oa_conns = [c for c in store.user_connections(user_id, include_disabled=False) if c.get("execution_site") != "vwp"]
            ready = next((c for c in oa_conns if c.get("credential_ready")), None)
            if ready is not None:
                cid = ready["id"]
                value = store.get(cid)
                chosen_model = model_id if (model_id and model_id in ready["models"]) else ready["model"]
                advisor = store.advisor(cid, chosen_model)
                token, _ = store.tokens(value).get_token(user_id)
                return advisor.with_user_token(token)
            if oa_conns:
                err = oa_conns[0].get("credential_error") or "AI_USER_TOKEN_REQUIRED"
                raise ReviewError(err, "Register or refresh your personal AI token for the OA connection")

        default_adv = store.default_advisor(model_id)
        if default_adv is None:
            raise ReviewError("AI_NOT_CONFIGURED", "No OA direct AI connection is configured")
        if default_adv.settings.token_source == "user":
            if auth_method != "sso":
                raise ReviewError("AI_AUTHENTICATED_REQUEST_REQUIRED", "SSO authentication is required for user AI tokens")
            from oa.sanity_ai_tokens import UserTokenStore
            token, _ = UserTokenStore(db, store.settings).get_token(user_id)
            return default_adv.with_user_token(token)
        return default_adv
    finally:
        _close_host_db(handle)


def _relax_advisor_for_retry(advisor: OAAdvisor) -> OAAdvisor:
    """On retry after gateway/format errors, drop json_mode which breaks some corporate proxies."""
    settings = getattr(advisor, "settings", None)
    if not isinstance(settings, OASettings) or not settings.json_mode:
        return advisor
    cloned = copy(advisor)
    cloned.settings = replace(settings, json_mode=False)
    return cloned


_MAX_STREAM_THINKING_CHARS = 4000
_RE_OPEN_THINK_TAG = re.compile(r"<(?:think|thinking|reasoning|thought)\b[^>]*>", re.I)
_RE_CLOSE_THINK_TAG = re.compile(r"</(?:think|thinking|reasoning|thought)>", re.I)
_RE_STREAM_MODE = re.compile(r'"mode"\s*:\s*"(execute|query|clarify|unsupported|reply|compute)"')
_RE_STREAM_ACTION_TYPE = re.compile(r'"type"\s*:\s*"((?:[a-z0-9_]+\.[a-z0-9_]+)|get_(?:cells|nets|pins))"')

_STREAM_MODE_STATUS: dict[str, str] = {
    "execute": "실행할 도면 액션을 구성하고 있습니다…",
    "query": "필요한 도면 데이터 조회를 준비하고 있습니다…",
    "clarify": "추가 확인이 필요한 선택지를 정리하고 있습니다…",
    "unsupported": "지원 범위와 대안을 정리하고 있습니다…",
    "reply": "분석 결과를 정리하고 있습니다…",
    "compute": "Python 계산 코드를 작성하고 있습니다…",
}


def _extract_partial_json_string_field(text: str, field_name: str) -> str | None:
    """Extract a possibly-incomplete JSON string field value (e.g. ``reply``) while streaming."""
    marker = f'"{field_name}"'
    pos = text.find(marker)
    if pos < 0:
        return None
    i = pos + len(marker)
    n = len(text)
    while i < n and text[i] in " \t\r\n":
        i += 1
    if i >= n or text[i] != ":":
        return None
    i += 1
    while i < n and text[i] in " \t\r\n":
        i += 1
    if i >= n or text[i] != '"':
        return None
    i += 1
    chars: list[str] = []
    escaped = False
    while i < n:
        ch = text[i]
        i += 1
        if escaped:
            escaped = False
            if ch == "n":
                chars.append("\n")
            elif ch == "t":
                chars.append(" ")
            elif ch == "r":
                continue
            elif ch == "u":
                if i + 4 <= n:
                    hex_str = text[i : i + 4]
                    try:
                        chars.append(chr(int(hex_str, 16)))
                        i += 4
                    except ValueError:
                        break
                else:
                    break
            else:
                chars.append(ch)
            continue
        if ch == "\\":
            escaped = True
            continue
        if ch == '"':
            break
        chars.append(ch)
    out = "".join(chars).strip()
    return out if out else None


class _LivePlanStreamParser:
    """Incrementally parse upstream OpenAI-compatible SSE chunks into live UI thinking/draft events."""

    def __init__(self, api: str, emit: Callable[[dict[str, Any]], None]) -> None:
        self._api = api
        self._emit = emit
        self._utf8 = codecs.getincrementaldecoder("utf-8")("replace")
        self._line_buf = ""
        self._in_think_tag = False
        self._tag_buf = ""
        self._content_acc = ""
        self._thinking_chars = 0
        self._emitted_thinking_phase = False
        self._emitted_mode: str | None = None
        self._last_draft_reply = ""
        self._seen_types: list[str] = []

    def _emit_thinking(self, delta: str) -> None:
        if not delta or self._thinking_chars >= _MAX_STREAM_THINKING_CHARS:
            return
        remaining = _MAX_STREAM_THINKING_CHARS - self._thinking_chars
        clipped = delta[:remaining]
        if not clipped:
            return
        if not self._emitted_thinking_phase:
            self._emitted_thinking_phase = True
            self._emit({"type": "status", "phase": "thinking", "label": "AI가 생각 중입니다…"})
        self._thinking_chars += len(clipped)
        self._emit({"type": "thinking", "delta": clipped})

    def _process_content_delta(self, piece: str) -> None:
        if not piece:
            return
        # Route inline <think>...</think> / <reasoning>...</reasoning> tags to live thinking stream.
        buf = self._tag_buf + piece
        self._tag_buf = ""
        visible_parts: list[str] = []
        while buf:
            if self._in_think_tag:
                m_close = _RE_CLOSE_THINK_TAG.search(buf)
                if m_close:
                    self._emit_thinking(buf[: m_close.start()])
                    self._in_think_tag = False
                    buf = buf[m_close.end() :]
                else:
                    lt = buf.rfind("<")
                    if lt >= 0 and len(buf) - lt <= 16:
                        self._emit_thinking(buf[:lt])
                        self._tag_buf = buf[lt:]
                    else:
                        self._emit_thinking(buf)
                    buf = ""
            else:
                m_open = _RE_OPEN_THINK_TAG.search(buf)
                if m_open:
                    visible_parts.append(buf[: m_open.start()])
                    self._in_think_tag = True
                    buf = buf[m_open.end() :]
                else:
                    lt = buf.rfind("<")
                    if lt >= 0 and len(buf) - lt <= 16:
                        visible_parts.append(buf[:lt])
                        self._tag_buf = buf[lt:]
                    else:
                        visible_parts.append(buf)
                    buf = ""

        visible = "".join(visible_parts)
        if not visible:
            return
        self._content_acc += visible

        if self._emitted_mode is None:
            m_mode = _RE_STREAM_MODE.search(self._content_acc)
            if m_mode:
                mode = m_mode.group(1)
                self._emitted_mode = mode
                self._emit({
                    "type": "status",
                    "phase": "drafting",
                    "label": _STREAM_MODE_STATUS.get(mode, "계획을 작성하고 있습니다…"),
                    "mode": mode,
                })

        partial_reply = _extract_partial_json_string_field(self._content_acc, "reply")
        if partial_reply and len(partial_reply) >= len(self._last_draft_reply) + 3:
            self._last_draft_reply = partial_reply
            self._emit({"type": "draft", "reply": partial_reply[:400]})

        for m_type in _RE_STREAM_ACTION_TYPE.finditer(self._content_acc):
            act_type = m_type.group(1)
            if act_type not in self._seen_types and len(self._seen_types) < 6:
                self._seen_types.append(act_type)
                self._emit({"type": "draft", "hint": act_type, "hints": list(self._seen_types)})

    def _handle_sse_line(self, line: str) -> None:
        s = line.strip()
        if not s.startswith("data:"):
            return
        payload = s[5:].strip()
        if not payload or payload == "[DONE]":
            return
        try:
            chunk = json.loads(payload)
        except ValueError:
            return
        if not isinstance(chunk, dict):
            return

        if self._api == "chat_completions":
            for ch in chunk.get("choices") or []:
                if not isinstance(ch, dict):
                    continue
                delta = ch.get("delta") or {}
                if not isinstance(delta, dict):
                    continue
                r_piece = (
                    delta.get("reasoning_content")
                    or delta.get("reasoning")
                    or delta.get("thinking")
                )
                if isinstance(r_piece, str) and r_piece:
                    self._emit_thinking(r_piece)
                c_piece = delta.get("content")
                if isinstance(c_piece, str) and c_piece:
                    self._process_content_delta(c_piece)
        else:
            ev_type = chunk.get("type")
            if ev_type in (
                "response.reasoning_summary_text.delta",
                "response.reasoning_text.delta",
                "response.reasoning.delta",
            ):
                r_piece = chunk.get("delta")
                if isinstance(r_piece, str) and r_piece:
                    self._emit_thinking(r_piece)
            elif ev_type == "response.output_text.delta":
                c_piece = chunk.get("delta")
                if isinstance(c_piece, str) and c_piece:
                    self._process_content_delta(c_piece)

    def feed(self, chunk: bytes) -> None:
        text = self._utf8.decode(chunk, final=False)
        if not text:
            return
        self._line_buf += text
        while "\n" in self._line_buf:
            line, self._line_buf = self._line_buf.split("\n", 1)
            self._handle_sse_line(line)

    def flush(self) -> None:
        tail = self._utf8.decode(b"", final=True)
        if tail:
            self._line_buf += tail
        if self._line_buf.strip():
            self._handle_sse_line(self._line_buf)
            self._line_buf = ""
        if self._tag_buf:
            if self._in_think_tag:
                self._emit_thinking(self._tag_buf)
            self._tag_buf = ""


# ---------------------------------------------------------------------------
# Sandboxed Python ``compute`` steps (server-side, never reach the browser as actions)
# ---------------------------------------------------------------------------

_COMPUTE_MODE_ALIASES = frozenset({
    "compute", "python", "python.run", "run_python", "calc", "calculate", "calculation", "code", "eval",
})
_COMPUTE_TOOL_ALIASES = frozenset({
    "python.run", "python", "run_python", "compute", "calc", "calculate", "python_exec", "exec_python",
})
_RE_PY_FENCE = re.compile(r"```(?:python|py|python3)[ \t]*\r?\n(.*?)```", re.S | re.I)


def _first_code_field(obj: dict[str, Any]) -> str | None:
    for key in ("code", "python", "script", "source"):
        val = obj.get(key)
        if isinstance(val, str) and val.strip():
            return val
    return None


def _extract_compute_request(raw_value: Any, workspace_mode: str) -> tuple[str, str] | None:
    """Return ``(code, reply)`` when the model asked for a sandboxed Python computation."""
    if not isinstance(raw_value, dict):
        return None
    obj = raw_value
    if "mode" not in obj and not any(k in obj for k in ("actions", "queries", "code")):
        for wrap_key in ("plan", "response", "result", "output", "data"):
            inner = obj.get(wrap_key)
            if isinstance(inner, dict) and ("mode" in inner or "code" in inner):
                obj = inner
                break
    reply = _clean_str(obj.get("reply") or obj.get("message"), 400) or ""
    raw_mode = obj.get("mode")
    mode = raw_mode.strip().lower() if isinstance(raw_mode, str) else ""
    code = _first_code_field(obj)
    has_plan_items = bool(obj.get("actions")) or bool(obj.get("queries"))
    if code and (mode in _COMPUTE_MODE_ALIASES or (not mode and not has_plan_items)):
        return code[:PY_MAX_CODE_CHARS + 1], reply

    def _tool_items(key: str) -> list[dict[str, Any]]:
        items = obj.get(key)
        if not isinstance(items, list) or not items:
            return []
        flat = [_unwrap_tool_call_dict(it) for it in items if isinstance(it, dict)]
        if len(flat) != len(items):
            return []
        for it in flat:
            name = it.get("type") or it.get("tool") or it.get("name") or it.get("query") or it.get("action")
            if not (isinstance(name, str) and name.strip().lower() in _COMPUTE_TOOL_ALIASES and _first_code_field(it)):
                return []
        return flat

    # Weak-model slip: python placed as the only query/action items.
    for key in ("queries", "actions", "tool_calls"):
        items = _tool_items(key)
        if items:
            joined = "\n\n".join(str(_first_code_field(it)) for it in items)
            return joined[:PY_MAX_CODE_CHARS + 1], reply
    _ = workspace_mode
    return None


def parse_lenient_floorplan_plan(content: str) -> dict[str, Any]:
    """``parse_lenient_floorplan_json`` plus support for compute code sent as a fenced python block."""
    if isinstance(content, str):
        fence = _RE_PY_FENCE.search(content)
        if fence:
            remainder = content[: fence.start()] + content[fence.end():]
            try:
                obj = parse_lenient_floorplan_json(remainder) if remainder.strip() else {}
            except ReviewError:
                obj = {}
            mode = obj.get("mode") if isinstance(obj, dict) else None
            if isinstance(mode, str) and mode.strip().lower() in _COMPUTE_MODE_ALIASES:
                if not _first_code_field(obj):
                    obj = {**obj, "code": fence.group(1)}
                return obj
    return parse_lenient_floorplan_json(content)


def _compact_json_preview(value: Any, limit: int) -> str:
    try:
        text = json.dumps(value, ensure_ascii=False, separators=(",", ":"))
    except (TypeError, ValueError):
        text = str(value)
    return text if len(text) <= limit else text[: limit - 1] + "\u2026"


def _build_computation_entry(code: str, reply: str, res: dict[str, Any], elapsed_ms: int, step: int) -> dict[str, Any]:
    ok = bool(res.get("ok"))
    entry: dict[str, Any] = {
        "queryType": "python.run",
        "title": f"Python \uacc4\uc0b0 #{step}",
        "code": code[:PY_MAX_CODE_CHARS],
        "ok": ok,
        "elapsed_ms": max(0, int(elapsed_ms)),
    }
    if reply:
        entry["purpose"] = reply[:300]
    if "result" in res:
        result_text = _compact_json_preview(res["result"], MAX_COMPUTE_RESULT_CHARS + 1)
        entry["result"] = res["result"] if len(result_text) <= MAX_COMPUTE_RESULT_CHARS else result_text[:MAX_COMPUTE_RESULT_CHARS] + "\u2026"
    stdout = res.get("stdout")
    if isinstance(stdout, str) and stdout:
        entry["stdout"] = stdout[:MAX_COMPUTE_RESULT_CHARS]
    if not ok:
        entry["error_type"] = str(res.get("error_type") or "Error")[:60]
        entry["error"] = str(res.get("error") or "\uacc4\uc0b0\uc5d0 \uc2e4\ud328\ud588\uc2b5\ub2c8\ub2e4.")[:600]
        entry["summary"] = f"\uc624\ub958({entry['error_type']}): {entry['error'][:160]}"
    elif "result" in res:
        entry["summary"] = f"\uacb0\uacfc: {_compact_json_preview(res['result'], 180)}"
    elif entry.get("stdout"):
        entry["summary"] = f"\ucd9c\ub825: {entry['stdout'].strip().splitlines()[0][:180] if entry['stdout'].strip() else ''}"
    else:
        entry["summary"] = "\uc2e4\ud589 \uc644\ub8cc (result/print \uac12 \uc5c6\uc74c)"
    return entry


def _compute_budget_reply(reply: str, computations: list[dict[str, Any]]) -> str:
    last_ok = next((c for c in reversed(computations) if c.get("ok")), None)
    if last_ok is not None:
        base = reply or "\uacc4\uc0b0 \uacb0\uacfc\uc785\ub2c8\ub2e4."
        detail = last_ok.get("stdout") if not ("result" in last_ok) else _compact_json_preview(last_ok.get("result"), 600)
        return f"{base}\n{str(detail or '').strip()}"[:1200]
    return "\uacc4\uc0b0 \ub2e8\uacc4 \ud55c\ub3c4\uc5d0 \ub3c4\ub2ec\ud588\uc2b5\ub2c8\ub2e4. \uacc4\uc0b0 \ub300\uc0c1\uacfc \uc870\uac74\uc744 \uc870\uae08 \ub354 \uad6c\uccb4\uc801\uc73c\ub85c \uc54c\ub824\uc8fc\uc138\uc694."


def plan_floorplan_command(
    advisor: OAAdvisor,
    body: FloorplanAiPlanInput,
    *,
    auth_ms: int = 0,
    stream: bool = False,
    emit_event: Callable[[dict[str, Any]], None] | None = None,
) -> dict[str, Any]:
    """Execute one bounded planning request with zero DB handles held.

    Automatically retries transient upstream instability (5xx/429/disconnects/timeouts/
    empty-gateway-bodies) within a tight wall-clock budget, relaxing ``json_mode`` on
    retry and degrading weak-model schema slips gracefully instead of returning HTTP 502.
    When the model returns ``mode="compute"`` the code runs in the isolated Python sandbox
    (``ai_python_sandbox``) and the result is appended to ``query_results`` for up to
    ``MAX_COMPUTE_STEPS`` extra server-internal turns; executed steps are returned as
    ``computations`` so the browser can display them and carry them into later hops.
    When ``stream=True`` and ``emit_event`` is provided, live thinking/progress events are
    emitted incrementally without persisting verbose logs.
    """
    if len(canonical_json(body.context_digest)) > MAX_CONTEXT_BYTES:
        raise ReviewError("AI_INPUT_LIMIT", "Floorplan context digest exceeds the configured bound")
    if len(canonical_json(body.query_results)) > MAX_QUERY_RESULTS_BYTES:
        raise ReviewError("AI_INPUT_LIMIT", "Floorplan query results exceed the configured bound")

    def _emit(evt: dict[str, Any]) -> None:
        if emit_event is not None:
            emit_event(evt)

    ws_mode = body.workspace_mode
    _emit({
        "type": "status",
        "phase": "preparing",
        "label": "도면 컨텍스트와 명령을 분석하고 있습니다…" if body.hop == 0 else f"조회 결과를 바탕으로 다음 단계를 생각 중입니다… ({body.hop + 1}/{MAX_HOPS})",
        "hop": body.hop,
    })

    compact_context = _prune_context_digest(body.context_digest, ws_mode, body.message, body.hop)
    schema_version = TOP_COMMAND_SCHEMA_VERSION if ws_mode == "top_planner" else FLOORPLAN_COMMAND_SCHEMA_VERSION

    packet: dict[str, Any] = {
        "schema_version": schema_version,
        "workspace_mode": ws_mode,
        "hop": body.hop,
        "max_hops": MAX_HOPS,
        "user_message": body.message,
        "context_digest": compact_context,
    }
    if body.conversation_history:
        packet["conversation_history"] = [turn.model_dump(mode="python") for turn in body.conversation_history[-8:]]
    if body.query_results:
        packet["query_results"] = body.query_results

    fast_advisor, reasoning_adjusted = _prepare_interactive_advisor(advisor)
    settings_obj = getattr(fast_advisor, "settings", None)
    settings_timeout = getattr(settings_obj, "timeout", 60)
    settings_api = getattr(settings_obj, "api", "chat_completions")
    requested_model_name = getattr(settings_obj, "model", None)
    retry_budget_s = max(10.0, min(float(settings_timeout or 60), 50.0))

    request_t0 = time.perf_counter()
    retry_reasons: list[str] = []
    attempts = 0
    llm_ms = 0
    compute_ms = 0
    metadata: dict[str, Any] = {}
    advisor_state = {"current": fast_advisor, "use_stream": bool(stream and emit_event is not None)}

    def _infer_once(prompt: str, prompt_version: str) -> tuple[Any, dict[str, Any]]:
        """One LLM planning turn with bounded transient retries."""
        nonlocal attempts, llm_ms
        t0 = time.perf_counter()
        max_attempts = 1 + len(TRANSIENT_RETRY_DELAYS)
        try:
            for attempt_idx in range(max_attempts):
                attempts += 1
                use_upstream_stream = advisor_state["use_stream"]
                stream_parser = _LivePlanStreamParser(settings_api, _emit) if use_upstream_stream else None

                def _observer(phase: str, _parser: _LivePlanStreamParser | None = stream_parser) -> None:
                    if phase == "SENDING":
                        _emit({
                            "type": "status",
                            "phase": "connecting",
                            "label": "OA AI 모델에 요청을 보내고 있습니다…",
                            **({"model": requested_model_name} if requested_model_name else {}),
                            "attempt": attempts,
                        })
                    elif phase == "SERVER_RESPONDED":
                        _emit({
                            "type": "status",
                            "phase": "thinking",
                            "label": "AI가 생각 중입니다…",
                            **({"model": requested_model_name} if requested_model_name else {}),
                        })
                    elif phase == "VALIDATING":
                        if _parser is not None:
                            _parser.flush()
                        _emit({"type": "status", "phase": "validating", "label": "생성된 계획을 검증하고 있습니다…"})

                current_advisor = advisor_state["current"]
                obs_advisor = (
                    current_advisor.with_observer(_observer)
                    if emit_event is not None and hasattr(current_advisor, "with_observer")
                    else current_advisor
                )
                try:
                    try:
                        return obs_advisor.infer_json(
                            packet,
                            prompt,
                            prompt_version,
                            decoder=parse_lenient_floorplan_plan,
                            lenient_content=True,
                            max_output_tokens=INTERACTIVE_MAX_OUTPUT_TOKENS,
                            stream=use_upstream_stream,
                            on_chunk=(stream_parser.feed if stream_parser is not None else None),
                        )
                    except TypeError:
                        # Backwards-compatible fallback for minimal test doubles implementing infer_json(packet, prompt, version)
                        return obs_advisor.infer_json(packet, prompt, prompt_version)
                except ReviewError as exc:
                    err_code = str(getattr(exc, "code", "") or "")
                    elapsed = time.perf_counter() - t0
                    can_retry = (
                        err_code in TRANSIENT_RETRY_CODES
                        and attempt_idx < len(TRANSIENT_RETRY_DELAYS)
                        and elapsed + TRANSIENT_RETRY_DELAYS[attempt_idx] + 4.0 < retry_budget_s
                    )
                    if not can_retry:
                        _LOG.warning(
                            "Floorplan AI failed after %d attempt(s): code=%s workspace=%s elapsed_ms=%d",
                            attempts,
                            err_code,
                            ws_mode,
                            int(elapsed * 1000),
                        )
                        raise
                    retry_reasons.append(err_code)
                    _LOG.warning(
                        "Floorplan AI transient failure (attempt %d/%d, code=%s); retrying after %.2fs",
                        attempt_idx + 1,
                        max_attempts,
                        err_code,
                        TRANSIENT_RETRY_DELAYS[attempt_idx],
                    )
                    _emit({
                        "type": "status",
                        "phase": "retrying",
                        "label": f"일시적 응답 오류로 안정 모드로 재시도 중… ({attempt_idx + 2}/{max_attempts})",
                        "attempt": attempt_idx + 2,
                    })
                    if err_code in {"AI_CALL_FAILED", "INVALID_AI_RESPONSE"}:
                        advisor_state["current"] = _relax_advisor_for_retry(advisor_state["current"])
                        # Fall back to non-streaming POST if an upstream corporate gateway rejects stream=True.
                        advisor_state["use_stream"] = False
                    delay = TRANSIENT_RETRY_DELAYS[attempt_idx]
                    if delay > 0:
                        time.sleep(delay)
            raise ReviewError("AI_CALL_FAILED", "Floorplan AI retries exhausted")  # pragma: no cover
        finally:
            llm_ms += int((time.perf_counter() - t0) * 1000)

    # Planning turns: the model may request up to MAX_COMPUTE_STEPS sandboxed Python computations,
    # whose results are appended to query_results before the next (server-internal) turn.
    computations: list[dict[str, Any]] = []
    compute_warnings: list[str] = []
    compute_enabled = sandbox_enabled()
    prompt_version = FLOORPLAN_AI_PROMPT_VERSION
    prompt = ""
    raw_value: Any = None
    while True:
        compute_available = (
            compute_enabled
            and len(computations) < MAX_COMPUTE_STEPS
            and (time.perf_counter() - request_t0) < COMPUTE_START_BUDGET_S
        )
        prompt, prompt_version = build_floorplan_planner_prompt(
            ws_mode,
            body.message,
            body.context_digest,
            body.hop,
            compute_available=compute_available,
            compute_used=bool(computations),
        )
        raw_value, metadata = _infer_once(prompt, prompt_version)
        compute_req = _extract_compute_request(raw_value, ws_mode)
        if compute_req is None:
            break
        code, compute_reply = compute_req
        if not compute_available:
            raw_value = {"mode": "reply", "reply": _compute_budget_reply(compute_reply, computations)}
            compute_warnings.append(
                "Python 계산 단계 한도에 도달해 마지막 계산 결과로 답변했습니다."
                if computations
                else "Python 계산 샌드박스를 사용할 수 없어 계산 요청을 실행하지 않았습니다."
            )
            break

        step = len(computations) + 1
        _emit({
            "type": "status",
            "phase": "querying",
            "label": f"Python 샌드박스에서 계산 중… ({step}/{MAX_COMPUTE_STEPS})",
        })
        _emit({"type": "draft", **({"reply": compute_reply} if compute_reply else {}), "hint": "python.run", "hints": ["python.run"]})
        t_compute = time.perf_counter()
        sandbox_res = run_sandboxed_python(
            code,
            {"context": body.context_digest, "results": [*body.query_results, *computations]},
        )
        elapsed_compute_ms = int((time.perf_counter() - t_compute) * 1000)
        compute_ms += elapsed_compute_ms
        entry = _build_computation_entry(code, compute_reply, sandbox_res, elapsed_compute_ms, step)
        computations.append(entry)
        _emit({
            "type": "thinking",
            "delta": f"\n[Python 계산 #{step}]\n{entry['code'][:1200]}\n→ {entry['summary']}\n",
        })
        packet["query_results"] = [*body.query_results, *computations]
        packet["compute_steps_used"] = len(computations)
        packet["max_compute_steps"] = MAX_COMPUTE_STEPS

    repaired = isinstance(raw_value, dict) and bool(raw_value.get("_weak_repaired"))
    if isinstance(raw_value, dict):
        _, env_repaired = _normalize_weak_model_envelope(raw_value, ws_mode)
        repaired = repaired or env_repaired

    plan = validate_and_guard_plan(
        raw_value,
        body.context_digest,
        hop=body.hop,
        workspace_mode=ws_mode,
        graceful=True,
    )
    if compute_warnings:
        plan["warnings"] = [*(plan.get("warnings") or []), *compute_warnings][:8]
    public_meta = {
        "model": metadata.get("model"),
        "requested_model": metadata.get("requested_model"),
        "connection_label": metadata.get("connection_label") or metadata.get("provider"),
        "prompt_version": metadata.get("prompt_version") or prompt_version,
        "workspace_mode": ws_mode,
        "usage": metadata.get("usage") or {},
        "timing_ms": {
            "auth_ms": max(0, int(auth_ms)),
            "llm_ms": max(0, llm_ms),
            "total_ms": max(0, int(auth_ms)) + max(0, llm_ms) + max(0, compute_ms),
            **({"compute_ms": compute_ms} if computations else {}),
        },
        "prompt_bytes": len(prompt.encode("utf-8")),
        "input_bytes": metadata.get("input_bytes"),
        "output_bytes": metadata.get("output_bytes"),
        "reasoning_adjusted": reasoning_adjusted,
        "repaired": repaired,
        "attempts": attempts,
        "retries": len(retry_reasons),
        **({"retry_reasons": retry_reasons} if retry_reasons else {}),
        **({"compute_steps": len(computations)} if computations else {}),
        **({"finish_reason": metadata["finish_reason"]} if metadata.get("finish_reason") else {}),
        **({"truncated": True} if metadata.get("truncated") else {}),
    }
    return {
        "plan": plan,
        "model_meta": public_meta,
        **({"computations": computations} if computations else {}),
    }


def iter_floorplan_command_sse(
    advisor: OAAdvisor,
    body: FloorplanAiPlanInput,
    *,
    auth_ms: int = 0,
) -> Iterator[bytes]:
    """Yield UTF-8 SSE frames carrying live AI thinking/status updates and the final plan result."""
    ev_queue: queue.Queue[dict[str, Any] | None] = queue.Queue(maxsize=256)
    stop_flag = threading.Event()

    def _enqueue(evt: dict[str, Any]) -> None:
        if stop_flag.is_set():
            return
        try:
            ev_queue.put(evt, timeout=0.5)
        except queue.Full:
            # Drop intermediate thinking chunks if a slow client lags; final result uses blocking put.
            pass

    def _worker() -> None:
        try:
            res = plan_floorplan_command(
                advisor,
                body,
                auth_ms=auth_ms,
                stream=True,
                emit_event=_enqueue,
            )
            if not stop_flag.is_set():
                ev_queue.put({"type": "result", **res})
        except ReviewError as exc:
            dom = review_error_to_domain(exc)
            if not stop_flag.is_set():
                ev_queue.put({
                    "type": "error",
                    "code": dom.code.upper(),
                    "status": dom.status_code,
                    "message": str(dom),
                })
        except Exception:
            _LOG.exception("Unexpected error in floorplan AI SSE worker")
            if not stop_flag.is_set():
                ev_queue.put({
                    "type": "error",
                    "code": "AI_CALL_FAILED",
                    "status": 502,
                    "message": "OA AI 계획 수립 중 예기치 않은 오류가 발생했습니다.",
                })
        finally:
            try:
                ev_queue.put(None, timeout=1.0)
            except queue.Full:
                pass

    worker = threading.Thread(target=_worker, name="fp-ai-plan-sse", daemon=True)
    worker.start()
    last_emit = time.monotonic()
    try:
        while True:
            try:
                item = ev_queue.get(timeout=0.5)
            except queue.Empty:
                if time.monotonic() - last_emit >= 2.5:
                    last_emit = time.monotonic()
                    yield b": keepalive\n\n"
                continue
            if item is None:
                break
            last_emit = time.monotonic()
            yield f"data: {json.dumps(item, ensure_ascii=False)}\n\n".encode("utf-8")
    finally:
        stop_flag.set()
