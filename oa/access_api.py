"""Welcome-page permission requests and administrator management for real SSO."""
from __future__ import annotations

from contextlib import contextmanager
import logging
from typing import Annotated, Literal
from urllib.parse import urlsplit
from uuid import UUID

from fastapi import APIRouter, Depends, Request
from pydantic import BaseModel, ConfigDict, Field, StringConstraints

from common.sanity_config import load_environment
from common.sanity_common import ReviewError
from common.sanity_db import Database
from oa.access_notifications import (
    MAX_RECIPIENTS,
    AccessNotificationStore,
    _UNSET,
    build_requester_email,
    configured_user_mail_domain,
    enqueue_access_notification_test_mail,
    mail_queue_status,
    try_enqueue_access_decision_mail,
    try_enqueue_access_request_mail,
)
from oa.atlas_area_sync import resolve_project_sync_metadata, try_auto_prepare_area_scope
from oa.sanity_auth import Actor
from oa.sanity_workspace import WorkspaceStore
from oa.sanity_access import AccessStore, access_lock, administrator_id, lock_and_open_access, require_mutation_request

logger = logging.getLogger(__name__)

Identifier = Annotated[str, Field(pattern=r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$")]
Name = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=100, pattern=r"^[^\x00-\x1f\x7f]+$")]


class AccessCommand(BaseModel):
    # Do not normalize opaque project, block or account IDs.
    model_config = ConfigDict(extra="forbid")


class ProjectCommand(AccessCommand):
    request_id: UUID
    name: Name
    process: Name | None = None
    description: Annotated[str, StringConstraints(strip_whitespace=True, max_length=1000, pattern=r"^[^\x00-\x1f\x7f]*$")] = ""


class ProjectUpdateCommand(AccessCommand):
    name: Name
    process: Name | None = None
    description: Annotated[str, StringConstraints(strip_whitespace=True, max_length=1000, pattern=r"^[^\x00-\x1f\x7f]*$")] = ""
    top_block_id: Identifier | None = None


class ProjectTopBlockCommand(AccessCommand):
    top_block_id: Identifier | None = None


class ProjectVisibilityCommand(AccessCommand):
    hidden: bool
    reason: Annotated[str, StringConstraints(strip_whitespace=True, max_length=500, pattern=r"^[^\x00-\x1f\x7f]*$")] = ""


class ProjectDeleteCommand(AccessCommand):
    force: bool = False
    confirm_name: Name
    reason: Annotated[str, StringConstraints(strip_whitespace=True, max_length=1000, pattern=r"^[^\x00-\x1f\x7f]*$")] = ""


class BlockCommand(AccessCommand):
    request_id: UUID
    name: Name


OptionalReason = Annotated[str, StringConstraints(strip_whitespace=True, max_length=2000, pattern=r"^[^\x00-\x1f\x7f]*$")]


class PermissionCommand(AccessCommand):
    request_id: UUID
    role: Literal["MEMBER", "TOP", "OWNER"]
    project_id: Identifier
    block_id: Identifier | None = None
    reason: OptionalReason = ""


class DecisionCommand(AccessCommand):
    command_id: UUID
    decision: Literal["APPROVE", "REJECT"]
    reason: OptionalReason = ""
    expected_revision: int = Field(ge=0, strict=True)


class RevokeCommand(AccessCommand):
    command_id: UUID
    reason: OptionalReason = ""
    expected_revision: int = Field(ge=0, strict=True)


class AccessNotificationCommand(AccessCommand):
    enabled: bool = Field(strict=True)
    recipients: list[str] = Field(default_factory=list, max_length=MAX_RECIPIENTS)
    notify_requester_on_decision: bool | None = Field(default=None, strict=True)
    user_mail_domain: str | None = Field(default=None, max_length=255)
    expected_revision: int = Field(ge=0, strict=True)


class AccessNotificationTestCommand(AccessCommand):
    pass


def _verified_request_origin(request: Request) -> str | None:
    """Return validated http(s) Origin matching Host as fallback server URL for mail CTA links."""
    origin = (request.headers.get("origin") or "").strip()
    if not origin:
        return None
    try:
        parsed = urlsplit(origin)
    except ValueError:
        return None
    host = (request.headers.get("host") or "").strip()
    if (
        parsed.scheme not in {"http", "https"}
        or not parsed.netloc
        or parsed.username is not None
        or parsed.password is not None
        or parsed.path
        or parsed.query
        or parsed.fragment
        or (host and parsed.netloc.lower() != host.lower())
    ):
        return None
    return f"{parsed.scheme}://{parsed.netloc}"


@contextmanager
def _access(actor, *, write=False):
    configured = administrator_id(load_environment())
    if not isinstance(actor, Actor) or actor.auth_method != "sso":
        raise ReviewError("FORBIDDEN", "SSO is required for permission management")
    if configured is None:
        raise ReviewError("AUTHORIZATION_NOT_IMPLEMENTED", "Permission management is not configured")
    with Database("oa") as db, db.transaction():
        # REPEATABLE READ (including a server default) could retain a snapshot
        # taken before waiting for another transaction's revocation to finish.
        store = lock_and_open_access(db, configured, actor, exclusive=write, readonly=not write)
        yield store


def create_access_router(authenticated_dependency):
    router = APIRouter()

    @router.get("/api/access/catalog")
    def catalog(include_hidden: bool = False, actor=Depends(authenticated_dependency)):
        with _access(actor) as store:
            show_hidden = bool(include_hidden and store.is_admin(actor.user_id))
            data = store.catalog(include_hidden=show_hidden)
            missing_ids = [p["id"] for p in data["projects"] if "process" not in p]
            cfg_rows = store.db.execute(
                "SELECT workspace_key, payload FROM {oa} WHERE record_type='WS_CONFIG' AND workspace_key IS NOT NULL "
                "AND (workspace_key LIKE %s OR workspace_key LIKE %s OR workspace_key LIKE %s) "
                "ORDER BY CASE WHEN workspace_key LIKE %s THEN 0 ELSE 1 END ASC, "
                "COALESCE((payload->>'revision')::bigint, 0) ASC, created_at ASC",
                ("atlas.project-process.%", "atlas.pmeta.%", "atlas.process.%", "atlas.project-process.%"),
            ).fetchall()
            process_by_project: dict[str, str | None] = {}
            processes: list[dict] = []
            for row in cfg_rows:
                wk = row.get("workspace_key") or ""
                payload = row["payload"] or {}
                if wk.startswith("atlas.process."):
                    processes.append(payload)
                elif missing_ids:
                    pid = payload.get("project_id")
                    if pid and "process" in payload:
                        process_by_project[pid] = payload["process"]
            processes.sort(key=lambda item: str(item.get("name") or ""))
            for p in data["projects"]:
                if "process" not in p:
                    p["process"] = process_by_project.get(p["id"])
            return {**data, "processes": processes}

    @router.get("/api/access/me")
    def me(actor=Depends(authenticated_dependency)):
        with _access(actor) as store:
            return store.snapshot(actor.user_id)

    @router.post("/api/access/requests")
    def request_access(body: PermissionCommand, request: Request, actor=Depends(authenticated_dependency)):
        require_mutation_request(request)
        area_on = bool(getattr(request.app.state, "area_power_enabled", False))
        mail_ctx = None
        with _access(actor, write=True) as store:
            req_key = str(body.request_id)
            was_existing = req_key in store.registry_state()["commands"]
            result = store.request(actor, **body.model_dump())
            if not was_existing:
                notify_cfg = None
                try:
                    notify_cfg = AccessNotificationStore(store.db).current()
                except ReviewError as exc:
                    logger.warning("Access notification config read skipped (%s)", exc.code)
                if notify_cfg and notify_cfg["enabled"] and notify_cfg["recipients"]:
                    state = store.registry_state()
                    recorded = state["requests"].get(req_key) or {}
                    catalog = store.catalog(include_hidden=True)
                    project_info = next((p for p in catalog["projects"] if p["id"] == body.project_id), None)
                    project_name = (
                        (project_info or {}).get("name")
                        or (state["projects"].get(body.project_id) or {}).get("name")
                        or body.project_id
                    )
                    identity = store.active_identity(actor.user_id)
                    pending_count = sum(1 for item in state["requests"].values() if item.get("status") == "PENDING")
                    mail_ctx = {
                        "recipients": notify_cfg["recipients"],
                        "request_id": req_key,
                        "requester_user_id": actor.user_id,
                        "requester_display_name": identity["display_name"],
                        "project_id": body.project_id,
                        "project_name": project_name,
                        "role": body.role,
                        "reason": body.reason,
                        "requested_at": recorded.get("created_at") or "",
                        "pending_count": pending_count,
                        "dashboard_url": _verified_request_origin(request),
                    }
        if mail_ctx is not None:
            try_enqueue_access_request_mail(area_enabled=area_on, **mail_ctx)
        return result

    @router.get("/api/admin/access")
    def administrator_access(request: Request, actor=Depends(authenticated_dependency)):
        area_on = bool(getattr(request.app.state, "area_power_enabled", False))
        with _access(actor) as store:
            snapshot = store.admin_snapshot(actor)
            notify_cfg = AccessNotificationStore(store.db).current()
        return {**snapshot, "notifications": {**notify_cfg, **mail_queue_status(area_enabled=area_on)}}

    @router.get("/api/admin/access/notifications")
    def administrator_access_notifications(request: Request, actor=Depends(authenticated_dependency)):
        area_on = bool(getattr(request.app.state, "area_power_enabled", False))
        with _access(actor) as store:
            store.require_admin(actor)
            config = AccessNotificationStore(store.db).current()
        return {**config, **mail_queue_status(area_enabled=area_on)}

    @router.post("/api/admin/access/notifications")
    def save_administrator_access_notifications(
        body: AccessNotificationCommand,
        request: Request,
        actor=Depends(authenticated_dependency),
    ):
        require_mutation_request(request)
        area_on = bool(getattr(request.app.state, "area_power_enabled", False))
        with _access(actor, write=True) as store:
            store.require_admin(actor)
            domain_arg = body.user_mail_domain if "user_mail_domain" in body.model_fields_set else _UNSET
            config = AccessNotificationStore(store.db).save(
                actor.user_id,
                enabled=body.enabled,
                recipients=body.recipients,
                expected_revision=body.expected_revision,
                notify_requester_on_decision=body.notify_requester_on_decision,
                user_mail_domain=domain_arg,
            )
        return {**config, **mail_queue_status(area_enabled=area_on)}

    @router.post("/api/admin/access/notifications/test")
    def test_administrator_access_notifications(
        body: AccessNotificationTestCommand,
        request: Request,
        actor=Depends(authenticated_dependency),
    ):
        require_mutation_request(request)
        area_on = bool(getattr(request.app.state, "area_power_enabled", False))
        with _access(actor) as store:
            store.require_admin(actor)
            config = AccessNotificationStore(store.db).current()
            identity = store.active_identity(actor.user_id)
        return enqueue_access_notification_test_mail(
            area_enabled=area_on,
            recipients=config["recipients"],
            admin_user_id=actor.user_id,
            admin_display_name=identity["display_name"],
            dashboard_url=_verified_request_origin(request),
        )

    @router.post("/api/admin/projects")
    def create_project(body: ProjectCommand, request: Request, actor=Depends(authenticated_dependency)):
        require_mutation_request(request)
        with _access(actor, write=True) as store:
            result = store.create_project(actor, **body.model_dump())
            _, process = resolve_project_sync_metadata(WorkspaceStore(store.db), result["project_id"], explicit_process=body.process)
        return try_auto_prepare_area_scope(
            request,
            result,
            actor_id=actor.user_id,
            project_id=result["project_id"],
            project_name=body.name.strip(),
            process=process,
        )

    @router.post("/api/admin/projects/{project_id}/update")
    def update_project_admin(project_id: Identifier, body: ProjectUpdateCommand, request: Request, actor=Depends(authenticated_dependency)):
        require_mutation_request(request)
        from oa.project_lifecycle import _UNSET, update_project
        area_on = bool(getattr(request.app.state, "area_power_enabled", False))
        top_arg = body.top_block_id if "top_block_id" in body.model_fields_set else _UNSET
        with _access(actor, write=True) as store:
            store.require_admin(actor)
            return update_project(
                store.db, actor.user_id, project_id,
                name=body.name, description=body.description, process=body.process,
                top_block_id=top_arg, area_enabled=area_on,
            )

    @router.post("/api/admin/projects/{project_id}/top-block")
    def set_project_top_block_admin(project_id: Identifier, body: ProjectTopBlockCommand, request: Request, actor=Depends(authenticated_dependency)):
        require_mutation_request(request)
        from oa.project_lifecycle import set_project_top_block
        area_on = bool(getattr(request.app.state, "area_power_enabled", False))
        with _access(actor, write=True) as store:
            store.require_admin(actor)
            return set_project_top_block(
                store.db, actor.user_id, project_id,
                top_block_id=body.top_block_id, area_enabled=area_on,
            )

    @router.post("/api/admin/projects/{project_id}/visibility")
    def project_visibility_admin(project_id: Identifier, body: ProjectVisibilityCommand, request: Request, actor=Depends(authenticated_dependency)):
        require_mutation_request(request)
        from oa.project_lifecycle import set_project_hidden
        with _access(actor, write=True) as store:
            store.require_admin(actor)
            return set_project_hidden(store.db, actor.user_id, project_id, hidden=body.hidden, reason=body.reason)

    @router.get("/api/admin/projects/{project_id}/delete-preview")
    def project_delete_preview_admin(project_id: Identifier, request: Request, actor=Depends(authenticated_dependency)):
        from oa.project_lifecycle import project_delete_preview
        area_on = bool(getattr(request.app.state, "area_power_enabled", False))
        with _access(actor) as store:
            store.require_admin(actor)
            return project_delete_preview(store.db, project_id, area_enabled=area_on)

    @router.post("/api/admin/projects/{project_id}/delete")
    def delete_project_admin(project_id: Identifier, body: ProjectDeleteCommand, request: Request, actor=Depends(authenticated_dependency)):
        require_mutation_request(request)
        from oa.project_lifecycle import delete_project
        area_on = bool(getattr(request.app.state, "area_power_enabled", False))
        with _access(actor, write=True) as store:
            store.require_admin(actor)
            return delete_project(
                store.db, actor, project_id,
                force=body.force, confirm_name=body.confirm_name, reason=body.reason,
                access_store=store, area_enabled=area_on,
            )

    @router.post("/api/admin/projects/{project_id}/blocks")
    def create_block(project_id: Identifier, body: BlockCommand, request: Request, actor=Depends(authenticated_dependency)):
        require_mutation_request(request)
        with _access(actor, write=True) as store:
            result = store.create_block(actor, project_id=project_id, **body.model_dump())
            project_name, process = resolve_project_sync_metadata(WorkspaceStore(store.db), project_id)
        return try_auto_prepare_area_scope(
            request,
            result,
            actor_id=actor.user_id,
            project_id=result["project_id"],
            project_name=project_name,
            process=process,
            block_id=result["block_id"],
            block_name=body.name.strip(),
        )

    @router.get("/api/admin/projects/{project_id}/blocks/{block_id}/delete-preview")
    def block_delete_preview_admin(project_id: Identifier, block_id: Identifier, request: Request, actor=Depends(authenticated_dependency)):
        from oa.block_lifecycle import block_delete_preview
        area_on = bool(getattr(request.app.state, "area_power_enabled", False))
        with _access(actor) as store:
            store.require_admin(actor)
            return block_delete_preview(store.db, project_id, block_id, area_enabled=area_on)

    @router.post("/api/admin/projects/{project_id}/blocks/{block_id}/delete")
    def delete_block_admin(project_id: Identifier, block_id: Identifier, body: ProjectDeleteCommand, request: Request, actor=Depends(authenticated_dependency)):
        require_mutation_request(request)
        from oa.block_lifecycle import delete_block
        area_on = bool(getattr(request.app.state, "area_power_enabled", False))
        with _access(actor, write=True) as store:
            store.require_admin(actor)
            return delete_block(
                store.db, actor, project_id, block_id,
                force=body.force, confirm_name=body.confirm_name, reason=body.reason,
                access_store=store, area_enabled=area_on,
            )

    @router.post("/api/admin/requests/{request_id}/decision")
    def decision(request_id: UUID, body: DecisionCommand, request: Request, actor=Depends(authenticated_dependency)):
        require_mutation_request(request)
        area_on = bool(getattr(request.app.state, "area_power_enabled", False))
        mail_ctx = None
        with _access(actor, write=True) as store:
            req_key = str(request_id)
            cmd_key = str(body.command_id)
            before_state = store.registry_state()
            was_existing = cmd_key in before_state["commands"]
            prior_request = before_state["requests"].get(req_key)
            result = store.decide(actor, request_id=request_id, **body.model_dump())
            if not was_existing and prior_request is not None:
                notify_cfg = None
                try:
                    notify_cfg = AccessNotificationStore(store.db).current()
                except ReviewError as exc:
                    logger.warning("Access decision notification config read skipped (%s)", exc.code)
                if notify_cfg and notify_cfg["notify_requester_on_decision"]:
                    requester_user_id = str(prior_request.get("user_id") or "")
                    recipient = build_requester_email(
                        requester_user_id,
                        configured_domain=notify_cfg.get("user_mail_domain"),
                        env_domain=configured_user_mail_domain(),
                    )
                    if recipient:
                        after_state = store.registry_state()
                        project_id = str(prior_request.get("project_id") or "")
                        catalog = store.catalog(include_hidden=True)
                        project_info = next((p for p in catalog["projects"] if p["id"] == project_id), None)
                        project_name = (
                            (project_info or {}).get("name")
                            or (after_state["projects"].get(project_id) or {}).get("name")
                            or project_id
                        )
                        requester_identity = store.active_identity(requester_user_id, require_active=False)
                        decider_identity = store.active_identity(actor.user_id)
                        decision_event = after_state["commands"].get(cmd_key) or {}
                        mail_ctx = {
                            "recipient": recipient,
                            "decision": body.decision,
                            "request_id": req_key,
                            "command_id": cmd_key,
                            "requester_user_id": requester_user_id,
                            "requester_display_name": requester_identity["display_name"],
                            "decided_by_user_id": actor.user_id,
                            "decided_by_display_name": decider_identity["display_name"],
                            "project_id": project_id,
                            "project_name": project_name,
                            "role": str(prior_request.get("role") or "MEMBER"),
                            "request_reason": str(prior_request.get("reason") or ""),
                            "decision_reason": body.reason,
                            "decided_at": str(decision_event.get("created_at") or ""),
                            "dashboard_url": _verified_request_origin(request),
                        }
        if mail_ctx is not None:
            try_enqueue_access_decision_mail(area_enabled=area_on, **mail_ctx)
        return result

    @router.post("/api/admin/grants/{grant_id}/revoke")
    def revoke(grant_id: UUID, body: RevokeCommand, request: Request, actor=Depends(authenticated_dependency)):
        require_mutation_request(request)
        with _access(actor, write=True) as store:
            return store.revoke(actor, grant_id=grant_id, **body.model_dump())

    return router
