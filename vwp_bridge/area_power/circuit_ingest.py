"""Zero-DDL Circuit Netlist (`DAFPNETL`) & SDC (`DAFPSDC1`) Pack Ingestion for VWP Bridge.

Stores binary parts in `di_design_artifact` using cross-version content-addressed keys
(`version_id='__cas__'`, `design_stage='__cas__'`, `artifact_kind='other'`,
`view_name='cas_chunk:<pack_family>:<sha256>'`), and version-scoped pack indices under
`view_name='circuit_netlist_pack:index'` / `'circuit_sdc_pack:index'` (`artifact_kind='other'`).
Requires ZERO DB schema migrations and supports `temp_artifact_fallback` automatically.
"""
from __future__ import annotations

from hashlib import sha256
from typing import Any, Literal
from uuid import UUID, uuid4

from psycopg import sql
from pydantic import BaseModel, ConfigDict, Field

from common.area_power.errors import DomainError
from common.area_power.jsonutil import dumps
from common.circuit.netlist_pack import (
    NETLIST_ARTIFACT_TYPE_INDEX,
    NETLIST_ARTIFACT_TYPE_PART,
    decode_netlist_index,
    unpack_netlist_frame,
)
from common.circuit.sdc_parser import (
    SDC_ARTIFACT_TYPE_INDEX,
    SDC_ARTIFACT_TYPE_PART,
    decode_sdc_index,
    unpack_sdc_frame,
)
from common.circuit.storage_keys import CAS_SENTINEL, NETLIST_INDEX_VIEW, SDC_INDEX_VIEW, cas_view_name, sdc_index_view_name
from common.floorplan.net_route_pack import unpack_cas_chunk_batch
from common.floorplan.temp_artifact_fallback import should_write_temp_fallback
from common.floorplan.artifact_store import insert_design_artifact_row, resolve_floorplan_scope

CircuitPackFamily = Literal["netlist_pack", "sdc_pack"]
MAX_CIRCUIT_PART_BYTES = 3_670_016  # 3.5 MiB hard cap


class _CircuitScopeBase(BaseModel):
    model_config = ConfigDict(extra="forbid")
    project: str = Field(min_length=1, max_length=200)
    block: str = Field(min_length=1, max_length=200)
    version: str | None = Field(default=None, max_length=200)
    net_ver: str | None = Field(default=None, max_length=200)
    revision: str | None = Field(default=None, max_length=200)
    layout: Literal["PRE", "POST"] | None = None
    eco_num: str | None = Field(default=None, max_length=200)
    source_namespace: str | None = Field(default=None, max_length=200)


class CircuitCasMissingInput(_CircuitScopeBase):
    pack_family: CircuitPackFamily
    sha256_list: list[str] = Field(min_length=1, max_length=100_000)


class CircuitCasPartInput(_CircuitScopeBase):
    pack_family: CircuitPackFamily
    sha256: str = Field(pattern=r"^[0-9a-f]{64}$")
    part_no: int = Field(ge=0)


class CircuitCasBatchInput(_CircuitScopeBase):
    pack_family: CircuitPackFamily


class CircuitPackIndexInput(_CircuitScopeBase):
    pack_id: str = Field(min_length=1, max_length=128)
    sha256: str = Field(pattern=r"^[0-9a-f]{64}$")
    tool_name: str = Field(default="design_atlas_circuit", max_length=120)
    mode_name: str = Field(default="", max_length=80)
    source_label: str = Field(default="", max_length=240)


def _find_existing_zero_ddl_chunks(
    conn: Any,
    schema: str,
    *,
    project_id: str,
    block_id: str,
    pack_family: str,
    sha256_list: list[str],
) -> set[str]:
    tbl_exists = conn.execute("SELECT to_regclass(%s) IS NOT NULL AS ok", (f"{schema}.di_design_artifact",)).fetchone()
    if should_write_temp_fallback(bool(tbl_exists and tbl_exists["ok"])):
        # Query fallback tracking records
        tbl = sql.Identifier(schema, "di_area_power_tracking_record")
        views = [cas_view_name(pack_family, s) for s in sha256_list]
        rows = conn.execute(
            sql.SQL(
                "SELECT payload->>'view_name' AS vn FROM {} "
                "WHERE record_type='fp_temp_artifact' AND state='active' "
                "AND payload->>'project_id'=%s AND payload->>'block_id'=%s "
                "AND payload->>'version_id'=%s AND payload->>'artifact_kind'='other' "
                "AND payload->>'view_name' = ANY(%s)"
            ).format(tbl),
            (project_id, block_id, CAS_SENTINEL, views),
        ).fetchall()
        prefix = f"cas_chunk:{pack_family}:"
        return {str(r["vn"])[len(prefix) :] for r in rows if str(r.get("vn") or "").startswith(prefix)}

    tbl = sql.Identifier(schema, "di_design_artifact")
    views = [cas_view_name(pack_family, s) for s in sha256_list]
    rows = conn.execute(
        sql.SQL(
            "SELECT view_name FROM {} "
            "WHERE project_id=%s AND block_id=%s AND COALESCE(version_id,'')=%s "
            "AND COALESCE(design_stage,'')=%s AND artifact_kind='other' "
            "AND view_name = ANY(%s) AND state='active'"
        ).format(tbl),
        (project_id, block_id, CAS_SENTINEL, CAS_SENTINEL, views),
    ).fetchall()
    prefix = f"cas_chunk:{pack_family}:"
    return {str(r["view_name"])[len(prefix) :] for r in rows if str(r.get("view_name") or "").startswith(prefix)}


def check_missing_circuit_cas_chunks(db: Any, settings: Any, body: CircuitCasMissingInput) -> dict[str, Any]:
    normalized = [s.lower() for s in body.sha256_list]
    for s in normalized:
        if len(s) != 64 or any(c not in "0123456789abcdef" for c in s):
            raise DomainError("Invalid SHA-256 entry in sha256_list.", code="invalid_metadata", status_code=422)
    scope = resolve_floorplan_scope(
        db,
        project=body.project,
        block=body.block,
        version=body.version,
        net_ver=body.net_ver,
        revision=body.revision,
        layout=body.layout,
        eco_num=body.eco_num,
        source_namespace=body.source_namespace,
    )
    with db.transaction() as conn:
        present = _find_existing_zero_ddl_chunks(
            conn,
            settings.db_schema,
            project_id=scope["native_project_id"],
            block_id=scope["native_block_id"],
            pack_family=body.pack_family,
            sha256_list=normalized,
        )
    missing = [s for s in dict.fromkeys(normalized) if s not in present]
    return {
        "pack_family": body.pack_family,
        "requested_count": len(normalized),
        "present_count": len(present),
        "missing_sha256": missing,
    }


def ingest_circuit_cas_part(
    db: Any,
    settings: Any,
    raw_bytes: bytes,
    filename: str,
    body: CircuitCasPartInput,
    actor: str,
) -> dict[str, Any]:
    if not raw_bytes or len(raw_bytes) > MAX_CIRCUIT_PART_BYTES:
        raise DomainError("Circuit pack part exceeds 3.5 MiB limit.", code="file_too_large", status_code=413)
    actual_sha = sha256(raw_bytes).hexdigest()
    if actual_sha != body.sha256.lower():
        raise DomainError("Circuit pack part SHA-256 mismatch.", code="sha256_mismatch", status_code=422)

    try:
        if body.pack_family == "netlist_pack":
            _, atype, _ = unpack_netlist_frame(raw_bytes)
            if atype != NETLIST_ARTIFACT_TYPE_PART:
                raise ValueError("Not a DAFPNETL part frame.")
        else:
            _, atype, _ = unpack_sdc_frame(raw_bytes)
            if atype != SDC_ARTIFACT_TYPE_PART:
                raise ValueError("Not a DAFPSDC1 part frame.")
    except ValueError as exc:
        raise DomainError(str(exc), code="invalid_circuit_pack", status_code=422) from exc

    scope = resolve_floorplan_scope(
        db,
        project=body.project,
        block=body.block,
        version=body.version,
        net_ver=body.net_ver,
        revision=body.revision,
        layout=body.layout,
        eco_num=body.eco_num,
        source_namespace=body.source_namespace,
    )
    vname = cas_view_name(body.pack_family, actual_sha)
    with db.transaction() as conn:
        res = insert_design_artifact_row(
            conn,
            settings.db_schema,
            artifact_id=uuid4(),
            project_id=scope["native_project_id"],
            block_id=scope["native_block_id"],
            fp_ver=None,
            version_id=CAS_SENTINEL,
            design_stage=CAS_SENTINEL,
            tool_name="design_atlas_circuit",
            net_ver=None,
            revision=None,
            eco_num=None,
            layout=None,
            area_project_id=scope.get("area_project_id"),
            area_block_id=scope.get("area_block_id"),
            area_version_id=None,
            area_upload_id=None,
            artifact_kind="other",
            view_name=vname,
            title=f"Circuit CAS chunk ({body.pack_family} #{body.part_no})",
            caption="",
            metadata={"pack_family": body.pack_family, "part_no": body.part_no, "cas_chunk": True},
            original_filename=filename or f"{body.pack_family}_part_{body.part_no:04d}.bin",
            mime_type="application/octet-stream",
            width_px=None,
            height_px=None,
            artifact_bytes=raw_bytes,
            thumbnail_bytes=None,
            uploaded_by=actor,
        )
    return {
        "artifact_id": str(res["id"]),
        "pack_family": body.pack_family,
        "sha256": actual_sha,
        "deduplicated": bool(res.get("deduplicated")),
        "byte_length": int(res["byte_length"]),
    }


def ingest_circuit_cas_chunks_batch(
    db: Any,
    settings: Any,
    raw_bytes: bytes,
    filename: str,
    body: CircuitCasBatchInput,
    actor: str,
) -> dict[str, Any]:
    """Store a `DAFPBAT1` batch of `DAFPNETL` / `DAFPSDC1` CAS chunks idempotently."""
    entries = unpack_cas_chunk_batch(raw_bytes)
    for idx_i, (sha_hex, chunk_payload) in enumerate(entries):
        if len(chunk_payload) > MAX_CIRCUIT_PART_BYTES:
            raise DomainError("Circuit pack part exceeds 3.5 MiB limit.", code="file_too_large", status_code=413)
        try:
            if body.pack_family == "netlist_pack":
                _, atype, _ = unpack_netlist_frame(chunk_payload)
                if atype != NETLIST_ARTIFACT_TYPE_PART:
                    raise ValueError("Not a DAFPNETL part frame.")
            else:
                _, atype, _ = unpack_sdc_frame(chunk_payload)
                if atype != SDC_ARTIFACT_TYPE_PART:
                    raise ValueError("Not a DAFPSDC1 part frame.")
        except ValueError as exc:
            raise DomainError(f"Batch entry #{idx_i}: {exc}", code="invalid_circuit_pack", status_code=422) from exc

    scope = resolve_floorplan_scope(
        db,
        project=body.project,
        block=body.block,
        version=body.version,
        net_ver=body.net_ver,
        revision=body.revision,
        layout=body.layout,
        eco_num=body.eco_num,
        source_namespace=body.source_namespace,
    )
    inserted = 0
    deduplicated = 0
    with db.transaction() as conn:
        for idx_i, (sha_hex, chunk_payload) in enumerate(entries):
            vname = cas_view_name(body.pack_family, sha_hex)
            res = insert_design_artifact_row(
                conn,
                settings.db_schema,
                artifact_id=uuid4(),
                project_id=scope["native_project_id"],
                block_id=scope["native_block_id"],
                fp_ver=None,
                version_id=CAS_SENTINEL,
                design_stage=CAS_SENTINEL,
                tool_name="design_atlas_circuit",
                net_ver=None,
                revision=None,
                eco_num=None,
                layout=None,
                area_project_id=scope.get("area_project_id"),
                area_block_id=scope.get("area_block_id"),
                area_version_id=None,
                area_upload_id=None,
                artifact_kind="other",
                view_name=vname,
                title=f"Circuit CAS chunk ({body.pack_family})",
                caption="",
                metadata={"pack_family": body.pack_family, "cas_chunk": True},
                original_filename=f"{body.pack_family}_{sha_hex[:12]}.bin",
                mime_type="application/octet-stream",
                width_px=None,
                height_px=None,
                artifact_bytes=chunk_payload,
                thumbnail_bytes=None,
                uploaded_by=actor,
            )
            if res.get("deduplicated"):
                deduplicated += 1
            else:
                inserted += 1
    return {
        "pack_family": body.pack_family,
        "chunk_count": len(entries),
        "inserted_count": inserted,
        "deduplicated_count": deduplicated,
    }


def _archive_previous_circuit_index(
    conn: Any,
    schema: str,
    *,
    project_id: str,
    block_id: str,
    version_tag: str,
    stage_db: str,
    view_name: str,
    keep_sha_bytes: bytes,
) -> None:
    tbl_exists = conn.execute("SELECT to_regclass(%s) IS NOT NULL AS ok", (f"{schema}.di_design_artifact",)).fetchone()
    if should_write_temp_fallback(bool(tbl_exists and tbl_exists["ok"])):
        tbl = sql.Identifier(schema, "di_area_power_tracking_record")
        conn.execute(
            sql.SQL(
                "UPDATE {} SET state='archived', updated_at=CURRENT_TIMESTAMP "
                "WHERE record_type='fp_temp_artifact' AND state='active' "
                "AND payload->>'project_id'=%s AND payload->>'block_id'=%s "
                "AND COALESCE(payload->>'version_id','')=%s "
                "AND COALESCE(payload->>'design_stage','')=%s "
                "AND payload->>'artifact_kind'='other' AND payload->>'view_name'=%s "
                "AND payload->>'sha256' <> %s"
            ).format(tbl),
            (project_id, block_id, version_tag, stage_db, view_name, keep_sha_bytes.hex()),
        )
        return
    tbl = sql.Identifier(schema, "di_design_artifact")
    conn.execute(
        sql.SQL(
            "UPDATE {} SET state='archived', updated_at=GREATEST(CURRENT_TIMESTAMP, created_at) "
            "WHERE project_id=%s AND block_id=%s AND COALESCE(version_id,'')=%s "
            "AND COALESCE(design_stage,'')=%s AND artifact_kind='other' "
            "AND view_name=%s AND state='active' AND sha256 <> %s"
        ).format(tbl),
        (project_id, block_id, version_tag, stage_db, view_name, keep_sha_bytes),
    )


def _ingest_circuit_index(
    pack_family: CircuitPackFamily,
    db: Any,
    settings: Any,
    raw_bytes: bytes,
    filename: str,
    body: CircuitPackIndexInput,
    actor: str,
) -> dict[str, Any]:
    if not raw_bytes or len(raw_bytes) > MAX_CIRCUIT_PART_BYTES:
        raise DomainError("Circuit index exceeds 3.5 MiB limit.", code="file_too_large", status_code=413)
    digest_bytes = sha256(raw_bytes).digest()
    actual_sha = digest_bytes.hex()
    if actual_sha != body.sha256.lower():
        raise DomainError("Circuit index SHA-256 mismatch.", code="sha256_mismatch", status_code=422)

    try:
        if pack_family == "netlist_pack":
            _, atype, _ = unpack_netlist_frame(raw_bytes)
            if atype != NETLIST_ARTIFACT_TYPE_INDEX:
                raise ValueError("Not a DAFPNETL index frame.")
            parsed = decode_netlist_index(raw_bytes)
            view_name = NETLIST_INDEX_VIEW
        else:
            _, atype, _ = unpack_sdc_frame(raw_bytes)
            if atype != SDC_ARTIFACT_TYPE_INDEX:
                raise ValueError("Not a DAFPSDC1 index frame.")
            parsed = decode_sdc_index(raw_bytes)
            view_name = sdc_index_view_name(body.mode_name or parsed.summary.mode_name)
    except ValueError as exc:
        raise DomainError(str(exc), code="invalid_circuit_pack", status_code=422) from exc

    if parsed.pack_id != body.pack_id:
        raise DomainError("Circuit index pack_id does not match metadata.", code="invalid_circuit_pack", status_code=422)

    scope = resolve_floorplan_scope(
        db,
        project=body.project,
        block=body.block,
        version=body.version,
        net_ver=body.net_ver,
        revision=body.revision,
        layout=body.layout,
        eco_num=body.eco_num,
        source_namespace=body.source_namespace,
    )
    version_tag = scope["native_version_id"]
    stage_db = scope["stage"] or ""
    needed_shas = [p.sha256 for p in parsed.parts]

    with db.transaction() as conn:
        present = _find_existing_zero_ddl_chunks(
            conn,
            settings.db_schema,
            project_id=scope["native_project_id"],
            block_id=scope["native_block_id"],
            pack_family=pack_family,
            sha256_list=needed_shas,
        )
        missing = [s for s in needed_shas if s not in present]
        if missing:
            raise DomainError(
                f"Circuit {pack_family} index references {len(missing)} missing CAS part(s).",
                code="incomplete_circuit_pack",
                status_code=422,
            )

        _archive_previous_circuit_index(
            conn,
            settings.db_schema,
            project_id=scope["native_project_id"],
            block_id=scope["native_block_id"],
            version_tag=version_tag,
            stage_db=stage_db,
            view_name=view_name,
            keep_sha_bytes=digest_bytes,
        )
        meta = {
            "pack_family": pack_family,
            "pack_id": parsed.pack_id,
            "format": parsed.format,
            "format_version": parsed.format_version,
            "mode_name": body.mode_name or getattr(parsed.summary, "mode_name", ""),
            "source_label": body.source_label or parsed.source_label,
            "part_count": len(parsed.parts),
            "storage_mode": "cas_zero_ddl",
            "summary": parsed.summary.model_dump(),
        }
        res = insert_design_artifact_row(
            conn,
            settings.db_schema,
            artifact_id=uuid4(),
            project_id=scope["native_project_id"],
            block_id=scope["native_block_id"],
            fp_ver=None,
            version_id=version_tag,
            design_stage=stage_db or None,
            tool_name=body.tool_name,
            net_ver=scope["net_ver"],
            revision=scope["revision"],
            eco_num=scope["eco_num"],
            layout=scope["layout"],
            area_project_id=scope.get("area_project_id"),
            area_block_id=scope.get("area_block_id"),
            area_version_id=scope.get("area_version_id"),
            area_upload_id=None,
            artifact_kind="other",
            view_name=view_name,
            title=f"Circuit {pack_family} index ({parsed.pack_id})",
            caption="",
            metadata=meta,
            original_filename=filename or f"{pack_family}_index.bin",
            mime_type="application/octet-stream",
            width_px=None,
            height_px=None,
            artifact_bytes=raw_bytes,
            thumbnail_bytes=None,
            uploaded_by=actor,
        )
    return {
        "artifact_id": str(res["id"]),
        "pack_family": pack_family,
        "pack_id": parsed.pack_id,
        "view_name": view_name,
        "version_id": version_tag,
        "design_stage": stage_db,
        "deduplicated": bool(res.get("deduplicated")),
        "part_count": len(parsed.parts),
        "summary": parsed.summary.model_dump(),
    }


def ingest_circuit_netlist_pack(
    db: Any, settings: Any, raw_bytes: bytes, filename: str, body: CircuitPackIndexInput, actor: str
) -> dict[str, Any]:
    return _ingest_circuit_index("netlist_pack", db, settings, raw_bytes, filename, body, actor)


def ingest_circuit_sdc_pack(
    db: Any, settings: Any, raw_bytes: bytes, filename: str, body: CircuitPackIndexInput, actor: str
) -> dict[str, Any]:
    return _ingest_circuit_index("sdc_pack", db, settings, raw_bytes, filename, body, actor)
