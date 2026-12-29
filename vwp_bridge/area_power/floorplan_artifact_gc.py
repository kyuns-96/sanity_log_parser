"""Mark-and-Sweep GC & CLI maintenance for archived Floorplan artifacts and unreferenced CAS chunks."""
from __future__ import annotations

import argparse
from hashlib import sha256
import logging
from typing import Any, Sequence
from uuid import UUID

import psycopg
from psycopg import sql

from common.area_power.jsonutil import dumps
from common.circuit.netlist_pack import decode_netlist_index
from common.circuit.sdc_parser import decode_sdc_index
from common.circuit.storage_keys import NETLIST_INDEX_VIEW, SDC_INDEX_VIEW
from common.floorplan import (
    decode_net_route_index_artifact,
    prune_unreferenced_cas_chunks,
)
from common.floorplan.artifact_store import get_pack_keep_archived
from common.floorplan.cas_chunk_store import read_cas_chunk_bytes
from common.floorplan.cas_delta import (
    expand_transitive_delta_references,
    is_cas_delta_bytes,
    resolve_cas_artifact_bytes,
)
from common.floorplan.temp_artifact_fallback import (
    TEMP_RECORD_TYPE,
    is_temp_fallback_enabled,
    temp_get_artifact,
)
from .floorplan_standard_pack_ingest import _STANDARD_PACK_SPECS_BY_FAMILY

LOG = logging.getLogger("vwp_bridge.area_power.floorplan_ingest")


def _collect_referenced_fp_artifact_ids(conn: Any, schema: str) -> list[UUID]:
    """Collect every artifact UUID currently referenced by any non-archived `fp_version` record."""
    tr_exists = conn.execute(
        "SELECT to_regclass(%s) IS NOT NULL AS ok",
        (f"{schema}.di_area_power_tracking_record",),
    ).fetchone()
    if not (tr_exists and tr_exists["ok"]):
        return []
    tr_tbl = sql.Identifier(schema, "di_area_power_tracking_record")
    rows = conn.execute(
        sql.SQL("SELECT payload FROM {} WHERE record_type='fp_version' AND state <> 'archived'").format(tr_tbl)
    ).fetchall()
    seen: set[UUID] = set()
    out: list[UUID] = []

    def _add(raw_id: Any) -> None:
        if not raw_id:
            return
        try:
            uid = UUID(str(raw_id))
        except (ValueError, TypeError):
            return
        if uid not in seen:
            seen.add(uid)
            out.append(uid)

    for row in rows:
        payload = row.get("payload") or {}
        if not isinstance(payload, dict):
            continue
        _add(payload.get("master_artifact_id"))
        for pack_key in ("cell_pack", "cell_name_pack", "pin_pack", "pmk_pack", "cts_pack", "routing_pack", "scan_pack", "net_route_pack"):
            pk = payload.get(pack_key)
            if not isinstance(pk, dict):
                continue
            _add(pk.get("index_artifact_id"))
            for part in pk.get("parts") or ():
                if isinstance(part, dict):
                    _add(part.get("artifact_id"))
    return out


def _collect_referenced_cas_chunk_keys(conn: Any, schema: str) -> set[tuple[str, str, str, str]]:
    """Collect every `(project_id, block_id, pack_family, sha256_hex)` referenced by active manifests."""
    tr_exists = conn.execute(
        "SELECT to_regclass(%s) IS NOT NULL AS ok",
        (f"{schema}.di_area_power_tracking_record",),
    ).fetchone()
    if not (tr_exists and tr_exists["ok"]):
        return set()
    art_exists = conn.execute(
        "SELECT to_regclass(%s) IS NOT NULL AS ok",
        (f"{schema}.di_design_artifact",),
    ).fetchone()
    has_art = bool(art_exists and art_exists["ok"])
    art_tbl = sql.Identifier(schema, "di_design_artifact") if has_art else None

    tr_tbl = sql.Identifier(schema, "di_area_power_tracking_record")
    rows = conn.execute(
        sql.SQL("SELECT payload FROM {} WHERE record_type='fp_version' AND state <> 'archived'").format(tr_tbl)
    ).fetchall()
    referenced: set[tuple[str, str, str, str]] = set()
    visited_nr_indices: set[tuple[str, str, str]] = set()
    for row in rows:
        payload = row.get("payload") or {}
        if not isinstance(payload, dict):
            continue
        pid = str(payload.get("native_project_id") or "")
        bid = str(payload.get("native_block_id") or "")
        if not pid or not bid:
            continue

        def _load_idx_bytes(idx_id_raw: Any, pfamily: str | None = None) -> bytes | None:
            try:
                idx_uid = UUID(str(idx_id_raw))
            except (ValueError, TypeError):
                return None
            if has_art and art_tbl is not None:
                arow = conn.execute(
                    sql.SQL("SELECT id, metadata, artifact_bytes FROM {} WHERE id=%s").format(art_tbl),
                    (idx_uid,),
                ).fetchone()
                if arow and arow.get("artifact_bytes"):
                    raw_idx = bytes(arow["artifact_bytes"])
                    if is_cas_delta_bytes(raw_idx):
                        raw_idx = resolve_cas_artifact_bytes(
                            conn,
                            schema,
                            raw_bytes=raw_idx,
                            metadata=arow.get("metadata") if isinstance(arow.get("metadata"), dict) else None,
                            artifact_id=arow["id"],
                            project_id=pid,
                            block_id=bid,
                            pack_family=pfamily,
                        )
                    return raw_idx
            if is_temp_fallback_enabled():
                trow = temp_get_artifact(conn, schema, idx_uid, include_bytes=True)
                if trow and trow.get("artifact_bytes"):
                    raw_idx = bytes(trow["artifact_bytes"])
                    if is_cas_delta_bytes(raw_idx):
                        raw_idx = resolve_cas_artifact_bytes(
                            conn,
                            schema,
                            raw_bytes=raw_idx,
                            metadata=trow.get("metadata") if isinstance(trow.get("metadata"), dict) else None,
                            artifact_id=idx_uid,
                            project_id=pid,
                            block_id=bid,
                            pack_family=pfamily,
                        )
                    return raw_idx
            return None

        nrp = payload.get("net_route_pack")
        if isinstance(nrp, dict) and nrp.get("index_artifact_id"):
            for dsha in nrp.get("digest_shas") or ():
                if isinstance(dsha, str) and len(dsha) == 64:
                    referenced.add((pid, bid, "net_route", dsha.lower()))
            idx_bytes = _load_idx_bytes(nrp["index_artifact_id"], "net_route")
            if idx_bytes is not None:
                try:
                    cur_idx_sha = sha256(idx_bytes).hexdigest()
                    referenced.add((pid, bid, "net_route", cur_idx_sha))
                    cur_idx: Any = decode_net_route_index_artifact(idx_bytes)
                    hops = 0
                    while cur_idx is not None and hops <= 16:
                        hops += 1
                        for ck in cur_idx.chunks:
                            referenced.add((pid, bid, "net_route", ck.sha256))
                        ov = getattr(cur_idx, "overlay", None)
                        if ov is None:
                            break
                        if ov.tombstone_sha256:
                            referenced.add((pid, bid, "net_route", ov.tombstone_sha256))
                        referenced.add((pid, bid, "net_route", ov.base_index_sha256))
                        p_sha = ov.parent_index_sha256
                        referenced.add((pid, bid, "net_route", p_sha))
                        p_key = (pid, bid, p_sha)
                        if p_key in visited_nr_indices:
                            break
                        visited_nr_indices.add(p_key)
                        p_map = read_cas_chunk_bytes(
                            conn, schema, project_id=pid, block_id=bid, pack_family="net_route", sha256_hexes=[p_sha]
                        )
                        p_raw = p_map.get(p_sha)
                        if p_raw is None:
                            break
                        cur_idx = decode_net_route_index_artifact(p_raw)
                except Exception:
                    pass

        for pfamily, pspec in _STANDARD_PACK_SPECS_BY_FAMILY.items():
            pinfo = payload.get(pspec.payload_key)
            if not isinstance(pinfo, dict) or not pinfo.get("index_artifact_id"):
                continue
            idx_bytes = _load_idx_bytes(pinfo["index_artifact_id"], pfamily)
            if idx_bytes is None:
                continue
            try:
                pidx = pspec.decode_index(idx_bytes)
                for pref in pidx.parts:
                    referenced.add((pid, bid, pfamily, pref.sha256))
            except Exception:
                pass

    tm_rows = conn.execute(
        sql.SQL("SELECT payload FROM {} WHERE record_type='tm_summary' AND state <> 'archived'").format(tr_tbl)
    ).fetchall()
    for trow in tm_rows:
        tpayload = trow.get("payload") or {}
        if not isinstance(tpayload, dict):
            continue
        tpid = str(tpayload.get("native_project_id") or "")
        tbid = str(tpayload.get("native_block_id") or "")
        tpk = tpayload.get("timing_pack")
        if not tpid or not tbid or not isinstance(tpk, dict):
            continue
        for pref in tpk.get("parts") or ():
            if isinstance(pref, dict) and pref.get("sha256"):
                referenced.add((tpid, tbid, "timing_pack", str(pref["sha256"]).lower()))

    if has_art and art_tbl is not None:
        c_rows = conn.execute(
            sql.SQL(
                "SELECT id, project_id, block_id, view_name, sha256, metadata, artifact_bytes FROM {} "
                "WHERE artifact_kind='other' AND state <> 'archived' "
                "AND (view_name = %s OR view_name LIKE %s)"
            ).format(art_tbl),
            (NETLIST_INDEX_VIEW, f"{SDC_INDEX_VIEW}%"),
        ).fetchall()
        visited_nl_indices: set[tuple[str, str, str]] = set()
        for crow in c_rows:
            cpid = str(crow.get("project_id") or "")
            cbid = str(crow.get("block_id") or "")
            cvn = str(crow.get("view_name") or "")
            cbytes = crow.get("artifact_bytes")
            cmeta = crow.get("metadata") or {}
            if not cpid or not cbid or not cbytes:
                continue
            raw_b = bytes(cbytes)
            if is_cas_delta_bytes(raw_b):
                try:
                    raw_b = resolve_cas_artifact_bytes(
                        conn,
                        schema,
                        raw_bytes=raw_b,
                        metadata=cmeta if isinstance(cmeta, dict) else None,
                        artifact_id=crow["id"],
                        project_id=cpid,
                        block_id=cbid,
                        pack_family="netlist_pack" if cvn == NETLIST_INDEX_VIEW else "sdc_pack",
                        artifact_kind="other",
                    )
                except Exception:
                    continue
            if cvn == NETLIST_INDEX_VIEW:
                for dsha in (cmeta.get("digest_shas") or () if isinstance(cmeta, dict) else ()):
                    if isinstance(dsha, str) and len(dsha) == 64:
                        referenced.add((cpid, cbid, "netlist_pack", dsha.lower()))
                try:
                    cur_sha = sha256(raw_b).hexdigest()
                    referenced.add((cpid, cbid, "netlist_pack", cur_sha))
                    cur_nl: Any = decode_netlist_index(raw_b)
                    for _ in range(16):
                        for pref in cur_nl.parts:
                            referenced.add((cpid, cbid, "netlist_pack", pref.sha256))
                        ov_nl = getattr(cur_nl, "overlay", None)
                        if ov_nl is None:
                            break
                        if ov_nl.tombstone_sha256:
                            referenced.add((cpid, cbid, "netlist_pack", ov_nl.tombstone_sha256))
                        referenced.add((cpid, cbid, "netlist_pack", ov_nl.base_index_sha256))
                        psha = ov_nl.parent_index_sha256
                        referenced.add((cpid, cbid, "netlist_pack", psha))
                        pkey = (cpid, cbid, psha)
                        if pkey in visited_nl_indices:
                            break
                        visited_nl_indices.add(pkey)
                        p_map = read_cas_chunk_bytes(
                            conn, schema, project_id=cpid, block_id=cbid, pack_family="netlist_pack", sha256_hexes=[psha]
                        )
                        p_raw = p_map.get(psha)
                        if p_raw is None:
                            break
                        cur_nl = decode_netlist_index(p_raw)
                except Exception:
                    pass
            elif cvn.startswith(SDC_INDEX_VIEW):
                try:
                    sidx = decode_sdc_index(raw_b)
                    for pref in sidx.parts:
                        referenced.add((cpid, cbid, "sdc_pack", pref.sha256))
                except Exception:
                    pass

    expand_transitive_delta_references(
        conn,
        schema,
        referenced_ids=set(),
        referenced_cas_keys=referenced,
    )
    return referenced


def prune_archived_floorplan_artifacts(
    conn: Any,
    schema: str,
    *,
    keep_archived: int = 0,
    include_vector_master: bool = True,
    prune_cas_chunks: bool = True,
    cas_grace_seconds: int = 3600,
    dry_run: bool = False,
) -> dict[str, Any]:
    """Prune unreferenced `state='archived'` floorplan packs and (optionally) unreferenced CAS chunks."""
    if keep_archived < 0:
        raise ValueError("keep_archived must be >= 0")

    referenced_id_set = set(_collect_referenced_fp_artifact_ids(conn, schema))
    expand_transitive_delta_references(
        conn,
        schema,
        referenced_ids=referenced_id_set,
        referenced_cas_keys=set(),
    )
    referenced_ids = list(referenced_id_set)
    summary: dict[str, Any] = {
        "dry_run": bool(dry_run),
        "keep_archived": int(keep_archived),
        "include_vector_master": bool(include_vector_master),
        "referenced_protected": len(referenced_ids),
        "di_design_artifact": {"rows": 0, "bytes": 0},
        "fp_artifact_tmp": {"rows": 0, "bytes": 0},
        "cas_chunks": {"rows": 0, "bytes": 0},
        "total_rows": 0,
        "total_bytes": 0,
    }

    def _family_case(view_expr: str, kind_expr: str) -> str:
        cases = [
            f"WHEN {view_expr} LIKE 'cell_pack:%%' OR {view_expr} LIKE '%%:cell_pack:%%' THEN 'cell_pack'",
            f"WHEN {view_expr} LIKE 'cell_name_pack:%%' OR {view_expr} LIKE '%%:cell_name_pack:%%' THEN 'cell_name_pack'",
            f"WHEN {view_expr} LIKE 'pin_pack:%%' OR {view_expr} LIKE '%%:pin_pack:%%' THEN 'pin_pack'",
            f"WHEN {view_expr} LIKE 'pmk_pack:%%' OR {view_expr} LIKE '%%:pmk_pack:%%' THEN 'pmk_pack'",
            f"WHEN {view_expr} LIKE 'cts_pack:%%' OR {view_expr} LIKE '%%:cts_pack:%%' THEN 'cts_pack'",
            f"WHEN {view_expr} LIKE 'routing_pack:%%' OR {view_expr} LIKE '%%:routing_pack:%%' THEN 'routing_pack'",
            f"WHEN {view_expr} LIKE 'scan_pack:%%' OR {view_expr} LIKE '%%:scan_pack:%%' THEN 'scan_pack'",
            f"WHEN {view_expr} LIKE 'net_route_pack:%%' OR {view_expr} LIKE '%%:net_route_pack:%%' THEN 'net_route_pack'",
        ]
        if include_vector_master:
            cases.append(
                f"WHEN {kind_expr} = 'floorplan' AND ({view_expr} = 'vector_master' OR {view_expr} LIKE '%%:vector_master') THEN 'vector_master'"
            )
        return "CASE " + " ".join(cases) + " ELSE NULL END"

    art_exists = conn.execute(
        "SELECT to_regclass(%s) IS NOT NULL AS ok",
        (f"{schema}.di_design_artifact",),
    ).fetchone()
    if art_exists and art_exists["ok"]:
        art_tbl = sql.Identifier(schema, "di_design_artifact")
        family_sql = _family_case("view_name", "artifact_kind")
        ref_clause = "AND NOT (id = ANY(%s))" if referenced_ids else ""
        ref_params: tuple[Any, ...] = (referenced_ids,) if referenced_ids else ()
        if keep_archived == 0:
            cte = (
                "WITH doomed AS ("
                f"  SELECT id, byte_length FROM {{}} "
                f"  WHERE state='archived' AND ({family_sql}) IS NOT NULL {ref_clause}"
                ") "
            )
            params = ref_params
        else:
            cte = (
                "WITH eligible AS ("
                f"  SELECT id, project_id, block_id, COALESCE(version_id,'') AS ver_key, "
                f"         COALESCE(design_stage,'') AS stage_key, artifact_kind, "
                f"         ({family_sql}) AS family, "
                f"         COALESCE(NULLIF(metadata->>'pack_id', ''), id::text) AS pack_key, "
                f"         (metadata->>'artifact_type') AS artifact_type, "
                f"         byte_length, created_at, updated_at "
                f"  FROM {{}} "
                f"  WHERE state='archived' AND ({family_sql}) IS NOT NULL {ref_clause}"
                "), grouped AS ("
                "  SELECT project_id, block_id, ver_key, stage_key, artifact_kind, family, pack_key, "
                "         ROW_NUMBER() OVER ("
                "           PARTITION BY project_id, block_id, ver_key, stage_key, artifact_kind, family "
                "           ORDER BY MAX(CASE WHEN artifact_type='index' THEN updated_at END) DESC NULLS LAST, "
                "                    MAX(updated_at) DESC, MAX(created_at) DESC, pack_key DESC"
                "         ) AS rn "
                "  FROM eligible "
                "  GROUP BY 1, 2, 3, 4, 5, 6, 7"
                "), doomed AS ("
                "  SELECT e.id, e.byte_length "
                "  FROM eligible e JOIN grouped g "
                "    ON e.project_id=g.project_id AND e.block_id=g.block_id AND e.ver_key=g.ver_key "
                "   AND e.stage_key=g.stage_key AND e.artifact_kind=g.artifact_kind "
                "   AND e.family=g.family AND e.pack_key=g.pack_key "
                "  WHERE g.rn > %s"
                ") "
            )
            params = ref_params + (keep_archived,)

        if dry_run:
            row = conn.execute(
                sql.SQL(cte + "SELECT COUNT(*) AS cnt, COALESCE(SUM(byte_length), 0) AS bytes FROM doomed").format(art_tbl),
                params,
            ).fetchone()
            summary["di_design_artifact"] = {"rows": int(row["cnt"] or 0), "bytes": int(row["bytes"] or 0)}
        else:
            rows = conn.execute(
                sql.SQL(cte + "DELETE FROM {} a USING doomed d WHERE a.id = d.id RETURNING a.byte_length").format(art_tbl, art_tbl),
                params,
            ).fetchall()
            summary["di_design_artifact"] = {
                "rows": len(rows),
                "bytes": sum(int(r["byte_length"] or 0) for r in rows),
            }

    tr_exists = conn.execute(
        "SELECT to_regclass(%s) IS NOT NULL AS ok",
        (f"{schema}.di_area_power_tracking_record",),
    ).fetchone()
    if tr_exists and tr_exists["ok"] and is_temp_fallback_enabled():
        tr_tbl = sql.Identifier(schema, "di_area_power_tracking_record")
        family_sql = _family_case("COALESCE(payload->>'view_name','')", "COALESCE(payload->>'artifact_kind','')")
        ref_clause = "AND NOT (id = ANY(%s))" if referenced_ids else ""
        base_tmp_params: tuple[Any, ...] = (TEMP_RECORD_TYPE,) + ((referenced_ids,) if referenced_ids else ())
        if keep_archived == 0:
            cte = (
                "WITH doomed AS ("
                f"  SELECT id, COALESCE((payload->>'byte_length')::bigint, 0) AS byte_length FROM {{}} "
                f"  WHERE record_type=%s AND state='archived' AND ({family_sql}) IS NOT NULL {ref_clause}"
                ") "
            )
            params = base_tmp_params
        else:
            cte = (
                "WITH eligible AS ("
                f"  SELECT id, COALESCE(payload->>'native_project_id','') AS project_id, "
                f"         COALESCE(payload->>'native_block_id','') AS block_id, "
                f"         COALESCE(payload->>'version_id','') AS ver_key, "
                f"         COALESCE(payload->>'design_stage','') AS stage_key, "
                f"         COALESCE(payload->>'artifact_kind','') AS artifact_kind, "
                f"         ({family_sql}) AS family, "
                f"         COALESCE(NULLIF(payload->'metadata'->>'pack_id', ''), id::text) AS pack_key, "
                f"         (payload->'metadata'->>'artifact_type') AS artifact_type, "
                f"         COALESCE((payload->>'byte_length')::bigint, 0) AS byte_length, "
                f"         created_at, updated_at "
                f"  FROM {{}} "
                f"  WHERE record_type=%s AND state='archived' AND ({family_sql}) IS NOT NULL {ref_clause}"
                "), grouped AS ("
                "  SELECT project_id, block_id, ver_key, stage_key, artifact_kind, family, pack_key, "
                "         ROW_NUMBER() OVER ("
                "           PARTITION BY project_id, block_id, ver_key, stage_key, artifact_kind, family "
                "           ORDER BY MAX(CASE WHEN artifact_type='index' THEN updated_at END) DESC NULLS LAST, "
                "                    MAX(updated_at) DESC, MAX(created_at) DESC, pack_key DESC"
                "         ) AS rn "
                "  FROM eligible "
                "  GROUP BY 1, 2, 3, 4, 5, 6, 7"
                "), doomed AS ("
                "  SELECT e.id, e.byte_length "
                "  FROM eligible e JOIN grouped g "
                "    ON e.project_id=g.project_id AND e.block_id=g.block_id AND e.ver_key=g.ver_key "
                "   AND e.stage_key=g.stage_key AND e.artifact_kind=g.artifact_kind "
                "   AND e.family=g.family AND e.pack_key=g.pack_key "
                "  WHERE g.rn > %s"
                ") "
            )
            params = base_tmp_params + (keep_archived,)

        if dry_run:
            row = conn.execute(
                sql.SQL(cte + "SELECT COUNT(*) AS cnt, COALESCE(SUM(byte_length), 0) AS bytes FROM doomed").format(tr_tbl),
                params,
            ).fetchone()
            summary["fp_artifact_tmp"] = {"rows": int(row["cnt"] or 0), "bytes": int(row["bytes"] or 0)}
        else:
            try:
                with conn.transaction():
                    rows = conn.execute(
                        sql.SQL(
                            cte
                            + "DELETE FROM {} a USING doomed d WHERE a.id = d.id "
                            + "RETURNING COALESCE((a.payload->>'byte_length')::bigint, 0) AS byte_length"
                        ).format(tr_tbl, tr_tbl),
                        params,
                    ).fetchall()
                summary["fp_artifact_tmp"] = {
                    "rows": len(rows),
                    "bytes": sum(int(r["byte_length"] or 0) for r in rows),
                }
            except (psycopg.errors.InsufficientPrivilege, psycopg.errors.ForeignKeyViolation) as exc:
                LOG.warning("Skipped pruning fp_artifact_tmp during global prune: %s", type(exc).__name__)

    if prune_cas_chunks:
        referenced_cas = _collect_referenced_cas_chunk_keys(conn, schema)
        cas_res = prune_unreferenced_cas_chunks(
            conn,
            schema,
            referenced_keys=referenced_cas,
            grace_seconds=cas_grace_seconds,
            dry_run=dry_run,
        )
        summary["cas_chunks"] = {
            "rows": int(cas_res["total_rows"]),
            "bytes": int(cas_res["total_bytes"]),
            "detail": cas_res,
        }

    summary["total_rows"] = (
        summary["di_design_artifact"]["rows"]
        + summary["fp_artifact_tmp"]["rows"]
        + summary["cas_chunks"]["rows"]
    )
    summary["total_bytes"] = (
        summary["di_design_artifact"]["bytes"]
        + summary["fp_artifact_tmp"]["bytes"]
        + summary["cas_chunks"]["bytes"]
    )
    return summary


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Floorplan artifact storage maintenance.")
    parser.add_argument(
        "--prune-archived",
        action="store_true",
        help="Inspect (or with --apply, physically delete) unreferenced archived floorplan packs.",
    )
    parser.add_argument(
        "--keep-archived",
        type=int,
        default=None,
        help="Archived generations to keep per version/stage/pack kind (default: FLOORPLAN_PACK_KEEP_ARCHIVED or 0).",
    )
    parser.add_argument(
        "--no-vector-master",
        action="store_true",
        help="Do not include archived vector_master SVGs; prune only cell/cts/routing packs.",
    )
    parser.add_argument(
        "--apply",
        action="store_true",
        help="Execute physical DELETE (without this flag, runs read-only dry-run).",
    )
    args = parser.parse_args(argv)
    if not args.prune_archived:
        parser.error("Specify --prune-archived.")
    keep = args.keep_archived
    if keep is None:
        env_keep = get_pack_keep_archived()
        keep = 0 if env_keep is None else env_keep
    if keep < 0:
        parser.error("--keep-archived must be >= 0.")

    from common.area_power.config import Settings
    from common.area_power.db import Database

    settings = Settings.from_env()
    db = Database(settings)
    with db.connect() as conn:
        result = prune_archived_floorplan_artifacts(
            conn,
            settings.db_schema,
            keep_archived=keep,
            include_vector_master=not args.no_vector_master,
            dry_run=not args.apply,
        )
    print(dumps(result))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
