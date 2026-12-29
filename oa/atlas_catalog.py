"""The native WS catalog for Design Atlas; Area/Power sync adapters live in ``oa.atlas_area_sync``.

No identity registration, DDL, name matching, or writes during catalog reads.
Native version payloads remain byte-for-byte compatible with source intake;
Atlas declarations and numerical ancestry live in a separate WS_CONFIG record.
"""
from __future__ import annotations

from datetime import datetime, timezone
from uuid import uuid4

from common.sanity_common import ReviewError
from common.sanity_db import lock_key
from common.sanity_submission import source_version
from oa.atlas_area_sync import (
    AreaAdapters,
    AreaPreparationError,
    ensure_area_project_block,
    resolve_project_sync_metadata,
    sync_all_area_project_blocks,
    try_auto_prepare_area_scope,
)
from oa.sanity_workspace import WorkspaceStore
from oa.user_preferences import UserProjectPreferencesStore


def fail(code: str = "REQUEST_CONFLICT"):
    raise ReviewError(code, "The shared catalog contract could not be satisfied")


class AtlasCatalog:
    def __init__(self, db, actor, *, access_store=None, admin_direct: bool = False):
        self.db, self.actor = db, actor
        self.ws = WorkspaceStore(db)
        self.local = actor.auth_method == "local_token"
        self.access = access_store if access_store is not None else getattr(actor, "access", None)
        self._admin_direct = admin_direct
        self._meta_by_version: dict[str, dict] | None = None
        self._processes: list[dict] | None = None
        self._area_bindings: list[dict] | None = None
        if not self.local and self.access is None:
            fail("FORBIDDEN")

    def processes(self):
        if self._processes is not None:
            return self._processes
        return self.ws.processes()

    @property
    def can_manage(self):
        return self.local or self.access.is_admin(self.actor.user_id)

    def lock(self):
        self.db.execute("SELECT pg_advisory_xact_lock(%s)", (lock_key("design-atlas-catalog"),))

    def project(self, project_id, *, write=False, manage=False):
        if manage and not self.can_manage:
            fail("FORBIDDEN")
        row = self.ws.get("WS_PROJECT", project_id)
        if not self.local and not (manage and self._admin_direct):
            registry = self.access.catalog(include_hidden=bool(manage and self.can_manage))
            if project_id not in {p["id"] for p in registry["projects"]}:
                fail("RESOURCE_NOT_FOUND")
            if not (manage and self.can_manage):
                snapshot = self.access.snapshot(self.actor.user_id)
                if project_id not in {g["project_id"] for g in snapshot["grants"]}:
                    fail("RESOURCE_NOT_FOUND")
        return row

    def scope(self, project_id, block_id=None, version_id=None, *, write=False, manage=False):
        project = self.project(project_id, write=write, manage=manage)
        if version_id is not None and block_id is None:
            fail("INVALID_REQUEST")
        block = self.ws.get("WS_BLOCK", block_id) if block_id else None
        if block and (
            block["payload"]["project_id"] != project_id
            or block["workspace_project_ref"] != project["record_id"]
        ):
            fail("RESOURCE_NOT_FOUND")
        if block and not self.local:
            if manage and self.can_manage:
                reg_blocks = {(b["project_id"], b["id"]) for b in self.access.catalog()["blocks"]}
                if (project_id, block_id) not in reg_blocks:
                    fail("RESOURCE_NOT_FOUND")
            elif {"schema_version": 1, "project_id": project_id, "block_id": block_id} not in self.access.allowed_scopes(
                self.actor.user_id, write=write
            ):
                fail("RESOURCE_NOT_FOUND")
        version = self.ws.get("WS_VERSION", version_id) if version_id else None
        if version and (
            version["workspace_project_ref"] != project["record_id"]
            or version["workspace_block_ref"] != block["record_id"]
            or version["payload"].get("project_id") != project_id
            or version["payload"].get("block_id") != block_id
        ):
            fail("RESOURCE_NOT_FOUND")
        return project, block, version

    def metadata(self, version_id):
        if self._meta_by_version is not None:
            return self._meta_by_version.get(version_id, {})
        row = self.db.execute(
            "SELECT payload FROM {oa} WHERE record_type='WS_CONFIG' AND workspace_key=%s",
            ("atlas.version." + version_id,),
        ).fetchone()
        return row["payload"] if row else {}

    def declare_lineage(self, body):
        if not body.version_id:
            fail("INVALID_REQUEST")
        self.lock()
        self.scope(body.project_id, body.block_id, body.version_id, write=True)
        existing = self.metadata(body.version_id)
        if existing:
            if existing.get("previous_version_id") != body.previous_version_id:
                fail("AREA_BINDING_CONFLICT")
            return
        seen = {body.version_id}
        previous = body.previous_version_id
        while previous:
            if previous in seen:
                fail("INVALID_REQUEST")
            seen.add(previous)
            self.scope(body.project_id, body.block_id, previous)
            previous = self.metadata(previous).get("previous_version_id")
        self.ws.put(
            "WS_CONFIG",
            "atlas.version." + body.version_id,
            {"previous_version_id": body.previous_version_id},
        )
        self._meta_by_version = None

    def command(self, request_id, operation, data, action):
        self.lock()
        key = "atlas.command." + str(request_id)
        expected = {"actor_id": self.actor.user_id, "operation": operation, "data": data}
        existing = self.db.execute(
            "SELECT payload FROM {oa} WHERE record_type='WS_CONFIG' AND workspace_key=%s", (key,)
        ).fetchone()
        if existing:
            if any(existing["payload"].get(k) != value for k, value in expected.items()):
                fail()
            return {**existing["payload"]["result"], "status": "ALREADY_CREATED"}
        result = action()
        self.ws.put("WS_CONFIG", key, {**expected, "result": result})
        return result

    def create_project(self, body):
        if not self.can_manage:
            fail("FORBIDDEN")
        if not self.local:
            return self.access.create_project(self.actor, **body.model_dump())

        def create():
            project_id, existing = self.ws.named_catalog("WS_PROJECT", body.name)
            self.ws.select_initial_process(project_id, body.process, existing=existing is not None)
            if existing:
                if body.description and existing["payload"].get("description", "") != body.description:
                    fail()
                return {"status": "ALREADY_CREATED", "project_id": project_id}
            self.ws.put(
                "WS_PROJECT",
                project_id,
                {"id": project_id, "project_id": project_id, "name": body.name, "description": body.description, "tops": []},
            )
            return {"status": "CREATED", "project_id": project_id}

        return self.command(
            body.request_id, "PROJECT", body.model_dump(mode="json", exclude={"request_id"}, exclude_none=True), create
        )

    def create_block(self, body):
        if not self.can_manage:
            fail("FORBIDDEN")
        self.project(body.project_id, manage=True)
        if not self.local:
            return self.access.create_block(self.actor, body.request_id, body.project_id, body.name)

        def create():
            block_id, existing = self.ws.named_catalog("WS_BLOCK", body.name, body.project_id)
            if existing:
                return {"status": "ALREADY_CREATED", "project_id": body.project_id, "block_id": block_id}
            self.ws.put(
                "WS_BLOCK",
                block_id,
                {"id": block_id, "project_id": body.project_id, "name": body.name, "owners": []},
                project=body.project_id,
            )
            return {"status": "CREATED", "project_id": body.project_id, "block_id": block_id}

        return self.command(body.request_id, "BLOCK", body.model_dump(mode="json", exclude={"request_id"}), create)

    @staticmethod
    def identity(body):
        return source_version(
            {"source_namespace": body.source_namespace, "project_key": body.project_id, "block_key": body.block_id},
            body.model_dump(),
        )

    def create_version(self, body):
        self.scope(body.project_id, body.block_id, write=True)
        if body.version_id != self.identity(body):
            fail("INVALID_VERSION_IDENTITY")
        if body.layout == "PRE" and body.source_pre_id is not None:
            fail("INVALID_REQUEST")
        if any(eco is None for eco in body.ecos) or len(body.ecos) != len(set(body.ecos)):
            fail("INVALID_REQUEST")
        if body.ecos and body.ecos != [body.eco_num]:
            fail("INVALID_REQUEST")
        if body.source_pre_id:
            pre = self.scope(body.project_id, body.block_id, body.source_pre_id)[2]["payload"]
            if (
                pre["layout"] != "PRE"
                or pre["net_ver"] != body.net_ver
                or pre.get("source_namespace") != body.source_namespace
            ):
                fail("INVALID_REQUEST")
        if body.previous_version_id:
            self.scope(body.project_id, body.block_id, body.previous_version_id)
            if body.previous_version_id == body.version_id:
                fail("INVALID_REQUEST")
        payload = {
            "id": body.version_id,
            "project_id": body.project_id,
            "block_id": body.block_id,
            "net_ver": body.net_ver,
            "revision": body.revision,
            "layout": body.layout,
            "eco_num": body.eco_num,
            "ecos": [],
            "source_pre_id": body.source_pre_id,
            "source_namespace": body.source_namespace,
        }
        metadata = {"previous_version_id": body.previous_version_id, "declared_ecos": [body.eco_num]}

        def create():
            old = self.db.execute(
                "SELECT payload FROM {oa} WHERE record_type='WS_VERSION' AND workspace_key=%s", (body.version_id,)
            ).fetchone()
            if old:
                if old["payload"] != payload or self.metadata(body.version_id) != metadata:
                    fail()
                return {"status": "ALREADY_CREATED", "version_id": body.version_id}
            self.ws.put("WS_VERSION", body.version_id, payload, project=body.project_id, block=body.block_id)
            self.ws.put("WS_CONFIG", "atlas.version." + body.version_id, metadata)
            self._meta_by_version = None
            return {
                "status": "CREATED",
                "project_id": body.project_id,
                "block_id": body.block_id,
                "version_id": body.version_id,
            }

        return self.command(body.request_id, "VERSION", body.model_dump(mode="json", exclude={"request_id"}), create)

    def catalog(self, *, include_hidden: bool = False):
        from oa.project_lifecycle import PHIDE_PREFIX, PMETA_PREFIX, apply_project_overlay
        show_hidden = bool(include_hidden and self.can_manage)
        writable = None if self.local else {g["project_id"] for g in self.access.snapshot(self.actor.user_id)["grants"]}
        allowed = (
            None
            if self.local
            else ({p["id"] for p in self.access.catalog(include_hidden=show_hidden)["projects"]} & writable)
        )
        preloaded_overlay = None if self.local else getattr(self.access, "_overlay_cache", None)
        config_clauses = [
            "workspace_key LIKE %s",
            "workspace_key LIKE %s",
            "workspace_key LIKE %s",
            "workspace_key LIKE %s",
            "workspace_key LIKE %s",
            "workspace_key LIKE %s",
        ]
        params: list = [
            "atlas.project-process.%",
            "atlas.project-status.%",
            "atlas.pstat.%",
            "atlas.version.%",
            "atlas.process.%",
            AreaAdapters.PREFIX + "%",
        ]
        if preloaded_overlay is None:
            config_clauses.append("workspace_key LIKE %s")
            config_clauses.append("workspace_key LIKE %s")
            params.extend((PMETA_PREFIX + "%", PHIDE_PREFIX + "%"))

        raw_rows = self.db.execute(
            "SELECT record_id, record_type, workspace_key, payload, state, version, "
            "workspace_project_ref, workspace_block_ref, created_at "
            "FROM {oa} WHERE workspace_key IS NOT NULL AND ("
            "record_type IN ('WS_PROJECT', 'WS_BLOCK', 'WS_VERSION', 'WS_POR') "
            "OR (record_type='WS_CONFIG' AND (" + " OR ".join(config_clauses) + "))"
            ") ORDER BY workspace_key ASC",
            tuple(params),
        ).fetchall()

        projects = []
        blocks = []
        versions = []
        por_by_block = {}
        process_by_project = {}
        status_rows = []
        meta_by_version = {}
        processes = []
        area_bindings = []
        overlay_rows = []

        for row in raw_rows:
            rtype = row["record_type"]
            if rtype == "WS_PROJECT":
                projects.append(row)
            elif rtype == "WS_BLOCK":
                blocks.append(row)
            elif rtype == "WS_VERSION":
                versions.append(row)
            elif rtype == "WS_POR":
                state = row["state"] or {}
                por_by_block[row["workspace_key"]] = {
                    "revision": row["version"],
                    "version_id": state.get("version_id"),
                    "assigned_by": state.get("assigned_by"),
                    "assigned_at": state.get("assigned_at"),
                }
            elif rtype == "WS_CONFIG":
                key = row["workspace_key"] or ""
                p = row["payload"] or {}
                if key.startswith("atlas.project-process."):
                    process_by_project[p["project_id"]] = p["process"]
                elif key.startswith("atlas.project-status.") or key.startswith("atlas.pstat."):
                    status_rows.append(row)
                elif key.startswith("atlas.version."):
                    meta_by_version[key[len("atlas.version."):]] = p
                elif key.startswith("atlas.process."):
                    processes.append(p)
                elif key.startswith(AreaAdapters.PREFIX):
                    area_bindings.append(p)
                elif preloaded_overlay is None and (key.startswith(PMETA_PREFIX) or key.startswith(PHIDE_PREFIX)):
                    overlay_rows.append(row)

        def _rev_sort_key(r):
            raw = (r["payload"] or {}).get("revision")
            try:
                rev = int(raw) if raw is not None else 0
            except (TypeError, ValueError):
                rev = 0
            return (rev, r["created_at"], str(r["record_id"]))

        status_rows.sort(key=_rev_sort_key)
        status_by_project = {}
        for row in status_rows:
            p = row["payload"] or {}
            pid_val = p.get("project_id")
            if pid_val and p.get("status") in ("active", "completed"):
                status_by_project[pid_val] = p["status"]

        if preloaded_overlay is None:
            overlay_rows.sort(key=_rev_sort_key)
            meta_map = {}
            hide_map = {}
            for row in overlay_rows:
                key = row["workspace_key"] or ""
                p = row["payload"] or {}
                pid_val = p.get("project_id")
                if not pid_val:
                    continue
                if key.startswith(PMETA_PREFIX):
                    meta_map[pid_val] = p
                elif key.startswith(PHIDE_PREFIX) and isinstance(p.get("hidden"), bool):
                    hide_map[pid_val] = p
            preloaded_overlay = (meta_map, hide_map)

        processes.sort(key=lambda item: item.get("name") or "")
        self._meta_by_version = meta_by_version
        self._processes = processes
        self._area_bindings = area_bindings

        blocks_by_project_ref: dict[object, list] = {}
        for block in blocks:
            blocks_by_project_ref.setdefault(block["workspace_project_ref"], []).append(block)
        versions_by_block_ref: dict[object, list] = {}
        for version in versions:
            versions_by_block_ref.setdefault(version["workspace_block_ref"], []).append(version)

        needed_version_refs = []
        for project in projects:
            pid = project["workspace_key"]
            if allowed is not None and pid not in allowed:
                continue
            for block in blocks_by_project_ref.get(project["record_id"], ()):
                for version in versions_by_block_ref.get(block["record_id"], ()):
                    if (version["payload"] or {}).get("source_namespace") is not None:
                        needed_version_refs.append(version["record_id"])

        ecos_by_version_ref: dict[object, list] = {}
        if needed_version_refs:
            for row in self.db.execute(
                "SELECT DISTINCT workspace_version_ref, payload->>'eco' AS eco "
                "FROM {oa} WHERE workspace_version_ref = ANY(%s) AND record_type='WS_REPORT' "
                "ORDER BY workspace_version_ref, eco",
                (needed_version_refs,),
            ).fetchall():
                ecos_by_version_ref.setdefault(row["workspace_version_ref"], []).append(row["eco"])

        empty_por = {"revision": 0, "version_id": None, "assigned_by": None, "assigned_at": None}
        result = []
        for project in projects:
            pid = project["workspace_key"]
            if allowed is not None and pid not in allowed:
                continue
            value = project["payload"]
            item = {
                "id": pid,
                "name": value["name"],
                "description": value.get("description", ""),
                "process": process_by_project.get(pid),
                "status": "completed" if status_by_project.get(pid) == "completed" else "active",
                "can_write": writable is None or pid in writable,
                "blocks": [],
            }
            for block in blocks_by_project_ref.get(project["record_id"], ()):
                bid = block["workspace_key"]
                child = {
                    "id": bid,
                    "name": block["payload"]["name"],
                    "por": por_by_block.get(bid, dict(empty_por)),
                    "versions": [],
                }
                for version in versions_by_block_ref.get(block["record_id"], ()):
                    vp = version["payload"]
                    if vp.get("source_namespace") is None:
                        hydrated = vp
                    else:
                        received = ecos_by_version_ref.get(version["record_id"], [])
                        if vp.get("eco_num") is not None:
                            hydrated = {**vp, "ecos": received}
                        else:
                            hydrated = {**vp, "ecos": received if vp["layout"] == "POST" else [None]}
                    child["versions"].append({**hydrated, **meta_by_version.get(version["workspace_key"], {})})
                item["blocks"].append(child)
            result.append(item)
        return apply_project_overlay(self.db, result, include_hidden=show_hidden, preloaded_overlay=preloaded_overlay)

    def update_project(
        self,
        project_id: str,
        *,
        name: str,
        description: str = "",
        process: str | None = None,
        top_block_id: object = ...,
        area_enabled: bool = False,
    ):
        if not self.can_manage:
            fail("FORBIDDEN")
        self.project(project_id, manage=True)
        from oa.project_lifecycle import _UNSET, update_project
        resolved_top = _UNSET if top_block_id is ... else top_block_id
        return update_project(
            self.db, self.actor.user_id, project_id,
            name=name, description=description, process=process, top_block_id=resolved_top, area_enabled=area_enabled,
        )

    def set_project_top_block(self, project_id: str, *, top_block_id: str | None, area_enabled: bool = False):
        if self.can_manage:
            self.project(project_id, manage=True)
        else:
            self.project(project_id, write=True)
        from oa.project_lifecycle import set_project_top_block
        return set_project_top_block(
            self.db, self.actor.user_id, project_id,
            top_block_id=top_block_id, area_enabled=area_enabled,
        )

    def set_project_hidden(self, project_id: str, *, hidden: bool, reason: str = ""):
        if not self.can_manage:
            fail("FORBIDDEN")
        self.project(project_id, manage=True)
        from oa.project_lifecycle import set_project_hidden
        return set_project_hidden(self.db, self.actor.user_id, project_id, hidden=hidden, reason=reason)

    def project_delete_preview(self, project_id: str, *, area_enabled: bool = False):
        if not self.can_manage:
            fail("FORBIDDEN")
        self.project(project_id, manage=True)
        from oa.project_lifecycle import project_delete_preview
        return project_delete_preview(self.db, project_id, area_enabled=area_enabled)

    def delete_project(self, project_id: str, *, force: bool = False, confirm_name: str = "", reason: str = "", area_enabled: bool = False):
        if not self.can_manage:
            fail("FORBIDDEN")
        self.project(project_id, manage=True)
        from oa.project_lifecycle import delete_project
        return delete_project(
            self.db, self.actor, project_id,
            force=force, confirm_name=confirm_name, reason=reason,
            access_store=None if self.local else self.access,
            area_enabled=area_enabled,
        )

    def block_delete_preview(self, project_id: str, block_id: str, *, area_enabled: bool = False):
        if not self.can_manage:
            fail("FORBIDDEN")
        self.project(project_id, manage=True)
        from oa.block_lifecycle import block_delete_preview
        return block_delete_preview(self.db, project_id, block_id, area_enabled=area_enabled)

    def delete_block(self, project_id: str, block_id: str, *, force: bool = False, confirm_name: str = "", reason: str = "", area_enabled: bool = False):
        if not self.can_manage:
            fail("FORBIDDEN")
        self.project(project_id, manage=True)
        from oa.block_lifecycle import delete_block
        return delete_block(
            self.db, self.actor, project_id, block_id,
            force=force, confirm_name=confirm_name, reason=reason,
            access_store=None if self.local else self.access,
            area_enabled=area_enabled,
        )

    def set_project_status(self, project_id: str, status: str):
        if status not in ("active", "completed"):
            fail("INVALID_REQUEST")
        self.lock()
        self.project(project_id, write=True)
        rows = self.db.execute(
            "SELECT payload FROM {oa} WHERE record_type='WS_CONFIG' "
            "AND (workspace_key LIKE %s OR workspace_key LIKE %s) "
            "AND payload->>'project_id' = %s",
            ("atlas.project-status.%", "atlas.pstat.%", project_id),
        ).fetchall()
        next_revision = max((int((r["payload"] or {}).get("revision") or 0) for r in rows), default=0) + 1
        self.ws.put("WS_CONFIG", "atlas.pstat." + uuid4().hex, {
            "project_id": project_id,
            "status": status,
            "revision": next_revision,
            "updated_by": self.actor.user_id,
            "updated_at": datetime.now(timezone.utc).isoformat(),
        })
        return {"status": "UPDATED", "project_id": project_id, "project_status": status}

    def assign_por(self, project_id: str, block_id: str, version_id: str, expected_revision: int, request_id, reason: str):
        if (
            type(expected_revision) is not int
            or expected_revision < 0
            or not isinstance(reason, str)
            or not 1 <= len(reason.strip()) <= 500
        ):
            fail("INVALID_REQUEST")
        project, block, version = self.scope(project_id, block_id, version_id, write=True)
        actor_info = {"id": self.actor.user_id, "name": getattr(self.actor, "reviewer", None) or self.actor.user_id}
        return self.ws.assign_por_record(
            project,
            block,
            version,
            user_id=self.actor.user_id,
            actor_info=actor_info,
            expected_revision=expected_revision,
            request_id=request_id,
            reason=reason,
            production_lock=True,
        )

    def _accessible_project_ids(self, *, include_hidden: bool = False) -> set[str]:
        from oa.project_lifecycle import apply_project_overlay
        show_hidden = bool(include_hidden and self.can_manage)
        rows = self.db.execute(
            "SELECT workspace_key FROM {oa} WHERE record_type='WS_PROJECT' AND workspace_key IS NOT NULL"
        ).fetchall()
        existing_ids = {r["workspace_key"] for r in rows}
        if not self.local:
            writable = {g["project_id"] for g in self.access.snapshot(self.actor.user_id)["grants"]}
            reg_ids = {p["id"] for p in self.access.catalog(include_hidden=show_hidden)["projects"]}
            allowed = existing_ids & reg_ids & writable
        else:
            allowed = existing_ids
        preloaded_overlay = None if self.local else getattr(self.access, "_overlay_cache", None)
        visible = apply_project_overlay(
            self.db,
            [{"id": pid, "name": pid} for pid in sorted(allowed)],
            include_hidden=show_hidden,
            preloaded_overlay=preloaded_overlay,
        )
        return {item["id"] for item in visible}

    def project_preferences(
        self,
        *,
        allowed_project_ids: set[str] | None = None,
        include_hidden: bool = False,
    ) -> dict:
        allowed = (
            allowed_project_ids
            if allowed_project_ids is not None
            else self._accessible_project_ids(include_hidden=include_hidden)
        )
        return UserProjectPreferencesStore(self.db).get(self.actor.user_id, allowed_project_ids=allowed)

    def save_project_preferences(
        self,
        *,
        favorite_project_ids: list[str],
        default_project_id: str | None,
        favorite_blocks: list[dict[str, str]] | None = None,
    ) -> dict:
        allowed = self._accessible_project_ids(include_hidden=self.can_manage)
        return UserProjectPreferencesStore(self.db).save(
            self.actor.user_id,
            favorite_project_ids=favorite_project_ids,
            default_project_id=default_project_id,
            favorite_blocks=favorite_blocks,
            allowed_project_ids=allowed,
        )


__all__ = [
    "AreaAdapters",
    "AreaPreparationError",
    "AtlasCatalog",
    "ensure_area_project_block",
    "fail",
    "resolve_project_sync_metadata",
    "sync_all_area_project_blocks",
    "try_auto_prepare_area_scope",
]
