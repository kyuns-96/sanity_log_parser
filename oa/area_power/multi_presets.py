"""Revisioned Area/Power multi-version comparison screen preset store in WS_CONFIG.

Zero-DDL persistence layered on existing immutable ``WS_CONFIG`` rows:
- Personal presets: bound to ``(area_project_id, user_id)``
  (``apmp_u1.<sha256[:40]>.<10-digit rev>``)
- Project-shared presets: bound to ``area_project_id``
  (``apmp_p1.<sha256[:40]>.<10-digit rev>``), readable by authorized project
  members and writable by users with project write/admin permission.
"""
from __future__ import annotations

from datetime import datetime, timezone
import hashlib
from typing import Any, Literal
from uuid import UUID, uuid4

from pydantic import BaseModel, ConfigDict, Field

from common.area_power.analysis import MAX_MULTI_UPLOADS, MIN_MULTI_UPLOADS
from common.area_power.errors import DomainError
from common.sanity_clustering import check
from common.sanity_common import ReviewError, canonical_json
from common.sanity_db import lock_key
from oa.common_artifacts import host_db_context
from oa.sanity_ws_config import read_latest_revisioned_ws_config, write_revisioned_ws_config

PERSONAL_NAMESPACE = "oa-area-multi-presets-personal-v1"
SHARED_NAMESPACE = "oa-area-multi-presets-shared-v1"
PERSONAL_PREFIX_ROOT = "apmp_u1."
SHARED_PREFIX_ROOT = "apmp_p1."

MAX_PRESETS_PER_SCOPE = 40
MAX_PRESET_JSON_BYTES = 64 * 1024
MAX_COLUMNS = 14
MAX_STACK_PRESETS = 4
MAX_TAG_LEN = 32

ALLOWED_CHART_VIEW_MODES = frozenset({"both", "line", "stack"})
ALLOWED_REF_MODES = frozenset({"baseline", "step"})
ALLOWED_CHANGE_MODES = frozenset({"eff", "pct", "abs", "none"})
ALLOWED_STACK_SCALE_MODES = frozenset({"primary", "secondary"})
ALLOWED_STACK_PRESET_IDS = frozenset({
    "vth_all",
    "vth_detail",
    "vth_comb",
    "vth_seq",
    "power_parts",
    "power_groups",
    "power_logic_split",
    "area_groups",
    "drive_groups",
})


def _safe_str(val: Any, max_len: int, default: str = "") -> str:
    if not isinstance(val, str):
        return default
    return val.strip()[:max_len]


def _safe_bool(val: Any, default: bool = False) -> bool:
    return val if isinstance(val, bool) else default


def _safe_str_list(raw: Any, *, max_items: int, max_len: int, allowed: frozenset[str] | None = None) -> list[str]:
    if not isinstance(raw, list):
        return []
    out: list[str] = []
    seen: set[str] = set()
    for item in raw:
        if len(out) >= max_items:
            break
        s = _safe_str(item, max_len)
        if not s or s in seen:
            continue
        if allowed is not None and s not in allowed:
            continue
        seen.add(s)
        out.append(s)
    return out


def sanitize_multi_preset_state(raw: Any) -> dict[str, Any]:
    """Validate and normalize a multi-version comparison screen snapshot."""
    if not isinstance(raw, dict):
        raise ReviewError("INVALID_REQUEST", "Preset state must be an object.")

    raw_uploads = raw.get("selected_upload_ids")
    if not isinstance(raw_uploads, list):
        raise ReviewError("INVALID_REQUEST", "Selected upload IDs are required.")
    upload_ids: list[str] = []
    seen_uploads: set[str] = set()
    for item in raw_uploads:
        if not isinstance(item, str):
            raise ReviewError("INVALID_REQUEST", "Upload identifiers must be valid UUIDs.")
        try:
            normalized = str(UUID(item.strip()))
        except ValueError:
            raise ReviewError("INVALID_REQUEST", "Upload identifiers must be valid UUIDs.") from None
        if normalized in seen_uploads:
            raise ReviewError("INVALID_REQUEST", "Each upload may be selected at most once.")
        seen_uploads.add(normalized)
        upload_ids.append(normalized)
    if len(upload_ids) < MIN_MULTI_UPLOADS or len(upload_ids) > MAX_MULTI_UPLOADS:
        raise ReviewError(
            "INVALID_REQUEST",
            f"Multi-version preset requires between {MIN_MULTI_UPLOADS} and {MAX_MULTI_UPLOADS} uploads.",
        )

    raw_base = raw.get("baseline_index", 0)
    try:
        base_idx = int(raw_base) if not isinstance(raw_base, bool) else 0
    except (TypeError, ValueError):
        base_idx = 0
    base_idx = max(0, min(len(upload_ids) - 1, base_idx))

    custom_tags: dict[str, str] = {}
    raw_tags = raw.get("custom_tags")
    if isinstance(raw_tags, dict):
        for k, v in raw_tags.items():
            if len(custom_tags) >= MAX_MULTI_UPLOADS:
                break
            key = _safe_str(k, 120)
            val = _safe_str(v, MAX_TAG_LEN)
            if key and val:
                custom_tags[key] = val

    chart_view_mode = _safe_str(raw.get("chart_view_mode"), 16, "both")
    if chart_view_mode not in ALLOWED_CHART_VIEW_MODES:
        chart_view_mode = "both"

    active_stack_presets = _safe_str_list(
        raw.get("active_stack_presets"),
        max_items=MAX_STACK_PRESETS,
        max_len=40,
        allowed=ALLOWED_STACK_PRESET_IDS,
    )

    stack_card_options: dict[str, dict[str, Any]] = {}
    raw_stack_opts = raw.get("stack_card_options")
    if isinstance(raw_stack_opts, dict):
        for preset_key, opts in raw_stack_opts.items():
            if preset_key not in ALLOWED_STACK_PRESET_IDS or not isinstance(opts, dict):
                continue
            scale_mode = _safe_str(opts.get("scale_mode"), 16, "primary")
            if scale_mode not in ALLOWED_STACK_SCALE_MODES:
                scale_mode = "primary"
            disabled_ids = _safe_str_list(opts.get("disabled_ids"), max_items=12, max_len=64)
            if scale_mode != "primary" or disabled_ids:
                stack_card_options[preset_key] = {
                    "scale_mode": scale_mode,
                    "disabled_ids": disabled_ids,
                }

    columns = _safe_str_list(raw.get("columns"), max_items=MAX_COLUMNS, max_len=64)
    if not columns:
        columns = ["logic_area", "pwr_all_total_mw"]

    ref_mode = _safe_str(raw.get("ref_mode"), 16, "baseline")
    if ref_mode not in ALLOWED_REF_MODES:
        ref_mode = "baseline"

    change_mode = _safe_str(raw.get("change_mode"), 16, "eff")
    if change_mode not in ALLOWED_CHANGE_MODES:
        change_mode = "eff"

    sort_key = _safe_str(raw.get("sort_key"), 80, "size") or "size"
    sort_desc = _safe_bool(raw.get("sort_desc"), True)

    min_area = _safe_str(raw.get("min_area"), 40)
    if min_area and not all(ch.isdigit() or ch == "." for ch in min_area):
        min_area = ""

    tags_preview = _safe_str_list(raw.get("tags_preview"), max_items=4, max_len=MAX_TAG_LEN)

    return {
        "block_id": _safe_str(raw.get("block_id"), 120),
        "block_name": _safe_str(raw.get("block_name"), 160),
        "corner_filter": _safe_str(raw.get("corner_filter"), 240),
        "selected_upload_ids": upload_ids,
        "baseline_index": base_idx,
        "custom_tags": custom_tags,
        "tags_preview": tags_preview,
        "gate_count": _safe_bool(raw.get("gate_count"), False),
        "selector_collapsed": _safe_bool(raw.get("selector_collapsed"), False),
        "chart_collapsed": _safe_bool(raw.get("chart_collapsed"), False),
        "chart_view_mode": chart_view_mode,
        "active_stack_presets": active_stack_presets,
        "stack_card_options": stack_card_options,
        "focused_path": _safe_str(raw.get("focused_path"), 1000),
        "columns": columns,
        "min_area": min_area,
        "ref_mode": ref_mode,
        "change_mode": change_mode,
        "changed_only": _safe_bool(raw.get("changed_only"), False),
        "sort_key": sort_key,
        "sort_desc": sort_desc,
        "search": _safe_str(raw.get("search"), 1000),
    }


def _preset_summary(state: dict[str, Any]) -> dict[str, Any]:
    return {
        "block_name": state["block_name"],
        "version_count": len(state["selected_upload_ids"]),
        "tags_preview": state.get("tags_preview") or [],
        "gate_count": state["gate_count"],
        "chart_view_mode": state["chart_view_mode"],
        "stack_count": len(state["active_stack_presets"]),
        "column_count": len(state["columns"]),
        "has_focus": bool(state["focused_path"]),
        "has_search": bool(state["search"]),
    }


class SaveMultiComparePresetInput(BaseModel):
    model_config = ConfigDict(extra="forbid")

    name: str = Field(..., min_length=1, max_length=80)
    description: str = Field(default="", max_length=240)
    scope: Literal["personal", "shared"] = "personal"
    preset_id: str | None = Field(default=None, max_length=80)
    state: dict[str, Any] = Field(default_factory=dict)


class DeleteMultiComparePresetInput(BaseModel):
    model_config = ConfigDict(extra="forbid")

    scope: Literal["personal", "shared"] = "personal"


class MultiComparePresetStore:
    """Revisioned WS_CONFIG store for project-scoped Area/Power multi-compare presets."""

    def __init__(self, db) -> None:
        self.db = db

    @staticmethod
    def _personal_prefix(project_id: UUID, user_id: str) -> str:
        check(isinstance(user_id, str) and 1 <= len(user_id) <= 200, "UNAUTHORIZED")
        digest = hashlib.sha256(f"{project_id}:{user_id}".encode("utf-8")).hexdigest()[:40]
        return PERSONAL_PREFIX_ROOT + digest + "."

    @staticmethod
    def _shared_prefix(project_id: UUID) -> str:
        digest = hashlib.sha256(str(project_id).encode("utf-8")).hexdigest()[:40]
        return SHARED_PREFIX_ROOT + digest + "."

    def _scope_location(
        self,
        project_id: UUID,
        user_id: str,
        scope: Literal["personal", "shared"],
    ) -> tuple[str, str, str | None]:
        if scope == "shared":
            return self._shared_prefix(project_id), SHARED_NAMESPACE, None
        return self._personal_prefix(project_id, user_id), PERSONAL_NAMESPACE, user_id

    def _lock_scope(self, project_id: UUID, user_id: str, scope: Literal["personal", "shared"]) -> None:
        lock_name = f"ap_multi_preset:{scope}:{project_id}:{'' if scope == 'shared' else user_id}"
        self.db.execute("SELECT pg_advisory_xact_lock(%s)", (lock_key(lock_name),))

    def _read_catalog(
        self,
        prefix: str,
        namespace: str,
        project_id: UUID,
        expected_user_id: str | None,
    ) -> tuple[int, list[dict[str, Any]]]:
        row, value = read_latest_revisioned_ws_config(self.db, prefix, error_code="INVALID_REQUEST")
        if row is None or value is None:
            return 0, []
        check(
            isinstance(value, dict)
            and value.get("namespace") == namespace
            and value.get("project_id") == str(project_id)
            and isinstance(value.get("revision"), int)
            and isinstance(value.get("presets"), list)
            and (expected_user_id is None or value.get("user_id") == expected_user_id),
            "INVALID_REQUEST",
        )
        return int(value["revision"]), list(value["presets"])

    def _write_catalog(
        self,
        prefix: str,
        namespace: str,
        scope: Literal["personal", "shared"],
        project_id: UUID,
        user_id: str,
        next_rev: int,
        next_presets: list[dict[str, Any]],
    ) -> None:
        payload: dict[str, Any] = {
            "namespace": namespace,
            "schema_version": 1,
            "project_id": str(project_id),
            "revision": next_rev,
            "presets": next_presets,
        }
        if scope == "personal":
            payload["user_id"] = user_id
        write_revisioned_ws_config(self.db, prefix, next_rev, payload)

    def list_presets(self, project_id: UUID, user_id: str) -> dict[str, Any]:
        p_rev, personal = self._read_catalog(
            self._personal_prefix(project_id, user_id), PERSONAL_NAMESPACE, project_id, user_id
        )
        s_rev, shared = self._read_catalog(
            self._shared_prefix(project_id), SHARED_NAMESPACE, project_id, None
        )
        personal.sort(key=lambda x: str(x.get("updated_at") or ""), reverse=True)
        shared.sort(key=lambda x: str(x.get("updated_at") or ""), reverse=True)
        return {
            "personal": personal,
            "shared": shared,
            "personal_revision": p_rev,
            "shared_revision": s_rev,
        }

    def save_preset(
        self,
        project_id: UUID,
        user_id: str,
        actor_label: str,
        *,
        scope: Literal["personal", "shared"],
        can_manage_shared: bool,
        name: str,
        description: str = "",
        preset_id: str | None = None,
        state: dict[str, Any],
    ) -> dict[str, Any]:
        if scope == "shared" and not can_manage_shared:
            raise ReviewError("FORBIDDEN", "Project write permission is required for shared presets.")
        clean_name = _safe_str(name, 80)
        check(len(clean_name) >= 1, "INVALID_REQUEST", "Preset name is required.")
        clean_desc = _safe_str(description, 240)
        clean_state = sanitize_multi_preset_state(state)

        prefix, namespace, expected_uid = self._scope_location(project_id, user_id, scope)
        self._lock_scope(project_id, user_id, scope)

        cur_rev, presets = self._read_catalog(prefix, namespace, project_id, expected_uid)
        now_iso = datetime.now(timezone.utc).isoformat()
        target_id = _safe_str(preset_id, 80) or str(uuid4())
        existing = next((p for p in presets if p.get("id") == target_id), None)
        if existing is None and len(presets) >= MAX_PRESETS_PER_SCOPE:
            raise ReviewError("INVALID_REQUEST", f"Up to {MAX_PRESETS_PER_SCOPE} presets can be saved per scope.")

        record: dict[str, Any] = {
            "id": target_id,
            "scope": scope,
            "name": clean_name,
            "description": clean_desc,
            "state": clean_state,
            "summary": _preset_summary(clean_state),
            "created_by": existing.get("created_by") if existing else (actor_label or user_id),
            "updated_by": actor_label or user_id,
            "created_at": existing.get("created_at") if existing else now_iso,
            "updated_at": now_iso,
        }
        if len(canonical_json(record)) > MAX_PRESET_JSON_BYTES:
            raise ReviewError("INVALID_REQUEST", "Preset payload exceeds size limit.")

        next_presets = [record if p.get("id") == target_id else p for p in presets]
        if existing is None:
            next_presets.insert(0, record)

        next_rev = cur_rev + 1
        self._write_catalog(prefix, namespace, scope, project_id, user_id, next_rev, next_presets)
        return {"preset": record, "revision": next_rev}

    def delete_preset(
        self,
        project_id: UUID,
        user_id: str,
        *,
        scope: Literal["personal", "shared"],
        can_manage_shared: bool,
        preset_id: str,
    ) -> dict[str, Any]:
        if scope == "shared" and not can_manage_shared:
            raise ReviewError("FORBIDDEN", "Project write permission is required to delete shared presets.")
        target_id = _safe_str(preset_id, 80)
        check(len(target_id) >= 1, "INVALID_REQUEST", "Preset ID is required.")

        prefix, namespace, expected_uid = self._scope_location(project_id, user_id, scope)
        self._lock_scope(project_id, user_id, scope)

        cur_rev, presets = self._read_catalog(prefix, namespace, project_id, expected_uid)
        next_presets = [p for p in presets if p.get("id") != target_id]
        if len(next_presets) == len(presets):
            raise ReviewError("NOT_FOUND", "Preset not found.")

        next_rev = cur_rev + 1
        self._write_catalog(prefix, namespace, scope, project_id, user_id, next_rev, next_presets)
        return {"deleted": True, "preset_id": target_id, "revision": next_rev}


def _can_manage_shared(service, conn, project: dict[str, Any]) -> bool:
    if service.access is None or service.access.development or service.access.is_admin:
        return True
    try:
        service.authorize(conn, project, write=True)
        return True
    except (ReviewError, DomainError):
        return False


def list_project_presets(service, project_id: UUID) -> dict[str, Any]:
    actor = service.access.actor
    with service.db.connect() as conn:
        project = service.db.record(conn, project_id, kind="project")
        can_shared = _can_manage_shared(service, conn, project)
    with host_db_context(actor, transaction=False) as db:
        data = MultiComparePresetStore(db).list_presets(project_id, actor.user_id)
    return {**data, "can_manage_shared": can_shared}


def save_project_preset(service, project_id: UUID, body: SaveMultiComparePresetInput) -> dict[str, Any]:
    actor = service.access.actor
    clean_state = sanitize_multi_preset_state(body.state)
    with service.db.connect() as conn:
        project = service.db.record(conn, project_id, kind="project")
        can_shared = _can_manage_shared(service, conn, project)
        if body.scope == "shared" and not can_shared:
            raise ReviewError("FORBIDDEN", "Project write permission is required for shared presets.")
        block_area_id: UUID | None = None
        for uid_str in clean_state["selected_upload_ids"]:
            upl = service.ready_upload(conn, UUID(uid_str))
            if upl["project_id"] != project_id:
                raise DomainError(
                    "Preset uploads must belong to the current project.",
                    code="scope_mismatch",
                    status_code=422,
                )
            if block_area_id is None:
                block_area_id = upl["block_id"]
            elif upl["block_id"] != block_area_id:
                raise DomainError(
                    "Preset uploads must stay within one block.",
                    code="scope_mismatch",
                    status_code=422,
                )
    actor_label = getattr(actor, "reviewer", None) or actor.user_id
    with host_db_context(actor, transaction=True) as db:
        return MultiComparePresetStore(db).save_preset(
            project_id,
            actor.user_id,
            actor_label,
            scope=body.scope,
            can_manage_shared=can_shared,
            name=body.name,
            description=body.description,
            preset_id=body.preset_id,
            state=clean_state,
        )


def delete_project_preset(
    service,
    project_id: UUID,
    preset_id: str,
    body: DeleteMultiComparePresetInput,
) -> dict[str, Any]:
    actor = service.access.actor
    with service.db.connect() as conn:
        project = service.db.record(conn, project_id, kind="project")
        can_shared = _can_manage_shared(service, conn, project)
    with host_db_context(actor, transaction=True) as db:
        return MultiComparePresetStore(db).delete_preset(
            project_id,
            actor.user_id,
            scope=body.scope,
            can_manage_shared=can_shared,
            preset_id=preset_id,
        )
