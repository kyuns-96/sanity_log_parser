"""Zero-DDL Circuit Netlist (`DAFPNETL`) & SDC (`DAFPSDC1`) Pack Ingestion for VWP Bridge.

Delegates all 3-tier CAS storage, missing checks, L0/digest fetches, and `DAFPDLT1` reverse-delta
commits to `common.floorplan.cas_chunk_store` and `vwp_bridge.area_power.cas_pack_ingest`.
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
from common.circuit.storage_keys import NETLIST_INDEX_VIEW, SDC_INDEX_VIEW, sdc_index_view_name
from common.floorplan.artifact_store import insert_design_artifact_row, resolve_floorplan_scope
from common.floorplan.cas_chunk_store import (
    CasChunkWriteItem,
    find_cas_artifact_parts,
    find_existing_cas_chunks,
    put_cas_chunks_batch,
)
from common.floorplan.cas_delta import (
    CAS_REVERSE_DELTA_DEFAULT_STRIDE,
    is_cas_delta_bytes,
    resolve_cas_artifact_bytes,
)
from common.floorplan.temp_artifact_fallback import should_write_temp_fallback
from .cas_pack_ingest import (
    check_missing_cas_chunks_common,
    fetch_cas_chunks_or_digests_common,
    ingest_cas_chunks_batch_common,
    ingest_cas_reverse_deltas_batch_common,
    resolve_project_block_loose,
    verify_overlay_anchor_candidates,
)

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
    sha256_list: list[str] = Field(default_factory=list, max_length=100_000)
    sha256s: list[str] = Field(default_factory=list, max_length=100_000)
    want_reverse_plan: bool = False
    checkpoint_stride: int = Field(default=CAS_REVERSE_DELTA_DEFAULT_STRIDE, ge=2, le=32)
    part_sketches: dict[str, list[str]] | None = None
    part_sizes: dict[str, int] | None = None
    want_index_plan: bool = False
    index_sha256: str | None = Field(default=None, pattern=r"^[0-9a-f]{64}$")
    mode_name: str = Field(default="", max_length=80)


class CircuitCasPartInput(_CircuitScopeBase):
    pack_family: CircuitPackFamily
    sha256: str = Field(pattern=r"^[0-9a-f]{64}$")
    part_no: int = Field(ge=0)


class CircuitCasBatchInput(_CircuitScopeBase):
    pack_family: CircuitPackFamily
    skip_server_delta: bool = False
    part_sketches: dict[str, list[str]] | None = None
    part_chain_lens: dict[str, int] | None = None


class CircuitPackIndexInput(_CircuitScopeBase):
    pack_id: str = Field(min_length=1, max_length=128)
    sha256: str = Field(pattern=r"^[0-9a-f]{64}$")
    tool_name: str = Field(default="design_atlas_circuit", max_length=120)
    mode_name: str = Field(default="", max_length=80)
    source_label: str = Field(default="", max_length=240)
    digest_shas: list[str] = Field(default_factory=list, max_length=64)
    rev_chain_len: int = Field(default=0, ge=0, le=64)


class CircuitNetlistAnchorsInput(_CircuitScopeBase):
    source_kind: Literal["def", "verilog"] = "def"
    has_coords: bool = True
    max_depth: int = Field(default=NETLIST_MAX_OVERLAY_DEPTH, ge=1, le=8)


class CircuitCasFetchInput(_CircuitScopeBase):
    pack_family: CircuitPackFamily = "netlist_pack"
    purpose: Literal["digest", "reverse_delta"] = "digest"
    sha256s: list[str] = Field(default_factory=list, max_length=128)
    artifact_ids: list[str] = Field(default_factory=list, max_length=16)


class CircuitCasReverseDeltaInput(_CircuitScopeBase):
    pack_family: CircuitPackFamily
    freeze_shas: list[str] = Field(default_factory=list, max_length=4096)
    index_links: list[dict[str, str]] = Field(default_factory=list, max_length=16)
    freeze_index_ids: list[str] = Field(default_factory=list, max_length=16)


def _validate_circuit_part_frame(pack_family: CircuitPackFamily, chunk_payload: bytes) -> dict[str, Any] | None:
    if len(chunk_payload) > MAX_CIRCUIT_PART_BYTES:
        raise DomainError("Circuit pack part exceeds 3.5 MiB limit.", code="file_too_large", status_code=413)
    if pack_family == "netlist_pack":
        _, atype, _ = unpack_netlist_frame(chunk_payload)
        if atype == NETLIST_ARTIFACT_TYPE_PART:
            return {"netlist_frame_type": "part"}
        if atype == NETLIST_ARTIFACT_TYPE_TOMBSTONE:
            decode_netlist_tombstone_artifact(chunk_payload)
            return {"netlist_frame_type": "tombstone"}
        if atype == NETLIST_ARTIFACT_TYPE_DIGEST:
            validate_netlist_digest_artifact(chunk_payload)
            return {"netlist_frame_type": "digest"}
        raise ValueError("Not a valid DAFPNETL part/tombstone/digest frame.")
    _, atype, _ = unpack_sdc_frame(chunk_payload)
    if atype != SDC_ARTIFACT_TYPE_PART:
        raise ValueError("Not a DAFPSDC1 part frame.")
    return None


def _find_prev_circuit_pack_targets(
    conn: Any,
    schema: str,
    *,
    project_id: str,
    block_id: str,
    net_ver: str | None,
    revision: str | None,
    cur_eco: str | None,
    pack_family: CircuitPackFamily,
    mode_name: str = "",
    want_index_plan: bool = False,
) -> tuple[list[str], dict[str, Any] | None, dict[str, Any] | None]:
    """Return `(preferred_target_shas, prev_index_info, ckpt_index_info)` from previous same-revision circuit ECOs."""
    tbl_ok = conn.execute("SELECT to_regclass(%s) IS NOT NULL AS ok", (f"{schema}.di_design_artifact",)).fetchone()
    if should_write_temp_fallback(bool(tbl_ok and tbl_ok["ok"])):
        return [], None, None
    tbl = sql.Identifier(schema, "di_design_artifact")
    idx_view = NETLIST_INDEX_VIEW if pack_family == "netlist_pack" else sdc_index_view_name(mode_name)
    nv_norm = (net_ver or "").strip()
    rev_norm = (revision or "").strip()
    cur_eco_norm = (cur_eco or "").strip().lower()

    rows = conn.execute(
        sql.SQL(
            "SELECT id, net_ver, revision, eco_num, design_stage, encode(sha256, 'hex') AS sha_hex, "
            "byte_length, metadata FROM {} "
            "WHERE project_id=%s AND block_id=%s AND artifact_kind='other' "
            "AND view_name=%s AND state='active' "
            "ORDER BY COALESCE(updated_at, created_at) DESC LIMIT 80"
        ).format(tbl),
        (project_id, block_id, idx_view),
    ).fetchall()

    preferred_shas: list[str] = []
    prev_idx: dict[str, Any] | None = None
    ckpt_idx: dict[str, Any] | None = None
    for r in rows:
        if nv_norm and str(r.get("net_ver") or "").strip() != nv_norm:
            continue
        if rev_norm and str(r.get("revision") or "").strip() != rev_norm:
            continue
        row_eco = str(r.get("eco_num") or r.get("design_stage") or "").strip().lower()
        if cur_eco_norm and row_eco == cur_eco_norm:
            continue
        m = r.get("metadata") if isinstance(r.get("metadata"), dict) else {}
        if not preferred_shas:
            p_shas = m.get("part_shas")
            if isinstance(p_shas, list) and p_shas:
                preferred_shas = [str(s).lower() for s in p_shas if isinstance(s, str) and len(s) == 64]
            else:
                arow = conn.execute(sql.SQL("SELECT artifact_bytes FROM {} WHERE id=%s").format(tbl), (r["id"],)).fetchone()
                if arow and arow.get("artifact_bytes"):
                    try:
                        ib = bytes(arow["artifact_bytes"])
                        if is_cas_delta_bytes(ib):
                            ib = resolve_cas_artifact_bytes(
                                conn,
                                schema,
                                raw_bytes=ib,
                                metadata=m,
                                artifact_id=r["id"],
                                project_id=project_id,
                                block_id=block_id,
                                pack_family=pack_family,
                                artifact_kind="other",
                            )
                        parsed_prev = decode_netlist_index(ib) if pack_family == "netlist_pack" else decode_sdc_index(ib)
                        preferred_shas = [pref.sha256 for pref in parsed_prev.parts]
                    except Exception:
                        pass
        if want_index_plan and m.get("delta_magic") != "DAFPDLT1":
            info = {
                "id": str(r["id"]),
                "sha256": str(m.get("sha256") or m.get("index_sha256") or r.get("sha_hex") or "").lower(),
                "byte_length": int(m.get("logical_byte_length") or r.get("byte_length") or 0),
                "rev_chain_len": max(0, int(m.get("rev_chain_len") or 0)),
                "rev_checkpoint": bool(m.get("rev_checkpoint", False)),
            }
            if info["rev_checkpoint"]:
                if ckpt_idx is None:
                    ckpt_idx = info
            elif prev_idx is None:
                prev_idx = info
        if preferred_shas and (not want_index_plan or (prev_idx is not None and ckpt_idx is not None)):
            break
    return preferred_shas, prev_idx, ckpt_idx


def check_missing_circuit_cas_chunks(db: Any, settings: Any, body: CircuitCasMissingInput) -> dict[str, Any]:
    raw_list = body.sha256s if body.sha256s else body.sha256_list
    normalized = list(dict.fromkeys(s.strip().lower() for s in raw_list if isinstance(s, str) and s.strip()))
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
    want_prev = bool(body.want_reverse_plan or body.want_index_plan)

    def _find_prev(conn: Any) -> tuple[list[str], dict[str, Any] | None, dict[str, Any] | None, None]:
        if not want_prev:
            return [], None, None, None
        pref_shas, prev_idx, ckpt_idx = _find_prev_circuit_pack_targets(
            conn,
            settings.db_schema,
            project_id=scope["native_project_id"],
            block_id=scope["native_block_id"],
            net_ver=scope["net_ver"],
            revision=scope["revision"],
            cur_eco=scope["eco_num"],
            pack_family=body.pack_family,
            mode_name=body.mode_name,
            want_index_plan=body.want_index_plan,
        )
        return pref_shas, prev_idx, ckpt_idx, None

    _, present, missing, reverse_plan, index_plan, _ = check_missing_cas_chunks_common(
        db,
        settings,
        area_project_id=scope["area_project_id"],
        area_block_id=scope["area_block_id"],
        native_project_id=scope["native_project_id"],
        native_block_id=scope["native_block_id"],
        net_ver=scope["net_ver"],
        revision=scope["revision"],
        eco_num=scope["eco_num"],
        pack_family=body.pack_family,
        unique_shas=normalized,
        want_reverse_plan=body.want_reverse_plan,
        want_index_plan=body.want_index_plan,
        checkpoint_stride=body.checkpoint_stride,
        part_sketches=body.part_sketches,
        part_sizes=body.part_sizes,
        index_sha256=body.index_sha256,
        find_prev_targets=_find_prev,
    )
    out: dict[str, Any] = {
        "pack_family": body.pack_family,
        "requested_count": len(normalized),
        "present_count": len(present),
        "missing_sha256": missing,
        "missing_sha256s": missing,
    }
    if reverse_plan is not None:
        out["reverse_plan"] = reverse_plan
    if index_plan is not None:
        out["index_plan"] = index_plan
    return out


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
        item_extra = _validate_circuit_part_frame(body.pack_family, raw_bytes)
    except ValueError as exc:
        raise DomainError(str(exc), code="invalid_circuit_pack", status_code=422) from exc

    meta_extra = {"part_no": body.part_no, **(item_extra or {})}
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
        cas_res = put_cas_chunks_batch(
            conn,
            settings.db_schema,
            project_id=scope["native_project_id"],
            block_id=scope["native_block_id"],
            area_project_id=scope.get("area_project_id"),
            pack_family=body.pack_family,
            items=[CasChunkWriteItem(sha256_hex=actual_sha, chunk_bytes=raw_bytes, codec=1, raw_byte_length=len(raw_bytes))],
            actor=actor,
            extra_meta_by_sha={actual_sha: meta_extra},
        )
        part_hit = find_cas_artifact_parts(
            conn,
            settings.db_schema,
            project_id=scope["native_project_id"],
            block_id=scope["native_block_id"],
            pack_family=body.pack_family,
            sha256_hexes=[actual_sha],
        ).get(actual_sha)
    return {
        "artifact_id": str(part_hit["id"]) if part_hit else str(uuid4()),
        "pack_family": body.pack_family,
        "sha256": actual_sha,
        "deduplicated": bool(cas_res.get("deduplicated")),
        "byte_length": int(part_hit["stored_byte_length"]) if part_hit else int(cas_res.get("stored_bytes") or len(raw_bytes)),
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
    def _validate(idx_i: int, _sha_hex: str, chunk_payload: bytes) -> tuple[int, dict[str, Any] | None]:
        try:
            return 1, _validate_circuit_part_frame(body.pack_family, chunk_payload)
        except ValueError as exc:
            raise DomainError(f"Batch entry #{idx_i}: {exc}", code="invalid_circuit_pack", status_code=422) from exc

    cnt, res = ingest_cas_chunks_batch_common(
        db,
        settings,
        raw_bytes=raw_bytes,
        body=body,
        pack_family=body.pack_family,
        actor=actor,
        validate_entry=_validate,
    )
    return {
        "pack_family": body.pack_family,
        "chunk_count": cnt,
        "inserted_count": int(res.get("stored") or 0),
        "deduplicated_count": int(res.get("deduplicated") or 0),
        "delta_compressed": int(res.get("delta_compressed") or 0),
        "delta_saved_bytes": int(res.get("delta_saved_bytes") or 0),
        **res,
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
        _, present = find_existing_cas_chunks(
            conn,
            settings.db_schema,
            project_id=scope["native_project_id"],
            block_id=scope["native_block_id"],
            pack_family=pack_family,
            sha256_hexes=needed_unique,
        )
        missing = [s for s in needed_unique if s not in present]
        if missing:
            raise DomainError(
                f"Circuit {pack_family} index references {len(missing)} missing CAS part(s).",
                code="incomplete_circuit_pack",
                status_code=422,
            )

        if pack_family == "netlist_pack" and (ov is not None or clean_digest_shas):
            put_cas_chunks_batch(
                conn,
                settings.db_schema,
                project_id=scope["native_project_id"],
                block_id=scope["native_block_id"],
                area_project_id=scope.get("area_project_id"),
                pack_family="netlist_pack",
                items=[CasChunkWriteItem(sha256_hex=actual_sha, chunk_bytes=raw_bytes, codec=1, raw_byte_length=len(raw_bytes))],
                actor=actor,
                skip_server_delta=True,
                extra_meta_by_sha={actual_sha: {"artifact_type": "index"}},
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
            "sha256": actual_sha,
            "logical_byte_length": len(raw_bytes),
            "delta_depth": 0,
            "rev_chain_len": max(0, int(body.rev_chain_len or 0)),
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


def list_circuit_netlist_anchors(
    db: Any,
    settings: Any,
    body: CircuitNetlistAnchorsInput,
) -> dict[str, Any]:
    """Return active `netlist_pack` overlay anchor candidates (with rolling `digest_shas`) for the same revision."""
    resolved = resolve_project_block_loose(db, body)
    if resolved is None:
        return {"anchors": [], "max_depth": int(body.max_depth)}
    _, _, native_pid, native_bid, net_ver, revision, cur_eco = resolved
    nv_norm = (net_ver or "").strip()
    rev_norm = (revision or "").strip()
    cur_eco_norm = (cur_eco or "").strip().lower()
    schema = settings.db_schema
    seen_depths: set[int] = set()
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
            if adepth < 0 or adepth >= int(body.max_depth) or adepth in seen_depths:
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
            seen_depths.add(adepth)
            raw_cands.append((adepth, rank_rev, cand))
            all_check_shas.append(idx_sha)
            all_check_shas.extend(dshas)

        valid_anchors = verify_overlay_anchor_candidates(
            conn,
            schema,
            native_project_id=native_pid,
            native_block_id=native_bid,
            pack_family="netlist_pack",
            raw_cands=raw_cands,
            all_check_shas=all_check_shas,
        )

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
    """Serve either legacy `NLDG` digest shards (`purpose='digest'`) OR raw L0 targets for VWP Reverse Delta (`purpose='reverse_delta'`)."""
    return fetch_cas_chunks_or_digests_common(
        db,
        settings,
        body=body,
        scope_not_found_msg="Project/block scope not found for circuit CAS fetch.",
        allowed_digest_family="netlist_pack",
        digest_only_msg="Digest fetch is only supported for netlist_pack.",
        digest_not_found_prefix="Requested netlist digest shard",
        forbidden_digest_msg="Circuit CAS fetch endpoint serves NLDG digest artifacts only.",
        is_valid_digest_frame=lambda raw: unpack_netlist_frame(raw)[1] == NETLIST_ARTIFACT_TYPE_DIGEST,
        index_artifact_kind="other",
    )


def ingest_circuit_reverse_deltas_batch(
    db: Any,
    settings: Any,
    raw_bytes: bytes,
    filename: str,
    body: CircuitCasReverseDeltaInput,
    actor: str,
) -> dict[str, Any]:
    """Commit VWP-computed `DAFPDLT1` reverse deltas for `netlist_pack`/`sdc_pack` with ZERO bridge CPU."""
    return ingest_cas_reverse_deltas_batch_common(
        db,
        settings,
        raw_bytes=raw_bytes,
        body=body,
        actor=actor,
    )
