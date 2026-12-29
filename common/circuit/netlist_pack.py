"""Unified CDC/CAS Netlist Connectivity Pack (`DAFPNETL` v2) Builder & Backward-Compatible Facade."""
from __future__ import annotations

from collections import defaultdict
from hashlib import sha256
import json
import os
from typing import Any, Callable, Literal, Sequence

from common.floorplan._pack_common import (
    compress_zlib_deterministic,
    should_cut_cdc_item,
)
from common.floorplan._rust_accel import require_rust_accel
from .cell_meta import (
    CODE_TO_LOGIC_KIND,
    CODE_TO_PIN_DIR,
    CODE_TO_PIN_ROLE,
    LOGIC_KIND_TO_CODE,
    PIN_DIR_TO_CODE,
    PIN_ROLE_TO_CODE,
)
from .netlist_graph import (
    NetlistGraph,
    _decode_netlist_graph_overlay,
    decode_netlist_graph,
)
from .netlist_models import (
    CDC_CHUNK_BODY_MAGIC,
    CDC_CHUNK_BODY_VERSION,
    CDC_CHUNK_HEADER,
    CDC_FLAG_HAS_COORDS,
    CDC_FLAG_HAS_PIN_OFFSETS,
    MAX_PART_BYTES,
    NET_FLAG_CLOCK,
    NET_FLAG_CONST_SHIFT,
    NETLIST_ARTIFACT_TYPE_DIGEST,
    NETLIST_ARTIFACT_TYPE_INDEX,
    NETLIST_ARTIFACT_TYPE_PART,
    NETLIST_ARTIFACT_TYPE_TOMBSTONE,
    NETLIST_CHECKPOINT_MAX_RATIO,
    NETLIST_L0_PROMOTE_RATIO,
    NETLIST_LEAF_REANCHOR_RATIO,
    NETLIST_MAX_OVERLAY_DEPTH,
    NETLIST_PACK_FORMAT,
    NETLIST_PACK_FORMAT_VERSION,
    NETLIST_PACK_HEADER_SIZE,
    NETLIST_PACK_MAGIC,
    NLDG_MAGIC,
    NLTB_MAGIC,
    NetlistOverlayRef,
    NetlistPackIndex,
    NetlistPackSummary,
    NetlistPartRef,
    PinEndpoint,
    ResolvedTarget,
    decode_netlist_index,
    decode_netlist_tombstone_artifact,
    pack_netlist_frame,
    unpack_netlist_frame,
    validate_netlist_digest_artifact,
)
from .verilog_parser import ElaboratedInstance, ElaboratedNetlist


def select_netlist_overlay_anchor(
    rs_store: Any,
    *,
    overlay_anchors: Sequence[dict[str, Any]] | None,
    fetch_digest_shards: Callable[[Sequence[str]], list[bytes] | None] | None,
    source_kind: str,
    max_overlay_depth: int = NETLIST_MAX_OVERLAY_DEPTH,
    l0_promote_ratio: float = NETLIST_L0_PROMOTE_RATIO,
    workers: int = 4,
) -> tuple[dict[str, Any] | None, Any | None, str]:
    """Smart bounded-depth anchor selection for `DAFPNETL` v2 overlays (matches `net_route_pack` rules)."""
    eff_max = max(0, min(8, int(max_overlay_depth)))
    if eff_max <= 0 or not overlay_anchors or fetch_digest_shards is None:
        return None, None, "no_anchors"
    has_coords = bool(rs_store.has_coords)
    bbox = rs_store.die_bbox_um
    eligible: list[dict[str, Any]] = []
    for anc in overlay_anchors:
        if not isinstance(anc, dict):
            continue
        try:
            adepth = int(anc.get("depth", 0))
            dshas = [str(s).lower() for s in (anc.get("digest_shas") or []) if isinstance(s, str) and len(s) == 64]
            idx_sha = str(anc.get("index_sha256") or "").lower()
            base_sha = str(anc.get("base_index_sha256") or idx_sha).lower()
            anc_nets = [int(x) for x in (anc.get("ancestor_layer_net_counts") or [])]
            anc_orphs = [int(x) for x in (anc.get("ancestor_layer_orphan_counts") or [])]
            own_nets = int(anc.get("own_net_count", -1))
            own_orphs = int(anc.get("own_orphan_count", 0))
            askind = str(anc.get("source_kind") or "def")
            acoords = bool(anc.get("has_coords", False))
            abbox = anc.get("die_bbox_um")
        except (TypeError, ValueError):
            continue
        if adepth < 0 or adepth >= eff_max or not dshas or len(idx_sha) != 64 or len(base_sha) != 64 or own_nets < 0:
            continue
        if len(anc_nets) != adepth or len(anc_orphs) != adepth:
            continue
        if askind != source_kind or acoords != has_coords:
            continue
        if has_coords:
            if bbox is None or not (isinstance(abbox, (list, tuple)) and len(abbox) == 4):
                continue
            if any(abs(float(abbox[i]) - float(bbox[i])) > 0.02 for i in range(4)):
                continue
        eligible.append(
            {
                **anc,
                "depth": adepth,
                "index_sha256": idx_sha,
                "base_index_sha256": base_sha,
                "ancestor_layer_net_counts": anc_nets,
                "ancestor_layer_orphan_counts": anc_orphs,
                "own_net_count": own_nets,
                "own_orphan_count": own_orphs,
                "digest_shas": dshas,
            }
        )
    if not eligible:
        return None, None, "no_compatible_anchors"

    eligible.sort(key=lambda a: (int(a["depth"]), int(a.get("order_rank", 0))), reverse=True)
    rs_store.compute_canonical_hashes(max(1, int(workers)))

    def _eval(cand: dict[str, Any]) -> Any | None:
        dframes = fetch_digest_shards(cand["digest_shas"])
        if not dframes or len(dframes) != len(cand["digest_shas"]):
            return None
        child_anc_nets = list(cand["ancestor_layer_net_counts"]) + [int(cand["own_net_count"])]
        child_anc_orphs = list(cand["ancestor_layer_orphan_counts"]) + [int(cand["own_orphan_count"])]
        return rs_store.diff_against_digest_shards(dframes, child_anc_nets, child_anc_orphs)

    a1 = eligible[0]
    p1 = _eval(a1)
    if p1 is None:
        return None, None, "digest_fetch_failed"
    best_a, best_p, reason = a1, p1, "deepest_anchor"

    if (
        int(a1["depth"]) == eff_max - 1
        and eff_max >= 3
        and float(p1.changed_ratio) > NETLIST_LEAF_REANCHOR_RATIO
    ):
        shallow = [a for a in eligible[1:] if int(a["depth"]) <= eff_max - 2]
        if shallow:
            a2 = shallow[0]
            p2 = _eval(a2)
            if (
                p2 is not None
                and float(p2.changed_ratio) < NETLIST_CHECKPOINT_MAX_RATIO
                and float(p2.changed_ratio) <= float(p1.changed_ratio) + 0.25
            ):
                best_a, best_p, reason = a2, p2, "checkpoint_promote"

    if float(best_p.changed_ratio) > float(l0_promote_ratio):
        return None, None, f"l0_promote_ratio_{best_p.changed_ratio:.3f}"
    return best_a, best_p, reason


def _quantize_delta(delta_um: float, span_um: float) -> int:
    if span_um <= 1e-6 or abs(delta_um) < 1e-6:
        return 0
    return int(round((delta_um / span_um) * 65535.0))


def _pack_part_frame(
    kind: Literal["meta", "cdc_chunk", "orphans"],
    chunk_index: int,
    part_no: int,
    raw: bytes,
    *,
    net_count: int = 0,
    first_net: str = "",
    last_net: str = "",
) -> tuple[NetlistPartRef, bytes]:
    comp = compress_zlib_deterministic(raw, 6)
    frame = pack_netlist_frame(NETLIST_ARTIFACT_TYPE_PART, comp)
    if len(frame) > MAX_PART_BYTES + NETLIST_PACK_HEADER_SIZE:
        raise ValueError(f"DAFPNETL part ({kind} #{chunk_index}) exceeds 3.5 MiB artifact budget ({len(frame)} B).")
    ref = NetlistPartRef(
        part_no=part_no,
        kind=kind,
        chunk_index=chunk_index,
        sha256=sha256(frame).hexdigest(),
        byte_length=len(frame),
        raw_byte_length=len(raw),
        net_count=net_count,
        first_net=first_net,
        last_net=last_net,
    )
    return ref, frame


def _pack_orphan_rows_cdc(
    orphan_rows: list[list[Any]],
    parts_refs: list[NetlistPartRef],
    part_frames: list[bytes],
) -> None:
    """Pack orphan instance rows into ECO-stable CDC chunks (<= 4096 rows per chunk)."""
    if not orphan_rows:
        return
    if len(orphan_rows) <= 4096:
        orph_raw = json.dumps(orphan_rows, separators=(",", ":")).encode("utf-8")
        oref, oframe = _pack_part_frame("orphans", 0, len(parts_refs), orph_raw)
        parts_refs.append(oref)
        part_frames.append(oframe)
        return
    chunk_idx = 0
    cur: list[list[Any]] = []
    for row in orphan_rows:
        if cur and should_cut_cdc_item(str(row[0]).encode("utf-8"), len(cur), 1024, 2048, 4096):
            orph_raw = json.dumps(cur, separators=(",", ":")).encode("utf-8")
            oref, oframe = _pack_part_frame("orphans", chunk_idx, len(parts_refs), orph_raw)
            parts_refs.append(oref)
            part_frames.append(oframe)
            chunk_idx += 1
            cur = []
        cur.append(row)
    if cur:
        orph_raw = json.dumps(cur, separators=(",", ":")).encode("utf-8")
        oref, oframe = _pack_part_frame("orphans", chunk_idx, len(parts_refs), orph_raw)
        parts_refs.append(oref)
        part_frames.append(oframe)


def build_netlist_pack(
    netlist: ElaboratedNetlist,
    *,
    pack_id: str,
    design_stage: str = "",
    source_label: str = "",
    workers: int | None = None,
    overlay_anchors: Sequence[dict[str, Any]] | None = None,
    fetch_digest_shards: Callable[[Sequence[str]], list[bytes] | None] | None = None,
    build_digest: bool = False,
    max_overlay_depth: int = NETLIST_MAX_OVERLAY_DEPTH,
    l0_promote_ratio: float = NETLIST_L0_PROMOTE_RATIO,
    overlay_extras_out: dict[str, Any] | None = None,
) -> tuple[bytes, list[bytes], NetlistPackIndex]:
    """Encode an `ElaboratedNetlist` into a framed `DAFPNETL` v2 CDC/CAS pack via Rust `RsNetlistStore`."""
    rs_mod = require_rust_accel()
    sorted_insts = sorted(netlist.instances, key=lambda inst: inst.inst_name)
    inst_by_name: dict[str, ElaboratedInstance] = {inst.inst_name: inst for inst in sorted_insts}

    has_coords = bool(netlist.die_bbox_um and (netlist.inst_coords_um or netlist.port_coords_um))
    has_pin_offsets = bool(has_coords and netlist.pin_offsets_um)
    die_bbox = netlist.die_bbox_um
    span_x = max(die_bbox[2] - die_bbox[0], 1e-6) if die_bbox else 1.0
    span_y = max(die_bbox[3] - die_bbox[1], 1e-6) if die_bbox else 1.0

    net_conns: dict[str, list[tuple[str, str, int, int, int]]] = defaultdict(list)
    net_driver_counts: dict[str, int] = defaultdict(int)
    net_load_counts: dict[str, int] = defaultdict(int)
    connected_insts: set[str] = set()
    total_pin_conns = 0

    for nname in netlist.net_constants.keys():
        net_conns.setdefault(nname, [])
    for _, pdir, nname in netlist.ports:
        net_conns.setdefault(nname, [])
        if pdir == "INPUT":
            net_driver_counts[nname] += 1
        elif pdir == "OUTPUT":
            net_load_counts[nname] += 1
        else:
            net_driver_counts[nname] += 1
            net_load_counts[nname] += 1

    for inst in sorted_insts:
        iname = inst.inst_name
        for p in inst.pins:
            connected_insts.add(iname)
            dcode = PIN_DIR_TO_CODE.get(p.direction, 0)
            rcode = PIN_ROLE_TO_CODE.get(p.role, 0)
            dr = ((dcode & 0xF) << 4) | (rcode & 0xF)
            dx_q = 0
            dy_q = 0
            if has_pin_offsets:
                off = netlist.pin_offsets_um.get((iname, p.pin_name))
                if off is not None:
                    dx_q = _quantize_delta(off[0], span_x)
                    dy_q = _quantize_delta(off[1], span_y)
            net_conns[p.net_name].append((iname, p.pin_name, dr, dx_q, dy_q))
            total_pin_conns += 1
            if p.direction == "OUTPUT":
                net_driver_counts[p.net_name] += 1
            elif p.direction == "INOUT":
                net_driver_counts[p.net_name] += 1
                net_load_counts[p.net_name] += 1
            else:
                net_load_counts[p.net_name] += 1

    sorted_net_names = sorted(net_conns.keys())
    clock_nets = netlist.clock_nets

    fanout_rank = sorted(
        (
            (net_load_counts[nm], net_driver_counts[nm], nm)
            for nm in sorted_net_names
            if not nm.startswith("__CONST_")
        ),
        reverse=True,
    )[:15]
    floating_count = sum(
        1
        for nm in sorted_net_names
        if not nm.startswith("__CONST_") and (net_driver_counts[nm] == 0 or net_load_counts[nm] == 0)
    )
    top_hiers = [
        {"hierarchy": h, "instance_count": cnt}
        for h, cnt in sorted(netlist.hierarchy_counts.items(), key=lambda kv: (-kv[1], kv[0]))[:20]
    ]
    top_masters = [
        {"master": m, "count": cnt}
        for m, cnt in sorted(netlist.cell_master_counts.items(), key=lambda kv: (-kv[1], kv[0]))[:20]
    ]

    sorted_ports = sorted(netlist.ports, key=lambda p: p[0])
    source_kind_lit: Literal["verilog", "def"] = "def" if netlist.source_kind == "def" else "verilog"
    summary = NetlistPackSummary(
        top_module=netlist.top_module,
        source_kind=source_kind_lit,
        has_coords=has_coords,
        instance_count=len(sorted_insts),
        net_count=len(sorted_net_names),
        port_count=len(sorted_ports),
        pin_connection_count=total_pin_conns,
        logic_kind_counts=dict(sorted(netlist.logic_kind_counts.items())),
        top_hierarchies=top_hiers,
        top_masters=top_masters,
        high_fanout_nets=[{"net": nm, "fanout": fo, "drivers": dr} for fo, dr, nm in fanout_rank if fo > 0],
        floating_net_count=floating_count,
        constant_net_count=len(netlist.net_constants),
    )

    parts_refs: list[NetlistPartRef] = []
    part_frames: list[bytes] = []

    ports_meta: list[list[Any]] = []
    for pname, pdir, nname in sorted_ports:
        row: list[Any] = [pname, PIN_DIR_TO_CODE.get(pdir, 0), nname]
        if has_coords:
            px, py = netlist.port_coords_um.get(pname, (0.0, 0.0))
            row.append(round(float(px), 3))
            row.append(round(float(py), 3))
        ports_meta.append(row)
    meta_raw = json.dumps(
        {
            "top_module": netlist.top_module,
            "source_kind": source_kind_lit,
            "has_coords": has_coords,
            "die_bbox_um": list(die_bbox) if die_bbox is not None else None,
            "ports": ports_meta,
        },
        separators=(",", ":"),
    ).encode("utf-8")
    mref, mframe = _pack_part_frame("meta", 0, 0, meta_raw)
    parts_refs.append(mref)
    part_frames.append(mframe)

    orphan_insts = [inst for inst in sorted_insts if inst.inst_name not in connected_insts]
    overlay_ref: NetlistOverlayRef | None = None
    eff_workers = min(workers or (os.cpu_count() or 4), 16)

    rs_nets: list[tuple[str, int, list[tuple[str, str, int, int, int]]]] = []
    for nm in sorted_net_names:
        cval = netlist.net_constants.get(nm, -1)
        const_bits = 1 if cval == 0 else (2 if cval == 1 else 0)
        nflag = (NET_FLAG_CLOCK if nm in clock_nets else 0) | (const_bits << NET_FLAG_CONST_SHIFT)
        rs_nets.append((nm, nflag, net_conns[nm]))

    default_xy = (die_bbox[0], die_bbox[1]) if die_bbox is not None else (0.0, 0.0)
    rs_inst_meta: dict[str, tuple[str, int, float, float]] = {}
    for iname in connected_insts:
        ei = inst_by_name.get(iname)
        mname = ei.master if ei is not None else "UNKNOWN"
        lk_c = LOGIC_KIND_TO_CODE.get(ei.logic_kind, 0) if ei is not None else 0
        cx, cy = netlist.inst_coords_um.get(iname, default_xy) if has_coords else (0.0, 0.0)
        rs_inst_meta[iname] = (mname, lk_c, float(cx), float(cy))

    rs_orphans: list[tuple[str, str, int, float, float]] = []
    for ei in orphan_insts:
        cx, cy = netlist.inst_coords_um.get(ei.inst_name, default_xy) if has_coords else (0.0, 0.0)
        rs_orphans.append((ei.inst_name, ei.master, LOGIC_KIND_TO_CODE.get(ei.logic_kind, 0), round(float(cx), 3), round(float(cy), 3)))

    rs_store = rs_mod.create_netlist_store_from_python_rs(
        netlist.top_module,
        rs_nets,
        rs_orphans,
        rs_inst_meta,
        bool(has_coords),
        bool(has_pin_offsets),
        die_bbox,
    )
    best_anc, best_plan, ov_reason = select_netlist_overlay_anchor(
        rs_store,
        overlay_anchors=overlay_anchors,
        fetch_digest_shards=fetch_digest_shards,
        source_kind=source_kind_lit,
        max_overlay_depth=max_overlay_depth,
        l0_promote_ratio=l0_promote_ratio,
        workers=eff_workers,
    )
    eff_max = max(0, min(8, int(max_overlay_depth)))
    new_depth = (int(best_anc["depth"]) + 1) if (best_anc is not None and best_plan is not None) else 0
    want_dig = bool(build_digest) and (new_depth == 0 or new_depth < eff_max)
    rs_enc = rs_store.encode_pack(best_plan, want_dig, new_depth, eff_workers)

    for _kind, cidx, framed_b, sha_s, raw_len, ncnt, fnm, lnm in rs_enc["cdc_parts"]:
        fb = bytes(framed_b)
        parts_refs.append(
            NetlistPartRef(
                part_no=len(parts_refs),
                kind="cdc_chunk",
                chunk_index=int(cidx),
                sha256=str(sha_s),
                byte_length=len(fb),
                raw_byte_length=int(raw_len),
                net_count=int(ncnt),
                first_net=str(fnm)[:256],
                last_net=str(lnm)[:256],
            )
        )
        part_frames.append(fb)

    enc_orphans = rs_enc.get("orphan_rows") or []
    own_orphan_count = len(enc_orphans)
    if enc_orphans:
        orows_py: list[list[Any]] = []
        for iname, mname, lk_c, cx, cy in enc_orphans:
            orow: list[Any] = [str(iname), str(mname), int(lk_c)]
            if has_coords:
                orow.extend([round(float(cx), 3), round(float(cy), 3)])
            orows_py.append(orow)
        _pack_orphan_rows_cdc(orows_py, parts_refs, part_frames)

    if best_anc is not None and best_plan is not None:
        tomb_b = bytes(best_plan.tombstone_bytes)
        overlay_ref = NetlistOverlayRef(
            parent_index_sha256=str(best_anc["index_sha256"]),
            base_index_sha256=str(best_anc["base_index_sha256"]),
            depth=new_depth,
            ancestor_layer_net_counts=list(best_plan.ancestor_net_counts),
            ancestor_layer_orphan_counts=list(best_plan.ancestor_orphan_counts),
            tombstone_sha256=str(best_plan.tombstone_sha256),
            tombstone_byte_length=len(tomb_b),
            own_net_count=int(rs_enc["own_net_count"]),
            own_orphan_count=int(rs_enc["own_orphan_count"]),
            unchanged_net_count=int(best_plan.unchanged_nets),
            changed_net_count=int(best_plan.changed_nets),
            deleted_net_count=int(best_plan.deleted_nets),
            parent_fp_ver=best_anc.get("fp_ver"),
        )
    if overlay_extras_out is not None:
        overlay_extras_out["tombstone_sha256"] = str(best_plan.tombstone_sha256) if (best_anc is not None and best_plan is not None) else None
        overlay_extras_out["tombstone_bytes"] = bytes(best_plan.tombstone_bytes) if (best_anc is not None and best_plan is not None) else None
        overlay_extras_out["digest_shards"] = [(str(ds), bytes(db), int(dc)) for ds, db, dc in (rs_enc.get("digest_shards") or [])]
        overlay_extras_out["overlay_stats"] = {
            "mode": "overlay" if overlay_ref is not None else "base",
            "reason": ov_reason,
            "depth": new_depth,
            "own_net_count": int(rs_enc["own_net_count"]),
            "own_orphan_count": int(rs_enc["own_orphan_count"]),
            "digest_shard_count": len(overlay_extras_out["digest_shards"]),
        }

    index = NetlistPackIndex(
        pack_id=pack_id,
        design_stage=design_stage,
        source_label=source_label,
        die_bbox_um=die_bbox,
        summary=summary,
        parts=parts_refs,
        own_orphan_count=own_orphan_count,
        overlay=overlay_ref,
    )
    index_body = compress_zlib_deterministic(index.model_dump_json().encode("utf-8"), 6)
    index_frame = pack_netlist_frame(NETLIST_ARTIFACT_TYPE_INDEX, index_body)
    return index_frame, part_frames, index


def assemble_netlist_pack_from_rust(
    rs_out: dict[str, Any],
    *,
    pack_id: str,
    design_stage: str = "",
    source_label: str = "",
    overlay: NetlistOverlayRef | None = None,
) -> tuple[bytes, list[bytes], NetlistPackIndex]:
    """Wrap pre-encoded Rust `build_def_netlist_pack_rs` CDC parts into `(index_frame, part_frames, index)`."""
    has_coords = bool(rs_out["has_coords"])
    die_bbox = tuple(float(v) for v in rs_out["die_bbox_um"]) if rs_out.get("die_bbox_um") is not None else None
    top_module = str(rs_out["top_module"])
    summary = NetlistPackSummary(
        top_module=top_module,
        source_kind="def",
        has_coords=has_coords,
        instance_count=int(rs_out["instance_count"]),
        net_count=int(rs_out["net_count"]),
        port_count=int(rs_out["port_count"]),
        pin_connection_count=int(rs_out["pin_connection_count"]),
        logic_kind_counts={str(k): int(v) for k, v in rs_out["logic_kind_counts"]},
        top_hierarchies=[{"hierarchy": str(h), "instance_count": int(c)} for h, c in rs_out["top_hierarchies"]],
        top_masters=[{"master": str(m), "count": int(c)} for m, c in rs_out["top_masters"]],
        high_fanout_nets=[{"net": str(nm), "fanout": int(fo), "drivers": int(dr)} for nm, fo, dr in rs_out["high_fanout_nets"]],
        floating_net_count=int(rs_out["floating_net_count"]),
        constant_net_count=0,
    )
    parts_refs: list[NetlistPartRef] = []
    part_frames: list[bytes] = []

    ports_meta: list[list[Any]] = []
    for pname, pdir_c, nname, px, py in rs_out["ports_meta"]:
        row: list[Any] = [str(pname), int(pdir_c), str(nname)]
        if has_coords:
            row.append(round(float(px), 3))
            row.append(round(float(py), 3))
        ports_meta.append(row)
    meta_raw = json.dumps(
        {
            "top_module": top_module,
            "source_kind": "def",
            "has_coords": has_coords,
            "die_bbox_um": list(die_bbox) if die_bbox is not None else None,
            "ports": ports_meta,
        },
        separators=(",", ":"),
    ).encode("utf-8")
    mref, mframe = _pack_part_frame("meta", 0, 0, meta_raw)
    parts_refs.append(mref)
    part_frames.append(mframe)

    for _kind, cidx, framed_b, sha_s, raw_len, ncnt, fnm, lnm in rs_out["cdc_parts"]:
        fb = bytes(framed_b)
        parts_refs.append(
            NetlistPartRef(
                part_no=len(parts_refs),
                kind="cdc_chunk",
                chunk_index=int(cidx),
                sha256=str(sha_s),
                byte_length=len(fb),
                raw_byte_length=int(raw_len),
                net_count=int(ncnt),
                first_net=str(fnm)[:256],
                last_net=str(lnm)[:256],
            )
        )
        part_frames.append(fb)

    raw_orphans = rs_out.get("orphan_rows") or []
    own_orphan_count = len(raw_orphans)
    if raw_orphans:
        orphan_rows: list[list[Any]] = []
        for iname, mname, lk_c, cx, cy in raw_orphans:
            orow: list[Any] = [str(iname), str(mname), int(lk_c)]
            if has_coords:
                orow.append(round(float(cx), 3))
                orow.append(round(float(cy), 3))
            orphan_rows.append(orow)
        _pack_orphan_rows_cdc(orphan_rows, parts_refs, part_frames)

    index = NetlistPackIndex(
        pack_id=pack_id,
        design_stage=design_stage,
        source_label=source_label,
        die_bbox_um=die_bbox,  # type: ignore[arg-type]
        summary=summary,
        parts=parts_refs,
        own_orphan_count=own_orphan_count,
        overlay=overlay,
    )
    index_body = compress_zlib_deterministic(index.model_dump_json().encode("utf-8"), 6)
    index_frame = pack_netlist_frame(NETLIST_ARTIFACT_TYPE_INDEX, index_body)
    return index_frame, part_frames, index
