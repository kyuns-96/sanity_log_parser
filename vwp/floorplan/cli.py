"""Extract Floorplan SVG + Scene + Cell/CTS/Routing packs locally from DEF/LEF on VWP and upload via VWP-bridge.

SECURITY & DB BOUNDARY:
- Raw DEF/LEF files are parsed strictly locally on VWP and NEVER transmitted over HTTP or stored in PostgreSQL.
- Uses the exact same Design Atlas catalog identity (`--project`, `--block`, `--net-ver`, `--revision`,
  `--layout`, `--eco-num`) as Area/Power & Sanity, with no separate `--step` axis.
  Pass PnR stages (`syn`, `place`, `cts`, `psyn`, `route`, `route_opt`, `chip_finish`) and
  post-`chip_finish` ECOs (`eco00`..`eco99` or any company `eco_num`) directly in `--eco-num`.

Single-step example:
  python -m vwp.floorplan \\
    --project PROJ --block BLK \\
    --net-ver NET_04 --revision rev2 --layout POST --eco-num cts --register-version \\
    --tool fc \\
    --def block.def.gz --lef macros.lef \\
    --url https://vwp-bridge.internal:8081

Split LSF (parse/build) -> Login node (upload) example:
  # 1) On LSF compute node (no bridge network required):
  python -m vwp.floorplan \\
    --project PROJ --block BLK \\
    --net-ver NET_04 --revision rev2 --layout POST --eco-num route --register-version \\
    --tool fc \\
    --def block.def.gz --lef macros.lef \\
    --dry-run-dir ./fp_bundle

  # 2) On Login node (low CPU/RAM, bridge accessible):
  python -m vwp.floorplan \\
    --upload-dir ./fp_bundle \\
    --url https://vwp-bridge.internal:8081
"""
from __future__ import annotations

import argparse
import os
from pathlib import Path
import re
import sys
from typing import Any

import httpx

from common.area_power.jsonutil import dumps
from common.circuit import NETLIST_MAX_OVERLAY_DEPTH
from common.design_steps import format_catalog_fp_ver, normalize_eco_stage
from common.floorplan import (
    BuiltNetRoutePack,
    MAX_HIER_DEPTH,
    MAX_ROUTING_GRID_SIZE,
    MIN_ROUTING_GRID_SIZE,
    NET_ROUTE_MAX_OVERLAY_DEPTH,
)
from common.floorplan.pack_registry import STANDARD_FLOORPLAN_PACKS
from common.floorplan.vwp_reverse_delta import DEFAULT_REVERSE_DELTA_STRIDE
from .bundle_io import (
    BUNDLE_MANIFEST_FILENAME,
    BUNDLE_MANIFEST_FORMAT,
    BUNDLE_MANIFEST_VERSION,
    _BuiltUnifiedNetlistPack,
    _PACK_IO_BY_KEY,
    _load_bist_map_file,
    _load_bundle_dir,
    _parse_extra_image_spec,
    write_dry_run_outputs,
)
from .extract_pipeline import extract_floorplan_from_def
from .uploader import (
    _resolve_or_register_remote_version,
    _upload_standard_pack,
    upload_floorplan_artifacts,
)


def _build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="vwp-floorplan", description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--project", help="Registered project name or native project ID (optional if loaded from --upload-dir manifest)")
    p.add_argument("--block", help="Registered block name or native block ID (optional if loaded from --upload-dir manifest)")
    p.add_argument("--tool", dest="tool_name", help="Optional EDA tool label (e.g. fc, icc2, innovus, dc)")
    p.add_argument("--net-ver", dest="net_ver", help="NET_VER for catalog lookup or version registration")
    p.add_argument("--revision", help="Revision for catalog lookup or version registration")
    p.add_argument("--layout", choices=("PRE", "POST"), help="PRE or POST layout stage (required when creating a new version)")
    p.add_argument("--eco-num", "--eco", dest="eco_num", help="Stage/ECO_NUM (e.g. syn, place, cts, psyn, route, route_opt, chip_finish, eco00..eco99, or any company eco_num)")
    p.add_argument("--source-namespace", dest="source_namespace", help="Optional source_namespace to narrow lookup or register")
    p.add_argument("--version", help="Optional registered native version ID or Area version name for read-only lookup")
    p.add_argument("--register-version", dest="register_version", action=argparse.BooleanOptionalAction, default=None, help="Register (or reuse) net_ver + revision + eco_num under an already OA-registered & Area-bound project/block")
    p.add_argument("--previous-version", dest="previous_version", help="Optional previous version ID lineage (with --register-version)")
    p.add_argument("--previous-net-ver", dest="previous_net_ver", help="Optional previous NET_VER lineage (with --register-version)")
    p.add_argument("--previous-revision", dest="previous_revision", help="Optional previous revision lineage (with --register-version)")
    p.add_argument("--previous-layout", dest="previous_layout", choices=("PRE", "POST"), help="Optional previous layout lineage (with --register-version)")
    p.add_argument("--previous-eco-num", "--previous-eco", dest="previous_eco_num", help="Optional previous ECO_NUM lineage (with --register-version)")
    p.add_argument("--previous-source-namespace", dest="previous_source_namespace", help="Optional previous source_namespace lineage (with --register-version)")
    p.add_argument("--scope-kind", choices=("top", "subblock"), default=None, help="top (Full-chip) or subblock (default: subblock)")
    p.add_argument("--title", default=None, help="Optional snapshot title")
    p.add_argument("--def", dest="def_path", type=Path, help="Local DEF or .def.gz path (parsed locally, NEVER uploaded)")
    p.add_argument("--lef", dest="lef_paths", nargs="*", type=Path, default=[], help="Local LEF or .lef.gz paths for macro sizes / routing rules (parsed locally, NEVER uploaded)")
    p.add_argument("--tech-lef", dest="tech_lef_paths", nargs="*", type=Path, default=[], help="Optional Tech LEF(.gz) paths for exact metal LAYER WIDTH and NONDEFAULTRULE widths (takes precedence over --lef)")
    p.add_argument("--bist-map", dest="bist_map", type=Path, help="Optional JSON or CSV mapping SRAM instances to BIST groups")
    p.add_argument("--auto-bist", dest="auto_bist", action=argparse.BooleanOptionalAction, default=True, help="Auto-detect Tessent MBIST groups locally from DEF/LEF (default: enabled)")
    p.add_argument("--use-corporate-bist", action="store_true", help="Invoke vwp.integration.corporate_floorplan.extract_bist_groups")
    p.add_argument("--use-corporate-classifier", action="store_true", help="Require vwp.integration.corporate_floorplan.create_macro_classifier()")
    p.add_argument("--use-corporate-cell-classifier", action="store_true", help="Require vwp.integration.corporate_floorplan.create_cell_classifier()")
    p.add_argument("--extra-image", dest="extra_images", action="append", default=[], metavar="KIND:VIEW:PATH", help="Optional auxiliary PNG/WebP/JPEG screenshot (e.g. congestion:routing_cong:./cong.png)")
    p.add_argument("--dry-run-dir", dest="dry_run_dir", type=Path, help="Write complete anonymized upload bundle into DIR and exit without HTTP upload")
    p.add_argument("--upload-dir", dest="upload_dir", type=Path, help="Upload pre-built anonymized bundle or --dry-run-* directory to VWP-bridge without DEF/LEF parsing")
    p.add_argument("--upload-cell-pack", dest="upload_cell_pack", type=Path, help="Upload pre-built cell pack directory without DEF/LEF parsing")
    p.add_argument("--upload-cell-name-pack", dest="upload_cell_name_pack", type=Path, help="Upload pre-built cell name pack directory without DEF/LEF parsing")
    p.add_argument("--upload-pin-pack", dest="upload_pin_pack", type=Path, help="Upload pre-built DAFPPIN1 pin pack directory without DEF/LEF parsing")
    p.add_argument("--upload-pmk-pack", dest="upload_pmk_pack", type=Path, help="Upload pre-built DAFPPMK1 PMK cell overlay pack directory without DEF/LEF parsing")
    p.add_argument("--upload-cts-pack", dest="upload_cts_pack", type=Path, help="Upload pre-built CTS pack directory without DEF/LEF parsing")
    p.add_argument("--upload-routing-pack", dest="upload_routing_pack", type=Path, help="Upload pre-built routing pack directory without DEF/LEF parsing")
    p.add_argument("--upload-scan-pack", dest="upload_scan_pack", type=Path, help="Upload pre-built DAFPSCAN scan review pack directory without DEF/LEF parsing")
    p.add_argument("--upload-net-route-pack", dest="upload_net_route_pack", type=Path, help="Upload pre-built DAFPNET1 net-route pack directory via CAS chunk dedup")
    p.add_argument("--upload-netlist-pack", "--upload-connectivity-pack", dest="upload_netlist_pack", type=Path, help="Upload pre-built unified DAFPNETL v2 netlist pack directory via CAS chunk dedup")
    p.add_argument("--dry-run-svg", dest="dry_run_svg", type=Path, help="Write extracted SVG locally and exit without HTTP upload")
    p.add_argument("--cell-pack", dest="cell_pack", action=argparse.BooleanOptionalAction, default=True, help="Extract and upload std-cell placement pack (default: enabled)")
    p.add_argument("--cell-name-pack", dest="cell_name_pack", action=argparse.BooleanOptionalAction, default=True, help="Extract and upload std-cell name/coord/FF-LAT-STD lookup pack (default: enabled)")
    p.add_argument("--pin-pack", dest="pin_pack", action=argparse.BooleanOptionalAction, default=True, help="Extract and upload anonymized DAFPPIN1 physical pin geometry + orient pack (default: enabled)")
    p.add_argument("--pmk-pack", dest="pmk_pack", action=argparse.BooleanOptionalAction, default=True, help="Extract and upload on-demand DAFPPMK1 PMK cell overlay pack (default: enabled)")
    p.add_argument("--cell-hier-depth", dest="cell_hier_depth", type=int, default=2, help=f"Std-cell hierarchy node depth for cell pack (1..{MAX_HIER_DEPTH}, default: 2)")
    p.add_argument("--dry-run-cell-pack", dest="dry_run_cell_pack", type=Path, help="Write extracted cell pack index/parts locally into DIR and exit")
    p.add_argument("--dry-run-cell-name-pack", dest="dry_run_cell_name_pack", type=Path, help="Write extracted cell name pack index/parts locally into DIR and exit")
    p.add_argument("--dry-run-pin-pack", dest="dry_run_pin_pack", type=Path, help="Write extracted DAFPPIN1 pin pack index/parts locally into DIR and exit")
    p.add_argument("--dry-run-pmk-pack", dest="dry_run_pmk_pack", type=Path, help="Write extracted DAFPPMK1 PMK pack index/parts locally into DIR and exit")
    p.add_argument("--cts-pack", dest="cts_pack", action=argparse.BooleanOptionalAction, default=True, help="Extract and upload anonymized CTS clock tree pack (default: enabled)")
    p.add_argument("--cts-dump", dest="cts_dump", type=Path, help="Optional local CTS dump (JSON/TSV/.gz)")
    p.add_argument("--cts-bounds", dest="cts_bounds", type=Path, help="Optional extra Floorplan bounds JSON/TSV(.gz)")
    p.add_argument("--cts-routing", dest="cts_routing", choices=("full", "trunk", "none"), default="full", help="Clock routing extraction level (default: full)")
    p.add_argument("--cts-clock-policy", dest="cts_clock_policy", choices=("auto", "sdc_strict", "include_inferred"), default="auto", help="Clock extraction policy when SDC clock specs exist")
    p.add_argument("--use-corporate-cts-extractor", action="store_true", help="Require vwp.integration.corporate_floorplan.create_cts_extractor()")
    p.add_argument("--dry-run-cts-pack", dest="dry_run_cts_pack", type=Path, help="Write extracted CTS pack index/parts locally into DIR and exit")
    p.add_argument("--routing-pack", dest="routing_pack", action=argparse.BooleanOptionalAction, default=True, help="Extract and upload anonymized routing density pack")
    p.add_argument("--routing-grid", dest="routing_grid", type=str, default="auto", help=f"Routing density raster resolution ('auto' or int {MIN_ROUTING_GRID_SIZE}..{MAX_ROUTING_GRID_SIZE}; default: auto)")
    p.add_argument("--routing-dump", dest="routing_dump", type=Path, help="Optional local EDA congestion dump (JSON/TSV/.gz)")
    p.add_argument("--dry-run-routing-pack", dest="dry_run_routing_pack", type=Path, help="Write extracted routing density pack index/parts locally into DIR and exit")
    p.add_argument("--scan-pack", dest="scan_pack", action=argparse.BooleanOptionalAction, default=True, help="Extract and upload DAFPSCAN OCC/DFT & Scan Chain review pack")
    p.add_argument("--scan-def", dest="scan_def_paths", nargs="*", type=Path, default=[], help="Optional standalone Scan DEF paths containing SCANCHAINS")
    p.add_argument("--scan-map", dest="scan_map", type=Path, help="Optional JSON mapping DFT/Scan elements and optional scan_defs")
    p.add_argument("--occ-cluster-threshold", dest="occ_cluster_threshold", type=float, default=None, help="Optional OCC inter-cluster distance threshold in microns")
    p.add_argument("--use-corporate-scan-resolver", action="store_true", help="Require vwp.integration.corporate_floorplan.create_scan_resolver()")
    p.add_argument("--dry-run-scan-pack", dest="dry_run_scan_pack", type=Path, help="Write extracted DAFPSCAN scan pack index/parts locally into DIR and exit")
    p.add_argument("--net-route-pack", dest="net_route_pack", action=argparse.BooleanOptionalAction, default=True, help="Extract and upload CDC-chunked DAFPNET1 data-route pack (default: enabled)")
    p.add_argument("--net-route-include-clock", dest="net_route_include_clock", action="store_true", default=False, help="Include USE CLOCK nets in DAFPNET1")
    p.add_argument("--net-route-codec", dest="net_route_codec", choices=("zlib", "lzma"), default="zlib", help="DAFPNET1 chunk compression codec (default: zlib)")
    p.add_argument("--reverse-delta", dest="reverse_delta", action=argparse.BooleanOptionalAction, default=True, help="Compute DAFPDLT1 Reverse Deltas in parallel on VWP for all packs + indices (default: enabled)")
    p.add_argument("--reverse-delta-stride", dest="reverse_delta_stride", type=int, default=DEFAULT_REVERSE_DELTA_STRIDE, help=f"Skip-checkpoint stride for reverse delta chains (default: {DEFAULT_REVERSE_DELTA_STRIDE})")
    p.add_argument("--cas-cache-dir", dest="cas_cache_dir", type=Path, default=None, help="Optional local disk cache directory for L0 CAS chunks")
    p.add_argument("--no-cas-cache", dest="no_cas_cache", action="store_true", default=False, help="Disable local disk CAS chunk cache on VWP")
    p.add_argument("--net-route-overlay", dest="net_route_overlay", action=argparse.BooleanOptionalAction, default=False, help="Legacy forward-overlay mode for net-route packs")
    p.add_argument("--net-route-max-depth", dest="net_route_max_depth", type=int, default=NET_ROUTE_MAX_OVERLAY_DEPTH, help=f"Maximum overlay chain depth when --net-route-overlay is enabled (default: {NET_ROUTE_MAX_OVERLAY_DEPTH})")
    p.add_argument("--net-route-base-dir", dest="net_route_base_dirs", action="append", type=Path, default=[], help="Optional prior local dry-run net_route_pack directory for offline overlay chaining")
    p.add_argument("--use-corporate-via-resolver", action="store_true", help="Require vwp.integration.corporate_floorplan.create_via_layer_resolver()")
    p.add_argument("--use-corporate-top-bus-resolver", action="store_true", help="Require corporate TOP bus resolver")
    p.add_argument("--use-corporate-block-bus-resolver", action="store_true", help="Require vwp.integration.corporate_floorplan.create_block_bus_resolver()")
    p.add_argument("--dry-run-net-route-pack", dest="dry_run_net_route_pack", type=Path, help="Write extracted DAFPNET1 net-route pack index/chunks locally into DIR and exit")
    p.add_argument("--netlist-pack", "--connectivity-pack", dest="netlist_pack", action=argparse.BooleanOptionalAction, default=True, help="Extract and upload unified CDC/CAS DAFPNETL v2 netlist pack (default: enabled)")
    p.add_argument("--netlist-overlay", dest="netlist_overlay", action=argparse.BooleanOptionalAction, default=False, help="Legacy forward-overlay mode for DAFPNETL v2 netlist packs")
    p.add_argument("--netlist-max-depth", dest="netlist_max_depth", type=int, default=NETLIST_MAX_OVERLAY_DEPTH, help=f"Maximum overlay chain depth for netlist packs (default: {NETLIST_MAX_OVERLAY_DEPTH})")
    p.add_argument("--netlist-base-dir", dest="netlist_base_dirs", action="append", type=Path, default=[], help="Optional prior local dry-run netlist_pack directory for offline overlay chaining")
    p.add_argument("--dry-run-netlist-pack", "--dry-run-connectivity-pack", dest="dry_run_netlist_pack", type=Path, help="Write extracted unified DAFPNETL v2 netlist pack index/chunks locally into DIR and exit")
    p.add_argument("--pdn-spec", dest="pdn_spec_path", type=Path, default=None, help="Optional local PDN config (.tcl/.json/DEF SPECIALNETS) parsed statically")
    p.add_argument("--auto-place-input", dest="auto_place_input", action=argparse.BooleanOptionalAction, default=False, help="Extract and upload compact DAFPOPT1 summary input pack")
    p.add_argument("--ignore-existing-cells", dest="ignore_existing_cells", action=argparse.BooleanOptionalAction, default=True, help="Clean-Slate mode when building DAFPOPT1 summary pack (default: enabled)")
    p.add_argument("--dry-run-auto-place-input", dest="dry_run_auto_place_input", type=Path, default=None, help="Write extracted DAFPOPT1 summary input pack to FILE and exit")
    p.add_argument("--upload-auto-place-input", dest="upload_auto_place_input", type=Path, default=None, help="Upload a pre-built DAFPOPT1 summary input pack FILE via VWP-bridge")
    p.add_argument("--workers", type=int, default=None, help="Parallel worker processes for large uncompressed DEF parsing (default: auto)")
    p.add_argument("--url", default=os.environ.get("AREA_POWER_SERVER_URL"), help="VWP-bridge base URL (or AREA_POWER_SERVER_URL)")
    p.add_argument("--timeout", type=float, default=180.0, help="HTTP timeout seconds")
    return p


def _clean_opt_str(value: Any) -> str | None:
    if isinstance(value, str):
        s = value.strip()
        return s or None
    return None


def _merge_bundle_identity(args: argparse.Namespace, bundle_identity: dict[str, Any]) -> None:
    """Fill unset CLI catalog/metadata args from a bundle `manifest.json` while allowing explicit CLI overrides."""
    cli_has_version = bool(_clean_opt_str(args.version))
    cli_has_net_ver = bool(_clean_opt_str(args.net_ver))

    if args.register_version is None and "register_version" in bundle_identity:
        args.register_version = bool(bundle_identity.get("register_version"))

    for attr in ("project", "block", "tool_name", "source_namespace", "scope_kind", "title"):
        if getattr(args, attr, None) is None and attr in bundle_identity:
            setattr(args, attr, bundle_identity.get(attr))

    if args.register_version:
        for attr in ("previous_version", "previous_net_ver", "previous_revision", "previous_layout", "previous_eco_num", "previous_source_namespace"):
            if getattr(args, attr, None) is None and attr in bundle_identity:
                setattr(args, attr, bundle_identity.get(attr))

    if not cli_has_version:
        for attr in ("net_ver", "revision", "layout", "eco_num"):
            if getattr(args, attr, None) is None and attr in bundle_identity:
                setattr(args, attr, bundle_identity.get(attr))
    if not cli_has_net_ver and args.version is None and "version" in bundle_identity:
        args.version = bundle_identity.get("version")


def _validate_catalog_args(args: argparse.Namespace) -> str | None:
    if not _clean_opt_str(args.project) or not _clean_opt_str(args.block):
        return "--project and --block are required (pass on CLI or load via --upload-dir with manifest.json)."
    has_prev = any(
        _clean_opt_str(getattr(args, attr, None))
        for attr in ("previous_version", "previous_net_ver", "previous_revision", "previous_layout", "previous_eco_num", "previous_source_namespace")
    )
    if args.register_version:
        if _clean_opt_str(args.version):
            return "--register-version uses --net-ver, --revision, and --eco-num, not --version."
        if not _clean_opt_str(args.net_ver) or not _clean_opt_str(args.revision) or not _clean_opt_str(args.eco_num):
            return "--register-version requires --net-ver, --revision, and --eco-num."
    else:
        if has_prev:
            return "Previous version lineage flags (--previous-*) require --register-version."
        if not _clean_opt_str(args.net_ver) and not _clean_opt_str(args.version):
            return "Provide --net-ver (with --revision) or --version to identify the target catalog version."
    return None


def main(argv: list[str] | None = None) -> int:
    args = _build_parser().parse_args(argv)
    upload_pack_attrs = (*(f"upload_{e.key}" for e in STANDARD_FLOORPLAN_PACKS), "upload_net_route_pack", "upload_netlist_pack", "upload_auto_place_input")
    dry_pack_attrs = (*(f"dry_run_{e.key}" for e in STANDARD_FLOORPLAN_PACKS), "dry_run_net_route_pack", "dry_run_netlist_pack", "dry_run_auto_place_input")

    is_upload_mode = bool(args.upload_dir or any(getattr(args, a, None) for a in upload_pack_attrs[:-1]))
    is_dry_run = bool(args.dry_run_dir or args.dry_run_svg or any(getattr(args, a, None) for a in dry_pack_attrs))

    if is_upload_mode and (args.def_path or is_dry_run):
        print("--upload-* options cannot be combined with --def or --dry-run-*.", file=sys.stderr)
        return 2
    if not is_upload_mode and not args.def_path and not args.extra_images:
        print("Provide --def (for vector extraction), --extra-image, or --upload-dir/--upload-*-pack.", file=sys.stderr)
        return 2
    if args.cell_hier_depth < 1 or args.cell_hier_depth > MAX_HIER_DEPTH:
        print(f"--cell-hier-depth must be between 1 and {MAX_HIER_DEPTH}.", file=sys.stderr)
        return 2

    raw_rg = str(args.routing_grid or "auto").strip().lower()
    if raw_rg == "auto":
        routing_grid_opt: int | None = None
    else:
        try:
            rg_int = int(raw_rg)
        except ValueError:
            print(f"--routing-grid must be 'auto' or an integer between {MIN_ROUTING_GRID_SIZE} and {MAX_ROUTING_GRID_SIZE}.", file=sys.stderr)
            return 2
        if rg_int < MIN_ROUTING_GRID_SIZE or rg_int > MAX_ROUTING_GRID_SIZE:
            print(f"--routing-grid must be between {MIN_ROUTING_GRID_SIZE} and {MAX_ROUTING_GRID_SIZE}.", file=sys.stderr)
            return 2
        routing_grid_opt = rg_int

    if (args.dry_run_svg or any(getattr(args, a, None) for a in dry_pack_attrs)) and not args.def_path:
        print("--dry-run-svg / --dry-run-*-pack options require --def.", file=sys.stderr)
        return 2
    if not is_dry_run and not args.url:
        print("VWP-bridge URL required (--url or AREA_POWER_SERVER_URL).", file=sys.stderr)
        return 2

    scene_dict: dict[str, Any] | None = None
    svg_bytes: bytes | None = None
    standard_packs: dict[str, Any] = {e.key: None for e in STANDARD_FLOORPLAN_PACKS}
    built_net_route_pack: BuiltNetRoutePack | None = None
    built_netlist_pack: _BuiltUnifiedNetlistPack | None = None
    built_auto_place_input_bytes: bytes | None = None
    attachments_to_upload: list[tuple[str, str, str, str, bytes]] = []

    if is_upload_mode:
        bundle_identity: dict[str, Any] = {}
        try:
            if args.upload_dir:
                (
                    bundle_identity,
                    svg_bytes,
                    scene_dict,
                    standard_packs["cell_pack"],
                    standard_packs["cell_name_pack"],
                    standard_packs["pin_pack"],
                    standard_packs["pmk_pack"],
                    standard_packs["cts_pack"],
                    standard_packs["routing_pack"],
                    standard_packs["scan_pack"],
                    built_net_route_pack,
                    built_netlist_pack,
                    bundle_atts,
                ) = _load_bundle_dir(
                    args.upload_dir,
                    want_cell_pack=bool(args.cell_pack and not args.upload_cell_pack),
                    want_cell_name_pack=bool(args.cell_name_pack and not args.upload_cell_name_pack),
                    want_pin_pack=bool(args.pin_pack and not args.upload_pin_pack),
                    want_pmk_pack=bool(args.pmk_pack and not args.upload_pmk_pack),
                    want_cts_pack=bool(args.cts_pack and not args.upload_cts_pack),
                    want_routing_pack=bool(args.routing_pack and not args.upload_routing_pack),
                    want_scan_pack=bool(args.scan_pack and not args.upload_scan_pack),
                    want_net_route_pack=bool(args.net_route_pack and not args.upload_net_route_pack),
                    want_netlist_pack=bool(args.netlist_pack and not args.upload_netlist_pack),
                )
                attachments_to_upload.extend(bundle_atts)
            for entry in STANDARD_FLOORPLAN_PACKS:
                up_dir = getattr(args, f"upload_{entry.key}", None)
                if up_dir:
                    standard_packs[entry.key] = _PACK_IO_BY_KEY[entry.key].load_dir(up_dir)
            if args.upload_net_route_pack:
                built_net_route_pack = _PACK_IO_BY_KEY["net_route_pack"].load_dir(args.upload_net_route_pack)
            if args.upload_netlist_pack:
                built_netlist_pack = _PACK_IO_BY_KEY["netlist_pack"].load_dir(args.upload_netlist_pack)
            if args.upload_auto_place_input:
                built_auto_place_input_bytes = args.upload_auto_place_input.read_bytes()
            for spec in args.extra_images:
                attachments_to_upload.append(_parse_extra_image_spec(spec))
        except Exception as exc:
            print(f"Failed to load upload artifact: {exc}", file=sys.stderr)
            return 2

        if (
            svg_bytes is None
            and all(v is None for v in standard_packs.values())
            and built_net_route_pack is None
            and built_netlist_pack is None
            and not attachments_to_upload
        ):
            print("No uploadable floorplan artifacts found in the specified --upload-* path(s).", file=sys.stderr)
            return 2
        _merge_bundle_identity(args, bundle_identity)

    args.register_version = bool(args.register_version)
    scope_kind_s = args.scope_kind or "subblock"
    title_s = (args.title or "").strip()

    catalog_err = _validate_catalog_args(args)
    if catalog_err:
        print(catalog_err, file=sys.stderr)
        return 2

    project_s = args.project.strip()
    block_s = args.block.strip()
    tool_s = _clean_opt_str(args.tool_name)
    net_ver_s = _clean_opt_str(args.net_ver)
    revision_s = _clean_opt_str(args.revision)
    layout_s = args.layout
    eco_num_s = _clean_opt_str(args.eco_num)
    source_ns_s = _clean_opt_str(args.source_namespace)
    version_s = _clean_opt_str(args.version)

    base = args.url.rstrip("/") if args.url else ""
    if not is_dry_run:
        with httpx.Client(timeout=args.timeout) as pre_client:
            try:
                resolved_catalog = _resolve_or_register_remote_version(pre_client, base, args)
            except RuntimeError as exc:
                print(str(exc), file=sys.stderr)
                return 1
        ver_meta = resolved_catalog.get("version") or {}
        net_ver_s = ver_meta.get("net_ver") or net_ver_s
        revision_s = ver_meta.get("revision") or revision_s
        layout_s = ver_meta.get("layout") or layout_s
        eco_num_s = ver_meta.get("eco_num") or eco_num_s
        source_ns_s = ver_meta.get("source_namespace") or source_ns_s

    stage_key = normalize_eco_stage(eco_num_s)
    version_label_tag = format_catalog_fp_ver(
        net_ver=net_ver_s or version_s,
        revision=revision_s,
        layout=layout_s,
        eco_num=eco_num_s,
    )
    stem_suffix = re.sub(r"[^A-Za-z0-9._-]+", "_", (stage_key or eco_num_s or "floorplan").strip()).strip("_") or "floorplan"
    safe_file_stem = f"{block_s}_{stem_suffix}"

    if is_upload_mode:
        if scene_dict is not None:
            scene_dict = dict(scene_dict, fp_ver=version_label_tag, design_stage=stage_key, scope_kind=scope_kind_s)
            for k_attr, val in (("tool_name", tool_s), ("net_ver", net_ver_s), ("revision", revision_s), ("layout", layout_s), ("eco_num", eco_num_s)):
                if val is not None:
                    scene_dict[k_attr] = val
        for key, pack_obj in list(standard_packs.items()):
            if pack_obj is not None:
                standard_packs[key] = _PACK_IO_BY_KEY[key].align_identity(pack_obj, fp_ver=version_label_tag, design_stage=stage_key)
        if built_net_route_pack is not None:
            built_net_route_pack = _PACK_IO_BY_KEY["net_route_pack"].align_identity(built_net_route_pack, fp_ver=version_label_tag, design_stage=stage_key)
        if built_netlist_pack is not None:
            built_netlist_pack = _PACK_IO_BY_KEY["netlist_pack"].align_identity(built_netlist_pack, fp_ver=version_label_tag, design_stage=stage_key)

    prelim_stats: dict[str, Any] = {}
    bench_metrics: dict[str, Any] = {}
    if not is_upload_mode and args.extra_images:
        try:
            for spec in args.extra_images:
                attachments_to_upload.append(_parse_extra_image_spec(spec))
        except Exception as exc:
            print(str(exc), file=sys.stderr)
            return 2

    if args.def_path:
        err_rc, extracted = extract_floorplan_from_def(
            args,
            is_dry_run=is_dry_run,
            base=base,
            project_s=project_s,
            block_s=block_s,
            tool_s=tool_s,
            net_ver_s=net_ver_s,
            revision_s=revision_s,
            layout_s=layout_s,
            eco_num_s=eco_num_s,
            source_ns_s=source_ns_s,
            version_s=version_s,
            scope_kind_s=scope_kind_s,
            stage_key=stage_key,
            version_label_tag=version_label_tag,
            routing_grid_opt=routing_grid_opt,
        )
        if err_rc is not None:
            return err_rc
        scene_dict = extracted.scene_dict
        svg_bytes = extracted.svg_bytes
        prelim_stats = extracted.prelim_stats
        bench_metrics = extracted.bench_metrics
        standard_packs = {
            "cell_pack": extracted.built_cell_pack,
            "cell_name_pack": extracted.built_cell_name_pack,
            "pin_pack": extracted.built_pin_pack,
            "pmk_pack": extracted.built_pmk_pack,
            "cts_pack": extracted.built_cts_pack,
            "routing_pack": extracted.built_routing_pack,
            "scan_pack": extracted.built_scan_pack,
        }
        built_net_route_pack = extracted.built_net_route_pack
        built_netlist_pack = extracted.built_netlist_pack
        built_auto_place_input_bytes = extracted.built_auto_place_input_bytes

    if is_dry_run:
        dry_summary = write_dry_run_outputs(
            args,
            project_s=project_s,
            block_s=block_s,
            version_s=version_s,
            net_ver_s=net_ver_s,
            revision_s=revision_s,
            layout_s=layout_s,
            eco_num_s=eco_num_s,
            source_ns_s=source_ns_s,
            tool_s=tool_s,
            scope_kind_s=scope_kind_s,
            title_s=title_s,
            version_label_tag=version_label_tag,
            stage_key=stage_key,
            safe_file_stem=safe_file_stem,
            prelim_stats=prelim_stats,
            bench_metrics=bench_metrics,
            svg_bytes=svg_bytes,
            scene_dict=scene_dict,
            standard_packs=standard_packs,
            built_net_route_pack=built_net_route_pack,
            built_netlist_pack=built_netlist_pack,
            built_auto_place_input_bytes=built_auto_place_input_bytes,
            attachments_to_upload=attachments_to_upload,
            clean_opt_str=_clean_opt_str,
        )
        print(dumps(dry_summary))
        return 0

    common_identity: dict[str, Any] = {
        "project": project_s,
        "block": block_s,
        "version": version_s if not net_ver_s else None,
        "net_ver": net_ver_s,
        "revision": revision_s,
        "layout": layout_s,
        "eco_num": eco_num_s,
        "source_namespace": source_ns_s,
        "tool_name": tool_s,
    }
    return upload_floorplan_artifacts(
        args,
        base=base,
        common_identity=common_identity,
        scope_kind_s=scope_kind_s,
        title_s=title_s,
        safe_file_stem=safe_file_stem,
        svg_bytes=svg_bytes,
        scene_dict=scene_dict,
        standard_packs=standard_packs,
        built_net_route_pack=built_net_route_pack,
        built_netlist_pack=built_netlist_pack,
        built_auto_place_input_bytes=built_auto_place_input_bytes,
        attachments_to_upload=attachments_to_upload,
    )


if __name__ == "__main__":
    raise SystemExit(main())
