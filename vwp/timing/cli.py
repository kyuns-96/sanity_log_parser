"""Extract and upload STA / Timing QoR + `DATIM1` packs from VWP to VWP-bridge.

Supports both canonical CSV/JSONL exports and native PrimeTime / Tempus / Innovus reports:
  bin/timing --project PROJ --block BLK --net-ver N1 --revision r1 --layout POST --eco-num route \\
      --qor-csv timing_qor.csv --endpoints-csv timing_endpoints.csv.gz --paths-jsonl timing_paths.jsonl.gz

  bin/timing --project PROJ --block BLK --net-ver N1 --revision r1 --layout POST --eco-num eco01 \\
      --qor-report func_ssg=qor_ssg.rpt --timing-report func_ssg=setup_ssg.rpt --time-unit ns
"""
from __future__ import annotations

import argparse
from hashlib import sha256
import os
from pathlib import Path
import sys
from typing import Any

import httpx

from common.area_power.jsonutil import dumps, loads
from common.floorplan.vwp_reverse_delta import (
    DEFAULT_REVERSE_DELTA_STRIDE,
    VwpCasLocalCache,
    commit_index_reverse_delta,
    default_vwp_cas_cache_dir,
    upload_cas_with_reverse_delta,
)
from common.timing import (
    BuiltTimingPackV2,
    SignoffSummaryTable,
    TimingDrvSummary,
    TimingEndpointRow,
    TimingPathGroupQor,
    TimingPathTrace,
    TimingViolatorPoint,
    aggregate_timing_kpis,
    build_qor_from_endpoints,
    build_signoff_summary,
    encode_timing_pack,
    encode_timing_pack_v2,
    infer_mode_corner_from_scenario,
    is_wide_signoff_csv,
    load_atlas_sta_directory,
    parse_atlas_sta_batch,
    parse_endpoints_csv,
    parse_native_report_qor,
    parse_paths_jsonl,
    parse_qor_csv,
    parse_signoff_summary_csv,
)


def _split_scenario_arg(raw: str) -> tuple[str, Path]:
    if "=" in raw:
        sc, p = raw.split("=", 1)
        return sc.strip() or "default", Path(p.strip())
    path = Path(raw.strip())
    return path.stem or "default", path


def _parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="timing", description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--project", required=True, help="Registered project name or native project ID")
    p.add_argument("--block", required=True, help="Registered block name or native block ID")
    p.add_argument("--version", help="Registered version ID")
    p.add_argument("--net-ver", dest="net_ver", help="NET_VER for catalog lookup/registration")
    p.add_argument("--revision", help="Revision for catalog lookup/registration")
    p.add_argument("--layout", choices=("PRE", "POST"), help="Layout (PRE or POST)")
    p.add_argument("--eco-num", "--eco", dest="eco_num", help="ECO/stage tag (e.g. place, cts, route, eco01)")
    p.add_argument("--source-namespace", dest="source_namespace", help="Optional source namespace")
    p.add_argument("--register-version", action="store_true", help="Register version if absent")
    p.add_argument("--tool", default="primetime", help="STA tool name (primetime, tempus, innovus, icc2)")
    p.add_argument("--tool-version", dest="tool_version", help="Optional tool version string")
    p.add_argument("--time-unit", choices=("ps", "ns"), default="ps", help="Input report time unit when not declared in report/meta (default: ps; displayed in ns)")
    p.add_argument("--sta-dir", action="append", default=[], type=Path,
                   help="ATLAS_STA_V1 MCMM directory exported by `export_atlas_sta.tcl` (repeatable, parallel Rust parse)")
    p.add_argument("--summary-csv", action="append", default=[], type=Path,
                   help="Wide 10-category Signoff Summary CSV/TSV (Mode x Corner + Total + Total(uniq), 1- or 2-row header)")
    p.add_argument("--qor-csv", action="append", default=[], type=Path, help="Canonical timing_qor.csv[.gz] (repeatable)")
    p.add_argument("--endpoints-csv", action="append", default=[], type=Path, help="Canonical timing_endpoints.csv[.gz] (repeatable)")
    p.add_argument("--paths-jsonl", action="append", default=[], type=Path, help="Canonical timing_paths.jsonl[.gz] (repeatable)")
    p.add_argument("--qor-report", action="append", default=[], help="Native report_qor path or SCENARIO=path (repeatable)")
    p.add_argument("--timing-report", action="append", default=[], help="Native report_timing path or SCENARIO=path (repeatable)")
    p.add_argument("--max-traces", type=int, default=50000, help="Max detailed pin-by-pin traces to pack per file/total (default: 50000)")
    p.add_argument("--workers", type=int, default=None, help="Parallel worker threads for Rust extraction/encoding")
    p.add_argument("--reverse-delta", dest="reverse_delta", action=argparse.BooleanOptionalAction, default=True,
                   help="Compute DAFPDLT1 Reverse Deltas in parallel on VWP for timing_pack parts + manifest (default: enabled)")
    p.add_argument("--reverse-delta-stride", dest="reverse_delta_stride", type=int, default=DEFAULT_REVERSE_DELTA_STRIDE,
                   help=f"Skip-checkpoint stride for reverse delta chains (default: {DEFAULT_REVERSE_DELTA_STRIDE})")
    p.add_argument("--cas-cache-dir", dest="cas_cache_dir", type=Path, default=None,
                   help="Optional local disk cache directory for L0 CAS chunks")
    p.add_argument("--no-cas-cache", dest="no_cas_cache", action="store_true", default=False,
                   help="Disable local disk CAS chunk cache on VWP")
    p.add_argument("--pack-version", type=int, choices=(1, 2), default=2, help="Pack format: 2=DATIM2 CDC/CAS (default), 1=legacy DATIM1")
    p.add_argument("--out-pack", type=Path, help="Optional local output path to save encoded DATIM1/DATIM2 pack")
    p.add_argument("--dry-run", action="store_true", help="Parse, pack DATIM2/DATIM1, and print KPI/size summary without uploading")
    p.add_argument("--url", default=os.environ.get("AREA_POWER_SERVER_URL"), help="VWP-bridge base URL (or AREA_POWER_SERVER_URL)")
    p.add_argument("--timeout", type=float, default=300, help="HTTP timeout seconds")
    return p


def main(argv: list[str] | None = None) -> int:
    parser = _parser()
    args = parser.parse_args(argv)

    qor_rows: list[TimingPathGroupQor] = []
    drv_rows: list[TimingDrvSummary] = []
    endpoints: list[TimingEndpointRow] = []
    traces: list[TimingPathTrace] = []
    violators: list[TimingViolatorPoint] = []
    explicit_signoff: SignoffSummaryTable | None = None
    scenario_meta: dict[str, dict[str, str]] = {}
    detected_tool_version: str | None = args.tool_version

    for sta_dir in args.sta_dir:
        loaded = load_atlas_sta_directory(
            sta_dir,
            default_time_unit=args.time_unit if args.time_unit else "ns",
            max_traces_per_file=args.max_traces,
            workers=args.workers,
        )
        base_ep_offset = len(endpoints)
        qor_rows.extend(loaded["qor_rows"])
        drv_rows.extend(loaded["drv_rows"])
        endpoints.extend(loaded["endpoints"])
        violators.extend(loaded.get("violators") or [])
        for t in loaded["traces"]:
            traces.append(TimingPathTrace.model_construct(endpoint_index=base_ep_offset + t.endpoint_index, stages=t.stages))
        scenario_meta.update(loaded.get("scenario_meta") or {})
        if not detected_tool_version and loaded.get("tool_version"):
            detected_tool_version = str(loaded["tool_version"])

    for path in args.summary_csv:
        parsed_sig = parse_signoff_summary_csv(path.read_bytes(), default_unit=args.time_unit)
        if explicit_signoff is None:
            explicit_signoff = parsed_sig
        else:
            explicit_signoff = build_signoff_summary(
                explicit_signoff=SignoffSummaryTable(
                    rows=[*explicit_signoff.rows, *parsed_sig.rows],
                    total={**explicit_signoff.total, **parsed_sig.total},
                    total_uniq={**explicit_signoff.total_uniq, **parsed_sig.total_uniq},
                    uniq_source="explicit" if (explicit_signoff.total_uniq or parsed_sig.total_uniq) else "unavailable",
                    units={**explicit_signoff.units, **parsed_sig.units},
                )
            )

    for path in args.qor_csv:
        raw_q = path.read_bytes()
        if explicit_signoff is None and is_wide_signoff_csv(raw_q):
            explicit_signoff = parse_signoff_summary_csv(raw_q, default_unit=args.time_unit)
        else:
            q, d = parse_qor_csv(raw_q, default_unit=args.time_unit)
            qor_rows.extend(q)
            drv_rows.extend(d)

    for item in args.qor_report:
        sc, path = _split_scenario_arg(item)
        q, d = parse_native_report_qor(path.read_text(encoding="utf-8-sig", errors="replace"), scenario=sc, time_unit=args.time_unit)
        qor_rows.extend(q)
        drv_rows.extend(d)

    for path in args.endpoints_csv:
        endpoints.extend(parse_endpoints_csv(path.read_bytes(), default_unit=args.time_unit))

    for path in args.paths_jsonl:
        traces.extend(parse_paths_jsonl(path.read_bytes(), max_traces=args.max_traces))

    for item in args.timing_report:
        sc, path = _split_scenario_arg(item)
        base_ep_offset = len(endpoints)
        eps, trs = parse_atlas_sta_batch(
            [(sc, "", args.time_unit, "", path)],
            max_traces_per_file=max(0, args.max_traces - len(traces)),
            workers=args.workers,
        )
        endpoints.extend(eps)
        for t in trs:
            traces.append(TimingPathTrace.model_construct(endpoint_index=base_ep_offset + t.endpoint_index, stages=t.stages))

    if not qor_rows and endpoints:
        qor_rows = build_qor_from_endpoints(endpoints)

    # Populate missing mode/corner tags & scenario_meta for 2D Mode x Corner matrix rendering
    for r in qor_rows:
        sm = scenario_meta.get(r.scenario)
        if sm is None:
            m, c, pvt, rc = infer_mode_corner_from_scenario(r.scenario)
            sm = {"mode": r.mode or m, "corner": r.corner or c, "pvt": pvt, "rc": rc}
            scenario_meta[r.scenario] = sm
        if not r.mode and sm.get("mode"):
            r.mode = sm["mode"]
        if not r.corner and sm.get("corner"):
            r.corner = sm["corner"]

    if not qor_rows and not drv_rows and not endpoints and not traces and explicit_signoff is None:
        print("No timing inputs were parsed. Provide --sta-dir, --summary-csv, --qor-csv, --qor-report, --endpoints-csv, or --timing-report.", file=sys.stderr)
        return 2

    signoff_summary = build_signoff_summary(
        qor_rows,
        drv_rows,
        endpoints,
        violators,
        scenario_meta=scenario_meta,
        explicit_signoff=explicit_signoff,
    )
    for row in signoff_summary.rows:
        scenario_meta.setdefault(
            row.scenario,
            {"mode": row.mode, "corner": row.corner, "pvt": row.pvt or "", "rc": row.rc or ""},
        )

    pack_v2: BuiltTimingPackV2 | None = None
    pack_bytes: bytes | None = None
    pack_sha: str | None = None
    if endpoints or traces:
        if args.pack_version == 2:
            pack_v2 = encode_timing_pack_v2(endpoints, traces, workers=args.workers)
            pack_bytes = pack_v2.manifest_bytes
            pack_sha = pack_v2.manifest_sha256
        else:
            pack_bytes = encode_timing_pack(endpoints, traces)
            pack_sha = sha256(pack_bytes).hexdigest()
        if args.out_pack:
            args.out_pack.write_bytes(pack_bytes)

    kpi = aggregate_timing_kpis(
        qor_rows,
        drv_rows,
        endpoints,
        violators=violators,
        scenario_meta=scenario_meta,
        signoff_summary=signoff_summary,
    )
    if args.dry_run:
        dry_out: dict[str, Any] = {
            "dry_run": True,
            "pack_format": "DATIM2" if pack_v2 is not None else ("DATIM1" if pack_bytes else None),
            "kpi": kpi,
            "signoff_row_count": len(signoff_summary.rows),
            "signoff_uniq_source": signoff_summary.uniq_source,
            "qor_row_count": len(qor_rows),
            "drv_row_count": len(drv_rows),
            "endpoint_count": len(endpoints),
            "violator_point_count": len(violators),
            "trace_count": len(traces),
            "pack_bytes": pack_v2.total_bytes if pack_v2 is not None else (len(pack_bytes) if pack_bytes else 0),
            "pack_sha256": pack_sha,
        }
        if pack_v2 is not None:
            dry_out["manifest_bytes"] = len(pack_v2.manifest_bytes)
            dry_out["part_count"] = len(pack_v2.parts)
        print(dumps(dry_out))
        return 0

    if not args.url:
        parser.error("Provide --url or set AREA_POWER_SERVER_URL (or use --dry-run)")

    scope_identity: dict[str, Any] = {
        "project": args.project,
        "block": args.block,
        "register_version": bool(args.register_version),
    }
    for k in ("version", "net_ver", "revision", "layout", "eco_num", "source_namespace"):
        v = getattr(args, k, None)
        if v:
            scope_identity[k] = v
    scope: dict[str, Any] = {
        **scope_identity,
        "tool_name": args.tool,
    }
    if detected_tool_version:
        scope["tool_version"] = detected_tool_version
    extra_metadata: dict[str, Any] = {}
    if scenario_meta:
        extra_metadata["scenario_meta"] = scenario_meta

    base_url = str(args.url).rstrip("/")
    upload_dedup: dict[str, Any] | None = None
    timing_index_plan: dict[str, Any] | None = None
    cas_cache_root = None if args.no_cas_cache else (args.cas_cache_dir or default_vwp_cas_cache_dir())
    vwp_local_cache = VwpCasLocalCache(cas_cache_root) if (args.reverse_delta and cas_cache_root is not None) else None
    rev_workers = int(args.workers or 0)
    rev_stride = max(2, min(32, int(args.reverse_delta_stride)))

    with httpx.Client(timeout=args.timeout, follow_redirects=False) as client:
        if pack_v2 is not None:
            total_parts = len(pack_v2.parts)
            total_part_bytes = sum(len(pb) for _, pb, _ in pack_v2.parts)
            cas_res = upload_cas_with_reverse_delta(
                client,
                f"{base_url}/api/area-power/timing",
                scope_identity,
                pack_family="timing_pack",
                items=[(psha, pbytes) for _, pbytes, psha in pack_v2.parts],
                file_stem=f"{args.block}_timing",
                include_pack_family=False,
                enable_reverse_delta=bool(args.reverse_delta),
                checkpoint_stride=rev_stride,
                workers=rev_workers,
                local_cache=vwp_local_cache,
                want_index_plan=bool(args.reverse_delta),
                index_sha256=pack_sha,
            )
            if not cas_res.get("ok") and cas_res.get("status_code") == 404:
                # Backward compatibility with older VWP-bridge lacking DATIM2 CAS endpoints: fallback to DATIM1
                pack_v2 = None
                pack_bytes = encode_timing_pack(endpoints, traces)
                pack_sha = sha256(pack_bytes).hexdigest()
            elif not cas_res.get("ok"):
                print(
                    f"Timing CAS upload rejected (HTTP {cas_res.get('status_code')}): {str(cas_res.get('error_text') or '')[:400]}",
                    file=sys.stderr,
                )
                return 1
            else:
                timing_index_plan = cas_res.get("index_plan")
                uploaded_bytes = int(cas_res.get("uploaded_bytes") or 0)
                saved_b = max(0, total_part_bytes - uploaded_bytes)
                upload_dedup = {
                    "pack_family": "timing_pack",
                    "total_parts": total_parts,
                    "uploaded_parts": int(cas_res.get("uploaded_parts") or 0),
                    "reused_parts": int(cas_res.get("reused_parts") or 0),
                    "total_part_bytes": total_part_bytes,
                    "uploaded_part_bytes": uploaded_bytes,
                    "saved_bytes": saved_b,
                    "dedup_ratio_pct": round((saved_b / total_part_bytes) * 100.0, 1) if total_part_bytes > 0 else 0.0,
                    "reverse_delta": cas_res.get("reverse_delta"),
                }

        if pack_bytes is not None and pack_sha is not None:
            meta: dict[str, Any] = {
                **scope,
                "sha256": pack_sha,
                "qor_rows": [r.model_dump(mode="python") for r in qor_rows],
                "drv_rows": [r.model_dump(mode="python") for r in drv_rows],
                "signoff_summary": signoff_summary.model_dump(mode="python"),
                "metadata": extra_metadata,
            }
            if timing_index_plan is not None:
                meta["rev_chain_len"] = int(timing_index_plan.get("next_chain_len") or 0)
            resp = client.post(
                f"{base_url}/api/area-power/timing/pack",
                data={"metadata": dumps(meta)},
                files={"file": (f"{args.block}_timing.datim", pack_bytes, "application/octet-stream")},
            )
            if resp.is_success and args.reverse_delta and timing_index_plan is not None:
                try:
                    tmp_out = loads(resp.content)
                    tpk_aid = str(((tmp_out.get("timing_pack") or {}) if isinstance(tmp_out, dict) else {}).get("artifact_id") or "")
                    if tpk_aid:
                        idx_rev = commit_index_reverse_delta(
                            client,
                            f"{base_url}/api/area-power/timing",
                            scope_identity,
                            pack_family="timing_pack",
                            new_index_artifact_id=tpk_aid,
                            new_index_bytes=pack_bytes,
                            new_index_sha256=pack_sha,
                            index_plan=timing_index_plan,
                            include_pack_family=False,
                            workers=rev_workers,
                            local_cache=vwp_local_cache,
                        )
                        if upload_dedup is not None and (idx_rev.get("flipped_indices") or idx_rev.get("frozen_indices")):
                            upload_dedup["index_reverse_delta"] = idx_rev
                except Exception:
                    pass
        else:
            body = {
                **scope,
                "time_unit": "ps",
                "qor_rows": [r.model_dump(mode="python") for r in qor_rows],
                "drv_rows": [r.model_dump(mode="python") for r in drv_rows],
                "signoff_summary": signoff_summary.model_dump(mode="python"),
                "metadata": extra_metadata,
            }
            resp = client.post(
                f"{base_url}/api/area-power/timing/summary",
                content=dumps(body).encode("utf-8"),
                headers={"Content-Type": "application/json"},
            )
    if not resp.is_success:
        print(f"Timing upload rejected (HTTP {resp.status_code}): {resp.text[:400]}", file=sys.stderr)
        return 1
    out_obj = loads(resp.content)
    if isinstance(out_obj, dict) and upload_dedup is not None:
        out_obj["upload_dedup"] = upload_dedup
    print(dumps(out_obj))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
