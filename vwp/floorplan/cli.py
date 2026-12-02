"""Extract Floorplan SVG + Scene + Cell/CTS packs locally from DEF/LEF on VWP and upload via VWP-bridge.

SECURITY & DB BOUNDARY:
- Raw DEF/LEF files are parsed strictly locally on VWP and NEVER transmitted over HTTP or stored in PostgreSQL.
- Uses the exact same Design Atlas catalog identity (`--project`, `--block`, `--net-ver`, `--revision`,
  `--layout`, `--eco-num`) as Area/Power & Sanity, with no separate `--step` axis.
  Pass PnR stages (`syn`, `place`, `cts`, `psyn`, `route`, `route_opt`, `chip_finish`) and
  post-`chip_finish` ECOs (`eco00`..`eco99` or any company `eco_num`) directly in `--eco-num`.

Example:
  python -m vwp.floorplan \\
    --project PROJ --block BLK \\
    --net-ver NET_04 --revision rev2 --layout POST --eco-num cts --register-version \\
    --tool fc \\
    --def block.def.gz --lef macros.lef
"""
from __future__ import annotations

import argparse
import csv
import os
from pathlib import Path
import re
import sys
from typing import Any

import httpx

from common.area_power.jsonutil import dumps, loads
from common.design_steps import (
    call_with_supported_kwargs,
    format_catalog_fp_ver,
    normalize_eco_stage,
)
from common.floorplan import (
    CELL_PACK_FORMAT_VERSION,
    CTS_PACK_FORMAT_VERSION,
    DEFAULT_ROUTING_GRID_SIZE,
    MAX_HIER_DEPTH,
    MAX_ROUTING_GRID_SIZE,
    MIN_ROUTING_GRID_SIZE,
    ROUTING_PACK_FORMAT_VERSION,
    apply_bist_map_to_scene,
    extract_and_build_cts_pack,
    extract_and_build_routing_pack,
    parse_def_with_cell_pack,
    parse_lef_macros,
    reject_raw_def_or_lef,
    render_scene_svg,
)
from vwp.integration.corporate_floorplan import (
    CorporateCellClassifierNotConfigured,
    CorporateClassifierNotConfigured,
    CorporateCtsExtractorNotConfigured,
    create_cell_classifier,
    create_cts_extractor,
    create_macro_classifier,
    extract_bist_groups,
)


def _load_bist_map_file(path: Path) -> dict[str, dict[str, str | None] | str]:
    text = path.read_text(encoding="utf-8-sig")
    if path.suffix.lower() == ".json":
        raw = loads(text)
        if not isinstance(raw, dict):
            raise ValueError("JSON --bist-map must be an object mapping inst_path -> bist_group or {bist_group, controller}")
        return raw
    mapping: dict[str, dict[str, str | None] | str] = {}
    reader = csv.DictReader(text.splitlines())
    for row in reader:
        inst = (row.get("inst_name") or row.get("inst_path") or row.get("instance") or "").strip()
        grp = (row.get("bist_group") or row.get("group") or "").strip()
        ctrl = (row.get("controller") or row.get("bist_controller") or "").strip() or None
        if inst and grp:
            mapping[inst] = {"bist_group": grp, "controller": ctrl}
    return mapping


def _build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="vwp-floorplan", description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--project", required=True, help="Registered project name or native project ID")
    p.add_argument("--block", required=True, help="Registered block name or native block ID")
    p.add_argument("--tool", dest="tool_name", help="Optional EDA tool label (e.g. fc, icc2, innovus, dc)")
    p.add_argument("--net-ver", dest="net_ver", help="NET_VER for catalog lookup or version registration")
    p.add_argument("--revision", help="Revision for catalog lookup or version registration")
    p.add_argument("--layout", choices=("PRE", "POST"), help="PRE or POST layout stage (required when creating a new version)")
    p.add_argument(
        "--eco-num",
        "--eco",
        dest="eco_num",
        help="Stage/ECO_NUM (e.g. syn, place, cts, psyn, route, route_opt, chip_finish, eco00..eco99, or any company eco_num)",
    )
    p.add_argument("--source-namespace", dest="source_namespace", help="Optional source_namespace to narrow lookup or register")
    p.add_argument("--version", help="Optional registered native version ID or Area version name for read-only lookup")
    p.add_argument(
        "--register-version",
        dest="register_version",
        action="store_true",
        help="Register (or reuse) net_ver + revision + eco_num under an already OA-registered & Area-bound project/block",
    )
    p.add_argument("--previous-version", dest="previous_version", help="Optional previous version ID lineage (with --register-version)")
    p.add_argument("--previous-net-ver", dest="previous_net_ver", help="Optional previous NET_VER lineage (with --register-version)")
    p.add_argument("--previous-revision", dest="previous_revision", help="Optional previous revision lineage (with --register-version)")
    p.add_argument("--previous-layout", dest="previous_layout", choices=("PRE", "POST"), help="Optional previous layout lineage (with --register-version)")
    p.add_argument("--previous-eco-num", "--previous-eco", dest="previous_eco_num", help="Optional previous ECO_NUM lineage (with --register-version)")
    p.add_argument("--previous-source-namespace", dest="previous_source_namespace", help="Optional previous source_namespace lineage (with --register-version)")
    p.add_argument("--scope-kind", choices=("top", "subblock"), default="subblock", help="top (Full-chip) or subblock")
    p.add_argument("--title", default="", help="Optional snapshot title")
    p.add_argument("--def", dest="def_path", type=Path, help="Local DEF or .def.gz path (parsed locally, NEVER uploaded)")
    p.add_argument("--lef", dest="lef_paths", nargs="*", type=Path, default=[], help="Local LEF or .lef.gz paths for macro sizes (parsed locally, NEVER uploaded)")
    p.add_argument("--bist-map", dest="bist_map", type=Path, help="Optional JSON or CSV mapping SRAM instances to BIST groups")
    p.add_argument("--auto-bist", dest="auto_bist", action=argparse.BooleanOptionalAction, default=True,
                   help="Auto-detect Tessent MBIST groups (*_rtl_tessent_mbist_c<N>_controller_inst fanout -> SRAM) locally from DEF/LEF (default: enabled)")
    p.add_argument("--use-corporate-bist", action="store_true", help="Invoke vwp.integration.corporate_floorplan.extract_bist_groups")
    p.add_argument("--use-corporate-classifier", action="store_true", help="Require vwp.integration.corporate_floorplan.create_macro_classifier()")
    p.add_argument("--use-corporate-cell-classifier", action="store_true", help="Require vwp.integration.corporate_floorplan.create_cell_classifier()")
    p.add_argument("--extra-image", dest="extra_images", action="append", default=[], metavar="KIND:VIEW:PATH",
                   help="Optional auxiliary PNG/WebP/JPEG screenshot (e.g. congestion:routing_cong:./cong.png)")
    p.add_argument("--dry-run-svg", dest="dry_run_svg", type=Path, help="Write extracted SVG locally and exit without HTTP upload")
    p.add_argument("--cell-pack", dest="cell_pack", action=argparse.BooleanOptionalAction, default=True,
                   help="Extract and upload anonymized std-cell placement pack (default: enabled)")
    p.add_argument("--cell-hier-depth", dest="cell_hier_depth", type=int, default=2,
                   help=f"Std-cell hierarchy node depth for cell pack (1..{MAX_HIER_DEPTH}, default: 2)")
    p.add_argument("--dry-run-cell-pack", dest="dry_run_cell_pack", type=Path,
                   help="Write extracted cell pack index/parts locally into DIR and exit without HTTP upload")
    p.add_argument("--cts-pack", dest="cts_pack", action=argparse.BooleanOptionalAction, default=True,
                   help="Extract and upload anonymized CTS clock tree pack (default: enabled when CTS data/USE CLOCK exists)")
    p.add_argument("--cts-dump", dest="cts_dump", type=Path,
                   help="Optional local CTS dump (JSON/TSV/.gz from ICC2/Fusion Compiler or Innovus CCOpt)")
    p.add_argument("--cts-bounds", dest="cts_bounds", type=Path,
                   help="Optional extra Floorplan bounds JSON/TSV(.gz) from ICC2 get_bounds / Innovus get_db regions")
    p.add_argument("--cts-routing", dest="cts_routing", choices=("full", "trunk", "none"), default="full",
                   help="Clock routing extraction level (default: full — Trunk + Branch + Leaf)")
    p.add_argument("--use-corporate-cts-extractor", action="store_true",
                   help="Require vwp.integration.corporate_floorplan.create_cts_extractor()")
    p.add_argument("--dry-run-cts-pack", dest="dry_run_cts_pack", type=Path,
                   help="Write extracted CTS pack index/parts locally into DIR and exit without HTTP upload")
    p.add_argument("--routing-pack", dest="routing_pack", action=argparse.BooleanOptionalAction, default=True,
                   help="Extract and upload anonymized 512x512 routing density pack (default: enabled when routed nets or --routing-dump exist)")
    p.add_argument("--routing-grid", dest="routing_grid", type=int, default=DEFAULT_ROUTING_GRID_SIZE,
                   help=f"Routing density raster resolution ({MIN_ROUTING_GRID_SIZE}..{MAX_ROUTING_GRID_SIZE}, default: {DEFAULT_ROUTING_GRID_SIZE})")
    p.add_argument("--routing-dump", dest="routing_dump", type=Path,
                   help="Optional local EDA congestion dump (JSON/TSV/.gz from ICC2/FC or Innovus)")
    p.add_argument("--dry-run-routing-pack", dest="dry_run_routing_pack", type=Path,
                   help="Write extracted routing density pack index/parts locally into DIR and exit without HTTP upload")
    p.add_argument("--workers", type=int, default=None, help="Parallel worker processes for large uncompressed DEF parsing (default: auto)")
    p.add_argument("--url", default=os.environ.get("AREA_POWER_SERVER_URL"), help="VWP-bridge base URL (or AREA_POWER_SERVER_URL)")
    p.add_argument("--timeout", type=float, default=180.0, help="HTTP timeout seconds")
    return p


def _validate_catalog_args(args: argparse.Namespace) -> str | None:
    has_prev = any(
        getattr(args, attr, None)
        for attr in (
            "previous_version",
            "previous_net_ver",
            "previous_revision",
            "previous_layout",
            "previous_eco_num",
            "previous_source_namespace",
        )
    )
    if args.register_version:
        if args.version:
            return "--register-version uses --net-ver, --revision, and --eco-num, not --version."
        if not (args.net_ver and args.net_ver.strip()) or not (args.revision and args.revision.strip()) or not (args.eco_num and args.eco_num.strip()):
            return "--register-version requires --net-ver, --revision, and --eco-num."
    else:
        if has_prev:
            return "Previous version lineage flags (--previous-*) require --register-version."
        if not (args.net_ver and args.net_ver.strip()) and not (args.version and args.version.strip()):
            return "Provide --net-ver (with --revision) or --version to identify the target catalog version."
    return None


def _resolve_or_register_remote_version(client: httpx.Client, base: str, args: argparse.Namespace) -> dict[str, Any]:
    """Fail fast before large DEF parsing and obtain canonical (net_ver, revision, layout, eco_num) from bridge."""
    if args.register_version:
        payload: dict[str, Any] = {
            "project": args.project.strip(),
            "block": args.block.strip(),
            "net_ver": args.net_ver.strip(),
            "revision": args.revision.strip(),
            "eco_num": args.eco_num.strip(),
        }
        for field in (
            "layout",
            "source_namespace",
            "previous_version",
            "previous_net_ver",
            "previous_revision",
            "previous_layout",
            "previous_eco_num",
            "previous_source_namespace",
        ):
            val = getattr(args, field, None)
            if isinstance(val, str) and val.strip():
                payload[field] = val.strip()
        resp = client.post(f"{base}/api/area-power/catalog/versions", json=payload)
    else:
        params: dict[str, str] = {
            "project": args.project.strip(),
            "block": args.block.strip(),
        }
        for field in ("version", "net_ver", "revision", "layout", "eco_num", "source_namespace"):
            val = getattr(args, field, None)
            if isinstance(val, str) and val.strip():
                params[field] = val.strip()
        resp = client.get(f"{base}/api/area-power/catalog/resolve", params=params)
    if resp.status_code not in (200, 201):
        raise RuntimeError(resp.text)
    return loads(resp.text)


def main(argv: list[str] | None = None) -> int:
    args = _build_parser().parse_args(argv)
    if not args.def_path and not args.extra_images:
        print("Provide --def (for vector extraction) and/or --extra-image.", file=sys.stderr)
        return 2

    catalog_err = _validate_catalog_args(args)
    if catalog_err:
        print(catalog_err, file=sys.stderr)
        return 2

    if args.cell_hier_depth < 1 or args.cell_hier_depth > MAX_HIER_DEPTH:
        print(f"--cell-hier-depth must be between 1 and {MAX_HIER_DEPTH}.", file=sys.stderr)
        return 2
    if args.routing_grid < MIN_ROUTING_GRID_SIZE or args.routing_grid > MAX_ROUTING_GRID_SIZE:
        print(f"--routing-grid must be between {MIN_ROUTING_GRID_SIZE} and {MAX_ROUTING_GRID_SIZE}.", file=sys.stderr)
        return 2

    is_dry_run = bool(args.dry_run_svg or args.dry_run_cell_pack or args.dry_run_cts_pack or args.dry_run_routing_pack)
    if is_dry_run and not args.def_path:
        print("--dry-run-* options require --def.", file=sys.stderr)
        return 2
    if not is_dry_run and not args.url:
        print("VWP-bridge URL required (--url or AREA_POWER_SERVER_URL).", file=sys.stderr)
        return 2

    project_s = args.project.strip()
    block_s = args.block.strip()
    tool_s = args.tool_name.strip() if args.tool_name and args.tool_name.strip() else None

    net_ver_s = args.net_ver.strip() if args.net_ver and args.net_ver.strip() else None
    revision_s = args.revision.strip() if args.revision and args.revision.strip() else None
    layout_s = args.layout
    eco_num_s = args.eco_num.strip() if args.eco_num and args.eco_num.strip() else None
    source_ns_s = args.source_namespace.strip() if args.source_namespace and args.source_namespace.strip() else None
    version_s = args.version.strip() if args.version and args.version.strip() else None

    # Resolve/register catalog version up front on live uploads so pack labels match canonical server metadata
    resolved_catalog: dict[str, Any] | None = None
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

    scene_dict: dict[str, Any] | None = None
    svg_bytes: bytes | None = None
    built_cell_pack = None
    built_cts_pack = None
    built_routing_pack = None

    if args.def_path:
        if not args.def_path.is_file():
            print(f"DEF file not found: {args.def_path}", file=sys.stderr)
            return 2
        for lp in args.lef_paths:
            if not lp.is_file():
                print(f"LEF file not found: {lp}", file=sys.stderr)
                return 2
        lef_macros = parse_lef_macros(args.lef_paths)
        classifier = create_macro_classifier()
        if args.use_corporate_classifier and classifier is None:
            raise CorporateClassifierNotConfigured(
                "Corporate macro classifier is not configured yet. Implement vwp/integration/corporate_floorplan.py:create_macro_classifier()."
            )
        if classifier is not None:
            call_with_supported_kwargs(
                classifier.prepare,
                work_dir=args.def_path.resolve().parent,
                project=project_s,
                block=block_s,
                fp_ver=version_label_tag,
                scope_kind=args.scope_kind,
                lef_macros=lef_macros,
                design_stage=stage_key,
                net_ver=net_ver_s,
                revision=revision_s,
                layout=layout_s,
                eco_num=eco_num_s,
            )
        cell_classifier = create_cell_classifier()
        if args.use_corporate_cell_classifier and cell_classifier is None:
            raise CorporateCellClassifierNotConfigured(
                "Corporate cell classifier is not configured yet. Implement vwp/integration/corporate_floorplan.py:create_cell_classifier()."
            )
        if cell_classifier is not None:
            call_with_supported_kwargs(
                cell_classifier.prepare,
                work_dir=args.def_path.resolve().parent,
                project=project_s,
                block=block_s,
                fp_ver=version_label_tag,
                scope_kind=args.scope_kind,
                lef_macros=lef_macros,
                design_stage=stage_key,
                net_ver=net_ver_s,
                revision=revision_s,
                layout=layout_s,
                eco_num=eco_num_s,
            )
        bist_map: dict[str, Any] = {}
        if args.bist_map:
            bist_map.update(_load_bist_map_file(args.bist_map))
        want_cell_pack = bool(args.cell_pack or args.dry_run_cell_pack)
        prelim, built_cell_pack = parse_def_with_cell_pack(
            args.def_path,
            lef_macros,
            fp_ver=version_label_tag,
            design_stage=stage_key,
            tool_name=tool_s,
            net_ver=net_ver_s,
            revision=revision_s,
            layout=layout_s,
            eco_num=eco_num_s,
            scope_kind=args.scope_kind,
            bist_map=bist_map,
            macro_classifier=classifier,
            cell_classifier=cell_classifier,
            workers=args.workers,
            include_cell_pack=want_cell_pack,
            cell_hier_depth=args.cell_hier_depth,
            auto_detect_bist=args.auto_bist,
        )
        if args.use_corporate_bist:
            sram_list = [
                {"inst_path": m.inst_name, "master": m.master, "bbox_um": list(m.bbox())}
                for m in prelim.macros
                if m.kind == "sram"
            ]
            corp_map = call_with_supported_kwargs(
                extract_bist_groups,
                sram_list,
                work_dir=args.def_path.resolve().parent,
                project=project_s,
                block=block_s,
                fp_ver=version_label_tag,
                design_stage=stage_key,
                net_ver=net_ver_s,
                revision=revision_s,
                layout=layout_s,
                eco_num=eco_num_s,
            )
            if corp_map:
                prelim = apply_bist_map_to_scene(prelim, corp_map)
        svg_bytes = render_scene_svg(prelim, mode="overview")
        reject_raw_def_or_lef(svg_bytes, f"{prelim.design_name}.svg")
        scene_dict = prelim.model_dump(mode="python")

        want_cts_pack = bool(args.cts_pack or args.dry_run_cts_pack or args.cts_dump or args.use_corporate_cts_extractor)
        if want_cts_pack:
            cts_extractor = create_cts_extractor()
            if args.use_corporate_cts_extractor and cts_extractor is None:
                raise CorporateCtsExtractorNotConfigured(
                    "Corporate CTS extractor is not configured yet. Implement vwp/integration/corporate_floorplan.py:create_cts_extractor()."
                )
            built_cts_pack = extract_and_build_cts_pack(
                def_path=args.def_path,
                lef_paths=list(args.lef_paths),
                scene=prelim,
                project=project_s,
                block=block_s,
                fp_ver=version_label_tag,
                design_stage=stage_key,
                net_ver=net_ver_s,
                revision=revision_s,
                layout=layout_s,
                eco_num=eco_num_s,
                cts_dump_path=args.cts_dump,
                cts_bounds_path=args.cts_bounds,
                routing_mode=args.cts_routing,
                extractor=cts_extractor,
            )

        want_routing_pack = bool(args.routing_pack or args.dry_run_routing_pack or args.routing_dump)
        if want_routing_pack:
            built_routing_pack = extract_and_build_routing_pack(
                def_path=args.def_path,
                scene=prelim,
                fp_ver=version_label_tag,
                design_stage=stage_key,
                routing_dump_path=args.routing_dump,
                grid_size=args.routing_grid,
                workers=args.workers,
            )

        if is_dry_run:
            dry_summary: dict[str, Any] = {
                "status": "dry_run_ok",
                "eco_num": eco_num_s,
                "stage": stage_key,
                "fp_ver": version_label_tag,
                "stats": prelim.stats,
            }
            if args.dry_run_svg:
                args.dry_run_svg.write_bytes(svg_bytes)
                dry_summary["svg_path"] = str(args.dry_run_svg)
            if args.dry_run_cell_pack:
                args.dry_run_cell_pack.mkdir(parents=True, exist_ok=True)
                if built_cell_pack is not None:
                    idx_file = args.dry_run_cell_pack / "index.fpcell"
                    idx_file.write_bytes(built_cell_pack.index_bytes)
                    for part_no, pbytes, _ in built_cell_pack.parts:
                        (args.dry_run_cell_pack / f"part_{part_no:04d}.fpcell").write_bytes(pbytes)
                    dry_summary["cell_pack"] = {
                        "dir": str(args.dry_run_cell_pack),
                        "pack_id": built_cell_pack.index.pack_id,
                        "design_stage": built_cell_pack.index.design_stage,
                        "part_count": len(built_cell_pack.parts),
                        "index_bytes": len(built_cell_pack.index_bytes),
                        "total_bytes": len(built_cell_pack.index_bytes) + sum(len(pb) for _, pb, _ in built_cell_pack.parts),
                        "cell_count": built_cell_pack.index.totals.cell_count,
                        "node_count": len(built_cell_pack.index.nodes),
                        "chunk_count": len(built_cell_pack.index.chunks),
                    }
                else:
                    dry_summary["cell_pack"] = None
            if args.dry_run_cts_pack:
                args.dry_run_cts_pack.mkdir(parents=True, exist_ok=True)
                if built_cts_pack is not None:
                    (args.dry_run_cts_pack / "index.fpcts").write_bytes(built_cts_pack.index_bytes)
                    for part_no, pbytes, _ in built_cts_pack.parts:
                        (args.dry_run_cts_pack / f"part_{part_no:04d}.fpcts").write_bytes(pbytes)
                    dry_summary["cts_pack"] = {
                        "dir": str(args.dry_run_cts_pack),
                        "pack_id": built_cts_pack.index.pack_id,
                        "design_stage": built_cts_pack.index.design_stage,
                        "part_count": len(built_cts_pack.parts),
                        "index_bytes": len(built_cts_pack.index_bytes),
                        "total_bytes": built_cts_pack.total_bytes,
                        "totals": built_cts_pack.index.totals.model_dump(mode="python"),
                    }
                else:
                    dry_summary["cts_pack"] = None
            if args.dry_run_routing_pack:
                args.dry_run_routing_pack.mkdir(parents=True, exist_ok=True)
                if built_routing_pack is not None:
                    (args.dry_run_routing_pack / "index.fprtg").write_bytes(built_routing_pack.index_bytes)
                    for part_no, pbytes, _ in built_routing_pack.parts:
                        (args.dry_run_routing_pack / f"part_{part_no:04d}.fprtg").write_bytes(pbytes)
                    dry_summary["routing_pack"] = {
                        "dir": str(args.dry_run_routing_pack),
                        "pack_id": built_routing_pack.index.pack_id,
                        "design_stage": built_routing_pack.index.design_stage,
                        "grid": f"{built_routing_pack.index.grid_cols}x{built_routing_pack.index.grid_rows}",
                        "bin_um": [built_routing_pack.index.bin_um_w, built_routing_pack.index.bin_um_h],
                        "part_count": len(built_routing_pack.parts),
                        "index_bytes": len(built_routing_pack.index_bytes),
                        "total_bytes": built_routing_pack.total_bytes,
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
                            for l in built_routing_pack.index.layers
                        ],
                        "totals": built_routing_pack.index.totals.model_dump(mode="python"),
                    }
                else:
                    dry_summary["routing_pack"] = None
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

    with httpx.Client(timeout=args.timeout) as client:
        if svg_bytes is not None and scene_dict is not None:
            meta = {
                **common_identity,
                "scope_kind": args.scope_kind,
                "title": args.title.strip(),
                "scene": scene_dict,
            }
            resp = client.post(
                f"{base}/api/area-power/floorplans",
                data={"metadata": dumps(meta)},
                files={"file": (f"{safe_file_stem}.svg", svg_bytes, "image/svg+xml")},
            )
            if resp.status_code not in (200, 201):
                print(resp.text, file=sys.stderr)
                return 1
            print(resp.text)

            if built_cell_pack is not None:
                part_count = len(built_cell_pack.parts)
                pack_id = built_cell_pack.index.pack_id
                common_cp = {
                    **common_identity,
                    "pack_id": pack_id,
                    "part_count": part_count,
                    "format_version": CELL_PACK_FORMAT_VERSION,
                }
                for part_no, part_bytes, part_sha in built_cell_pack.parts:
                    p_meta = {
                        **common_cp,
                        "artifact_type": "part",
                        "part_no": part_no,
                        "sha256": part_sha,
                    }
                    presp = client.post(
                        f"{base}/api/area-power/floorplans/cell-pack",
                        data={"metadata": dumps(p_meta)},
                        files={"file": (f"{safe_file_stem}_part_{part_no:04d}.fpcell", part_bytes, "application/octet-stream")},
                    )
                    if presp.status_code not in (200, 201):
                        print(presp.text, file=sys.stderr)
                        return 1
                idx_meta = {
                    **common_cp,
                    "artifact_type": "index",
                    "part_no": None,
                    "sha256": built_cell_pack.index_sha256,
                }
                iresp = client.post(
                    f"{base}/api/area-power/floorplans/cell-pack",
                    data={"metadata": dumps(idx_meta)},
                    files={"file": (f"{safe_file_stem}_index.fpcell", built_cell_pack.index_bytes, "application/octet-stream")},
                )
                if iresp.status_code not in (200, 201):
                    print(iresp.text, file=sys.stderr)
                    return 1
                print(iresp.text)

            if built_cts_pack is not None:
                cts_part_count = len(built_cts_pack.parts)
                cts_pack_id = built_cts_pack.index.pack_id
                common_cts = {
                    **common_identity,
                    "pack_id": cts_pack_id,
                    "part_count": cts_part_count,
                    "format_version": CTS_PACK_FORMAT_VERSION,
                }
                for part_no, part_bytes, part_sha in built_cts_pack.parts:
                    p_meta = {
                        **common_cts,
                        "artifact_type": "part",
                        "part_no": part_no,
                        "sha256": part_sha,
                    }
                    presp = client.post(
                        f"{base}/api/area-power/floorplans/cts-pack",
                        data={"metadata": dumps(p_meta)},
                        files={"file": (f"{safe_file_stem}_cts_part_{part_no:04d}.fpcts", part_bytes, "application/octet-stream")},
                    )
                    if presp.status_code not in (200, 201):
                        print(presp.text, file=sys.stderr)
                        return 1
                idx_meta = {
                    **common_cts,
                    "artifact_type": "index",
                    "part_no": None,
                    "sha256": built_cts_pack.index_sha256,
                }
                iresp = client.post(
                    f"{base}/api/area-power/floorplans/cts-pack",
                    data={"metadata": dumps(idx_meta)},
                    files={"file": (f"{safe_file_stem}_cts_index.fpcts", built_cts_pack.index_bytes, "application/octet-stream")},
                )
                if iresp.status_code not in (200, 201):
                    print(iresp.text, file=sys.stderr)
                    return 1
                print(iresp.text)

            if built_routing_pack is not None:
                rtg_part_count = len(built_routing_pack.parts)
                rtg_pack_id = built_routing_pack.index.pack_id
                common_rtg = {
                    **common_identity,
                    "pack_id": rtg_pack_id,
                    "part_count": rtg_part_count,
                    "format_version": ROUTING_PACK_FORMAT_VERSION,
                }
                for part_no, part_bytes, part_sha in built_routing_pack.parts:
                    p_meta = {
                        **common_rtg,
                        "artifact_type": "part",
                        "part_no": part_no,
                        "sha256": part_sha,
                    }
                    presp = client.post(
                        f"{base}/api/area-power/floorplans/routing-pack",
                        data={"metadata": dumps(p_meta)},
                        files={"file": (f"{safe_file_stem}_routing_part_{part_no:04d}.fprtg", part_bytes, "application/octet-stream")},
                    )
                    if presp.status_code not in (200, 201):
                        print(presp.text, file=sys.stderr)
                        return 1
                idx_meta = {
                    **common_rtg,
                    "artifact_type": "index",
                    "part_no": None,
                    "sha256": built_routing_pack.index_sha256,
                }
                iresp = client.post(
                    f"{base}/api/area-power/floorplans/routing-pack",
                    data={"metadata": dumps(idx_meta)},
                    files={"file": (f"{safe_file_stem}_routing_index.fprtg", built_routing_pack.index_bytes, "application/octet-stream")},
                )
                if iresp.status_code not in (200, 201):
                    print(iresp.text, file=sys.stderr)
                    return 1
                print(iresp.text)

        for spec in args.extra_images:
            parts = spec.split(":", 2)
            if len(parts) != 3:
                print(f"Invalid --extra-image format (expected KIND:VIEW:PATH): {spec}", file=sys.stderr)
                return 2
            kind, view_name, raw_path = parts[0].strip(), parts[1].strip(), Path(parts[2].strip())
            img_bytes = raw_path.read_bytes()
            reject_raw_def_or_lef(img_bytes, raw_path.name)
            ext = raw_path.suffix.lower()
            mime = {".png": "image/png", ".webp": "image/webp", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".svg": "image/svg+xml"}.get(ext, "image/png")
            att_meta = {
                **common_identity,
                "artifact_kind": kind,
                "view_name": view_name,
                "mime_type": mime,
            }
            aresp = client.post(
                f"{base}/api/area-power/floorplans/attachments",
                data={"metadata": dumps(att_meta)},
                files={"file": (raw_path.name, img_bytes, mime)},
            )
            if aresp.status_code not in (200, 201):
                print(aresp.text, file=sys.stderr)
                return 1
            print(aresp.text)
    return 0
