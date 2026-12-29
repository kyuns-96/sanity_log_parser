"""Floorplan unified `DAFPNETL` connectivity, flyline, schematic cone & prewarm service (Layer 1)."""
from __future__ import annotations

import os
import threading
from typing import Any, Literal
from uuid import UUID

from psycopg import sql

from common.area_power.db import design_artifact_table_exists as _artifact_table_exists
from common.area_power.errors import DomainError
from common.circuit import (
    extract_cone,
    list_instance_pins,
    list_net_endpoints,
    query_macro_dataflow,
    query_macro_placement_anchors,
    query_netlist_flylines,
)
from common.circuit.storage_keys import NETLIST_INDEX_VIEW
from common.floorplan._rust_accel import get_rust_accel
from common.floorplan.temp_artifact_fallback import is_temp_fallback_enabled, temp_get_artifact
from oa.circuit.service import load_circuit_bundle, search_circuit
from ._service_common import _authorize_fp_version
from .schemas import (
    QueryConnectivityConeInput,
    QueryConnectivityFlylinesInput,
    QueryMacroDataflowInput,
    QueryPlacementAnchorsInput,
)

_PREWARM_SEM = threading.Semaphore(1)
_PREWARM_LOCK = threading.Lock()
_PREWARM_INFLIGHT: set[tuple[str, str, str, str, str, str]] = set()


def _resolve_unified_netlist_pack_summary(conn: Any, schema: str, fp_row: dict[str, Any]) -> dict[str, Any] | None:
    """Resolve the active unified `DAFPNETL` netlist pack summary for a Floorplan version scope."""
    p = fp_row.get("payload") or {}
    native_pid = str(p.get("native_project_id") or fp_row["project_id"])
    native_bid = str(p.get("native_block_id") or fp_row["block_id"])
    native_vid = str(p.get("native_version_id") or p.get("artifact_version_id") or "")
    net_ver = p.get("net_ver") or p.get("linked_net_ver")
    revision = p.get("revision") or p.get("linked_revision")
    layout = p.get("layout") or p.get("linked_layout")

    row: dict[str, Any] | None = None
    if _artifact_table_exists(conn, schema):
        tbl = sql.Identifier(schema, "di_design_artifact")
        if native_vid:
            row = conn.execute(
                sql.SQL(
                    "SELECT id, metadata, byte_length FROM {} "
                    "WHERE project_id=%s AND block_id=%s AND version_id=%s "
                    "AND artifact_kind='other' AND view_name=%s AND state='active' "
                    "ORDER BY created_at DESC LIMIT 1"
                ).format(tbl),
                (native_pid, native_bid, native_vid, NETLIST_INDEX_VIEW),
            ).fetchone()
        if row is None and net_ver and revision:
            clauses = [
                "project_id=%s",
                "block_id=%s",
                "artifact_kind='other'",
                "view_name=%s",
                "state='active'",
                "net_ver=%s",
                "revision=%s",
            ]
            params: list[Any] = [native_pid, native_bid, NETLIST_INDEX_VIEW, str(net_ver), str(revision)]
            if layout:
                clauses.append("layout=%s")
                params.append(str(layout))
            row = conn.execute(
                sql.SQL(
                    "SELECT id, metadata, byte_length FROM {} WHERE "
                    + " AND ".join(clauses)
                    + " ORDER BY created_at DESC LIMIT 1"
                ).format(tbl),
                tuple(params),
            ).fetchone()
    if row is None and is_temp_fallback_enabled():
        tr_tbl = sql.Identifier(schema, "di_area_power_tracking_record")
        trow = conn.execute(
            sql.SQL(
                "SELECT id, payload FROM {} "
                "WHERE record_type='fp_temp_artifact' AND state='active' "
                "AND payload->>'project_id'=%s AND payload->>'block_id'=%s "
                "AND payload->>'artifact_kind'='other' AND payload->>'view_name'=%s "
                "ORDER BY created_at DESC LIMIT 1"
            ).format(tr_tbl),
            (native_pid, native_bid, NETLIST_INDEX_VIEW),
        ).fetchone()
        if trow:
            tp = trow.get("payload") or {}
            row = {
                "id": trow["id"],
                "metadata": tp.get("metadata") or {},
                "byte_length": int(tp.get("byte_length") or 0),
            }
    if row is None:
        return None
    meta = row.get("metadata") or {}
    if not isinstance(meta, dict):
        return None
    s = meta.get("summary") or {}
    if not isinstance(s, dict):
        s = {}
    lks = s.get("logic_kind_counts") if isinstance(s.get("logic_kind_counts"), dict) else {}
    inst_cnt = int(s.get("instance_count") or 0)
    port_cnt = int(s.get("port_count") or 0)
    macro_cnt = int(lks.get("MACRO") or 0)
    ff_cnt = int(lks.get("FF") or 0)
    lat_cnt = int(lks.get("LATCH") or 0)
    std_cnt = max(0, inst_cnt - macro_cnt - ff_cnt - lat_cnt)
    return {
        "pack_id": str(meta.get("pack_id") or ""),
        "format_version": int(meta.get("format_version") or 2),
        "design_stage": p.get("design_stage"),
        "index_artifact_id": str(row["id"]),
        "source_kind": str(s.get("source_kind") or "verilog"),
        "has_coords": bool(s.get("has_coords")),
        "chunk_count": int(meta.get("part_count") or 0),
        "net_count": int(s.get("net_count") or 0),
        "node_count": inst_cnt + port_cnt,
        "macro_count": macro_cnt,
        "ff_count": ff_cnt,
        "lat_count": lat_cnt,
        "std_count": std_cnt,
        "port_count": port_cnt,
        "pin_conn_count": int(s.get("pin_connection_count") or 0),
        "compressed_bytes": int(row.get("byte_length") or 0),
        "raw_bytes": 0,
        "total_bytes": int(row.get("byte_length") or 0),
        "rust_accel": get_rust_accel() is not None,
    }


def _schedule_connectivity_prewarm(service: Any, schema: str, fp_row: dict[str, Any]) -> None:
    """Best-effort background pre-warm of `DAFPNETL` so opening Schematic Trace hits warm RAM/NGSC cache."""
    if os.environ.get("DESIGN_ATLAS_DISABLE_PREWARM", "").strip().lower() in ("1", "true", "yes"):
        return
    if not hasattr(service, "db") or not hasattr(service.db, "connect"):
        return
    p = fp_row.get("payload") or {}
    native_pid = str(p.get("native_project_id") or fp_row.get("project_id") or "")
    native_bid = str(p.get("native_block_id") or fp_row.get("block_id") or "")
    native_vid = str(p.get("native_version_id") or p.get("artifact_version_id") or "")
    net_ver = p.get("net_ver") or p.get("linked_net_ver")
    revision = p.get("revision") or p.get("linked_revision")
    layout = p.get("layout") or p.get("linked_layout")
    if not native_pid or not native_bid:
        return
    key = (native_pid, native_bid, native_vid, str(net_ver or ""), str(revision or ""), str(layout or ""))
    with _PREWARM_LOCK:
        if key in _PREWARM_INFLIGHT:
            return
        _PREWARM_INFLIGHT.add(key)

    def _run() -> None:
        acquired = _PREWARM_SEM.acquire(blocking=False)
        if not acquired:
            with _PREWARM_LOCK:
                _PREWARM_INFLIGHT.discard(key)
            return
        try:
            with service.db.connect() as conn:
                load_circuit_bundle(
                    conn,
                    schema,
                    project_id=native_pid,
                    block_id=native_bid,
                    version_id=native_vid,
                    net_ver=net_ver,
                    revision=revision,
                    layout=layout,
                )
        except Exception:
            pass
        finally:
            _PREWARM_SEM.release()
            with _PREWARM_LOCK:
                _PREWARM_INFLIGHT.discard(key)

    threading.Thread(target=_run, name="fp-netlist-prewarm", daemon=True).start()


def _load_floorplan_circuit_bundle(
    service: Any,
    fp_version_id: UUID,
    *,
    need_scene_fallback: bool = True,
) -> tuple[Any, dict[str, Any] | None]:
    """Authorize floorplan version scope and load its cached unified `DAFPNETL` CircuitBundle."""
    schema = service.db.raw.settings.db_schema
    scene_fallback: dict[str, Any] | None = None
    with service.db.connect() as conn:
        fp_row, _ = _authorize_fp_version(service, conn, fp_version_id, write=False)
        p = fp_row["payload"] or {}
        native_pid = str(p.get("native_project_id") or fp_row["project_id"])
        native_bid = str(p.get("native_block_id") or fp_row["block_id"])
        native_vid = str(p.get("native_version_id") or p.get("artifact_version_id") or "")
        bundle = load_circuit_bundle(
            conn,
            schema,
            project_id=native_pid,
            block_id=native_bid,
            version_id=native_vid,
            net_ver=p.get("net_ver") or p.get("linked_net_ver"),
            revision=p.get("revision") or p.get("linked_revision"),
            layout=p.get("layout") or p.get("linked_layout"),
        )
        if bundle.netlist_graph is None:
            raise DomainError(
                "No unified DAFPNETL netlist pack is attached to this floorplan version.",
                code="connectivity_pack_not_found",
                status_code=404,
            )
        if need_scene_fallback and not bundle.netlist_graph.has_coords and p.get("master_artifact_id"):
            master_aid = UUID(str(p["master_artifact_id"]))
            if _artifact_table_exists(conn, schema):
                tbl = sql.Identifier(schema, "di_design_artifact")
                arow = conn.execute(sql.SQL("SELECT metadata FROM {} WHERE id=%s").format(tbl), (master_aid,)).fetchone()
                if arow and isinstance(arow.get("metadata"), dict):
                    scene_fallback = arow["metadata"]
            if scene_fallback is None:
                trow = temp_get_artifact(conn, schema, master_aid, include_bytes=False)
                if trow and isinstance(trow.get("metadata"), dict):
                    scene_fallback = trow["metadata"]
    return bundle, scene_fallback


def query_version_connectivity_flylines(
    service: Any,
    fp_version_id: UUID,
    body: QueryConnectivityFlylinesInput,
) -> dict[str, Any]:
    """Server-side on-demand Data Flyline query over shared unified `DAFPNETL` NetlistGraph."""
    bundle, scene_fallback = _load_floorplan_circuit_bundle(service, fp_version_id, need_scene_fallback=True)
    return query_netlist_flylines(
        bundle.netlist_graph,
        targets=body.targets,
        mode=body.mode,
        direction=body.direction,
        max_depth=body.max_depth,
        max_fanout=body.max_fanout,
        max_lines=body.max_lines,
        include_clock=body.include_clock,
        include_port=body.include_port,
        endpoint_kinds=body.endpoint_kinds,
        min_distance_um=body.min_distance_um,
        bundle_by_module=body.bundle_by_module,
        scene=scene_fallback,
    )


def query_version_placement_anchors(
    service: Any,
    fp_version_id: UUID,
    body: QueryPlacementAnchorsInput,
) -> dict[str, Any]:
    """Aggregate macro placement anchors over the shared unified `DAFPNETL` NetlistGraph."""
    bundle, scene_fallback = _load_floorplan_circuit_bundle(service, fp_version_id, need_scene_fallback=True)
    result = query_macro_placement_anchors(
        bundle.netlist_graph,
        targets=body.targets,
        direction=body.direction,
        pins=body.pins,
        data_pins=body.data_pins,
        near_um=body.near_um,
        max_fanout=body.max_fanout,
        scene=scene_fallback,
    )
    if result is None:
        raise DomainError(
            "The native netlist kernel required for flyline placement is not available on this server.",
            code="native_kernel_unavailable",
            status_code=503,
        )
    return result


def query_version_macro_dataflow(
    service: Any,
    fp_version_id: UUID,
    body: QueryMacroDataflowInput,
) -> dict[str, Any]:
    """Macro/port dataflow links over the shared unified `DAFPNETL` NetlistGraph."""
    bundle, scene_fallback = _load_floorplan_circuit_bundle(service, fp_version_id, need_scene_fallback=True)
    result = query_macro_dataflow(
        bundle.netlist_graph,
        targets=body.targets,
        data_in_pins=body.data_in_pins,
        data_out_pins=body.data_out_pins,
        max_hops=body.max_hops,
        max_fanout=body.max_fanout,
        scene=scene_fallback,
    )
    if result is None:
        raise DomainError(
            "The native netlist kernel required for macro dataflow is not available on this server.",
            code="native_kernel_unavailable",
            status_code=503,
        )
    return result


def query_version_connectivity_cone(
    service: Any,
    fp_version_id: UUID,
    body: QueryConnectivityConeInput,
) -> dict[str, Any]:
    """Server-side structural schematic trace & Verdi-style incremental cone query over `DAFPNETL`."""
    bundle, scene_fallback = _load_floorplan_circuit_bundle(service, fp_version_id, need_scene_fallback=True)
    return extract_cone(
        bundle.netlist_graph,
        bundle.sdc_index,
        target=body.target,
        targets=body.targets,
        direction=body.direction,
        fanin_depth=body.fanin_depth,
        fanout_depth=body.fanout_depth,
        max_nodes=body.max_nodes,
        collapse_buffers=body.collapse_buffers,
        expand_node_id=body.expand_node_id,
        expand_direction=body.expand_direction,
        existing_node_ids=body.existing_node_ids,
        pin_filter=body.pin_filter,
        stop_at_seq=body.stop_at_seq,
        pull_control_hops=body.pull_control_hops,
        expand_depth=body.expand_depth,
        max_branch=body.max_branch,
        include_coords=True,
        scene=scene_fallback,
        add_node_ids=body.add_node_ids,
        exclude_node_ids=body.exclude_node_ids,
        max_pins_per_node=body.max_pins_per_node,
    )


def search_version_connectivity(
    service: Any,
    fp_version_id: UUID,
    *,
    q: str,
    kind: Literal["all", "instance", "net", "port", "sdc"] = "all",
    limit: int = 30,
) -> dict[str, Any]:
    """Search instances, nets, ports, and SDC objects inside a floorplan version's unified `DAFPNETL`."""
    bundle, _ = _load_floorplan_circuit_bundle(service, fp_version_id, need_scene_fallback=False)
    return search_circuit(bundle, q, kind=kind, limit=limit)


def query_version_connectivity_net_endpoints(
    service: Any,
    fp_version_id: UUID,
    *,
    net_name: str,
    query: str = "",
    sort_by: Literal["distance", "name"] = "distance",
    limit: int = 80,
) -> dict[str, Any]:
    """List drivers and loads of a net with physical coordinates and distance for high-fanout selective expansion."""
    bundle, scene_fallback = _load_floorplan_circuit_bundle(service, fp_version_id, need_scene_fallback=True)
    return list_net_endpoints(
        bundle.netlist_graph,
        net_name,
        scene=scene_fallback,
        query=query,
        sort_by=sort_by,
        limit=limit,
    )


def query_version_connectivity_inst_pins(
    service: Any,
    fp_version_id: UUID,
    *,
    inst_name: str,
    query: str = "",
    direction: Literal["all", "INPUT", "OUTPUT", "INOUT"] = "all",
    offset: int = 0,
    limit: int = 60,
) -> dict[str, Any]:
    """Fast paginated pin lookup for high-pin-count Macros/SRAMs over unified `DAFPNETL`."""
    bundle, _ = _load_floorplan_circuit_bundle(service, fp_version_id, need_scene_fallback=False)
    return list_instance_pins(
        bundle.netlist_graph,
        inst_name,
        query=query,
        direction=direction,
        offset=offset,
        limit=limit,
    )
