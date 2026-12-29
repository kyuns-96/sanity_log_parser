"""HTTPS upload orchestration & VWP Reverse-Delta CAS uploader for `vwp.floorplan`.

Strictly free of `psycopg` / database driver imports.
"""
from __future__ import annotations

import argparse
import gzip
from hashlib import sha256
import sys
from typing import Any

import httpx

from common.area_power.jsonutil import dumps, loads
from common.floorplan import (
    BuiltNetRoutePack,
    DEFAULT_INPUT_VIEW_NAME,
    NET_ROUTE_PACK_FORMAT_VERSION,
)
from common.floorplan.pack_registry import STANDARD_FLOORPLAN_PACKS
from common.floorplan.vwp_reverse_delta import (
    DEFAULT_REVERSE_DELTA_STRIDE,
    VwpCasLocalCache,
    commit_index_reverse_delta,
    default_vwp_cas_cache_dir,
    upload_cas_pack_and_index,
    upload_cas_with_reverse_delta,
)
from .bundle_io import _BuiltUnifiedNetlistPack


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


def _upload_standard_pack(
    client: httpx.Client,
    base: str,
    common_identity: dict[str, Any],
    safe_file_stem: str,
    pack: Any,
    *,
    endpoint: str,
    ext: str,
    file_tag: str,
    format_version: int,
    pack_family: str | None = None,
    enable_reverse_delta: bool = True,
    checkpoint_stride: int = DEFAULT_REVERSE_DELTA_STRIDE,
    workers: int = 0,
    local_cache: VwpCasLocalCache | None = None,
) -> int:
    common_meta = {
        **common_identity,
        "pack_id": pack.index.pack_id,
        "part_count": len(pack.parts),
        "format_version": format_version,
    }
    url = f"{base}/api/area-power/floorplans/{endpoint}"
    total_parts = len(pack.parts)
    total_part_bytes = sum(len(pb) for _, pb, _ in pack.parts)
    reused_parts = 0
    uploaded_part_bytes = total_part_bytes
    parts_to_upload = list(pack.parts)
    rev_stats: dict[str, Any] | None = None
    index_plan: dict[str, Any] | None = None

    if pack_family and (parts_to_upload or enable_reverse_delta):
        try:
            cas_res = upload_cas_with_reverse_delta(
                client,
                f"{base}/api/area-power/floorplans",
                common_identity,
                pack_family=pack_family,
                items=[(part_sha, part_bytes) for _, part_bytes, part_sha in parts_to_upload],
                file_stem=f"{safe_file_stem}{file_tag}",
                include_pack_family=True,
                enable_reverse_delta=enable_reverse_delta,
                checkpoint_stride=checkpoint_stride,
                workers=workers,
                local_cache=local_cache,
                want_index_plan=enable_reverse_delta,
                index_sha256=pack.index_sha256,
            )
            if cas_res.get("ok"):
                reused_parts = int(cas_res.get("reused_parts") or 0)
                uploaded_part_bytes = int(cas_res.get("uploaded_bytes") or 0)
                rev_stats = cas_res.get("reverse_delta")
                index_plan = cas_res.get("index_plan")
                parts_to_upload = []
        except Exception:
            parts_to_upload = list(pack.parts)
            reused_parts = 0
            uploaded_part_bytes = total_part_bytes

    for part_no, part_bytes, part_sha in parts_to_upload:
        p_meta = {
            **common_meta,
            "artifact_type": "part",
            "part_no": part_no,
            "sha256": part_sha,
        }
        presp = client.post(
            url,
            data={"metadata": dumps(p_meta)},
            files={"file": (f"{safe_file_stem}{file_tag}_part_{part_no:04d}.{ext}", part_bytes, "application/octet-stream")},
        )
        if presp.status_code not in (200, 201):
            print(presp.text, file=sys.stderr)
            return 1

    idx_meta: dict[str, Any] = {
        **common_meta,
        "artifact_type": "index",
        "part_no": None,
        "sha256": pack.index_sha256,
    }
    if index_plan is not None:
        idx_meta["rev_chain_len"] = int(index_plan.get("next_chain_len") or 0)
    iresp = client.post(
        url,
        data={"metadata": dumps(idx_meta)},
        files={"file": (f"{safe_file_stem}{file_tag}_index.{ext}", pack.index_bytes, "application/octet-stream")},
    )
    if iresp.status_code not in (200, 201):
        print(iresp.text, file=sys.stderr)
        return 1
    try:
        out_payload = iresp.json()
        idx_rev_stats: dict[str, Any] | None = None
        if isinstance(out_payload, dict) and pack_family and enable_reverse_delta and index_plan is not None:
            new_idx_aid = str(out_payload.get("artifact_id") or "")
            if new_idx_aid:
                idx_rev_stats = commit_index_reverse_delta(
                    client,
                    f"{base}/api/area-power/floorplans",
                    common_identity,
                    pack_family=pack_family,
                    new_index_artifact_id=new_idx_aid,
                    new_index_bytes=pack.index_bytes,
                    new_index_sha256=pack.index_sha256,
                    index_plan=index_plan,
                    include_pack_family=True,
                    workers=workers,
                    local_cache=local_cache,
                )
        if isinstance(out_payload, dict) and total_parts > 0:
            saved_b = max(0, total_part_bytes - uploaded_part_bytes)
            dedup_out: dict[str, Any] = {
                "pack_family": pack_family,
                "total_parts": total_parts,
                "uploaded_parts": total_parts - reused_parts,
                "reused_parts": reused_parts,
                "total_part_bytes": total_part_bytes,
                "uploaded_part_bytes": uploaded_part_bytes,
                "saved_bytes": saved_b,
                "dedup_ratio_pct": round((saved_b / total_part_bytes) * 100.0, 1) if total_part_bytes > 0 else 0.0,
            }
            if rev_stats:
                dedup_out["reverse_delta"] = rev_stats
            if idx_rev_stats and (idx_rev_stats.get("flipped_indices") or idx_rev_stats.get("frozen_indices")):
                dedup_out["index_reverse_delta"] = idx_rev_stats
            out_payload["upload_dedup"] = dedup_out
            print(dumps(out_payload))
        else:
            print(iresp.text)
    except Exception:
        print(iresp.text)
    return 0


def _upload_net_route_pack(
    client: httpx.Client,
    base: str,
    common_identity: dict[str, Any],
    safe_file_stem: str,
    pack: BuiltNetRoutePack,
    *,
    reverse_delta: bool,
    rev_stride: int,
    rev_workers: int,
    local_cache: VwpCasLocalCache | None,
) -> int:
    nr_chunks = pack.chunks
    cas_items: list[tuple[str, bytes]] = [(c.sha256, c.framed_bytes) for c in nr_chunks]
    if pack.tombstone_sha256 and pack.tombstone_bytes:
        cas_items.append((pack.tombstone_sha256, pack.tombstone_bytes))
    digest_shas_upload: list[str] = []
    for dsha, dbytes, _ in pack.digest_shards:
        cas_items.append((dsha, dbytes))
        digest_shas_upload.append(dsha)

    nr_use_rev = bool(reverse_delta and pack.index.overlay is None and not digest_shas_upload)
    idx_meta: dict[str, Any] = {
        "pack_id": pack.index.pack_id,
        "chunk_count": len(nr_chunks),
        "format_version": NET_ROUTE_PACK_FORMAT_VERSION,
        **({"digest_shas": digest_shas_upload} if digest_shas_upload else {}),
    }
    res = upload_cas_pack_and_index(
        client,
        f"{base}/api/area-power/floorplans",
        common_identity,
        pack_family="net_route",
        items=cas_items,
        index_endpoint="net-route-pack",
        index_bytes=pack.index_bytes,
        index_sha256=pack.index_sha256,
        index_filename=f"{safe_file_stem}_net_index.fpnet",
        index_metadata=idx_meta,
        file_stem=f"{safe_file_stem}_net",
        enable_reverse_delta=nr_use_rev,
        checkpoint_stride=rev_stride,
        workers=rev_workers,
        local_cache=local_cache,
    )
    if not res.get("ok"):
        print(res.get("error_text") or "Net-route CAS upload failed.", file=sys.stderr)
        return 1

    nr_cas_res = res["cas_result"]
    ndata = res.get("payload")
    nr_idx_rev = res.get("index_reverse_delta")
    if isinstance(ndata, dict):
        ndata["upload_dedup"] = {
            "total_chunks": len(nr_chunks),
            "total_cas_objects": int(nr_cas_res.get("unique_parts") or len(cas_items)),
            "uploaded_chunks": int(nr_cas_res.get("uploaded_parts") or 0),
            "reused_chunks": int(nr_cas_res.get("reused_parts") or 0),
            "uploaded_bytes": int(nr_cas_res.get("uploaded_bytes") or 0),
            "saved_bytes": int(nr_cas_res.get("saved_bytes") or 0),
            "overlay_depth": pack.index.overlay.depth if pack.index.overlay else 0,
            "reverse_delta": nr_cas_res.get("reverse_delta"),
            **(
                {"index_reverse_delta": nr_idx_rev}
                if nr_idx_rev and (nr_idx_rev.get("flipped_indices") or nr_idx_rev.get("frozen_indices"))
                else {}
            ),
        }
        if pack.overlay_stats:
            ndata["overlay_stats"] = pack.overlay_stats
        print(dumps(ndata))
    else:
        print(res["response"].text)
    return 0


def _upload_netlist_pack(
    client: httpx.Client,
    base: str,
    common_identity: dict[str, Any],
    safe_file_stem: str,
    tool_name: str | None,
    pack: _BuiltUnifiedNetlistPack,
    *,
    reverse_delta: bool,
    rev_stride: int,
    rev_workers: int,
    local_cache: VwpCasLocalCache | None,
) -> int:
    nl_refs = pack.index.parts
    nl_cas_items: list[tuple[str, bytes]] = [(ref.sha256, frame) for ref, frame in zip(nl_refs, pack.part_frames)]
    if pack.tombstone_sha256 and pack.tombstone_bytes:
        nl_cas_items.append((pack.tombstone_sha256, pack.tombstone_bytes))
    nl_digest_shas: list[str] = []
    for dsha, dbytes, _ in pack.digest_shards:
        nl_cas_items.append((dsha, dbytes))
        nl_digest_shas.append(dsha)

    circuit_scope = {
        k: v
        for k, v in common_identity.items()
        if k in ("project", "block", "version", "net_ver", "revision", "layout", "eco_num", "source_namespace")
        and v is not None
    }
    nl_use_rev = bool(reverse_delta and pack.index.overlay is None and not nl_digest_shas)
    idx_meta: dict[str, Any] = {
        "pack_id": pack.index.pack_id,
        "tool_name": tool_name or "design_atlas_floorplan",
        "source_label": pack.source_label,
        "digest_shas": nl_digest_shas,
    }
    res = upload_cas_pack_and_index(
        client,
        f"{base}/api/area-power/circuit",
        circuit_scope,
        pack_family="netlist_pack",
        items=nl_cas_items,
        index_endpoint="netlist-pack",
        index_bytes=pack.index_bytes,
        index_sha256=pack.index_sha256,
        index_filename=f"{safe_file_stem}_netlist_index.fpnetl",
        index_metadata=idx_meta,
        file_stem=f"{safe_file_stem}_netlist",
        enable_reverse_delta=nl_use_rev,
        checkpoint_stride=rev_stride,
        workers=rev_workers,
        local_cache=local_cache,
    )
    if not res.get("ok"):
        print(res.get("error_text") or "Netlist CAS upload failed.", file=sys.stderr)
        return 1

    nl_cas_res = res["cas_result"]
    cdata = res.get("payload")
    nl_idx_rev = res.get("index_reverse_delta")
    if isinstance(cdata, dict):
        cdata["upload_dedup"] = {
            "total_parts": len(nl_refs),
            "uploaded_parts": int(nl_cas_res.get("uploaded_parts") or 0),
            "reused_parts": int(nl_cas_res.get("reused_parts") or 0),
            "uploaded_bytes": int(nl_cas_res.get("uploaded_bytes") or 0),
            "saved_bytes": int(nl_cas_res.get("saved_bytes") or 0),
            "reverse_delta": nl_cas_res.get("reverse_delta"),
            **(
                {"index_reverse_delta": nl_idx_rev}
                if nl_idx_rev and (nl_idx_rev.get("flipped_indices") or nl_idx_rev.get("frozen_indices"))
                else {}
            ),
        }
        print(dumps(cdata))
    else:
        print(res["response"].text)
    return 0


def upload_floorplan_artifacts(
    args: argparse.Namespace,
    *,
    base: str,
    common_identity: dict[str, Any],
    scope_kind_s: str,
    title_s: str,
    safe_file_stem: str,
    svg_bytes: bytes | None,
    scene_dict: dict[str, Any] | None,
    standard_packs: dict[str, Any],
    built_net_route_pack: BuiltNetRoutePack | None,
    built_netlist_pack: _BuiltUnifiedNetlistPack | None,
    built_auto_place_input_bytes: bytes | None,
    attachments_to_upload: list[tuple[str, str, str, str, bytes]],
) -> int:
    with httpx.Client(timeout=args.timeout) as client:
        if svg_bytes is not None and scene_dict is not None:
            meta = {
                **common_identity,
                "scope_kind": scope_kind_s,
                "title": title_s,
                "scene": scene_dict,
            }
            svg_wire = svg_bytes
            if not svg_wire.startswith(b"\x1f\x8b"):
                svg_gz = gzip.compress(svg_wire, compresslevel=6, mtime=0)
                if len(svg_gz) < len(svg_wire):
                    svg_wire = svg_gz
            resp = client.post(
                f"{base}/api/area-power/floorplans",
                data={"metadata": dumps(meta)},
                files={"file": (f"{safe_file_stem}.svg", svg_wire, "image/svg+xml")},
            )
            if resp.status_code not in (200, 201):
                print(resp.text, file=sys.stderr)
                return 1
            print(resp.text)

        cas_cache_root = None if args.no_cas_cache else (args.cas_cache_dir or default_vwp_cas_cache_dir())
        vwp_local_cache = VwpCasLocalCache(cas_cache_root) if (args.reverse_delta and cas_cache_root is not None) else None
        rev_workers = int(args.workers or 0)
        rev_stride = max(2, min(32, int(args.reverse_delta_stride)))

        for entry in STANDARD_FLOORPLAN_PACKS:
            pack_obj = standard_packs.get(entry.key)
            if pack_obj is not None:
                fmt_ver = pack_obj.index.format_version if entry.dynamic_format_version else entry.default_format_version
                rc = _upload_standard_pack(
                    client,
                    base,
                    common_identity,
                    safe_file_stem,
                    pack_obj,
                    endpoint=entry.endpoint,
                    ext=entry.ext,
                    file_tag=entry.file_tag,
                    format_version=fmt_ver,
                    pack_family=entry.key,
                    enable_reverse_delta=bool(args.reverse_delta),
                    checkpoint_stride=rev_stride,
                    workers=rev_workers,
                    local_cache=vwp_local_cache,
                )
                if rc != 0:
                    return rc

        if built_net_route_pack is not None:
            rc = _upload_net_route_pack(
                client,
                base,
                common_identity,
                safe_file_stem,
                built_net_route_pack,
                reverse_delta=bool(args.reverse_delta),
                rev_stride=rev_stride,
                rev_workers=rev_workers,
                local_cache=vwp_local_cache,
            )
            if rc != 0:
                return rc

        if built_netlist_pack is not None:
            rc = _upload_netlist_pack(
                client,
                base,
                common_identity,
                safe_file_stem,
                args.tool_name,
                built_netlist_pack,
                reverse_delta=bool(args.reverse_delta),
                rev_stride=rev_stride,
                rev_workers=rev_workers,
                local_cache=vwp_local_cache,
            )
            if rc != 0:
                return rc

        if built_auto_place_input_bytes is not None:
            ap_meta = {
                **common_identity,
                "view_name": DEFAULT_INPUT_VIEW_NAME,
                "sha256": sha256(built_auto_place_input_bytes).hexdigest(),
                "title": f"{title_s or safe_file_stem} — Auto-Placement Input Pack",
            }
            ap_resp = client.post(
                f"{base}/api/area-power/floorplans/auto-place-input",
                data={"metadata": dumps(ap_meta)},
                files={"file": (f"{safe_file_stem}_auto_place.fpopt", built_auto_place_input_bytes, "application/octet-stream")},
            )
            if ap_resp.status_code not in (200, 201):
                print(ap_resp.text, file=sys.stderr)
                return 1
            print(ap_resp.text)

        for kind, view_name, mime, orig_name, img_bytes in attachments_to_upload:
            att_meta = {
                **common_identity,
                "artifact_kind": kind,
                "view_name": view_name,
                "mime_type": mime,
            }
            aresp = client.post(
                f"{base}/api/area-power/floorplans/attachments",
                data={"metadata": dumps(att_meta)},
                files={"file": (orig_name, img_bytes, mime)},
            )
            if aresp.status_code not in (200, 201):
                print(aresp.text, file=sys.stderr)
                return 1
            print(aresp.text)
    return 0
