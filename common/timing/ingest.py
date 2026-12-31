"""Shared Timing / STA persistence into di_area_power_tracking_record + di_design_artifact.

Neutral module with no imports from ``oa.*`` or ``vwp_bridge.*`` so both server roles
can persist Tier 1 QoR summaries (`tm_summary`) and `DATIM1` binary packs without
cross-server imports. Kept out of `common/timing/__init__.py` because local `vwp` CLI
environments do not install `psycopg`.

Zero-DDL design:
- Tier 1 QoR summary (`tm_summary`) persists in `di_area_power_tracking_record` using the exact same
  `(project, block, version / net_ver+revision+layout+eco_num)` identity as Area/Power & Floorplan.
- Tier 2/3 binary packs (`DATIM1` gzip) persist in `di_design_artifact` with `artifact_kind='timing_map'`,
  `mime_type='application/octet-stream'`, `STORAGE EXTERNAL` so OA serves raw binary straight to browser.
"""
from __future__ import annotations

from hashlib import sha256
from typing import Any, Literal
from uuid import UUID, uuid4

from psycopg import sql
from pydantic import BaseModel, ConfigDict, Field

from common.area_power.analysis import advisory_lock, existing_dedupe
from common.area_power.errors import DomainError
from common.area_power.jsonutil import digest, dumps
from common.design_steps import format_catalog_fp_ver, format_version_label
from common.floorplan import reject_raw_def_or_lef
from common.floorplan.artifact_store import (
    insert_design_artifact_row,
    resolve_floorplan_scope,
)
from common.floorplan.cas_chunk_store import (
    CasChunkWriteItem,
    find_cas_artifact_parts,
    find_existing_cas_chunks,
    put_cas_chunks_batch,
    read_raw_cas_l0_chunks,
)
from common.floorplan.cas_delta import (
    CAS_REVERSE_DELTA_DEFAULT_STRIDE,
    apply_reverse_deltas_batch,
    inspect_cas_delta_header,
    is_cas_delta_bytes,
    plan_index_reverse_delta,
    plan_reverse_deltas,
)
from common.floorplan.net_route_pack import pack_cas_chunk_batch, unpack_cas_chunk_batch
from common.floorplan.temp_artifact_fallback import should_write_temp_fallback
from common.timing import (
    SignoffSummaryTable,
    TimingDrvSummary,
    TimingPathGroupQor,
    aggregate_timing_kpis,
    build_signoff_summary,
    is_datim2_manifest,
    unpack_timing_pack_header,
    unpack_timing_pack_v2_manifest,
)


class _ScopeBase(BaseModel):
    model_config = ConfigDict(extra="forbid")

    project: str = Field(min_length=1, max_length=200)
    block: str = Field(min_length=1, max_length=200)
    version: str | None = Field(default=None, min_length=1, max_length=200)
    net_ver: str | None = Field(default=None, min_length=1, max_length=200)
    revision: str | None = Field(default=None, min_length=1, max_length=200)
    layout: Literal["PRE", "POST"] | None = None
    eco_num: str | None = Field(default=None, min_length=1, max_length=100)
    source_namespace: str | None = Field(default=None, min_length=1, max_length=500)
    register_version: bool = False
    previous_version: str | None = Field(default=None, min_length=1, max_length=200)
    previous_net_ver: str | None = Field(default=None, min_length=1, max_length=200)
    previous_revision: str | None = Field(default=None, min_length=1, max_length=200)
    previous_layout: Literal["PRE", "POST"] | None = None
    previous_eco_num: str | None = Field(default=None, min_length=1, max_length=100)
    previous_source_namespace: str | None = Field(default=None, min_length=1, max_length=500)


class TimingSummaryIngestInput(_ScopeBase):
    tool_name: str = Field(default="primetime", min_length=1, max_length=100)
    tool_version: str | None = Field(default=None, max_length=100)
    time_unit: Literal["ps", "ns"] = "ps"
    qor_rows: list[TimingPathGroupQor] = Field(default_factory=list, max_length=20000)
    drv_rows: list[TimingDrvSummary] = Field(default_factory=list, max_length=2000)
    signoff_summary: SignoffSummaryTable | None = None
    metadata: dict[str, Any] = Field(default_factory=dict)


class TimingPackIngestInput(_ScopeBase):
    tool_name: str = Field(default="primetime", min_length=1, max_length=100)
    tool_version: str | None = Field(default=None, max_length=100)
    sha256: str = Field(pattern=r"^[0-9a-f]{64}$")
    qor_rows: list[TimingPathGroupQor] | None = Field(default=None, max_length=20000)
    drv_rows: list[TimingDrvSummary] | None = Field(default=None, max_length=2000)
    signoff_summary: SignoffSummaryTable | None = None
    metadata: dict[str, Any] = Field(default_factory=dict)
    rev_chain_len: int = Field(default=0, ge=0, le=64)


class TimingCasMissingInput(_ScopeBase):
    sha256s: list[str] = Field(default_factory=list, max_length=8_192)
    want_reverse_plan: bool = False
    checkpoint_stride: int = Field(default=CAS_REVERSE_DELTA_DEFAULT_STRIDE, ge=2, le=32)
    part_sketches: dict[str, list[str]] | None = None
    part_sizes: dict[str, int] | None = None
    want_index_plan: bool = False
    index_sha256: str | None = Field(default=None, pattern=r"^[0-9a-f]{64}$")


class TimingCasBatchInput(_ScopeBase):
    skip_server_delta: bool = False
    part_sketches: dict[str, list[str]] | None = None
    part_chain_lens: dict[str, int] | None = None


class TimingCasFetchInput(_ScopeBase):
    purpose: Literal["reverse_delta"] = "reverse_delta"
    sha256s: list[str] = Field(default_factory=list, max_length=128)
    artifact_ids: list[str] = Field(default_factory=list, max_length=16)


class TimingCasReverseDeltaInput(_ScopeBase):
    freeze_shas: list[str] = Field(default_factory=list, max_length=4096)
    index_links: list[dict[str, str]] = Field(default_factory=list, max_length=16)
    freeze_index_ids: list[str] = Field(default_factory=list, max_length=16)


def _timing_version_dedupe_key(project_id: UUID, block_id: UUID, version_id: UUID) -> bytes:
    return digest(dumps(["tm_summary", str(project_id), str(block_id), str(version_id)]))


def _upsert_timing_summary(
    db: Any,
    conn: Any,
    scope: dict[str, Any],
    *,
    tool_name: str,
    tool_version: str | None,
    qor_rows: list[dict[str, Any]] | None,
    drv_rows: list[dict[str, Any]] | None,
    timing_pack_meta: dict[str, Any] | None,
    extra_meta: dict[str, Any],
    actor: str,
    signoff_summary: dict[str, Any] | None = None,
) -> dict[str, Any]:
    tm_key = _timing_version_dedupe_key(scope["area_project_id"], scope["area_block_id"], scope["area_version_id"])
    advisory_lock(conn, tm_key)
    existing = existing_dedupe(db, conn, "tm_summary", tm_key, lock=True)
    prev_p = dict(existing["payload"]) if existing and isinstance(existing.get("payload"), dict) else {}

    eff_qor = qor_rows if qor_rows is not None else list(prev_p.get("qor_rows") or [])
    eff_drv = drv_rows if drv_rows is not None else list(prev_p.get("drv_rows") or [])
    eff_pack = timing_pack_meta if timing_pack_meta is not None else prev_p.get("timing_pack")
    merged_meta = {**(prev_p.get("metadata") or {}), **(extra_meta or {})}
    scenario_meta = merged_meta.get("scenario_meta") if isinstance(merged_meta.get("scenario_meta"), dict) else None
    eff_signoff_in = signoff_summary if signoff_summary is not None else prev_p.get("signoff_summary")
    signoff_tbl = build_signoff_summary(
        eff_qor,
        eff_drv,
        scenario_meta=scenario_meta,
        explicit_signoff=eff_signoff_in,
    )
    eff_signoff_dict = signoff_tbl.model_dump(mode="python")

    kpi = aggregate_timing_kpis(
        eff_qor,
        eff_drv,
        scenario_meta=scenario_meta,
        signoff_summary=signoff_tbl,
    )
    stage = scope["stage"]
    fp_ver_tag = format_catalog_fp_ver(
        net_ver=scope["net_ver"],
        revision=scope["revision"],
        layout=scope["layout"],
        eco_num=scope["eco_num"],
    )
    version_label = format_version_label(
        net_ver=scope["net_ver"],
        revision=scope["revision"],
        layout=scope["layout"],
        eco_num=scope["eco_num"],
    )

    payload: dict[str, Any] = {
        "native_project_id": scope["native_project_id"],
        "native_block_id": scope["native_block_id"],
        "native_version_id": scope["native_version_id"],
        "area_project_id": str(scope["area_project_id"]),
        "area_block_id": str(scope["area_block_id"]),
        "area_version_id": str(scope["area_version_id"]),
        "net_ver": scope["net_ver"],
        "revision": scope["revision"],
        "layout": scope["layout"],
        "eco_num": scope["eco_num"],
        "design_stage": stage,
        "fp_ver": fp_ver_tag,
        "version_label": version_label or fp_ver_tag,
        "tool_name": tool_name,
        "tool_version": tool_version,
        "kpi": kpi,
        "signoff_summary": eff_signoff_dict,
        "qor_rows": eff_qor,
        "drv_rows": eff_drv,
        "timing_pack": eff_pack,
        "metadata": merged_meta,
    }

    if existing is not None:
        conn.execute(
            f"UPDATE {db.settings.db_schema}.di_area_power_tracking_record "
            "SET payload=%s::jsonb, revision=revision+1, updated_by=%s, updated_at=CURRENT_TIMESTAMP, state='active' "
            "WHERE id=%s",
            (dumps(payload), actor, existing["id"]),
        )
        tm_id = str(existing["id"])
        rev = int(existing["revision"]) + 1
    else:
        row = db.insert_record(
            conn,
            "tm_summary",
            payload,
            actor,
            project_id=scope["area_project_id"],
            block_id=scope["area_block_id"],
            version_id=scope["area_version_id"],
            dedupe_key=tm_key,
            state="active",
        )
        tm_id = str(row["id"])
        rev = int(row["revision"])

    return {
        "tm_summary_id": tm_id,
        "revision": rev,
        "project_id": str(scope["area_project_id"]),
        "block_id": str(scope["area_block_id"]),
        "version_id": str(scope["area_version_id"]),
        "design_stage": stage,
        "eco_num": scope["eco_num"],
        "kpi": kpi,
        "timing_pack": eff_pack,
    }


def ingest_timing_summary(
    db: Any,
    settings: Any,
    body: TimingSummaryIngestInput,
    actor: str,
) -> dict[str, Any]:
    """Validate and persist Tier 1 Timing QoR/DRV/Signoff summary (Zero-DDL)."""
    if not body.qor_rows and not body.drv_rows and body.signoff_summary is None:
        raise DomainError("At least one QoR row, DRV row, or signoff summary is required.", code="invalid_timing_input", status_code=422)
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
        register=body.register_version,
        previous_version=body.previous_version,
        previous_net_ver=body.previous_net_ver,
        previous_revision=body.previous_revision,
        previous_layout=body.previous_layout,
        previous_eco_num=body.previous_eco_num,
        previous_source_namespace=body.previous_source_namespace,
        actor=actor,
    )
    qor_dicts = [r.model_dump(mode="python") for r in body.qor_rows]
    drv_dicts = [r.model_dump(mode="python") for r in body.drv_rows]
    signoff_dict = body.signoff_summary.model_dump(mode="python") if body.signoff_summary is not None else None
    with db.connect() as conn:
        return _upsert_timing_summary(
            db,
            conn,
            scope,
            tool_name=body.tool_name,
            tool_version=body.tool_version,
            qor_rows=qor_dicts,
            drv_rows=drv_dicts,
            timing_pack_meta=None,
            extra_meta=body.metadata,
            actor=actor,
            signoff_summary=signoff_dict,
        )


def _find_prev_timing_pack_targets(
    conn: Any,
    schema: str,
    *,
    area_project_id: UUID,
    area_block_id: UUID,
    net_ver: str | None,
    revision: str | None,
    cur_eco: str | None,
    want_index_plan: bool = False,
) -> tuple[list[str], dict[str, Any] | None, dict[str, Any] | None]:
    tr_tbl = sql.Identifier(schema, "di_area_power_tracking_record")
    rows = conn.execute(
        sql.SQL(
            "SELECT payload FROM {} WHERE record_type='tm_summary' AND state='active' "
            "AND project_id=%s AND block_id=%s ORDER BY COALESCE(updated_at, created_at) DESC LIMIT 80"
        ).format(tr_tbl),
        (area_project_id, area_block_id),
    ).fetchall()
    nv_norm = (net_ver or "").strip()
    rev_norm = (revision or "").strip()
    cur_eco_norm = (cur_eco or "").strip().lower()
    pref_shas: list[str] = []
    cand_index_ids: list[UUID] = []
    for r in rows:
        p = r.get("payload") or {}
        if not isinstance(p, dict):
            continue
        if nv_norm and str(p.get("net_ver") or "").strip() != nv_norm:
            continue
        if rev_norm and str(p.get("revision") or "").strip() != rev_norm:
            continue
        row_eco = str(p.get("eco_num") or p.get("design_stage") or "").strip().lower()
        if cur_eco_norm and row_eco == cur_eco_norm:
            continue
        tpk = p.get("timing_pack")
        if not isinstance(tpk, dict):
            continue
        if tpk.get("artifact_id"):
            try:
                cand_index_ids.append(UUID(str(tpk["artifact_id"])))
            except (ValueError, TypeError):
                pass
        if not pref_shas:
            for part in tpk.get("parts") or ():
                if isinstance(part, dict) and part.get("sha256"):
                    sh = str(part["sha256"]).lower()
                    if len(sh) == 64:
                        pref_shas.append(sh)
        if pref_shas and not want_index_plan:
            break

    prev_idx: dict[str, Any] | None = None
    ckpt_idx: dict[str, Any] | None = None
    if want_index_plan and cand_index_ids:
        tbl_ok = conn.execute("SELECT to_regclass(%s) IS NOT NULL AS ok", (f"{schema}.di_design_artifact",)).fetchone()
        if tbl_ok and tbl_ok["ok"]:
            art_tbl = sql.Identifier(schema, "di_design_artifact")
            uniq_ids = list(dict.fromkeys(cand_index_ids))
            irows = conn.execute(
                sql.SQL(
                    "SELECT id, encode(sha256, 'hex') AS sha_hex, byte_length, metadata FROM {} "
                    "WHERE id = ANY(%s) AND state='active' "
                    "AND COALESCE(metadata->>'delta_magic', '') <> 'DAFPDLT1'"
                ).format(art_tbl),
                (uniq_ids,),
            ).fetchall()
            by_uid = {ir["id"]: ir for ir in irows}
            for uid in uniq_ids:
                ir = by_uid.get(uid)
                if ir is None:
                    continue
                m = ir.get("metadata") if isinstance(ir.get("metadata"), dict) else {}
                info = {
                    "id": str(ir["id"]),
                    "sha256": str(m.get("sha256") or ir.get("sha_hex") or "").lower(),
                    "byte_length": int(m.get("logical_byte_length") or ir.get("byte_length") or 0),
                    "rev_chain_len": max(0, int(m.get("rev_chain_len") or 0)),
                    "rev_checkpoint": bool(m.get("rev_checkpoint", False)),
                }
                if info["rev_checkpoint"]:
                    if ckpt_idx is None:
                        ckpt_idx = info
                elif prev_idx is None:
                    prev_idx = info
                if prev_idx is not None and ckpt_idx is not None:
                    break
    return pref_shas, prev_idx, ckpt_idx


def check_missing_timing_cas_chunks(
    db: Any,
    settings: Any,
    body: TimingCasMissingInput,
) -> dict[str, Any]:
    """Return which `timing_pack` (`DATIM2`) CAS chunk SHA-256 hashes are missing for `(project, block)` plus reverse plan."""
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
        register=body.register_version,
        previous_version=body.previous_version,
        previous_net_ver=body.previous_net_ver,
        previous_revision=body.previous_revision,
        previous_layout=body.previous_layout,
        previous_eco_num=body.previous_eco_num,
        previous_source_namespace=body.previous_source_namespace,
        actor="system",
    )
    ordered = list(dict.fromkeys(s.strip().lower() for s in body.sha256s if s and len(s.strip()) == 64))
    reverse_plan: dict[str, Any] | None = None
    index_plan: dict[str, Any] | None = None
    with db.connect() as conn:
        backend, existing = find_existing_cas_chunks(
            conn,
            settings.db_schema,
            project_id=scope["native_project_id"],
            block_id=scope["native_block_id"],
            pack_family="timing_pack",
            sha256_hexes=ordered,
        )
        missing = [s for s in ordered if s not in existing]
        if body.want_reverse_plan or body.want_index_plan:
            pref_shas, prev_idx, ckpt_idx = _find_prev_timing_pack_targets(
                conn,
                settings.db_schema,
                area_project_id=scope["area_project_id"],
                area_block_id=scope["area_block_id"],
                net_ver=scope["net_ver"],
                revision=scope["revision"],
                cur_eco=scope["eco_num"],
                want_index_plan=body.want_index_plan,
            )
            if body.want_reverse_plan:
                tbl_ok = conn.execute(
                    "SELECT to_regclass(%s) IS NOT NULL AS ok", (f"{settings.db_schema}.di_design_artifact",)
                ).fetchone()
                use_fb = should_write_temp_fallback(bool(tbl_ok and tbl_ok["ok"]))
                reverse_plan = plan_reverse_deltas(
                    conn,
                    settings.db_schema,
                    project_id=scope["native_project_id"],
                    block_id=scope["native_block_id"],
                    pack_family="timing_pack",
                    all_requested_shas=ordered,
                    missing_shas=missing,
                    part_sketches=body.part_sketches,
                    part_sizes=body.part_sizes,
                    preferred_target_shas=pref_shas,
                    artifact_kind="routing",
                    use_temp_fallback=use_fb,
                    checkpoint_stride=body.checkpoint_stride,
                )
            if body.want_index_plan:
                index_plan = plan_index_reverse_delta(
                    prev_index=prev_idx,
                    ckpt_index=ckpt_idx,
                    new_index_sha=body.index_sha256,
                    checkpoint_stride=body.checkpoint_stride,
                )
    out: dict[str, Any] = {
        "pack_family": "timing_pack",
        "backend": backend,
        "requested_count": len(ordered),
        "existing_count": len(ordered) - len(missing),
        "missing_count": len(missing),
        "missing_sha256s": missing,
    }
    if reverse_plan is not None:
        out["reverse_plan"] = reverse_plan
    if index_plan is not None:
        out["index_plan"] = index_plan
    return out


def fetch_timing_cas_l0_batch(
    db: Any,
    settings: Any,
    body: TimingCasFetchInput,
) -> bytes:
    """Serve raw L0 `timing_pack` CAS parts or index manifests for VWP Reverse Delta (ZERO bridge CPU)."""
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
        register=body.register_version,
        previous_version=body.previous_version,
        previous_net_ver=body.previous_net_ver,
        previous_revision=body.previous_revision,
        previous_layout=body.previous_layout,
        previous_eco_num=body.previous_eco_num,
        previous_source_namespace=body.previous_source_namespace,
        actor="system",
    )
    req_shas = list(dict.fromkeys(s.strip().lower() for s in body.sha256s if isinstance(s, str) and len(s.strip()) == 64))
    req_aids: list[UUID] = []
    for raw_aid in body.artifact_ids or ():
        try:
            req_aids.append(UUID(str(raw_aid)))
        except (ValueError, TypeError):
            pass
    if not req_shas and not req_aids:
        raise DomainError("At least one valid SHA-256 or artifact_id is required.", code="invalid_request", status_code=422)

    entries: list[tuple[str, bytes]] = []
    seen_shas: set[str] = set()
    with db.connect() as conn:
        if req_shas:
            found = read_raw_cas_l0_chunks(
                conn,
                settings.db_schema,
                project_id=scope["native_project_id"],
                block_id=scope["native_block_id"],
                pack_family="timing_pack",
                sha256_hexes=req_shas,
            )
            for sh in req_shas:
                raw = found.get(sh)
                if raw is not None and sh not in seen_shas:
                    seen_shas.add(sh)
                    entries.append((sh, raw))
        if req_aids:
            tbl_ok = conn.execute(
                "SELECT to_regclass(%s) IS NOT NULL AS ok", (f"{settings.db_schema}.di_design_artifact",)
            ).fetchone()
            if tbl_ok and tbl_ok["ok"]:
                tbl = sql.Identifier(settings.db_schema, "di_design_artifact")
                irows = conn.execute(
                    sql.SQL(
                        "SELECT encode(sha256, 'hex') AS sha_hex, artifact_bytes FROM {} "
                        "WHERE id = ANY(%s) AND project_id=%s AND block_id=%s AND artifact_kind='timing_map' "
                        "AND state='active' AND COALESCE(metadata->>'delta_magic', '') <> 'DAFPDLT1'"
                    ).format(tbl),
                    (req_aids, scope["native_project_id"], scope["native_block_id"]),
                ).fetchall()
                for ir in irows:
                    raw = bytes(ir["artifact_bytes"]) if ir.get("artifact_bytes") is not None else b""
                    sh = str(ir.get("sha_hex") or "").lower()
                    if raw and len(sh) == 64 and not is_cas_delta_bytes(raw) and sh not in seen_shas:
                        seen_shas.add(sh)
                        entries.append((sh, raw))
    return pack_cas_chunk_batch(entries)


def ingest_timing_reverse_deltas_batch(
    db: Any,
    settings: Any,
    raw_bytes: bytes,
    filename: str,
    body: TimingCasReverseDeltaInput,
    actor: str,
) -> dict[str, Any]:
    """Commit VWP-computed `DAFPDLT1` reverse deltas for `timing_pack` parts & manifests (ZERO bridge CPU)."""
    reject_raw_def_or_lef(raw_bytes, filename)
    unpacked = unpack_cas_chunk_batch(raw_bytes)
    by_phys_sha: dict[str, bytes] = {psh.lower(): dbytes for psh, dbytes in unpacked}
    consumed_phys: set[str] = set()
    index_entries: list[tuple[UUID, UUID, bytes]] = []
    for lk in body.index_links or ():
        if not isinstance(lk, dict):
            continue
        try:
            t_uid = UUID(str(lk.get("target_artifact_id") or ""))
            b_uid = UUID(str(lk.get("base_artifact_id") or ""))
        except (ValueError, TypeError):
            continue
        d_sha = str(lk.get("delta_sha256") or "").lower()
        dbytes = by_phys_sha.get(d_sha)
        if dbytes is not None and is_cas_delta_bytes(dbytes):
            consumed_phys.add(d_sha)
            index_entries.append((t_uid, b_uid, dbytes))

    part_entries: list[tuple[str, bytes]] = []
    for psh, dbytes in unpacked:
        if psh.lower() in consumed_phys or not is_cas_delta_bytes(dbytes):
            continue
        _, _, orig_sha = inspect_cas_delta_header(dbytes)
        part_entries.append((orig_sha, dbytes))

    freeze_idx_uids: list[UUID] = []
    for raw_fid in body.freeze_index_ids or ():
        try:
            freeze_idx_uids.append(UUID(str(raw_fid)))
        except (ValueError, TypeError):
            pass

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
        register=body.register_version,
        previous_version=body.previous_version,
        previous_net_ver=body.previous_net_ver,
        previous_revision=body.previous_revision,
        previous_layout=body.previous_layout,
        previous_eco_num=body.previous_eco_num,
        previous_source_namespace=body.previous_source_namespace,
        actor=actor,
    )
    with db.connect() as conn:
        tbl_ok = conn.execute(
            "SELECT to_regclass(%s) IS NOT NULL AS ok", (f"{settings.db_schema}.di_design_artifact",)
        ).fetchone()
        use_fb = should_write_temp_fallback(bool(tbl_ok and tbl_ok["ok"]))
        res = apply_reverse_deltas_batch(
            conn,
            settings.db_schema,
            project_id=scope["native_project_id"],
            block_id=scope["native_block_id"],
            pack_family="timing_pack",
            delta_entries=part_entries,
            freeze_shas=body.freeze_shas,
            index_delta_entries=index_entries,
            freeze_index_ids=freeze_idx_uids,
            artifact_kind="routing",
            use_temp_fallback=use_fb,
            actor=actor,
        )
    return {"pack_family": "timing_pack", **res}


def ingest_timing_cas_chunks_batch(
    db: Any,
    settings: Any,
    raw_bytes: bytes,
    filename: str,
    body: TimingCasBatchInput,
    actor: str,
) -> dict[str, Any]:
    """Validate & store a `.fpbat` batch of self-contained `DATIM1` CAS chunks under `pack_family='timing_pack'`."""
    reject_raw_def_or_lef(raw_bytes, filename)
    entries = unpack_cas_chunk_batch(raw_bytes)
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
        register=body.register_version,
        previous_version=body.previous_version,
        previous_net_ver=body.previous_net_ver,
        previous_revision=body.previous_revision,
        previous_layout=body.previous_layout,
        previous_eco_num=body.previous_eco_num,
        previous_source_namespace=body.previous_source_namespace,
        actor=actor,
    )
    items: list[CasChunkWriteItem] = []
    rs_mod = None
    try:
        from common.floorplan._rust_accel import get_rust_accel

        rs_mod = get_rust_accel()
    except Exception:
        rs_mod = None
    if rs_mod is not None and hasattr(rs_mod, "validate_timing_pack_headers_batch_rs") and entries:
        from common.timing.binary_pack import MAX_DATIM_UNCOMPRESSED

        try:
            raw_lens = rs_mod.validate_timing_pack_headers_batch_rs(
                [chunk_b for _, chunk_b in entries], MAX_DATIM_UNCOMPRESSED, 0
            )
        except ValueError as exc:
            raise DomainError(str(exc), code="invalid_timing_pack", status_code=422) from exc
        for (sha_hex, chunk_b), raw_len in zip(entries, raw_lens):
            items.append(
                CasChunkWriteItem(
                    sha256_hex=sha_hex,
                    chunk_bytes=chunk_b,
                    codec=1,
                    raw_byte_length=int(raw_len),
                )
            )
    else:
        for sha_hex, chunk_b in entries:
            hinfo = unpack_timing_pack_header(chunk_b)
            items.append(
                CasChunkWriteItem(
                    sha256_hex=sha_hex,
                    chunk_bytes=chunk_b,
                    codec=1,
                    raw_byte_length=int(hinfo["uncompressed_bytes"]),
                )
            )
    with db.connect() as conn:
        res = put_cas_chunks_batch(
            conn,
            settings.db_schema,
            project_id=scope["native_project_id"],
            block_id=scope["native_block_id"],
            area_project_id=scope["area_project_id"],
            pack_family="timing_pack",
            items=items,
            actor=actor,
            skip_server_delta=bool(body.skip_server_delta),
            part_sketches=body.part_sketches,
            part_chain_lens=body.part_chain_lens,
        )
    return {"pack_family": "timing_pack", **res}


def ingest_timing_pack(
    db: Any,
    settings: Any,
    raw_bytes: bytes,
    filename: str,
    body: TimingPackIngestInput,
    actor: str,
) -> dict[str, Any]:
    """Validate & store a `DATIM1` v1 or `DATIM2` v2 CDC/CAS timing pack + update `tm_summary`."""
    reject_raw_def_or_lef(raw_bytes, filename)
    actual_sha = sha256(raw_bytes).hexdigest()
    if actual_sha != body.sha256:
        raise DomainError("Timing pack SHA-256 mismatch.", code="sha256_mismatch", status_code=422)

    is_v2 = is_datim2_manifest(raw_bytes)
    header_info = unpack_timing_pack_v2_manifest(raw_bytes) if is_v2 else unpack_timing_pack_header(raw_bytes)
    meta = header_info["meta"]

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
        register=body.register_version,
        previous_version=body.previous_version,
        previous_net_ver=body.previous_net_ver,
        previous_revision=body.previous_revision,
        previous_layout=body.previous_layout,
        previous_eco_num=body.previous_eco_num,
        previous_source_namespace=body.previous_source_namespace,
        actor=actor,
    )
    stage = scope["stage"]
    fp_ver_tag = format_catalog_fp_ver(
        net_ver=scope["net_ver"],
        revision=scope["revision"],
        layout=scope["layout"],
        eco_num=scope["eco_num"],
    )
    view_name = f"timing_pack:{actual_sha[:16]}"

    with db.connect() as conn:
        resolved_parts: list[dict[str, Any]] | None = None
        if is_v2:
            raw_parts = meta.get("parts") or []
            needed_shas = [str(p["sha256"]).lower() for p in raw_parts]
            cas_map = find_cas_artifact_parts(
                conn,
                settings.db_schema,
                project_id=scope["native_project_id"],
                block_id=scope["native_block_id"],
                pack_family="timing_pack",
                sha256_hexes=needed_shas,
            )
            missing_shas = [s for s in dict.fromkeys(needed_shas) if s not in cas_map]
            if missing_shas:
                raise DomainError(
                    f"DATIM2 timing pack references {len(missing_shas)} missing CAS chunk(s). Upload missing chunks first.",
                    code="missing_cas_chunks",
                    status_code=422,
                )
            resolved_parts = []
            for p in raw_parts:
                sh = str(p["sha256"]).lower()
                cinfo = cas_map[sh]
                rp_item: dict[str, Any] = {
                    "part_no": int(p["part_no"]),
                    "artifact_id": str(cinfo["id"]),
                    "sha256": sh,
                    "byte_length": int(p["byte_length"]),
                    "endpoint_count": int(p.get("endpoint_count") or 0),
                    "trace_count": int(p.get("trace_count") or 0),
                    "scenario": str(p.get("scenario") or ""),
                    "check_type": str(p.get("check_type") or ""),
                    "path_group": str(p.get("path_group") or ""),
                }
                if p.get("is_envelope") or (rp_item["scenario"] == "__ALL_WORST__" and rp_item["path_group"] == "__ENVELOPE__"):
                    rp_item["is_envelope"] = True
                resolved_parts.append(rp_item)

        art_meta: dict[str, Any] = {
            "format": "DATIM2" if is_v2 else "DATIM1",
            "format_version": 2 if is_v2 else 1,
            "pack_family": "timing_pack",
            "kind": header_info["kind"],
            "sha256": actual_sha,
            "logical_byte_length": len(raw_bytes),
            "delta_depth": 0,
            "rev_chain_len": max(0, int(body.rev_chain_len or 0)),
            "compressed_bytes": header_info["compressed_bytes"],
            "uncompressed_bytes": header_info["uncompressed_bytes"],
            "endpoint_count": meta["endpoint_count"],
            "trace_count": meta["trace_count"],
            "scenarios": meta["scenarios"],
            "check_types": meta["check_types"],
            "path_groups": meta["path_groups"],
        }
        if resolved_parts is not None:
            art_meta["part_count"] = len(resolved_parts)

        art = insert_design_artifact_row(
            conn,
            settings.db_schema,
            artifact_id=uuid4(),
            project_id=scope["native_project_id"],
            block_id=scope["native_block_id"],
            fp_ver=fp_ver_tag,
            version_id=scope["native_version_id"],
            design_stage=stage,
            tool_name=body.tool_name,
            net_ver=scope["net_ver"],
            revision=scope["revision"],
            eco_num=scope["eco_num"],
            layout=scope["layout"],
            area_project_id=scope["area_project_id"],
            area_block_id=scope["area_block_id"],
            area_version_id=scope["area_version_id"],
            area_upload_id=scope["area_upload_id"],
            artifact_kind="timing_map",
            view_name=view_name,
            title=f"Timing pack ({meta['endpoint_count']} endpoints, {meta['trace_count']} traces)",
            caption="",
            metadata=art_meta,
            original_filename=filename,
            mime_type="application/octet-stream",
            width_px=None,
            height_px=None,
            artifact_bytes=raw_bytes,
            thumbnail_bytes=None,
            uploaded_by=actor,
        )
        pack_ref: dict[str, Any] = {
            "format": "DATIM2" if is_v2 else "DATIM1",
            "artifact_id": str(art["id"]),
            "sha256": actual_sha,
            "compressed_bytes": header_info["compressed_bytes"],
            "uncompressed_bytes": header_info["uncompressed_bytes"],
            "endpoint_count": int(meta["endpoint_count"]),
            "trace_count": int(meta["trace_count"]),
            "scenarios": meta["scenarios"],
            "check_types": meta["check_types"],
            "path_groups": meta["path_groups"],
            "deduplicated": bool(art["deduplicated"]),
        }
        if resolved_parts is not None:
            pack_ref["part_count"] = len(resolved_parts)
            pack_ref["envelope_part_count"] = int(meta.get("envelope_part_count") or sum(1 for p in resolved_parts if p.get("is_envelope")))
            pack_ref["envelope_endpoint_count"] = int(meta.get("envelope_endpoint_count") or sum(p["endpoint_count"] for p in resolved_parts if p.get("is_envelope")))
            pack_ref["parts"] = resolved_parts

        qor_dicts = [r.model_dump(mode="python") for r in body.qor_rows] if body.qor_rows is not None else None
        drv_dicts = [r.model_dump(mode="python") for r in body.drv_rows] if body.drv_rows is not None else None
        signoff_dict = body.signoff_summary.model_dump(mode="python") if body.signoff_summary is not None else None
        return _upsert_timing_summary(
            db,
            conn,
            scope,
            tool_name=body.tool_name,
            tool_version=body.tool_version,
            qor_rows=qor_dicts,
            drv_rows=drv_dicts,
            timing_pack_meta=pack_ref,
            extra_meta=body.metadata,
            actor=actor,
            signoff_summary=signoff_dict,
        )


__all__ = [
    "TimingCasBatchInput",
    "TimingCasFetchInput",
    "TimingCasMissingInput",
    "TimingCasReverseDeltaInput",
    "TimingPackIngestInput",
    "TimingSummaryIngestInput",
    "_timing_version_dedupe_key",
    "_upsert_timing_summary",
    "check_missing_timing_cas_chunks",
    "fetch_timing_cas_l0_batch",
    "ingest_timing_cas_chunks_batch",
    "ingest_timing_pack",
    "ingest_timing_reverse_deltas_batch",
    "ingest_timing_summary",
]
