"""VWP-bridge Floorplan ingestion facade into `di_design_artifact` + `di_area_power_tracking_record`.

Re-exports all schemas, master SVG/scene ingestion, standard 7-pack ingestion, CAS & `DAFPDLT1`
reverse-delta ingestion, and archived artifact GC entrypoints for `vwp_bridge.area_power.app`
and CLI maintenance (`python -m vwp_bridge.area_power.floorplan_ingest --prune-archived`).
"""
from __future__ import annotations

from .cas_pack_ingest import (
    check_missing_floorplan_cas_chunks,
    fetch_floorplan_cas_digest_batch,
    ingest_floorplan_cas_chunks_batch,
    ingest_floorplan_net_route_pack,
    ingest_floorplan_reverse_deltas_batch,
    list_floorplan_net_route_anchors,
)
from .floorplan_artifact_gc import (
    main,
    prune_archived_floorplan_artifacts,
)
from .floorplan_ingest_schemas import (
    ALLOWED_ARTIFACT_KINDS,
    ALLOWED_MIMES,
    MAX_ARTIFACT_BYTES,
    FloorplanAttachmentInput,
    FloorplanCasBatchInput,
    FloorplanCasFetchInput,
    FloorplanCasMissingInput,
    FloorplanCasReverseDeltaInput,
    FloorplanCellNamePackInput,
    FloorplanCellPackInput,
    FloorplanCtsPackInput,
    FloorplanIngestInput,
    FloorplanNetRouteAnchorsInput,
    FloorplanNetRoutePackInput,
    FloorplanPinPackInput,
    FloorplanPmkPackInput,
    FloorplanRoutingPackInput,
    FloorplanScanPackInput,
    _FloorplanCasPackFamily,
    _StandardPackInputBase,
    _VersionScopeBase,
    _version_record_dedupe_key,
    is_cell_name_pack_enabled,
    is_cell_pack_enabled,
    is_cts_pack_enabled,
    is_net_route_pack_enabled,
    is_pin_pack_enabled,
    is_pmk_pack_enabled,
    is_routing_pack_enabled,
    is_scan_pack_enabled,
)
from .floorplan_scene_ingest import (
    _validate_and_compress_svg,
    ingest_floorplan,
    ingest_floorplan_attachment,
)
from .floorplan_standard_pack_ingest import (
    _STANDARD_PACK_SPECS_BY_FAMILY,
    _StandardPackIngestSpec,
    _ingest_standard_floorplan_pack,
    ingest_floorplan_cell_name_pack,
    ingest_floorplan_cell_pack,
    ingest_floorplan_cts_pack,
    ingest_floorplan_pin_pack,
    ingest_floorplan_pmk_pack,
    ingest_floorplan_routing_pack,
    ingest_floorplan_scan_pack,
)

__all__ = [
    "ALLOWED_ARTIFACT_KINDS",
    "ALLOWED_MIMES",
    "MAX_ARTIFACT_BYTES",
    "FloorplanAttachmentInput",
    "FloorplanCasBatchInput",
    "FloorplanCasFetchInput",
    "FloorplanCasMissingInput",
    "FloorplanCasReverseDeltaInput",
    "FloorplanCellNamePackInput",
    "FloorplanCellPackInput",
    "FloorplanCtsPackInput",
    "FloorplanIngestInput",
    "FloorplanNetRouteAnchorsInput",
    "FloorplanNetRoutePackInput",
    "FloorplanPinPackInput",
    "FloorplanPmkPackInput",
    "FloorplanRoutingPackInput",
    "FloorplanScanPackInput",
    "_FloorplanCasPackFamily",
    "_STANDARD_PACK_SPECS_BY_FAMILY",
    "_StandardPackIngestSpec",
    "_StandardPackInputBase",
    "_VersionScopeBase",
    "_ingest_standard_floorplan_pack",
    "_validate_and_compress_svg",
    "_version_record_dedupe_key",
    "check_missing_floorplan_cas_chunks",
    "fetch_floorplan_cas_digest_batch",
    "ingest_floorplan",
    "ingest_floorplan_attachment",
    "ingest_floorplan_cas_chunks_batch",
    "ingest_floorplan_cell_name_pack",
    "ingest_floorplan_cell_pack",
    "ingest_floorplan_cts_pack",
    "ingest_floorplan_net_route_pack",
    "ingest_floorplan_pin_pack",
    "ingest_floorplan_pmk_pack",
    "ingest_floorplan_reverse_deltas_batch",
    "ingest_floorplan_routing_pack",
    "ingest_floorplan_scan_pack",
    "is_cell_name_pack_enabled",
    "is_cell_pack_enabled",
    "is_cts_pack_enabled",
    "is_net_route_pack_enabled",
    "is_pin_pack_enabled",
    "is_pmk_pack_enabled",
    "is_routing_pack_enabled",
    "is_scan_pack_enabled",
    "list_floorplan_net_route_anchors",
    "main",
    "prune_archived_floorplan_artifacts",
]


if __name__ == "__main__":
    raise SystemExit(main())
