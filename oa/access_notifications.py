"""Admin-configured email notifications for Design Atlas access requests.

Settings are stored as immutable revisioned WS_CONFIG rows in sanity_oa_data
(no DDL). Mail jobs are enqueued into di_area_power_tracking_record when the
OA mail queue is enabled and consumed by ``python -m oa.mail_app`` through the
existing company MailSender adapter.
"""
from __future__ import annotations

from collections.abc import Mapping, Sequence
from datetime import datetime, timezone
import logging
import os
import re
from typing import Any
from uuid import uuid4

from common.area_power.models import email_address
from common.sanity_common import ReviewError
from common.sanity_config import load_environment
from common.sanity_db import lock_key
from oa.sanity_ws_config import read_latest_revisioned_ws_config, write_revisioned_ws_config

logger = logging.getLogger(__name__)

CONFIG_PREFIX = "access.notify.config."
NAMESPACE = "oa-access-notify-v1"
MAX_RECIPIENTS = 20
MAIL_WORKER_STALE_SECONDS = 120
USER_MAIL_DOMAIN_ENV_KEY = "ACCESS_MAIL_USER_DOMAIN"
_DOMAIN_PATTERN = re.compile(
    r"^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$"
)
_UNSET = object()


def _iso_now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%fZ")


def _iso_or_none(value: Any) -> str | None:
    if value is None:
        return None
    if isinstance(value, datetime):
        if value.tzinfo is None:
            value = value.replace(tzinfo=timezone.utc)
        return value.isoformat()
    return str(value)


def validate_recipients(values: Sequence[str], *, error_code: str = "INVALID_RECIPIENT") -> list[str]:
    """Validate and deduplicate plain email addresses without silently dropping bad inputs."""
    if not isinstance(values, (list, tuple)):
        raise ReviewError(error_code, "Recipients must be a list of email addresses")
    cleaned: list[str] = []
    seen_lower: set[str] = set()
    for raw in values:
        if not isinstance(raw, str):
            raise ReviewError(error_code, "Each recipient must be a plain email address")
        trimmed = raw.strip()
        if not trimmed:
            raise ReviewError(error_code, "Recipient email address must not be empty")
        try:
            normalized = email_address(trimmed)
        except (ValueError, TypeError, IndexError):
            raise ReviewError(error_code, "Invalid recipient email address") from None
        if normalized != trimmed:
            raise ReviewError(error_code, "Invalid recipient email address")
        lowered = normalized.lower()
        if lowered not in seen_lower:
            seen_lower.add(lowered)
            cleaned.append(normalized)
    if len(cleaned) > MAX_RECIPIENTS:
        raise ReviewError(error_code, f"At most {MAX_RECIPIENTS} recipients are allowed")
    return cleaned


def validate_mail_domain(raw: Any, *, error_code: str = "INVALID_DOMAIN") -> str | None:
    """Validate and normalize a corporate email domain (e.g. ``company.example``)."""
    if raw is None:
        return None
    if not isinstance(raw, str):
        raise ReviewError(error_code, "Mail domain must be a string")
    trimmed = raw.strip()
    if not trimmed:
        return None
    if trimmed.startswith("@"):
        trimmed = trimmed[1:].strip()
    lowered = trimmed.lower()
    if (
        not lowered
        or len(lowered) > 253
        or _DOMAIN_PATTERN.fullmatch(lowered) is None
    ):
        raise ReviewError(error_code, "Invalid email domain format")
    try:
        normalized = email_address(f"user@{lowered}")
    except (ValueError, TypeError, IndexError):
        raise ReviewError(error_code, "Invalid email domain format") from None
    if normalized != f"user@{lowered}":
        raise ReviewError(error_code, "Invalid email domain format")
    return lowered


def configured_user_mail_domain(settings: Mapping[str, str | None] | None = None) -> str | None:
    """Read optional ``ACCESS_MAIL_USER_DOMAIN`` from OA settings/environment."""
    raw = None
    if settings is not None:
        raw = settings.get(USER_MAIL_DOMAIN_ENV_KEY)
    else:
        try:
            loaded = load_environment()
            raw = loaded.get(USER_MAIL_DOMAIN_ENV_KEY)
        except Exception:
            raw = os.environ.get(USER_MAIL_DOMAIN_ENV_KEY)
        if raw is None:
            raw = os.environ.get(USER_MAIL_DOMAIN_ENV_KEY)
    if not raw or not str(raw).strip():
        return None
    try:
        return validate_mail_domain(raw, error_code="INVALID_DOMAIN")
    except ReviewError:
        logger.warning("Ignoring invalid %s configuration value", USER_MAIL_DOMAIN_ENV_KEY)
        return None


def build_requester_email(
    user_id: str,
    *,
    configured_domain: str | None = None,
    env_domain: str | None = None,
) -> str | None:
    """Compose ``<user_id>@<domain>`` using admin-configured or env corporate domain."""
    domain = configured_domain or env_domain
    if not domain or not isinstance(user_id, str):
        return None
    uid = user_id.strip()
    if not uid or "@" in uid:
        return None
    try:
        cleaned = validate_recipients([f"{uid}@{domain}"], error_code="INVALID_RECIPIENT")
    except ReviewError:
        logger.warning("Could not build valid corporate email for requester")
        return None
    return cleaned[0] if cleaned else None


class AccessNotificationStore:
    """Revisioned WS_CONFIG store for access-request and decision notification settings."""

    def __init__(self, db):
        self.db = db

    def current(self) -> dict[str, Any]:
        _, value = read_latest_revisioned_ws_config(
            self.db,
            CONFIG_PREFIX,
            error_code="AUTHORIZATION_STATE_CORRUPT",
        )
        if value is None:
            return {
                "revision": 0,
                "enabled": False,
                "recipients": [],
                "notify_requester_on_decision": True,
                "user_mail_domain": None,
                "updated_by": None,
                "updated_at": None,
            }
        notify_decision = value.get("notify_requester_on_decision", True)
        raw_domain = value.get("user_mail_domain", None)
        if (
            value.get("namespace") != NAMESPACE
            or value.get("schema_version") != 1
            or type(value.get("enabled")) is not bool
            or type(notify_decision) is not bool
            or not isinstance(value.get("recipients"), list)
            or not isinstance(value.get("actor_id"), str)
            or not isinstance(value.get("updated_at"), str)
        ):
            raise ReviewError("AUTHORIZATION_STATE_CORRUPT", "Access notification config is invalid")
        recipients = validate_recipients(value["recipients"], error_code="AUTHORIZATION_STATE_CORRUPT")
        user_mail_domain = validate_mail_domain(raw_domain, error_code="AUTHORIZATION_STATE_CORRUPT")
        return {
            "revision": value["revision"],
            "enabled": value["enabled"],
            "recipients": recipients,
            "notify_requester_on_decision": notify_decision,
            "user_mail_domain": user_mail_domain,
            "updated_by": value["actor_id"],
            "updated_at": value["updated_at"],
        }

    def save(
        self,
        actor_id: str,
        *,
        enabled: bool,
        recipients: Sequence[str],
        expected_revision: int,
        notify_requester_on_decision: bool | None = None,
        user_mail_domain: Any = _UNSET,
    ) -> dict[str, Any]:
        if type(enabled) is not bool:
            raise ReviewError("INVALID_REQUEST", "enabled must be a boolean")
        if notify_requester_on_decision is not None and type(notify_requester_on_decision) is not bool:
            raise ReviewError("INVALID_REQUEST", "notify_requester_on_decision must be a boolean")
        if type(expected_revision) is not int or not (0 <= expected_revision < 9_999_999_999):
            raise ReviewError("INVALID_REQUEST", "Invalid expected_revision")
        cleaned = validate_recipients(recipients, error_code="INVALID_RECIPIENT")
        if enabled and not cleaned:
            raise ReviewError("INVALID_RECIPIENT", "At least one recipient email is required when enabled")
        cleaned_domain = (
            _UNSET
            if user_mail_domain is _UNSET
            else validate_mail_domain(user_mail_domain, error_code="INVALID_DOMAIN")
        )
        self.db.execute("SELECT pg_advisory_xact_lock(%s)", (lock_key(CONFIG_PREFIX),))
        current = self.current()
        if current["revision"] != expected_revision:
            raise ReviewError("REVISION_CONFLICT", "Notification settings changed; reload before saving")
        resolved_notify_decision = (
            current["notify_requester_on_decision"]
            if notify_requester_on_decision is None
            else notify_requester_on_decision
        )
        resolved_domain = current["user_mail_domain"] if cleaned_domain is _UNSET else cleaned_domain
        next_revision = expected_revision + 1
        updated_at = _iso_now()
        body = {
            "namespace": NAMESPACE,
            "schema_version": 1,
            "revision": next_revision,
            "enabled": enabled,
            "recipients": cleaned,
            "notify_requester_on_decision": resolved_notify_decision,
            "user_mail_domain": resolved_domain,
            "actor_id": actor_id,
            "updated_at": updated_at,
        }
        write_revisioned_ws_config(self.db, CONFIG_PREFIX, next_revision, body)
        return {
            "revision": next_revision,
            "enabled": enabled,
            "recipients": cleaned,
            "notify_requester_on_decision": resolved_notify_decision,
            "user_mail_domain": resolved_domain,
            "updated_by": actor_id,
            "updated_at": updated_at,
        }


def _empty_mail_queue_status(*, env_domain_configured: bool = False) -> dict[str, Any]:
    return {
        "mail_queue": {
            "available": False,
            "worker_online": False,
            "worker_last_seen_at": None,
            "dashboard_url_configured": False,
            "env_user_mail_domain_configured": env_domain_configured,
        },
        "recent_deliveries": [],
    }


def _sanitize_error(error_detail: Any) -> dict[str, str] | None:
    if not isinstance(error_detail, dict):
        return None
    code = error_detail.get("code")
    message = error_detail.get("message")
    if not code and not message:
        return None
    return {
        "code": str(code or "mail_failed"),
        "message": str(message or ""),
    }


def _delivery_item(mail_row: dict[str, Any], job_row: dict[str, Any] | None) -> dict[str, Any]:
    payload = mail_row.get("payload") or {}
    emissions = list((job_row or {}).get("payload", {}).get("emissions") or [])
    last = emissions[-1] if emissions else {}
    phase = last.get("phase")
    if phase in ("accepted", "partially_accepted", "ambiguous", "rejected"):
        state = phase
    elif job_row and job_row.get("state") == "failed":
        state = "failed"
    elif job_row and job_row.get("state") in ("pending", "running"):
        state = "requested"
    else:
        state = str(mail_row.get("state") or "requested")
    return {
        "mail_id": str(mail_row["id"]),
        "kind": str(payload.get("kind") or "access_request"),
        "request_id": payload.get("request_id"),
        "project_name": payload.get("project_name") or "",
        "requester_user_id": payload.get("requester_user_id") or "",
        "requester_display_name": payload.get("requester_display_name") or "",
        "recipients": list(payload.get("recipients") or []),
        "state": state,
        "job_id": str(job_row["id"]) if job_row else None,
        "job_state": job_row.get("state") if job_row else None,
        "phase": phase,
        "error": _sanitize_error((job_row or {}).get("error_detail")),
        "created_at": _iso_or_none(mail_row.get("created_at")),
        "finished_at": _iso_or_none((job_row or {}).get("finished_at")),
    }


def _read_mail_queue_status_on_conn(
    area_db,
    conn,
    *,
    recent_limit: int = 8,
    env_domain_configured: bool = False,
) -> dict[str, Any]:
    from psycopg import sql

    server_now = conn.execute("SELECT CURRENT_TIMESTAMP AS now").fetchone()["now"]
    heartbeat = area_db.worker_heartbeat(conn, "oa_server")
    worker_last_seen = heartbeat["updated_at"] if heartbeat else None
    worker_online = False
    if worker_last_seen is not None and server_now is not None:
        age = (server_now - worker_last_seen).total_seconds()
        worker_online = age <= MAIL_WORKER_STALE_SECONDS

    limit = max(1, min(int(recent_limit), 20))
    mail_rows = area_db.records(conn, "access_request_mail", limit=limit, offset=0)
    jobs_by_parent: dict[str, dict[str, Any]] = {}
    if mail_rows:
        parent_ids = [row["id"] for row in mail_rows]
        job_rows = conn.execute(
            sql.SQL(
                "SELECT * FROM {} WHERE record_type = 'job' AND parent_id = ANY(%s) "
                "ORDER BY created_at DESC, id DESC"
            ).format(area_db.table("di_area_power_tracking_record")),
            (parent_ids,),
        ).fetchall()
        for job in job_rows:
            pid = str(job["parent_id"])
            if pid not in jobs_by_parent:
                jobs_by_parent[pid] = job

    return {
        "mail_queue": {
            "available": True,
            "worker_online": worker_online,
            "worker_last_seen_at": _iso_or_none(worker_last_seen),
            "dashboard_url_configured": bool(area_db.settings.dashboard_url),
            "env_user_mail_domain_configured": env_domain_configured,
        },
        "recent_deliveries": [
            _delivery_item(mail_row, jobs_by_parent.get(str(mail_row["id"])))
            for mail_row in mail_rows
        ],
    }


def mail_queue_status(*, area_enabled: bool, recent_limit: int = 8) -> dict[str, Any]:
    """Read OA mail worker heartbeat and recent access-notification deliveries safely."""
    env_domain_configured = configured_user_mail_domain() is not None
    if not area_enabled:
        return _empty_mail_queue_status(env_domain_configured=env_domain_configured)
    from common.area_power.db import Database as AreaDatabase
    from common.area_power.errors import ConfigurationError, DomainError

    try:
        area_db = AreaDatabase()
        with area_db.connect() as conn:
            conn.execute("SET TRANSACTION READ ONLY")
            return _read_mail_queue_status_on_conn(
                area_db,
                conn,
                recent_limit=recent_limit,
                env_domain_configured=env_domain_configured,
            )
    except (ConfigurationError, DomainError) as exc:
        logger.warning("Access notification mail queue status unavailable (%s)", type(exc).__name__)
        return _empty_mail_queue_status(env_domain_configured=env_domain_configured)
    except Exception as exc:
        logger.warning("Access notification mail queue status skipped (%s)", type(exc).__name__)
        return _empty_mail_queue_status(env_domain_configured=env_domain_configured)


def enqueue_access_request_mail(
    *,
    area_db,
    recipients: Sequence[str],
    request_id: str,
    requester_user_id: str,
    requester_display_name: str,
    project_id: str,
    project_name: str,
    role: str,
    reason: str,
    requested_at: str,
    pending_count: int,
    dashboard_url: str | None = None,
) -> dict[str, Any]:
    """Idempotently record and enqueue one access-request notification mail job."""
    from common.area_power.jsonutil import digest

    cleaned = validate_recipients(recipients)
    if not cleaned:
        raise ReviewError("INVALID_RECIPIENT", "At least one recipient email is required")
    mkey = digest(["access_request_mail", str(request_id)])
    payload = {
        "kind": "access_request",
        "recipients": cleaned,
        "request_id": str(request_id),
        "requester_user_id": str(requester_user_id),
        "requester_display_name": str(requester_display_name),
        "project_id": str(project_id),
        "project_name": str(project_name),
        "role": str(role),
        "reason": str(reason),
        "requested_at": str(requested_at),
        "pending_count": int(pending_count),
        "dashboard_url": dashboard_url or None,
    }
    with area_db.connect() as conn:
        area_db.advisory_lock(conn, mkey)
        mail_rec = area_db.existing_dedupe(conn, "access_request_mail", mkey, lock=True)
        if mail_rec is None:
            mail_rec = area_db.insert_record(
                conn,
                "access_request_mail",
                payload,
                requester_user_id,
                state="requested",
                dedupe_key=mkey,
            )
        job = area_db.enqueue(
            conn,
            "mail",
            actor=requester_user_id,
            parent_id=mail_rec["id"],
            payload={"recipients": cleaned, "kind": "access_request", "request_id": str(request_id)},
            dedupe_key=digest(["access_request_mail_job", str(mail_rec["id"])]),
        )
        return _delivery_item(mail_rec, job)


def try_enqueue_access_request_mail(*, area_enabled: bool, **kwargs) -> dict[str, Any] | None:
    """Best-effort enqueue after RBAC commit; never fail or roll back the user's request."""
    if not area_enabled:
        return None
    from common.area_power.db import Database as AreaDatabase
    from common.area_power.errors import ConfigurationError, DomainError

    try:
        area_db = AreaDatabase()
        return enqueue_access_request_mail(area_db=area_db, **kwargs)
    except (ConfigurationError, DomainError, ReviewError) as exc:
        logger.warning("Access request notification mail enqueue skipped (%s)", type(exc).__name__)
        return None
    except Exception as exc:
        logger.warning("Access request notification mail enqueue failed (%s)", type(exc).__name__)
        return None


def enqueue_access_decision_mail(
    *,
    area_db,
    recipient: str,
    decision: str,
    request_id: str,
    command_id: str,
    requester_user_id: str,
    requester_display_name: str,
    decided_by_user_id: str,
    decided_by_display_name: str,
    project_id: str,
    project_name: str,
    role: str,
    request_reason: str,
    decision_reason: str,
    decided_at: str,
    dashboard_url: str | None = None,
) -> dict[str, Any]:
    """Idempotently record and enqueue one requester decision-result mail job."""
    from common.area_power.jsonutil import digest

    if decision not in ("APPROVE", "REJECT"):
        raise ReviewError("INVALID_REQUEST", "decision must be APPROVE or REJECT")
    cleaned = validate_recipients([recipient], error_code="INVALID_RECIPIENT")
    if not cleaned:
        raise ReviewError("INVALID_RECIPIENT", "A valid requester email is required")
    kind = "access_approved" if decision == "APPROVE" else "access_rejected"
    mkey = digest(["access_decision_mail", str(request_id), str(command_id)])
    payload = {
        "kind": kind,
        "decision": decision,
        "recipients": cleaned,
        "request_id": str(request_id),
        "command_id": str(command_id),
        "requester_user_id": str(requester_user_id),
        "requester_display_name": str(requester_display_name),
        "decided_by_user_id": str(decided_by_user_id),
        "decided_by_display_name": str(decided_by_display_name),
        "project_id": str(project_id),
        "project_name": str(project_name),
        "role": str(role),
        "request_reason": str(request_reason),
        "decision_reason": str(decision_reason),
        "decided_at": str(decided_at),
        "dashboard_url": dashboard_url or None,
    }
    with area_db.connect() as conn:
        area_db.advisory_lock(conn, mkey)
        mail_rec = area_db.existing_dedupe(conn, "access_request_mail", mkey, lock=True)
        if mail_rec is None:
            mail_rec = area_db.insert_record(
                conn,
                "access_request_mail",
                payload,
                decided_by_user_id,
                state="requested",
                dedupe_key=mkey,
            )
        job = area_db.enqueue(
            conn,
            "mail",
            actor=decided_by_user_id,
            parent_id=mail_rec["id"],
            payload={
                "recipients": cleaned,
                "kind": kind,
                "request_id": str(request_id),
                "command_id": str(command_id),
            },
            dedupe_key=digest(["access_decision_mail_job", str(mail_rec["id"])]),
        )
        return _delivery_item(mail_rec, job)


def try_enqueue_access_decision_mail(*, area_enabled: bool, **kwargs) -> dict[str, Any] | None:
    """Best-effort enqueue after RBAC decision commit; never roll back the admin decision."""
    if not area_enabled:
        return None
    from common.area_power.db import Database as AreaDatabase
    from common.area_power.errors import ConfigurationError, DomainError

    try:
        area_db = AreaDatabase()
        return enqueue_access_decision_mail(area_db=area_db, **kwargs)
    except (ConfigurationError, DomainError, ReviewError) as exc:
        logger.warning("Access decision notification mail enqueue skipped (%s)", type(exc).__name__)
        return None
    except Exception as exc:
        logger.warning("Access decision notification mail enqueue failed (%s)", type(exc).__name__)
        return None


def enqueue_access_notification_test_mail(
    *,
    area_enabled: bool,
    recipients: Sequence[str],
    admin_user_id: str,
    admin_display_name: str,
    dashboard_url: str | None = None,
    recent_limit: int = 8,
) -> dict[str, Any]:
    """Explicit admin-triggered test notification mail."""
    cleaned = validate_recipients(recipients)
    if not cleaned:
        raise ReviewError("INVALID_RECIPIENT", "At least one recipient email is required")
    if not area_enabled:
        raise ReviewError("AREA_POWER_UNAVAILABLE", "Mail queue is not enabled on this server")
    from common.area_power.db import Database as AreaDatabase
    from common.area_power.errors import ConfigurationError, DomainError
    from common.area_power.jsonutil import digest

    try:
        area_db = AreaDatabase()
        test_id = str(uuid4())
        mkey = digest(["access_request_mail_test", test_id])
        payload = {
            "kind": "test",
            "recipients": cleaned,
            "request_id": None,
            "requester_user_id": str(admin_user_id),
            "requester_display_name": str(admin_display_name),
            "project_id": "",
            "project_name": "",
            "role": "",
            "reason": "",
            "requested_at": _iso_now(),
            "pending_count": None,
            "dashboard_url": dashboard_url or None,
        }
        with area_db.connect() as conn:
            mail_rec = area_db.insert_record(
                conn,
                "access_request_mail",
                payload,
                admin_user_id,
                state="requested",
                dedupe_key=mkey,
            )
            job = area_db.enqueue(
                conn,
                "mail",
                actor=admin_user_id,
                parent_id=mail_rec["id"],
                payload={"recipients": cleaned, "kind": "test", "test_id": test_id},
                dedupe_key=digest(["access_request_mail_test_job", str(mail_rec["id"])]),
            )
            delivery = _delivery_item(mail_rec, job)
            status = _read_mail_queue_status_on_conn(
                area_db,
                conn,
                recent_limit=recent_limit,
                env_domain_configured=configured_user_mail_domain() is not None,
            )
        return {"delivery": delivery, **status}
    except (ConfigurationError, DomainError) as exc:
        raise ReviewError("AREA_POWER_UNAVAILABLE", "Mail queue is unavailable") from exc
