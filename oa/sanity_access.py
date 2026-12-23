"""Production SSO permissions in an append-only, namespaced WS_CONFIG ledger.

No DDL, synthetic users, or automatic privileged provisioning. Callers must keep
one transaction open and hold ``access_lock`` while using this store: shared for
business reads/writes, exclusive for management mutations. READ COMMITTED avoids
using a snapshot taken before an advisory-lock wait. Permissions are reconstructed
on every request; neither SSO sessions nor project payloads contain grants.
"""
from __future__ import annotations

from collections import OrderedDict
import copy
from datetime import datetime, timezone
import re
import threading
from urllib.parse import urlsplit
from uuid import UUID

from common.sanity_common import ReviewError
from common.sanity_db import json_value, lock_key, stable_uuid, table_unique_indexes
from oa.sanity_auth import Actor
from oa.sanity_workspace_core import WorkspaceCoreStore as WorkspaceStore
from oa.sanity_ws_config import WS_CONFIG_NULL_COLUMNS as _NULL_FIELDS, verify_ws_config_row

NAMESPACE = "oa-rbac-v1"
PREFIX = "rbac1.event."
ACCESS_LOCK_KEY = lock_key("oa-rbac-v1:all-access-control")
_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,99}\Z")
_TIME = re.compile(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z\Z")
_EVENT_FIELDS = {"namespace", "schema_version", "revision", "kind", "command_id", "actor_id", "created_at", "data"}

# Process-local LRU cache of strictly validated (state, overlay_cache) keyed by
# (db_pool_key, db_schema, rbac_row_count, db_side_full_row_md5). Every read
# transaction still acquires pg_advisory_xact_lock_shared, validates the live
# SSO_IDENTITY row, and verifies the exact full-row MD5 computed inside Postgres
# so any grant, revoke, registry change, overlay update, or direct SQL tamper
# misses the cache immediately on the very next request.
_RBAC_SNAPSHOT_LOCK = threading.Lock()
_RBAC_SNAPSHOT_CACHE: "OrderedDict[tuple, tuple[dict, tuple[dict, dict]]]" = OrderedDict()
_RBAC_SNAPSHOT_MAX = 32


def clear_rbac_snapshot_cache() -> None:
    with _RBAC_SNAPSHOT_LOCK:
        _RBAC_SNAPSHOT_CACHE.clear()


def _invalidate_rbac_namespace(db) -> None:
    pool_key = getattr(db, "_pool_key", None)
    schema = getattr(db, "schema", "public")
    if pool_key is None:
        return
    with _RBAC_SNAPSHOT_LOCK:
        for key in [k for k in _RBAC_SNAPSHOT_CACHE if k[0] == pool_key and k[1] == schema]:
            _RBAC_SNAPSHOT_CACHE.pop(key, None)


def _error(code="AUTHORIZATION_STATE_CORRUPT"):
    raise ReviewError(code, "Access-control contract could not be satisfied")


def _identifier(value):
    return isinstance(value, str) and _ID.fullmatch(value) is not None


def _text(value, maximum, *, empty=False):
    return (isinstance(value, str) and (0 if empty else 1) <= len(value) <= maximum
            and value == value.strip() and re.search(r"[\x00-\x1f\x7f]", value) is None)


def _uuid(value):
    try:
        parsed = str(UUID(str(value)))
    except (ValueError, TypeError, AttributeError):
        _error("INVALID_REQUEST")
    return parsed


def _timestamp(value):
    if not isinstance(value, str) or _TIME.fullmatch(value) is None:
        _error()
    try:
        parsed = datetime.strptime(value, "%Y-%m-%dT%H:%M:%S.%fZ").replace(tzinfo=timezone.utc)
    except ValueError:
        _error()
    return parsed


def administrator_id(settings):
    """Unset disables production RBAC. IDs are opaque and case-sensitive."""
    value = settings.get("SANITY_ADMIN_USER_ID")
    if value is None or value == "":
        return None
    if not _identifier(value):
        _error("AUTHORIZATION_CONFIG")
    return value


def access_lock(db, exclusive=False):
    """Transaction advisory lock shared by every production RBAC entry point.

    The caller owns the transaction and must use READ COMMITTED. A service worker
    also takes the shared lock before checking scope and receiving a bundle.
    """
    if type(exclusive) is not bool:
        _error("AUTHORIZATION_CONFIG")
    function = "pg_advisory_xact_lock" if exclusive else "pg_advisory_xact_lock_shared"
    db.execute("SELECT " + function + "(%s)", (ACCESS_LOCK_KEY,))


def require_mutation_request(request):
    """Require an explicit same-origin JSON client action, without proxy trust.

    An absent Origin is allowed for non-browser clients. A supplied Origin must
    match the actual Host (no X-Forwarded-* trust); explicitly cross-site browser
    requests are rejected even if their cookies are otherwise valid.
    """
    if request.headers.get("x-sanity-request") != "1":
        _error("FORBIDDEN")
    site = request.headers.get("sec-fetch-site")
    if site is not None and site.lower() not in {"same-origin", "none"}:
        _error("FORBIDDEN")
    origin = request.headers.get("origin")
    if origin is not None:
        try:
            parsed = urlsplit(origin)
            host = request.headers.get("host", "")
            if (parsed.scheme not in {"http", "https"} or not parsed.netloc or parsed.username is not None
                    or parsed.password is not None or parsed.path or parsed.query or parsed.fragment
                    or parsed.netloc.lower() != host.lower()):
                _error("FORBIDDEN")
        except ValueError:
            _error("FORBIDDEN")


def require_admin_access(access, actor):
    """Verify administrator access on an AccessStore (or compatible double)."""
    checker = getattr(access, "require_admin", None) or getattr(access, "_admin", None)
    if checker is None:
        _error("FORBIDDEN")
    return checker(actor)


class AccessStore:
    def __init__(self, db, administrator_id):
        self.db, self.administrator_id = db, administrator_id
        if administrator_id is not None and not _identifier(administrator_id):
            _error("AUTHORIZATION_CONFIG")
        self._ready = False
        self._ingestion = False
        self._cached = None
        self._identities = {}
        self._preloaded_state_rows = None
        self._overlay_cache = None

    def require_ready(self, *, ingestion=False):
        if type(ingestion) is not bool:
            _error("AUTHORIZATION_CONFIG")
        if self.administrator_id is None and not ingestion:
            _error("AUTHORIZATION_NOT_IMPLEMENTED")
        if getattr(self.db, "side", None) != "oa":
            _error("AUTHORIZATION_CONFIG")
        if ingestion:
            self._ingestion = True
        if self._ready:
            return
        rows = getattr(self.db, "_checked_oa_unique_indexes", None)
        if rows is None:
            rows = table_unique_indexes(self.db, self.db.schema, ("sanity_oa_data",))
        if not any(tuple(row["key_columns"]) == ("record_type", "workspace_key")
                   and row["predicate"] == "(workspace_key IS NOT NULL)" for row in rows):
            _error("AUTHORIZATION_SCHEMA")
        self._ready = True

    def _validate_identity_row(self, user_id, row, *, require_active=True):
        if row is None:
            _error("ACCOUNT_NOT_LINKED")
        payload, state = row["payload"], row["state"]
        if (not isinstance(payload, dict) or set(payload) != {"issuer", "subject", "display_name", "first_seen_at"}
                or not isinstance(state, dict) or set(state) != {"enabled", "last_seen_at"}
                or payload["subject"] != user_id or not _text(payload["issuer"], 512)
                or not _text(payload["display_name"], 100) or type(state["enabled"]) is not bool
                or row["record_id"] != stable_uuid("sso-identity-v1", "SSO_IDENTITY", user_id)
                or any(row.get(field) is not None for field in _NULL_FIELDS)):
            _error()
        if _timestamp(state["last_seen_at"]) < _timestamp(payload["first_seen_at"]):
            _error()
        if require_active and not state["enabled"]:
            _error("ACCOUNT_DISABLED")
        return {"user_id": user_id, "display_name": payload["display_name"]}

    def _identity(self, user_id, *, require_active=True):
        if not _identifier(user_id):
            _error("AUTHORIZATION_STATE_CORRUPT")
        cache_key = (user_id, bool(require_active))
        cached = self._identities.get(cache_key)
        if cached is not None:
            return dict(cached)
        row = self.db.execute("SELECT * FROM {oa} WHERE record_type='SSO_IDENTITY' AND workspace_key=%s", (user_id,)).fetchone()
        info = self._validate_identity_row(user_id, row, require_active=require_active)
        self._identities[cache_key] = info
        if require_active:
            self._identities[(user_id, False)] = info
        return dict(info)

    def require_actor(self, actor):
        if not isinstance(actor, Actor) or actor.auth_method != "sso":
            _error("FORBIDDEN")
        self.require_ready()
        self._identity(actor.user_id)
        return actor

    def is_admin(self, user_id):
        return self.administrator_id is not None and user_id == self.administrator_id

    def require_admin(self, actor):
        self.require_actor(actor)
        if not self.is_admin(actor.user_id):
            _error("FORBIDDEN")

    _admin = require_admin

    @staticmethod
    def _role_scope(role, project_id, block_id, *, code="INVALID_REQUEST"):
        if (role not in ("MEMBER", "TOP", "OWNER") or not _identifier(project_id)
                or (role in ("MEMBER", "TOP") and block_id is not None)
                or (role == "OWNER" and not _identifier(block_id))):
            _error(code)

    def _hydrate_rbac_rows(self, rows):
        event_rows = []
        registry_rows = []
        overlay_rows = []
        for row in rows:
            rt = row.get("record_type")
            wk = row.get("workspace_key") or ""
            if rt == "WS_CONFIG":
                if wk.startswith(PREFIX):
                    event_rows.append(row)
                elif wk.startswith(("atlas.pmeta.", "atlas.phide.")):
                    overlay_rows.append(row)
            elif rt in ("WS_PROJECT", "WS_BLOCK"):
                registry_rows.append(row)
        self._preloaded_state_rows = (event_rows, registry_rows)
        overlay_rows.sort(
            key=lambda r: (
                int((r.get("payload") or {}).get("revision") or 0),
                r.get("created_at"),
                str(r.get("record_id") or ""),
            )
        )
        meta_map, hide_map = {}, {}
        for row in overlay_rows:
            wk = row.get("workspace_key") or ""
            p = row.get("payload") or {}
            pid = p.get("project_id")
            if not pid:
                continue
            if wk.startswith("atlas.pmeta."):
                meta_map[pid] = p
            elif wk.startswith("atlas.phide.") and isinstance(p.get("hidden"), bool):
                hide_map[pid] = p
        self._overlay_cache = (meta_map, hide_map)

    def _hydrate_preloaded(self, user_id, rows):
        id_row = None
        for row in rows:
            if row.get("record_type") == "SSO_IDENTITY" and (row.get("workspace_key") or "") == user_id:
                id_row = row
                break
        info = self._validate_identity_row(user_id, id_row, require_active=True)
        self._identities[(user_id, True)] = info
        self._identities[(user_id, False)] = info
        self._hydrate_rbac_rows(rows)

    def _state(self):
        self.require_ready(ingestion=self._ingestion)
        if self._cached is not None:
            return self._cached
        if self._preloaded_state_rows is not None:
            rows, registry_rows = self._preloaded_state_rows
            self._preloaded_state_rows = None
        else:
            all_rows = self.db.execute(
                "SELECT * FROM {oa} WHERE record_type='WS_CONFIG' AND workspace_key IS NOT NULL AND workspace_key LIKE %s "
                "UNION ALL "
                "SELECT * FROM {oa} WHERE record_type IN ('WS_PROJECT','WS_BLOCK') AND workspace_key IS NOT NULL "
                "AND payload->>'registry_namespace'=%s",
                (PREFIX + "%", NAMESPACE),
            ).fetchall()
            rows = [r for r in all_rows if r["record_type"] == "WS_CONFIG"]
            registry_rows = [r for r in all_rows if r["record_type"] in ("WS_PROJECT", "WS_BLOCK")]
        events = []
        for row in rows:
            event = row.get("payload")
            if (not isinstance(event, dict) or set(event) != _EVENT_FIELDS or event["namespace"] != NAMESPACE
                    or type(event["schema_version"]) is not int or event["schema_version"] != 1
                    or type(event["revision"]) is not int or event["revision"] < 1
                    or not _identifier(event["actor_id"]) or not isinstance(event["kind"], str)
                    or not isinstance(event["data"], dict)):
                _error()
            try:
                command_id = str(UUID(event["command_id"]))
            except (ValueError, TypeError, AttributeError):
                _error()
            key = PREFIX + command_id
            if command_id != event["command_id"]:
                _error()
            verify_ws_config_row(
                row,
                key,
                error_code="AUTHORIZATION_STATE_CORRUPT",
                message="Access-control contract could not be satisfied",
            )
            _timestamp(event["created_at"])
            events.append(event)
        events.sort(key=lambda e: e["revision"])
        projects, blocks, requests, grants, commands = {}, {}, {}, {}, {}
        for expected, event in enumerate(events, 1):
            if event["revision"] != expected or event["command_id"] in commands:
                _error()
            commands[event["command_id"]] = event
            data, kind = event["data"], event["kind"]
            if kind == "PROJECT":
                if (set(data) != {"project_id", "name", "description"} or not _identifier(data["project_id"])
                        or not _text(data["name"], 100) or not _text(data["description"], 1000, empty=True)
                        or data["project_id"] in projects):
                    _error()
                projects[data["project_id"]] = {"id": data["project_id"], "name": data["name"], "description": data["description"]}
            elif kind == "BLOCK":
                if (set(data) != {"project_id", "block_id", "name"} or not _identifier(data["block_id"])
                        or not _identifier(data["project_id"])
                        or not _text(data["name"], 100) or data["project_id"] not in projects
                        or data["block_id"] in blocks):
                    _error()
                blocks[data["block_id"]] = {"id": data["block_id"], "project_id": data["project_id"], "name": data["name"]}
            elif kind in ("PROJECT_REUSE", "BLOCK_REUSE"):
                if not _identifier(data.get("project_id")) or not _text(data.get("name"), 100):
                    _error()
                project = projects.get(data.get("project_id"))
                if kind == "PROJECT_REUSE":
                    if (set(data) != {"project_id", "name", "description"} or project is None
                            or data["name"] != project["name"] or not _text(data["description"], 1000, empty=True)
                            or (data["description"] and data["description"] != project["description"])):
                        _error()
                else:
                    if not _identifier(data.get("block_id")):
                        _error()
                    block = blocks.get(data.get("block_id"))
                    if (set(data) != {"project_id", "block_id", "name"} or project is None or block is None
                            or block["project_id"] != data["project_id"] or block["name"] != data["name"]):
                        _error()
            elif kind == "REQUEST":
                if set(data) != {"role", "project_id", "block_id", "reason"} or not _text(data["reason"], 2000, empty=True):
                    _error()
                self._role_scope(data["role"], data["project_id"], data["block_id"], code="AUTHORIZATION_STATE_CORRUPT")
                if data["project_id"] not in projects or (data["block_id"] is not None and
                        (data["block_id"] not in blocks or blocks[data["block_id"]]["project_id"] != data["project_id"])):
                    _error()
                # Legacy histories may contain distinct TOP/OWNER scopes in the
                # same project. New MEMBER requests have one project-wide scope.
                scope_fields = ("project_id",) if data["role"] == "MEMBER" else ("role", "project_id", "block_id")
                if (any(r["user_id"] == event["actor_id"] and r["status"] == "PENDING"
                        and all(r[k] == data[k] for k in scope_fields) for r in requests.values())
                        or any(g["user_id"] == event["actor_id"] and all(g[k] == data[k]
                               for k in scope_fields) for g in grants.values())):
                    _error()
                requests[event["command_id"]] = {"request_id": event["command_id"], "user_id": event["actor_id"],
                    **data, "status": "PENDING", "created_at": event["created_at"]}
            elif kind == "DECISION":
                if (set(data) != {"request_id", "decision", "reason", "expected_revision"}
                        or not isinstance(data["request_id"], str) or data["decision"] not in ("APPROVE", "REJECT")
                        or not _text(data["reason"], 2000, empty=True)
                        or type(data["expected_revision"]) is not int or data["expected_revision"] != expected - 1):
                    _error()
                request = requests.get(data["request_id"])
                if request is None or request["status"] != "PENDING":
                    _error()
                request.update(status="APPROVED" if data["decision"] == "APPROVE" else "REJECTED",
                               decided_by=event["actor_id"], decision_reason=data["reason"])
                if data["decision"] == "APPROVE":
                    grant_fields = (("user_id", "project_id") if request["role"] == "MEMBER" else
                                    ("user_id", "role", "project_id", "block_id"))
                    if any(all(g[k] == request[k] for k in grant_fields) for g in grants.values()):
                        _error()
                    grants[request["request_id"]] = {"grant_id": request["request_id"], **{k: request[k]
                        for k in ("user_id", "role", "project_id", "block_id")}}
            elif kind in ("REVOKE", "REVOKE_PROJECT"):
                if (set(data) != {"grant_id", "reason", "expected_revision"} or not isinstance(data["grant_id"], str)
                        or not _text(data["reason"], 2000, empty=True)
                        or type(data["expected_revision"]) is not int or data["expected_revision"] != expected - 1
                        or data["grant_id"] not in grants):
                    _error()
                if kind == "REVOKE":
                    # Frozen legacy events retain their original one-grant meaning.
                    del grants[data["grant_id"]]
                else:
                    target = grants[data["grant_id"]]
                    for grant_id in [key for key, grant in grants.items()
                                     if (grant["user_id"], grant["project_id"]) ==
                                        (target["user_id"], target["project_id"])]:
                        del grants[grant_id]
            elif kind == "PROJECT_DELETE":
                if (set(data) != {"project_id", "force", "reason"} or not _identifier(data["project_id"])
                        or type(data["force"]) is not bool or not _text(data["reason"], 1000, empty=True)
                        or data["project_id"] not in projects):
                    _error()
                pid = data["project_id"]
                del projects[pid]
                for bid in [k for k, b in blocks.items() if b["project_id"] == pid]:
                    del blocks[bid]
                for gid in [k for k, g in grants.items() if g["project_id"] == pid]:
                    del grants[gid]
                for req in requests.values():
                    if req["project_id"] == pid and req["status"] == "PENDING":
                        req["status"] = "REJECTED"
                        req["decided_by"] = event["actor_id"]
                        req["decision_reason"] = "PROJECT_DELETED"
            elif kind == "BLOCK_DELETE":
                if (set(data) != {"project_id", "block_id", "force", "reason"}
                        or not _identifier(data["project_id"]) or not _identifier(data["block_id"])
                        or type(data["force"]) is not bool or not _text(data["reason"], 1000, empty=True)
                        or data["project_id"] not in projects or data["block_id"] not in blocks
                        or blocks[data["block_id"]]["project_id"] != data["project_id"]):
                    _error()
                bid = data["block_id"]
                del blocks[bid]
                for gid in [k for k, g in grants.items() if g.get("block_id") == bid]:
                    del grants[gid]
                for req in requests.values():
                    if req.get("block_id") == bid and req["status"] == "PENDING":
                        req["status"] = "REJECTED"
                        req["decided_by"] = event["actor_id"]
                        req["decision_reason"] = "BLOCK_DELETED"
            else:
                _error()
        self._validate_registry(projects, blocks, rows=registry_rows)
        self._cached = {"revision": len(events), "projects": projects, "blocks": blocks,
                        "requests": requests, "grants": grants, "commands": commands}
        return self._cached

    def _validate_registry(self, projects, blocks, *, rows=None):
        if rows is None:
            rows = self.db.execute("SELECT * FROM {oa} WHERE record_type IN ('WS_PROJECT','WS_BLOCK') "
                                   "AND workspace_key IS NOT NULL AND payload->>'registry_namespace'=%s",
                                   (NAMESPACE,)).fetchall()
        if len(rows) != len(projects) + len(blocks):
            _error()
        for row in rows:
            kind, key = row["record_type"], row["workspace_key"]
            if kind == "WS_PROJECT":
                project = projects.get(key)
                expected = ({"id": key, "project_id": key, "name": project["name"], "description": project["description"],
                             "tops": [], "registry_namespace": NAMESPACE} if project else None)
                project_ref = None
            else:
                block = blocks.get(key)
                expected = ({"id": key, "project_id": block["project_id"], "name": block["name"],
                             "owners": [], "registry_namespace": NAMESPACE} if block else None)
                project_ref = stable_uuid("workspace-v1", "WS_PROJECT", block["project_id"]) if block else None
            if (expected is None or row["payload"] != expected
                    or row["record_id"] != stable_uuid("workspace-v1", kind, key)
                    or row["state"] != {} or row["version"] != 0 or row["created_at"] != row["updated_at"]
                    or row["project"] != expected["project_id"] or row["workspace_project_ref"] != project_ref
                    or any(row.get(field) is not None for field in _NULL_FIELDS if field not in {"project", "workspace_project_ref"})):
                _error()

    def _retry(self, command_id, kind, actor, data):
        existing = self._state()["commands"].get(command_id)
        if existing is not None and (existing["kind"] != kind or existing["actor_id"] != actor.user_id or existing["data"] != data):
            _error("REQUEST_CONFLICT")
        return existing is not None

    def _append(self, command_id, kind, actor, data):
        revision = self._state()["revision"] + 1
        event = {"namespace": NAMESPACE, "schema_version": 1, "revision": revision, "kind": kind,
                 "command_id": command_id, "actor_id": actor.user_id,
                 "created_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%fZ"), "data": data}
        key = PREFIX + command_id
        self.db.execute("INSERT INTO {oa}(record_id,record_type,workspace_key,payload) VALUES (%s,'WS_CONFIG',%s,%s)",
                        (stable_uuid("workspace-v1", "WS_CONFIG", key), key, json_value(event)))
        self._cached = None
        self._preloaded_state_rows = None
        self._overlay_cache = None
        _invalidate_rbac_namespace(self.db)
        return revision

    def record_project_deleted(self, actor, project_id, *, force=False, reason=""):
        self._admin(actor)
        if not _identifier(project_id) or not _text(reason, 1000, empty=True):
            _error("INVALID_REQUEST")
        if project_id not in self._state()["projects"]:
            _error("RESOURCE_NOT_FOUND")
        from uuid import uuid4
        command_id = str(uuid4())
        return self._append(command_id, "PROJECT_DELETE", actor, {
            "project_id": project_id, "force": bool(force), "reason": reason,
        })

    def record_block_deleted(self, actor, project_id, block_id, *, force=False, reason=""):
        self._admin(actor)
        if not _identifier(project_id) or not _identifier(block_id) or not _text(reason, 1000, empty=True):
            _error("INVALID_REQUEST")
        state = self._state()
        if project_id not in state["projects"] or block_id not in state["blocks"] or state["blocks"][block_id]["project_id"] != project_id:
            _error("RESOURCE_NOT_FOUND")
        from uuid import uuid4
        command_id = str(uuid4())
        return self._append(command_id, "BLOCK_DELETE", actor, {
            "project_id": project_id, "block_id": block_id, "force": bool(force), "reason": reason,
        })

    def catalog(self, *, include_hidden=False):
        from oa.project_lifecycle import apply_project_overlay
        state = self._state()
        raw_projects = sorted(state["projects"].values(), key=lambda p: p["id"])
        projects = apply_project_overlay(
            self.db, raw_projects, include_hidden=include_hidden, preloaded_overlay=self._overlay_cache,
        )
        visible_ids = {p["id"] for p in projects}
        return {
            "projects": projects,
            "blocks": sorted(
                (b for b in state["blocks"].values() if b["project_id"] in visible_ids),
                key=lambda b: (b["project_id"], b["id"]),
            ),
        }

    def snapshot(self, user_id):
        self._identity(user_id)
        state = self._state()
        return {"user_id": user_id, "is_admin": self.is_admin(user_id), "revision": state["revision"],
                "grants": [g for g in self._project_grants(state) if g["user_id"] == user_id],
                "requests": [dict(r) for r in state["requests"].values() if r["user_id"] == user_id]}

    @staticmethod
    def _project_grants(state):
        """Expose one membership per project without rewriting legacy audit rows.

        The smallest existing grant UUID is a deterministic revocation anchor;
        REVOKE_PROJECT removes every current grant for that account and project.
        """
        result = {}
        for grant in sorted(state["grants"].values(), key=lambda value: value["grant_id"]):
            key = (grant["user_id"], grant["project_id"])
            if key not in result:
                result[key] = {**grant, "role": "MEMBER", "block_id": None}
        return [result[key] for key in sorted(result)]

    def admin_snapshot(self, actor):
        self._admin(actor)
        state = self._state()
        users = []
        for row in self.db.execute(
            "SELECT * FROM {oa} WHERE record_type='SSO_IDENTITY' AND workspace_key IS NOT NULL ORDER BY workspace_key"
        ).fetchall():
            uid = row["workspace_key"]
            if not _identifier(uid):
                _error("AUTHORIZATION_STATE_CORRUPT")
            try:
                info = self._validate_identity_row(uid, row, require_active=True)
                self._identities[(uid, True)] = info
                self._identities[(uid, False)] = info
                users.append(dict(info))
            except ReviewError as exc:
                if exc.code != "ACCOUNT_DISABLED":
                    raise
        return {"revision": state["revision"], "requests": [dict(r) for r in state["requests"].values()],
                "grants": self._project_grants(state), "users": users}

    def _catalog_retry(self, command_id, kind, actor, data):
        existing = self._state()["commands"].get(command_id)
        if existing is not None and (existing["kind"] not in (kind, kind + "_REUSE")
                or existing["actor_id"] != actor.user_id or existing["data"] != data):
            _error("REQUEST_CONFLICT")
        return existing is not None

    def create_project(self, actor, request_id, name, description="", process=None):
        self._admin(actor)
        name = name.strip() if isinstance(name, str) else name
        description = description.strip() if isinstance(description, str) else description
        if not _text(name, 100) or not _text(description, 1000, empty=True):
            _error("INVALID_REQUEST")
        command_id = _uuid(request_id)
        ws = WorkspaceStore(self.db)
        project_id, existing = ws.named_catalog("WS_PROJECT", name)
        ws.select_initial_process(project_id, process, existing=existing is not None)
        data = {"project_id": project_id, "name": name, "description": description}
        if self._catalog_retry(command_id, "PROJECT", actor, data):
            if self._state()["commands"][command_id]["kind"] == "PROJECT" and ws.initial_process(project_id) != process:
                _error("REQUEST_CONFLICT")
            return {"status": "ALREADY_CREATED", "project_id": project_id, "revision": self._state()["revision"]}
        if existing:
            if (project_id not in self._state()["projects"]
                    or existing["payload"].get("registry_namespace") != NAMESPACE
                    or (description and existing["payload"].get("description", "") != description)):
                _error("REQUEST_CONFLICT")
            revision = self._append(command_id, "PROJECT_REUSE", actor, data)
            return {"status": "ALREADY_CREATED", "project_id": project_id, "revision": revision}
        payload = {"id": project_id, "project_id": project_id, "name": name, "description": description,
                   "tops": [], "registry_namespace": NAMESPACE}
        self.db.execute("INSERT INTO {oa}(record_id,record_type,workspace_key,project,payload) VALUES (%s,'WS_PROJECT',%s,%s,%s)",
                        (stable_uuid("workspace-v1", "WS_PROJECT", project_id), project_id, project_id, json_value(payload)))
        revision = self._append(command_id, "PROJECT", actor, data)
        return {"status": "CREATED", "project_id": project_id, "revision": revision}

    def create_block(self, actor, request_id, project_id, name):
        self._admin(actor)
        name = name.strip() if isinstance(name, str) else name
        if not _identifier(project_id) or not _text(name, 100):
            _error("INVALID_REQUEST")
        command_id = _uuid(request_id)
        if project_id not in self._state()["projects"]:
            _error("RESOURCE_NOT_FOUND")
        block_id, existing = WorkspaceStore(self.db).named_catalog("WS_BLOCK", name, project_id)
        data = {"project_id": project_id, "block_id": block_id, "name": name}
        if self._catalog_retry(command_id, "BLOCK", actor, data):
            return {"status": "ALREADY_CREATED", "project_id": project_id, "block_id": block_id, "revision": self._state()["revision"]}
        if existing:
            if block_id not in self._state()["blocks"] or existing["payload"].get("registry_namespace") != NAMESPACE:
                _error("REQUEST_CONFLICT")
            revision = self._append(command_id, "BLOCK_REUSE", actor, data)
            return {"status": "ALREADY_CREATED", "project_id": project_id, "block_id": block_id, "revision": revision}
        payload = {"id": block_id, "project_id": project_id, "name": name, "owners": [], "registry_namespace": NAMESPACE}
        self.db.execute("INSERT INTO {oa}(record_id,record_type,workspace_key,project,payload,workspace_project_ref) "
                        "VALUES (%s,'WS_BLOCK',%s,%s,%s,%s)",
                        (stable_uuid("workspace-v1", "WS_BLOCK", block_id), block_id, project_id, json_value(payload),
                         stable_uuid("workspace-v1", "WS_PROJECT", project_id)))
        revision = self._append(command_id, "BLOCK", actor, data)
        return {"status": "CREATED", "project_id": project_id, "block_id": block_id, "revision": revision}

    def request(self, actor, request_id, role, project_id, block_id, reason=""):
        self.require_actor(actor)
        self._role_scope(role, project_id, block_id)
        if not _text(reason, 2000, empty=True):
            _error("INVALID_REQUEST")
        command_id = _uuid(request_id)
        data = {"role": role, "project_id": project_id, "block_id": block_id, "reason": reason}
        if self._retry(command_id, "REQUEST", actor, data):
            return self.snapshot(actor.user_id)
        self._registered_role_scope(role, project_id, block_id)
        state = self._state()
        if any(r["user_id"] == actor.user_id and r["project_id"] == project_id
               and r["status"] == "PENDING" for r in state["requests"].values()):
            _error("REQUEST_CONFLICT")
        if any(g["user_id"] == actor.user_id and g["project_id"] == project_id for g in state["grants"].values()):
            _error("REQUEST_CONFLICT")
        self._append(command_id, "REQUEST", actor, data)
        return self.snapshot(actor.user_id)

    def _registered_role_scope(self, role, project_id, block_id):
        state = self._state()
        if project_id not in state["projects"] or (role == "OWNER" and
                (block_id not in state["blocks"] or state["blocks"][block_id]["project_id"] != project_id)):
            _error("RESOURCE_NOT_FOUND")

    def decide(self, actor, request_id, command_id, decision, reason, expected_revision):
        self._admin(actor)
        request_id, command_id = _uuid(request_id), _uuid(command_id)
        if (decision not in ("APPROVE", "REJECT") or not _text(reason, 2000, empty=True)
                or type(expected_revision) is not int or expected_revision < 0):
            _error("INVALID_REQUEST")
        data = {"request_id": request_id, "decision": decision, "reason": reason, "expected_revision": expected_revision}
        if self._retry(command_id, "DECISION", actor, data):
            return self.admin_snapshot(actor)
        state = self._state()
        if state["revision"] != expected_revision:
            _error("REVISION_CONFLICT")
        request = state["requests"].get(request_id)
        if request is None:
            _error("RESOURCE_NOT_FOUND")
        if request["status"] != "PENDING":
            _error("REQUEST_CONFLICT")
        # Removing a stale request is safe after account deactivation; creating
        # a new grant still requires an active, strictly validated SSO account.
        self._identity(request["user_id"], require_active=decision == "APPROVE")
        if decision == "APPROVE" and any(all(g[k] == request[k] for k in ("user_id", "project_id"))
                                         for g in state["grants"].values()):
            _error("REQUEST_CONFLICT")
        self._append(command_id, "DECISION", actor, data)
        return self.admin_snapshot(actor)

    def revoke(self, actor, grant_id, command_id, reason, expected_revision):
        self._admin(actor)
        grant_id, command_id = _uuid(grant_id), _uuid(command_id)
        if not _text(reason, 2000, empty=True) or type(expected_revision) is not int or expected_revision < 0:
            _error("INVALID_REQUEST")
        data = {"grant_id": grant_id, "reason": reason, "expected_revision": expected_revision}
        existing = self._state()["commands"].get(command_id)
        kind = "REVOKE" if existing is not None and existing["kind"] == "REVOKE" else "REVOKE_PROJECT"
        if self._retry(command_id, kind, actor, data):
            return self.admin_snapshot(actor)
        state = self._state()
        if state["revision"] != expected_revision:
            _error("REVISION_CONFLICT")
        if grant_id not in state["grants"]:
            _error("RESOURCE_NOT_FOUND")
        self._append(command_id, "REVOKE_PROJECT", actor, data)
        return self.admin_snapshot(actor)

    def validate_scope(self, scope):
        """Validate a sealed producer scope; no user grants are implied."""
        if (not isinstance(scope, dict) or set(scope) != {"schema_version", "project_id", "block_id"}
                or type(scope["schema_version"]) is not int or scope["schema_version"] != 1
                or not _identifier(scope["project_id"]) or not _identifier(scope["block_id"])):
            _error("RESOURCE_NOT_FOUND")
        self._registered_role_scope("OWNER", scope["project_id"], scope["block_id"])
        return dict(scope)

    def active_identity(self, user_id, *, require_active=True):
        return self._identity(user_id, require_active=require_active)

    def registry_state(self):
        return self._state()

    def allowed_scopes(self, user_id, *, write=False):
        return self._scopes(user_id, write=write)

    def _scopes(self, user_id, *, write=False):
        self._identity(user_id)
        state = self._state()
        # Project membership (MEMBER and legacy TOP/OWNER grants) authorizes both
        # read and write access to registered projects/blocks; admins also require
        # explicit project membership to view business data.
        projects = {g["project_id"] for g in state["grants"].values() if g["user_id"] == user_id}
        return [{"schema_version": 1, "project_id": b["project_id"], "block_id": b["id"]}
                for b in state["blocks"].values() if b["project_id"] in projects]

    def can_read_business(self, user_id):
        self._identity(user_id)
        return any(grant["user_id"] == user_id for grant in self._state()["grants"].values())

    def can_write_business(self, user_id):
        self._identity(user_id)
        return any(grant["user_id"] == user_id for grant in self._state()["grants"].values())

    def read_predicate(self, user_id, alias="r"):
        if not isinstance(alias, str) or re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", alias) is None:
            _error("AUTHORIZATION_CONFIG")
        scopes = self._scopes(user_id)
        if not scopes:
            return "FALSE", ()
        # Exact JSON equality excludes extra/missing keys and never interprets a
        # free-text run.project as a registered project or block identifier.
        return ("((" + alias + ".payload#>>'{{bundle,run,scope,schema_version}}')='1' AND (" + alias
                + ".payload#>'{{bundle,run,scope}}') IN (" + ",".join(["%s::jsonb"] * len(scopes)) + "))",
                tuple(json_value(scope) for scope in scopes))

    def require_bundle(self, user_id, bundle_id, write=False):
        self._identity(user_id)
        row = self.db.execute("SELECT payload#>'{{bundle,run,scope}}' AS scope FROM {oa} "
                               "WHERE record_type='RECEIVED_BUNDLE' AND bundle_id=%s", (bundle_id,)).fetchone()
        if row is None:
            _error("RESOURCE_NOT_FOUND")
        scope = self.validate_scope(row["scope"])
        if scope not in self._scopes(user_id):
            _error("RESOURCE_NOT_FOUND")
        if write and scope not in self._scopes(user_id, write=True):
            _error("FORBIDDEN")
        return scope


def lock_and_open_access(db, admin_id, actor, *, exclusive=False, readonly=False):
    """Acquire the transaction advisory lock and open an authorized AccessStore.

    For shared (non-exclusive) transactions backed by a pooled Database, verifies
    the live SSO_IDENTITY row AND a PostgreSQL full-row MD5 fingerprint over all
    RBAC ledger, registry, and overlay rows in 1 RTT; cache hits skip transferring
    or replaying the event log while preserving immediate revocation and tamper
    detection.
    """
    if type(exclusive) is not bool or type(readonly) is not bool:
        _error("AUTHORIZATION_CONFIG")
    if not isinstance(actor, Actor) or actor.auth_method != "sso":
        _error("FORBIDDEN")
    store = AccessStore(db, admin_id)
    store.require_ready()
    if not _identifier(actor.user_id):
        _error("AUTHORIZATION_STATE_CORRUPT")
    iso = "SET TRANSACTION ISOLATION LEVEL READ COMMITTED" + (
        " READ ONLY" if readonly else (" READ WRITE" if exclusive else "")
    )
    pool_key = getattr(db, "_pool_key", None)
    schema = getattr(db, "schema", "public")

    if not exclusive and pool_key is not None:
        probe = db.execute(
            iso + "; SELECT pg_advisory_xact_lock_shared(%s); "
            "WITH rbac_rows AS ("
            "  SELECT t.record_id, t::text AS row_txt FROM {oa} t "
            "  WHERE t.record_type='WS_CONFIG' AND t.workspace_key IS NOT NULL "
            "    AND (t.workspace_key LIKE %s OR t.workspace_key LIKE %s OR t.workspace_key LIKE %s) "
            "  UNION ALL "
            "  SELECT t.record_id, t::text AS row_txt FROM {oa} t "
            "  WHERE t.record_type IN ('WS_PROJECT','WS_BLOCK') AND t.workspace_key IS NOT NULL "
            "    AND t.payload->>'registry_namespace'=%s"
            "), fp AS ("
            "  SELECT count(*)::bigint AS _rbac_count, "
            "         COALESCE(md5(string_agg(md5(row_txt), ',' ORDER BY record_id)), '') AS _rbac_hash "
            "  FROM rbac_rows"
            ") "
            "SELECT id_row.*, fp._rbac_count, fp._rbac_hash "
            "FROM fp LEFT JOIN {oa} id_row "
            "  ON id_row.record_type='SSO_IDENTITY' AND id_row.workspace_key=%s",
            (ACCESS_LOCK_KEY, PREFIX + "%", "atlas.pmeta.%", "atlas.phide.%", NAMESPACE, actor.user_id),
        ).fetchone()
        rbac_count = int(probe.pop("_rbac_count"))
        rbac_hash = str(probe.pop("_rbac_hash"))
        id_row = probe if probe.get("record_id") is not None else None
        info = store._validate_identity_row(actor.user_id, id_row, require_active=True)
        store._identities[(actor.user_id, True)] = info
        store._identities[(actor.user_id, False)] = info

        cache_key = (pool_key, schema, rbac_count, rbac_hash)
        with _RBAC_SNAPSHOT_LOCK:
            hit = _RBAC_SNAPSHOT_CACHE.get(cache_key)
            if hit is not None:
                _RBAC_SNAPSHOT_CACHE.move_to_end(cache_key)
        if hit is not None:
            cached_state, cached_overlay = hit
            store._cached = copy.deepcopy(cached_state)
            store._overlay_cache = copy.deepcopy(cached_overlay)
            return store

        rbac_rows = db.execute(
            "SELECT * FROM {oa} WHERE record_type='WS_CONFIG' AND workspace_key IS NOT NULL "
            "AND (workspace_key LIKE %s OR workspace_key LIKE %s OR workspace_key LIKE %s) "
            "UNION ALL "
            "SELECT * FROM {oa} WHERE record_type IN ('WS_PROJECT','WS_BLOCK') AND workspace_key IS NOT NULL "
            "AND payload->>'registry_namespace'=%s",
            (PREFIX + "%", "atlas.pmeta.%", "atlas.phide.%", NAMESPACE),
        ).fetchall()
        store._hydrate_rbac_rows(rbac_rows)
        validated_state = store._state()
        snapshot_entry = (copy.deepcopy(validated_state), copy.deepcopy(store._overlay_cache))
        with _RBAC_SNAPSHOT_LOCK:
            _RBAC_SNAPSHOT_CACHE[cache_key] = snapshot_entry
            _RBAC_SNAPSHOT_CACHE.move_to_end(cache_key)
            while len(_RBAC_SNAPSHOT_CACHE) > _RBAC_SNAPSHOT_MAX:
                _RBAC_SNAPSHOT_CACHE.popitem(last=False)
        return store

    lock_fn = "pg_advisory_xact_lock" if exclusive else "pg_advisory_xact_lock_shared"
    rows = db.execute(
        iso + "; SELECT " + lock_fn + "(%s); "
        "SELECT * FROM {oa} WHERE record_type='SSO_IDENTITY' AND workspace_key=%s "
        "UNION ALL "
        "SELECT * FROM {oa} WHERE record_type='WS_CONFIG' AND workspace_key IS NOT NULL "
        "AND (workspace_key LIKE %s OR workspace_key LIKE %s OR workspace_key LIKE %s) "
        "UNION ALL "
        "SELECT * FROM {oa} WHERE record_type IN ('WS_PROJECT','WS_BLOCK') AND workspace_key IS NOT NULL "
        "AND payload->>'registry_namespace'=%s",
        (ACCESS_LOCK_KEY, actor.user_id, PREFIX + "%", "atlas.pmeta.%", "atlas.phide.%", NAMESPACE),
    ).fetchall()
    store._hydrate_preloaded(actor.user_id, rows)
    return store
