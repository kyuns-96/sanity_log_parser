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

from common.area_power.atlas_bindings import (
    active_area_catalog_rows,
    resolve_area_only_project_and_block,
)
from common.area_power.errors import DomainError
from common.area_power.jsonutil import dumps
from common.circuit.netlist_pack import (
    NETLIST_ARTIFACT_TYPE_DIGEST,
    NETLIST_ARTIFACT_TYPE_INDEX,
    NETLIST_ARTIFACT_TYPE_PART,
    NETLIST_ARTIFACT_TYPE_TOMBSTONE,
    NETLIST_MAX_OVERLAY_DEPTH,
    decode_netlist_index,
    decode_netlist_tombstone_artifact,
    unpack_netlist_frame,
    validate_netlist_digest_artifact,
)
from common.circuit.sdc_parser import (
    SDC_ARTIFACT_TYPE_INDEX,
    SDC_ARTIFACT_TYPE_PART,
    decode_sdc_index,
    unpack_sdc_frame,
)
from common.circuit.storage_keys import CAS_SENTINEL, NETLIST_INDEX_VIEW, SDC_INDEX_VIEW, cas_view_name, sdc_index_view_name
from common.floorplan.cas_delta import (
    CAS_DELTA_MAX_DEPTH,
    is_cas_delta_enabled,
    load_delta_candidates,
    resolve_cas_artifact_bytes,
    try_delta_compress_for_storage,
)
from common.floorplan.net_route_pack import pack_cas_chunk_batch, unpack_cas_chunk_batch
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
    digest_shas: list[str] = Field(default_factory=list, max_length=64)


class CircuitNetlistAnchorsInput(_CircuitScopeBase):
    source_kind: Literal["def", "verilog"] = "def"
    has_coords: bool = True
    max_depth: int = Field(default=NETLIST_MAX_OVERLAY_DEPTH, ge=1, le=8)


class CircuitCasFetchInput(_CircuitScopeBase):
    pack_family: Literal["netlist_pack"] = "netlist_pack"
    sha256s: list[str] = Field(min_length=1, max_length=64)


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
    with db.connect() as conn:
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
            if atype == NETLIST_ARTIFACT_TYPE_PART:
                pass
            elif atype == NETLIST_ARTIFACT_TYPE_TOMBSTONE:
                decode_netlist_tombstone_artifact(raw_bytes)
            elif atype == NETLIST_ARTIFACT_TYPE_DIGEST:
                validate_netlist_digest_artifact(raw_bytes)
            else:
                raise ValueError("Not a valid DAFPNETL part/tombstone/digest frame.")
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
    with db.connect() as conn:
        store_bytes = raw_bytes
        extra_meta: dict[str, Any] = {"sha256": actual_sha, "logical_byte_length": len(raw_bytes)}
        want_delta = (body.pack_family == "sdc_pack") or (
            body.pack_family == "netlist_pack" and atype == NETLIST_ARTIFACT_TYPE_DIGEST
        )
        if body.pack_family == "netlist_pack" and atype == NETLIST_ARTIFACT_TYPE_DIGEST:
            extra_meta["netlist_frame_type"] = "digest"
        if want_delta and is_cas_delta_enabled():
            tbl_ok = conn.execute(
                "SELECT to_regclass(%s) IS NOT NULL AS ok", (f"{settings.db_schema}.di_design_artifact",)
            ).fetchone()
            use_fb = should_write_temp_fallback(bool(tbl_ok and tbl_ok["ok"]))
            store_bytes, dmeta = try_delta_compress_for_storage(
                conn,
                settings.db_schema,
                project_id=scope["native_project_id"],
                block_id=scope["native_block_id"],
                pack_family=body.pack_family,
                logical_sha256=actual_sha,
                part_bytes=raw_bytes,
                artifact_kind="other",
                use_temp_fallback=use_fb,
            )
            extra_meta.update(dmeta)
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
            metadata={"pack_family": body.pack_family, "part_no": body.part_no, "cas_chunk": True, **extra_meta},
            original_filename=filename or f"{body.pack_family}_part_{body.part_no:04d}.bin",
            mime_type="application/octet-stream",
            width_px=None,
            height_px=None,
            artifact_bytes=store_bytes,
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
    entry_atypes: list[int] = []
    for idx_i, (sha_hex, chunk_payload) in enumerate(entries):
        if len(chunk_payload) > MAX_CIRCUIT_PART_BYTES:
            raise DomainError("Circuit pack part exceeds 3.5 MiB limit.", code="file_too_large", status_code=413)
        try:
            if body.pack_family == "netlist_pack":
                _, atype, _ = unpack_netlist_frame(chunk_payload)
                if atype == NETLIST_ARTIFACT_TYPE_PART:
                    pass
                elif atype == NETLIST_ARTIFACT_TYPE_TOMBSTONE:
                    decode_netlist_tombstone_artifact(chunk_payload)
                elif atype == NETLIST_ARTIFACT_TYPE_DIGEST:
                    validate_netlist_digest_artifact(chunk_payload)
                else:
                    raise ValueError("Not a valid DAFPNETL part/tombstone/digest frame.")
                entry_atypes.append(atype)
            else:
                _, atype, _ = unpack_sdc_frame(chunk_payload)
                if atype != SDC_ARTIFACT_TYPE_PART:
                    raise ValueError("Not a DAFPSDC1 part frame.")
                entry_atypes.append(atype)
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
    delta_compressed = 0
    delta_saved_bytes = 0
    with db.connect() as conn:
        existing_shas = _find_existing_zero_ddl_chunks(
            conn,
            settings.db_schema,
            project_id=scope["native_project_id"],
            block_id=scope["native_block_id"],
            pack_family=body.pack_family,
            sha256_list=[s.lower() for s, _ in entries],
        )
        delta_cands: list[dict[str, Any]] | None = None
        use_fb = False
        has_delta_items = (body.pack_family == "sdc_pack") or (
            body.pack_family == "netlist_pack" and NETLIST_ARTIFACT_TYPE_DIGEST in entry_atypes
        )
        if has_delta_items and is_cas_delta_enabled():
            tbl_ok = conn.execute(
                "SELECT to_regclass(%s) IS NOT NULL AS ok", (f"{settings.db_schema}.di_design_artifact",)
            ).fetchone()
            use_fb = should_write_temp_fallback(bool(tbl_ok and tbl_ok["ok"]))
            delta_cands = load_delta_candidates(
                conn,
                settings.db_schema,
                project_id=scope["native_project_id"],
                block_id=scope["native_block_id"],
                pack_family=body.pack_family,
                artifact_kind="other",
                use_temp_fallback=use_fb,
            )
        for idx_i, (sha_hex, chunk_payload) in enumerate(entries):
            lsha = sha_hex.lower()
            if lsha in existing_shas:
                deduplicated += 1
                continue
            vname = cas_view_name(body.pack_family, lsha)
            store_bytes = chunk_payload
            extra_meta: dict[str, Any] = {"sha256": lsha, "logical_byte_length": len(chunk_payload)}
            is_nl_digest = body.pack_family == "netlist_pack" and entry_atypes[idx_i] == NETLIST_ARTIFACT_TYPE_DIGEST
            if is_nl_digest:
                extra_meta["netlist_frame_type"] = "digest"
            if delta_cands is not None and (body.pack_family == "sdc_pack" or is_nl_digest):
                store_bytes, dmeta = try_delta_compress_for_storage(
                    conn,
                    settings.db_schema,
                    project_id=scope["native_project_id"],
                    block_id=scope["native_block_id"],
                    pack_family=body.pack_family,
                    logical_sha256=lsha,
                    part_bytes=chunk_payload,
                    artifact_kind="other",
                    use_temp_fallback=use_fb,
                    candidates=delta_cands,
                )
                extra_meta.update(dmeta)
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
                metadata={"pack_family": body.pack_family, "cas_chunk": True, **extra_meta},
                original_filename=f"{body.pack_family}_{lsha[:12]}.bin",
                mime_type="application/octet-stream",
                width_px=None,
                height_px=None,
                artifact_bytes=store_bytes,
                thumbnail_bytes=None,
                uploaded_by=actor,
            )
            existing_shas.add(lsha)
            if res.get("deduplicated"):
                deduplicated += 1
            else:
                inserted += 1
                if extra_meta.get("delta_magic") == "DAFPDLT1":
                    delta_compressed += 1
                    delta_saved_bytes += max(0, len(chunk_payload) - len(store_bytes))
                if delta_cands is not None and (body.pack_family == "sdc_pack" or is_nl_digest) and int(extra_meta.get("delta_depth") or 0) < CAS_DELTA_MAX_DEPTH:
                    delta_cands.insert(
                        0,
                        {
                            "id": res["id"],
                            "logical_sha256": lsha,
                            "logical_byte_length": len(chunk_payload),
                            "delta_depth": int(extra_meta.get("delta_depth") or 0),
                            "sketch": list(extra_meta.get("sketch") or []),
                        },
                    )
    return {
        "pack_family": body.pack_family,
        "chunk_count": len(entries),
        "inserted_count": inserted,
        "deduplicated_count": deduplicated,
        "delta_compressed": delta_compressed,
        "delta_saved_bytes": delta_saved_bytes,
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
    clean_digest_shas = list(
        dict.fromkeys(s.strip().lower() for s in (body.digest_shas or []) if isinstance(s, str) and len(s.strip()) == 64)
    )
    needed_shas: list[str] = [p.sha256 for p in parsed.parts]
    ov = getattr(parsed, "overlay", None) if pack_family == "netlist_pack" else None
    if ov is not None:
        needed_shas.append(ov.parent_index_sha256)
        needed_shas.append(ov.base_index_sha256)
        if ov.tombstone_sha256:
            needed_shas.append(ov.tombstone_sha256)
    if pack_family == "netlist_pack" and clean_digest_shas:
        needed_shas.extend(clean_digest_shas)
    needed_unique = list(dict.fromkeys(needed_shas))

    with db.connect() as conn:
        present = _find_existing_zero_ddl_chunks(
            conn,
            settings.db_schema,
            project_id=scope["native_project_id"],
            block_id=scope["native_block_id"],
            pack_family=pack_family,
            sha256_list=needed_unique,
        )
        missing = [s for s in needed_unique if s not in present]
        if missing:
            raise DomainError(
                f"Circuit {pack_family} index references {len(missing)} missing CAS part(s).",
                code="incomplete_circuit_pack",
                status_code=422,
            )

        # Idempotently mirror netlist_pack index into CAS so child ECO overlays survive parent deletion
        if pack_family == "netlist_pack":
            insert_design_artifact_row(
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
                view_name=cas_view_name("netlist_pack", actual_sha),
                title=f"Circuit CAS index mirror (netlist_pack {actual_sha[:12]})",
                caption="",
                metadata={"pack_family": "netlist_pack", "cas_chunk": True, "artifact_type": "index", "sha256": actual_sha},
                original_filename=f"netlist_index_{actual_sha[:12]}.bin",
                mime_type="application/octet-stream",
                width_px=None,
                height_px=None,
                artifact_bytes=raw_bytes,
                thumbnail_bytes=None,
                uploaded_by=actor,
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
        ov_depth = int(ov.depth) if ov is not None else 0
        own_net_cnt = int(ov.own_net_count) if ov is not None else sum(p.net_count for p in parsed.parts if getattr(p, "kind", "") == "cdc_chunk")
        own_orph_cnt = int(ov.own_orphan_count) if ov is not None else int(getattr(parsed, "own_orphan_count", None) or 0)
        meta: dict[str, Any] = {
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
        if pack_family == "netlist_pack":
            meta.update(
                {
                    "index_sha256": actual_sha,
                    "source_kind": parsed.summary.source_kind,
                    "has_coords": bool(parsed.summary.has_coords),
                    "die_bbox_um": list(parsed.die_bbox_um) if parsed.die_bbox_um is not None else None,
                    "overlay_depth": ov_depth,
                    "parent_index_sha256": ov.parent_index_sha256 if ov is not None else None,
                    "base_index_sha256": ov.base_index_sha256 if ov is not None else actual_sha,
                    "tombstone_sha256": ov.tombstone_sha256 if ov is not None else None,
                    "ancestor_layer_net_counts": list(ov.ancestor_layer_net_counts) if ov is not None else [],
                    "ancestor_layer_orphan_counts": list(ov.ancestor_layer_orphan_counts) if ov is not None else [],
                    "own_net_count": own_net_cnt,
                    "own_orphan_count": own_orph_cnt,
                    "digest_shas": clean_digest_shas,
                }
            )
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
        if pack_family == "netlist_pack" and clean_digest_shas:
            _trim_superseded_netlist_digests(
                conn,
                settings.db_schema,
                project_id=scope["native_project_id"],
                block_id=scope["native_block_id"],
                keep_artifact_id=res["id"],
                net_ver=scope["net_ver"],
                revision=scope["revision"],
                source_kind=parsed.summary.source_kind,
                has_coords=bool(parsed.summary.has_coords),
                new_depth=ov_depth,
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
        "overlay_depth": ov_depth if pack_family == "netlist_pack" else 0,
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


def _resolve_project_block_for_circuit(
    db: Any,
    body: _CircuitScopeBase,
) -> tuple[UUID, UUID, str, str, str | None, str | None, str | None] | None:
    try:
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
        return (
            scope["area_project_id"],
            scope["area_block_id"],
            scope["native_project_id"],
            scope["native_block_id"],
            scope["net_ver"],
            scope["revision"],
            scope["eco_num"],
        )
    except DomainError:
        pass
    try:
        area_projects, area_blocks, _ = active_area_catalog_rows(db)
        ap, ab = resolve_area_only_project_and_block(
            area_projects, area_blocks, project=body.project, block=body.block
        )
        ap_id = UUID(str(ap["id"]))
        ab_id = UUID(str(ab["id"]))
        native_pid = str((ap.get("payload") or {}).get("sanity_project_id") or ap_id)
        native_bid = str((ab.get("payload") or {}).get("sanity_block_id") or ab_id)
        return (ap_id, ab_id, native_pid, native_bid, body.net_ver, body.revision, body.eco_num)
    except DomainError:
        return None


def _trim_superseded_netlist_digests(
    conn: Any,
    schema: str,
    *,
    project_id: str,
    block_id: str,
    keep_artifact_id: UUID,
    net_ver: str | None,
    revision: str | None,
    source_kind: str,
    has_coords: bool,
    new_depth: int,
) -> None:
    """Detach superseded `digest_shas` on older active `netlist_pack` anchor indices in the same revision."""
    nv_norm = (net_ver or "").strip()
    rev_norm = (revision or "").strip()
    tbl_ok = conn.execute("SELECT to_regclass(%s) IS NOT NULL AS ok", (f"{schema}.di_design_artifact",)).fetchone()
    if should_write_temp_fallback(bool(tbl_ok and tbl_ok["ok"])):
        tr_tbl = sql.Identifier(schema, "di_area_power_tracking_record")
        rows = conn.execute(
            sql.SQL(
                "SELECT id, payload FROM {} WHERE record_type='fp_temp_artifact' AND state='active' "
                "AND payload->>'project_id'=%s AND payload->>'block_id'=%s "
                "AND payload->>'artifact_kind'='other' AND payload->>'view_name'=%s AND id <> %s"
            ).format(tr_tbl),
            (project_id, block_id, NETLIST_INDEX_VIEW, keep_artifact_id),
        ).fetchall()
        for r in rows:
            p = dict(r.get("payload") or {})
            if (str(p.get("net_ver") or "").strip() != nv_norm) or (str(p.get("revision") or "").strip() != rev_norm):
                continue
            m = dict(p.get("metadata") or {})
            if not m.get("digest_shas"):
                continue
            if str(m.get("source_kind") or "def") != source_kind or bool(m.get("has_coords", False)) != bool(has_coords):
                continue
            old_depth = int(m.get("overlay_depth") or 0)
            if new_depth == 0 or old_depth > 0:
                m["digest_shas"] = []
                p["metadata"] = m
                conn.execute(
                    sql.SQL("UPDATE {} SET payload=%s::jsonb, updated_at=GREATEST(created_at, CURRENT_TIMESTAMP) WHERE id=%s").format(tr_tbl),
                    (dumps(p), r["id"]),
                )
        return

    tbl = sql.Identifier(schema, "di_design_artifact")
    rows = conn.execute(
        sql.SQL(
            "SELECT id, net_ver, revision, metadata FROM {} "
            "WHERE project_id=%s AND block_id=%s AND artifact_kind='other' "
            "AND view_name=%s AND state='active' AND id <> %s"
        ).format(tbl),
        (project_id, block_id, NETLIST_INDEX_VIEW, keep_artifact_id),
    ).fetchall()
    for r in rows:
        if (str(r.get("net_ver") or "").strip() != nv_norm) or (str(r.get("revision") or "").strip() != rev_norm):
            continue
        m = dict(r.get("metadata") or {})
        if not m.get("digest_shas"):
            continue
        if str(m.get("source_kind") or "def") != source_kind or bool(m.get("has_coords", False)) != bool(has_coords):
            continue
        old_depth = int(m.get("overlay_depth") or 0)
        if new_depth == 0 or old_depth > 0:
            m["digest_shas"] = []
            conn.execute(
                sql.SQL("UPDATE {} SET metadata=%s::jsonb, updated_at=GREATEST(created_at, CURRENT_TIMESTAMP) WHERE id=%s").format(tbl),
                (dumps(m), r["id"]),
            )


def list_circuit_netlist_anchors(
    db: Any,
    settings: Any,
    body: CircuitNetlistAnchorsInput,
) -> dict[str, Any]:
    """Return active `netlist_pack` overlay anchor candidates (with rolling `digest_shas`) for the same revision."""
    resolved = _resolve_project_block_for_circuit(db, body)
    if resolved is None:
        return {"anchors": [], "max_depth": int(body.max_depth)}
    _, _, native_pid, native_bid, net_ver, revision, cur_eco = resolved
    nv_norm = (net_ver or "").strip()
    rev_norm = (revision or "").strip()
    cur_eco_norm = (cur_eco or "").strip().lower()
    schema = settings.db_schema
    anchors_by_depth: dict[int, dict[str, Any]] = {}
    raw_cands: list[tuple[int, int, dict[str, Any]]] = []
    all_check_shas: list[str] = []

    with db.connect() as conn:
        tbl_ok = conn.execute("SELECT to_regclass(%s) IS NOT NULL AS ok", (f"{schema}.di_design_artifact",)).fetchone()
        use_fb = should_write_temp_fallback(bool(tbl_ok and tbl_ok["ok"]))
        if use_fb:
            tr_tbl = sql.Identifier(schema, "di_area_power_tracking_record")
            rows = conn.execute(
                sql.SQL(
                    "SELECT id, updated_at, created_at, payload FROM {} "
                    "WHERE record_type='fp_temp_artifact' AND state='active' "
                    "AND payload->>'project_id'=%s AND payload->>'block_id'=%s "
                    "AND payload->>'artifact_kind'='other' AND payload->>'view_name'=%s "
                    "ORDER BY COALESCE(updated_at, created_at) DESC LIMIT 200"
                ).format(tr_tbl),
                (native_pid, native_bid, NETLIST_INDEX_VIEW),
            ).fetchall()
            norm_rows = [
                {
                    "net_ver": (r.get("payload") or {}).get("net_ver"),
                    "revision": (r.get("payload") or {}).get("revision"),
                    "eco_num": (r.get("payload") or {}).get("eco_num"),
                    "design_stage": (r.get("payload") or {}).get("design_stage"),
                    "metadata": (r.get("payload") or {}).get("metadata") or {},
                    "sha256_hex": str((r.get("payload") or {}).get("sha256") or "").lower(),
                }
                for r in rows
            ]
        else:
            tbl = sql.Identifier(schema, "di_design_artifact")
            rows = conn.execute(
                sql.SQL(
                    "SELECT id, net_ver, revision, eco_num, design_stage, sha256, metadata FROM {} "
                    "WHERE project_id=%s AND block_id=%s AND artifact_kind='other' "
                    "AND view_name=%s AND state='active' "
                    "ORDER BY COALESCE(updated_at, created_at) DESC LIMIT 200"
                ).format(tbl),
                (native_pid, native_bid, NETLIST_INDEX_VIEW),
            ).fetchall()
            norm_rows = [
                {
                    "net_ver": r.get("net_ver"),
                    "revision": r.get("revision"),
                    "eco_num": r.get("eco_num"),
                    "design_stage": r.get("design_stage"),
                    "metadata": r.get("metadata") or {},
                    "sha256_hex": bytes(r["sha256"]).hex() if r.get("sha256") is not None else "",
                }
                for r in rows
            ]

        for rank_rev, nr in enumerate(norm_rows):
            if nv_norm and str(nr.get("net_ver") or "").strip() != nv_norm:
                continue
            if rev_norm and str(nr.get("revision") or "").strip() != rev_norm:
                continue
            row_eco = str(nr.get("eco_num") or nr.get("design_stage") or "").strip().lower()
            if cur_eco_norm and row_eco == cur_eco_norm:
                continue
            m = nr.get("metadata") or {}
            if not isinstance(m, dict):
                continue
            dshas = [str(s).lower() for s in (m.get("digest_shas") or []) if isinstance(s, str) and len(s) == 64]
            idx_sha = str(m.get("index_sha256") or nr.get("sha256_hex") or "").lower()
            base_sha = str(m.get("base_index_sha256") or idx_sha).lower()
            if not dshas or len(idx_sha) != 64 or len(base_sha) != 64:
                continue
            if str(m.get("source_kind") or "def") != body.source_kind:
                continue
            if bool(m.get("has_coords", False)) != bool(body.has_coords):
                continue
            adepth = int(m.get("overlay_depth") or 0)
            if adepth < 0 or adepth >= int(body.max_depth) or adepth in anchors_by_depth:
                continue
            anc_nets = [int(x) for x in (m.get("ancestor_layer_net_counts") or [])]
            anc_orphs = [int(x) for x in (m.get("ancestor_layer_orphan_counts") or [])]
            if len(anc_nets) != adepth or len(anc_orphs) != adepth:
                continue
            own_nets = int(m.get("own_net_count") if m.get("own_net_count") is not None else (m.get("summary") or {}).get("net_count", 0))
            own_orphs = int(m.get("own_orphan_count") or 0)
            cand = {
                "fp_ver": "/".join(p for p in (str(nr.get("net_ver") or ""), str(nr.get("revision") or ""), str(nr.get("eco_num") or nr.get("design_stage") or "")) if p),
                "eco_num": nr.get("eco_num"),
                "pack_id": str(m.get("pack_id") or ""),
                "index_sha256": idx_sha,
                "base_index_sha256": base_sha,
                "depth": adepth,
                "ancestor_layer_net_counts": anc_nets,
                "ancestor_layer_orphan_counts": anc_orphs,
                "own_net_count": own_nets,
                "own_orphan_count": own_orphs,
                "source_kind": str(m.get("source_kind") or "def"),
                "has_coords": bool(m.get("has_coords", False)),
                "die_bbox_um": m.get("die_bbox_um"),
                "digest_shas": dshas,
                "order_rank": 10_000 - rank_rev,
            }
            anchors_by_depth[adepth] = cand
            raw_cands.append((adepth, rank_rev, cand))
            all_check_shas.append(idx_sha)
            all_check_shas.extend(dshas)

        valid_anchors: list[dict[str, Any]] = []
        if raw_cands:
            existing_shas = _find_existing_zero_ddl_chunks(
                conn,
                schema,
                project_id=native_pid,
                block_id=native_bid,
                pack_family="netlist_pack",
                sha256_list=list(dict.fromkeys(all_check_shas)),
            )
            for _, _, cand in sorted(raw_cands, key=lambda x: (x[0], -x[1]), reverse=True):
                if cand["index_sha256"] in existing_shas and all(s in existing_shas for s in cand["digest_shas"]):
                    valid_anchors.append(cand)

    return {
        "project": body.project,
        "block": body.block,
        "net_ver": net_ver,
        "revision": revision,
        "max_depth": int(body.max_depth),
        "anchors": valid_anchors,
    }


def fetch_circuit_cas_digest_batch(
    db: Any,
    settings: Any,
    body: CircuitCasFetchInput,
) -> bytes:
    """Return requested `DAFPNETL` type=4 (`NLDG` v1) digest shards packed into a `DAFPBAT1` binary batch."""
    resolved = _resolve_project_block_for_circuit(db, body)
    if resolved is None:
        raise DomainError("Project/block scope not found for circuit CAS digest fetch.", code="scope_not_found", status_code=404)
    _, _, native_pid, native_bid, _, _, _ = resolved
    req_shas = list(dict.fromkeys(s.strip().lower() for s in body.sha256s if isinstance(s, str) and len(s.strip()) == 64))
    if not req_shas:
        raise DomainError("At least one valid SHA-256 is required.", code="invalid_request", status_code=422)

    schema = settings.db_schema
    views = [cas_view_name(body.pack_family, s) for s in req_shas]
    prefix = f"cas_chunk:{body.pack_family}:"
    found: dict[str, bytes] = {}
    with db.connect() as conn:
        tbl_ok = conn.execute("SELECT to_regclass(%s) IS NOT NULL AS ok", (f"{schema}.di_design_artifact",)).fetchone()
        if should_write_temp_fallback(bool(tbl_ok and tbl_ok["ok"])):
            import base64

            tr_tbl = sql.Identifier(schema, "di_area_power_tracking_record")
            rows = conn.execute(
                sql.SQL(
                    "SELECT id, payload FROM {} WHERE record_type='fp_temp_artifact' AND state='active' "
                    "AND payload->>'project_id'=%s AND payload->>'block_id'=%s "
                    "AND payload->>'version_id'=%s AND payload->>'artifact_kind'='other' "
                    "AND payload->>'view_name' = ANY(%s)"
                ).format(tr_tbl),
                (native_pid, native_bid, CAS_SENTINEL, views),
            ).fetchall()
            for r in rows:
                p = r.get("payload") or {}
                vn = str(p.get("view_name") or "")
                b64 = p.get("artifact_bytes_b64")
                if vn.startswith(prefix) and isinstance(b64, str):
                    raw_b = base64.b64decode(b64.encode("ascii"))
                    found[vn[len(prefix) :].lower()] = resolve_cas_artifact_bytes(
                        conn,
                        schema,
                        raw_bytes=raw_b,
                        metadata=dict(p.get("metadata") or {}),
                        artifact_id=r.get("id"),
                        project_id=native_pid,
                        block_id=native_bid,
                        pack_family=body.pack_family,
                        artifact_kind="other",
                    )
        else:
            tbl = sql.Identifier(schema, "di_design_artifact")
            rows = conn.execute(
                sql.SQL(
                    "SELECT id, view_name, artifact_bytes, metadata FROM {} "
                    "WHERE project_id=%s AND block_id=%s AND COALESCE(version_id,'')=%s "
                    "AND COALESCE(design_stage,'')=%s AND artifact_kind='other' "
                    "AND view_name = ANY(%s) AND state='active'"
                ).format(tbl),
                (native_pid, native_bid, CAS_SENTINEL, CAS_SENTINEL, views),
            ).fetchall()
            for r in rows:
                vn = str(r.get("view_name") or "")
                if vn.startswith(prefix) and r.get("artifact_bytes") is not None:
                    found[vn[len(prefix) :].lower()] = resolve_cas_artifact_bytes(
                        conn,
                        schema,
                        raw_bytes=bytes(r["artifact_bytes"]),
                        metadata=dict(r.get("metadata") or {}),
                        artifact_id=r.get("id"),
                        project_id=native_pid,
                        block_id=native_bid,
                        pack_family=body.pack_family,
                        artifact_kind="other",
                    )

    entries: list[tuple[str, bytes]] = []
    for sh in req_shas:
        raw = found.get(sh)
        if raw is None:
            raise DomainError(f"Requested netlist digest shard {sh[:12]} not found.", code="digest_not_found", status_code=404)
        _, atype, _ = unpack_netlist_frame(raw)
        if atype != NETLIST_ARTIFACT_TYPE_DIGEST:
            raise DomainError("Circuit CAS fetch endpoint serves NLDG digest artifacts only.", code="forbidden_artifact_type", status_code=403)
        entries.append((sh, raw))
    return pack_cas_chunk_batch(entries)
