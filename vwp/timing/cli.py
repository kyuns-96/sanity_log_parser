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
from common.floorplan.net_route_pack import MAX_NET_ROUTE_BATCH_BYTES, pack_cas_chunk_batch
from common.timing import (
    BuiltTimingPackV2,
    TimingDrvSummary,
    TimingEndpointRow,
    TimingPathGroupQor,
    TimingPathTrace,
    aggregate_timing_kpis,
    build_qor_from_endpoints,
    encode_timing_pack,
    encode_timing_pack_v2,
    parse_endpoints_csv,
    parse_native_report_qor,
    parse_native_report_timing,
    parse_paths_jsonl,
    parse_qor_csv,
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
    p.add_argument("--time-unit", choices=("ps", "ns"), default="ps", help="Input time unit for reports/CSVs without explicit *_ps columns")
    p.add_argument("--qor-csv", action="append", default=[], type=Path, help="Canonical timing_qor.csv[.gz] (repeatable)")
    p.add_argument("--endpoints-csv", action="append", default=[], type=Path, help="Canonical timing_endpoints.csv[.gz] (repeatable)")
    p.add_argument("--paths-jsonl", action="append", default=[], type=Path, help="Canonical timing_paths.jsonl[.gz] (repeatable)")
    p.add_argument("--qor-report", action="append", default=[], help="Native report_qor path or SCENARIO=path (repeatable)")
    p.add_argument("--timing-report", action="append", default=[], help="Native report_timing path or SCENARIO=path (repeatable)")
    p.add_argument("--max-traces", type=int, default=500, help="Max detailed pin-by-pin traces to pack (default: 500)")
    p.add_argument("--workers", type=int, default=None, help="Parallel worker threads for Rust extraction/encoding")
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

    for path in args.qor_csv:
        q, d = parse_qor_csv(path.read_bytes(), default_unit=args.time_unit)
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
        eps, trs = parse_native_report_timing(
            path.read_text(encoding="utf-8-sig", errors="replace"),
            scenario=sc,
            time_unit=args.time_unit,
            max_traces=max(0, args.max_traces - len(traces)),
        )
        endpoints.extend(eps)
        for t in trs:
            traces.append(TimingPathTrace(endpoint_index=base_ep_offset + t.endpoint_index, stages=t.stages))

    if not qor_rows and endpoints:
        qor_rows = build_qor_from_endpoints(endpoints)

    if not qor_rows and not drv_rows and not endpoints and not traces:
        print("No timing inputs were parsed. Provide --qor-csv, --qor-report, --endpoints-csv, or --timing-report.", file=sys.stderr)
        return 2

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

    kpi = aggregate_timing_kpis(qor_rows, drv_rows, endpoints)
    if args.dry_run:
        dry_out: dict[str, Any] = {
            "dry_run": True,
            "pack_format": "DATIM2" if pack_v2 is not None else ("DATIM1" if pack_bytes else None),
            "kpi": kpi,
            "qor_row_count": len(qor_rows),
            "drv_row_count": len(drv_rows),
            "endpoint_count": len(endpoints),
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
    if args.tool_version:
        scope["tool_version"] = args.tool_version

    base_url = str(args.url).rstrip("/")
    upload_dedup: dict[str, Any] | None = None
    with httpx.Client(timeout=args.timeout, follow_redirects=False) as client:
        if pack_v2 is not None:
            all_shas = [psha for _, _, psha in pack_v2.parts]
            total_parts = len(pack_v2.parts)
            total_part_bytes = sum(len(pb) for _, pb, _ in pack_v2.parts)
            mresp = client.post(
                f"{base_url}/api/area-power/timing/chunks/missing",
                json={**scope_identity, "sha256s": all_shas},
            )
            if mresp.status_code == 404:
                # Backward compatibility with older VWP-bridge lacking DATIM2 CAS endpoints: fallback to DATIM1
                pack_v2 = None
                pack_bytes = encode_timing_pack(endpoints, traces)
                pack_sha = sha256(pack_bytes).hexdigest()
            else:
                if not mresp.is_success:
                    print(f"Timing CAS missing-check rejected (HTTP {mresp.status_code}): {mresp.text[:400]}", file=sys.stderr)
                    return 1
                missing_set = set(mresp.json().get("missing_sha256s") or [])
                seen_up: set[str] = set()
                to_upload: list[tuple[str, bytes]] = []
                for _, pbytes, psha in pack_v2.parts:
                    if psha in missing_set and psha not in seen_up:
                        seen_up.add(psha)
                        to_upload.append((psha, pbytes))
                uploaded_bytes = sum(len(b) for _, b in to_upload)
                batch_limit = min(10 * 1024 * 1024, MAX_NET_ROUTE_BATCH_BYTES)
                cur_batch: list[tuple[str, bytes]] = []
                cur_bytes = 16
                for psha, pbytes in to_upload:
                    elen = 36 + len(pbytes)
                    if cur_batch and cur_bytes + elen > batch_limit:
                        bresp = client.post(
                            f"{base_url}/api/area-power/timing/chunks/batch",
                            data={"metadata": dumps(scope_identity)},
                            files={"file": (f"{args.block}_timing_parts.fpbat", pack_cas_chunk_batch(cur_batch), "application/octet-stream")},
                        )
                        if not bresp.is_success:
                            print(f"Timing CAS batch upload rejected (HTTP {bresp.status_code}): {bresp.text[:400]}", file=sys.stderr)
                            return 1
                        cur_batch = []
                        cur_bytes = 16
                    cur_batch.append((psha, pbytes))
                    cur_bytes += elen
                if cur_batch:
                    bresp = client.post(
                        f"{base_url}/api/area-power/timing/chunks/batch",
                        data={"metadata": dumps(scope_identity)},
                        files={"file": (f"{args.block}_timing_parts.fpbat", pack_cas_chunk_batch(cur_batch), "application/octet-stream")},
                    )
                    if not bresp.is_success:
                        print(f"Timing CAS batch upload rejected (HTTP {bresp.status_code}): {bresp.text[:400]}", file=sys.stderr)
                        return 1
                saved_b = max(0, total_part_bytes - uploaded_bytes)
                upload_dedup = {
                    "pack_family": "timing_pack",
                    "total_parts": total_parts,
                    "uploaded_parts": len(to_upload),
                    "reused_parts": total_parts - len(to_upload),
                    "total_part_bytes": total_part_bytes,
                    "uploaded_part_bytes": uploaded_bytes,
                    "saved_bytes": saved_b,
                    "dedup_ratio_pct": round((saved_b / total_part_bytes) * 100.0, 1) if total_part_bytes > 0 else 0.0,
                }

        if pack_bytes is not None and pack_sha is not None:
            meta = {
                **scope,
                "sha256": pack_sha,
                "qor_rows": [r.model_dump(mode="python") for r in qor_rows],
                "drv_rows": [r.model_dump(mode="python") for r in drv_rows],
            }
            resp = client.post(
                f"{base_url}/api/area-power/timing/pack",
                data={"metadata": dumps(meta)},
                files={"file": (f"{args.block}_timing.datim", pack_bytes, "application/octet-stream")},
            )
        else:
            body = {
                **scope,
                "time_unit": "ps",
                "qor_rows": [r.model_dump(mode="python") for r in qor_rows],
                "drv_rows": [r.model_dump(mode="python") for r in drv_rows],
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
