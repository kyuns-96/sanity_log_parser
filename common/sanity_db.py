"""PostgreSQL-only connections and directional queues; no DDL or local fallback."""
from __future__ import annotations

import atexit
from contextlib import contextmanager
import hashlib
import os
import select
import socket
import threading
import time
import uuid

from common.sanity_common import ReviewError, canonical_json
from common.sanity_config import load_environment, access_mode, database_privilege_mode, postgres_parameters

try:
    import psycopg2
    from psycopg2 import extensions as _pg2_ext, sql
    from psycopg2.extras import RealDictCursor, Json
    from common.sanity_postgres import connect
except ImportError:
    psycopg2 = None
    _pg2_ext = None
    connect = None

_DEFAULT_CONNECT = connect
_SANITY_POOL_LOCK = threading.Lock()
_SANITY_POOL: dict[tuple[str, bytes, int], list[tuple[object, float]]] = {}
_SANITY_POOL_MAX_IDLE = 8
_SANITY_POOL_MAX_AGE_SEC = 60.0


def _sanity_pool_enabled() -> bool:
    return (
        _DEFAULT_CONNECT is not None
        and connect is _DEFAULT_CONNECT
        and os.environ.get("SANITY_DB_POOL", "1").strip().lower() not in ("0", "false", "off", "no")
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


def _sanity_conn_idle(conn) -> bool:
    if conn is None or conn.closed:
        return False
    if conn.autocommit is not True or getattr(conn, "_transaction_depth", 0) != 0:
        return False
    if _pg2_ext is not None and conn.get_transaction_status() != _pg2_ext.TRANSACTION_STATUS_IDLE:
        return False
    return not _socket_looks_dead(conn)


def _checkout_sanity_conn(pool_key: tuple[str, bytes, int]):
    if not _sanity_pool_enabled():
        return None
    now = time.monotonic()
    stale = []
    chosen = None
    with _SANITY_POOL_LOCK:
        bucket = _SANITY_POOL.get(pool_key)
        if bucket:
            while bucket:
                conn, returned_at = bucket.pop()
                if (now - returned_at) <= _SANITY_POOL_MAX_AGE_SEC and _sanity_conn_idle(conn):
                    chosen = conn
                    break
                stale.append(conn)
            if not bucket:
                _SANITY_POOL.pop(pool_key, None)
    for c in stale:
        try:
            c.close()
        except Exception:
            pass
    return chosen


def _checkin_sanity_conn(pool_key: tuple[str, bytes, int], conn) -> None:
    if conn is None or conn.closed:
        return
    if not _sanity_pool_enabled() or not _sanity_conn_idle(conn):
        try:
            conn.close()
        except Exception:
            pass
        return
    now = time.monotonic()
    dropped = None
    with _SANITY_POOL_LOCK:
        if len(_SANITY_POOL) > 16 and pool_key not in _SANITY_POOL:
            old_key = next(iter(_SANITY_POOL))
            for oc, _ in _SANITY_POOL.pop(old_key, []):
                try:
                    oc.close()
                except Exception:
                    pass
        bucket = _SANITY_POOL.setdefault(pool_key, [])
        if len(bucket) >= _SANITY_POOL_MAX_IDLE:
            dropped = bucket.pop(0)[0]
        bucket.append((conn, now))
    if dropped is not None:
        try:
            dropped.close()
        except Exception:
            pass


def _close_sanity_pool() -> None:
    with _SANITY_POOL_LOCK:
        buckets = list(_SANITY_POOL.values())
        _SANITY_POOL.clear()
    for bucket in buckets:
        for conn, _ in bucket:
            try:
                conn.close()
            except Exception:
                pass


atexit.register(_close_sanity_pool)

TABLES = {"vwp": "sanity_vwp_data", "oa": "sanity_oa_data",
          "vwp_to_oa": "sanity_vwp_to_oa", "oa_to_vwp": "sanity_oa_to_vwp"}
MAX_BYTES = 64 * 1024 * 1024


def json_value(value):
    canonical_json(value)
    return Json(value, dumps=lambda obj: canonical_json(obj).decode("utf-8"))


def stable_uuid(*parts):
    return uuid.uuid5(uuid.NAMESPACE_URL, "sanity-reviewer/" + canonical_json(parts).decode())


def uuid_value(value, label="request_id"):
    try:
        return uuid.UUID(str(value))
    except (ValueError, TypeError, AttributeError) as exc:
        raise ReviewError("INVALID_ID", f"{label} must be a UUID") from exc


def lock_key(value):
    return int.from_bytes(hashlib.sha256(str(value).encode()).digest()[:8], "big", signed=True)


def table_unique_indexes(executor, schema: str, table_names: list[str] | tuple[str, ...]):
    """Stateless pg_catalog lookup of valid immediate non-expression UNIQUE indexes."""
    return executor.execute(
        "SELECT t.relname AS table_name, pg_get_expr(i.indpred,i.indrelid) AS predicate, "
        "ARRAY(SELECT a.attname::text FROM unnest(i.indkey) WITH ORDINALITY AS k(attnum,position) "
        "JOIN pg_attribute a ON a.attrelid=i.indrelid AND a.attnum=k.attnum "
        "WHERE k.position<=i.indnkeyatts ORDER BY k.position) AS key_columns "
        "FROM pg_index i JOIN pg_class t ON t.oid=i.indrelid "
        "JOIN pg_namespace n ON n.oid=t.relnamespace "
        "WHERE n.nspname=%s AND t.relname=ANY(%s) AND i.indisvalid AND i.indisready "
        "AND i.indislive AND i.indisunique AND i.indimmediate AND i.indexprs IS NULL",
        (schema, list(table_names)),
    ).fetchall()


def validated_table_constraints(
    executor,
    schema: str,
    constraint_names: list[str] | tuple[str, ...],
    *,
    table_name: str | None = None,
    check_only: bool = False,
) -> set[tuple[str, str]]:
    """Stateless pg_catalog lookup of validated table constraints."""
    query = (
        "SELECT t.relname,c.conname FROM pg_constraint c JOIN pg_class t ON t.oid=c.conrelid "
        "JOIN pg_namespace n ON n.oid=t.relnamespace WHERE n.nspname=%s AND c.convalidated "
        "AND c.conname=ANY(%s)"
    )
    params: list = [schema, list(constraint_names)]
    if table_name is not None:
        query += " AND t.relname=%s"
        params.append(table_name)
    if check_only:
        query += " AND c.contype='c' AND NOT c.connoinherit"
    rows = executor.execute(query, tuple(params)).fetchall()
    return {(row["relname"], row["conname"]) if isinstance(row, dict) else tuple(row) for row in rows}


def bytea_column_storage(executor, schema: str, table_name: str, column_name: str):
    """Stateless pg_attribute check for an external-storage bytea column."""
    return executor.execute(
        "SELECT a.atttypid='bytea'::regtype AS bytes_type,a.attstorage "
        "FROM pg_attribute a JOIN pg_class t ON t.oid=a.attrelid "
        "JOIN pg_namespace n ON n.oid=t.relnamespace WHERE n.nspname=%s "
        "AND t.relname=%s AND a.attname=%s AND a.attnum>0 AND NOT a.attisdropped",
        (schema, table_name, column_name),
    ).fetchone()


class Database:
    def __init__(self, side):
        if side not in ("vwp", "oa"):
            raise ReviewError("DATABASE_CONFIG", "Unknown application side")
        settings = load_environment()
        if access_mode(settings) == "dbaas_http":
            # A stateless /query endpoint is not a PostgreSQL connection/session.
            # Do not silently weaken locks, atomic commits or role checks, or fall back to a DSN.
            raise ReviewError("DBAAS_SQL_CONTRACT_REQUIRED",
                "DBaaS HTTP access is configured separately; bridge storage needs the query and transaction contract")
        self.privilege_mode = database_privilege_mode(settings)
        if psycopg2 is None:
            raise ReviewError("DATABASE_DRIVER_MISSING", "Install requirements.txt in the application environment")
        params = postgres_parameters(settings, side)
        schema = settings.get("SANITY_DB_SCHEMA", "public")
        if not schema or len(schema.encode()) > 63 or "\x00" in schema:
            raise ReviewError("DATABASE_CONFIG", "Invalid database schema")
        self.side, self.schema = side, schema
        self.tables = {key: sql.Identifier(schema, name) for key, name in TABLES.items()}
        self.conn = None
        self._conn_tainted = False
        self._checked_oa_unique_indexes = None
        param_sig = hashlib.sha256(repr(sorted((k, str(v)) for k, v in params.items())).encode("utf-8")).digest()
        self._pool_key = (side, param_sig, os.getpid())
        try:
            reused = _checkout_sanity_conn(self._pool_key)
            if reused is not None:
                self.conn = reused
                try:
                    self._check_contract()
                    return
                except (psycopg2.OperationalError, psycopg2.InterfaceError):
                    self._conn_tainted = True
                    self.close()
                    self._conn_tainted = False
            self.conn = connect(**params, autocommit=True, cursor_factory=RealDictCursor, connect_timeout=10,
                                application_name=f"sanity-{side}-bridge")
            self.conn.execute(
                "SET statement_timeout = '60s'; SET lock_timeout = '5s'; SET idle_in_transaction_session_timeout = '60s'"
            )
            self._check_contract()
        except ReviewError:
            self.close()
            raise
        except psycopg2.Error:
            self._conn_tainted = True
            self.close()
            raise ReviewError("DATABASE_UNAVAILABLE", "Cannot open a compatible PostgreSQL connection") from None

    def _check_contract(self):
        other_side = "oa" if self.side == "vwp" else "vwp"
        table_list = list(TABLES.values())
        snap = self.conn.execute(
            "WITH role_info AS ("
            "  SELECT r.rolsuper, r.rolcreaterole, r.rolbypassrls, "
            "  EXISTS (SELECT 1 FROM pg_roles er WHERE (er.rolsuper OR er.rolcreaterole OR er.rolbypassrls) "
            "    AND pg_has_role(current_user, er.oid, 'MEMBER')) AS elevated, "
            "  has_schema_privilege(current_user, %s, 'CREATE') AS schema_create, "
            "  CASE WHEN %s = 'restricted' THEN pg_has_role(current_user, %s, 'MEMBER') ELSE FALSE END AS own_role, "
            "  CASE WHEN %s = 'restricted' THEN pg_has_role(current_user, %s, 'MEMBER') ELSE FALSE END AS other_role, "
            "  CASE WHEN %s <> 'restricted' THEN EXISTS (SELECT 1 FROM pg_namespace WHERE nspname='public' "
            "    AND has_schema_privilege(current_user, oid, 'CREATE')) ELSE FALSE END AS public_create "
            "  FROM pg_roles r WHERE r.rolname = current_user"
            "), tbls AS ("
            "  SELECT c.oid::bigint AS oid, c.relname, "
            "  pg_has_role(current_user, c.relowner, 'MEMBER') AS owns, "
            "  has_table_privilege(current_user, c.oid, 'SELECT') AS can_select, "
            "  has_table_privilege(current_user, c.oid, 'DELETE') AS can_delete, "
            "  has_table_privilege(current_user, c.oid, 'TRUNCATE') AS can_truncate, "
            "  has_table_privilege(current_user, c.oid, 'REFERENCES') AS can_reference, "
            "  has_table_privilege(current_user, c.oid, 'TRIGGER') AS can_trigger "
            "  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace "
            "  WHERE n.nspname = %s AND c.relname = ANY(%s) AND c.relkind = 'r'"
            "), cols AS ("
            "  SELECT a.attrelid::bigint AS attrelid, a.attname, "
            "  has_column_privilege(current_user, a.attrelid, a.attnum, 'SELECT') AS r, "
            "  has_column_privilege(current_user, a.attrelid, a.attnum, 'INSERT') AS i, "
            "  has_column_privilege(current_user, a.attrelid, a.attnum, 'UPDATE') AS u "
            "  FROM pg_attribute a JOIN tbls t ON t.oid = a.attrelid "
            "  WHERE a.attnum > 0 AND NOT a.attisdropped"
            "), idxs AS ("
            "  SELECT t.relname AS table_name, pg_get_expr(i.indpred, i.indrelid) AS predicate, "
            "  ARRAY(SELECT a.attname::text FROM unnest(i.indkey) WITH ORDINALITY AS k(attnum, position) "
            "    JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum "
            "    WHERE k.position <= i.indnkeyatts ORDER BY k.position) AS key_columns "
            "  FROM pg_index i JOIN tbls t ON t.oid = i.indrelid "
            "  WHERE i.indisvalid AND i.indisready AND i.indislive "
            "    AND i.indisunique AND i.indimmediate AND i.indexprs IS NULL"
            ") "
            "SELECT "
            "(SELECT row_to_json(role_info) FROM role_info) AS role_info, "
            "COALESCE((SELECT json_agg(row_to_json(tbls)) FROM tbls), '[]'::json) AS tbls, "
            "COALESCE((SELECT json_agg(row_to_json(cols)) FROM cols), '[]'::json) AS cols, "
            "COALESCE((SELECT json_agg(row_to_json(idxs)) FROM idxs), '[]'::json) AS idxs",
            (
                self.schema,
                self.privilege_mode, f"sanity_{self.side}_app",
                self.privilege_mode, f"sanity_{other_side}_app",
                self.privilege_mode,
                self.schema, table_list,
            ),
        ).fetchone()
        info = snap["role_info"]
        if info["rolsuper"] or info["rolcreaterole"] or info["rolbypassrls"]:
            raise ReviewError("DATABASE_PRIVILEGES", "Use a restricted application login, not an administrator")
        if info["elevated"]:
            raise ReviewError("DATABASE_PRIVILEGES", "Application login must not inherit or switch to an elevated role")
        if info["schema_create"]:
            raise ReviewError("DATABASE_PRIVILEGES", "Application login must not create objects in the application schema")
        if self.privilege_mode == "restricted":
            if not info["own_role"] or info["other_role"]:
                raise ReviewError("DATABASE_PRIVILEGES", "Application login must inherit only its own bridge role")
        elif info["public_create"]:
            raise ReviewError("DATABASE_PRIVILEGES", "Single-account login must not create objects in the public schema")

        rows = snap["tbls"] or []
        if len(rows) != 4:
            raise ReviewError("DATABASE_SCHEMA", "Install all four tables before running the application")

        cols_by_oid: dict = {}
        for col in snap["cols"] or []:
            cols_by_oid.setdefault(col["attrelid"], []).append(col)

        for row in rows:
            if row["owns"]:
                raise ReviewError("DATABASE_PRIVILEGES", "Application login must not own the tables")
            self._check_table_acl_from_rows(row, cols_by_oid.get(row["oid"], []))
        if self.privilege_mode == "restricted":
            other_row = next(r for r in rows if r["relname"] == TABLES[other_side])
            if other_row["can_select"]:
                raise ReviewError("DATABASE_PRIVILEGES", "Private tables must be isolated between environments")
        idxs = snap["idxs"] or []
        self._check_indexes(idxs)
        self._checked_oa_unique_indexes = [r for r in idxs if r["table_name"] == TABLES["oa"]]

    def _check_indexes(self, indexes=None):
        """Accept existing object names only when the required index definitions match."""
        definitions = [
            ("vwp_to_oa", ("bundle_id",), "message_type", "ANALYSIS_BUNDLE"),
            ("vwp_to_oa", ("correlation_id",), "message_type", "EVIDENCE_RESPONSE"),
            ("oa", ("bundle_id",), "record_type", "RECEIVED_BUNDLE"),
            ("oa", ("bundle_id", "review_unit_id"), "record_type", "REVIEW_UNIT"),
            ("oa", ("bundle_id", "review_revision"), "record_type", "REVIEW_EVENT"),
            ("oa", ("bundle_id", "review_revision"), "record_type", "REPORT"),
            ("oa", ("bundle_id", "review_unit_id", "classification_revision"), "record_type", "CLUSTER_EVENT"),
            ("vwp_to_oa", ("correlation_id",), "message_type", "CLUSTER_RESULT"),
        ]
        # PostgreSQL's deparsed expressions for the VARCHAR predicates in db/002_indexes.sql.
        # Exact comparison deliberately rejects unrecognized predicates instead of guessing equivalence.
        required = {(TABLES[table], columns, f"(({field})::text = '{value}'::text)")
                    for table, columns, field, value in definitions}
        required.add((TABLES["oa"], ("request_id",), "(request_id IS NOT NULL)"))
        required.add((TABLES["oa"], ("bundle_id", "review_unit_id", "record_type", "entity_key"), "(entity_key IS NOT NULL)"))
        if indexes is None:
            indexes = table_unique_indexes(self.conn, self.schema, list(TABLES.values()))
        actual = {(row["table_name"], tuple(row["key_columns"]), row["predicate"]) for row in indexes}
        if not required <= actual:
            raise ReviewError("DATABASE_SCHEMA", "Required UNIQUE indexes must match db/002_indexes.sql and db/004_clustering.sql")

    def _check_table_acl_from_rows(self, table_row, columns):
        """Check effective column rights too: table-level checks miss direct login grants."""
        name = table_row["relname"]
        all_columns = {row["attname"] for row in columns}
        controls = {"status", "error_message", "attempt_count", "next_attempt_at", "lease_token",
                    "lease_owner", "lease_expires_at", "completed_at", "updated_at"}
        if self.privilege_mode == "single_account":
            # The shared login has no DB-enforced side or queue-column isolation.
            # Still require every effective column right instead of bypassing ACL checks.
            reads = inserts = updates = all_columns
        elif name == TABLES[self.side]:
            reads = inserts = all_columns
            updates = {"state", "status", "version", "updated_at"}
        elif name in (TABLES["vwp"], TABLES["oa"]):
            reads = inserts = updates = set()
        else:
            reads = all_columns
            outgoing = name == TABLES["vwp_to_oa" if self.side == "vwp" else "oa_to_vwp"]
            inserts = ({"message_id", "message_type", "payload", "project", "run_id", "bundle_id"}
                       | ({"correlation_id", "payload_gzip", "payload_sha256", "uncompressed_bytes"}
                          if self.side == "vwp" else {"expires_at"})) if outgoing else set()
            updates = set() if outgoing else controls
        for right, expected in (("r", reads), ("i", inserts), ("u", updates)):
            if {row["attname"] for row in columns if row[right]} != expected:
                raise ReviewError("DATABASE_PRIVILEGES", "Effective table/column rights differ from the bridge contract")
        if (table_row["can_truncate"] or table_row["can_reference"] or table_row["can_trigger"]
                or (self.privilege_mode == "restricted" and table_row["can_delete"])):
            raise ReviewError("DATABASE_PRIVILEGES", "Destructive or DDL-related table rights are not allowed")

    def execute(self, query, params=None):
        return self.conn.execute(sql.SQL(query).format(**self.tables), params)

    def executemany(self, query, rows):
        with self.conn.cursor() as cur:
            cur.executemany(sql.SQL(query).format(**self.tables), rows)

    @contextmanager
    def transaction(self, readonly=False):
        with self.conn.transaction():
            if readonly:
                self.conn.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
            yield self

    def close(self):
        conn = self.conn
        if conn is not None:
            self.conn = None
            if self._conn_tainted:
                try:
                    conn.close()
                except Exception:
                    pass
            else:
                _checkin_sanity_conn(self._pool_key, conn)

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, tb):
        if exc is not None and isinstance(exc, psycopg2.Error):
            self._conn_tainted = True
        self.close()
        if exc is not None and isinstance(exc, psycopg2.Error):
            # Do not print driver errors: they can include row contents, hosts or credentials.
            raise ReviewError("DATABASE_ERROR", "PostgreSQL operation failed; no local fallback was used") from exc


class Queue:
    def __init__(self, db, direction):
        if direction not in ("vwp_to_oa", "oa_to_vwp"):
            raise ReviewError("DATABASE_CONFIG", "Invalid queue direction")
        self.db, self.direction = db, direction
        self.table = "{" + direction + "}"

    def get(self, message_id):
        return self.db.execute(f"SELECT * FROM {self.table} WHERE message_id=%s", (message_id,)).fetchone()

    def enqueue(self, message):
        allowed = {"message_id", "message_type", "payload", "project", "run_id", "bundle_id"}
        allowed |= ({"correlation_id", "payload_gzip", "payload_sha256", "uncompressed_bytes"}
                    if self.direction == "vwp_to_oa" else {"expires_at"})
        if not set(message) <= allowed:
            raise ReviewError("INVALID_MESSAGE", "Sender cannot set delivery state")
        keys = list(message)
        values = [json_value(message[k]) if k == "payload" else message[k] for k in keys]
        # Column names come from the fixed allowlist, never caller SQL.
        self.db.execute(f"INSERT INTO {self.table} ({','.join(keys)}) VALUES ({','.join(['%s']*len(keys))}) "
                        "ON CONFLICT DO NOTHING", values)
        existing = self.get(message["message_id"])
        if existing is None or any(existing[key] != value for key, value in message.items()):
            raise ReviewError("MESSAGE_CONFLICT", "Existing message ID or logical key has different content")
        return existing

    def claim(self, message_types, message_id=None, lease_seconds=300):
        if not 1 <= lease_seconds <= 3600:
            raise ReviewError("INVALID_LEASE", "Lease must be between 1 and 3600 seconds")
        token = uuid.uuid4()
        gate = ''
        if self.direction == 'vwp_to_oa':
            # Shared outbox bodies are staged before publication. Only the
            # final COMMIT, written after preflight, releases these source parts.
            gate = ("AND (NOT (q.payload ? '__source_commit_gate__') OR EXISTS "
                    "(SELECT 1 FROM {vwp_to_oa} c WHERE c.message_type='SOURCE_COMMIT' "
                    "AND c.correlation_id=q.correlation_id AND c.project=q.project "
                    "AND c.payload=q.payload-'__source_commit_gate__')) ")
        with self.db.transaction():
            row = self.db.execute(f"SELECT q.message_id FROM {self.table} q WHERE q.message_type=ANY(%s) "
                "AND (%s::varchar IS NULL OR q.message_id=%s) AND "
                "((q.status IN ('READY','RETRY') AND q.next_attempt_at<=clock_timestamp()) "
                "OR (q.status='PROCESSING' AND q.lease_expires_at<=clock_timestamp())) " + gate +
                "ORDER BY q.next_attempt_at,q.message_id FOR UPDATE OF q SKIP LOCKED LIMIT 1",
                (list(message_types), message_id, message_id)).fetchone()
            if row is None:
                return None
            self.db.execute(f"UPDATE {self.table} SET status='PROCESSING',attempt_count=attempt_count+1,"
                "lease_token=%s,lease_owner=%s,lease_expires_at=clock_timestamp()+(%s * interval '1 second'),"
                "completed_at=NULL,error_message=NULL,updated_at=clock_timestamp() WHERE message_id=%s",
                (token, self.db.side + "-" + token.hex[:16], lease_seconds, row["message_id"]))
        return self.get(row["message_id"])

    def finish(self, message, status="RECEIVED", error_code=None):
        if status not in ("RECEIVED", "REJECTED", "RETRY"):
            raise ReviewError("INVALID_STATE", "Invalid delivery completion")
        row = self.db.execute(f"UPDATE {self.table} SET status=%s,error_message=%s,"
            "completed_at=CASE WHEN %s='RETRY' THEN NULL ELSE clock_timestamp() END,"
            "next_attempt_at=clock_timestamp()+interval '10 seconds',"
            "lease_token=NULL,lease_owner=NULL,lease_expires_at=NULL,updated_at=clock_timestamp() "
            "WHERE message_id=%s AND status='PROCESSING' AND lease_token=%s AND lease_expires_at>clock_timestamp() "
            "RETURNING message_id", (status, error_code, status, message["message_id"], message["lease_token"])).fetchone()
        if row is None:
            raise ReviewError("LEASE_LOST", "Message lease expired or was reclaimed; completion was rolled back")

    def renew(self, message, lease_seconds=300):
        if type(lease_seconds) is not int or not 1 <= lease_seconds <= 3600:
            raise ReviewError("INVALID_LEASE", "Invalid heartbeat lease")
        row = self.db.execute(f"UPDATE {self.table} SET lease_expires_at=clock_timestamp()+(%s*interval '1 second'),"
            "updated_at=clock_timestamp() WHERE message_id=%s AND status='PROCESSING' AND lease_token=%s "
            "AND lease_expires_at>clock_timestamp() RETURNING message_id",
            (lease_seconds, message["message_id"], message["lease_token"])).fetchone()
        if row is None:
            raise ReviewError("LEASE_LOST", "Expired workers cannot renew a lease")


def main(argv=None):
    import argparse
    import sys
    parser = argparse.ArgumentParser(description="Check PostgreSQL connectivity, installed schema and bridge permissions (read-only)")
    parser.add_argument("command", choices=("check",))
    parser.add_argument("--side", choices=("vwp", "oa"), required=True)
    args = parser.parse_args(argv)
    try:
        with Database(args.side) as db:
            privilege_mode = db.privilege_mode
    except ReviewError as exc:
        print(f"code={exc.code}", file=sys.stderr)
        return 2
    isolation = "not_enforced" if privilege_mode == "single_account" else "enforced"
    print(f"status=CONNECTED backend=POSTGRESQL driver=psycopg2 side={args.side} checks=schema,permissions "
          f"privilege_mode={privilege_mode} db_isolation={isolation}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
