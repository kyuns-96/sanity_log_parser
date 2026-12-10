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

from pydantic import BaseModel, ConfigDict, Field

from common.area_power.analysis import advisory_lock, existing_dedupe
from common.area_power.errors import DomainError
from common.area_power.jsonutil import digest, dumps
from common.db_crypto import encrypt_tracking_payload
from common.design_steps import format_catalog_fp_ver, format_version_label
from common.floorplan import reject_raw_def_or_lef
from common.floorplan.artifact_store import (
    insert_design_artifact_row,
    resolve_floorplan_scope,
)
from common.timing import (
    TimingDrvSummary,
    TimingPathGroupQor,
    aggregate_timing_kpis,
    unpack_timing_pack_header,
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
    metadata: dict[str, Any] = Field(default_factory=dict)


class TimingPackIngestInput(_ScopeBase):
    tool_name: str = Field(default="primetime", min_length=1, max_length=100)
    tool_version: str | None = Field(default=None, max_length=100)
    sha256: str = Field(pattern=r"^[0-9a-f]{64}$")
    qor_rows: list[TimingPathGroupQor] | None = Field(default=None, max_length=20000)
    drv_rows: list[TimingDrvSummary] | None = Field(default=None, max_length=2000)
    metadata: dict[str, Any] = Field(default_factory=dict)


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
) -> dict[str, Any]:
    tm_key = _timing_version_dedupe_key(scope["area_project_id"], scope["area_block_id"], scope["area_version_id"])
    advisory_lock(conn, tm_key)
    existing = existing_dedupe(db, conn, "tm_summary", tm_key, lock=True)
    prev_p = dict(existing["payload"]) if existing and isinstance(existing.get("payload"), dict) else {}

    eff_qor = qor_rows if qor_rows is not None else list(prev_p.get("qor_rows") or [])
    eff_drv = drv_rows if drv_rows is not None else list(prev_p.get("drv_rows") or [])
    eff_pack = timing_pack_meta if timing_pack_meta is not None else prev_p.get("timing_pack")

    kpi = aggregate_timing_kpis(eff_qor, eff_drv)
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
        "qor_rows": eff_qor,
        "drv_rows": eff_drv,
        "timing_pack": eff_pack,
        "metadata": {**(prev_p.get("metadata") or {}), **(extra_meta or {})},
    }

    if existing is not None:
        conn.execute(
            f"UPDATE {db.settings.db_schema}.di_area_power_tracking_record "
            "SET payload=%s::jsonb, revision=revision+1, updated_by=%s, updated_at=CURRENT_TIMESTAMP, state='active' "
            "WHERE id=%s",
            (dumps(encrypt_tracking_payload("tm_summary", payload)), actor, existing["id"]),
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
    """Validate and persist Tier 1 Timing QoR/DRV summary (Zero-DDL)."""
    if not body.qor_rows and not body.drv_rows:
        raise DomainError("At least one QoR row or DRV row is required.", code="invalid_timing_input", status_code=422)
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
        )


def ingest_timing_pack(
    db: Any,
    settings: Any,
    raw_bytes: bytes,
    filename: str,
    body: TimingPackIngestInput,
    actor: str,
) -> dict[str, Any]:
    """Validate & store a `DATIM1` v1 timing pack in `di_design_artifact(artifact_kind='timing_map')` + update `tm_summary`."""
    reject_raw_def_or_lef(raw_bytes, filename)
    actual_sha = sha256(raw_bytes).hexdigest()
    if actual_sha != body.sha256:
        raise DomainError("Timing pack SHA-256 mismatch.", code="sha256_mismatch", status_code=422)
    header_info = unpack_timing_pack_header(raw_bytes)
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
            metadata={
                "format": "DATIM1",
                "format_version": 1,
                "kind": header_info["kind"],
                "sha256": actual_sha,
                "compressed_bytes": header_info["compressed_bytes"],
                "uncompressed_bytes": header_info["uncompressed_bytes"],
                "endpoint_count": meta["endpoint_count"],
                "trace_count": meta["trace_count"],
                "scenarios": meta["scenarios"],
                "check_types": meta["check_types"],
                "path_groups": meta["path_groups"],
            },
            original_filename=filename,
            mime_type="application/octet-stream",
            width_px=None,
            height_px=None,
            artifact_bytes=raw_bytes,
            thumbnail_bytes=None,
            uploaded_by=actor,
        )
        pack_ref = {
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
        qor_dicts = [r.model_dump(mode="python") for r in body.qor_rows] if body.qor_rows is not None else None
        drv_dicts = [r.model_dump(mode="python") for r in body.drv_rows] if body.drv_rows is not None else None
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
        )


__all__ = [
    "TimingPackIngestInput",
    "TimingSummaryIngestInput",
    "_timing_version_dedupe_key",
    "_upsert_timing_summary",
    "ingest_timing_pack",
    "ingest_timing_summary",
]
