"""Local DEF/LEF extraction & binary pack generation pipeline for `vwp.floorplan`.

Preserves all `vwp.integration.corporate_floorplan` adapter calls 100% untouched.
Strictly free of `psycopg` / database driver imports.
"""
from __future__ import annotations

import argparse
from dataclasses import dataclass, field
from hashlib import sha256
import json
import os
from pathlib import Path
import resource
import sys
import time
from typing import Any, Callable, Sequence

import httpx

from common.area_power.jsonutil import loads
from common.circuit import (
    CellMetaLibrary,
    build_def_netlist_pack,
)
from common.design_steps import call_with_supported_kwargs
from common.floorplan import (
    BuiltCellNamePack,
    BuiltCellPack,
    BuiltCtsPack,
    BuiltNetRoutePack,
    BuiltPinPack,
    BuiltPmkPack,
    BuiltRoutingPack,
    BuiltScanPack,
    FloorplanScene,
    TopBusResolver,
    TopBusResolverRegistry,
    apply_bist_map_to_scene,
    build_block_bus_instances,
    build_top_bus_links,
    describe_top_bus_resolver,
    encode_auto_placement_input_pack,
    extract_and_build_cts_pack,
    extract_and_build_routing_pack,
    extract_and_build_scan_pack,
    extract_def_net_routes_and_routing_pack,
    format_via_filter_log,
    format_via_resolution_log,
    iter_top_def_nets,
    load_scan_map_file,
    parse_def_with_all_packs,
    parse_lef_macros,
    parse_lef_tech_routing_rules,
    parse_pdn_spec,
    reject_raw_def_or_lef,
    render_scene_svg,
    synthesize_input_pack_from_scene,
    unpack_cas_chunk_batch,
)
from common.floorplan._rust_accel import get_rust_accel
from vwp.integration.corporate_floorplan import (
    CorporateBlockBusResolverNotConfigured,
    CorporateCellClassifierNotConfigured,
    CorporateClassifierNotConfigured,
    CorporateCtsExtractorNotConfigured,
    CorporateScanResolverNotConfigured,
    CorporateTopBusResolverNotConfigured,
    CorporateViaResolverNotConfigured,
    create_block_bus_resolver,
    create_cell_classifier,
    create_cts_extractor,
    create_macro_classifier,
    create_scan_resolver,
    create_top_bus_resolver,
    create_via_layer_resolver,
    extract_bist_groups,
)
from .bundle_io import _BuiltUnifiedNetlistPack, _load_bist_map_file


@dataclass(slots=True)
class ExtractedFloorplanBundle:
    scene_dict: dict[str, Any] | None = None
    svg_bytes: bytes | None = None
    prelim_stats: dict[str, Any] = field(default_factory=dict)
    bench_metrics: dict[str, Any] = field(default_factory=dict)
    built_cell_pack: BuiltCellPack | None = None
    built_cell_name_pack: BuiltCellNamePack | None = None
    built_pin_pack: BuiltPinPack | None = None
    built_pmk_pack: BuiltPmkPack | None = None
    built_cts_pack: BuiltCtsPack | None = None
    built_routing_pack: BuiltRoutingPack | None = None
    built_scan_pack: BuiltScanPack | None = None
    built_net_route_pack: BuiltNetRoutePack | None = None
    built_netlist_pack: _BuiltUnifiedNetlistPack | None = None
    built_auto_place_input_bytes: bytes | None = None


def extract_floorplan_from_def(
    args: argparse.Namespace,
    *,
    is_dry_run: bool,
    base: str,
    project_s: str,
    block_s: str,
    tool_s: str | None,
    net_ver_s: str | None,
    revision_s: str | None,
    layout_s: str | None,
    eco_num_s: str | None,
    source_ns_s: str | None,
    version_s: str | None,
    scope_kind_s: str,
    stage_key: str | None,
    version_label_tag: str,
    routing_grid_opt: int | None,
) -> tuple[int | None, ExtractedFloorplanBundle]:
    out = ExtractedFloorplanBundle()
    if not args.def_path.is_file():
        print(f"DEF file not found: {args.def_path}", file=sys.stderr)
        return 2, out
    for lp in (*args.tech_lef_paths, *args.lef_paths):
        if not lp.is_file():
            print(f"LEF file not found: {lp}", file=sys.stderr)
            return 2, out

    want_cts_pack = bool(args.cts_pack or args.dry_run_cts_pack or args.cts_dump or args.use_corporate_cts_extractor)
    lef_macros = parse_lef_macros(
        args.lef_paths,
        extract_pin_shapes=bool(args.pin_pack or args.dry_run_pin_pack or want_cts_pack),
        workers=args.workers,
    )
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
            scope_kind=scope_kind_s,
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
            scope_kind=scope_kind_s,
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
    want_cell_name_pack = bool(args.cell_name_pack or args.dry_run_cell_name_pack)
    want_pin_pack = bool((args.pin_pack or args.dry_run_pin_pack) and lef_macros)
    want_pmk_pack = bool(args.pmk_pack or args.dry_run_pmk_pack)
    t_extract0 = time.perf_counter()
    t_parse0 = t_extract0
    section_indices: list[Any] = []
    pmk_packs_out: list[BuiltPmkPack] = []
    prelim, out.built_cell_pack, out.built_cell_name_pack, out.built_pin_pack = parse_def_with_all_packs(
        args.def_path,
        lef_macros,
        fp_ver=version_label_tag,
        design_stage=stage_key,
        tool_name=tool_s,
        net_ver=net_ver_s,
        revision=revision_s,
        layout=layout_s,
        eco_num=eco_num_s,
        scope_kind=scope_kind_s,
        bist_map=bist_map,
        macro_classifier=classifier,
        cell_classifier=cell_classifier,
        workers=args.workers,
        include_cell_pack=want_cell_pack,
        include_cell_name_pack=want_cell_name_pack,
        include_pin_pack=want_pin_pack,
        include_pmk_pack=want_pmk_pack,
        cell_hier_depth=args.cell_hier_depth,
        auto_detect_bist=args.auto_bist,
        section_index_out=section_indices,
        pmk_pack_out=pmk_packs_out,
    )
    out.built_pmk_pack = pmk_packs_out[0] if pmk_packs_out else None
    def_section_index = section_indices[0] if section_indices else None
    t_parse_sec = round(time.perf_counter() - t_parse0, 3)
    rss_self_kb = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    rss_child_kb = resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss
    rss_div = 1024.0 * 1024.0 if sys.platform == "darwin" else 1024.0
    out.bench_metrics = {
        "def_file_bytes": args.def_path.stat().st_size,
        "def_parse_and_packs_sec": t_parse_sec,
        "peak_rss_self_mib": round(rss_self_kb / rss_div, 1),
        "peak_rss_child_mib": round(rss_child_kb / rss_div, 1),
    }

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

    if scope_kind_s == "top":
        masters_by_kind: dict[str, set[str]] = {}
        for m in prelim.macros:
            masters_by_kind.setdefault(m.kind, set()).add(m.master)
        classifier_src = "corporate" if classifier is not None else "built-in name/LEF rules"
        print(
            f"[top-classify] classifier={classifier_src}: "
            + ", ".join(
                f"{k}={sum(1 for m in prelim.macros if m.kind == k)}"
                for k in ("subblock", "macro", "sram")
            ),
            file=sys.stderr,
        )
        for k in ("subblock", "macro"):
            names = sorted(masters_by_kind.get(k, ()))
            if names:
                more = f" ... (+{len(names) - 40})" if len(names) > 40 else ""
                print(f"[top-classify] {k} masters: {', '.join(names[:40])}{more}", file=sys.stderr)

    raw_top_bus_resolver = (
        call_with_supported_kwargs(create_top_bus_resolver, project=project_s)
        if scope_kind_s == "top"
        else None
    )
    top_bus_resolver_desc: str | None = None
    if isinstance(raw_top_bus_resolver, TopBusResolverRegistry):
        top_bus_resolver_desc = raw_top_bus_resolver.describe_for_project(project_s)
        top_bus_resolver = raw_top_bus_resolver.for_project(project_s)
    else:
        top_bus_resolver = raw_top_bus_resolver
        if top_bus_resolver is not None:
            if not isinstance(top_bus_resolver, TopBusResolver):
                raise TypeError(
                    "create_top_bus_resolver() must return TopBusResolver, TopBusResolverRegistry, or None; "
                    f"got {type(top_bus_resolver).__name__}."
                )
            top_bus_resolver_desc = describe_top_bus_resolver(top_bus_resolver, project=project_s)
    if args.use_corporate_top_bus_resolver and top_bus_resolver is None:
        raise CorporateTopBusResolverNotConfigured(
            f"Corporate TOP bus resolver is not configured for project '{project_s}' (or scope is not top). "
            "Implement vwp/integration/corporate_floorplan.py:create_default_top_bus_resolver() "
            "or register a per-project resolver via register_project_top_bus_resolvers()."
        )
    if top_bus_resolver is not None:
        bus_kwargs: dict[str, Any] = {
            "work_dir": args.def_path.resolve().parent,
            "project": project_s,
            "block": block_s,
            "fp_ver": version_label_tag,
            "design_stage": stage_key,
            "net_ver": net_ver_s,
            "revision": revision_s,
            "layout": layout_s,
            "eco_num": eco_num_s,
        }
        call_with_supported_kwargs(top_bus_resolver.prepare, lef_macros=lef_macros, **bus_kwargs)
        top_bus_links = build_top_bus_links(
            top_bus_resolver,
            scene=prelim,
            def_path=args.def_path,
            lef_macros=lef_macros,
            iter_nets=lambda: iter_top_def_nets(args.def_path),
            **bus_kwargs,
        )
        prelim = prelim.model_copy(
            update={
                "top_bus_links": top_bus_links,
                "stats": {**prelim.stats, "top_bus_link_count": len(top_bus_links)},
            }
        )
        print(
            f"[top-bus] corporate resolver ({top_bus_resolver_desc}): {len(top_bus_links)} bus links",
            file=sys.stderr,
        )

    block_bus_resolver = create_block_bus_resolver() if scope_kind_s == "subblock" else None
    if args.use_corporate_block_bus_resolver and block_bus_resolver is None:
        raise CorporateBlockBusResolverNotConfigured(
            "Corporate block bus instance resolver is not configured yet (or scope is not subblock). "
            "Implement vwp/integration/corporate_floorplan.py:create_block_bus_resolver()."
        )
    if block_bus_resolver is not None:
        blk_bus_kwargs: dict[str, Any] = {
            "work_dir": args.def_path.resolve().parent,
            "project": project_s,
            "block": block_s,
            "fp_ver": version_label_tag,
            "design_stage": stage_key,
            "net_ver": net_ver_s,
            "revision": revision_s,
            "layout": layout_s,
            "eco_num": eco_num_s,
        }
        call_with_supported_kwargs(block_bus_resolver.prepare, lef_macros=lef_macros, **blk_bus_kwargs)
        bus_instances = build_block_bus_instances(
            block_bus_resolver,
            scene=prelim,
            def_path=args.def_path,
            lef_macros=lef_macros,
            iter_nets=lambda: iter_top_def_nets(args.def_path),
            **blk_bus_kwargs,
        )
        prelim = prelim.model_copy(
            update={
                "bus_instances": bus_instances,
                "stats": {**prelim.stats, "block_bus_instance_count": len(bus_instances)},
            }
        )
        print(f"[block-bus] corporate resolver: {len(bus_instances)} bus instances", file=sys.stderr)

    out.svg_bytes = render_scene_svg(prelim, mode="overview")
    reject_raw_def_or_lef(out.svg_bytes, f"{prelim.design_name}.svg")
    out.scene_dict = prelim.model_dump(mode="python")
    out.prelim_stats = prelim.stats

    want_routing_pack = bool(args.routing_pack or args.dry_run_routing_pack or args.routing_dump)
    want_net_route_pack = bool(args.net_route_pack or args.dry_run_net_route_pack or args.use_corporate_via_resolver)
    captured_clock_stmts: list[bytes] | None = [] if (want_cts_pack and want_net_route_pack) else None
    net_route_timings: dict[str, float] = {}
    t_route_sec = 0.0
    t_cts_sec = 0.0

    if want_net_route_pack:
        t_rt0 = time.perf_counter()
        via_resolver = create_via_layer_resolver()
        if args.use_corporate_via_resolver and via_resolver is None:
            raise CorporateViaResolverNotConfigured(
                "Corporate via layer resolver is not configured yet. "
                "Implement vwp/integration/corporate_floorplan.py:create_via_layer_resolver()."
            )
        if via_resolver is not None:
            call_with_supported_kwargs(
                via_resolver.prepare,
                work_dir=args.def_path.resolve().parent,
                project=project_s,
                block=block_s,
                fp_ver=version_label_tag,
                scope_kind=scope_kind_s,
                lef_macros=lef_macros,
                design_stage=stage_key,
                net_ver=net_ver_s,
                revision=revision_s,
                layout=layout_s,
                eco_num=eco_num_s,
            )
        tech_lef_sources = [*args.tech_lef_paths, *args.lef_paths]
        tech_rules = parse_lef_tech_routing_rules(tech_lef_sources) if tech_lef_sources else None
        if tech_rules and (tech_rules.layer_widths_um or tech_rules.ndr_layer_widths_um or tech_rules.via_layer_pairs):
            print(
                f"[net-route] Tech LEF widths loaded: {len(tech_rules.layer_widths_um)} metal layers, "
                f"{len(tech_rules.ndr_layer_widths_um)} NDR rules, {len(tech_rules.via_layer_pairs)} via layer pairs",
                file=sys.stderr,
            )
        overlay_anchors_in: list[dict[str, Any]] | None = None
        fetch_digest_cb: Any = None
        nr_seed_via_masters: list[str] | None = None
        nr_seed_tapers: list[float] | None = None
        nr_seed_ndrs: list[str] | None = None
        want_overlay = bool(args.net_route_overlay or args.net_route_base_dirs) and int(args.net_route_max_depth) > 0
        if not want_overlay and args.reverse_delta and not is_dry_run and base:
            seed_scope = {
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
            try:
                with httpx.Client(timeout=min(args.timeout, 30.0)) as seed_client:
                    sresp = seed_client.post(
                        f"{base}/api/area-power/floorplans/chunks/missing",
                        json={**seed_scope, "pack_family": "net_route", "sha256s": [], "want_net_route_seed": True},
                    )
                if sresp.status_code == 200:
                    nr_seed = sresp.json().get("net_route_seed")
                    if isinstance(nr_seed, dict):
                        nr_seed_via_masters = list(nr_seed.get("via_masters") or []) or None
                        nr_seed_tapers = [float(x) for x in (nr_seed.get("taper_widths_um") or [])] or None
                        nr_seed_ndrs = list(nr_seed.get("ndr_names") or []) or None
            except Exception:
                pass
        if want_overlay and args.net_route_base_dirs:
            local_anchors: list[dict[str, Any]] = []
            local_digest_paths: dict[str, Path] = {}
            for r_idx, bdir in enumerate(args.net_route_base_dirs):
                cand_dir = bdir / "net_route_pack" if (bdir / "net_route_pack" / "anchor_meta.json").is_file() else bdir
                mfile = cand_dir / "anchor_meta.json"
                if not mfile.is_file():
                    continue
                try:
                    ameta = json.loads(mfile.read_text(encoding="utf-8"))
                    dig_dir = cand_dir / "digests"
                    dshas = list(ameta.get("digest_shas") or [])
                    if dshas and all((dig_dir / f"{s}.fpnet").is_file() for s in dshas):
                        for s in dshas:
                            local_digest_paths[s] = dig_dir / f"{s}.fpnet"
                        ameta["order_rank"] = r_idx + 1
                        local_anchors.append(ameta)
                except Exception:
                    continue
            if local_anchors:
                overlay_anchors_in = local_anchors
                fetch_digest_cb = lambda shas: [local_digest_paths[s].read_bytes() for s in shas if s in local_digest_paths]
        elif want_overlay and not is_dry_run and base:
            anchor_scope = {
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
            try:
                with httpx.Client(timeout=args.timeout) as anc_client:
                    aresp = anc_client.post(
                        f"{base}/api/area-power/floorplans/net-route-anchors",
                        json={
                            **anchor_scope,
                            "includes_clock_nets": bool(args.net_route_include_clock),
                            "max_depth": int(args.net_route_max_depth),
                        },
                    )
                if aresp.status_code == 200:
                    adata = aresp.json()
                    found_ancs = list(adata.get("anchors") or [])
                    if found_ancs:
                        overlay_anchors_in = found_ancs

                        def _fetch_remote_digests(shas: Sequence[str]) -> list[bytes] | None:
                            out_frames: list[bytes] = []
                            with httpx.Client(timeout=args.timeout) as f_client:
                                for sh in shas:
                                    fresp = f_client.post(
                                        f"{base}/api/area-power/floorplans/chunks/fetch",
                                        json={**anchor_scope, "pack_family": "net_route", "sha256s": [sh]},
                                    )
                                    if fresp.status_code != 200:
                                        return None
                                    by_sha = dict(unpack_cas_chunk_batch(fresp.content))
                                    if sh not in by_sha:
                                        return None
                                    out_frames.append(by_sha[sh])
                            return out_frames

                        fetch_digest_cb = _fetch_remote_digests
            except Exception as exc:
                print(f"[net-route] Overlay anchor query skipped (falling back to full Base): {exc}", file=sys.stderr)

        out.built_net_route_pack, dual_routing_pack = extract_def_net_routes_and_routing_pack(
            args.def_path,
            prelim,
            fp_ver=version_label_tag,
            design_stage=stage_key,
            include_clock_nets=bool(args.net_route_include_clock),
            build_routing_pack=bool(want_routing_pack and not args.routing_dump),
            grid_size=routing_grid_opt,
            codec=args.net_route_codec,
            compress_workers=args.workers,
            default_widths_by_layer_um=(tech_rules.layer_widths_um or None) if tech_rules else None,
            extra_ndr_widths_by_rule_um=(tech_rules.ndr_layer_widths_um or None) if tech_rules else None,
            via_resolver=via_resolver,
            lef_via_layer_pairs=(tech_rules.via_layer_pairs or None) if tech_rules else None,
            def_section_index=def_section_index,
            clock_stmts_out=captured_clock_stmts,
            timing_out=net_route_timings,
            overlay_anchors=overlay_anchors_in,
            fetch_digest_shards=fetch_digest_cb,
            build_digest=want_overlay,
            max_overlay_depth=int(args.net_route_max_depth),
            seed_via_masters=nr_seed_via_masters,
            seed_taper_widths_um=nr_seed_tapers,
            seed_ndr_names=nr_seed_ndrs,
        )
        t_route_sec = round(time.perf_counter() - t_rt0, 3)
        nrp = out.built_net_route_pack
        if nrp is not None:
            if nrp.overlay_stats:
                ost = nrp.overlay_stats
                if ost.get("mode") == "overlay":
                    chg_pct = 100.0 * float(ost.get("changed_ratio") or 0.0)
                    print(
                        f"[net-route] Overlay d{ost.get('depth')}<-{ost.get('parent_fp_ver') or 'anchor'} "
                        f"({ost.get('reason')}): changed={ost.get('modified_nets', 0) + ost.get('added_nets', 0):,}/"
                        f"{ost.get('total_nets', 0):,} ({chg_pct:.2f}%), deleted={ost.get('deleted_nets', 0):,}, "
                        f"tombstone={ost.get('tombstone_bytes', 0)/1024:.1f} KiB, "
                        f"pack={nrp.total_bytes/1024:.1f} KiB",
                        file=sys.stderr,
                    )
                else:
                    print(
                        f"[net-route] Base L0 ({ost.get('reason')}): {ost.get('total_nets', 0):,} nets, "
                        f"pack={nrp.total_bytes/1024:.1f} KiB, "
                        f"digest={ost.get('digest_total_bytes', 0)/1024:.1f} KiB ({ost.get('digest_shard_count', 0)} shard(s))",
                        file=sys.stderr,
                    )
            if nrp.via_resolution_stats and nrp.via_resolution_stats.get("total", 0) > 0:
                print(format_via_resolution_log(nrp.via_resolution_stats), file=sys.stderr)
            if nrp.via_filter_stats and nrp.via_filter_stats.get("total", 0) > 0:
                print(format_via_filter_log(nrp.via_filter_stats), file=sys.stderr)
        if dual_routing_pack is not None:
            out.built_routing_pack = dual_routing_pack

    want_netlist_pack = bool(args.netlist_pack or args.dry_run_netlist_pack)
    if want_netlist_pack:
        t_nl0 = time.perf_counter()
        cell_lib = CellMetaLibrary()
        src_label = args.def_path.name
        seed_str = f"{version_label_tag}|{stage_key or ''}|{prelim.design_name}|{src_label}"
        nl_pack_id = f"netlist-{sha256(seed_str.encode('utf-8')).hexdigest()[:16]}"

        want_nl_overlay = bool((args.netlist_overlay or args.netlist_base_dirs) and int(args.netlist_max_depth) > 0)
        nl_overlay_anchors: list[dict[str, Any]] | None = None
        nl_fetch_digests_fn: Callable[[Sequence[str]], list[bytes] | None] | None = None
        if want_nl_overlay and args.netlist_base_dirs:
            local_nl_anchors: list[dict[str, Any]] = []
            local_nl_digest_map: dict[str, Path] = {}
            for r_idx, bdir in enumerate(args.netlist_base_dirs):
                am_path = bdir / "anchor_meta.json"
                if not am_path.is_file():
                    continue
                try:
                    am = loads(am_path.read_text(encoding="utf-8"))
                    dshas = [str(s).lower() for s in (am.get("digest_shas") or []) if isinstance(s, str) and len(s) == 64]
                    if not dshas:
                        continue
                    ok_all = True
                    for dsha in dshas:
                        dp = bdir / "digests" / f"{dsha}.fpnetl"
                        if dp.is_file():
                            local_nl_digest_map[dsha] = dp
                        else:
                            ok_all = False
                            break
                    if ok_all:
                        am["order_rank"] = 1000 + r_idx
                        local_nl_anchors.append(am)
                except Exception:
                    pass
            if local_nl_anchors:
                nl_overlay_anchors = local_nl_anchors
                nl_fetch_digests_fn = lambda shas: [local_nl_digest_map[s].read_bytes() for s in shas if s in local_nl_digest_map]
        elif want_nl_overlay and not is_dry_run and args.url:
            nl_base_url = str(args.url).rstrip("/")
            nl_anc_body = {
                k: v
                for k, v in {
                    "project": project_s,
                    "block": block_s,
                    "version": version_s,
                    "net_ver": net_ver_s,
                    "revision": revision_s,
                    "layout": layout_s,
                    "eco_num": eco_num_s,
                    "source_namespace": source_ns_s,
                    "source_kind": "def",
                    "has_coords": True,
                    "max_depth": int(args.netlist_max_depth),
                }.items()
                if v is not None
            }
            try:
                with httpx.Client(timeout=min(float(args.timeout), 60.0)) as aclient:
                    aresp = aclient.post(f"{nl_base_url}/api/area-power/circuit/netlist-anchors", json=nl_anc_body)
                    if aresp.status_code == 200:
                        adata = aresp.json()
                        if isinstance(adata, dict) and adata.get("anchors"):
                            nl_overlay_anchors = list(adata["anchors"])

                            def _fetch_remote_nl_digests(shas: Sequence[str]) -> list[bytes] | None:
                                fbody = {
                                    k: v
                                    for k, v in {
                                        "project": project_s,
                                        "block": block_s,
                                        "version": version_s,
                                        "net_ver": net_ver_s,
                                        "revision": revision_s,
                                        "layout": layout_s,
                                        "eco_num": eco_num_s,
                                        "source_namespace": source_ns_s,
                                        "pack_family": "netlist_pack",
                                        "sha256s": list(shas),
                                    }.items()
                                    if v is not None
                                }
                                try:
                                    with httpx.Client(timeout=float(args.timeout)) as fclient:
                                        fresp = fclient.post(f"{nl_base_url}/api/area-power/circuit/chunks/fetch", json=fbody)
                                        if fresp.status_code != 200:
                                            return None
                                        entries = dict(unpack_cas_chunk_batch(fresp.content))
                                        out_b = [entries[s] for s in shas if s in entries]
                                        return out_b if len(out_b) == len(shas) else None
                                except Exception:
                                    return None

                            nl_fetch_digests_fn = _fetch_remote_nl_digests
            except Exception:
                pass

        nl_extras: dict[str, Any] = {}
        nl_idx_bytes, nl_part_frames, nl_idx = build_def_netlist_pack(
            args.def_path,
            pack_id=nl_pack_id,
            design_stage=stage_key or "",
            source_label=src_label,
            lef_macros=lef_macros,
            cell_lib=cell_lib,
            scene=prelim,
            def_section_index=def_section_index,
            include_clock_nets=True,
            workers=args.workers,
            overlay_anchors=nl_overlay_anchors,
            fetch_digest_shards=nl_fetch_digests_fn,
            build_digest=want_nl_overlay,
            max_overlay_depth=int(args.netlist_max_depth),
            overlay_extras_out=nl_extras,
        )
        if nl_idx.summary.instance_count > 0:
            out.built_netlist_pack = _BuiltUnifiedNetlistPack(
                index=nl_idx,
                index_bytes=nl_idx_bytes,
                index_sha256=sha256(nl_idx_bytes).hexdigest(),
                part_frames=nl_part_frames,
                source_label=src_label,
                tombstone_sha256=nl_extras.get("tombstone_sha256"),
                tombstone_bytes=nl_extras.get("tombstone_bytes"),
                digest_shards=tuple(nl_extras.get("digest_shards") or ()),
                overlay_stats=nl_extras.get("overlay_stats"),
            )
            if nl_idx.overlay is not None:
                ov = nl_idx.overlay
                print(
                    f"[netlist] Overlay d{ov.depth}<-{ov.parent_fp_ver or ov.parent_index_sha256[:12]}: "
                    f"own_nets={ov.own_net_count}/{nl_idx.summary.net_count}, "
                    f"tombstone={ov.tombstone_byte_length / 1024:.1f} KiB",
                    file=sys.stderr,
                )
            out.bench_metrics["netlist_pack_sec"] = round(time.perf_counter() - t_nl0, 3)

    if want_cts_pack:
        t_cts0 = time.perf_counter()
        cts_extractor = create_cts_extractor()
        if args.use_corporate_cts_extractor and cts_extractor is None:
            raise CorporateCtsExtractorNotConfigured(
                "Corporate CTS extractor is not configured yet. Implement vwp/integration/corporate_floorplan.py:create_cts_extractor()."
            )
        out.built_cts_pack = extract_and_build_cts_pack(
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
            clock_policy=args.cts_clock_policy,
            extractor=cts_extractor,
            lef_macros=lef_macros,
            def_section_index=def_section_index,
            pre_extracted_clock_net_stmts=captured_clock_stmts,
            workers=args.workers,
        )
        t_cts_sec = round(time.perf_counter() - t_cts0, 3)
        if out.built_cts_pack is not None and out.built_cts_pack.index.unmatched_clock_nets:
            um_all = out.built_cts_pack.index.unmatched_clock_nets
            um_ports = sum(1 for u in um_all if u.kind == "unmatched_port")
            um_int = len(um_all) - um_ports
            print(
                f"[cts] clock_policy={out.built_cts_pack.index.clock_policy or args.cts_clock_policy}: "
                f"{len(out.built_cts_pack.index.clocks)} clocks, "
                f"{len(um_all)} unmatched physical clock nets preserved in diagnostics "
                f"({um_ports} ports, {um_int} internal)",
                file=sys.stderr,
            )

    if want_routing_pack and out.built_routing_pack is None:
        t_rtg_only0 = time.perf_counter()
        out.built_routing_pack = extract_and_build_routing_pack(
            def_path=args.def_path,
            scene=prelim,
            fp_ver=version_label_tag,
            design_stage=stage_key,
            routing_dump_path=args.routing_dump,
            grid_size=routing_grid_opt,
            workers=args.workers,
        )
        t_route_sec = round(t_route_sec + (time.perf_counter() - t_rtg_only0), 3)

    want_scan_pack = bool(args.scan_pack or args.dry_run_scan_pack or args.scan_def_paths or args.scan_map or args.use_corporate_scan_resolver)
    t_scan_sec = 0.0
    if want_scan_pack:
        scan_resolver = create_scan_resolver()
        if args.use_corporate_scan_resolver and scan_resolver is None:
            raise CorporateScanResolverNotConfigured(
                "Corporate scan resolver is not configured yet. Implement vwp/integration/corporate_floorplan.py:create_scan_resolver()."
            )
        for sdp in args.scan_def_paths:
            if not sdp.is_file():
                print(f"Scan DEF file not found: {sdp}", file=sys.stderr)
                return 2, out
        explicit_scan_specs = []
        scan_map_defs: list[Path] = []
        scan_src_tool: Any = "def"
        if args.scan_map:
            if not args.scan_map.is_file():
                print(f"Scan map JSON file not found: {args.scan_map}", file=sys.stderr)
                return 2, out
            explicit_scan_specs, scan_map_defs, scan_src_tool = load_scan_map_file(args.scan_map)
        t_scan0 = time.perf_counter()
        total_def_ffs = (
            int(out.built_cell_pack.index.totals.ff_count)
            if out.built_cell_pack is not None
            else (int(out.built_cell_name_pack.index.totals.ff_count) if out.built_cell_name_pack is not None else None)
        )
        out.built_scan_pack = extract_and_build_scan_pack(
            def_path=args.def_path,
            scene=prelim,
            fp_ver=version_label_tag,
            design_stage=stage_key,
            lef_macros=lef_macros,
            scan_def_paths=[*args.scan_def_paths, *scan_map_defs],
            explicit_specs=explicit_scan_specs,
            source_tool=scan_src_tool,
            resolver=scan_resolver,
            work_dir=args.def_path.parent,
            project=project_s,
            block=block_s,
            net_ver=net_ver_s,
            revision=revision_s,
            layout=layout_s,
            eco_num=eco_num_s,
            cts_pack=out.built_cts_pack,
            total_def_ff_count=total_def_ffs,
            occ_threshold_um=args.occ_cluster_threshold,
            def_section_index=def_section_index,
            workers=args.workers,
        )
        t_scan_sec = round(time.perf_counter() - t_scan0, 3)

    t_total_extract_sec = round(time.perf_counter() - t_extract0, 3)
    accel_label = "rust" if get_rust_accel() is not None else "python"
    out.bench_metrics.update(
        {
            "net_route_and_routing_sec": t_route_sec,
            **({"net_route_breakdown": net_route_timings} if net_route_timings else {}),
            "cts_pack_sec": t_cts_sec,
            "scan_pack_sec": t_scan_sec,
            "total_extract_sec": t_total_extract_sec,
            "workers": args.workers or min(16, os.cpu_count() or 1),
            "accel": accel_label,
        }
    )
    rt_detail = (
        f" (parse={net_route_timings.get('nets_parse_sec', 0):.2f}s"
        f", cal={net_route_timings.get('via_calibrate_sec', 0):.2f}s"
        f", enc={net_route_timings.get('chunk_encode_sec', 0):.2f}s)"
        if net_route_timings
        else ""
    )
    print(
        f"[timing] accel={accel_label} cell/pin/name={t_parse_sec:.2f}s, net_route/rtg={t_route_sec:.2f}s{rt_detail}, "
        f"cts={t_cts_sec:.2f}s, total={t_total_extract_sec:.2f}s (workers={out.bench_metrics['workers']})",
        file=sys.stderr,
    )

    if (args.auto_place_input or args.dry_run_auto_place_input or args.pdn_spec_path) and out.scene_dict is not None:
        pdn_dict: dict[str, Any] = {}
        if args.pdn_spec_path and args.pdn_spec_path.is_file():
            pdn_text = args.pdn_spec_path.read_text(encoding="utf-8", errors="replace")
            pdn_dict = parse_pdn_spec(pdn_text)
        scene_obj = FloorplanScene.model_validate(out.scene_dict)
        input_pack_dict = synthesize_input_pack_from_scene(
            scene_obj,
            pdn_spec=pdn_dict,
            ignore_existing_cells=bool(args.ignore_existing_cells),
        )
        out.built_auto_place_input_bytes = encode_auto_placement_input_pack(input_pack_dict)

    return None, out
