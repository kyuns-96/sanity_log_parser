"""OA Circuit Pack Loader (Zero-DDL `di_design_artifact` + LRU Cache) and Cone/Search Service."""
from __future__ import annotations

import base64
from collections import OrderedDict
from contextlib import contextmanager
from dataclasses import dataclass
from hashlib import sha256
import logging
import os
from pathlib import Path
import tempfile
import threading
import time
from typing import Any, Iterator, Literal
import weakref

from psycopg import sql
from pydantic import BaseModel, ConfigDict, Field

from common.area_power.db import design_artifact_table_exists
from common.circuit import (
    NetlistGraph,
    NetlistPackIndex,
    SdcIndex,
    SdcPackIndex,
    decode_netlist_graph,
    decode_netlist_index,
    decode_sdc_data,
    decode_sdc_index,
    extract_cone,
)
from common.floorplan._rust_accel import get_rust_accel
from common.floorplan.temp_artifact_fallback import should_write_temp_fallback
from common.circuit.storage_keys import CAS_SENTINEL, NETLIST_INDEX_VIEW, SDC_INDEX_VIEW, cas_view_name
from common.floorplan.cas_delta import is_cas_delta_bytes, resolve_cas_artifact_bytes, resolve_cas_artifacts_batch

logger = logging.getLogger(__name__)

_CACHE_LOCK = threading.Lock()
_CIRCUIT_CACHE: OrderedDict[tuple[str, str, str, str, str], "CircuitBundle"] = OrderedDict()
_SHARED_GRAPHS: "weakref.WeakValueDictionary[tuple[str, str, str], NetlistGraph]" = weakref.WeakValueDictionary()
_INFLIGHT_LOADS: dict[tuple[str, str, str, str, str], threading.Event] = {}
_NETLIST_INFLIGHT: dict[tuple[str, str, str], threading.Event] = {}
_WARNED_NO_RUST = False
_MAX_CACHE_ENTRIES = 8
_CIRCUIT_CACHE_MAX_RAM_BYTES = (
    max(128, min(16384, int(os.environ.get("DESIGN_ATLAS_CIRCUIT_CACHE_MAX_RAM_MIB", "1024") or "1024")))
    * 1024
    * 1024
)
_DISK_CACHE_MAX_FILES = max(2, int(os.environ.get("DESIGN_ATLAS_CIRCUIT_CACHE_MAX_FILES", "6") or "6"))
_DISK_CACHE_MAX_BYTES = max(
    256 * 1024 * 1024,
    int(float(os.environ.get("DESIGN_ATLAS_CIRCUIT_CACHE_MAX_GB", "4.0") or "4.0") * 1024 * 1024 * 1024),
)


def _maybe_trim_allocator() -> None:
    rs_mod = get_rust_accel()
    if rs_mod is not None and hasattr(rs_mod, "malloc_trim_rs"):
        try:
            rs_mod.malloc_trim_rs()
        except Exception:
            pass


def _disk_cache_dir() -> Path | None:
    if os.environ.get("DESIGN_ATLAS_CIRCUIT_CACHE_DISABLE", "").strip().lower() in ("1", "true", "yes"):
        return None
    custom = os.environ.get("DESIGN_ATLAS_CIRCUIT_CACHE_DIR", "").strip()
    if custom:
        return Path(custom)
    return Path(tempfile.gettempdir()) / "design_atlas_circuit_cache"


def _snapshot_path_for(project_id: str, block_id: str, nl_sha: str) -> Path | None:
    cdir = _disk_cache_dir()
    if cdir is None or not nl_sha:
        return None
    scope_h = sha256(f"{project_id}|{block_id}|{nl_sha}".encode("utf-8")).hexdigest()[:24]
    return cdir / f"ngsc_{scope_h}_{nl_sha[:16]}.ngsc"


def _active_snapshot_paths_locked() -> set[Path]:
    keep: set[Path] = set()
    for b in _CIRCUIT_CACHE.values():
        if b.netlist_sha256:
            sp = _snapshot_path_for(b.project_id, b.block_id, b.netlist_sha256)
            if sp is not None:
                keep.add(sp)
    return keep


def _prune_disk_snapshots(cdir: Path, keep_paths: set[Path] | None = None) -> None:
    try:
        snaps: list[tuple[float, int, Path]] = []
        for p in cdir.glob("ngsc_*.ngsc"):
            try:
                st = p.stat()
                snaps.append((st.st_mtime, st.st_size, p))
            except OSError:
                continue
        snaps.sort(key=lambda item: item[0], reverse=True)
        kept = 0
        total_bytes = 0
        for _mtime, sz, p in snaps:
            if keep_paths and p in keep_paths:
                kept += 1
                total_bytes += sz
                continue
            if kept < _DISK_CACHE_MAX_FILES and total_bytes + sz <= _DISK_CACHE_MAX_BYTES:
                kept += 1
                total_bytes += sz
            else:
                try:
                    p.unlink(missing_ok=True)
                    p.with_suffix(".meta.json").unlink(missing_ok=True)
                except OSError:
                    pass
    except Exception:
        pass


def _find_cached_netlist_graph_locked(project_id: str, block_id: str, nl_sha: str) -> NetlistGraph | None:
    if not nl_sha:
        return None
    shared = _SHARED_GRAPHS.get((project_id, block_id, nl_sha))
    if shared is not None:
        return shared
    for b in reversed(_CIRCUIT_CACHE.values()):
        if b.project_id == project_id and b.block_id == block_id and b.netlist_sha256 == nl_sha and b.netlist_graph is not None:
            return b.netlist_graph
    return None


def _total_cached_graph_bytes_locked() -> int:
    seen: set[int] = set()
    total = 0
    for b in _CIRCUIT_CACHE.values():
        g = b.netlist_graph
        if g is not None:
            gid = id(g)
            if gid not in seen:
                seen.add(gid)
                total += g.estimated_memory_bytes()
    return total


def _materialize_mmap_snapshot(
    graph: NetlistGraph,
    snap_path: Path,
    summary: Any,
) -> NetlistGraph:
    """Persist a cold-decoded `Owned` Rust graph to `NGSC0002` and immediately re-open as zero-copy `Mmap`.

    Drops private heap RSS for a 2.5M-cell graph from ~700+ MB down to ~15-30 MB and enables OS page
    sharing across `OA_WEB_WORKERS`. Falls back cleanly to the in-memory `Owned` graph on any I/O error.
    """
    if graph._rs is None or not hasattr(graph._rs, "save_snapshot_rs") or graph.is_mmap_backed():
        return graph
    t0 = time.perf_counter()
    try:
        written = graph.save_disk_snapshot(snap_path)
        mmap_graph = NetlistGraph.load_disk_snapshot(snap_path, summary=summary)
        if mmap_graph is not None:
            with _CACHE_LOCK:
                keep_paths = _active_snapshot_paths_locked()
            keep_paths.add(snap_path)
            _prune_disk_snapshots(snap_path.parent, keep_paths=keep_paths)
            logger.info(
                "[circuit] promoted NGSC0002 mmap snapshot path=%s bytes=%d private_bytes=%d elapsed_ms=%.1f",
                snap_path.name,
                written,
                mmap_graph.estimated_memory_bytes(),
                (time.perf_counter() - t0) * 1000.0,
            )
            return mmap_graph
    except Exception as exc:
        logger.debug("[circuit] skipped NGSC0002 mmap promotion %s: %s", snap_path.name, exc)
    return graph


@dataclass
class CircuitBundle:
    project_id: str
    block_id: str
    version_id: str
    netlist_graph: NetlistGraph | None
    netlist_index: NetlistPackIndex | None
    sdc_index: SdcIndex | None
    sdc_pack_index: SdcPackIndex | None
    available_modes: list[str]
    netlist_sha256: str = ""
    sdc_sha256: str = ""


class CircuitConeRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    target: str | None = Field(default=None, max_length=500)
    targets: list[str] = Field(default_factory=list, max_length=64)
    group_id: str | None = Field(default=None, max_length=200)
    gca_rule: str | None = Field(default=None, max_length=200)
    mode_name: str = Field(default="", max_length=80)
    direction: Literal["auto", "fanin", "fanout", "both"] = "auto"
    fanin_depth: int | None = Field(default=None, ge=0, le=24)
    fanout_depth: int | None = Field(default=None, ge=0, le=12)
    max_nodes: int = Field(default=80, ge=12, le=220)
    collapse_buffers: bool = True
    expand_node_id: str | None = Field(default=None, max_length=120)
    expand_direction: Literal["fanin", "fanout", "both"] = "fanin"
    existing_node_ids: list[str] = Field(default_factory=list, max_length=220)
    pin_filter: str | None = Field(default=None, max_length=120)
    include_status: bool = False


def _build_single_db_dsn() -> tuple[str, str] | None:
    """Build a psycopg3 conninfo string from `SANITY_DB_*` for single-DB deployments."""
    try:
        from psycopg.conninfo import make_conninfo
        from common.sanity_config import load_environment, postgres_parameters

        env = load_environment()
        params = postgres_parameters(env, "oa")
        schema = str(env.get("SANITY_DB_SCHEMA") or "public").strip() or "public"
        dsn = make_conninfo(**{k: v for k, v in params.items() if v is not None})
        return dsn, schema
    except Exception:
        return None


@contextmanager
def open_circuit_db_connection(host_db: Any = None) -> Iterator[tuple[Any, str] | tuple[None, None]]:
    """Open a pooled psycopg3 read connection to the DB schema hosting `di_design_artifact`.

    Prefers `AREA_POWER_DB_DSN` if configured (matching Floorplan/Area-Power storage),
    falling back to a pooled psycopg3 connection built from `SANITY_DB_*` (holding NO
    RBAC advisory lock) for single-DB deployments. Only uses `host_db.conn` when it is
    already a psycopg3 connection.
    """
    adb = None
    schema = ""
    try:
        from common.area_power.config import Settings
        from common.area_power.db import Database as AreaDatabase

        settings = Settings.from_env()
        adb = AreaDatabase(settings)
        schema = settings.db_schema
    except Exception:
        adb = None

    if adb is not None:
        with adb.connect() as conn:
            yield conn, schema
        return

    # Single-DB mode: open a pooled psycopg3 connection from SANITY_DB_* (no psycopg2/psycopg3 mismatch).
    fallback = _build_single_db_dsn()
    if fallback is not None:
        fb_dsn, fb_schema = fallback
        try:
            from common.area_power.config import Settings
            from common.area_power.db import Database as AreaDatabase

            adb = AreaDatabase(Settings(database_url=fb_dsn, db_schema=fb_schema))
            schema = fb_schema
        except Exception:
            adb = None
        if adb is not None:
            with adb.connect() as conn:
                yield conn, schema
            return

    if host_db is not None and getattr(host_db, "conn", None) is not None:
        host_conn = host_db.conn
        if type(host_conn).__module__.startswith("psycopg."):
            yield host_conn, getattr(host_db, "schema", None) or "public"
            return

    yield None, None


def _decode_bytes(val: Any) -> bytes:
    if isinstance(val, memoryview):
        return bytes(val)
    if isinstance(val, (bytes, bytearray)):
        return bytes(val)
    if isinstance(val, str):
        return base64.b64decode(val)
    return b""


def _fetch_latest_index_meta(
    conn: Any,
    schema: str,
    *,
    project_id: str,
    block_id: str,
    version_id: str,
    net_ver: str | None = None,
    revision: str | None = None,
    layout: str | None = None,
) -> tuple[dict[str, Any] | None, list[dict[str, Any]], bool]:
    """Metadata-only index probe (NEVER reads `artifact_bytes` / CAS deltas before cache check)."""
    use_fallback = should_write_temp_fallback(design_artifact_table_exists(conn, schema))

    if use_fallback:
        tbl = sql.Identifier(schema, "di_area_power_tracking_record")
        rows = conn.execute(
            sql.SQL(
                "SELECT id, payload - 'artifact_bytes_b64' AS payload FROM {} "
                "WHERE record_type='fp_temp_artifact' AND state='active' "
                "AND payload->>'project_id'=%s AND payload->>'block_id'=%s "
                "AND payload->>'artifact_kind'='other' "
                "AND (payload->>'view_name'=%s OR payload->>'view_name' LIKE %s) "
                "ORDER BY created_at DESC"
            ).format(tbl),
            (project_id, block_id, NETLIST_INDEX_VIEW, f"{SDC_INDEX_VIEW}%"),
        ).fetchall()
        matched_rows = []
        for r in rows:
            p = r.get("payload") or {}
            if p.get("version_id") == version_id or (
                net_ver and p.get("net_ver") == net_ver and (not revision or p.get("revision") == revision)
            ):
                meta_d = p.get("metadata") if isinstance(p.get("metadata"), dict) else {}
                vn = str(p.get("view_name") or "")
                logical_sha = str(meta_d.get("sha256") or p.get("sha256") or "").lower()
                matched_rows.append(
                    {
                        "id": r["id"],
                        "view_name": vn,
                        "sha256": logical_sha,
                        "metadata": meta_d,
                    }
                )
        nl_row = next((r for r in matched_rows if r["view_name"] == NETLIST_INDEX_VIEW), None)
        sdc_rows = [r for r in matched_rows if str(r["view_name"]).startswith(SDC_INDEX_VIEW)]
        return nl_row, sdc_rows, True

    tbl = sql.Identifier(schema, "di_design_artifact")
    rows = conn.execute(
        sql.SQL(
            "SELECT id, version_id, net_ver, revision, layout, view_name, sha256, metadata "
            "FROM {} "
            "WHERE project_id=%s AND block_id=%s AND artifact_kind='other' AND state='active' "
            "AND (view_name=%s OR view_name LIKE %s) "
            "ORDER BY (CASE WHEN version_id=%s THEN 0 ELSE 1 END), created_at DESC"
        ).format(tbl),
        (project_id, block_id, NETLIST_INDEX_VIEW, f"{SDC_INDEX_VIEW}%", version_id),
    ).fetchall()

    filtered = []
    for r in rows:
        if r.get("version_id") == version_id or (
            net_ver
            and r.get("net_ver") == net_ver
            and (not revision or r.get("revision") == revision)
            and (not layout or r.get("layout") == layout)
        ):
            meta_d = r.get("metadata") if isinstance(r.get("metadata"), dict) else {}
            vn = str(r.get("view_name") or "")
            sha_raw = r.get("sha256")
            phys_sha = _decode_bytes(sha_raw).hex() if isinstance(sha_raw, (bytes, bytearray, memoryview)) else str(sha_raw or "")
            sha_hex = str(meta_d.get("sha256") or phys_sha).lower()
            filtered.append(
                {
                    "id": r["id"],
                    "view_name": vn,
                    "sha256": sha_hex,
                    "metadata": meta_d,
                }
            )
    nl_row = next((r for r in filtered if r["view_name"] == NETLIST_INDEX_VIEW), None)
    sdc_rows = [r for r in filtered if str(r["view_name"]).startswith(SDC_INDEX_VIEW)]
    return nl_row, sdc_rows, False


def _fetch_index_artifact_bytes(
    conn: Any,
    schema: str,
    row_meta: dict[str, Any],
    *,
    project_id: str,
    block_id: str,
    pack_family: str,
    use_fallback: bool,
) -> bytes:
    """Fetch binary index frame for a single artifact row ONLY on `_CIRCUIT_CACHE` miss."""
    if use_fallback:
        tbl = sql.Identifier(schema, "di_area_power_tracking_record")
        row = conn.execute(
            sql.SQL("SELECT payload->>'artifact_bytes_b64' AS b64 FROM {} WHERE id=%s").format(tbl),
            (row_meta["id"],),
        ).fetchone()
        raw_b = _decode_bytes((row or {}).get("b64", ""))
    else:
        tbl = sql.Identifier(schema, "di_design_artifact")
        row = conn.execute(
            sql.SQL("SELECT artifact_bytes FROM {} WHERE id=%s").format(tbl),
            (row_meta["id"],),
        ).fetchone()
        raw_b = _decode_bytes((row or {}).get("artifact_bytes"))
    if is_cas_delta_bytes(raw_b):
        raw_b = resolve_cas_artifact_bytes(
            conn,
            schema,
            raw_bytes=raw_b,
            metadata=row_meta.get("metadata") if isinstance(row_meta.get("metadata"), dict) else None,
            artifact_id=row_meta["id"],
            project_id=project_id,
            block_id=block_id,
            pack_family=pack_family,
            artifact_kind="other",
        )
    return raw_b


def _load_cas_chunks_map(
    conn: Any,
    schema: str,
    *,
    project_id: str,
    block_id: str,
    pack_family: str,
    sha256_list: list[str],
    use_fallback: bool,
) -> dict[str, bytes]:
    if not sha256_list:
        return {}
    views = [cas_view_name(pack_family, s) for s in sha256_list]
    prefix = f"cas_chunk:{pack_family}:"
    out: dict[str, bytes] = {}
    if use_fallback:
        tbl = sql.Identifier(schema, "di_area_power_tracking_record")
        rows = conn.execute(
            sql.SQL(
                "SELECT id, payload FROM {} "
                "WHERE record_type='fp_temp_artifact' AND state='active' "
                "AND payload->>'project_id'=%s AND payload->>'block_id'=%s "
                "AND payload->>'version_id'=%s AND payload->>'artifact_kind'='other' "
                "AND payload->>'view_name' = ANY(%s)"
            ).format(tbl),
            (project_id, block_id, CAS_SENTINEL, views),
        ).fetchall()
        delta_batch: list[tuple[str, dict[str, Any]]] = []
        for r in rows:
            p = r.get("payload") or {}
            vn = str(p.get("view_name") or "")
            if vn.startswith(prefix):
                raw_b = _decode_bytes(p.get("artifact_bytes_b64", ""))
                sh = vn[len(prefix) :]
                if is_cas_delta_bytes(raw_b):
                    delta_batch.append(
                        (
                            sh,
                            {
                                "raw_bytes": raw_b,
                                "metadata": p.get("metadata") if isinstance(p.get("metadata"), dict) else None,
                                "artifact_id": r["id"],
                                "project_id": project_id,
                                "block_id": block_id,
                                "pack_family": pack_family,
                                "artifact_kind": "other",
                            },
                        )
                    )
                else:
                    out[sh] = raw_b
        rows.clear()
        if delta_batch:
            resolved = resolve_cas_artifacts_batch(conn, schema, [it for _, it in delta_batch])
            for (sh, _), rec_b in zip(delta_batch, resolved):
                out[sh] = rec_b
        return out

    tbl = sql.Identifier(schema, "di_design_artifact")
    rows = conn.execute(
        sql.SQL(
            "SELECT id, view_name, artifact_bytes, metadata FROM {} "
            "WHERE project_id=%s AND block_id=%s AND COALESCE(version_id,'')=%s "
            "AND COALESCE(design_stage,'')=%s AND artifact_kind='other' "
            "AND view_name = ANY(%s) AND state='active'"
        ).format(tbl),
        (project_id, block_id, CAS_SENTINEL, CAS_SENTINEL, views),
    ).fetchall()
    delta_batch2: list[tuple[str, dict[str, Any]]] = []
    for r in rows:
        vn = str(r.get("view_name") or "")
        if vn.startswith(prefix):
            raw_b = _decode_bytes(r.get("artifact_bytes"))
            sh = vn[len(prefix) :]
            if is_cas_delta_bytes(raw_b):
                delta_batch2.append(
                    (
                        sh,
                        {
                            "raw_bytes": raw_b,
                            "metadata": r.get("metadata") if isinstance(r.get("metadata"), dict) else None,
                            "artifact_id": r["id"],
                            "project_id": project_id,
                            "block_id": block_id,
                            "pack_family": pack_family,
                            "artifact_kind": "other",
                        },
                    )
                )
            else:
                out[sh] = raw_b
    rows.clear()
    if delta_batch2:
        resolved2 = resolve_cas_artifacts_batch(conn, schema, [it for _, it in delta_batch2])
        for (sh, _), rec_b in zip(delta_batch2, resolved2):
            out[sh] = rec_b
    return out


def _select_sdc_row(sdc_rows: list[dict[str, Any]], mode_name: str) -> tuple[dict[str, Any] | None, list[str]]:
    modes: list[str] = []
    chosen: dict[str, Any] | None = None
    want = mode_name.strip().lower()
    for r in sdc_rows:
        vn = str(r.get("view_name") or "")
        meta = r.get("metadata") or {}
        m = str(meta.get("mode_name") or "").strip()
        if not m and vn.startswith(SDC_INDEX_VIEW + ":"):
            m = vn[len(SDC_INDEX_VIEW) + 1 :]
        label = m or "default"
        if label not in modes:
            modes.append(label)
        if want and label.lower() == want and chosen is None:
            chosen = r
    if chosen is None and sdc_rows:
        chosen = sdc_rows[0]
    return chosen, modes


def load_circuit_bundle(
    conn: Any,
    schema: str,
    *,
    project_id: str,
    block_id: str,
    version_id: str,
    net_ver: str | None = None,
    revision: str | None = None,
    layout: str | None = None,
    mode_name: str = "",
) -> CircuitBundle:
    nl_row, sdc_rows, use_fallback = _fetch_latest_index_meta(
        conn,
        schema,
        project_id=project_id,
        block_id=block_id,
        version_id=version_id,
        net_ver=net_ver,
        revision=revision,
        layout=layout,
    )
    sdc_row, modes = _select_sdc_row(sdc_rows, mode_name)
    nl_sha = nl_row["sha256"] if nl_row else ""
    sdc_sha = sdc_row["sha256"] if sdc_row else ""

    if not nl_row and not sdc_row:
        return CircuitBundle(
            project_id=project_id,
            block_id=block_id,
            version_id=version_id,
            netlist_graph=None,
            netlist_index=None,
            sdc_index=None,
            sdc_pack_index=None,
            available_modes=[],
        )

    global _WARNED_NO_RUST
    cache_key = (project_id, block_id, version_id, nl_sha, sdc_sha)
    # Singleflight per cache_key: concurrent clicks/autocomplete/prewarm share one build instead of duplicate 20s loads
    while True:
        with _CACHE_LOCK:
            cached = _CIRCUIT_CACHE.get(cache_key)
            if cached is not None:
                _CIRCUIT_CACHE.move_to_end(cache_key)
                return cached
            inflight_ev = _INFLIGHT_LOADS.get(cache_key)
            if inflight_ev is None:
                inflight_ev = threading.Event()
                _INFLIGHT_LOADS[cache_key] = inflight_ev
                is_owner = True
                break
            is_owner = False
        inflight_ev.wait(timeout=180.0)
        with _CACHE_LOCK:
            cached = _CIRCUIT_CACHE.get(cache_key)
            if cached is not None:
                _CIRCUIT_CACHE.move_to_end(cache_key)
                return cached

    t_load0 = time.perf_counter()
    load_source = "none"
    try:
        if not _WARNED_NO_RUST and get_rust_accel() is None:
            _WARNED_NO_RUST = True
            logger.warning(
                "[circuit] _floorplan_rs Rust native module unavailable; falling back to pure-Python netlist decode."
            )

        nl_graph: NetlistGraph | None = None
        nl_idx: NetlistPackIndex | None = None
        if nl_row is not None:
            nl_index_bytes = _fetch_index_artifact_bytes(
                conn,
                schema,
                nl_row,
                project_id=project_id,
                block_id=block_id,
                pack_family="netlist_pack",
                use_fallback=use_fallback,
            )
            nl_idx = decode_netlist_index(nl_index_bytes)
            nl_key = (project_id, block_id, nl_sha)
            # Singleflight & share immutable NetlistGraph by `(project_id, block_id, nl_sha)` across versions/SDC modes
            nl_owner = False
            if nl_sha:
                while True:
                    with _CACHE_LOCK:
                        shared_g = _find_cached_netlist_graph_locked(project_id, block_id, nl_sha)
                        if shared_g is not None:
                            nl_graph = shared_g
                            load_source = "shared_ram"
                            break
                        nl_ev = _NETLIST_INFLIGHT.get(nl_key)
                        if nl_ev is None:
                            nl_ev = threading.Event()
                            _NETLIST_INFLIGHT[nl_key] = nl_ev
                            nl_owner = True
                            break
                    nl_ev.wait(timeout=180.0)

            try:
                if nl_graph is None:
                    snap_path = _snapshot_path_for(project_id, block_id, nl_sha)
                    if snap_path is not None:
                        nl_graph = NetlistGraph.load_disk_snapshot(snap_path, summary=nl_idx.summary)
                        if nl_graph is not None:
                            load_source = "disk_snapshot"
                            try:
                                os.utime(snap_path, None)
                            except OSError:
                                pass

                    if nl_graph is None:
                        load_source = "db_overlay" if nl_idx.overlay is not None else "db_base"
                        if nl_idx.overlay is None:
                            chunks = _load_cas_chunks_map(
                                conn,
                                schema,
                                project_id=project_id,
                                block_id=block_id,
                                pack_family="netlist_pack",
                                sha256_list=[p.sha256 for p in nl_idx.parts],
                                use_fallback=use_fallback,
                            )
                            try:
                                nl_graph = decode_netlist_graph(nl_index_bytes, lambda pref: chunks[pref.sha256])
                            finally:
                                chunks.clear()
                                del chunks
                        else:
                            # Prefetch full bounded-depth overlay chain (ancestor indices, tombstones, and parts) in minimal SQL batches
                            cas_cache: dict[str, bytes] = {}
                            need_shas: list[str] = [p.sha256 for p in nl_idx.parts]
                            cur_idx = nl_idx
                            visited_anc: set[str] = set()
                            for _ in range(16):
                                ov = cur_idx.overlay
                                if ov is None:
                                    break
                                batch_fetch: list[str] = []
                                if ov.tombstone_sha256 and ov.tombstone_sha256 not in cas_cache:
                                    batch_fetch.append(ov.tombstone_sha256)
                                psha = ov.parent_index_sha256
                                if psha in visited_anc:
                                    break
                                visited_anc.add(psha)
                                if psha not in cas_cache:
                                    batch_fetch.append(psha)
                                if batch_fetch:
                                    cas_cache.update(
                                        _load_cas_chunks_map(
                                            conn,
                                            schema,
                                            project_id=project_id,
                                            block_id=block_id,
                                            pack_family="netlist_pack",
                                            sha256_list=batch_fetch,
                                            use_fallback=use_fallback,
                                        )
                                    )
                                pframe = cas_cache.get(psha)
                                if pframe is None:
                                    break
                                cur_idx = decode_netlist_index(pframe)
                                for ap in cur_idx.parts:
                                    if ap.kind in ("cdc_chunk", "orphans"):
                                        need_shas.append(ap.sha256)
                            missing_parts = [s for s in dict.fromkeys(need_shas) if s not in cas_cache]
                            if missing_parts:
                                cas_cache.update(
                                    _load_cas_chunks_map(
                                        conn,
                                        schema,
                                        project_id=project_id,
                                        block_id=block_id,
                                        pack_family="netlist_pack",
                                        sha256_list=missing_parts,
                                        use_fallback=use_fallback,
                                    )
                                )
                            try:
                                nl_graph = decode_netlist_graph(
                                    nl_index_bytes,
                                    lambda pref: cas_cache[pref.sha256],
                                    load_cas_frame=lambda sh: cas_cache[sh],
                                )
                            finally:
                                cas_cache.clear()
                                del cas_cache

                        if snap_path is not None and nl_graph is not None and nl_graph._rs is not None:
                            promoted = _materialize_mmap_snapshot(nl_graph, snap_path, nl_idx.summary)
                            if promoted is not nl_graph:
                                nl_graph = promoted
                        _maybe_trim_allocator()
                if nl_graph is not None and nl_sha:
                    with _CACHE_LOCK:
                        _SHARED_GRAPHS[nl_key] = nl_graph
            finally:
                if nl_owner:
                    with _CACHE_LOCK:
                        ev_nl = _NETLIST_INFLIGHT.pop(nl_key, None)
                        if ev_nl is not None:
                            ev_nl.set()

        sdc_idx_obj: SdcIndex | None = None
        sdc_pack_idx: SdcPackIndex | None = None
        if sdc_row is not None:
            sdc_index_bytes = _fetch_index_artifact_bytes(
                conn,
                schema,
                sdc_row,
                project_id=project_id,
                block_id=block_id,
                pack_family="sdc_pack",
                use_fallback=use_fallback,
            )
            sdc_pack_idx = decode_sdc_index(sdc_index_bytes)
            chunks = _load_cas_chunks_map(
                conn,
                schema,
                project_id=project_id,
                block_id=block_id,
                pack_family="sdc_pack",
                sha256_list=[p.sha256 for p in sdc_pack_idx.parts],
                use_fallback=use_fallback,
            )
            sdc_pack_idx, sdc_data = decode_sdc_data(sdc_index_bytes, lambda pref: chunks[pref.sha256])
            sdc_idx_obj = SdcIndex(sdc_data)

        bundle = CircuitBundle(
            project_id=project_id,
            block_id=block_id,
            version_id=version_id,
            netlist_graph=nl_graph,
            netlist_index=nl_idx,
            sdc_index=sdc_idx_obj,
            sdc_pack_index=sdc_pack_idx,
            available_modes=modes,
            netlist_sha256=nl_sha,
            sdc_sha256=sdc_sha,
        )
        if nl_graph is not None:
            logger.info(
                "[circuit] loaded netlist sha=%s source=%s rust=%s mmap=%s private_mb=%.1f insts=%d nets=%d elapsed_ms=%.1f",
                nl_sha[:12],
                load_source,
                nl_graph._rs is not None,
                nl_graph.is_mmap_backed(),
                nl_graph.estimated_memory_bytes() / (1024.0 * 1024.0),
                len(nl_graph.inst_names),
                len(nl_graph.net_names),
                (time.perf_counter() - t_load0) * 1000.0,
            )
        evicted_any = False
        with _CACHE_LOCK:
            _CIRCUIT_CACHE[cache_key] = bundle
            _CIRCUIT_CACHE.move_to_end(cache_key)
            while len(_CIRCUIT_CACHE) > _MAX_CACHE_ENTRIES or (
                len(_CIRCUIT_CACHE) > 1 and _total_cached_graph_bytes_locked() > _CIRCUIT_CACHE_MAX_RAM_BYTES
            ):
                _CIRCUIT_CACHE.popitem(last=False)
                evicted_any = True
        if evicted_any:
            _maybe_trim_allocator()
        return bundle
    finally:
        if is_owner:
            with _CACHE_LOCK:
                ev = _INFLIGHT_LOADS.pop(cache_key, None)
                if ev is not None:
                    ev.set()


def get_circuit_status(bundle: CircuitBundle) -> dict[str, Any]:
    return {
        "available": bundle.netlist_graph is not None,
        "has_netlist": bundle.netlist_graph is not None,
        "has_sdc": bundle.sdc_index is not None,
        "available_modes": bundle.available_modes,
        "netlist_summary": bundle.netlist_index.summary.model_dump() if bundle.netlist_index else None,
        "sdc_summary": bundle.sdc_pack_index.summary.model_dump() if bundle.sdc_pack_index else None,
    }


def query_circuit_cone(bundle: CircuitBundle, req: CircuitConeRequest) -> dict[str, Any]:
    if bundle.netlist_graph is None:
        result: dict[str, Any] = {
            "found": False,
            "query": req.target or "",
            "message": "이 버전에 적재된 Netlist 팩이 없습니다. VWP에서 `python -m vwp.circuit`으로 Netlist/SDC 팩을 업로드해 주세요.",
            "nodes": [],
            "edges": [],
            "blocking_findings": [],
            "exceptions": [],
            "clock_groups": [],
            "common_root_cause": None,
        }
        if req.include_status:
            result["status"] = get_circuit_status(bundle)
        return result
    result = extract_cone(
        bundle.netlist_graph,
        bundle.sdc_index,
        target=req.target,
        targets=req.targets,
        gca_rule=req.gca_rule,
        direction=req.direction,
        fanin_depth=req.fanin_depth,
        fanout_depth=req.fanout_depth,
        max_nodes=req.max_nodes,
        collapse_buffers=req.collapse_buffers,
        expand_node_id=req.expand_node_id,
        expand_direction=req.expand_direction,
        existing_node_ids=req.existing_node_ids,
        pin_filter=req.pin_filter,
    )
    if req.include_status:
        result["status"] = get_circuit_status(bundle)
    return result


def search_circuit(
    bundle: CircuitBundle,
    query: str,
    *,
    kind: Literal["all", "instance", "net", "port", "sdc"] = "all",
    limit: int = 30,
) -> dict[str, Any]:
    items: list[dict[str, Any]] = []
    if bundle.netlist_graph is not None and kind in ("all", "instance", "net", "port"):
        nl_kind: Literal["all", "instance", "net", "port"] = kind if kind != "all" else "all"
        items.extend(bundle.netlist_graph.search(query, kind=nl_kind, limit=limit))
    if bundle.sdc_index is not None and kind in ("all", "sdc") and len(items) < limit:
        items.extend(bundle.sdc_index.search(query, limit=limit - len(items)))
    return {"query": query, "items": items[:limit], "total": len(items[:limit])}
