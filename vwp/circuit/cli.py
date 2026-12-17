"""VWP Local Circuit Pack CLI (`python -m vwp.circuit`).

Parses gate-level Verilog netlist(s) + optional SDC + optional LEF/Liberty metadata locally
inside VWP, compresses them into `DAFPNETL` / `DAFPSDC1` binary packs (<= 3.5 MiB parts),
and optionally uploads them via 2-step CAS deduplication to `vwp_bridge`.
"""
from __future__ import annotations

import argparse
from hashlib import sha256
import json
from pathlib import Path
import sys
from typing import Any

import httpx

from common.circuit import (
    CellMetaLibrary,
    NETLIST_MAX_OVERLAY_DEPTH,
    build_def_netlist_pack,
    build_netlist_pack,
    build_sdc_pack,
    parse_sdc_files,
    parse_verilog_files,
)
from common.floorplan.lef_parser import parse_lef_macros
from common.floorplan.net_route_pack import unpack_cas_chunk_batch
from common.floorplan.vwp_reverse_delta import (
    DEFAULT_REVERSE_DELTA_STRIDE,
    VwpCasLocalCache,
    commit_index_reverse_delta,
    default_vwp_cas_cache_dir,
    upload_cas_with_reverse_delta,
)


def _upload_pack_cas(
    client: httpx.Client,
    bridge_url: str,
    *,
    scope_meta: dict[str, Any],
    pack_family: str,
    pack_id: str,
    index_frame: bytes,
    part_refs: list[Any],
    part_frames: list[bytes],
    mode_name: str = "",
    source_label: str = "",
    extra_cas_frames: dict[str, bytes] | None = None,
    digest_shas: list[str] | None = None,
    enable_reverse_delta: bool = True,
    checkpoint_stride: int = DEFAULT_REVERSE_DELTA_STRIDE,
    workers: int = 0,
    local_cache: VwpCasLocalCache | None = None,
) -> dict[str, Any]:
    base = bridge_url.rstrip("/")
    items: list[tuple[str, bytes]] = [(r.sha256, f) for r, f in zip(part_refs, part_frames)]
    if extra_cas_frames:
        for sh, f in extra_cas_frames.items():
            items.append((sh, f))
    idx_sha = sha256(index_frame).hexdigest()
    use_rev = bool(enable_reverse_delta and not extra_cas_frames and not digest_shas)
    cas_res = upload_cas_with_reverse_delta(
        client,
        f"{base}/api/area-power/circuit",
        scope_meta,
        pack_family=pack_family,
        items=items,
        file_stem=pack_family,
        include_pack_family=True,
        enable_reverse_delta=use_rev,
        checkpoint_stride=checkpoint_stride,
        workers=workers,
        local_cache=local_cache,
        want_index_plan=use_rev,
        index_sha256=idx_sha,
        extra_missing_fields={"mode_name": mode_name} if mode_name else None,
    )
    if not cas_res.get("ok"):
        raise RuntimeError(f"Circuit CAS upload failed (HTTP {cas_res.get('status_code')}): {cas_res.get('error_text')}")
    idx_plan = cas_res.get("index_plan")

    idx_endpoint = "netlist-pack" if pack_family == "netlist_pack" else "sdc-pack"
    idx_meta: dict[str, Any] = {
        **scope_meta,
        "pack_id": pack_id,
        "sha256": idx_sha,
        "mode_name": mode_name,
        "source_label": source_label,
        **({"digest_shas": list(digest_shas)} if digest_shas else {}),
        **({"rev_chain_len": int(idx_plan.get("next_chain_len") or 0)} if idx_plan is not None else {}),
    }
    idx_resp = client.post(
        f"{base}/api/area-power/circuit/{idx_endpoint}",
        data={"metadata": json.dumps(idx_meta)},
        files={"file": (f"{pack_family}_index.bin", index_frame, "application/octet-stream")},
    )
    idx_resp.raise_for_status()
    payload = idx_resp.json()
    if use_rev and idx_plan is not None and payload.get("artifact_id"):
        idx_rev = commit_index_reverse_delta(
            client,
            f"{base}/api/area-power/circuit",
            scope_meta,
            pack_family=pack_family,
            new_index_artifact_id=str(payload["artifact_id"]),
            new_index_bytes=index_frame,
            new_index_sha256=idx_sha,
            index_plan=idx_plan,
            include_pack_family=True,
            workers=workers,
            local_cache=local_cache,
        )
        if idx_rev.get("flipped_indices") or idx_rev.get("frozen_indices"):
            payload["index_reverse_delta"] = idx_rev
    payload["uploaded_parts"] = int(cas_res.get("uploaded_parts") or 0)
    payload["reused_cas_parts"] = int(cas_res.get("reused_parts") or 0)
    payload["reverse_delta"] = cas_res.get("reverse_delta")
    return payload


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description="Extract and upload compressed Netlist/SDC packs for GCA Schematic & AI analysis.")
    p.add_argument("--netlist", action="append", default=[], help="Gate-level Verilog file (.v, .vg, .v.gz); repeatable.")
    p.add_argument("--def", dest="def_path", type=Path, default=None, help="Physical DEF file (.def, .def.gz) for unified DAFPNETL v2 with coordinates.")
    p.add_argument("--sdc", action="append", default=[], help="SDC constraint file (.sdc, .sdc.gz); repeatable.")
    p.add_argument("--lef", action="append", default=[], help="Optional LEF file(s) for exact cell pin directions.")
    p.add_argument("--lib", action="append", default=[], help="Optional Liberty (.lib) file(s) for exact pin/cell roles.")
    p.add_argument("--top", default=None, help="Explicit top module name (auto-detected if omitted).")
    p.add_argument("--mode", default="", help="Optional SDC mode name (e.g., func, scan).")
    p.add_argument("--project", default="", help="Atlas project name.")
    p.add_argument("--block", default="", help="Atlas block name.")
    p.add_argument("--net-ver", default="", help="Version net_ver.")
    p.add_argument("--revision", default="", help="Version revision.")
    p.add_argument("--eco-num", default="", help="Version eco_num / design stage.")
    p.add_argument("--layout", choices=["PRE", "POST"], default=None, help="Layout phase (PRE/POST).")
    p.add_argument("--source-namespace", default=None, help="Optional catalog source_namespace.")
    p.add_argument("--bridge-url", default="", help="VWP Bridge base URL (if provided, uploads packs via CAS).")
    p.add_argument("--timeout", type=float, default=120.0, help="HTTP timeout seconds.")
    p.add_argument("--workers", type=int, default=None, help="Parallel worker threads for Rust extraction/encoding.")
    p.add_argument("--reverse-delta", dest="reverse_delta", action=argparse.BooleanOptionalAction, default=True,
                   help="Compute DAFPDLT1 Reverse Deltas in parallel on VWP for netlist/SDC packs + indices (default: enabled).")
    p.add_argument("--reverse-delta-stride", dest="reverse_delta_stride", type=int, default=DEFAULT_REVERSE_DELTA_STRIDE,
                   help=f"Skip-checkpoint stride for reverse delta chains (default: {DEFAULT_REVERSE_DELTA_STRIDE}).")
    p.add_argument("--cas-cache-dir", dest="cas_cache_dir", type=Path, default=None,
                   help="Optional local disk cache directory for L0 CAS chunks.")
    p.add_argument("--no-cas-cache", dest="no_cas_cache", action="store_true", default=False,
                   help="Disable local disk CAS chunk cache on VWP.")
    p.add_argument("--netlist-overlay", dest="netlist_overlay", action=argparse.BooleanOptionalAction, default=False,
                   help="Legacy forward-overlay mode for DAFPNETL v2 netlist packs (default: disabled; unified --reverse-delta is used).")
    p.add_argument("--netlist-max-depth", dest="netlist_max_depth", type=int, default=NETLIST_MAX_OVERLAY_DEPTH,
                   help=f"Maximum overlay chain depth for netlist packs (default: {NETLIST_MAX_OVERLAY_DEPTH}).")
    p.add_argument("--out-dir", default="", help="Optional directory to write generated binary packs & summary JSON.")
    return p


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    if not args.netlist and not args.def_path and not args.sdc:
        print("Error: specify at least one --netlist, --def, or --sdc input file.", file=sys.stderr)
        return 2

    out_dir = Path(args.out_dir) if args.out_dir else None
    if out_dir is not None:
        out_dir.mkdir(parents=True, exist_ok=True)

    scope_meta = {
        k: v
        for k, v in {
            "project": args.project,
            "block": args.block,
            "net_ver": args.net_ver or None,
            "revision": args.revision or None,
            "eco_num": args.eco_num or None,
            "layout": args.layout,
            "source_namespace": args.source_namespace,
        }.items()
        if v is not None and v != ""
    }

    report: dict[str, Any] = {}
    cas_cache_root = None if args.no_cas_cache else (args.cas_cache_dir or default_vwp_cas_cache_dir())
    vwp_local_cache = VwpCasLocalCache(cas_cache_root) if (args.reverse_delta and cas_cache_root is not None) else None
    rev_workers = int(args.workers or 0)
    rev_stride = max(2, min(32, int(args.reverse_delta_stride)))
    client = httpx.Client(timeout=args.timeout) if args.bridge_url else None
    try:
        if args.netlist or args.def_path:
            cell_lib = CellMetaLibrary()
            if args.lef:
                cell_lib.load_lef(args.lef)
            if args.lib:
                cell_lib.load_liberty(args.lib)

            want_nl_overlay = bool(args.netlist_overlay and int(args.netlist_max_depth) > 0)
            nl_anchors: list[dict[str, Any]] | None = None
            nl_fetch_fn = None
            src_kind = "def" if args.def_path is not None else "verilog"
            if want_nl_overlay and client is not None and scope_meta.get("project") and scope_meta.get("block"):
                base = args.bridge_url.rstrip("/")
                try:
                    aresp = client.post(
                        f"{base}/api/area-power/circuit/netlist-anchors",
                        json={
                            **scope_meta,
                            "source_kind": src_kind,
                            "has_coords": args.def_path is not None,
                            "max_depth": int(args.netlist_max_depth),
                        },
                    )
                    if aresp.status_code == 200 and aresp.json().get("anchors"):
                        nl_anchors = list(aresp.json()["anchors"])

                        def _fetch_nl(shas: list[str] | tuple[str, ...]) -> list[bytes] | None:
                            try:
                                fresp = client.post(
                                    f"{base}/api/area-power/circuit/chunks/fetch",
                                    json={**scope_meta, "pack_family": "netlist_pack", "sha256s": list(shas)},
                                )
                                if fresp.status_code != 200:
                                    return None
                                entries = dict(unpack_cas_chunk_batch(fresp.content))
                                out_b = [entries[s] for s in shas if s in entries]
                                return out_b if len(out_b) == len(shas) else None
                            except Exception:
                                return None

                        nl_fetch_fn = _fetch_nl
                except Exception:
                    pass

            nl_extras: dict[str, Any] = {}
            if args.def_path is not None:
                lef_macros = (
                    parse_lef_macros([Path(p) for p in args.lef], extract_pin_shapes=False, workers=args.workers)
                    if args.lef
                    else {}
                )
                src_label = args.def_path.name
                pack_id = f"netlist-{sha256((args.def_path.stem + ':' + (args.eco_num or '') + ':' + src_label).encode()).hexdigest()[:16]}"
                idx_frame, part_frames, idx = build_def_netlist_pack(
                    args.def_path,
                    pack_id=pack_id,
                    design_stage=args.eco_num or "",
                    source_label=src_label,
                    lef_macros=lef_macros,
                    cell_lib=cell_lib,
                    include_clock_nets=True,
                    workers=args.workers,
                    overlay_anchors=nl_anchors,
                    fetch_digest_shards=nl_fetch_fn,
                    build_digest=want_nl_overlay,
                    max_overlay_depth=int(args.netlist_max_depth),
                    overlay_extras_out=nl_extras,
                )
            else:
                elab = parse_verilog_files(args.netlist, cell_lib=cell_lib, top_module=args.top, workers=args.workers)
                src_label = ",".join(Path(p).name for p in args.netlist)
                pack_id = f"netlist-{sha256((elab.top_module + ':' + str(len(elab.instances)) + ':' + src_label).encode()).hexdigest()[:16]}"
                idx_frame, part_frames, idx = build_netlist_pack(
                    elab,
                    pack_id=pack_id,
                    design_stage=args.eco_num or "",
                    source_label=src_label,
                    workers=args.workers,
                    overlay_anchors=nl_anchors,
                    fetch_digest_shards=nl_fetch_fn,
                    build_digest=want_nl_overlay,
                    max_overlay_depth=int(args.netlist_max_depth),
                    overlay_extras_out=nl_extras,
                )
            if out_dir is not None:
                (out_dir / "netlist_index.bin").write_bytes(idx_frame)
                for ref, frame in zip(idx.parts, part_frames):
                    (out_dir / f"netlist_part_{ref.part_no:04d}.bin").write_bytes(frame)
                (out_dir / "netlist_summary.json").write_text(idx.model_dump_json(indent=2), encoding="utf-8")
            report["netlist"] = {
                "pack_id": idx.pack_id,
                "index_bytes": len(idx_frame),
                "part_count": len(part_frames),
                "total_compressed_bytes": len(idx_frame) + sum(len(f) for f in part_frames),
                "overlay_depth": idx.overlay.depth if idx.overlay is not None else 0,
                "summary": idx.summary.model_dump(),
            }
            if client is not None:
                extra_cas: dict[str, bytes] = {}
                if nl_extras.get("tombstone_sha256") and nl_extras.get("tombstone_bytes"):
                    extra_cas[str(nl_extras["tombstone_sha256"])] = bytes(nl_extras["tombstone_bytes"])
                dshas_out: list[str] = []
                for dsha, dbytes, _ in nl_extras.get("digest_shards") or ():
                    extra_cas[str(dsha)] = bytes(dbytes)
                    dshas_out.append(str(dsha))
                report["netlist"]["upload"] = _upload_pack_cas(
                    client,
                    args.bridge_url,
                    scope_meta=scope_meta,
                    pack_family="netlist_pack",
                    pack_id=idx.pack_id,
                    index_frame=idx_frame,
                    part_refs=idx.parts,
                    part_frames=part_frames,
                    source_label=src_label,
                    extra_cas_frames=extra_cas or None,
                    digest_shas=dshas_out or None,
                    enable_reverse_delta=bool(args.reverse_delta),
                    checkpoint_stride=rev_stride,
                    workers=rev_workers,
                    local_cache=vwp_local_cache,
                )

        if args.sdc:
            sdc_data = parse_sdc_files(args.sdc)
            src_label = ",".join(Path(p).name for p in args.sdc)
            pack_id = f"sdc-{sha256((src_label + ':' + str(len(sdc_data.clocks)) + ':' + str(len(sdc_data.case_analyses))).encode()).hexdigest()[:16]}"
            idx_frame, part_frames, idx = build_sdc_pack(
                sdc_data,
                pack_id=pack_id,
                design_stage=args.eco_num or "",
                mode_name=args.mode,
                source_label=src_label,
            )
            if out_dir is not None:
                (out_dir / "sdc_index.bin").write_bytes(idx_frame)
                for ref, frame in zip(idx.parts, part_frames):
                    (out_dir / f"sdc_part_{ref.part_no:04d}.bin").write_bytes(frame)
                (out_dir / "sdc_summary.json").write_text(idx.model_dump_json(indent=2), encoding="utf-8")
            report["sdc"] = {
                "pack_id": idx.pack_id,
                "index_bytes": len(idx_frame),
                "part_count": len(part_frames),
                "total_compressed_bytes": len(idx_frame) + sum(len(f) for f in part_frames),
                "summary": idx.summary.model_dump(),
            }
            if client is not None:
                report["sdc"]["upload"] = _upload_pack_cas(
                    client,
                    args.bridge_url,
                    scope_meta=scope_meta,
                    pack_family="sdc_pack",
                    pack_id=idx.pack_id,
                    index_frame=idx_frame,
                    part_refs=idx.parts,
                    part_frames=part_frames,
                    mode_name=args.mode,
                    source_label=src_label,
                    enable_reverse_delta=bool(args.reverse_delta),
                    checkpoint_stride=rev_stride,
                    workers=rev_workers,
                    local_cache=vwp_local_cache,
                )
    finally:
        if client is not None:
            client.close()

    print(json.dumps(report, ensure_ascii=False, indent=2))
    return 0
