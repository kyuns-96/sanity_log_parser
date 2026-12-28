"""VWP-bridge ingestion for Automated Top Partitioning & Macro Placement:
1) `POST /api/area-power/floorplans/auto-place-input` — stores DAFPOPT1 summary input pack
   into `di_design_artifact` (`artifact_kind='placement_input'`, `mime_type='application/octet-stream'`).
2) `POST /api/area-power/floorplans/pnr-feedback` — asynchronous write-back of external EDA node
   post-route metrics (routed WL, WNS, TNS, post-route DRC) into `di_design_artifact`
   (`artifact_kind='placement_feedback'`, `mime_type='application/json'`).
"""
from __future__ import annotations

from datetime import datetime, timezone
from hashlib import sha256
import json
from typing import Any
from uuid import UUID, uuid4

from psycopg import sql
from pydantic import Field

from common.area_power.errors import DomainError
from common.floorplan.artifact_store import insert_design_artifact_row, resolve_floorplan_scope
from common.floorplan.auto_placement_pack import (
    ARTIFACT_KIND_PLACEMENT_FEEDBACK,
    ARTIFACT_KIND_PLACEMENT_INPUT,
    DEFAULT_INPUT_VIEW_NAME,
    VIEW_PREFIX_FEEDBACK,
    decode_auto_placement_input_pack,
)
from common.floorplan.models import reject_raw_def_or_lef
from vwp_bridge.area_power.floorplan_ingest import _VersionScopeBase


class FloorplanAutoPlaceInputMeta(_VersionScopeBase):
    view_name: str = Field(default=DEFAULT_INPUT_VIEW_NAME, min_length=1, max_length=120)
    sha256: str | None = Field(default=None, pattern="^[0-9a-f]{64}$")
    title: str = Field(default="Auto-Placement Summary Input Pack", max_length=240)


class FloorplanPnrFeedbackInput(_VersionScopeBase):
    decision_id: str | None = Field(default=None, max_length=80)
    job_id: str | None = Field(default=None, max_length=80)
    selected_candidate_id: str = Field(default="", max_length=120)
    proposal_id: str | None = Field(default=None, max_length=80)
    routed_wl_um: float | None = Field(default=None, ge=0.0)
    wns_ns: float | None = None
    tns_ns: float | None = None
    post_route_drc: int | None = Field(default=None, ge=0)
    eda_tool: str = Field(default="innovus", max_length=64)
    stage: str = Field(default="route", max_length=64)
    notes: str = Field(default="", max_length=2000)


def ingest_floorplan_auto_place_input(
    db: Any,
    settings: Any,
    raw_bytes: bytes,
    original_filename: str,
    body: FloorplanAutoPlaceInputMeta,
    actor: str,
) -> dict[str, Any]:
    """Validate and persist a compact DAFPOPT1 summary input pack into `di_design_artifact`."""
    reject_raw_def_or_lef(raw_bytes, original_filename)
    actual_sha = sha256(raw_bytes).hexdigest()
    if body.sha256 and body.sha256 != actual_sha:
        raise DomainError("Uploaded DAFPOPT1 SHA-256 mismatch.", code="sha256_mismatch", status_code=422)

    pack = decode_auto_placement_input_pack(raw_bytes)
    hg = pack.get("hypergraph_summary") or {}
    pdn = pack.get("pdn_spec") or {}
    timing = pack.get("timing_weights") or {}
    canvas = pack.get("canvas") or {}
    meta = {
        "schema_version": int(pack.get("schema_version") or 1),
        "design_name": str(pack.get("design_name") or ""),
        "macro_count": len(hg.get("macros") or []),
        "cluster_count": len(hg.get("soft_clusters") or []),
        "hyperedge_count": len(hg.get("hyperedges") or []),
        "virtual_link_count": len(hg.get("virtual_connections") or []),
        "unplaced_std_cell_count": int(hg.get("unplaced_std_cell_count") or 0),
        "dropped_existing_std_coords": bool(hg.get("dropped_existing_std_coords")),
        "excluded_high_fanout_nets": int(hg.get("excluded_high_fanout_nets") or 0),
        "has_pdn": bool(pdn.get("straps") or pdn.get("snap_pitch_x_um") or pdn.get("snap_pitch_y_um")),
        "has_sdc": bool(timing.get("clocks") or timing.get("critical_paths")),
        "die_bbox": canvas.get("die_bbox"),
        "core_bbox": canvas.get("core_bbox"),
        "pdn_snap_pitch_x_um": pdn.get("snap_pitch_x_um"),
        "pdn_snap_pitch_y_um": pdn.get("snap_pitch_y_um"),
    }

    with db.connect() as conn:
        scope = resolve_floorplan_scope(
            conn,
            settings.db_schema,
            project=body.project,
            block=body.block,
            version=body.version,
            net_ver=body.net_ver,
            revision=body.revision,
            layout=body.layout,
            eco_num=body.eco_num,
            source_namespace=body.source_namespace,
        )
        aid = uuid4()
        res = insert_design_artifact_row(
            conn,
            settings.db_schema,
            artifact_id=aid,
            project_id=scope["project_id"],
            block_id=scope["block_id"],
            version_id=scope["version_id"],
            design_stage=scope["stage"],
            tool_name=body.tool_name or "design_atlas_floorplan",
            net_ver=scope["net_ver"],
            revision=scope["revision"],
            eco_num=scope["eco_num"],
            layout=scope["layout"],
            area_project_id=scope["area_project_id"],
            area_block_id=scope["area_block_id"],
            area_version_id=scope["area_version_id"],
            area_upload_id=scope["area_upload_id"],
            artifact_kind=ARTIFACT_KIND_PLACEMENT_INPUT,
            view_name=body.view_name,
            title=body.title,
            caption=f"DAFPOPT1 summary pack ({meta['macro_count']} macros, {meta['cluster_count']} soft clusters)",
            metadata=meta,
            original_filename=original_filename,
            mime_type="application/octet-stream",
            width_px=None,
            height_px=None,
            artifact_bytes=raw_bytes,
            thumbnail_bytes=None,
            uploaded_by=actor,
        )
        return {
            "artifact_id": str(res["id"]),
            "deduplicated": bool(res.get("deduplicated")),
            "byte_length": int(res.get("byte_length") or len(raw_bytes)),
            "sha256": actual_sha,
            "summary": meta,
        }


def ingest_floorplan_pnr_feedback(
    db: Any,
    settings: Any,
    body: FloorplanPnrFeedbackInput,
    actor: str,
) -> dict[str, Any]:
    """Record asynchronous P&R feedback from an external EDA node into `di_design_artifact` (`placement_feedback`)."""
    now_iso = datetime.now(timezone.utc).isoformat()
    pnr_payload = {
        "routed_wl_um": body.routed_wl_um,
        "wns_ns": body.wns_ns,
        "tns_ns": body.tns_ns,
        "post_route_drc": body.post_route_drc,
        "eda_tool": body.eda_tool,
        "stage": body.stage,
        "recorded_at": now_iso,
        "notes": body.notes,
    }
    schema = settings.db_schema
    with db.connect() as conn:
        scope = resolve_floorplan_scope(
            conn,
            schema,
            project=body.project,
            block=body.block,
            version=body.version,
            net_ver=body.net_ver,
            revision=body.revision,
            layout=body.layout,
            eco_num=body.eco_num,
            source_namespace=body.source_namespace,
        )
        # If decision_id is given and already exists in di_design_artifact, update its metadata & JSON payload in place
        tbl_exists = conn.execute("SELECT to_regclass(%s) IS NOT NULL AS ok", (f"{schema}.di_design_artifact",)).fetchone()
        if body.decision_id and tbl_exists and tbl_exists["ok"]:
            tbl = sql.Identifier(schema, "di_design_artifact")
            view = f"{VIEW_PREFIX_FEEDBACK}{body.decision_id}"
            row = conn.execute(
                sql.SQL(
                    "SELECT id, metadata, artifact_bytes FROM {} "
                    "WHERE project_id=%s AND block_id=%s AND artifact_kind=%s AND view_name=%s AND state='active' "
                    "ORDER BY created_at DESC LIMIT 1"
                ).format(tbl),
                (scope["project_id"], scope["block_id"], ARTIFACT_KIND_PLACEMENT_FEEDBACK, view),
            ).fetchone()
            if row is not None:
                meta = dict(row["metadata"] or {})
                try:
                    full = json.loads(bytes(row["artifact_bytes"]).decode("utf-8"))
                except Exception:
                    full = {}
                full["pnr_feedback"] = pnr_payload
                meta.update({
                    "pnr_status": "recorded",
                    "routed_wl_um": body.routed_wl_um,
                    "wns_ns": body.wns_ns,
                    "tns_ns": body.tns_ns,
                    "post_route_drc": body.post_route_drc,
                    "pnr_recorded_at": now_iso,
                })
                new_bytes = json.dumps(full, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
                new_sha = sha256(new_bytes).digest()
                conn.execute(
                    sql.SQL(
                        "UPDATE {} SET metadata=%s::jsonb, artifact_bytes=%s, byte_length=%s, sha256=%s, updated_at=CURRENT_TIMESTAMP "
                        "WHERE id=%s"
                    ).format(tbl),
                    (json.dumps(meta, ensure_ascii=False), new_bytes, len(new_bytes), new_sha, row["id"]),
                )
                return {
                    "artifact_id": str(row["id"]),
                    "decision_id": body.decision_id,
                    "updated": True,
                    "pnr_feedback": pnr_payload,
                }

        decision_id = body.decision_id or str(uuid4())
        full_doc = {
            "decision_id": decision_id,
            "job_id": body.job_id,
            "selected_candidate_id": body.selected_candidate_id,
            "proposal_id": body.proposal_id,
            "human_edits": [],
            "approval_reason": "",
            "applicability_conditions": "",
            "is_corpus_enabled": False,
            "pnr_feedback": pnr_payload,
        }
        raw_json = json.dumps(full_doc, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        meta = {
            "decision_id": decision_id,
            "job_id": body.job_id,
            "selected_candidate_id": body.selected_candidate_id,
            "proposal_id": body.proposal_id,
            "is_corpus_enabled": False,
            "pnr_status": "recorded",
            "routed_wl_um": body.routed_wl_um,
            "wns_ns": body.wns_ns,
            "tns_ns": body.tns_ns,
            "post_route_drc": body.post_route_drc,
            "pnr_recorded_at": now_iso,
        }
        res = insert_design_artifact_row(
            conn,
            schema,
            artifact_id=uuid4(),
            project_id=scope["project_id"],
            block_id=scope["block_id"],
            version_id=scope["version_id"],
            design_stage=scope["stage"],
            tool_name=body.eda_tool or "eda_node",
            net_ver=scope["net_ver"],
            revision=scope["revision"],
            eco_num=scope["eco_num"],
            layout=scope["layout"],
            area_project_id=scope["area_project_id"],
            area_block_id=scope["area_block_id"],
            area_version_id=scope["area_version_id"],
            area_upload_id=scope["area_upload_id"],
            artifact_kind=ARTIFACT_KIND_PLACEMENT_FEEDBACK,
            view_name=f"{VIEW_PREFIX_FEEDBACK}{decision_id}",
            title=f"EDA P&R Feedback ({body.eda_tool})",
            caption=f"routed_wl={body.routed_wl_um}, wns={body.wns_ns}, tns={body.tns_ns}, drc={body.post_route_drc}",
            metadata=meta,
            original_filename=f"pnr_feedback_{decision_id}.json",
            mime_type="application/json",
            width_px=None,
            height_px=None,
            artifact_bytes=raw_json,
            thumbnail_bytes=None,
            uploaded_by=actor,
        )
        return {
            "artifact_id": str(res["id"]),
            "decision_id": decision_id,
            "updated": False,
            "pnr_feedback": pnr_payload,
        }
