"""Request-local Area authorization over the host's locked access snapshot.

Only this adapter knows host IDs. Area UUIDs and the numerical worker remain
independent; an embedded/frozen row never constitutes an authorization grant.
"""
from __future__ import annotations

from contextlib import contextmanager
import logging
from uuid import UUID

from common.area_power.atlas_bindings import BINDING_NAMESPACE, BINDING_PREFIX
from common.area_power.errors import DomainError
from common.sanity_common import ReviewError

logger = logging.getLogger(__name__)


RECORD_REFERENCES = {
    "parent_id", "previous_id", "version_id", "previous_version_id",
    "baseline_version_id", "current_version_id", "valid_from_version_id",
    "valid_through_version_id", "applies_from_version_id", "applies_through_version_id",
    "block_id", "baseline_block_id", "current_block_id", "snapshot_id",
    "baseline_snapshot_id", "current_snapshot_id", "mapping_id", "target_id",
    "change_id", "comparison_id", "metric_result_id", "ai_run_id", "alert_id",
    "extraction_id", "job_id", "previous_job_id", "explicit_attempt_job_id",
    "rerun_ai_run_id",
}
UPLOAD_REFERENCES = {
    "upload_id", "baseline_upload_id", "current_upload_id", "source_upload_id",
    "revalidated_upload_id",
}
PROJECT_REFERENCES = {"project_id", "baseline_project_id", "current_project_id"}
# mapping_ids in metric evidence are mapping-rule UUIDs, not record references.
RECORD_REFERENCE_LISTS = {"target_ids", "scope_target_ids", "change_ids", "extraction_ids"}
# These contract fields are observations, not links into the application graph.
# Their arbitrary tool/constraint keys may legitimately be named "version_id".
OPAQUE_FIELDS = {
    "analysis_conditions", "input_contract", "root_summary", "validation_report",
    "error_detail", "constraint_context", "structural_metadata",
    "conditions", "current_conditions", "baseline_conditions", "policy",
}


def hidden():
    raise ReviewError("RESOURCE_NOT_FOUND", "Area resource is unavailable")


def identifier(value):
    try:
        return UUID(str(value))
    except (TypeError, ValueError, AttributeError):
        hidden()


def _try_uuid(value):
    if isinstance(value, UUID):
        return value
    if not isinstance(value, str) or len(value) > 40:
        return None
    try:
        return UUID(value)
    except ValueError:
        return None


def _collect_refs(value, rec_ids: set, upl_ids: set, ver_ids: set, *, dev_only: bool = False) -> None:
    if isinstance(value, (list, tuple)):
        for item in value:
            if isinstance(item, (dict, list, tuple)):
                _collect_refs(item, rec_ids, upl_ids, ver_ids, dev_only=dev_only)
        return
    if not isinstance(value, dict):
        return
    if dev_only:
        if value.get("record_type") == "project":
            payload = value.get("payload")
            if isinstance(payload, dict):
                u = _try_uuid(payload.get("baseline_project_id"))
                if u is not None:
                    rec_ids.add(u)
        return
    if value.get("record_type") == "version":
        u = _try_uuid(value.get("id"))
        if u is not None:
            ver_ids.add(u)
    if value.get("version_id") is not None and value.get("block_id") is not None:
        u = _try_uuid(value.get("version_id"))
        if u is not None:
            ver_ids.add(u)
    for name, item in value.items():
        if item is None or name in OPAQUE_FIELDS:
            continue
        if value.get("record_type") == "project" and name == "payload" and isinstance(item, dict):
            u = _try_uuid(item.get("baseline_project_id"))
            if u is not None:
                rec_ids.add(u)
            _collect_refs(item, rec_ids, upl_ids, ver_ids)
            continue
        if name in PROJECT_REFERENCES or name in RECORD_REFERENCES:
            u = _try_uuid(item)
            if u is not None:
                rec_ids.add(u)
        elif name in UPLOAD_REFERENCES:
            u = _try_uuid(item)
            if u is not None:
                upl_ids.add(u)
        elif name in RECORD_REFERENCE_LISTS:
            if isinstance(item, (list, tuple)):
                for ref in item:
                    u = _try_uuid(ref)
                    if u is not None:
                        rec_ids.add(u)
        elif isinstance(item, (dict, list, tuple)):
            _collect_refs(item, rec_ids, upl_ids, ver_ids)


class AreaAccess:
    def __init__(self, actor):
        self.actor = actor
        self.development = actor.auth_method == "local_token"
        if self.development:
            # Explicit host development authentication only, never SSO fallback.
            # Parent host explicitly selected token development mode. Keep the
            # original unbound Area catalog usable without inventing host grants.
            projects, blocks = [], []
            self.writable_projects = set()
            self.is_admin = False
        else:
            # authorized_actor holds the host shared access lock for the request.
            store = getattr(actor, "access", None)
            if store is None:
                raise ReviewError("AUTHORIZATION_NOT_IMPLEMENTED", "Area access is not configured")
            snapshot = store.snapshot(actor.user_id)
            allowed = {grant["project_id"] for grant in snapshot["grants"]}
            self.writable_projects = set(allowed)
            catalog = store.catalog()
            projects = [row for row in catalog["projects"] if row["id"] in allowed]
            blocks = [row for row in catalog["blocks"] if row["project_id"] in allowed]
            self.is_admin = snapshot["is_admin"]
        self.projects = {row["id"]: {"id": row["id"], "name": row["name"], "blocks": []}
                         for row in projects}
        self.blocks = {}
        for row in blocks:
            project = self.projects.get(row["project_id"])
            if project is not None:
                block = {"id": row["id"], "name": row["name"]}
                project["blocks"].append(block)
                self.blocks[row["id"]] = row["project_id"]
        for project in self.projects.values():
            project["blocks"].sort(key=lambda row: row["id"])
        self._store = None if self.development else store
        self._version_bindings = {} if self.development else None

    @property
    def version_bindings(self):
        if self._version_bindings is not None:
            return self._version_bindings
        bindings = {}
        from oa.sanity_workspace_core import record_id
        rows = self._store.db.execute(
            "SELECT binding.payload, native.record_id AS native_id, "
            "native.workspace_project_ref, native.workspace_block_ref, "
            "native.payload AS native_payload FROM {oa} AS binding "
            "LEFT JOIN {oa} AS native ON native.record_type='WS_VERSION' "
            "AND jsonb_typeof(binding.payload->'version_id')='string' "
            "AND native.workspace_key=binding.payload->>'version_id' "
            "WHERE binding.record_type='WS_CONFIG' AND binding.workspace_key LIKE %s",
            (BINDING_PREFIX + "%",)).fetchall()
        for row in rows:
            binding = row["payload"]
            if not isinstance(binding, dict):
                logger.warning("Ignoring malformed area version binding payload")
                continue
            project_id, block_id = binding.get("project_id"), binding.get("block_id")
            if project_id not in self.projects:
                continue
            # Fail-closed per binding: skip orphaned or mismatched bindings so they never
            # grant access to their target version, without breaking unrelated projects/blocks.
            if binding.get("namespace") != BINDING_NAMESPACE or self.blocks.get(block_id) != project_id:
                logger.warning(
                    "Ignoring orphaned/mismatched area version binding for project=%s block=%s version=%s",
                    project_id, block_id, binding.get("version_id"),
                )
                continue
            native_payload = row["native_payload"]
            if (row["native_id"] is None or not isinstance(native_payload, dict)
                    or row["workspace_project_ref"] != record_id("WS_PROJECT", project_id)
                    or row["workspace_block_ref"] != record_id("WS_BLOCK", block_id)
                    or native_payload.get("project_id") != project_id
                    or native_payload.get("block_id") != block_id):
                logger.warning(
                    "Ignoring dangling area version binding for missing/mismatched WS_VERSION project=%s block=%s version=%s",
                    project_id, block_id, binding.get("version_id"),
                )
                continue
            area_vid = _try_uuid(binding.get("area_version_id"))
            if area_vid is None:
                logger.warning(
                    "Ignoring area version binding with invalid area_version_id for project=%s block=%s version=%s",
                    project_id, block_id, binding.get("version_id"),
                )
                continue
            bindings.setdefault(str(area_vid), []).append(binding)
        self._version_bindings = bindings
        return bindings

    def public(self):
        return {"actor": self.actor.user_id, "is_admin": self.is_admin,
                "projects": sorted(self.projects.values(), key=lambda row: row["id"]),
                "local_mode": self.development}

    def host_project(self, value):
        if not isinstance(value, str) or value not in self.projects:
            hidden()
        return value

    def project(self, db, conn, value):
        key = ("p", id(conn), str(value))
        cache = getattr(db, "_verified", None)
        if cache is not None and key in cache:
            return cache[key]
        row = db.record(conn, identifier(value), kind="project")
        host_project = self.host_project(row["payload"].get("sanity_project_id"))
        if cache is not None:
            cache[key] = host_project
        return host_project

    def block(self, db, conn, value, project_id=None):
        key = ("b", id(conn), str(value), str(project_id) if project_id is not None else None)
        cache = getattr(db, "_verified", None)
        if cache is not None and key in cache:
            return
        row = db.record(conn, identifier(value), kind="block")
        if project_id is not None and str(row.get("project_id")) != str(project_id):
            hidden()
        host_project = self.project(db, conn, row.get("project_id"))
        host_block = row["payload"].get("sanity_block_id")
        if not isinstance(host_block, str) or self.blocks.get(host_block) != host_project:
            hidden()
        if cache is not None:
            cache[key] = True

    def version(self, db, conn, value, project_id=None, block_id=None):
        key = (
            "v",
            id(conn),
            str(value),
            str(project_id) if project_id is not None else None,
            str(block_id) if block_id is not None else None,
        )
        cache = getattr(db, "_verified", None)
        if cache is not None and key in cache:
            return
        row = db.record(conn, identifier(value), kind="version")
        if project_id is not None and str(row.get("project_id")) != str(project_id):
            hidden()
        host_project = self.project(db, conn, row.get("project_id"))
        matches = self.version_bindings.get(str(row["id"]), [])
        for binding in matches:
            if (binding["project_id"] == host_project
                    and identifier(binding["area_project_id"]) == row["project_id"]
                    and (block_id is None or identifier(binding["area_block_id"]) == identifier(block_id))):
                self.block(db, conn, binding["area_block_id"], row["project_id"])
                bound_block = db.record(conn, identifier(binding["area_block_id"]), kind="block")
                if bound_block["payload"].get("sanity_block_id") == binding["block_id"]:
                    if cache is not None:
                        cache[key] = True
                    return
        hidden()

    def row(self, db, conn, row, seen=None, *, upload=False, write=False):
        if self.development:
            return
        seen = set() if seen is None else seen
        key = ("upload" if upload else "record", str(row.get("id")))
        if key in seen:
            if write:
                hidden()
            return
        seen.add(key)
        host_project = None
        if not upload and row.get("record_type") == "project":
            host_project = self.host_project(row.get("payload", {}).get("sanity_project_id"))
        elif row.get("project_id") is not None:
            host_project = self.project(db, conn, row["project_id"])
        elif not row.get("parent_id") and not row.get("upload_id"):
            hidden()
        if write:
            if host_project is None:
                if row.get("upload_id"):
                    owner = db.upload(conn, row["upload_id"])
                    self.row(db, conn, owner, seen, upload=True, write=True)
                else:
                    owner = db.record(conn, row["parent_id"])
                    self.row(db, conn, owner, seen, write=True)
            elif host_project not in self.writable_projects:
                raise ReviewError("FORBIDDEN", "Project membership is required")
        if (row.get("block_id") is not None
                and not (row.get("record_type") == "block" and row.get("id") == row["block_id"])):
            self.block(db, conn, row["block_id"], row.get("project_id"))
        # New catalog blocks are checked before their first persistent row exists.
        if not upload and row.get("record_type") == "block":
            host_project = self.project(db, conn, row.get("project_id"))
            host_block = row.get("payload", {}).get("sanity_block_id")
            if not isinstance(host_block, str) or self.blocks.get(host_block) != host_project:
                hidden()
        if not upload and row.get("record_type") == "version":
            self.version(db, conn, row.get("id"), row.get("project_id"))
        if row.get("version_id") is not None and row.get("block_id") is not None:
            self.version(db, conn, row["version_id"], row.get("project_id"), row["block_id"])
        self.value(db, conn, row, seen, self_id=row.get("id"))

    def value(self, db, conn, value, seen=None, *, self_id=None):
        if self.development:
            return
        seen = set() if seen is None else seen
        if isinstance(value, (list, tuple)):
            for item in value:
                self.value(db, conn, item, seen)
            return
        if not isinstance(value, dict):
            return
        if value.get("version_id") is not None and value.get("block_id") is not None:
            self.version(db, conn, value["version_id"], value.get("project_id"), value["block_id"])
        # Frozen catalog copies retain their immutable content. Their IDs must
        # resolve to an explicitly approved current binding, never act as grants.
        if value.get("record_type") == "project":
            self.project(db, conn, value.get("id"))
        elif value.get("record_type") == "block":
            self.block(db, conn, value.get("id"), value.get("project_id"))
        elif value.get("record_type") == "version":
            self.version(db, conn, value.get("id"), value.get("project_id"))
        for name, item in value.items():
            if value.get("record_type") == "project" and name == "payload":
                # A saved preference is not a grant or a requirement to traverse
                # an arbitrary chain of projects. Actual comparison inputs remain
                # fully authorized through their own project/upload references.
                self.value(db, conn, {k: v for k, v in item.items() if k != "baseline_project_id"}, seen)
                continue
            if item is None or name in OPAQUE_FIELDS:
                continue
            if name in PROJECT_REFERENCES:
                self.project(db, conn, item)
            elif name in RECORD_REFERENCES:
                reference = identifier(item)
                if self_id is None or reference != identifier(self_id):
                    row = db.record(conn, reference)
                    self.row(db, conn, row, seen)
            elif name in UPLOAD_REFERENCES:
                row = db.upload(conn, identifier(item))
                self.row(db, conn, row, seen, upload=True)
            elif name in RECORD_REFERENCE_LISTS:
                if not isinstance(item, (list, tuple)):
                    hidden()
                for reference in item:
                    self.row(db, conn, db.record(conn, identifier(reference)), seen)
            else:
                self.value(db, conn, item, seen)


class _CachedRawReader:
    """Transaction-scoped read cache for repeated Area reference graph checks."""

    def __init__(self, raw, record_cache: dict, upload_cache: dict, verified_cache: dict):
        self._raw = raw
        self._records = record_cache
        self._uploads = upload_cache
        self._verified = verified_cache

    def record(self, conn, value, *, lock=False, kind=None):
        key = (id(conn), str(value))
        if lock:
            row = self._raw.record(conn, value, lock=True, kind=kind)
            self._records[(id(conn), str(row["id"]))] = row
            self._records[key] = row
            return row
        row = self._records.get(key)
        if row is None:
            row = self._raw.record(conn, value, kind=kind)
            self._records[(id(conn), str(row["id"]))] = row
            self._records[key] = row
            return row
        if kind is not None and row.get("record_type") != kind:
            raise DomainError("Record not found", "not_found", 404)
        return row

    def upload(self, conn, value, *, include_blob=False, lock=False):
        if include_blob or lock:
            return self._raw.upload(conn, value, include_blob=include_blob, lock=lock)
        key = (id(conn), str(value))
        row = self._uploads.get(key)
        if row is None:
            row = self._raw.upload(conn, value)
            self._uploads[(id(conn), str(row["id"]))] = row
            self._uploads[key] = row
        return row


class AuthorizedDatabase:
    """Apply current access on reads, nested references, and transactional writes."""
    def __init__(self, db, access):
        self.raw, self.access = db, access
        self._record_cache: dict = {}
        self._upload_cache: dict = {}
        self._verified_cache: dict = {}
        self._reader = _CachedRawReader(db, self._record_cache, self._upload_cache, self._verified_cache)

    def invalidate_cache(self) -> None:
        self._record_cache.clear()
        self._upload_cache.clear()
        self._verified_cache.clear()

    @contextmanager
    def connect(self):
        try:
            with self.raw.connect() as conn:
                yield conn
        finally:
            self.invalidate_cache()

    def table(self, name):
        return self.raw.table(name)

    def authorize(self, conn, row, *, upload=False, write=False):
        reader = self.raw if write else self._reader
        self.access.row(reader, conn, row, upload=upload, write=write)
        if row.get("record_type") == "project":
            payload = row.get("payload", {})
            baseline_id = payload.get("baseline_project_id")
            status = "unset"
            if baseline_id:
                try:
                    baseline = reader.record(conn, identifier(baseline_id), kind="project")
                    if not self.access.development:
                        self.access.host_project(baseline["payload"].get("sanity_project_id"))
                    status = "available"
                except (ReviewError, DomainError) as exc:
                    if exc.code not in {"RESOURCE_NOT_FOUND", "not_found"}:
                        raise
                    status = "unavailable"
            return {**row, "payload": {**payload, "baseline_project_id": baseline_id if status == "available" else None},
                    "baseline_status": status}
        return row

    def references(self, conn, value):
        self.access.value(self._reader, conn, value)

    def record(self, conn, value, **kwargs):
        row = self._reader.record(conn, value, **kwargs)
        return self.authorize(conn, row)

    def latest_record(self, conn, kind, entity_id, **kwargs):
        return self.authorize(conn, self.raw.latest_record(conn, kind, entity_id, **kwargs))

    def upload(self, conn, value, **kwargs):
        row = self._reader.upload(conn, value, **kwargs)
        return self.authorize(conn, row, upload=True)

    def prefetch_references(self, conn, rows, *, upload=False):
        """Bulk-populate transaction-scoped record/upload caches before row-by-row authorize()."""
        if not rows:
            return
        records_by_ids = getattr(self.raw, "records_by_ids", None)
        uploads_by_ids = getattr(self.raw, "uploads_by_ids", None)
        if records_by_ids is None and uploads_by_ids is None:
            return
        cid = id(conn)
        dev_only = self.access.development
        for row in rows:
            rid = row.get("id")
            if rid is not None:
                if upload:
                    self._upload_cache[(cid, str(rid))] = row
                else:
                    self._record_cache[(cid, str(rid))] = row
        attempted_recs: set[str] = set()
        attempted_upls: set[str] = set()
        frontier = list(rows)
        for _ in range(3):
            rec_ids: set[UUID] = set()
            upl_ids: set[UUID] = set()
            ver_ids: set[UUID] = set()
            for item in frontier:
                _collect_refs(item, rec_ids, upl_ids, ver_ids, dev_only=dev_only)
            if not dev_only and ver_ids:
                bindings = self.access.version_bindings
                for vid in ver_ids:
                    for binding in bindings.get(str(vid), ()):
                        for key in ("area_block_id", "area_project_id"):
                            u = _try_uuid(binding.get(key))
                            if u is not None:
                                rec_ids.add(u)
            missing_recs = [
                u for u in rec_ids
                if (cid, str(u)) not in self._record_cache and str(u) not in attempted_recs
            ]
            missing_upls = [
                u for u in upl_ids
                if (cid, str(u)) not in self._upload_cache and str(u) not in attempted_upls
            ]
            if not missing_recs and not missing_upls:
                break
            next_frontier = []
            if missing_recs and records_by_ids is not None:
                batch = missing_recs[:2000]
                for u in batch:
                    attempted_recs.add(str(u))
                fetched = records_by_ids(conn, batch)
                for r in fetched:
                    self._record_cache[(cid, str(r["id"]))] = r
                next_frontier.extend(fetched)
            if missing_upls and uploads_by_ids is not None:
                batch = missing_upls[:2000]
                for u in batch:
                    attempted_upls.add(str(u))
                fetched = uploads_by_ids(conn, batch)
                for r in fetched:
                    self._upload_cache[(cid, str(r["id"]))] = r
                next_frontier.extend(fetched)
            if not next_frontier or dev_only:
                break
            frontier = next_frontier

    def _visible(self, conn, loader, args, filters, limit, offset, *, upload=False):
        self.references(conn, filters)
        items, skipped, scanned = [], 0, 0
        while True:
            rows = loader(conn, *args, **filters, limit=500, offset=scanned)
            if rows:
                window = (
                    len(rows)
                    if limit is None
                    else min(len(rows), max((offset - skipped) + (limit - len(items)), 32))
                )
                self.prefetch_references(conn, rows[:window], upload=upload)
                prefetched_end = window
            else:
                prefetched_end = 0
            for idx, row in enumerate(rows):
                if idx >= prefetched_end:
                    self.prefetch_references(conn, rows[idx:], upload=upload)
                    prefetched_end = len(rows)
                if not upload:
                    self._record_cache[(id(conn), str(row["id"]))] = row
                try:
                    row = self.authorize(conn, row, upload=upload)
                except ReviewError as exc:
                    if exc.code != "RESOURCE_NOT_FOUND":
                        raise
                    continue
                except DomainError as exc:
                    if exc.code != "not_found":
                        raise
                    continue
                if skipped < offset:
                    skipped += 1
                else:
                    items.append(row)
                    if len(items) == limit:
                        return items
            if len(rows) < 500:
                return items
            scanned += len(rows)

    def records(self, conn, record_type=None, *, limit=100, offset=0, **filters):
        self.raw.validate_page(limit, offset)
        return self._visible(conn, self.raw.records, (record_type,), filters, limit, offset)

    def all_records(self, conn, record_type=None, **filters):
        # One scan retains authorization filtering without rescanning every
        # earlier visible page for each successive offset.
        return self._visible(conn, self.raw.records, (record_type,), filters, None, 0)

    def uploads(self, conn, *, limit=100, offset=0, **filters):
        self.raw.validate_page(limit, offset)
        return self._visible(conn, self.raw.uploads, (), filters, limit, offset, upload=True)

    def insert_record(self, conn, record_type, payload, actor, **fields):
        row = {**fields, "record_type": record_type, "payload": payload}
        self.authorize(conn, row, write=True)
        self.invalidate_cache()
        return self.raw.insert_record(conn, record_type, payload, actor, **fields)

    def update_record(self, conn, value, actor, **fields):
        previous = self.authorize(conn, self.raw.record(conn, value), write=True)
        self.authorize(conn, {**previous, **fields}, write=True)
        self.invalidate_cache()
        return self.raw.update_record(conn, value, actor, **fields)

    def enqueue(self, conn, job_kind, **fields):
        self.authorize(conn, {"record_type": "job", **fields}, write=True)
        self.invalidate_cache()
        row = self.raw.enqueue(conn, job_kind, **fields)
        return self.authorize(conn, row)
