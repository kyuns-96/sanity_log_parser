"""Shared `psycopg`-free Standard 7-Pack Registry for VWP CLI & VWP-Bridge Floorplan Ingest.

Centralizes binary frame codecs, file extensions, HTTP endpoints, dry-run summaries, and DB KPI/summary
builders for the 7 standard part+index Floorplan packs:
  `cell_pack`, `cell_name_pack`, `pin_pack`, `pmk_pack`, `cts_pack`, `routing_pack`, `scan_pack`.
"""
from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable

from .cell_name_pack import (
    BuiltCellNamePack,
    CELL_NAME_ARTIFACT_TYPE_INDEX,
    CELL_NAME_ARTIFACT_TYPE_PART,
    CELL_NAME_PACK_FORMAT_VERSION,
    decode_cell_name_index_artifact,
    pack_cell_name_frame,
    unpack_cell_name_frame,
)
from .cell_pack import (
    ARTIFACT_TYPE_INDEX,
    ARTIFACT_TYPE_PART,
    BuiltCellPack,
    CELL_PACK_FORMAT_VERSION,
    decode_index_artifact,
    pack_frame,
    unpack_frame_ex,
)
from .cts_pack import (
    BuiltCtsPack,
    CTS_ARTIFACT_TYPE_INDEX,
    CTS_ARTIFACT_TYPE_PART,
    CTS_PACK_FORMAT_VERSION,
    decode_cts_index_artifact,
    pack_cts_frame,
    unpack_cts_frame,
)
from .pin_pack import (
    BuiltPinPack,
    PIN_ARTIFACT_TYPE_INDEX,
    PIN_ARTIFACT_TYPE_PART,
    PIN_PACK_FORMAT_VERSION,
    decode_pin_index_artifact,
    pack_pin_frame,
    unpack_pin_frame,
)
from .pmk_pack import (
    BuiltPmkPack,
    PMK_ARTIFACT_TYPE_INDEX,
    PMK_ARTIFACT_TYPE_PART,
    PMK_PACK_FORMAT_VERSION,
    decode_pmk_index_artifact,
    pack_pmk_frame,
    unpack_pmk_frame,
)
from .routing_pack import (
    BuiltRoutingPack,
    ROUTING_ARTIFACT_TYPE_INDEX,
    ROUTING_ARTIFACT_TYPE_PART,
    ROUTING_PACK_FORMAT_VERSION,
    decode_routing_index_artifact,
    pack_routing_frame,
    unpack_routing_frame,
)
from .scan_pack import (
    BuiltScanPack,
    SCAN_ARTIFACT_TYPE_INDEX,
    SCAN_ARTIFACT_TYPE_PART,
    SCAN_PACK_FORMAT_VERSION,
    decode_scan_index_artifact,
    pack_scan_frame,
    unpack_scan_frame,
)


def cell_pack_extra_and_kpi(parsed_index: Any, base: dict[str, Any]) -> tuple[dict[str, Any], dict[str, Any]]:
    extra = {
        "cell_count": parsed_index.totals.cell_count,
        "ff_count": parsed_index.totals.ff_count,
        "lat_count": parsed_index.totals.lat_count,
        "hier_depth": parsed_index.hier_depth,
    }
    kpi = {
        "has_cell_pack": True,
        "cell_pack_cell_count": int(extra["cell_count"]),
        "cell_pack_total_bytes": int(base["total_bytes"]),
    }
    return extra, kpi


def cell_name_pack_extra_and_kpi(parsed_index: Any, base: dict[str, Any]) -> tuple[dict[str, Any], dict[str, Any]]:
    extra = {
        "cell_count": parsed_index.totals.cell_count,
        "ff_count": parsed_index.totals.ff_count,
        "lat_count": parsed_index.totals.lat_count,
        "std_count": parsed_index.totals.std_count,
        "parent_count": parsed_index.totals.parent_count,
        "block_count": parsed_index.totals.block_count,
    }
    kpi = {
        "has_cell_name_pack": True,
        "cell_ff_count": int(extra["ff_count"]),
        "cell_lat_count": int(extra["lat_count"]),
        "cell_name_pack_total_bytes": int(base["total_bytes"]),
    }
    return extra, kpi


def pin_pack_extra_and_kpi(parsed_index: Any, base: dict[str, Any]) -> tuple[dict[str, Any], dict[str, Any]]:
    extra = {
        "cell_pack_id": parsed_index.cell_pack_id,
        "pin_layers": list(parsed_index.pin_layers),
        "template_count": parsed_index.totals.template_count,
        "pin_count": parsed_index.totals.pin_count,
        "rect_count": parsed_index.totals.rect_count,
        "poly_count": parsed_index.totals.poly_count,
        "std_cell_count": parsed_index.totals.std_cell_count,
        "mapped_cell_count": parsed_index.totals.mapped_cell_count,
        "macro_count": parsed_index.totals.macro_count,
        "mapped_macro_count": parsed_index.totals.mapped_macro_count,
    }
    kpi = {
        "has_pin_pack": True,
        "pin_pack_template_count": int(extra["template_count"]),
        "pin_pack_total_bytes": int(base["total_bytes"]),
    }
    return extra, kpi


def pmk_pack_extra_and_kpi(parsed_index: Any, base: dict[str, Any]) -> tuple[dict[str, Any], dict[str, Any]]:
    type_counts = {ts.kind: int(ts.count) for ts in parsed_index.type_summaries}
    extra = {
        "cell_count": parsed_index.totals.cell_count,
        "area_um2": parsed_index.totals.area_um2,
        "block_count": len(parsed_index.blocks),
        "type_counts": type_counts,
        "type_summaries": [ts.model_dump(mode="python") for ts in parsed_index.type_summaries],
    }
    kpi = {
        "has_pmk_pack": True,
        "pmk_cell_count": int(extra["cell_count"]),
        "pmk_pack_total_bytes": int(base["total_bytes"]),
    }
    return extra, kpi


def cts_pack_extra_and_kpi(parsed_index: Any, _base: dict[str, Any]) -> tuple[dict[str, Any], dict[str, Any]]:
    extra = {
        "source_tool": parsed_index.source_tool,
        "routing_mode": parsed_index.routing_mode,
        "corner": parsed_index.corner,
        "clock_count": parsed_index.totals.clock_count,
        "bound_count": parsed_index.totals.bound_count,
        "node_count": parsed_index.totals.node_count,
        "sink_count": parsed_index.totals.sink_count,
        "route_seg_count": parsed_index.totals.route_seg_count,
        "max_depth": parsed_index.totals.max_depth,
        "global_worst_skew_ps": parsed_index.totals.global_worst_skew_ps,
        "out_of_bound_sinks": parsed_index.totals.out_of_bound_sinks,
    }
    kpi = {
        "has_cts_pack": True,
        "cts_clock_count": int(extra["clock_count"]),
        "cts_node_count": int(extra["node_count"]),
        "cts_sink_count": int(extra["sink_count"]),
        "cts_max_depth": int(extra["max_depth"]),
        "cts_worst_skew_ps": extra["global_worst_skew_ps"],
        "cts_out_of_bound_sinks": int(extra["out_of_bound_sinks"]),
        "cts_routing_mode": extra["routing_mode"],
    }
    return extra, kpi


def routing_pack_extra_and_kpi(parsed_index: Any, _base: dict[str, Any]) -> tuple[dict[str, Any], dict[str, Any]]:
    extra = {
        "source_tool": parsed_index.source_tool,
        "metric_kind": parsed_index.metric_kind,
        "grid_cols": parsed_index.grid_cols,
        "grid_rows": parsed_index.grid_rows,
        "bin_um_w": parsed_index.bin_um_w,
        "bin_um_h": parsed_index.bin_um_h,
        **(
            {
                "tile_size": parsed_index.tile_size,
                "overview_cols": parsed_index.overview_cols,
                "overview_rows": parsed_index.overview_rows,
                "tile_count": len(parsed_index.tiles),
            }
            if parsed_index.format_version == 2
            else {}
        ),
        "layer_count": parsed_index.totals.layer_count,
        "metal_layer_count": parsed_index.totals.metal_layer_count,
        "total_segments": parsed_index.totals.total_segments,
        "peak_pct": parsed_index.totals.peak_pct,
        "mean_pct": parsed_index.totals.mean_pct,
        "p95_pct": parsed_index.totals.p95_pct,
        "hotspot_bins": parsed_index.totals.hotspot_bins,
        "overflow_bins": parsed_index.totals.overflow_bins,
    }
    kpi = {
        "has_routing_pack": True,
        "routing_peak_pct": int(extra["peak_pct"]),
        "routing_mean_pct": float(extra["mean_pct"]),
        "routing_hotspot_bins": int(extra["hotspot_bins"]),
        "routing_overflow_bins": int(extra["overflow_bins"]),
    }
    return extra, kpi


def scan_pack_extra_and_kpi(parsed_index: Any, _base: dict[str, Any]) -> tuple[dict[str, Any], dict[str, Any]]:
    t = parsed_index.totals
    extra = {
        "source_tool": parsed_index.source_tool,
        "has_scan_def": bool(parsed_index.has_scan_def),
        "occ_count": int(t.occ_count),
        "occ_cluster_count": int(t.occ_cluster_count),
        "occ_clustered_count": int(t.occ_clustered_count),
        "edt_count": int(t.edt_count),
        "wbr_count": int(t.wbr_count),
        "lockup_count": int(t.lockup_count),
        "chain_count": int(t.chain_count),
        "partition_count": int(t.partition_count),
        "total_scan_ffs": int(t.total_scan_ffs),
        "total_scan_bits": int(t.total_scan_bits),
        "total_wirelength_um": float(t.total_wirelength_um),
        "mean_detour_ratio": float(t.mean_detour_ratio),
        "total_long_hops": int(t.total_long_hops),
        "total_cross_macro_hops": int(t.total_cross_macro_hops),
        "imbalance_pct": float(t.imbalance_pct),
    }
    kpi = {
        "has_scan_pack": True,
        "scan_occ_count": int(t.occ_count),
        "scan_occ_cluster_count": int(t.occ_cluster_count),
        "scan_chain_count": int(t.chain_count),
        "scan_cross_macro_hops": int(t.total_cross_macro_hops),
    }
    return extra, kpi


def cell_pack_dry_run_summary(pack_dir: Path, pack: BuiltCellPack) -> dict[str, Any]:
    total_bytes = len(pack.index_bytes) + sum(len(pb) for _, pb, _ in pack.parts)
    cc = pack.index.totals.cell_count
    return {
        "dir": str(pack_dir),
        "pack_id": pack.index.pack_id,
        "format_version": pack.index.format_version,
        "design_stage": pack.index.design_stage,
        "part_count": len(pack.parts),
        "index_bytes": len(pack.index_bytes),
        "total_bytes": total_bytes,
        "bytes_per_cell": round(total_bytes / cc, 2) if cc > 0 else 0.0,
        "cell_count": cc,
        "ff_count": pack.index.totals.ff_count,
        "lat_count": pack.index.totals.lat_count,
        "node_count": len(pack.index.nodes),
        "chunk_count": len(pack.index.chunks),
    }


def cell_name_pack_dry_run_summary(pack_dir: Path, pack: BuiltCellNamePack) -> dict[str, Any]:
    total_bytes = pack.total_bytes
    cc = pack.index.totals.cell_count
    return {
        "dir": str(pack_dir),
        "pack_id": pack.index.pack_id,
        "format_version": pack.index.format_version,
        "design_stage": pack.index.design_stage,
        "part_count": len(pack.parts),
        "block_count": pack.index.totals.block_count,
        "parent_count": pack.index.totals.parent_count,
        "index_bytes": len(pack.index_bytes),
        "total_bytes": total_bytes,
        "bytes_per_cell": round(total_bytes / cc, 2) if cc > 0 else 0.0,
        "cell_count": cc,
        "ff_count": pack.index.totals.ff_count,
        "lat_count": pack.index.totals.lat_count,
        "std_count": pack.index.totals.std_count,
        "uncompressed_bytes": pack.index.totals.uncompressed_bytes,
    }


def pin_pack_dry_run_summary(pack_dir: Path, pack: BuiltPinPack) -> dict[str, Any]:
    return {
        "dir": str(pack_dir),
        "pack_id": pack.index.pack_id,
        "cell_pack_id": pack.index.cell_pack_id,
        "format_version": pack.index.format_version,
        "design_stage": pack.index.design_stage,
        "part_count": len(pack.parts),
        "index_bytes": len(pack.index_bytes),
        "total_bytes": pack.total_bytes,
        "pin_layers": pack.index.pin_layers,
        "coord_gcd_dbu": pack.index.coord_gcd_dbu,
        "totals": pack.index.totals.model_dump(mode="python"),
    }


def pmk_pack_dry_run_summary(pack_dir: Path, pack: BuiltPmkPack) -> dict[str, Any]:
    return {
        "dir": str(pack_dir),
        "pack_id": pack.index.pack_id,
        "format_version": pack.index.format_version,
        "design_stage": pack.index.design_stage,
        "part_count": len(pack.parts),
        "block_count": len(pack.index.blocks),
        "index_bytes": len(pack.index_bytes),
        "total_bytes": pack.total_bytes,
        "type_summaries": [ts.model_dump(mode="python") for ts in pack.index.type_summaries],
        "totals": pack.index.totals.model_dump(mode="python"),
    }


def cts_pack_dry_run_summary(pack_dir: Path, pack: BuiltCtsPack) -> dict[str, Any]:
    return {
        "dir": str(pack_dir),
        "pack_id": pack.index.pack_id,
        "design_stage": pack.index.design_stage,
        "part_count": len(pack.parts),
        "index_bytes": len(pack.index_bytes),
        "total_bytes": pack.total_bytes,
        "totals": pack.index.totals.model_dump(mode="python"),
    }


def routing_pack_dry_run_summary(pack_dir: Path, pack: BuiltRoutingPack) -> dict[str, Any]:
    return {
        "dir": str(pack_dir),
        "pack_id": pack.index.pack_id,
        "design_stage": pack.index.design_stage,
        "grid": f"{pack.index.grid_cols}x{pack.index.grid_rows}",
        "bin_um": [pack.index.bin_um_w, pack.index.bin_um_h],
        "part_count": len(pack.parts),
        "index_bytes": len(pack.index_bytes),
        "total_bytes": pack.total_bytes,
        "layers": [
            {
                "name": l.name,
                "direction": l.direction,
                "pitch_um": l.pitch_um,
                "peak_pct": l.peak_pct,
                "mean_pct": l.mean_pct,
                "p95_pct": l.p95_pct,
                "hotspot_bins": l.hotspot_bins,
                "overflow_bins": l.overflow_bins,
                "compressed_bytes": l.length,
            }
            for l in pack.index.layers
        ],
        "totals": pack.index.totals.model_dump(mode="python"),
    }


def scan_pack_dry_run_summary(pack_dir: Path, pack: BuiltScanPack) -> dict[str, Any]:
    return {
        "dir": str(pack_dir),
        "pack_id": pack.index.pack_id,
        "design_stage": pack.index.design_stage,
        "source_tool": pack.index.source_tool,
        "has_scan_def": pack.index.has_scan_def,
        "part_count": len(pack.parts),
        "index_bytes": len(pack.index_bytes),
        "total_bytes": pack.total_bytes,
        "totals": pack.index.totals.model_dump(mode="python"),
    }


@dataclass(frozen=True, slots=True)
class StandardFloorplanPackEntry:
    key: str
    endpoint: str
    ext: str
    file_tag: str
    default_format_version: int
    dynamic_format_version: bool
    artifact_kind: str
    label: str
    label_lower: str
    title_prefix: str
    env_var: str
    disabled_code: str
    invalid_code: str
    incomplete_code: str
    part_frame_type: int
    index_frame_type: int
    check_frame_version: bool
    unpack_frame: Callable[[bytes], tuple[int, int, Any]]
    pack_index_frame: Callable[[bytes, Any], bytes]
    decode_index: Callable[[bytes], Any]
    pack_cls: Callable[..., Any]
    build_extra_summary_and_kpi: Callable[[Any, dict[str, Any]], tuple[dict[str, Any], dict[str, Any]]]
    build_dry_run_summary: Callable[[Path, Any], dict[str, Any]]


STANDARD_FLOORPLAN_PACKS: tuple[StandardFloorplanPackEntry, ...] = (
    StandardFloorplanPackEntry(
        key="cell_pack",
        endpoint="cell-pack",
        ext="fpcell",
        file_tag="",
        default_format_version=CELL_PACK_FORMAT_VERSION,
        dynamic_format_version=True,
        artifact_kind="placement",
        label="Cell pack",
        label_lower="cell pack",
        title_prefix="Cell pack",
        env_var="FLOORPLAN_CELL_PACK",
        disabled_code="cell_pack_disabled",
        invalid_code="invalid_cell_pack",
        incomplete_code="cell_pack_incomplete",
        part_frame_type=ARTIFACT_TYPE_PART,
        index_frame_type=ARTIFACT_TYPE_INDEX,
        check_frame_version=True,
        unpack_frame=unpack_frame_ex,
        pack_index_frame=lambda payload, idx: pack_frame(ARTIFACT_TYPE_INDEX, payload, format_version=idx.format_version),
        decode_index=decode_index_artifact,
        pack_cls=BuiltCellPack,
        build_extra_summary_and_kpi=cell_pack_extra_and_kpi,
        build_dry_run_summary=cell_pack_dry_run_summary,
    ),
    StandardFloorplanPackEntry(
        key="cell_name_pack",
        endpoint="cell-name-pack",
        ext="fpname",
        file_tag="_names",
        default_format_version=CELL_NAME_PACK_FORMAT_VERSION,
        dynamic_format_version=False,
        artifact_kind="placement",
        label="Cell name pack",
        label_lower="cell name pack",
        title_prefix="Cell name pack",
        env_var="FLOORPLAN_CELL_NAME_PACK",
        disabled_code="cell_name_pack_disabled",
        invalid_code="invalid_cell_name_pack",
        incomplete_code="cell_name_pack_incomplete",
        part_frame_type=CELL_NAME_ARTIFACT_TYPE_PART,
        index_frame_type=CELL_NAME_ARTIFACT_TYPE_INDEX,
        check_frame_version=False,
        unpack_frame=unpack_cell_name_frame,
        pack_index_frame=lambda payload, _idx: pack_cell_name_frame(CELL_NAME_ARTIFACT_TYPE_INDEX, payload),
        decode_index=decode_cell_name_index_artifact,
        pack_cls=BuiltCellNamePack,
        build_extra_summary_and_kpi=cell_name_pack_extra_and_kpi,
        build_dry_run_summary=cell_name_pack_dry_run_summary,
    ),
    StandardFloorplanPackEntry(
        key="pin_pack",
        endpoint="pin-pack",
        ext="fppin",
        file_tag="_pins",
        default_format_version=PIN_PACK_FORMAT_VERSION,
        dynamic_format_version=False,
        artifact_kind="placement",
        label="Pin pack",
        label_lower="pin pack",
        title_prefix="Pin pack",
        env_var="FLOORPLAN_PIN_PACK",
        disabled_code="pin_pack_disabled",
        invalid_code="invalid_pin_pack",
        incomplete_code="pin_pack_incomplete",
        part_frame_type=PIN_ARTIFACT_TYPE_PART,
        index_frame_type=PIN_ARTIFACT_TYPE_INDEX,
        check_frame_version=False,
        unpack_frame=unpack_pin_frame,
        pack_index_frame=lambda payload, _idx: pack_pin_frame(PIN_ARTIFACT_TYPE_INDEX, payload),
        decode_index=decode_pin_index_artifact,
        pack_cls=BuiltPinPack,
        build_extra_summary_and_kpi=pin_pack_extra_and_kpi,
        build_dry_run_summary=pin_pack_dry_run_summary,
    ),
    StandardFloorplanPackEntry(
        key="pmk_pack",
        endpoint="pmk-pack",
        ext="fppmk",
        file_tag="_pmk",
        default_format_version=PMK_PACK_FORMAT_VERSION,
        dynamic_format_version=False,
        artifact_kind="placement",
        label="PMK pack",
        label_lower="PMK pack",
        title_prefix="PMK cell pack",
        env_var="FLOORPLAN_PMK_PACK",
        disabled_code="pmk_pack_disabled",
        invalid_code="invalid_pmk_pack",
        incomplete_code="pmk_pack_incomplete",
        part_frame_type=PMK_ARTIFACT_TYPE_PART,
        index_frame_type=PMK_ARTIFACT_TYPE_INDEX,
        check_frame_version=False,
        unpack_frame=unpack_pmk_frame,
        pack_index_frame=lambda payload, _idx: pack_pmk_frame(PMK_ARTIFACT_TYPE_INDEX, payload),
        decode_index=decode_pmk_index_artifact,
        pack_cls=BuiltPmkPack,
        build_extra_summary_and_kpi=pmk_pack_extra_and_kpi,
        build_dry_run_summary=pmk_pack_dry_run_summary,
    ),
    StandardFloorplanPackEntry(
        key="cts_pack",
        endpoint="cts-pack",
        ext="fpcts",
        file_tag="_cts",
        default_format_version=CTS_PACK_FORMAT_VERSION,
        dynamic_format_version=False,
        artifact_kind="clock_tree",
        label="CTS pack",
        label_lower="CTS pack",
        title_prefix="CTS pack",
        env_var="FLOORPLAN_CTS_PACK",
        disabled_code="cts_pack_disabled",
        invalid_code="invalid_cts_pack",
        incomplete_code="cts_pack_incomplete",
        part_frame_type=CTS_ARTIFACT_TYPE_PART,
        index_frame_type=CTS_ARTIFACT_TYPE_INDEX,
        check_frame_version=False,
        unpack_frame=unpack_cts_frame,
        pack_index_frame=lambda payload, _idx: pack_cts_frame(CTS_ARTIFACT_TYPE_INDEX, payload),
        decode_index=decode_cts_index_artifact,
        pack_cls=BuiltCtsPack,
        build_extra_summary_and_kpi=cts_pack_extra_and_kpi,
        build_dry_run_summary=cts_pack_dry_run_summary,
    ),
    StandardFloorplanPackEntry(
        key="routing_pack",
        endpoint="routing-pack",
        ext="fprtg",
        file_tag="_routing",
        default_format_version=ROUTING_PACK_FORMAT_VERSION,
        dynamic_format_version=True,
        artifact_kind="routing",
        label="Routing pack",
        label_lower="routing pack",
        title_prefix="Routing density pack",
        env_var="FLOORPLAN_ROUTING_PACK",
        disabled_code="routing_pack_disabled",
        invalid_code="invalid_routing_pack",
        incomplete_code="routing_pack_incomplete",
        part_frame_type=ROUTING_ARTIFACT_TYPE_PART,
        index_frame_type=ROUTING_ARTIFACT_TYPE_INDEX,
        check_frame_version=True,
        unpack_frame=unpack_routing_frame,
        pack_index_frame=lambda payload, idx: pack_routing_frame(ROUTING_ARTIFACT_TYPE_INDEX, payload, format_version=idx.format_version),
        decode_index=decode_routing_index_artifact,
        pack_cls=BuiltRoutingPack,
        build_extra_summary_and_kpi=routing_pack_extra_and_kpi,
        build_dry_run_summary=routing_pack_dry_run_summary,
    ),
    StandardFloorplanPackEntry(
        key="scan_pack",
        endpoint="scan-pack",
        ext="fpscan",
        file_tag="_scan",
        default_format_version=SCAN_PACK_FORMAT_VERSION,
        dynamic_format_version=False,
        artifact_kind="placement",
        label="Scan pack",
        label_lower="scan pack",
        title_prefix="Scan review pack",
        env_var="FLOORPLAN_SCAN_PACK",
        disabled_code="scan_pack_disabled",
        invalid_code="invalid_scan_pack",
        incomplete_code="scan_pack_incomplete",
        part_frame_type=SCAN_ARTIFACT_TYPE_PART,
        index_frame_type=SCAN_ARTIFACT_TYPE_INDEX,
        check_frame_version=False,
        unpack_frame=unpack_scan_frame,
        pack_index_frame=lambda payload, _idx: pack_scan_frame(SCAN_ARTIFACT_TYPE_INDEX, payload),
        decode_index=decode_scan_index_artifact,
        pack_cls=BuiltScanPack,
        build_extra_summary_and_kpi=scan_pack_extra_and_kpi,
        build_dry_run_summary=scan_pack_dry_run_summary,
    ),
)

STANDARD_FLOORPLAN_PACK_BY_KEY: dict[str, StandardFloorplanPackEntry] = {
    entry.key: entry for entry in STANDARD_FLOORPLAN_PACKS
}
