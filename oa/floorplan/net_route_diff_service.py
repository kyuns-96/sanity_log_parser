"""Floorplan ECO Net-Route binary diff service with LCA tombstone & CAS chunk pruning (Layer 1)."""
from __future__ import annotations

from array import array
from typing import Any
from uuid import UUID

from common.floorplan import (
    NET_ROUTE_TAG_ADDED,
    NET_ROUTE_TAG_MODIFIED_NEW,
    NET_ROUTE_TAG_MODIFIED_OLD,
    NET_ROUTE_TAG_NORMAL,
    NET_ROUTE_TAG_REMOVED,
    bitset_or_bytes,
    bitset_slice_all_dead,
    bitset_slice_any_set,
    decode_net_route_chunk,
    diff_net_route_indices,
    pack_net_route_render_binary,
)
from common.floorplan._rust_accel import get_rust_accel
from common.floorplan.net_route_pack import (
    build_rust_layer_meta_for_unified,
    prepare_rust_chunk_payload,
)
from ._service_common import _authorize_fp_version
from .net_route_query_service import (
    _NetRouteOverlayChain,
    _entry_to_raw_body,
    _load_net_route_chain_for_fp,
    _load_net_route_chunk_entries,
    _pack_net_route_binary_fast,
)


def _combine_chain_tomb_range(
    chain: _NetRouteOverlayChain, target_k: int, start_j: int, end_j: int
) -> tuple[bool, bytes | None]:
    """OR tombstones targeting layer `target_k` across descendant layers `start_j <= j < end_j`."""
    all_dead = False
    combined: bytes | None = None
    for j in range(start_j, end_j):
        tl_list = chain.layer_tombs[j]
        if not tl_list or target_k >= len(tl_list):
            continue
        tl = tl_list[target_k]
        if tl.mode == 2:
            return True, None
        if tl.mode == 1 and tl.bitset is not None:
            combined = bitset_or_bytes(combined, tl.bitset)
    return all_dead, combined


def _collect_overlay_diff_chunk_tasks(
    conn: Any,
    schema: str,
    chain_a: _NetRouteOverlayChain,
    chain_b: _NetRouteOverlayChain,
) -> tuple[list[tuple[Any, ...]], list[tuple[Any, ...]], int, int, int, int]:
    """Collect minimal chunk decode tasks for Rust `diff_net_route_chunks_rs` using LCA tombstone pruning."""
    same_scope = (chain_a.native_pid == chain_b.native_pid) and (chain_a.native_bid == chain_b.native_bid)
    lca_len = 0
    if same_scope:
        max_lca = min(len(chain_a.indices), len(chain_b.indices))
        while lca_len < max_lca and chain_a.index_shas[lca_len] == chain_b.index_shas[lca_len]:
            lca_len += 1

    tasks_a: list[tuple[Any, ...]] = []
    tasks_b: list[tuple[Any, ...]] = []
    chunks_read = 0
    chunks_skipped = 0
    cache_hits = 0

    if lca_len > 0:
        for k in range(lca_len):
            idx_k = chain_a.indices[k]
            if not idx_k.chunks:
                continue
            net_cnt = sum(c.net_count for c in idx_k.chunks)
            n_bytes = (net_cnt + 7) // 8
            full_mask = (1 << net_cnt) - 1
            dead_lca, tomb_lca = _combine_chain_tomb_range(chain_a, k, k + 1, lca_len)
            if dead_lca:
                chunks_skipped += len(idx_k.chunks)
                continue
            dead_a, tomb_a = _combine_chain_tomb_range(chain_a, k, lca_len, len(chain_a.indices))
            dead_b, tomb_b = _combine_chain_tomb_range(chain_b, k, lca_len, len(chain_b.indices))

            live_lca = full_mask if tomb_lca is None else (full_mask & ~int.from_bytes(tomb_lca, "little"))
            alive_a = 0 if dead_a else (live_lca if tomb_a is None else (live_lca & ~int.from_bytes(tomb_a, "little")))
            alive_b = 0 if dead_b else (live_lca if tomb_b is None else (live_lca & ~int.from_bytes(tomb_b, "little")))
            need_a_int = alive_a & ~alive_b
            need_b_int = alive_b & ~alive_a
            if need_a_int == 0 and need_b_int == 0:
                chunks_skipped += len(idx_k.chunks)
                continue

            need_a_bs = need_a_int.to_bytes(n_bytes, "little") if need_a_int else None
            need_b_bs = need_b_int.to_bytes(n_bytes, "little") if need_b_int else None
            offs = chain_a.chunk_offsets[k]
            dirty_refs: list[tuple[Any, int, bool, bool]] = []
            for cref in idx_k.chunks:
                off = offs[cref.chunk_no]
                ha = bitset_slice_any_set(need_a_bs, off, cref.net_count) if need_a_bs is not None else False
                hb = bitset_slice_any_set(need_b_bs, off, cref.net_count) if need_b_bs is not None else False
                if ha or hb:
                    dirty_refs.append((cref, off, ha, hb))
                else:
                    chunks_skipped += 1
            if dirty_refs:
                emap, hits = _load_net_route_chunk_entries(
                    conn,
                    schema,
                    project_id=chain_a.native_pid,
                    block_id=chain_a.native_bid,
                    sha256_hexes=[c.sha256 for c, _, _, _ in dirty_refs],
                )
                cache_hits += hits
                chunks_read += len(emap)
                for cref, off, ha, hb in dirty_refs:
                    cent = emap.get(cref.sha256)
                    if cent is None:
                        continue
                    cb, is_fr = prepare_rust_chunk_payload(cent[0], cent[1])
                    if ha:
                        tasks_a.append((k, cb, is_fr, None, None, 0, need_a_bs, off))
                    if hb:
                        tasks_b.append((k, cb, is_fr, None, None, 0, need_b_bs, off))

        for side_chain, dst_tasks in ((chain_a, tasks_a), (chain_b, tasks_b)):
            for k in range(lca_len, len(side_chain.indices)):
                if side_chain.all_dead[k]:
                    continue
                idx_k = side_chain.indices[k]
                if not idx_k.chunks:
                    continue
                tomb_k = side_chain.effective_tombs[k]
                offs_k = side_chain.chunk_offsets[k]
                live_refs = [
                    (c, offs_k[c.chunk_no])
                    for c in idx_k.chunks
                    if not (tomb_k is not None and bitset_slice_all_dead(tomb_k, offs_k[c.chunk_no], c.net_count))
                ]
                if not live_refs:
                    continue
                emap, hits = _load_net_route_chunk_entries(
                    conn,
                    schema,
                    project_id=side_chain.native_pid,
                    block_id=side_chain.native_bid,
                    sha256_hexes=[c.sha256 for c, _ in live_refs],
                )
                cache_hits += hits
                chunks_read += len(emap)
                for cref, off in live_refs:
                    cent = emap.get(cref.sha256)
                    if cent is None:
                        continue
                    cb, is_fr = prepare_rust_chunk_payload(cent[0], cent[1])
                    dst_tasks.append((k, cb, is_fr, None, tomb_k, off, None, 0))
        return tasks_a, tasks_b, chunks_read, chunks_skipped, chain_b.total_chunks, cache_hits

    if len(chain_a.indices) == 1 and len(chain_b.indices) == 1:
        unchanged_shas, only_a, only_b = diff_net_route_indices(chain_a.top, chain_b.top)
        ea, ha = _load_net_route_chunk_entries(
            conn,
            schema,
            project_id=chain_a.native_pid,
            block_id=chain_a.native_bid,
            sha256_hexes=[c.sha256 for c in only_a],
        )
        eb, hb = _load_net_route_chunk_entries(
            conn,
            schema,
            project_id=chain_b.native_pid,
            block_id=chain_b.native_bid,
            sha256_hexes=[c.sha256 for c in only_b],
        )
        for cref in only_a:
            cent = ea.get(cref.sha256)
            if cent is not None:
                cb, is_fr = prepare_rust_chunk_payload(cent[0], cent[1])
                tasks_a.append((0, cb, is_fr, None, None, 0, None, 0))
        for cref in only_b:
            cent = eb.get(cref.sha256)
            if cent is not None:
                cb, is_fr = prepare_rust_chunk_payload(cent[0], cent[1])
                tasks_b.append((0, cb, is_fr, None, None, 0, None, 0))
        return tasks_a, tasks_b, len(only_a) + len(only_b), len(unchanged_shas), len(chain_b.top.chunks), ha + hb

    for side_chain, dst_tasks in ((chain_a, tasks_a), (chain_b, tasks_b)):
        for k in range(len(side_chain.indices)):
            if side_chain.all_dead[k]:
                continue
            idx_k = side_chain.indices[k]
            tomb_k = side_chain.effective_tombs[k]
            offs_k = side_chain.chunk_offsets[k]
            live_refs = [
                (c, offs_k[c.chunk_no])
                for c in idx_k.chunks
                if not (tomb_k is not None and bitset_slice_all_dead(tomb_k, offs_k[c.chunk_no], c.net_count))
            ]
            if not live_refs:
                continue
            emap, hits = _load_net_route_chunk_entries(
                conn,
                schema,
                project_id=side_chain.native_pid,
                block_id=side_chain.native_bid,
                sha256_hexes=[c.sha256 for c, _ in live_refs],
            )
            cache_hits += hits
            chunks_read += len(emap)
            for cref, off in live_refs:
                cent = emap.get(cref.sha256)
                if cent is None:
                    continue
                cb, is_fr = prepare_rust_chunk_payload(cent[0], cent[1])
                dst_tasks.append((k, cb, is_fr, None, tomb_k, off, None, 0))
    return tasks_a, tasks_b, chunks_read, chunks_skipped, chain_b.total_chunks, cache_hits


def _collect_overlay_diff_nets(
    conn: Any,
    schema: str,
    chain_a: _NetRouteOverlayChain,
    chain_b: _NetRouteOverlayChain,
    *,
    include_vias: bool,
) -> tuple[dict[str, Any], dict[str, Any], int, int, int, int]:
    """Compute minimal `(nets_a, nets_b, chunks_read, chunks_skipped, total_chunks_b, cache_hits)`."""
    same_scope = (chain_a.native_pid == chain_b.native_pid) and (chain_a.native_bid == chain_b.native_bid)
    lca_len = 0
    if same_scope:
        max_lca = min(len(chain_a.indices), len(chain_b.indices))
        while lca_len < max_lca and chain_a.index_shas[lca_len] == chain_b.index_shas[lca_len]:
            lca_len += 1

    nets_a: dict[str, Any] = {}
    nets_b: dict[str, Any] = {}
    chunks_read = 0
    chunks_skipped = 0
    cache_hits = 0

    if lca_len > 0:
        for k in range(lca_len):
            idx_k = chain_a.indices[k]
            if not idx_k.chunks:
                continue
            net_cnt = sum(c.net_count for c in idx_k.chunks)
            n_bytes = (net_cnt + 7) // 8
            full_mask = (1 << net_cnt) - 1
            dead_lca, tomb_lca = _combine_chain_tomb_range(chain_a, k, k + 1, lca_len)
            if dead_lca:
                chunks_skipped += len(idx_k.chunks)
                continue
            dead_a, tomb_a = _combine_chain_tomb_range(chain_a, k, lca_len, len(chain_a.indices))
            dead_b, tomb_b = _combine_chain_tomb_range(chain_b, k, lca_len, len(chain_b.indices))

            live_lca = full_mask if tomb_lca is None else (full_mask & ~int.from_bytes(tomb_lca, "little"))
            alive_a = 0 if dead_a else (live_lca if tomb_a is None else (live_lca & ~int.from_bytes(tomb_a, "little")))
            alive_b = 0 if dead_b else (live_lca if tomb_b is None else (live_lca & ~int.from_bytes(tomb_b, "little")))
            need_a_int = alive_a & ~alive_b
            need_b_int = alive_b & ~alive_a
            if need_a_int == 0 and need_b_int == 0:
                chunks_skipped += len(idx_k.chunks)
                continue

            need_a_bs = need_a_int.to_bytes(n_bytes, "little") if need_a_int else None
            need_b_bs = need_b_int.to_bytes(n_bytes, "little") if need_b_int else None
            offs = chain_a.chunk_offsets[k]
            dirty_refs: list[tuple[Any, int, bool, bool]] = []
            for cref in idx_k.chunks:
                off = offs[cref.chunk_no]
                ha = bitset_slice_any_set(need_a_bs, off, cref.net_count) if need_a_bs is not None else False
                hb = bitset_slice_any_set(need_b_bs, off, cref.net_count) if need_b_bs is not None else False
                if ha or hb:
                    dirty_refs.append((cref, off, ha, hb))
                else:
                    chunks_skipped += 1
            if dirty_refs:
                emap, hits = _load_net_route_chunk_entries(
                    conn,
                    schema,
                    project_id=chain_a.native_pid,
                    block_id=chain_a.native_bid,
                    sha256_hexes=[c.sha256 for c, _, _, _ in dirty_refs],
                )
                cache_hits += hits
                chunks_read += len(emap)
                for cref, off, ha, hb in dirty_refs:
                    cent = emap.get(cref.sha256)
                    if cent is None:
                        continue
                    rb = _entry_to_raw_body(cent)
                    if ha:
                        for nr in decode_net_route_chunk(
                            b"", idx_k, raw_body=rb, include_vias=include_vias, only_bitset=need_a_bs, only_bit_offset=off
                        ):
                            nets_a[nr.name] = nr
                    if hb:
                        for nr in decode_net_route_chunk(
                            b"", idx_k, raw_body=rb, include_vias=include_vias, only_bitset=need_b_bs, only_bit_offset=off
                        ):
                            nets_b[nr.name] = nr

        for side_chain, dst_map in ((chain_a, nets_a), (chain_b, nets_b)):
            for k in range(lca_len, len(side_chain.indices)):
                if side_chain.all_dead[k]:
                    continue
                idx_k = side_chain.indices[k]
                if not idx_k.chunks:
                    continue
                tomb_k = side_chain.effective_tombs[k]
                offs_k = side_chain.chunk_offsets[k]
                live_refs = [
                    (c, offs_k[c.chunk_no])
                    for c in idx_k.chunks
                    if not (tomb_k is not None and bitset_slice_all_dead(tomb_k, offs_k[c.chunk_no], c.net_count))
                ]
                if not live_refs:
                    continue
                emap, hits = _load_net_route_chunk_entries(
                    conn,
                    schema,
                    project_id=side_chain.native_pid,
                    block_id=side_chain.native_bid,
                    sha256_hexes=[c.sha256 for c, _ in live_refs],
                )
                cache_hits += hits
                chunks_read += len(emap)
                for cref, off in live_refs:
                    cent = emap.get(cref.sha256)
                    if cent is None:
                        continue
                    for nr in decode_net_route_chunk(
                        b"",
                        idx_k,
                        raw_body=_entry_to_raw_body(cent),
                        include_vias=include_vias,
                        skip_bitset=tomb_k,
                        skip_bit_offset=off,
                    ):
                        dst_map[nr.name] = nr

        return nets_a, nets_b, chunks_read, chunks_skipped, chain_b.total_chunks, cache_hits

    if len(chain_a.indices) == 1 and len(chain_b.indices) == 1:
        unchanged_shas, only_a, only_b = diff_net_route_indices(chain_a.top, chain_b.top)
        ea, ha = _load_net_route_chunk_entries(
            conn,
            schema,
            project_id=chain_a.native_pid,
            block_id=chain_a.native_bid,
            sha256_hexes=[c.sha256 for c in only_a],
        )
        eb, hb = _load_net_route_chunk_entries(
            conn,
            schema,
            project_id=chain_b.native_pid,
            block_id=chain_b.native_bid,
            sha256_hexes=[c.sha256 for c in only_b],
        )
        for cref in only_a:
            cent = ea.get(cref.sha256)
            if cent is not None:
                for nr in decode_net_route_chunk(
                    b"", chain_a.top, raw_body=_entry_to_raw_body(cent), include_vias=include_vias
                ):
                    nets_a[nr.name] = nr
        for cref in only_b:
            cent = eb.get(cref.sha256)
            if cent is not None:
                for nr in decode_net_route_chunk(
                    b"", chain_b.top, raw_body=_entry_to_raw_body(cent), include_vias=include_vias
                ):
                    nets_b[nr.name] = nr
        return nets_a, nets_b, len(only_a) + len(only_b), len(unchanged_shas), len(chain_b.top.chunks), ha + hb

    for side_chain, dst_map in ((chain_a, nets_a), (chain_b, nets_b)):
        for k in range(len(side_chain.indices)):
            if side_chain.all_dead[k]:
                continue
            idx_k = side_chain.indices[k]
            tomb_k = side_chain.effective_tombs[k]
            offs_k = side_chain.chunk_offsets[k]
            live_refs = [
                (c, offs_k[c.chunk_no])
                for c in idx_k.chunks
                if not (tomb_k is not None and bitset_slice_all_dead(tomb_k, offs_k[c.chunk_no], c.net_count))
            ]
            if not live_refs:
                continue
            emap, hits = _load_net_route_chunk_entries(
                conn,
                schema,
                project_id=side_chain.native_pid,
                block_id=side_chain.native_bid,
                sha256_hexes=[c.sha256 for c, _ in live_refs],
            )
            cache_hits += hits
            chunks_read += len(emap)
            for cref, off in live_refs:
                cent = emap.get(cref.sha256)
                if cent is None:
                    continue
                for nr in decode_net_route_chunk(
                    b"",
                    idx_k,
                    raw_body=_entry_to_raw_body(cent),
                    include_vias=include_vias,
                    skip_bitset=tomb_k,
                    skip_bit_offset=off,
                ):
                    dst_map[nr.name] = nr
    return nets_a, nets_b, chunks_read, chunks_skipped, chain_b.total_chunks, cache_hits


def diff_version_net_routes_binary(
    service: Any,
    fp_version_id: UUID,
    compare_fp_version_id: UUID,
    *,
    max_changed_nets: int = 2000,
    max_segments: int = 250_000,
    include_vias: bool = True,
) -> bytes:
    """Compute ECO routing diff and emit packed `DAFPNRB1` binary SoA for instant WebGL2 ECO visualization."""
    schema = service.db.raw.settings.db_schema
    with service.db.connect() as conn:
        row_b, _ = _authorize_fp_version(service, conn, fp_version_id, write=False)
        row_a, _ = _authorize_fp_version(service, conn, compare_fp_version_id, write=False)

        chain_a = _load_net_route_chain_for_fp(conn, schema, row_a)
        chain_b = _load_net_route_chain_for_fp(conn, schema, row_b)
        idx_a = chain_a.top
        idx_b = chain_b.top

        metal_layers = list(chain_b.unified_metal_layers)
        layer_id_by_name = {nm: i for i, nm in enumerate(metal_layers)}
        for nm in chain_a.unified_metal_layers:
            if nm not in layer_id_by_name:
                layer_id_by_name[nm] = len(metal_layers)
                metal_layers.append(nm)

        seg_cap = max(1, min(500_000, int(max_segments)))
        net_cap = max(1, min(5000, int(max_changed_nets)))

        rs_mod = get_rust_accel()
        if rs_mod is not None and hasattr(rs_mod, "diff_net_route_chunks_rs"):
            tasks_a, tasks_b, chunks_read_diff, chunks_skipped_diff, chunks_total_b, cache_hits_diff = (
                _collect_overlay_diff_chunk_tasks(conn, schema, chain_a, chain_b)
            )
            metas_a = [
                build_rust_layer_meta_for_unified(idx_k, metal_layers, include_via_masters=True)
                for idx_k in chain_a.indices
            ]
            metas_b = [
                build_rust_layer_meta_for_unified(idx_k, metal_layers, include_via_masters=True)
                for idx_k in chain_b.indices
            ]
            rs_res = rs_mod.diff_net_route_chunks_rs(
                metal_layers,
                metas_a,
                tasks_a,
                metas_b,
                tasks_b,
                bool(include_vias),
                net_cap,
                seg_cap,
                True,
                False,
                0,
            )
            seg_b = rs_res["seg_f32_bytes"]
            via_b = rs_res["via_f32_bytes"]
            a_c = int(rs_res["added_nets"])
            r_c = int(rs_res["removed_nets"])
            m_c = int(rs_res["modified_nets"])
            return _pack_net_route_binary_fast(
                rs_mod=rs_mod,
                rs_seg_chunks=[seg_b] if seg_b else [],
                rs_via_chunks=[via_b] if via_b else [],
                seg_f32=None,
                via_f32=None,
                net_count=a_c + r_c + m_c,
                chunks_read=chunks_read_diff,
                chunks_total=chunks_total_b,
                truncated=bool(rs_res["truncated"]),
                is_diff_mode=True,
                meta={
                    "mode": "diff",
                    "base_fp_ver": idx_a.fp_ver,
                    "target_fp_ver": idx_b.fp_ver,
                    "metal_layers": metal_layers,
                    "layer_default_widths_um": chain_b.unified_default_widths_um,
                    "cache_hits": cache_hits_diff,
                    "chunks_unchanged_skipped": chunks_skipped_diff,
                    "dedup_ratio_pct": round(
                        100.0 * chunks_skipped_diff / max(1, chunks_skipped_diff + chunks_read_diff), 2
                    ),
                    "data_bbox_um": rs_res["data_bbox_um"],
                    "summary": {
                        "added_nets": a_c,
                        "removed_nets": r_c,
                        "modified_nets": m_c,
                        "unchanged_nets_in_dirty_chunks": int(rs_res["unchanged_nets_in_dirty_chunks"]),
                    },
                    "changed_nets": rs_res["changed_nets"],
                },
            )

        nets_a, nets_b, chunks_read_diff, chunks_skipped_diff, chunks_total_b, cache_hits_diff = (
            _collect_overlay_diff_nets(conn, schema, chain_a, chain_b, include_vias=include_vias)
        )

    def _seg_key(s: Any) -> tuple[str, float, float, float, float, float]:
        return (s.layer, s.x0_um, s.y0_um, s.x1_um, s.y1_um, s.width_um)

    def _via_key(v: Any) -> tuple[str, str, float, float, str]:
        return (v.from_layer, v.to_layer, v.x_um, v.y_um, v.via_master)

    seg_f32 = array("f")
    via_f32 = array("f")
    truncated = False

    added_cnt = removed_cnt = modified_cnt = unchanged_in_dirty = 0
    changed_nets_meta: list[dict[str, Any]] = []
    g_min_x = g_min_y = 1e30
    g_max_x = g_max_y = -1e30

    def _emit_seg(s: Any, tag: int) -> None:
        nonlocal g_min_x, g_min_y, g_max_x, g_max_y
        li = layer_id_by_name.get(s.layer, s.layer_idx) & 0xFF
        seg_f32.extend((s.x0_um, s.y0_um, s.x1_um, s.y1_um, s.width_um, float(li | (tag << 8))))
        if s.x0_um < g_min_x:
            g_min_x = s.x0_um
        if s.x1_um < g_min_x:
            g_min_x = s.x1_um
        if s.x0_um > g_max_x:
            g_max_x = s.x0_um
        if s.x1_um > g_max_x:
            g_max_x = s.x1_um
        if s.y0_um < g_min_y:
            g_min_y = s.y0_um
        if s.y1_um < g_min_y:
            g_min_y = s.y1_um
        if s.y0_um > g_max_y:
            g_max_y = s.y0_um
        if s.y1_um > g_max_y:
            g_max_y = s.y1_um

    def _emit_via(v: Any, tag: int) -> None:
        fl = layer_id_by_name.get(v.from_layer, v.from_layer_idx) & 0xFF
        tl = layer_id_by_name.get(v.to_layer, v.to_layer_idx) & 0xFF
        via_f32.extend((v.x_um, v.y_um, float(fl), float(tl | (tag << 8))))

    def _net_bbox(segs: list[Any], vias: list[Any]) -> list[float] | None:
        lx = ly = 1e30
        hx = hy = -1e30
        for s in segs:
            if s.x0_um < lx:
                lx = s.x0_um
            if s.x1_um < lx:
                lx = s.x1_um
            if s.x0_um > hx:
                hx = s.x0_um
            if s.x1_um > hx:
                hx = s.x1_um
            if s.y0_um < ly:
                ly = s.y0_um
            if s.y1_um < ly:
                ly = s.y1_um
            if s.y0_um > hy:
                hy = s.y0_um
            if s.y1_um > hy:
                hy = s.y1_um
        for v in vias:
            if v.x_um < lx:
                lx = v.x_um
            if v.x_um > hx:
                hx = v.x_um
            if v.y_um < ly:
                ly = v.y_um
            if v.y_um > hy:
                hy = v.y_um
        return [round(lx, 3), round(ly, 3), round(hx, 3), round(hy, 3)] if lx <= hx else None

    for name in sorted(set(nets_a.keys()) | set(nets_b.keys())):
        na = nets_a.get(name)
        nb = nets_b.get(name)
        if na is None and nb is not None:
            added_cnt += 1
            if len(changed_nets_meta) < net_cap:
                changed_nets_meta.append({
                    "name": name,
                    "status": "added",
                    "before_segments": 0,
                    "after_segments": len(nb.segments),
                    "bbox_um": _net_bbox(nb.segments, nb.vias),
                })
            if not truncated:
                for s in nb.segments:
                    if len(seg_f32) // 6 >= seg_cap:
                        truncated = True
                        break
                    _emit_seg(s, NET_ROUTE_TAG_ADDED)
                if include_vias and not truncated:
                    for v in nb.vias:
                        _emit_via(v, NET_ROUTE_TAG_ADDED)
        elif nb is None and na is not None:
            removed_cnt += 1
            if len(changed_nets_meta) < net_cap:
                changed_nets_meta.append({
                    "name": name,
                    "status": "removed",
                    "before_segments": len(na.segments),
                    "after_segments": 0,
                    "bbox_um": _net_bbox(na.segments, na.vias),
                })
            if not truncated:
                for s in na.segments:
                    if len(seg_f32) // 6 >= seg_cap:
                        truncated = True
                        break
                    _emit_seg(s, NET_ROUTE_TAG_REMOVED)
                if include_vias and not truncated:
                    for v in na.vias:
                        _emit_via(v, NET_ROUTE_TAG_REMOVED)
        elif na is not None and nb is not None:
            keys_a = {_seg_key(s) for s in na.segments}
            keys_b = {_seg_key(s) for s in nb.segments}
            vkeys_a = {_via_key(v) for v in na.vias}
            vkeys_b = {_via_key(v) for v in nb.vias}
            if na.ndr_name == nb.ndr_name and keys_a == keys_b and vkeys_a == vkeys_b:
                unchanged_in_dirty += 1
                continue
            modified_cnt += 1
            if len(changed_nets_meta) < net_cap:
                changed_nets_meta.append({
                    "name": name,
                    "status": "modified",
                    "before_segments": len(na.segments),
                    "after_segments": len(nb.segments),
                    "bbox_um": _net_bbox(na.segments + nb.segments, na.vias + nb.vias),
                })
            if not truncated:
                for s in nb.segments:
                    if _seg_key(s) in keys_a:
                        if len(seg_f32) // 6 >= seg_cap:
                            truncated = True
                            break
                        _emit_seg(s, NET_ROUTE_TAG_NORMAL)
                if not truncated:
                    for s in na.segments:
                        if _seg_key(s) not in keys_b:
                            if len(seg_f32) // 6 >= seg_cap:
                                truncated = True
                                break
                            _emit_seg(s, NET_ROUTE_TAG_MODIFIED_OLD)
                if not truncated:
                    for s in nb.segments:
                        if _seg_key(s) not in keys_a:
                            if len(seg_f32) // 6 >= seg_cap:
                                truncated = True
                                break
                            _emit_seg(s, NET_ROUTE_TAG_MODIFIED_NEW)
                if include_vias and not truncated:
                    for v in na.vias:
                        if _via_key(v) not in vkeys_b:
                            _emit_via(v, NET_ROUTE_TAG_MODIFIED_OLD)
                    for v in nb.vias:
                        if _via_key(v) not in vkeys_a:
                            _emit_via(v, NET_ROUTE_TAG_MODIFIED_NEW)

    data_bbox = [round(g_min_x, 3), round(g_min_y, 3), round(g_max_x, 3), round(g_max_y, 3)] if g_min_x <= g_max_x else None
    return pack_net_route_render_binary(
        seg_f32=seg_f32,
        via_f32=via_f32,
        net_count=added_cnt + removed_cnt + modified_cnt,
        chunks_read=chunks_read_diff,
        chunks_total=chunks_total_b,
        truncated=truncated,
        meta={
            "mode": "diff",
            "base_fp_ver": idx_a.fp_ver,
            "target_fp_ver": idx_b.fp_ver,
            "metal_layers": metal_layers,
            "layer_default_widths_um": chain_b.unified_default_widths_um,
            "cache_hits": cache_hits_diff,
            "chunks_unchanged_skipped": chunks_skipped_diff,
            "dedup_ratio_pct": round(
                100.0 * chunks_skipped_diff / max(1, chunks_skipped_diff + chunks_read_diff), 2
            ),
            "data_bbox_um": data_bbox,
            "summary": {
                "added_nets": added_cnt,
                "removed_nets": removed_cnt,
                "modified_nets": modified_cnt,
                "unchanged_nets_in_dirty_chunks": unchanged_in_dirty,
            },
            "changed_nets": changed_nets_meta,
        },
    )
