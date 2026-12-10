import atexit
from contextlib import contextmanager
from datetime import datetime, timezone
import hashlib
import os
import re
import select
import socket
import threading
import time
from typing import Any
from uuid import uuid4

import psycopg
from psycopg import pq, sql
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb, set_json_dumps, set_json_loads

from .config import Settings
from .errors import ConfigurationError, DomainError
from .jsonutil import digest, dumps, loads


RECORD_FIELDS = frozenset("id record_type entity_id revision payload_schema_version row_version parent_id previous_id project_id version_id block_id snapshot_id condition_key selection_scope upload_id baseline_upload_id dedupe_key state payload created_by updated_by job_kind consumer_server claim_owner claimed_at started_at finished_at error_detail read_at read_by acknowledged_at acknowledged_by resolved_at resolved_by resolution_note".split())
UPLOAD_FIELDS = frozenset("id project_id version_id block_id snapshot_id execution_name original_filename uploaded_by process_label voltage_v temp_c pex condition_key conditions_complete analysis_conditions structure_digest input_contract root_summary encoding csv_gzip original_sha256 original_byte_length compressed_byte_length row_count state validation_report error_detail validated_at".split())
UPLOAD_METADATA = "id project_id version_id block_id snapshot_id execution_name original_filename uploaded_by process_label voltage_v temp_c pex condition_key conditions_complete analysis_conditions structure_digest input_contract root_summary encoding original_sha256 original_byte_length compressed_byte_length row_count state validation_report error_detail validated_at created_at".split()
JSON_FIELDS = frozenset({"payload", "error_detail", "analysis_conditions", "input_contract", "root_summary", "validation_report"})
SCOPE_FIELDS = frozenset({"project_id", "version_id", "block_id", "snapshot_id", "condition_key"})


def _value(key, value):
    return Jsonb(value, dumps=dumps) if key in JSON_FIELDS and value is not None else value


def _where(filters):
    active = {key: value for key, value in filters.items() if value is not None}
    clauses = [sql.SQL("{} = %s").format(sql.Identifier(key)) for key in active]
    return sql.SQL(" AND ").join(clauses) if clauses else sql.SQL("TRUE"), list(active.values())


_CONN_POOL_LOCK = threading.Lock()
_CONN_POOL: dict[tuple[bytes, int], list[tuple[Any, float]]] = {}
_CONN_POOL_MAX_IDLE = 8
_CONN_POOL_MAX_AGE_SEC = 60.0
_DEFAULT_PSYCOPG_CONNECT = psycopg.connect


def _pool_enabled() -> bool:
    return (
        psycopg.connect is _DEFAULT_PSYCOPG_CONNECT
        and os.environ.get("AREA_POWER_DB_POOL", "1").strip().lower() not in ("0", "false", "off", "no")
    )


def _socket_looks_dead(conn) -> bool:
    try:
        fd = conn.fileno()
        if fd < 0:
            return True
        readable, _, _ = select.select([fd], [], [], 0)
        if not readable:
            return False
        # Distinguish peer FIN/EOF from benign TLS 1.3 NewSessionTicket records sitting in the recv buffer.
        dup_fd = os.dup(fd)
        try:
            sock = socket.socket(fileno=dup_fd)
        except Exception:
            os.close(dup_fd)
            return True
        try:
            peek = sock.recv(1, socket.MSG_PEEK | socket.MSG_DONTWAIT)
            return len(peek) == 0
        except BlockingIOError:
            return False
        finally:
            sock.close()
    except Exception:
        return True


def _pool_key(dsn: str) -> tuple[bytes, int]:
    return (hashlib.sha256(dsn.encode("utf-8")).digest(), os.getpid())


def _checkout_pooled_conn(dsn: str):
    if not _pool_enabled():
        return None
    key = _pool_key(dsn)
    now = time.monotonic()
    stale: list[Any] = []
    chosen = None
    with _CONN_POOL_LOCK:
        bucket = _CONN_POOL.get(key)
        if bucket:
            while bucket:
                conn, returned_at = bucket.pop()
                if (
                    not conn.closed
                    and (now - returned_at) <= _CONN_POOL_MAX_AGE_SEC
                    and conn.info.transaction_status == pq.TransactionStatus.IDLE
                    and not _socket_looks_dead(conn)
                ):
                    chosen = conn
                    break
                stale.append(conn)
            if not bucket:
                _CONN_POOL.pop(key, None)
    for c in stale:
        try:
            c.close()
        except Exception:
            pass
    return chosen


def _checkin_pooled_conn(dsn: str, conn) -> None:
    if conn is None or conn.closed:
        return
    if (
        not _pool_enabled()
        or conn.info.transaction_status != pq.TransactionStatus.IDLE
        or _socket_looks_dead(conn)
    ):
        try:
            conn.close()
        except Exception:
            pass
        return
    key = _pool_key(dsn)
    now = time.monotonic()
    dropped = None
    with _CONN_POOL_LOCK:
        if len(_CONN_POOL) > 16 and key not in _CONN_POOL:
            old_key = next(iter(_CONN_POOL))
            for oc, _ in _CONN_POOL.pop(old_key, []):
                try:
                    oc.close()
                except Exception:
                    pass
        bucket = _CONN_POOL.setdefault(key, [])
        if len(bucket) >= _CONN_POOL_MAX_IDLE:
            dropped = bucket.pop(0)[0]
        bucket.append((conn, now))
    if dropped is not None:
        try:
            dropped.close()
        except Exception:
            pass


def _close_conn_pool() -> None:
    with _CONN_POOL_LOCK:
        buckets = list(_CONN_POOL.values())
        _CONN_POOL.clear()
    for bucket in buckets:
        for conn, _ in bucket:
            try:
                conn.close()
            except Exception:
                pass


atexit.register(_close_conn_pool)


def _open_area_conn(dsn: str):
    conn = psycopg.connect(dsn, row_factory=dict_row, connect_timeout=10)
    set_json_dumps(dumps, conn)
    set_json_loads(loads, conn)
    return conn


class Database:
    def __init__(self, settings=None):
        self.settings = settings or Settings.from_env()

    @property
    def raw(self):
        return self

    def invalidate_cache(self) -> None:
        return None

    @staticmethod
    def advisory_lock(conn, key: bytes) -> None:
        conn.execute("SELECT pg_advisory_xact_lock(%s)", (int.from_bytes(key[:8], "big", signed=True),))

    def table(self, name):
        if name not in {"di_area_power_csv", "di_area_power_tracking_record"}:
            raise ValueError("Unknown application table")
        return sql.Identifier(self.settings.db_schema, name)

    @contextmanager
    def connect(self):
        dsn = self.settings.database_url
        conn = _checkout_pooled_conn(dsn)
        if conn is None:
            try:
                conn = _open_area_conn(dsn)
            except psycopg.Error:
                raise ConfigurationError("Database connection is unavailable") from None
        healthy = True
        try:
            yield conn
            if not conn.closed and conn.info.transaction_status != pq.TransactionStatus.IDLE:
                conn.commit()
        except psycopg.errors.UniqueViolation:
            healthy = False
            try:
                if not conn.closed:
                    conn.rollback()
                    healthy = True
            except Exception:
                pass
            raise DomainError("An equivalent record already exists", "conflict", 409) from None
        except (psycopg.errors.ForeignKeyViolation, psycopg.errors.CheckViolation, psycopg.errors.NotNullViolation, psycopg.errors.InvalidTextRepresentation):
            healthy = False
            try:
                if not conn.closed:
                    conn.rollback()
                    healthy = True
            except Exception:
                pass
            raise DomainError("Data does not satisfy the installed database contract", "database_constraint", 422) from None
        except psycopg.Error:
            healthy = False
            try:
                if not conn.closed:
                    conn.rollback()
            except Exception:
                pass
            raise ConfigurationError("Database operation failed; check the internal schema and permissions") from None
        except BaseException:
            healthy = False
            try:
                if not conn.closed:
                    conn.rollback()
                    healthy = True
            except Exception:
                pass
            raise
        finally:
            if healthy and not conn.closed and conn.info.transaction_status == pq.TransactionStatus.IDLE:
                _checkin_pooled_conn(dsn, conn)
            else:
                try:
                    if not conn.closed:
                        conn.close()
                except Exception:
                    pass

    def record(self, conn, id, *, lock=False, kind=None):
        query = sql.SQL("SELECT * FROM {} WHERE id = %s").format(self.table("di_area_power_tracking_record"))
        params = [id]
        if kind is not None:
            query += sql.SQL(" AND record_type = %s")
            params.append(kind)
        if lock:
            query += sql.SQL(" FOR UPDATE")
        row = conn.execute(query, params).fetchone()
        if row is None:
            raise DomainError("Record not found", "not_found", 404)
        return row

    def records_by_ids(self, conn, ids):
        if not ids:
            return []
        return conn.execute(
            sql.SQL("SELECT * FROM {} WHERE id = ANY(%s)").format(self.table("di_area_power_tracking_record")),
            (list(ids),),
        ).fetchall()

    def latest_record(self, conn, record_type, entity_id, *, lock=False):
        query = sql.SQL("SELECT * FROM {} WHERE record_type = %s AND entity_id = %s ORDER BY revision DESC LIMIT 1").format(self.table("di_area_power_tracking_record"))
        if lock:
            query += sql.SQL(" FOR UPDATE")
        row = conn.execute(query, (record_type, entity_id)).fetchone()
        if row is None:
            raise DomainError("Record not found", "not_found", 404)
        return row

    def records(self, conn, record_type=None, *, project_id=None, version_id=None, block_id=None, snapshot_id=None, parent_id=None, state=None, limit=100, offset=0, latest=False, metrics=None):
        limit, offset = self.validate_page(limit, offset)
        condition, params = _where(dict(record_type=record_type, project_id=project_id, version_id=version_id, block_id=block_id, snapshot_id=snapshot_id, parent_id=parent_id, state=state))
        if record_type is None:
            condition += sql.SQL(" AND record_type NOT IN ('worker_heartbeat', 'access_request_mail', 'fp_artifact_tmp', 'fp_cas_chunk_tmp')")
        if metrics is not None:
            if record_type != 'metric_result':
                raise ValueError('Metric selection requires metric results')
            condition += sql.SQL(" AND payload->>'metric' = ANY(%s)")
            params.append(list(metrics))
        if latest:
            # Push immutable identity/scope predicates inside DISTINCT ON so indexes apply before deduplicating revisions.
            inner_filters = dict(record_type=record_type, project_id=project_id, version_id=version_id, block_id=block_id, snapshot_id=snapshot_id, parent_id=parent_id)
            inner_cond, inner_params = _where(inner_filters)
            if record_type is None:
                inner_cond += sql.SQL(" AND record_type NOT IN ('worker_heartbeat', 'access_request_mail', 'fp_artifact_tmp', 'fp_cas_chunk_tmp')")
            outer_cond, outer_params = _where(dict(state=state))
            if metrics is not None:
                if record_type != 'metric_result':
                    raise ValueError('Metric selection requires metric results')
                outer_cond += sql.SQL(" AND payload->>'metric' = ANY(%s)")
                outer_params.append(list(metrics))
            query = sql.SQL(
                "SELECT * FROM (SELECT DISTINCT ON (record_type, entity_id) * FROM {} WHERE {} "
                "ORDER BY record_type, entity_id, revision DESC) AS current_records WHERE {} "
                "ORDER BY created_at DESC, id DESC LIMIT %s OFFSET %s"
            ).format(self.table("di_area_power_tracking_record"), inner_cond, outer_cond)
            return conn.execute(query, inner_params + outer_params + [limit, offset]).fetchall()
        query = sql.SQL("SELECT * FROM {} WHERE {} ORDER BY created_at DESC, id DESC LIMIT %s OFFSET %s").format(self.table("di_area_power_tracking_record"), condition)
        return conn.execute(query, params + [limit, offset]).fetchall()

    def all_records(self, conn, record_type=None, **filters):
        rows, offset = [], 0
        while True:
            page = self.records(conn, record_type, limit=1000, offset=offset, **filters)
            rows.extend(page)
            if len(page) < 1000:
                return rows
            offset += len(page)

    def existing_dedupe(self, conn, kind: str, key: bytes, *, lock: bool = False):
        return conn.execute(
            sql.SQL("SELECT * FROM {} WHERE record_type=%s AND dedupe_key=%s" + (" FOR UPDATE" if lock else "")).format(
                self.table("di_area_power_tracking_record")
            ),
            (kind, key),
        ).fetchone()

    @staticmethod
    def validate_page(limit, offset):
        if not isinstance(limit, int) or not isinstance(offset, int) or limit <= 0 or limit > 10000 or offset < 0:
            raise DomainError("Pagination requires limit 1..10000 and nonnegative offset")
        return limit, offset

    _page = validate_page

    def insert_record(self, conn, record_type, payload, actor, **fields):
        if set(fields) - RECORD_FIELDS:
            raise ValueError("Unknown tracking column")
        id = fields.pop("id", None) or uuid4()
        values = dict(id=id, record_type=record_type, entity_id=id, state="active", payload=payload, created_by=actor, updated_by=actor)
        values.update(fields)
        return self._insert(conn, "di_area_power_tracking_record", values)

    def update_record(self, conn, id, actor, *, expected_row_version=None, **fields):
        if not fields or set(fields) - RECORD_FIELDS or set(fields) & {"id", "record_type", "entity_id", "revision", "row_version", "created_by", "updated_by"}:
            raise ValueError("Invalid tracking update")
        assignments = [sql.SQL("{} = %s").format(sql.Identifier(key)) for key in fields]
        assignments.extend([
            sql.SQL("row_version = row_version + 1"),
            sql.SQL("updated_at = GREATEST(created_at, CURRENT_TIMESTAMP)"),
            sql.SQL("updated_by = %s"),
        ])
        params = [_value(key, value) for key, value in fields.items()] + [actor, id]
        query = sql.SQL("UPDATE {} SET {} WHERE id = %s").format(self.table("di_area_power_tracking_record"), sql.SQL(", ").join(assignments))
        if expected_row_version is not None:
            query += sql.SQL(" AND row_version = %s")
            params.append(expected_row_version)
        row = conn.execute(query + sql.SQL(" RETURNING *"), params).fetchone()
        if row is None:
            raise DomainError("Record changed or no longer exists; refresh before saving", "conflict", 409)
        return row

    def upload(self, conn, id, *, include_blob=False, lock=False):
        columns = sql.SQL("*") if include_blob else sql.SQL(", ").join(map(sql.Identifier, UPLOAD_METADATA))
        query = sql.SQL("SELECT {} FROM {} WHERE id = %s").format(columns, self.table("di_area_power_csv"))
        if lock:
            query += sql.SQL(" FOR UPDATE")
        row = conn.execute(query, (id,)).fetchone()
        if row is None:
            raise DomainError("Upload not found", "not_found", 404)
        return row

    def uploads_by_ids(self, conn, ids):
        if not ids:
            return []
        return conn.execute(
            sql.SQL("SELECT {} FROM {} WHERE id = ANY(%s)").format(
                sql.SQL(", ").join(map(sql.Identifier, UPLOAD_METADATA)),
                self.table("di_area_power_csv"),
            ),
            (list(ids),),
        ).fetchall()

    def uploads(self, conn, *, project_id=None, version_id=None, block_id=None, snapshot_id=None, state=None, limit=100, offset=0):
        limit, offset = self._page(limit, offset)
        condition, params = _where(dict(project_id=project_id, version_id=version_id, block_id=block_id, snapshot_id=snapshot_id, state=state))
        query = sql.SQL("SELECT {} FROM {} WHERE {} ORDER BY created_at DESC, id DESC LIMIT %s OFFSET %s").format(sql.SQL(", ").join(map(sql.Identifier, UPLOAD_METADATA)), self.table("di_area_power_csv"), condition)
        return conn.execute(query, params + [limit, offset]).fetchall()

    def insert_upload(self, conn, **fields):
        if set(fields) - UPLOAD_FIELDS:
            raise ValueError("Unknown upload column")
        return self._insert(conn, "di_area_power_csv", fields, upload=True)

    def _insert(self, conn, table, values, upload=False):
        query = sql.SQL("INSERT INTO {} ({}) VALUES ({}) RETURNING {}").format(
            self.table(table), sql.SQL(", ").join(map(sql.Identifier, values)),
            sql.SQL(", ").join(sql.Placeholder() for _ in values),
            sql.SQL(", ").join(map(sql.Identifier, UPLOAD_METADATA)) if upload else sql.SQL("*"),
        )
        return conn.execute(query, [_value(key, value) for key, value in values.items()]).fetchone()

    def enqueue(self, conn, job_kind, *, actor, parent_id=None, upload_id=None, payload=None, dedupe_key=None, previous_id=None, **scope_fields):
        if job_kind not in {"ingest", "compare", "extract", "judge", "mail"} or set(scope_fields) - SCOPE_FIELDS:
            raise ValueError("Invalid job contract")
        if (job_kind == "ingest" and upload_id is None) or (job_kind != "ingest" and parent_id is None):
            raise DomainError("The job requires a persistent subject")
        consumer = "oa_server" if job_kind == "mail" else "vwp_server"
        payload = payload or {}
        identity = dict(job_kind=job_kind, parent_id=parent_id, upload_id=upload_id, payload=payload, previous_id=previous_id, **scope_fields)
        key = dedupe_key or digest({**identity, **({"attempt": str(uuid4())} if previous_id else {})})
        def existing():
            row = conn.execute(sql.SQL("SELECT * FROM {} WHERE record_type = 'job' AND dedupe_key = %s FOR UPDATE").format(self.table("di_area_power_tracking_record")), (key,)).fetchone()
            if row is not None:
                for field, expected in identity.items():
                    if digest(row.get(field)) != digest(expected):
                        raise DomainError("Request key conflicts with different job inputs", "conflict", 409)
            return row
        row = existing()
        if row is not None:
            return row
        try:
            with conn.transaction():
                return self.insert_record(conn, "job", payload, actor, state="pending", job_kind=job_kind,
                                          consumer_server=consumer, parent_id=parent_id, upload_id=upload_id,
                                          previous_id=previous_id, dedupe_key=key, **scope_fields)
        except psycopg.errors.UniqueViolation:
            row = existing()
            if row is None:
                raise
            return row

    def claim_job(self, consumer_server, owner):
        if consumer_server not in {"vwp_server", "oa_server"} or not owner.strip():
            raise ValueError("Invalid worker identity")
        with self.connect() as conn:
            row = conn.execute(sql.SQL("SELECT * FROM {} WHERE record_type = 'job' AND consumer_server = %s AND state = 'pending' ORDER BY created_at, id FOR UPDATE SKIP LOCKED LIMIT 1").format(self.table("di_area_power_tracking_record")), (consumer_server,)).fetchone()
            if row is None:
                return None
            # Use DB clock with GREATEST guard to prevent host/DB NTP skew from tripping times_ck.
            updated = conn.execute(sql.SQL(
                "UPDATE {} SET state = 'running', claim_owner = %s, "
                "claimed_at = GREATEST(created_at, CURRENT_TIMESTAMP), "
                "started_at = GREATEST(created_at, CURRENT_TIMESTAMP), "
                "row_version = row_version + 1, "
                "updated_at = GREATEST(created_at, CURRENT_TIMESTAMP), "
                "updated_by = %s "
                "WHERE id = %s AND row_version = %s RETURNING *"
            ).format(self.table("di_area_power_tracking_record")),
                (owner, consumer_server, row["id"], row["row_version"]),
            ).fetchone()
            if updated is None:
                raise DomainError("Record changed or no longer exists; refresh before saving", "conflict", 409)
            return updated

    def finish_job(self, job_id, owner, *, error=None):
        with self.connect() as conn:
            row = self.record(conn, job_id, lock=True, kind="job")
            if row["state"] != "running" or row["claim_owner"] != owner:
                raise DomainError("Job claim is no longer owned by this worker", "conflict", 409)
            state = "failed" if error else "completed"
            updated = conn.execute(sql.SQL(
                "UPDATE {} SET state = %s, error_detail = %s, "
                "finished_at = GREATEST(COALESCE(started_at, created_at), CURRENT_TIMESTAMP), "
                "row_version = row_version + 1, "
                "updated_at = GREATEST(created_at, CURRENT_TIMESTAMP), "
                "updated_by = %s "
                "WHERE id = %s AND row_version = %s RETURNING *"
            ).format(self.table("di_area_power_tracking_record")),
                (state, _value("error_detail", error), row["consumer_server"], job_id, row["row_version"]),
            ).fetchone()
            if updated is None:
                raise DomainError("Record changed or no longer exists; refresh before saving", "conflict", 409)
            return updated

    def reclaim_stale_jobs(self, consumer_server, current_owner, *, stale_seconds=3600):
        """Return orphaned running jobs owned by dead worker instances back to pending after stale_seconds."""
        if consumer_server not in {"vwp_server", "oa_server"} or not current_owner.strip() or stale_seconds < 60:
            raise ValueError("Invalid stale job reclaim parameters")
        with self.connect() as conn:
            rows = conn.execute(sql.SQL(
                "UPDATE {} SET state = 'pending', claim_owner = NULL, claimed_at = NULL, started_at = NULL, "
                "row_version = row_version + 1, updated_at = GREATEST(created_at, CURRENT_TIMESTAMP), updated_by = %s "
                "WHERE record_type = 'job' AND consumer_server = %s AND state = 'running' "
                "AND (claim_owner IS NULL OR claim_owner <> %s) "
                "AND updated_at < CURRENT_TIMESTAMP - make_interval(secs => %s) "
                "RETURNING id, job_kind, parent_id"
            ).format(self.table("di_area_power_tracking_record")),
                (consumer_server, consumer_server, current_owner, int(stale_seconds)),
            ).fetchall()
            return rows

    @staticmethod
    def worker_heartbeat_key(consumer_server):
        if consumer_server not in {"vwp_server", "oa_server"}:
            raise ValueError("Invalid worker consumer")
        return digest({"worker_heartbeat": consumer_server})

    def touch_worker_heartbeat(self, consumer_server, owner, *, worker_state="idle", job_kind=None):
        if consumer_server not in {"vwp_server", "oa_server"} or not owner.strip():
            raise ValueError("Invalid worker identity")
        if worker_state not in {"idle", "busy"}:
            raise ValueError("Invalid worker state")
        key = self.worker_heartbeat_key(consumer_server)
        payload = {"consumer_server": consumer_server, "worker_state": worker_state,
                   "job_kind": job_kind, "owner_prefix": owner[:24]}
        row_id = uuid4()
        with self.connect() as conn:
            return conn.execute(sql.SQL(
                "INSERT INTO {} (id, record_type, entity_id, state, payload, created_by, updated_by, dedupe_key) "
                "VALUES (%s, 'worker_heartbeat', %s, %s, %s, %s, %s, %s) "
                "ON CONFLICT (record_type, dedupe_key) DO UPDATE SET "
                "state = EXCLUDED.state, payload = EXCLUDED.payload, updated_by = EXCLUDED.updated_by, "
                "updated_at = GREATEST({}.created_at, CURRENT_TIMESTAMP), "
                "row_version = {}.row_version + 1 "
                "RETURNING state, payload, updated_at"
            ).format(
                self.table("di_area_power_tracking_record"),
                self.table("di_area_power_tracking_record"),
                self.table("di_area_power_tracking_record"),
            ), (row_id, row_id, worker_state, Jsonb(payload, dumps=dumps), consumer_server, consumer_server, key)).fetchone()

    def worker_heartbeat(self, conn, consumer_server):
        key = self.worker_heartbeat_key(consumer_server)
        return conn.execute(sql.SQL(
            "SELECT state, payload, updated_at FROM {} WHERE record_type = 'worker_heartbeat' AND dedupe_key = %s LIMIT 1"
        ).format(self.table("di_area_power_tracking_record")), (key,)).fetchone()

    def check_schema(self):
        """Read-only readiness check. Never creates tables or leaks private identifiers."""
        with self.connect() as conn:
            if not 180000 <= conn.info.server_version < 190000:
                raise ConfigurationError("PostgreSQL 18 is required")
            rows = conn.execute("SELECT t.relname, a.attname FROM pg_class t JOIN pg_namespace n ON n.oid=t.relnamespace JOIN pg_attribute a ON a.attrelid=t.oid WHERE n.nspname=%s AND t.relname=ANY(%s) AND a.attnum>0 AND NOT a.attisdropped", (self.settings.db_schema, ["di_area_power_csv", "di_area_power_tracking_record"])).fetchall()
            installed = {}
            for row in rows:
                installed.setdefault(row["relname"], set()).add(row["attname"])
            if not (RECORD_FIELDS | {"created_at", "updated_at"}) <= installed.get("di_area_power_tracking_record", set()) or not (UPLOAD_FIELDS | {"created_at"}) <= installed.get("di_area_power_csv", set()):
                raise ConfigurationError("Required application tables or columns are not installed")
            constraints = conn.execute("SELECT t.relname AS table_name,c.contype,c.convalidated,f.relname AS referenced_table, ARRAY(SELECT a.attname FROM unnest(c.conkey) WITH ORDINALITY x(num,ord) JOIN pg_attribute a ON a.attrelid=c.conrelid AND a.attnum=x.num ORDER BY x.ord) AS columns, ARRAY(SELECT a.attname FROM unnest(c.confkey) WITH ORDINALITY x(num,ord) JOIN pg_attribute a ON a.attrelid=c.confrelid AND a.attnum=x.num ORDER BY x.ord) AS referenced_columns, nf.nspname AS referenced_schema FROM pg_constraint c JOIN pg_class t ON t.oid=c.conrelid JOIN pg_namespace n ON n.oid=t.relnamespace LEFT JOIN pg_class f ON f.oid=c.confrelid LEFT JOIN pg_namespace nf ON nf.oid=f.relnamespace WHERE n.nspname=%s AND t.relname=ANY(%s)", (self.settings.db_schema, ["di_area_power_csv", "di_area_power_tracking_record"])).fetchall()
            signatures = {(row["table_name"], row["contype"], tuple(row["columns"]), row["referenced_table"], tuple(row["referenced_columns"])) for row in constraints if row["convalidated"] and (row["contype"] != "f" or row["referenced_schema"] == self.settings.db_schema)}
            scope = ("id", "project_id", "version_id", "block_id", "snapshot_id", "condition_key")
            expected = {("di_area_power_csv", "p", ("id",), None, ()), ("di_area_power_tracking_record", "p", ("id",), None, ()), ("di_area_power_csv", "u", scope, None, ()), ("di_area_power_tracking_record", "u", ("record_type", "entity_id", "revision"), None, ()), ("di_area_power_tracking_record", "u", ("record_type", "dedupe_key"), None, ()), ("di_area_power_tracking_record", "f", ("parent_id",), "di_area_power_tracking_record", ("id",)), ("di_area_power_tracking_record", "f", ("previous_id",), "di_area_power_tracking_record", ("id",)), ("di_area_power_tracking_record", "f", ("upload_id",), "di_area_power_csv", ("id",)), ("di_area_power_tracking_record", "f", ("baseline_upload_id",), "di_area_power_csv", ("id",)), ("di_area_power_tracking_record", "f", ("upload_id", *scope[1:]), "di_area_power_csv", scope)}
            if not expected <= signatures:
                raise ConfigurationError("Required primary, unique or foreign keys are not installed and validated")
            indexes = conn.execute("SELECT i.indisunique,i.indisvalid,i.indisready,pg_get_expr(i.indpred,i.indrelid) AS predicate, ARRAY(SELECT a.attname FROM unnest(i.indkey::smallint[]) WITH ORDINALITY x(num,ord) JOIN pg_attribute a ON a.attrelid=i.indrelid AND a.attnum=x.num WHERE x.ord<=i.indnkeyatts ORDER BY x.ord) AS columns FROM pg_index i JOIN pg_class t ON t.oid=i.indrelid JOIN pg_namespace n ON n.oid=t.relnamespace WHERE n.nspname=%s AND t.relname='di_area_power_tracking_record'", (self.settings.db_schema,)).fetchall()
            selection_ready = any(row["indisunique"] and row["indisvalid"] and row["indisready"] and tuple(row["columns"]) == ("selection_scope", "snapshot_id", "condition_key") and re.sub(r"[\s()]", "", row["predicate"] or "").replace("::text", "") == "record_type='selection'" for row in indexes)
            if not selection_ready or sum(row["contype"] == "c" and row["convalidated"] for row in constraints) < 19:
                raise ConfigurationError("Required selection uniqueness or row validation constraints are missing")
