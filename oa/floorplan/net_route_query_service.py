"""Floorplan `DAFPNET1` net-route overlay chain, LRU caches & binary SoA query service (Layer 1)."""
from __future__ import annotations

from array import array
from collections import OrderedDict
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from hashlib import sha256
import json
from math import hypot
import os
import sys
import threading
from typing import Any, Sequence
from uuid import UUID
import zlib

from common.area_power.errors import DomainError
from common.floorplan import (
    NET_ROUTE_CODEC_RAW,
    NET_ROUTE_CODEC_ZLIB,
    NET_ROUTE_PACK_HEADER_SIZE,
    bitset_slice_all_dead,
    chunk_flat_offsets,
    combine_overlay_tombstones,
    decode_net_route_chunk,
    decode_net_route_chunk_into_arrays,
    decode_net_route_index_artifact,
    decode_net_route_tombstone_artifact,
    decompress_net_route_chunk_raw,
    pack_net_route_render_binary,
    read_cas_chunk_bytes,
    select_chunks_for_bbox,
    select_chunks_for_nets,
    select_chunks_for_prefix,
)
from common.floorplan._rust_accel import get_rust_accel
from common.floorplan.net_route_pack import (
    build_rust_layer_meta_for_unified,
    prepare_rust_chunk_payload,
)
from oa.common_artifacts import fetch_artifact_resolved_bytes
from ._service_common import _authorize_fp_version
from .schemas import QueryNetRouteInfoInput, QueryNetRoutesBinaryInput, QueryNetRoutesInput


def _env_mib(name: str, default_mib: int, *, min_mib: int = 16, max_mib: int = 1024) -> int:
    try:
        val = int(os.environ.get(name, str(default_mib)).strip())
    except ValueError:
        val = default_mib
    return max(min_mib, min(max_mib, val)) * 1024 * 1024


_NET_ROUTE_RAW_CACHE_MAX_ITEMS = 2048
_NET_ROUTE_RAW_CACHE_MAX_BYTES = _env_mib("NET_ROUTE_RAW_CACHE_MIB", 96)
_NET_ROUTE_CACHE_COMPRESSED = os.environ.get("NET_ROUTE_CACHE_COMPRESSED", "1").strip().lower() not in (
    "0",
    "false",
    "no",
    "off",
)
_NET_ROUTE_RESP_CACHE_MAX_ITEMS = 48
_NET_ROUTE_RESP_CACHE_MAX_BYTES = _env_mib("NET_ROUTE_RESP_CACHE_MIB", 32, min_mib=4, max_mib=256)
_NET_ROUTE_INDEX_CACHE_MAX_ITEMS = 48
_NET_ROUTE_TOMB_CACHE_MAX_ITEMS = 48
_NET_ROUTE_QUERY_CHUNK_BATCH = 64
_NET_ROUTE_PROGRESSIVE_BATCH_SIZES = (8, 16, 32, 64)

_net_route_raw_cache: OrderedDict[tuple[str, str, str], tuple[bool, bytes]] = OrderedDict()
_net_route_raw_cache_bytes = 0
_net_route_raw_cache_lock = threading.Lock()
_net_route_resp_cache: OrderedDict[tuple[Any, ...], bytes] = OrderedDict()
_net_route_resp_cache_bytes = 0
_net_route_resp_cache_lock = threading.Lock()
_net_route_gz_resp_cache: OrderedDict[tuple[Any, ...], tuple[bytes, bool]] = OrderedDict()
_net_route_gz_resp_cache_bytes = 0
_net_route_gz_resp_cache_lock = threading.Lock()
_net_route_index_cache: OrderedDict[tuple[str, ...], tuple[Any, str]] = OrderedDict()
_net_route_index_cache_lock = threading.Lock()
_net_route_tomb_cache: OrderedDict[tuple[str, str, str], list[Any]] = OrderedDict()
_net_route_tomb_cache_lock = threading.Lock()
_net_route_pool: ThreadPoolExecutor | None = None
_net_route_pool_lock = threading.Lock()


@dataclass(frozen=True)
class _NetRouteOverlayChain:
    """Resolved bounded-depth overlay chain `[L0, L1, ..., Ld]` (oldest to newest) with merged skip masks."""

    indices: list[Any]
    index_shas: list[str]
    all_dead: list[bool]
    effective_tombs: list[bytes | None]
    layer_tombs: list[list[Any] | None]
    chunk_offsets: list[list[int]]
    native_pid: str
    native_bid: str
    unified_metal_layers: list[str]
    unified_default_widths_um: list[float]

    @property
    def top(self) -> Any:
        return self.indices[-1]

    @property
    def total_chunks(self) -> int:
        return sum(len(idx.chunks) for idx in self.indices)

    @property
    def layer_remap(self) -> list[list[int]]:
        u_by_name = {nm: i for i, nm in enumerate(self.unified_metal_layers)}
        return [[u_by_name.get(nm, i) for i, nm in enumerate(idx.metal_layers)] for idx in self.indices]


def _get_net_route_pool() -> ThreadPoolExecutor:
    global _net_route_pool
    if _net_route_pool is not None:
        return _net_route_pool
    with _net_route_pool_lock:
        if _net_route_pool is None:
            workers = min(6, max(2, os.cpu_count() or 2))
            _net_route_pool = ThreadPoolExecutor(max_workers=workers, thread_name_prefix="fp-netroute")
        return _net_route_pool


def _load_net_route_chunk_entries(
    conn: Any,
    schema: str,
    *,
    project_id: str,
    block_id: str,
    sha256_hexes: list[str],
) -> tuple[dict[str, tuple[bool, bytes]], int]:
    """Load CAS `net_route` chunks into the bounded low-RAM LRU cache."""
    global _net_route_raw_cache_bytes
    if not sha256_hexes:
        return {}, 0

    unique_shas = list(dict.fromkeys(sha256_hexes))
    entries_by_sha: dict[str, tuple[bool, bytes]] = {}
    misses: list[str] = []
    hits = 0

    with _net_route_raw_cache_lock:
        for sha in unique_shas:
            key = (project_id, block_id, sha)
            cached = _net_route_raw_cache.get(key)
            if cached is not None:
                _net_route_raw_cache.move_to_end(key)
                entries_by_sha[sha] = cached
                hits += 1
            else:
                misses.append(sha)

    if misses:
        framed_map = read_cas_chunk_bytes(
            conn,
            schema,
            project_id=project_id,
            block_id=block_id,
            pack_family="net_route",
            sha256_hexes=misses,
        )
        miss_items = list(framed_map.items())
        prepared: list[tuple[str, tuple[bool, bytes]]] = []
        need_inflate: list[tuple[str, bytes]] = []
        for sha, fbytes in miss_items:
            if (
                _NET_ROUTE_CACHE_COMPRESSED
                and len(fbytes) >= NET_ROUTE_PACK_HEADER_SIZE
                and fbytes[10] in (NET_ROUTE_CODEC_RAW, NET_ROUTE_CODEC_ZLIB)
            ):
                prepared.append((sha, (True, fbytes)))
            else:
                need_inflate.append((sha, fbytes))

        if need_inflate:
            if len(need_inflate) >= 2:
                pool = _get_net_route_pool()
                decompressed = list(
                    pool.map(lambda kv: (kv[0], (False, decompress_net_route_chunk_raw(kv[1]))), need_inflate)
                )
            else:
                decompressed = [(k, (False, decompress_net_route_chunk_raw(v))) for k, v in need_inflate]
            prepared.extend(decompressed)

        with _net_route_raw_cache_lock:
            for sha, entry in prepared:
                entries_by_sha[sha] = entry
                blen = len(entry[1])
                if blen <= _NET_ROUTE_RAW_CACHE_MAX_BYTES // 4:
                    key = (project_id, block_id, sha)
                    prev = _net_route_raw_cache.pop(key, None)
                    if prev is not None:
                        _net_route_raw_cache_bytes -= len(prev[1])
                    _net_route_raw_cache[key] = entry
                    _net_route_raw_cache_bytes += blen
                    while (
                        len(_net_route_raw_cache) > _NET_ROUTE_RAW_CACHE_MAX_ITEMS
                        or _net_route_raw_cache_bytes > _NET_ROUTE_RAW_CACHE_MAX_BYTES
                    ):
                        _, evicted = _net_route_raw_cache.popitem(last=False)
                        _net_route_raw_cache_bytes -= len(evicted[1])

    return entries_by_sha, hits


def _entry_to_raw_body(entry: tuple[bool, bytes]) -> bytes:
    is_framed, payload = entry
    return decompress_net_route_chunk_raw(payload) if is_framed else payload


def _load_net_route_index_with_sha_for_fp(conn: Any, schema: str, fp_row: dict[str, Any]) -> tuple[Any, str, str, str]:
    p = fp_row["payload"] or {}
    nrp = p.get("net_route_pack")
    if not isinstance(nrp, dict) or not nrp.get("index_artifact_id"):
        raise DomainError(
            "No DAFPNET1 net-route pack is attached to this floorplan version.",
            code="net_route_pack_not_found",
            status_code=404,
        )
    idx_uid = UUID(str(nrp["index_artifact_id"]))
    native_pid = str(p.get("native_project_id") or fp_row["project_id"])
    native_bid = str(p.get("native_block_id") or fp_row["block_id"])
    cache_key = ("id", schema, str(idx_uid))
    with _net_route_index_cache_lock:
        cached = _net_route_index_cache.get(cache_key)
        if cached is not None:
            _net_route_index_cache.move_to_end(cache_key)
            return cached[0], cached[1], native_pid, native_bid

    idx_bytes, _ = fetch_artifact_resolved_bytes(
        conn,
        schema,
        idx_uid,
        project_id=native_pid,
        block_id=native_bid,
        pack_family="net_route",
        artifact_kind=None,
    )
    if not idx_bytes:
        raise DomainError("Net-route pack index artifact not found.", code="net_route_pack_not_found", status_code=404)
    idx_sha = sha256(idx_bytes).hexdigest()
    decoded_idx = decode_net_route_index_artifact(idx_bytes)
    with _net_route_index_cache_lock:
        _net_route_index_cache[cache_key] = (decoded_idx, idx_sha)
        _net_route_index_cache.move_to_end(cache_key)
        while len(_net_route_index_cache) > _NET_ROUTE_INDEX_CACHE_MAX_ITEMS:
            _net_route_index_cache.popitem(last=False)
    return decoded_idx, idx_sha, native_pid, native_bid


def _load_cas_net_route_index(
    conn: Any,
    schema: str,
    *,
    project_id: str,
    block_id: str,
    index_sha256: str,
) -> Any:
    cache_key = ("cas", schema, project_id, block_id, index_sha256)
    with _net_route_index_cache_lock:
        cached = _net_route_index_cache.get(cache_key)
        if cached is not None:
            _net_route_index_cache.move_to_end(cache_key)
            return cached[0]
    found = read_cas_chunk_bytes(
        conn, schema, project_id=project_id, block_id=block_id, pack_family="net_route", sha256_hexes=[index_sha256]
    )
    raw = found.get(index_sha256)
    if raw is None:
        raise DomainError(
            f"Parent net-route overlay index {index_sha256[:12]} not found in CAS store.",
            code="net_route_overlay_incomplete",
            status_code=500,
        )
    decoded = decode_net_route_index_artifact(raw)
    with _net_route_index_cache_lock:
        _net_route_index_cache[cache_key] = (decoded, index_sha256)
        _net_route_index_cache.move_to_end(cache_key)
        while len(_net_route_index_cache) > _NET_ROUTE_INDEX_CACHE_MAX_ITEMS:
            _net_route_index_cache.popitem(last=False)
    return decoded


def _load_cas_tombstones(
    conn: Any,
    schema: str,
    *,
    project_id: str,
    block_id: str,
    tomb_shas: list[str],
) -> dict[str, list[Any]]:
    if not tomb_shas:
        return {}
    unique = list(dict.fromkeys(tomb_shas))
    out: dict[str, list[Any]] = {}
    misses: list[str] = []
    with _net_route_tomb_cache_lock:
        for sh in unique:
            key = (project_id, block_id, sh)
            c = _net_route_tomb_cache.get(key)
            if c is not None:
                _net_route_tomb_cache.move_to_end(key)
                out[sh] = c
            else:
                misses.append(sh)
    if misses:
        raw_map = read_cas_chunk_bytes(
            conn, schema, project_id=project_id, block_id=block_id, pack_family="net_route", sha256_hexes=misses
        )
        with _net_route_tomb_cache_lock:
            for sh in misses:
                raw = raw_map.get(sh)
                if raw is None:
                    raise DomainError(
                        f"Overlay tombstone artifact {sh[:12]} not found in CAS store.",
                        code="net_route_overlay_incomplete",
                        status_code=500,
                    )
                dec = decode_net_route_tombstone_artifact(raw)
                out[sh] = dec
                key = (project_id, block_id, sh)
                _net_route_tomb_cache[key] = dec
                _net_route_tomb_cache.move_to_end(key)
                while len(_net_route_tomb_cache) > _NET_ROUTE_TOMB_CACHE_MAX_ITEMS:
                    _net_route_tomb_cache.popitem(last=False)
    return out


def _load_net_route_chain_for_fp(conn: Any, schema: str, fp_row: dict[str, Any]) -> _NetRouteOverlayChain:
    """Resolve full bounded-depth overlay chain `[L0, ..., Ld]` (or 1-element `[L0]` fast path for non-overlay)."""
    top_idx, top_sha, native_pid, native_bid = _load_net_route_index_with_sha_for_fp(conn, schema, fp_row)
    if top_idx.overlay is None:
        return _NetRouteOverlayChain(
            indices=[top_idx],
            index_shas=[top_sha],
            all_dead=[False],
            effective_tombs=[None],
            layer_tombs=[None],
            chunk_offsets=[chunk_flat_offsets(top_idx)],
            native_pid=native_pid,
            native_bid=native_bid,
            unified_metal_layers=list(top_idx.metal_layers),
            unified_default_widths_um=list(top_idx.layer_default_widths_um),
        )

    rev_indices: list[Any] = [top_idx]
    rev_shas: list[str] = [top_sha]
    tomb_shas: list[str] = []
    cur = top_idx
    seen_shas = {top_sha}
    while cur.overlay is not None:
        if len(rev_indices) > 16:
            raise DomainError(
                "Net-route overlay chain exceeds maximum depth.",
                code="net_route_overlay_cycle",
                status_code=500,
            )
        if cur.overlay.tombstone_sha256:
            tomb_shas.append(cur.overlay.tombstone_sha256)
        p_sha = cur.overlay.parent_index_sha256
        if p_sha in seen_shas:
            raise DomainError(
                "Cycle detected in net-route overlay chain.",
                code="net_route_overlay_cycle",
                status_code=500,
            )
        seen_shas.add(p_sha)
        p_idx = _load_cas_net_route_index(conn, schema, project_id=native_pid, block_id=native_bid, index_sha256=p_sha)
        rev_indices.append(p_idx)
        rev_shas.append(p_sha)
        cur = p_idx

    indices = list(reversed(rev_indices))
    index_shas = list(reversed(rev_shas))
    tomb_by_sha = _load_cas_tombstones(conn, schema, project_id=native_pid, block_id=native_bid, tomb_shas=tomb_shas)
    merged = combine_overlay_tombstones(indices, tomb_by_sha)
    all_dead = [m[0] for m in merged]
    eff_tombs = [m[1] for m in merged]
    layer_tombs = [
        tomb_by_sha.get(idx.overlay.tombstone_sha256)
        if (idx.overlay is not None and idx.overlay.tombstone_sha256)
        else None
        for idx in indices
    ]

    unified_layers = list(top_idx.metal_layers)
    unified_widths = list(top_idx.layer_default_widths_um)
    if len(unified_widths) < len(unified_layers):
        unified_widths.extend([0.05] * (len(unified_layers) - len(unified_widths)))
    seen_layers = {nm: i for i, nm in enumerate(unified_layers)}
    for idx in indices[:-1]:
        for li, nm in enumerate(idx.metal_layers):
            if nm not in seen_layers:
                seen_layers[nm] = len(unified_layers)
                unified_layers.append(nm)
                w = idx.layer_default_widths_um[li] if li < len(idx.layer_default_widths_um) else 0.05
                unified_widths.append(w)

    return _NetRouteOverlayChain(
        indices=indices,
        index_shas=index_shas,
        all_dead=all_dead,
        effective_tombs=eff_tombs,
        layer_tombs=layer_tombs,
        chunk_offsets=[chunk_flat_offsets(idx) for idx in indices],
        native_pid=native_pid,
        native_bid=native_bid,
        unified_metal_layers=unified_layers,
        unified_default_widths_um=unified_widths,
    )


def _select_chain_layer_candidates(
    chain: _NetRouteOverlayChain,
    *,
    target_set: set[str] | None,
    prefix_clean: str | None,
    bbox_um: tuple[float, float, float, float] | None,
    want_layer_names_up: set[str] | None,
) -> list[tuple[int, Any, int, set[int] | None]]:
    """Select live candidate `(layer_k, chunk_ref, flat_bit_offset, layer_idx_filter_k)` newest-to-oldest."""
    out: list[tuple[int, Any, int, set[int] | None]] = []
    for k in range(len(chain.indices) - 1, -1, -1):
        if chain.all_dead[k]:
            continue
        idx_k = chain.indices[k]
        if not idx_k.chunks:
            continue
        lfilt_k: set[int] | None = None
        if want_layer_names_up is not None:
            lfilt_k = {i for i, ln in enumerate(idx_k.metal_layers) if ln.upper() in want_layer_names_up}
            if not lfilt_k:
                continue
        if target_set is not None:
            cands = select_chunks_for_nets(idx_k, target_set)
        elif prefix_clean:
            cands = select_chunks_for_prefix(idx_k, prefix_clean)
        elif bbox_um is not None:
            cands = select_chunks_for_bbox(idx_k, bbox_um, layer_indices=lfilt_k)
        else:
            cands = idx_k.chunks[:8]
        if bbox_um is not None and (target_set is not None or prefix_clean):
            bx0, by0, bx1, by1 = bbox_um
            cands = [
                c
                for c in cands
                if not (c.bbox_um[2] < bx0 or c.bbox_um[0] > bx1 or c.bbox_um[3] < by0 or c.bbox_um[1] > by1)
            ]
        tomb_k = chain.effective_tombs[k]
        offs_k = chain.chunk_offsets[k]
        for cref in cands:
            off = offs_k[cref.chunk_no]
            if tomb_k is not None and bitset_slice_all_dead(tomb_k, off, cref.net_count):
                continue
            out.append((k, cref, off, lfilt_k))
    return out


def _remap_soa_layer_words(
    seg_f32: array,
    seg_start: int,
    via_f32: array,
    via_start: int,
    idx_k: Any,
    unified_layers: list[str],
) -> None:
    if idx_k.metal_layers == unified_layers[: len(idx_k.metal_layers)]:
        return
    u_by_name = {nm: i for i, nm in enumerate(unified_layers)}
    remap = [u_by_name.get(nm, i) for i, nm in enumerate(idx_k.metal_layers)]
    n_r = len(remap)
    for i in range(seg_start + 5, len(seg_f32), 6):
        w = int(seg_f32[i])
        li = w & 0xFF
        if li < n_r:
            seg_f32[i] = float((remap[li] & 0xFF) | (w & ~0xFF))
    for i in range(via_start + 2, len(via_f32), 4):
        fl = int(via_f32[i])
        tw = int(via_f32[i + 1])
        tl = tw & 0xFF
        if fl < n_r:
            via_f32[i] = float(remap[fl] & 0xFF)
        if tl < n_r:
            via_f32[i + 1] = float((remap[tl] & 0xFF) | (tw & ~0xFF))


def query_version_net_routes(
    service: Any,
    fp_version_id: UUID,
    body: QueryNetRoutesInput,
) -> dict[str, Any]:
    """Server-side on-demand `DAFPNET1` chunk selector & decoder (exact nets, prefix, or spatial bbox)."""
    schema = service.db.raw.settings.db_schema
    with service.db.connect() as conn:
        fp_row, _ = _authorize_fp_version(service, conn, fp_version_id, write=False)
        chain = _load_net_route_chain_for_fp(conn, schema, fp_row)
        index = chain.top

        want_up: set[str] | None = None
        if body.layers:
            want_up = {ln.strip().upper() for ln in body.layers if ln and ln.strip()}

        target_set: set[str] | None = None
        if body.net_names:
            target_set = {n.strip() for n in body.net_names if n and n.strip()}
        prefix_clean = body.net_prefix.strip() if (body.net_prefix and target_set is None) else None

        cand_entries = _select_chain_layer_candidates(
            chain,
            target_set=target_set,
            prefix_clean=prefix_clean,
            bbox_um=body.bbox_um,
            want_layer_names_up=want_up,
        )

        nets_out: list[dict[str, Any]] = []
        seg_total = 0
        via_total = 0
        chunks_read = 0
        truncated = False

        for b_start in range(0, len(cand_entries), _NET_ROUTE_QUERY_CHUNK_BATCH):
            batch = cand_entries[b_start : b_start + _NET_ROUTE_QUERY_CHUNK_BATCH]
            chunk_entries_map, _ = _load_net_route_chunk_entries(
                conn,
                schema,
                project_id=chain.native_pid,
                block_id=chain.native_bid,
                sha256_hexes=[c.sha256 for _, c, _, _ in batch],
            )
            chunks_read += len(chunk_entries_map)
            for layer_k, cref, bit_off, lfilt_k in batch:
                cent = chunk_entries_map.get(cref.sha256)
                if cent is None:
                    continue
                rem_nets = body.max_nets - len(nets_out)
                if rem_nets <= 0:
                    truncated = True
                    break
                decoded = decode_net_route_chunk(
                    b"",
                    chain.indices[layer_k],
                    raw_body=_entry_to_raw_body(cent),
                    target_nets=target_set,
                    net_prefix=prefix_clean,
                    bbox_um=body.bbox_um,
                    layer_indices=lfilt_k,
                    include_vias=body.include_vias,
                    max_nets=rem_nets,
                    skip_bitset=chain.effective_tombs[layer_k],
                    skip_bit_offset=bit_off,
                )
                lremap_k = chain.layer_remap[layer_k] if layer_k < len(chain.layer_remap) else None
                for nr in decoded:
                    if seg_total + len(nr.segments) > body.max_segments and nets_out:
                        truncated = True
                        break
                    seg_total += len(nr.segments)
                    via_total += len(nr.vias)
                    nets_out.append({
                        "name": nr.name,
                        "ndr_name": nr.ndr_name,
                        "segments": [
                            {
                                "layer": s.layer,
                                "layer_idx": lremap_k[s.layer_idx]
                                if (lremap_k is not None and 0 <= s.layer_idx < len(lremap_k))
                                else s.layer_idx,
                                "x0": s.x0_um,
                                "y0": s.y0_um,
                                "x1": s.x1_um,
                                "y1": s.y1_um,
                                "width": s.width_um,
                                "o": s.orientation,
                            }
                            for s in nr.segments
                        ],
                        "vias": [
                            {
                                "master": v.via_master,
                                "from_layer": v.from_layer,
                                "to_layer": v.to_layer,
                                "x": v.x_um,
                                "y": v.y_um,
                                "implicit": v.implicit,
                            }
                            for v in nr.vias
                        ],
                    })
                if truncated:
                    break
            if truncated:
                break

    return {
        "fp_version_id": str(fp_version_id),
        "pack_id": index.pack_id,
        "fp_ver": index.fp_ver,
        "metal_layers": chain.unified_metal_layers,
        "chunks_total": chain.total_chunks,
        "chunks_read": chunks_read,
        "net_count": len(nets_out),
        "segment_count": seg_total,
        "via_count": via_total,
        "truncated": truncated,
        "nets": nets_out,
    }


def _seg_point_distance_um(seg: Any, px: float, py: float) -> float:
    dx = seg.x1_um - seg.x0_um
    dy = seg.y1_um - seg.y0_um
    ll = dx * dx + dy * dy
    t = 0.0 if ll <= 0.0 else max(0.0, min(1.0, ((px - seg.x0_um) * dx + (py - seg.y0_um) * dy) / ll))
    return hypot(seg.x0_um + t * dx - px, seg.y0_um + t * dy - py)


def _net_route_info_summary(
    name: str,
    ndr_name: str | None,
    segments: list[Any],
    vias: list[Any],
    *,
    unified_layer_by_name: dict[str, int] | None = None,
) -> dict[str, Any]:
    by_layer: dict[str, dict[str, Any]] = {}
    total = 0.0
    bx0 = by0 = float("inf")
    bx1 = by1 = float("-inf")
    for sg in segments:
        ln = hypot(sg.x1_um - sg.x0_um, sg.y1_um - sg.y0_um)
        total += ln
        ent = by_layer.get(sg.layer)
        if ent is None:
            uni_idx = unified_layer_by_name.get(sg.layer, sg.layer_idx) if unified_layer_by_name else sg.layer_idx
            ent = {"layer": sg.layer, "layer_idx": uni_idx, "length_um": 0.0, "segment_count": 0, "widths_um": set()}
            by_layer[sg.layer] = ent
        ent["length_um"] += ln
        ent["segment_count"] += 1
        ent["widths_um"].add(round(sg.width_um, 5))
        bx0 = min(bx0, sg.x0_um, sg.x1_um)
        by0 = min(by0, sg.y0_um, sg.y1_um)
        bx1 = max(bx1, sg.x0_um, sg.x1_um)
        by1 = max(by1, sg.y0_um, sg.y1_um)
    for v in vias:
        bx0 = min(bx0, v.x_um)
        by0 = min(by0, v.y_um)
        bx1 = max(bx1, v.x_um)
        by1 = max(by1, v.y_um)
    layers_out = [
        {
            "layer": e["layer"],
            "layer_idx": e["layer_idx"],
            "length_um": round(e["length_um"], 3),
            "segment_count": e["segment_count"],
            "widths_um": sorted(e["widths_um"]),
        }
        for e in sorted(by_layer.values(), key=lambda e: e["layer_idx"])
    ]
    return {
        "name": name,
        "ndr_name": ndr_name,
        "total_length_um": round(total, 3),
        "segment_count": len(segments),
        "via_count": len(vias),
        "layers": layers_out,
        "bbox_um": [round(bx0, 4), round(by0, 4), round(bx1, 4), round(by1, 4)] if bx0 <= bx1 else None,
    }


def query_version_net_route_info(
    service: Any,
    fp_version_id: UUID,
    body: QueryNetRouteInfoInput,
) -> dict[str, Any]:
    """Net inspector: resolve an exact net or the nearest wire to a point, then summarize the whole net."""
    schema = service.db.raw.settings.db_schema
    with service.db.connect() as conn:
        fp_row, _ = _authorize_fp_version(service, conn, fp_version_id, write=False)
        chain = _load_net_route_chain_for_fp(conn, schema, fp_row)
        index = chain.top
        want_up: set[str] | None = None
        if body.layers:
            want_up = {ln.strip().upper() for ln in body.layers if ln and ln.strip()}

        entry_cache: dict[str, tuple[bool, bytes]] = {}
        raw_cache: dict[str, bytes] = {}

        def _load_entries(shas: list[str]) -> None:
            missing = [s for s in shas if s not in entry_cache]
            if missing:
                ent_map, _ = _load_net_route_chunk_entries(
                    conn,
                    schema,
                    project_id=chain.native_pid,
                    block_id=chain.native_bid,
                    sha256_hexes=missing,
                )
                entry_cache.update(ent_map)

        def _get_raw(sha: str) -> bytes | None:
            rb = raw_cache.get(sha)
            if rb is not None:
                return rb
            ent = entry_cache.get(sha)
            if ent is None:
                return None
            rb = _entry_to_raw_body(ent)
            raw_cache[sha] = rb
            return rb

        rs_mod = get_rust_accel()
        use_rs_hit = rs_mod is not None and hasattr(rs_mod, "hit_test_net_route_chunks_rs")
        use_rs_sum = rs_mod is not None and hasattr(rs_mod, "summarize_net_route_chunks_rs")
        layer_metas_rs = (
            [build_rust_layer_meta_for_unified(idx_k, chain.unified_metal_layers) for idx_k in chain.indices]
            if (use_rs_hit or use_rs_sum)
            else None
        )

        net_name = body.net_name.strip() if body.net_name and body.net_name.strip() else None
        hit_out: dict[str, Any] | None = None
        if net_name is None:
            px = float(body.x_um)  # type: ignore[arg-type]
            py = float(body.y_um)  # type: ignore[arg-type]
            r = float(body.radius_um)
            widths: list[float] = [*chain.unified_default_widths_um]
            for idx_k in chain.indices:
                widths.extend(idx_k.taper_widths_um)
                for rule in idx_k.ndr_rules:
                    widths.extend(rule.layer_widths_um.values())
                    if rule.default_width_um:
                        widths.append(rule.default_width_um)
            pad = r + min(5.0, 0.5 * max(widths, default=0.0))
            bbox = (px - pad, py - pad, px + pad, py + pad)
            cand = _select_chain_layer_candidates(
                chain,
                target_set=None,
                prefix_clean=None,
                bbox_um=bbox,
                want_layer_names_up=want_up,
            )[:_NET_ROUTE_QUERY_CHUNK_BATCH]
            _load_entries([c.sha256 for _, c, _, _ in cand])
            if use_rs_hit and layer_metas_rs is not None:
                tasks = []
                for layer_k, cref, bit_off, lfilt_k in cand:
                    cent = entry_cache.get(cref.sha256)
                    if cent is None:
                        continue
                    cb, is_fr = prepare_rust_chunk_payload(cent[0], cent[1])
                    tasks.append((
                        layer_k,
                        cb,
                        is_fr,
                        sorted(lfilt_k) if lfilt_k is not None else None,
                        chain.effective_tombs[layer_k],
                        bit_off,
                    ))
                if tasks:
                    rs_hit = rs_mod.hit_test_net_route_chunks_rs(layer_metas_rs, tasks, px, py, r, bbox, 0)
                    if rs_hit is not None:
                        net_name = rs_hit["net_name"]
                        hit_out = rs_hit["hit"]
            else:
                remaps = chain.layer_remap
                best_key: tuple[float, int, float] | None = None
                for layer_k, cref, bit_off, lfilt_k in cand:
                    raw_body = _get_raw(cref.sha256)
                    if raw_body is None:
                        continue
                    remap_k = remaps[layer_k]
                    for nr in decode_net_route_chunk(
                        b"",
                        chain.indices[layer_k],
                        raw_body=raw_body,
                        bbox_um=bbox,
                        layer_indices=lfilt_k,
                        include_vias=False,
                        skip_bitset=chain.effective_tombs[layer_k],
                        skip_bit_offset=bit_off,
                    ):
                        for sg in nr.segments:
                            d = _seg_point_distance_um(sg, px, py)
                            edge = max(0.0, d - 0.5 * sg.width_um)
                            if edge > r:
                                continue
                            uni_li = remap_k[sg.layer_idx] if 0 <= sg.layer_idx < len(remap_k) else sg.layer_idx
                            key = (edge, -uni_li, d)
                            if best_key is None or key < best_key:
                                best_key = key
                                net_name = nr.name
                                hit_out = {
                                    "layer": sg.layer,
                                    "layer_idx": uni_li,
                                    "width_um": sg.width_um,
                                    "orientation": sg.orientation,
                                    "x0": sg.x0_um,
                                    "y0": sg.y0_um,
                                    "x1": sg.x1_um,
                                    "y1": sg.y1_um,
                                    "length_um": round(hypot(sg.x1_um - sg.x0_um, sg.y1_um - sg.y0_um), 4),
                                    "distance_um": round(d, 4),
                                }

        net_out: dict[str, Any] | None = None
        if net_name is not None:
            cand_n = _select_chain_layer_candidates(
                chain,
                target_set={net_name},
                prefix_clean=None,
                bbox_um=None,
                want_layer_names_up=None,
            )[:_NET_ROUTE_QUERY_CHUNK_BATCH]
            _load_entries([c.sha256 for _, c, _, _ in cand_n])
            if use_rs_sum and layer_metas_rs is not None:
                tasks_n = []
                for layer_k, cref, bit_off, _ in cand_n:
                    cent = entry_cache.get(cref.sha256)
                    if cent is None:
                        continue
                    cb, is_fr = prepare_rust_chunk_payload(cent[0], cent[1])
                    tasks_n.append((layer_k, cb, is_fr, None, chain.effective_tombs[layer_k], bit_off))
                if tasks_n:
                    net_out = rs_mod.summarize_net_route_chunks_rs(layer_metas_rs, tasks_n, net_name, 0)
            else:
                segs: list[Any] = []
                vias: list[Any] = []
                ndr_name: str | None = None
                found_any = False
                for layer_k, cref, bit_off, _ in cand_n:
                    raw_body = _get_raw(cref.sha256)
                    if raw_body is None:
                        continue
                    for nr in decode_net_route_chunk(
                        b"",
                        chain.indices[layer_k],
                        raw_body=raw_body,
                        target_nets={net_name},
                        include_vias=True,
                        skip_bitset=chain.effective_tombs[layer_k],
                        skip_bit_offset=bit_off,
                    ):
                        found_any = True
                        segs.extend(nr.segments)
                        vias.extend(nr.vias)
                        ndr_name = ndr_name or nr.ndr_name
                    if found_any:
                        break
                if found_any:
                    uni_lmap = {nm: idx for idx, nm in enumerate(chain.unified_metal_layers)}
                    net_out = _net_route_info_summary(net_name, ndr_name, segs, vias, unified_layer_by_name=uni_lmap)
        chunks_read = len(entry_cache)

    return {
        "fp_version_id": str(fp_version_id),
        "fp_ver": index.fp_ver,
        "found": net_out is not None,
        "net": net_out,
        "hit": hit_out,
        "chunks_read": chunks_read,
    }


def _compress_net_route_gzip(payload: bytes) -> tuple[bytes, bool]:
    if len(payload) < 4096:
        return payload, False
    rs_mod = get_rust_accel()
    if rs_mod is not None and hasattr(rs_mod, "gzip_compress_rs"):
        gz = rs_mod.gzip_compress_rs(payload, 1)
    else:
        comp = zlib.compressobj(level=1, method=zlib.DEFLATED, wbits=31)
        gz = comp.compress(payload) + comp.flush()
    if len(gz) < len(payload):
        return gz, True
    return payload, False


def _iter_progressive_batches(items: Sequence[Any]) -> Any:
    n = len(items)
    idx = 0
    step_idx = 0
    sizes = _NET_ROUTE_PROGRESSIVE_BATCH_SIZES
    while idx < n:
        sz = sizes[step_idx] if step_idx < len(sizes) else sizes[-1]
        yield items[idx : idx + sz]
        idx += sz
        if step_idx + 1 < len(sizes):
            step_idx += 1


def _pack_net_route_binary_fast(
    *,
    rs_mod: Any,
    rs_seg_chunks: list[bytes] | None,
    rs_via_chunks: list[bytes] | None,
    seg_f32: array | None,
    via_f32: array | None,
    net_count: int,
    chunks_read: int,
    chunks_total: int,
    truncated: bool,
    is_diff_mode: bool,
    meta: dict[str, Any],
) -> bytes:
    if (
        rs_mod is not None
        and sys.byteorder == "little"
        and rs_seg_chunks is not None
        and rs_via_chunks is not None
        and hasattr(rs_mod, "pack_net_route_render_binary_rs")
    ):
        meta_bytes = json.dumps(meta, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
        return rs_mod.pack_net_route_render_binary_rs(
            rs_seg_chunks,
            rs_via_chunks,
            int(net_count),
            int(chunks_read),
            int(chunks_total),
            bool(truncated),
            bool(is_diff_mode),
            meta_bytes,
            True,
        )
    if seg_f32 is None:
        seg_f32 = array("f")
        for b in rs_seg_chunks or ():
            if b:
                seg_f32.frombytes(b)
        if sys.byteorder != "little" and seg_f32:
            seg_f32.byteswap()
    if via_f32 is None:
        via_f32 = array("f")
        for b in rs_via_chunks or ():
            if b:
                via_f32.frombytes(b)
        if sys.byteorder != "little" and via_f32:
            via_f32.byteswap()
    return pack_net_route_render_binary(
        seg_f32=seg_f32,
        via_f32=via_f32,
        net_count=net_count,
        chunks_read=chunks_read,
        chunks_total=chunks_total,
        truncated=truncated,
        meta=meta,
    )


def _query_version_net_routes_binary_impl(
    service: Any,
    fp_version_id: UUID,
    body: QueryNetRoutesBinaryInput,
    *,
    accept_gzip: bool,
) -> tuple[bytes, bool]:
    """Zero-copy `DAFPNRB1` binary SoA endpoint for 60fps WebGL2 rendering."""
    global _net_route_resp_cache_bytes, _net_route_gz_resp_cache_bytes
    schema = service.db.raw.settings.db_schema
    with service.db.connect() as conn:
        fp_row, _ = _authorize_fp_version(service, conn, fp_version_id, write=False)
        chain = _load_net_route_chain_for_fp(conn, schema, fp_row)
        index = chain.top

        want_up: set[str] | None = None
        if body.layers:
            want_up = {ln.strip().upper() for ln in body.layers if ln and ln.strip()}

        target_set: set[str] | None = None
        if body.net_names:
            target_set = {n.strip() for n in body.net_names if n and n.strip()}
        prefix_clean = body.net_prefix.strip() if body.net_prefix else None
        is_pure_viewport = body.bbox_um is not None and not body.net_names and not prefix_clean
        want_net_names = body.include_net_names if body.include_net_names is not None else (not is_pure_viewport)

        resp_cache_key: tuple[Any, ...] | None = None
        if is_pure_viewport and body.bbox_um is not None:
            qbox = (
                round(body.bbox_um[0], 1),
                round(body.bbox_um[1], 1),
                round(body.bbox_um[2], 1),
                round(body.bbox_um[3], 1),
            )
            lkey = tuple(sorted(want_up)) if want_up is not None else None
            resp_cache_key = (
                schema,
                str(fp_version_id),
                index.pack_id,
                qbox,
                lkey,
                bool(body.include_vias),
                bool(want_net_names),
                body.max_nets,
                body.max_segments,
            )
            if accept_gzip:
                with _net_route_gz_resp_cache_lock:
                    cached_gz = _net_route_gz_resp_cache.get(resp_cache_key)
                    if cached_gz is not None:
                        _net_route_gz_resp_cache.move_to_end(resp_cache_key)
                        return cached_gz
            else:
                with _net_route_resp_cache_lock:
                    cached_resp = _net_route_resp_cache.get(resp_cache_key)
                    if cached_resp is not None:
                        _net_route_resp_cache.move_to_end(resp_cache_key)
                        return cached_resp, False

        cand_entries = _select_chain_layer_candidates(
            chain,
            target_set=target_set,
            prefix_clean=prefix_clean if target_set is None else None,
            bbox_um=body.bbox_um,
            want_layer_names_up=want_up,
        )

        rs_mod = get_rust_accel()
        use_rs_batch = rs_mod is not None and hasattr(rs_mod, "decode_net_route_chunks_batch_rs")
        rs_seg_chunks: list[bytes] = []
        rs_via_chunks: list[bytes] = []
        seg_f32 = array("f")
        via_f32 = array("f")
        sample_names: list[str] = []
        net_total = 0
        seg_total = 0
        via_total = 0
        chunks_read = 0
        cache_hits = 0
        truncated = False
        max_sample_names = 400 if want_net_names else 0
        viewport_via_cap = max(200_000, body.max_segments) if is_pure_viewport else 0

        layer_metas_rs = (
            [build_rust_layer_meta_for_unified(idx_k, chain.unified_metal_layers) for idx_k in chain.indices]
            if use_rs_batch
            else None
        )
        want_data_bbox = body.bbox_um is None
        rs_min_x = rs_min_y = 1e30
        rs_max_x = rs_max_y = -1e30

        batch_iter = (
            _iter_progressive_batches(cand_entries)
            if is_pure_viewport
            else (
                cand_entries[b_start : b_start + _NET_ROUTE_QUERY_CHUNK_BATCH]
                for b_start in range(0, len(cand_entries), _NET_ROUTE_QUERY_CHUNK_BATCH)
            )
        )
        for batch in batch_iter:
            rem_nets = body.max_nets - net_total
            rem_segs = body.max_segments - seg_total
            if rem_nets <= 0 or rem_segs <= 0:
                if is_pure_viewport:
                    truncated = True
                    break
                entries_map, batch_hits = _load_net_route_chunk_entries(
                    conn,
                    schema,
                    project_id=chain.native_pid,
                    block_id=chain.native_bid,
                    sha256_hexes=[c.sha256 for _, c, _, _ in batch],
                )
                cache_hits += batch_hits
                if use_rs_batch and layer_metas_rs is not None:
                    probe_tasks = []
                    for layer_k, cref, bit_off, lfilt_k in batch:
                        cent = entries_map.get(cref.sha256)
                        if cent is None:
                            continue
                        cb, is_fr = prepare_rust_chunk_payload(cent[0], cent[1])
                        probe_tasks.append((
                            layer_k,
                            cb,
                            is_fr,
                            sorted(lfilt_k) if lfilt_k is not None else None,
                            chain.effective_tombs[layer_k],
                            bit_off,
                        ))
                    if probe_tasks:
                        p_out = rs_mod.decode_net_route_chunks_batch_rs(
                            layer_metas_rs,
                            probe_tasks,
                            target_set,
                            prefix_clean if target_set is None else None,
                            body.bbox_um,
                            False,
                            1,
                            1,
                            0,
                            None,
                            False,
                            0,
                            0,
                        )
                        if int(p_out["net_count"]) > 0 or int(p_out["segment_count"]) > 0 or bool(p_out["truncated"]):
                            truncated = True
                            break
                    continue
                truncated = True
                break
            entries_map, batch_hits = _load_net_route_chunk_entries(
                conn,
                schema,
                project_id=chain.native_pid,
                block_id=chain.native_bid,
                sha256_hexes=[c.sha256 for _, c, _, _ in batch],
            )
            chunks_read += len(entries_map)
            cache_hits += batch_hits
            if use_rs_batch and layer_metas_rs is not None:
                rem_vias = max(0, viewport_via_cap - via_total) if viewport_via_cap > 0 else 0
                want_vias_batch = bool(body.include_vias) and (viewport_via_cap == 0 or rem_vias > 0)
                tasks = []
                for layer_k, cref, bit_off, lfilt_k in batch:
                    cent = entries_map.get(cref.sha256)
                    if cent is None:
                        continue
                    cb, is_fr = prepare_rust_chunk_payload(cent[0], cent[1])
                    tasks.append((
                        layer_k,
                        cb,
                        is_fr,
                        sorted(lfilt_k) if lfilt_k is not None else None,
                        chain.effective_tombs[layer_k],
                        bit_off,
                    ))
                if tasks:
                    rs_out = rs_mod.decode_net_route_chunks_batch_rs(
                        layer_metas_rs,
                        tasks,
                        target_set,
                        prefix_clean if target_set is None else None,
                        body.bbox_um,
                        want_vias_batch,
                        int(rem_nets),
                        int(rem_segs),
                        int(max(0, max_sample_names - len(sample_names))),
                        None,
                        bool(want_data_bbox),
                        0,
                        int(rem_vias),
                    )
                    seg_b = rs_out["seg_f32_bytes"]
                    if seg_b:
                        rs_seg_chunks.append(seg_b)
                    via_b = rs_out["via_f32_bytes"]
                    if via_b:
                        rs_via_chunks.append(via_b)
                    net_total += int(rs_out["matched_nets"])
                    seg_total += int(rs_out["added_segs"])
                    via_total += int(rs_out["added_vias"])
                    if rs_out["sample_names"]:
                        sample_names.extend(rs_out["sample_names"])
                    bb = rs_out["data_bbox_um"]
                    if bb is not None:
                        rs_min_x = min(rs_min_x, bb[0])
                        rs_min_y = min(rs_min_y, bb[1])
                        rs_max_x = max(rs_max_x, bb[2])
                        rs_max_y = max(rs_max_y, bb[3])
                    if rs_out["truncated"]:
                        truncated = True
                        break
                continue

            for layer_k, cref, bit_off, lfilt_k in batch:
                cent = entries_map.get(cref.sha256)
                if cent is None:
                    continue
                rem_nets = body.max_nets - net_total
                rem_segs = body.max_segments - seg_total
                if rem_nets <= 0 or rem_segs <= 0:
                    truncated = True
                    break
                is_framed, cpayload = cent
                seg_start = len(seg_f32)
                via_start = len(via_f32)
                names_c, n_cnt, s_cnt, v_cnt, c_trunc = decode_net_route_chunk_into_arrays(
                    b"" if is_framed else cpayload,
                    chain.indices[layer_k],
                    seg_f32=seg_f32,
                    via_f32=via_f32,
                    target_nets=target_set,
                    net_prefix=prefix_clean if target_set is None else None,
                    bbox_um=body.bbox_um,
                    layer_indices=lfilt_k,
                    include_vias=body.include_vias and (viewport_via_cap == 0 or via_total < viewport_via_cap),
                    max_nets=rem_nets,
                    max_segments=rem_segs,
                    max_net_names=max(0, max_sample_names - len(sample_names)),
                    skip_bitset=chain.effective_tombs[layer_k],
                    skip_bit_offset=bit_off,
                    framed_bytes=cpayload if is_framed else None,
                )
                if len(seg_f32) > seg_start or len(via_f32) > via_start:
                    _remap_soa_layer_words(
                        seg_f32,
                        seg_start,
                        via_f32,
                        via_start,
                        chain.indices[layer_k],
                        chain.unified_metal_layers,
                    )
                net_total += n_cnt
                seg_total += s_cnt
                via_total += v_cnt
                if names_c:
                    sample_names.extend(names_c)
                if c_trunc:
                    truncated = True
                    break
            if truncated:
                break

    data_bbox: list[float] | None = None
    if want_data_bbox and (seg_total > 0 or seg_f32):
        if use_rs_batch and rs_min_x <= rs_max_x:
            data_bbox = [round(rs_min_x, 3), round(rs_min_y, 3), round(rs_max_x, 3), round(rs_max_y, 3)]
        elif seg_f32:
            min_x = min_y = 1e30
            max_x = max_y = -1e30
            for i in range(0, len(seg_f32), 6):
                x0, y0, x1, y1 = seg_f32[i], seg_f32[i + 1], seg_f32[i + 2], seg_f32[i + 3]
                if x0 < min_x:
                    min_x = x0
                if x1 < min_x:
                    min_x = x1
                if x0 > max_x:
                    max_x = x0
                if x1 > max_x:
                    max_x = x1
                if y0 < min_y:
                    min_y = y0
                if y1 < min_y:
                    min_y = y1
                if y0 > max_y:
                    max_y = y0
                if y1 > max_y:
                    max_y = y1
            data_bbox = [round(min_x, 3), round(min_y, 3), round(max_x, 3), round(max_y, 3)]

    meta_dict = {
        "mode": "routes",
        "fp_version_id": str(fp_version_id),
        "fp_ver": index.fp_ver,
        "pack_id": index.pack_id,
        "chunk_order": index.chunk_order,
        "metal_layers": chain.unified_metal_layers,
        "layer_default_widths_um": chain.unified_default_widths_um,
        "cache_hits": cache_hits,
        "overlay_depth": len(chain.indices) - 1,
        "data_bbox_um": data_bbox,
        "sample_nets": sample_names,
    }
    payload = _pack_net_route_binary_fast(
        rs_mod=rs_mod,
        rs_seg_chunks=rs_seg_chunks if use_rs_batch else None,
        rs_via_chunks=rs_via_chunks if use_rs_batch else None,
        seg_f32=None if use_rs_batch else seg_f32,
        via_f32=None if use_rs_batch else via_f32,
        net_count=net_total,
        chunks_read=chunks_read,
        chunks_total=chain.total_chunks,
        truncated=truncated,
        is_diff_mode=False,
        meta=meta_dict,
    )

    if accept_gzip:
        enc_bytes, is_gz = _compress_net_route_gzip(payload)
        if resp_cache_key is not None and len(enc_bytes) <= _NET_ROUTE_RESP_CACHE_MAX_BYTES // 3:
            with _net_route_gz_resp_cache_lock:
                prev_gz = _net_route_gz_resp_cache.pop(resp_cache_key, None)
                if prev_gz is not None:
                    _net_route_gz_resp_cache_bytes -= len(prev_gz[0])
                _net_route_gz_resp_cache[resp_cache_key] = (enc_bytes, is_gz)
                _net_route_gz_resp_cache_bytes += len(enc_bytes)
                while (
                    len(_net_route_gz_resp_cache) > _NET_ROUTE_RESP_CACHE_MAX_ITEMS * 3
                    or _net_route_gz_resp_cache_bytes > _NET_ROUTE_RESP_CACHE_MAX_BYTES
                ):
                    _, evicted_gz = _net_route_gz_resp_cache.popitem(last=False)
                    _net_route_gz_resp_cache_bytes -= len(evicted_gz[0])
        return enc_bytes, is_gz

    if resp_cache_key is not None and len(payload) <= _NET_ROUTE_RESP_CACHE_MAX_BYTES // 3:
        with _net_route_resp_cache_lock:
            prev = _net_route_resp_cache.pop(resp_cache_key, None)
            if prev is not None:
                _net_route_resp_cache_bytes -= len(prev)
            _net_route_resp_cache[resp_cache_key] = payload
            _net_route_resp_cache_bytes += len(payload)
            while (
                len(_net_route_resp_cache) > _NET_ROUTE_RESP_CACHE_MAX_ITEMS
                or _net_route_resp_cache_bytes > _NET_ROUTE_RESP_CACHE_MAX_BYTES
            ):
                _, evicted = _net_route_resp_cache.popitem(last=False)
                _net_route_resp_cache_bytes -= len(evicted)
    return payload, False


def query_version_net_routes_binary_encoded(
    service: Any,
    fp_version_id: UUID,
    body: QueryNetRoutesBinaryInput,
    *,
    accept_gzip: bool,
) -> tuple[bytes, bool]:
    """HTTP transport helper returning `(payload_bytes, is_gzipped)` backed by pre-compressed viewport LRU cache."""
    return _query_version_net_routes_binary_impl(service, fp_version_id, body, accept_gzip=accept_gzip)
