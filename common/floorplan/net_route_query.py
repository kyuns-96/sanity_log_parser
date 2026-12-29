"""Chunk decoders, WebGL2 SoA render packager, and index-guided query/diff helpers for `DAFPNET1` v1."""
from __future__ import annotations

from array import array
import base64
from bisect import bisect_left, bisect_right
from collections import OrderedDict
from dataclasses import dataclass
import json
import math
import struct
import sys
import threading
from typing import Any, Iterable, Sequence

from common.area_power.errors import DomainError
from ._pack_common import (
    decode_svarints as _decode_svarints,
    decode_uvarints as _decode_uvarints,
)
from ._rust_accel import require_rust_accel
from .net_route_models import (
    DefaultViaMapKey,
    DecodedNetRoute,
    DecodedNetSegment,
    DecodedNetVia,
    NET_ROUTE_CHUNK_BODY_HEADER,
    NET_ROUTE_CHUNK_BODY_MAGIC,
    NET_ROUTE_CODEC_LZMA,
    NET_ROUTE_CODEC_RAW,
    NET_ROUTE_CODEC_ZLIB,
    NET_ROUTE_PACK_HEADER_SIZE,
    NET_ROUTE_RENDER_BIN_HEADER,
    NET_ROUTE_RENDER_BIN_MAGIC,
    NET_ROUTE_RENDER_FLAG_TRUNCATED,
     NetRouteChunkRef,
    NetRouteNdrRule,
    NetRoutePackIndex,
    _SPATIAL_GLOBAL_BUCKET,
    _STD_WIDTH_PAIR_STR,
    _WIDTH_PAIR_STR,
    _bbox_tile_mask,
    _bbox_tile_mask_16,
    _bloom_may_contain_net,
    _bloom_may_contain_prefix,
    _build_width_lookup_tables,
    _extract_hier_prefixes,
    _lookup_default_via,
    _parse_default_via_key,
    _skip_uvarints,
    _width_ratio_to_class_rank,
    decompress_net_route_chunk_raw,
)


def _decode_str_table(buf: bytes | bytearray | memoryview, pos: int) -> tuple[list[str], int]:
    cnt_l, pos = _decode_uvarints(buf, pos, 1)
    cnt = cnt_l[0]
    if cnt == 0:
        return [], pos
    lens, pos = _decode_uvarints(buf, pos, cnt)
    out: list[str] = []
    n = len(buf)
    for ln in lens:
        if pos + ln > n:
            raise DomainError("Truncated chunk string table in DAFPNET1.", code="invalid_net_route_pack", status_code=422)
        out.append(bytes(buf[pos : pos + ln]).decode("utf-8", "replace"))
        pos += ln
    return out, pos


def _resolve_segment_width_um(
    index: NetRoutePackIndex,
    *,
    layer_name: str,
    global_layer_idx: int,
    ndr_name: str | None,
    taper_width_um: float | None,
    ndr_by_name: dict[str, NetRouteNdrRule],
) -> float:
    if taper_width_um is not None:
        return taper_width_um
    if ndr_name:
        rule = ndr_by_name.get(ndr_name)
        if rule is not None:
            w = rule.layer_widths_um.get(layer_name)
            if w is not None:
                return w
            if rule.default_width_um is not None:
                return rule.default_width_um
    if 0 <= global_layer_idx < len(index.layer_default_widths_um):
        return index.layer_default_widths_um[global_layer_idx]
    return 0.05


def _pt_on_h_layer(
    layer: int,
    x: int,
    y: int,
    h_by_ly: dict[tuple[int, int], list[tuple[int, int]]],
) -> bool:
    segs = h_by_ly.get((layer, y))
    if segs:
        for s0, s1 in segs:
            if s0 <= x <= s1:
                return True
    return False


def _pt_on_v_layer(
    layer: int,
    x: int,
    y: int,
    v_by_lx: dict[tuple[int, int], list[tuple[int, int]]],
) -> bool:
    segs = v_by_lx.get((layer, x))
    if segs:
        for s0, s1 in segs:
            if s0 <= y <= s1:
                return True
    return False


def _pt_on_hv_layer(
    layer: int,
    x: int,
    y: int,
    h_by_ly: dict[tuple[int, int], list[tuple[int, int]]],
    v_by_lx: dict[tuple[int, int], list[tuple[int, int]]],
) -> bool:
    return _pt_on_h_layer(layer, x, y, h_by_ly) or _pt_on_v_layer(layer, x, y, v_by_lx)


def _orient_from_hv_flags(fl_h: bool, fl_v: bool, tl_h: bool, tl_v: bool) -> str | None:
    if fl_h and not fl_v:
        if tl_v and not tl_h:
            return "HV"
        if tl_h and not tl_v:
            return "H"
    elif fl_v and not fl_h:
        if tl_h and not tl_v:
            return "VH"
        if tl_v and not tl_h:
            return "V"
    return None


def _infer_junction_orientation(
    fl: int,
    tl: int,
    vx: int,
    vy: int,
    h_by_ly: dict[tuple[int, int], list[tuple[int, int]]],
    v_by_lx: dict[tuple[int, int], list[tuple[int, int]]],
) -> str | None:
    """Infer deterministic junction orientation (`HV`, `VH`, `H`, `V`, or `None`) from touching H/V segments."""
    return _orient_from_hv_flags(
        _pt_on_h_layer(fl, vx, vy, h_by_ly),
        _pt_on_v_layer(fl, vx, vy, v_by_lx),
        _pt_on_h_layer(tl, vx, vy, h_by_ly),
        _pt_on_v_layer(tl, vx, vy, v_by_lx),
    )


def _find_implicit_via_points(
    fl: int,
    tl: int,
    endpoints_by_layer: dict[int, set[tuple[int, int]]],
    h_by_ly: dict[tuple[int, int], list[tuple[int, int]]],
    v_by_lx: dict[tuple[int, int], list[tuple[int, int]]],
) -> set[tuple[int, int]]:
    pts_a = endpoints_by_layer.get(fl)
    pts_b = endpoints_by_layer.get(tl)
    if not pts_a or not pts_b:
        return set()
    found = pts_a & pts_b
    for vx, vy in pts_a:
        if (vx, vy) not in found and _pt_on_hv_layer(tl, vx, vy, h_by_ly, v_by_lx):
            found.add((vx, vy))
    for vx, vy in pts_b:
        if (vx, vy) not in found and _pt_on_hv_layer(fl, vx, vy, h_by_ly, v_by_lx):
            found.add((vx, vy))
    return found


@dataclass(slots=True)
class _ParsedChunkPreamble:
    mv: bytes | bytearray
    pos: int
    ver: int
    net_count: int
    h_cnt: int
    v_cnt: int
    d_cnt: int
    via_exc_cnt: int
    ndr_exc_cnt: int
    taper_exc_cnt: int
    chunk_coord_gcd: int
    local_layer_names: list[str]
    local_ndr_names: list[str]
    local_via_names: list[str]
    local_taper_vals: list[float]
    spec_cnt: int
    spec_fl: bytes
    spec_tl: bytes
    spec_vm_ids: list[int]
    local_to_global_layer: list[int]
    names: list[str] | None
    matched_idx_set: set[int] | None
    anchor_xd: list[int]
    anchor_yd: list[int]
    net_bw: list[int] | None
    net_bh: list[int] | None


def _parse_chunk_streams_0_1(
    raw: bytes | bytearray,
    index: NetRoutePackIndex,
    *,
    need_via_masters: bool,
    pad_layer_map_256: bool,
    round_taper: bool,
    need_names: bool,
    target_nets: set[str] | None = None,
    net_prefix: str | None = None,
    early_exit_no_match: bool = False,
) -> _ParsedChunkPreamble | None:
    """Parse `NETC` v1..v4 header + Stream 0 (tables) + Stream 1 (front-coded names & anchors)."""
    mv = raw if isinstance(raw, (bytes, bytearray)) else bytes(raw)
    if len(mv) < NET_ROUTE_CHUNK_BODY_HEADER.size:
        raise DomainError("Truncated DAFPNET1 chunk body.", code="invalid_net_route_pack", status_code=422)

    magic, ver, net_count, h_cnt, v_cnt, d_cnt, via_exc_cnt, ndr_exc_cnt, taper_exc_cnt = (
        NET_ROUTE_CHUNK_BODY_HEADER.unpack_from(mv, 0)
    )
    if magic != NET_ROUTE_CHUNK_BODY_MAGIC or ver not in (1, 2, 3, 4):
        raise DomainError("Corrupt DAFPNET1 chunk body header.", code="invalid_net_route_pack", status_code=422)
    pos = NET_ROUTE_CHUNK_BODY_HEADER.size

    chunk_gcd_l, pos = _decode_uvarints(mv, pos, 1)
    chunk_coord_gcd = max(1, chunk_gcd_l[0])
    local_layer_names, pos = _decode_str_table(mv, pos)
    local_ndr_names, pos = _decode_str_table(mv, pos)
    local_via_names, pos = _decode_str_table(mv, pos)
    taper_tbl_cnt_l, pos = _decode_uvarints(mv, pos, 1)
    taper_tbl_cnt = taper_tbl_cnt_l[0]
    local_taper_vals: list[float] = []
    if taper_tbl_cnt:
        t_bytes = taper_tbl_cnt * 4
        if pos + t_bytes > len(mv):
            raise DomainError("Truncated taper width table in DAFPNET1 chunk.", code="invalid_net_route_pack", status_code=422)
        unpacked_taper = struct.unpack_from(f"<{taper_tbl_cnt}f", mv, pos)
        local_taper_vals = (
            [round(float(x), 5) for x in unpacked_taper]
            if round_taper
            else [float(x) for x in unpacked_taper]
        )
        pos += t_bytes

    spec_cnt = 0
    spec_fl = b""
    spec_tl = b""
    spec_vm_ids: list[int] = []
    if ver >= 2 and via_exc_cnt:
        spec_cnt_l, pos = _decode_uvarints(mv, pos, 1)
        spec_cnt = spec_cnt_l[0]
        if spec_cnt:
            if pos + spec_cnt * 2 > len(mv):
                raise DomainError("Truncated via spec table in DAFPNET1 chunk.", code="invalid_net_route_pack", status_code=422)
            spec_fl = bytes(mv[pos : pos + spec_cnt])
            pos += spec_cnt
            spec_tl = bytes(mv[pos : pos + spec_cnt])
            pos += spec_cnt
            if need_via_masters:
                spec_vm_ids, pos = _decode_uvarints(mv, pos, spec_cnt)
            else:
                pos = _skip_uvarints(mv, pos, spec_cnt)

    global_layer_id_by_name = {nm: i for i, nm in enumerate(index.metal_layers)}
    if pad_layer_map_256:
        local_to_global_layer = [
            global_layer_id_by_name.get(local_layer_names[idx], idx) if idx < len(local_layer_names) else idx
            for idx in range(256)
        ]
    else:
        local_to_global_layer = [global_layer_id_by_name.get(nm, idx) for idx, nm in enumerate(local_layer_names)]

    prefix_lens, pos = _decode_uvarints(mv, pos, net_count)
    suffix_lens, pos = _decode_uvarints(mv, pos, net_count)
    names: list[str] | None = None
    matched_idx_set: set[int] | None = None
    if need_names:
        names = [""] * net_count
        prev_b = b""
        if early_exit_no_match and (target_nets is not None or net_prefix is not None):
            matched_idx_set = set()
        for i in range(net_count):
            plen = prefix_lens[i]
            slen = suffix_lens[i]
            if plen > len(prev_b) or pos + slen > len(mv):
                raise DomainError("Corrupt front-coded net names in DAFPNET1 chunk.", code="invalid_net_route_pack", status_code=422)
            cur_b = prev_b[:plen] + bytes(mv[pos : pos + slen])
            pos += slen
            prev_b = cur_b
            nm = cur_b.decode("utf-8", "replace")
            names[i] = nm
            if matched_idx_set is not None:
                if (target_nets is None or nm in target_nets) and (net_prefix is None or nm.startswith(net_prefix)):
                    matched_idx_set.add(i)
        if early_exit_no_match and matched_idx_set is not None and not matched_idx_set:
            return None
    else:
        total_suf = sum(suffix_lens)
        if pos + total_suf > len(mv):
            raise DomainError("Corrupt front-coded net names in DAFPNET1 chunk.", code="invalid_net_route_pack", status_code=422)
        pos += total_suf

    anchor_xd, pos = _decode_svarints(mv, pos, net_count)
    anchor_yd, pos = _decode_svarints(mv, pos, net_count)
    net_bw: list[int] | None = None
    net_bh: list[int] | None = None
    if ver >= 4:
        net_bw, pos = _decode_uvarints(mv, pos, net_count)
        net_bh, pos = _decode_uvarints(mv, pos, net_count)

    return _ParsedChunkPreamble(
        mv=mv,
        pos=pos,
        ver=ver,
        net_count=net_count,
        h_cnt=h_cnt,
        v_cnt=v_cnt,
        d_cnt=d_cnt,
        via_exc_cnt=via_exc_cnt,
        ndr_exc_cnt=ndr_exc_cnt,
        taper_exc_cnt=taper_exc_cnt,
        chunk_coord_gcd=chunk_coord_gcd,
        local_layer_names=local_layer_names,
        local_ndr_names=local_ndr_names,
        local_via_names=local_via_names,
        local_taper_vals=local_taper_vals,
        spec_cnt=spec_cnt,
        spec_fl=spec_fl,
        spec_tl=spec_tl,
        spec_vm_ids=spec_vm_ids,
        local_to_global_layer=local_to_global_layer,
        names=names,
        matched_idx_set=matched_idx_set,
        anchor_xd=anchor_xd,
        anchor_yd=anchor_yd,
        net_bw=net_bw,
        net_bh=net_bh,
    )


def decode_net_route_chunk(
    framed_bytes: bytes,
    index: NetRoutePackIndex,
    *,
    raw_body: bytes | None = None,
    target_nets: set[str] | None = None,
    net_prefix: str | None = None,
    bbox_um: tuple[float, float, float, float] | None = None,
    layer_indices: set[int] | None = None,
    include_vias: bool = True,
    max_nets: int | None = None,
    skip_bitset: bytes | None = None,
    skip_bit_offset: int = 0,
    only_bitset: bytes | None = None,
    only_bit_offset: int = 0,
) -> list[DecodedNetRoute]:
    """Decode a self-contained `DAFPNET1` chunk artifact with optional net/prefix/bbox/layer filtering."""
    raw = raw_body if raw_body is not None else decompress_net_route_chunk_raw(framed_bytes)
    pre = _parse_chunk_streams_0_1(
        raw,
        index,
        need_via_masters=True,
        pad_layer_map_256=False,
        round_taper=True,
        need_names=True,
    )
    assert pre is not None and pre.names is not None
    mv = pre.mv
    pos = pre.pos
    ver = pre.ver
    net_count = pre.net_count
    h_cnt = pre.h_cnt
    v_cnt = pre.v_cnt
    d_cnt = pre.d_cnt
    via_exc_cnt = pre.via_exc_cnt
    ndr_exc_cnt = pre.ndr_exc_cnt
    taper_exc_cnt = pre.taper_exc_cnt
    chunk_coord_gcd = pre.chunk_coord_gcd
    local_layer_names = pre.local_layer_names
    local_ndr_names = pre.local_ndr_names
    local_via_names = pre.local_via_names
    local_taper_vals = pre.local_taper_vals
    spec_fl = pre.spec_fl
    spec_tl = pre.spec_tl
    spec_vm_ids = pre.spec_vm_ids
    local_to_global_layer = pre.local_to_global_layer
    names = pre.names
    anchor_xd = pre.anchor_xd
    anchor_yd = pre.anchor_yd
    net_bw = pre.net_bw
    net_bh = pre.net_bh

    # Stream 2: sparse NDR map (1-based index into local_ndr_names)
    ndr_by_net: dict[int, int] = {}
    if ndr_exc_cnt:
        ndr_deltas, pos = _decode_uvarints(mv, pos, ndr_exc_cnt)
        if pos + ndr_exc_cnt > len(mv):
            raise DomainError("Truncated NDR table in DAFPNET1 chunk.", code="invalid_net_route_pack", status_code=422)
        ndr_vals = mv[pos : pos + ndr_exc_cnt]
        pos += ndr_exc_cnt
        cur_ni = 0
        for i in range(ndr_exc_cnt):
            cur_ni += ndr_deltas[i]
            ndr_by_net[cur_ni] = int(ndr_vals[i])

    # Stream 3: per-net segment counts
    h_counts, pos = _decode_uvarints(mv, pos, net_count)
    v_counts, pos = _decode_uvarints(mv, pos, net_count)
    d_counts = [0] * net_count
    if d_cnt:
        d_counts, pos = _decode_uvarints(mv, pos, net_count)

    # Stream 4: H-segments
    h_layers = bytes(mv[pos : pos + h_cnt]) if h_cnt else b""
    pos += h_cnt
    h_yd, pos = _decode_svarints(mv, pos, h_cnt) if h_cnt else ([], pos)
    h_xd, pos = _decode_svarints(mv, pos, h_cnt) if h_cnt else ([], pos)
    h_ln, pos = _decode_uvarints(mv, pos, h_cnt) if h_cnt else ([], pos)

    # Stream 5: V-segments
    v_layers = bytes(mv[pos : pos + v_cnt]) if v_cnt else b""
    pos += v_cnt
    v_xd, pos = _decode_svarints(mv, pos, v_cnt) if v_cnt else ([], pos)
    v_yd, pos = _decode_svarints(mv, pos, v_cnt) if v_cnt else ([], pos)
    v_ln, pos = _decode_uvarints(mv, pos, v_cnt) if v_cnt else ([], pos)

    # Stream 6: Diagonal segments
    d_layers = bytes(mv[pos : pos + d_cnt]) if d_cnt else b""
    pos += d_cnt
    d_x0d, pos = _decode_svarints(mv, pos, d_cnt) if d_cnt else ([], pos)
    d_y0d, pos = _decode_svarints(mv, pos, d_cnt) if d_cnt else ([], pos)
    d_dxv, pos = _decode_svarints(mv, pos, d_cnt) if d_cnt else ([], pos)
    d_dyv, pos = _decode_svarints(mv, pos, d_cnt) if d_cnt else ([], pos)

    # Stream 7: Via exceptions grouped by local net index (v1 legacy or v2 compact 3-tier)
    vias_by_net: dict[int, list[tuple[int, int, int, int, int]]] = {}
    ep_vias_by_net: dict[int, list[tuple[int, int]]] = {}
    int_vias_by_net: dict[int, list[tuple[int, int, int]]] = {}
    coord_vias_by_net: dict[int, list[tuple[int, int, int]]] = {}
    if via_exc_cnt:
        if ver == 1:
            vn_d, pos = _decode_uvarints(mv, pos, via_exc_cnt)
            vm_ids, pos = _decode_uvarints(mv, pos, via_exc_cnt)
            v_fl = bytes(mv[pos : pos + via_exc_cnt])
            pos += via_exc_cnt
            v_tl = bytes(mv[pos : pos + via_exc_cnt])
            pos += via_exc_cnt
            v_xr_e, pos = _decode_uvarints(mv, pos, via_exc_cnt)
            v_yr_e, pos = _decode_uvarints(mv, pos, via_exc_cnt)
            cur_vn = 0
            for i in range(via_exc_cnt):
                cur_vn += vn_d[i]
                vias_by_net.setdefault(cur_vn, []).append((v_fl[i], v_tl[i], v_xr_e[i], v_yr_e[i], vm_ids[i]))
        else:
            tier_cnts, pos = _decode_uvarints(mv, pos, 3)
            ep_cnt, int_cnt, coord_cnt = tier_cnts
            if ep_cnt + int_cnt + coord_cnt != via_exc_cnt:
                raise DomainError("Corrupt v2 via exception tier counts in DAFPNET1 chunk.", code="invalid_net_route_pack", status_code=422)
            if ep_cnt:
                en_d, pos = _decode_uvarints(mv, pos, ep_cnt)
                es_ids, pos = _decode_uvarints(mv, pos, ep_cnt)
                e_refs, pos = _decode_uvarints(mv, pos, ep_cnt)
                cur_vn = 0
                prev_vn = -1
                cur_ep = 0
                for i in range(ep_cnt):
                    cur_vn += en_d[i]
                    if ver >= 3:
                        if cur_vn != prev_vn:
                            cur_ep = 0
                            prev_vn = cur_vn
                        cur_ep += e_refs[i]
                        ref_val = cur_ep
                    else:
                        ref_val = e_refs[i]
                    ep_vias_by_net.setdefault(cur_vn, []).append((es_ids[i], ref_val))
            if int_cnt:
                in_d, pos = _decode_uvarints(mv, pos, int_cnt)
                is_ids, pos = _decode_uvarints(mv, pos, int_cnt)
                i_segs, pos = _decode_uvarints(mv, pos, int_cnt)
                i_offs, pos = _decode_uvarints(mv, pos, int_cnt)
                cur_vn = 0
                prev_vn = -1
                cur_si = 0
                for i in range(int_cnt):
                    cur_vn += in_d[i]
                    if ver >= 3:
                        if cur_vn != prev_vn:
                            cur_si = 0
                            prev_vn = cur_vn
                        cur_si += i_segs[i]
                        si_val = cur_si
                    else:
                        si_val = i_segs[i]
                    int_vias_by_net.setdefault(cur_vn, []).append((is_ids[i], si_val, i_offs[i]))
            if coord_cnt:
                cn_d, pos = _decode_uvarints(mv, pos, coord_cnt)
                cs_ids, pos = _decode_uvarints(mv, pos, coord_cnt)
                c_dx, pos = _decode_svarints(mv, pos, coord_cnt)
                c_dy, pos = _decode_svarints(mv, pos, coord_cnt)
                cur_vn = 0
                for i in range(coord_cnt):
                    cur_vn += cn_d[i]
                    coord_vias_by_net.setdefault(cur_vn, []).append((cs_ids[i], c_dx[i], c_dy[i]))

    # Stream 8: Taper overrides
    taper_map: dict[tuple[int, int], int] = {}
    if taper_exc_cnt:
        t_kinds = bytes(mv[pos : pos + taper_exc_cnt])
        pos += taper_exc_cnt
        t_idx_d, pos = _decode_uvarints(mv, pos, taper_exc_cnt)
        t_w_ids, pos = _decode_uvarints(mv, pos, taper_exc_cnt)
        prev_k = -1
        prev_si = 0
        for i in range(taper_exc_cnt):
            k = t_kinds[i]
            if k != prev_k:
                prev_k = k
                prev_si = 0
            prev_si += t_idx_d[i]
            taper_map[(k, prev_si)] = t_w_ids[i]

    scale = (index.coord_gcd_dbu * chunk_coord_gcd) / index.dbu_per_micron
    ndr_by_name = {r.name: r for r in index.ndr_rules}
    default_via_map: dict[DefaultViaMapKey, int] = {}
    default_adj_pairs_set: set[tuple[int, int]] = set()
    has_oriented_defaults = False
    has_width_defaults = False
    for pair_key, vm_idx in index.default_via_by_layer_pair.items():
        parsed_key = _parse_default_via_key(pair_key)
        if parsed_key is None:
            continue
        default_via_map[parsed_key] = vm_idx
        if isinstance(parsed_key[0], tuple):
            fl_i, tl_i = parsed_key[0]
            if len(parsed_key) == 3:
                has_width_defaults = True
                if parsed_key[1]:
                    has_oriented_defaults = True
            else:
                has_oriented_defaults = True
        else:
            fl_i, tl_i = parsed_key
        if tl_i == fl_i + 1:
            default_adj_pairs_set.add((fl_i, tl_i))
    default_adj_pairs = sorted(default_adj_pairs_set)
    metal_layers = index.metal_layers
    via_masters = index.via_masters
    def_widths_dec: list[float] = []
    ndr_rank_by_name_dec: dict[str, tuple[int, ...]] = {}
    dec_taper_rank_cache: dict[tuple[int, int], int] = {}
    if has_width_defaults and include_vias:
        def_widths_dec, _, ndr_rank_by_name_dec = _build_width_lookup_tables(
            metal_layers=metal_layers,
            layer_default_widths_um=index.layer_default_widths_um,
            ndr_rules=index.ndr_rules,
        )
    n_def_w_dec = len(def_widths_dec)
    n_local_taper = len(local_taper_vals)

    def _dec_taper_rank(gidx: int, tw_idx: int) -> int:
        ck = (gidx, tw_idx)
        r = dec_taper_rank_cache.get(ck)
        if r is None:
            dw = def_widths_dec[gidx] if gidx < n_def_w_dec else 0.05
            r = _width_ratio_to_class_rank(local_taper_vals[tw_idx], dw)
            dec_taper_rank_cache[ck] = r
        return r

    bx0 = by0 = bx1 = by1 = 0.0
    q_bx0 = q_by0 = q_bx1 = q_by1 = 0
    if bbox_um is not None:
        bx0, by0, bx1, by1 = bbox_um
        q_bx0 = math.floor(bx0 / scale)
        q_by0 = math.floor(by0 / scale)
        q_bx1 = math.ceil(bx1 / scale)
        q_by1 = math.ceil(by1 / scale)

    out: list[DecodedNetRoute] = []
    h_off = 0
    v_off = 0
    d_off = 0
    cur_ax = cur_ay = 0

    for ni in range(net_count):
        cur_ax += anchor_xd[ni]
        cur_ay += anchor_yd[ni]
        hc = h_counts[ni]
        vc = v_counts[ni]
        dc = d_counts[ni]
        if skip_bitset is not None:
            sbi = skip_bit_offset + ni
            sbyte = sbi >> 3
            if sbyte < len(skip_bitset) and ((skip_bitset[sbyte] >> (sbi & 7)) & 1):
                h_off += hc
                v_off += vc
                d_off += dc
                continue
        if only_bitset is not None:
            obi = only_bit_offset + ni
            obyte = obi >> 3
            if obyte >= len(only_bitset) or not ((only_bitset[obyte] >> (obi & 7)) & 1):
                h_off += hc
                v_off += vc
                d_off += dc
                continue
        name = names[ni]
        name_ok = True
        if target_nets is not None and name not in target_nets:
            name_ok = False
        elif net_prefix is not None and not name.startswith(net_prefix):
            name_ok = False

        if not name_ok or (
            bbox_um is not None
            and (
                cur_ax > q_bx1
                or cur_ay > q_by1
                or (net_bw is not None and net_bh is not None and (cur_ax + net_bw[ni] < q_bx0 or cur_ay + net_bh[ni] < q_by0))
            )
        ):
            h_off += hc
            v_off += vc
            d_off += dc
            continue

        cur_hx, cur_hy = cur_ax, cur_ay
        cur_vx, cur_vy = cur_ax, cur_ay
        cur_dx, cur_dy = cur_ax, cur_ay

        lndr_id = ndr_by_net.get(ni, 0)
        ndr_name = local_ndr_names[lndr_id - 1] if 1 <= lndr_id <= len(local_ndr_names) else None
        segs: list[DecodedNetSegment] = []
        endpoints_by_glayer: dict[int, set[tuple[int, int]]] | None = {} if (include_vias and default_adj_pairs) else None
        h_by_ly: dict[tuple[int, int], list[tuple[int, int]]] | None = {} if (include_vias and default_adj_pairs) else None
        v_by_lx: dict[tuple[int, int], list[tuple[int, int]]] | None = {} if (include_vias and default_adj_pairs) else None
        track_taper_w = bool(has_width_defaults and endpoints_by_glayer is not None and taper_map)
        h_tw_by_ly: dict[tuple[int, int], list[tuple[int, int, int]]] | None = {} if track_taper_w else None
        v_tw_by_lx: dict[tuple[int, int], list[tuple[int, int, int]]] | None = {} if track_taper_w else None
        d_tw_by_lpt: dict[tuple[int, int, int], int] | None = {} if track_taper_w else None
        net_has_taper_dec = False
        net_ep_vias = ep_vias_by_net.get(ni) if include_vias else None
        net_int_vias = int_vias_by_net.get(ni) if include_vias else None
        need_seg_refs = bool(net_ep_vias or net_int_vias)
        seg_x0: list[int] | None = [] if need_seg_refs else None
        seg_y0: list[int] | None = [] if need_seg_refs else None
        seg_x1: list[int] | None = [] if need_seg_refs else None
        seg_y1: list[int] | None = [] if need_seg_refs else None

        for j in range(h_off, h_off + hc):
            cur_hy += h_yd[j]
            cur_hx += h_xd[j]
            ll = h_layers[j]
            lname = local_layer_names[ll] if ll < len(local_layer_names) else f"M{ll + 1}"
            gidx = local_to_global_layer[ll] if ll < len(local_to_global_layer) else ll
            x0_q = cur_hx
            x1_q = cur_hx + h_ln[j]
            y_q = cur_hy
            if need_seg_refs:
                seg_x0.append(x0_q)  # type: ignore[union-attr]
                seg_y0.append(y_q)  # type: ignore[union-attr]
                seg_x1.append(x1_q)  # type: ignore[union-attr]
                seg_y1.append(y_q)  # type: ignore[union-attr]
            tw_idx = taper_map.get((0, j), -1) if taper_map else -1
            if endpoints_by_glayer is not None and h_by_ly is not None:
                pts = endpoints_by_glayer.setdefault(gidx, set())
                pts.add((x0_q, y_q))
                pts.add((x1_q, y_q))
                h_by_ly.setdefault((gidx, y_q), []).append((x0_q, x1_q))
                if h_tw_by_ly is not None:
                    h_tw_by_ly.setdefault((gidx, y_q), []).append((x0_q, x1_q, tw_idx))
                    if 0 <= tw_idx < n_local_taper:
                        net_has_taper_dec = True
            if layer_indices is not None and gidx not in layer_indices:
                continue
            x0_u = round(x0_q * scale, 4)
            x1_u = round(x1_q * scale, 4)
            y_u = round(y_q * scale, 4)
            if bbox_um is not None and (x1_u < bx0 or x0_u > bx1 or y_u < by0 or y_u > by1):
                continue
            tw_val = local_taper_vals[tw_idx] if 0 <= tw_idx < n_local_taper else None
            w_u = _resolve_segment_width_um(
                index, layer_name=lname, global_layer_idx=gidx, ndr_name=ndr_name, taper_width_um=tw_val, ndr_by_name=ndr_by_name
            )
            segs.append(DecodedNetSegment(lname, gidx, x0_u, y_u, x1_u, y_u, w_u, "H"))

        for j in range(v_off, v_off + vc):
            cur_vx += v_xd[j]
            cur_vy += v_yd[j]
            ll = v_layers[j]
            lname = local_layer_names[ll] if ll < len(local_layer_names) else f"M{ll + 1}"
            gidx = local_to_global_layer[ll] if ll < len(local_to_global_layer) else ll
            x_q = cur_vx
            y0_q = cur_vy
            y1_q = cur_vy + v_ln[j]
            if need_seg_refs:
                seg_x0.append(x_q)  # type: ignore[union-attr]
                seg_y0.append(y0_q)  # type: ignore[union-attr]
                seg_x1.append(x_q)  # type: ignore[union-attr]
                seg_y1.append(y1_q)  # type: ignore[union-attr]
            tw_idx = taper_map.get((1, j), -1) if taper_map else -1
            if endpoints_by_glayer is not None and v_by_lx is not None:
                pts = endpoints_by_glayer.setdefault(gidx, set())
                pts.add((x_q, y0_q))
                pts.add((x_q, y1_q))
                v_by_lx.setdefault((gidx, x_q), []).append((y0_q, y1_q))
                if v_tw_by_lx is not None:
                    v_tw_by_lx.setdefault((gidx, x_q), []).append((y0_q, y1_q, tw_idx))
                    if 0 <= tw_idx < n_local_taper:
                        net_has_taper_dec = True
            if layer_indices is not None and gidx not in layer_indices:
                continue
            x_u = round(x_q * scale, 4)
            y0_u = round(y0_q * scale, 4)
            y1_u = round(y1_q * scale, 4)
            if bbox_um is not None and (x_u < bx0 or x_u > bx1 or y1_u < by0 or y0_u > by1):
                continue
            tw_val = local_taper_vals[tw_idx] if 0 <= tw_idx < n_local_taper else None
            w_u = _resolve_segment_width_um(
                index, layer_name=lname, global_layer_idx=gidx, ndr_name=ndr_name, taper_width_um=tw_val, ndr_by_name=ndr_by_name
            )
            segs.append(DecodedNetSegment(lname, gidx, x_u, y0_u, x_u, y1_u, w_u, "V"))

        for j in range(d_off, d_off + dc):
            cur_dx += d_x0d[j]
            cur_dy += d_y0d[j]
            ll = d_layers[j]
            lname = local_layer_names[ll] if ll < len(local_layer_names) else f"M{ll + 1}"
            gidx = local_to_global_layer[ll] if ll < len(local_to_global_layer) else ll
            x0_q = cur_dx
            y0_q = cur_dy
            x1_q = x0_q + d_dxv[j]
            y1_q = y0_q + d_dyv[j]
            if need_seg_refs:
                seg_x0.append(x0_q)  # type: ignore[union-attr]
                seg_y0.append(y0_q)  # type: ignore[union-attr]
                seg_x1.append(x1_q)  # type: ignore[union-attr]
                seg_y1.append(y1_q)  # type: ignore[union-attr]
            tw_idx = taper_map.get((2, j), -1) if taper_map else -1
            if endpoints_by_glayer is not None:
                pts = endpoints_by_glayer.setdefault(gidx, set())
                pts.add((x0_q, y0_q))
                pts.add((x1_q, y1_q))
                if d_tw_by_lpt is not None and 0 <= tw_idx < n_local_taper:
                    net_has_taper_dec = True
                    r = _dec_taper_rank(gidx, tw_idx)
                    k0 = (gidx, x0_q, y0_q)
                    k1 = (gidx, x1_q, y1_q)
                    if r > d_tw_by_lpt.get(k0, -1):
                        d_tw_by_lpt[k0] = r
                    if r > d_tw_by_lpt.get(k1, -1):
                        d_tw_by_lpt[k1] = r
            if layer_indices is not None and gidx not in layer_indices:
                continue
            x0_u = round(x0_q * scale, 4)
            y0_u = round(y0_q * scale, 4)
            x1_u = round(x1_q * scale, 4)
            y1_u = round(y1_q * scale, 4)
            if bbox_um is not None and (max(x0_u, x1_u) < bx0 or min(x0_u, x1_u) > bx1 or max(y0_u, y1_u) < by0 or min(y0_u, y1_u) > by1):
                continue
            tw_val = local_taper_vals[tw_idx] if 0 <= tw_idx < n_local_taper else None
            w_u = _resolve_segment_width_um(
                index, layer_name=lname, global_layer_idx=gidx, ndr_name=ndr_name, taper_width_um=tw_val, ndr_by_name=ndr_by_name
            )
            segs.append(DecodedNetSegment(lname, gidx, x0_u, y0_u, x1_u, y1_u, w_u, "D"))

        h_off += hc
        v_off += vc
        d_off += dc

        decoded_vias: list[DecodedNetVia] = []
        if include_vias:
            explicit_coords: set[tuple[int, int, int, int]] = set()

            def _emit_explicit_via(lfl: int, ltl: int, vx: int, vy: int, lvm_idx: int) -> None:
                fl = local_to_global_layer[lfl] if lfl < len(local_to_global_layer) else lfl
                tl = local_to_global_layer[ltl] if ltl < len(local_to_global_layer) else ltl
                if fl > tl:
                    fl, tl = tl, fl
                    fl_name = local_layer_names[ltl] if ltl < len(local_layer_names) else f"M{fl + 1}"
                    tl_name = local_layer_names[lfl] if lfl < len(local_layer_names) else f"M{tl + 1}"
                else:
                    fl_name = local_layer_names[lfl] if lfl < len(local_layer_names) else f"M{fl + 1}"
                    tl_name = local_layer_names[ltl] if ltl < len(local_layer_names) else f"M{tl + 1}"
                explicit_coords.add((fl, tl, vx, vy))
                if layer_indices is not None and fl not in layer_indices and tl not in layer_indices:
                    return
                x_u = round(vx * scale, 4)
                y_u = round(vy * scale, 4)
                if bbox_um is not None and (x_u < bx0 or x_u > bx1 or y_u < by0 or y_u > by1):
                    return
                vm_name = local_via_names[lvm_idx] if lvm_idx < len(local_via_names) else f"VIA_{fl}_{tl}"
                decoded_vias.append(DecodedNetVia(vm_name, fl_name, tl_name, fl, tl, x_u, y_u, implicit=False))

            if ver == 1:
                for lfl, ltl, vxr, vyr, lvm_idx in vias_by_net.get(ni, ()):
                    _emit_explicit_via(lfl, ltl, cur_ax + vxr, cur_ay + vyr, lvm_idx)
            else:
                spec_len = len(spec_vm_ids)
                if net_ep_vias and seg_x0 is not None and seg_y0 is not None and seg_x1 is not None and seg_y1 is not None:
                    n_seg_refs = len(seg_x0)
                    for sp_id, ep_ref in net_ep_vias:
                        seg_idx = ep_ref >> 1
                        if sp_id < spec_len and seg_idx < n_seg_refs:
                            end_bit = ep_ref & 1
                            vx = seg_x1[seg_idx] if end_bit else seg_x0[seg_idx]
                            vy = seg_y1[seg_idx] if end_bit else seg_y0[seg_idx]
                            _emit_explicit_via(spec_fl[sp_id], spec_tl[sp_id], vx, vy, spec_vm_ids[sp_id])
                if net_int_vias and seg_x0 is not None and seg_y0 is not None:
                    n_seg_refs = len(seg_x0)
                    for sp_id, seg_idx, off_g in net_int_vias:
                        if sp_id < spec_len and seg_idx < n_seg_refs:
                            if seg_idx < hc:
                                vx = seg_x0[seg_idx] + off_g
                                vy = seg_y0[seg_idx]
                            else:
                                vx = seg_x0[seg_idx]
                                vy = seg_y0[seg_idx] + off_g
                            _emit_explicit_via(spec_fl[sp_id], spec_tl[sp_id], vx, vy, spec_vm_ids[sp_id])
                net_coord_vias = coord_vias_by_net.get(ni)
                if net_coord_vias:
                    cur_cx, cur_cy = cur_ax, cur_ay
                    for sp_id, dx_g, dy_g in net_coord_vias:
                        cur_cx += dx_g
                        cur_cy += dy_g
                        if sp_id < spec_len:
                            _emit_explicit_via(spec_fl[sp_id], spec_tl[sp_id], cur_cx, cur_cy, spec_vm_ids[sp_id])

            if endpoints_by_glayer and h_by_ly is not None and v_by_lx is not None and default_adj_pairs:
                ndr_ranks_net = ndr_rank_by_name_dec.get(ndr_name) if (has_width_defaults and ndr_name) else None
                for fl, tl in default_adj_pairs:
                    if layer_indices is not None and fl not in layer_indices and tl not in layer_indices:
                        continue
                    common = _find_implicit_via_points(fl, tl, endpoints_by_glayer, h_by_ly, v_by_lx)
                    if not common:
                        continue
                    fl_name = metal_layers[fl] if fl < len(metal_layers) else f"M{fl + 1}"
                    tl_name = metal_layers[tl] if tl < len(metal_layers) else f"M{tl + 1}"
                    bare_vm_idx = default_via_map.get((fl, tl))
                    const_wclass: str | None = None
                    if has_width_defaults and not net_has_taper_dec:
                        if ndr_ranks_net is None:
                            const_wclass = _STD_WIDTH_PAIR_STR
                        else:
                            r_fl = ndr_ranks_net[fl] if fl < len(ndr_ranks_net) else 0
                            r_tl = ndr_ranks_net[tl] if tl < len(ndr_ranks_net) else 0
                            const_wclass = _WIDTH_PAIR_STR[r_fl][r_tl]
                    for vx, vy in sorted(common):
                        if (fl, tl, vx, vy) in explicit_coords:
                            continue
                        if has_oriented_defaults or has_width_defaults:
                            orient = (
                                _infer_junction_orientation(fl, tl, vx, vy, h_by_ly, v_by_lx)
                                if has_oriented_defaults
                                else None
                            )
                            if has_width_defaults:
                                if const_wclass is not None:
                                    wclass = const_wclass
                                else:
                                    base_fl = ndr_ranks_net[fl] if (ndr_ranks_net is not None and fl < len(ndr_ranks_net)) else 0
                                    base_tl = ndr_ranks_net[tl] if (ndr_ranks_net is not None and tl < len(ndr_ranks_net)) else 0
                                    r_fl = -1
                                    if h_tw_by_ly is not None:
                                        hsa = h_tw_by_ly.get((fl, vy))
                                        if hsa:
                                            for s0, s1, twi in hsa:
                                                if s0 <= vx <= s1:
                                                    rr = _dec_taper_rank(fl, twi) if 0 <= twi < n_local_taper else base_fl
                                                    if rr > r_fl:
                                                        r_fl = rr
                                    if v_tw_by_lx is not None:
                                        vsa = v_tw_by_lx.get((fl, vx))
                                        if vsa:
                                            for s0, s1, twi in vsa:
                                                if s0 <= vy <= s1:
                                                    rr = _dec_taper_rank(fl, twi) if 0 <= twi < n_local_taper else base_fl
                                                    if rr > r_fl:
                                                        r_fl = rr
                                    if d_tw_by_lpt is not None:
                                        dr = d_tw_by_lpt.get((fl, vx, vy), -1)
                                        if dr > r_fl:
                                            r_fl = dr
                                    if r_fl < 0:
                                        r_fl = base_fl

                                    r_tl = -1
                                    if h_tw_by_ly is not None:
                                        hsb = h_tw_by_ly.get((tl, vy))
                                        if hsb:
                                            for s0, s1, twi in hsb:
                                                if s0 <= vx <= s1:
                                                    rr = _dec_taper_rank(tl, twi) if 0 <= twi < n_local_taper else base_tl
                                                    if rr > r_tl:
                                                        r_tl = rr
                                    if v_tw_by_lx is not None:
                                        vsb = v_tw_by_lx.get((tl, vx))
                                        if vsb:
                                            for s0, s1, twi in vsb:
                                                if s0 <= vy <= s1:
                                                    rr = _dec_taper_rank(tl, twi) if 0 <= twi < n_local_taper else base_tl
                                                    if rr > r_tl:
                                                        r_tl = rr
                                    if d_tw_by_lpt is not None:
                                        dr = d_tw_by_lpt.get((tl, vx, vy), -1)
                                        if dr > r_tl:
                                            r_tl = dr
                                    if r_tl < 0:
                                        r_tl = base_tl
                                    wclass = _WIDTH_PAIR_STR[r_fl][r_tl]
                            else:
                                wclass = None
                            def_vm_idx = _lookup_default_via(default_via_map, fl, tl, orient, wclass)
                        else:
                            def_vm_idx = bare_vm_idx
                        if def_vm_idx is None:
                            continue
                        x_u = round(vx * scale, 4)
                        y_u = round(vy * scale, 4)
                        if bbox_um is not None and (x_u < bx0 or x_u > bx1 or y_u < by0 or y_u > by1):
                            continue
                        vm_name = via_masters[def_vm_idx] if def_vm_idx < len(via_masters) else f"VIA_{fl}_{tl}"
                        decoded_vias.append(DecodedNetVia(vm_name, fl_name, tl_name, fl, tl, x_u, y_u, implicit=True))

        if bbox_um is not None and not segs and not decoded_vias:
            continue
        if layer_indices is not None and not segs and not decoded_vias:
            continue
        out.append(DecodedNetRoute(name=name, ndr_name=ndr_name, segments=segs, vias=decoded_vias))
        if max_nets is not None and len(out) >= max_nets:
            break

    return out


_RS_DEC_META_CACHE: OrderedDict[str, tuple[Any, ...]] = OrderedDict()
_RS_DEC_META_LOCK = threading.Lock()
_ORIENT_STR_TO_CODE = {"H": 1, "HV": 2, "V": 3, "VH": 4}
_WCLASS_STR_TO_CODE: dict[str, int] = {}
for _ra, _la in enumerate(("1x", "1.5x", "2x", "3x", "4x+")):
    for _rb, _lb in enumerate(("1x", "1.5x", "2x", "3x", "4x+")):
        _WCLASS_STR_TO_CODE[f"{_la}-{_lb}"] = _ra * 5 + _rb


def _get_rust_decode_index_meta(index: NetRoutePackIndex) -> tuple[Any, ...]:
    """Build & cache immutable Rust-decoder lookup tables for one `NetRoutePackIndex`."""
    ck = index.pack_id
    with _RS_DEC_META_LOCK:
        cached = _RS_DEC_META_CACHE.get(ck)
        if cached is not None:
            _RS_DEC_META_CACHE.move_to_end(ck)
            return cached

    base_coord_scale = float(index.coord_gcd_dbu) / float(index.dbu_per_micron)
    metal_layers = list(index.metal_layers)
    layer_default_widths = [float(w) for w in index.layer_default_widths_um]
    ndr_layer_widths: dict[str, tuple[float | None, dict[str, float]]] = {}
    for r in index.ndr_rules:
        lmap_up = {k.upper(): float(v) for k, v in r.layer_widths_um.items() if v and v > 0}
        ndr_layer_widths[r.name] = (
            float(r.default_width_um) if r.default_width_um and r.default_width_um > 0 else None,
            lmap_up,
        )

    default_via_pairs_set: set[tuple[int, int]] = set()
    bare_pairs_set: set[tuple[int, int]] = set()
    orient_keys: list[tuple[int, int, int]] = []
    width_keys: list[tuple[int, int, int, int]] = []
    for pair_key in index.default_via_by_layer_pair:
        parsed_key = _parse_default_via_key(pair_key)
        if parsed_key is None:
            continue
        if isinstance(parsed_key[0], tuple):
            fl_i, tl_i = parsed_key[0]
            if tl_i != fl_i + 1:
                continue
            default_via_pairs_set.add((fl_i, tl_i))
            if len(parsed_key) == 3:
                oc = _ORIENT_STR_TO_CODE.get(parsed_key[1], 0)
                wcc = _WCLASS_STR_TO_CODE.get(parsed_key[2])
                if wcc is not None:
                    width_keys.append((fl_i, tl_i, oc, wcc))
            else:
                oc = _ORIENT_STR_TO_CODE.get(parsed_key[1], 0)
                if oc:
                    orient_keys.append((fl_i, tl_i, oc))
        else:
            fl_i, tl_i = parsed_key
            if tl_i != fl_i + 1:
                continue
            default_via_pairs_set.add((fl_i, tl_i))
            bare_pairs_set.add((fl_i, tl_i))

    default_via_pairs = sorted(default_via_pairs_set)
    bare_pairs = sorted(bare_pairs_set)
    ndr_rank_map: dict[str, list[int]] = {}
    if width_keys:
        _, _, nr_by_name = _build_width_lookup_tables(
            metal_layers=index.metal_layers,
            layer_default_widths_um=index.layer_default_widths_um,
            ndr_rules=index.ndr_rules,
        )
        ndr_rank_map = {k: list(v) for k, v in nr_by_name.items()}

    meta = (
        base_coord_scale,
        metal_layers,
        layer_default_widths,
        ndr_layer_widths,
        default_via_pairs,
        bare_pairs,
        orient_keys,
        width_keys,
        ndr_rank_map,
    )
    with _RS_DEC_META_LOCK:
        _RS_DEC_META_CACHE[ck] = meta
        _RS_DEC_META_CACHE.move_to_end(ck)
        while len(_RS_DEC_META_CACHE) > 32:
            _RS_DEC_META_CACHE.popitem(last=False)
    return meta


def decode_net_route_chunk_into_arrays(
    raw_body: bytes,
    index: NetRoutePackIndex,
    *,
    seg_f32: array,
    via_f32: array,
    target_nets: set[str] | None = None,
    net_prefix: str | None = None,
    bbox_um: tuple[float, float, float, float] | None = None,
    layer_indices: set[int] | None = None,
    include_vias: bool = True,
    max_nets: int = 50_000,
    max_segments: int = 250_000,
    max_net_names: int = 500,
    tag_override: int | None = None,
    skip_bitset: bytes | None = None,
    skip_bit_offset: int = 0,
    framed_bytes: bytes | None = None,
) -> tuple[list[str], int, int, int, bool]:
    """Zero-dataclass-allocation fast decoder appending directly into float32 WebGL SoA arrays via native Rust."""
    rs_mod = require_rust_accel()
    use_framed = False
    src_bytes = raw_body
    if not src_bytes and framed_bytes is not None:
        if len(framed_bytes) >= NET_ROUTE_PACK_HEADER_SIZE and framed_bytes[10] in (
            NET_ROUTE_CODEC_RAW,
            NET_ROUTE_CODEC_ZLIB,
            NET_ROUTE_CODEC_LZMA,
        ):
            src_bytes = framed_bytes
            use_framed = True
        else:
            src_bytes = decompress_net_route_chunk_raw(framed_bytes)
            use_framed = False
    if not src_bytes:
        return [], 0, 0, 0, False

    (
        base_coord_scale,
        metal_layers,
        layer_default_widths,
        ndr_layer_widths,
        default_via_pairs,
        bare_pairs,
        orient_keys,
        width_keys,
        ndr_rank_map,
    ) = _get_rust_decode_index_meta(index)
    rs_out = rs_mod.decode_net_route_chunk_into_arrays_rs(
        src_bytes,
        use_framed,
        base_coord_scale,
        metal_layers,
        layer_default_widths,
        ndr_layer_widths,
        default_via_pairs,
        bare_pairs,
        orient_keys,
        width_keys,
        ndr_rank_map,
        target_nets,
        net_prefix,
        bbox_um,
        sorted(layer_indices) if layer_indices is not None else None,
        bool(include_vias),
        int(max_nets),
        int(max_segments),
        int(max_net_names),
        tag_override,
        skip_bitset,
        int(skip_bit_offset),
    )
    seg_b = rs_out["seg_f32_bytes"]
    if seg_b:
        if sys.byteorder != "little":
            tmp_s = array("f")
            tmp_s.frombytes(seg_b)
            tmp_s.byteswap()
            seg_f32.extend(tmp_s)
        else:
            seg_f32.frombytes(seg_b)
    via_b = rs_out["via_f32_bytes"]
    if via_b:
        if sys.byteorder != "little":
            tmp_v = array("f")
            tmp_v.frombytes(via_b)
            tmp_v.byteswap()
            via_f32.extend(tmp_v)
        else:
            via_f32.frombytes(via_b)
    return (
        list(rs_out["sample_names"]),
        int(rs_out["matched_nets"]),
        int(rs_out["added_segs"]),
        int(rs_out["added_vias"]),
        bool(rs_out["truncated"]),
    )


def pack_net_route_render_binary(
    *,
    seg_f32: array,
    via_f32: array,
    net_count: int,
    chunks_read: int,
    chunks_total: int,
    truncated: bool,
    meta: dict[str, Any],
) -> bytes:
    """Pack float32 SoA segment & via arrays + trailing JSON meta into `DAFPNRB1` binary payload."""
    if sys.byteorder != "little":
        seg_out = array("f", seg_f32)
        via_out = array("f", via_f32)
        seg_out.byteswap()
        via_out.byteswap()
        seg_bytes = seg_out.tobytes()
        via_bytes = via_out.tobytes()
    else:
        seg_bytes = seg_f32.tobytes()
        via_bytes = via_f32.tobytes()

    meta_bytes = json.dumps(meta, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    flags = NET_ROUTE_RENDER_FLAG_TRUNCATED if truncated else 0
    header = NET_ROUTE_RENDER_BIN_HEADER.pack(
        NET_ROUTE_RENDER_BIN_MAGIC,
        1,
        flags,
        len(seg_f32) // 6,
        len(via_f32) // 4,
        net_count,
        chunks_read,
        chunks_total,
        len(meta_bytes),
    )
    return b"".join((header, seg_bytes, via_bytes, meta_bytes))


# ── Index-Guided Chunk Selection & Fast ECO Index Diff ───────────────────────


_RS_BLOOM_CACHE: OrderedDict[str, tuple[list[bytes | None], list[bytes | None], list[bytes], list[bytes]]] = OrderedDict()
_RS_BLOOM_LOCK = threading.Lock()


def _get_index_chunk_blooms(index: NetRoutePackIndex) -> tuple[list[bytes | None], list[bytes | None], list[bytes], list[bytes]]:
    """Cache base64-decoded Bloom bitsets & UTF-8 boundary keys per `pack_id`."""
    ck = index.pack_id
    with _RS_BLOOM_LOCK:
        cached = _RS_BLOOM_CACHE.get(ck)
        if cached is not None and len(cached[2]) == len(index.chunks):
            _RS_BLOOM_CACHE.move_to_end(ck)
            return cached
    n_bits_list: list[bytes | None] = [
        base64.b64decode(c.net_bloom_b64) if c.net_bloom_b64 else None for c in index.chunks
    ]
    p_bits_list: list[bytes | None] = [
        base64.b64decode(c.prefix_bloom_b64) if c.prefix_bloom_b64 else None for c in index.chunks
    ]
    first_b = [c.first_net.encode("utf-8") for c in index.chunks]
    last_b = [c.last_net.encode("utf-8") for c in index.chunks]
    val = (n_bits_list, p_bits_list, first_b, last_b)
    with _RS_BLOOM_LOCK:
        _RS_BLOOM_CACHE[ck] = val
        _RS_BLOOM_CACHE.move_to_end(ck)
        while len(_RS_BLOOM_CACHE) > 32:
            _RS_BLOOM_CACHE.popitem(last=False)
    return val


def build_rust_layer_meta_for_unified(
    index: NetRoutePackIndex,
    unified_metal_layers: Sequence[str],
    *,
    include_via_masters: bool = False,
) -> tuple[Any, ...]:
    """Build per-overlay-layer metadata tuple for Rust batch/hit-test/summary/diff kernels."""
    base_meta = _get_rust_decode_index_meta(index)
    u_by_name = {nm: i for i, nm in enumerate(unified_metal_layers)}
    remap = [u_by_name.get(nm, i) for i, nm in enumerate(index.metal_layers)]
    if not include_via_masters:
        return (*base_meta, remap)
    via_masters = index.via_masters
    bare_vm: dict[tuple[int, int], str] = {}
    orient_vm: dict[tuple[int, int, int], str] = {}
    width_vm: dict[tuple[int, int, int, int], str] = {}
    for pair_key, vm_idx in index.default_via_by_layer_pair.items():
        parsed_key = _parse_default_via_key(pair_key)
        if parsed_key is None:
            continue
        if isinstance(parsed_key[0], tuple):
            fl_i, tl_i = parsed_key[0]
            if tl_i != fl_i + 1:
                continue
            vm_name = via_masters[vm_idx] if 0 <= vm_idx < len(via_masters) else f"VIA_{fl_i}_{tl_i}"
            if len(parsed_key) == 3:
                oc = _ORIENT_STR_TO_CODE.get(parsed_key[1], 0)
                wcc = _WCLASS_STR_TO_CODE.get(parsed_key[2])
                if wcc is not None:
                    width_vm[(fl_i, tl_i, oc, wcc)] = vm_name
            else:
                oc = _ORIENT_STR_TO_CODE.get(parsed_key[1], 0)
                if oc:
                    orient_vm[(fl_i, tl_i, oc)] = vm_name
        else:
            fl_i, tl_i = parsed_key
            if tl_i != fl_i + 1:
                continue
            vm_name = via_masters[vm_idx] if 0 <= vm_idx < len(via_masters) else f"VIA_{fl_i}_{tl_i}"
            bare_vm[(fl_i, tl_i)] = vm_name
    return (*base_meta, remap, bare_vm, orient_vm, width_vm)


def prepare_rust_chunk_payload(is_framed: bool, payload: bytes) -> tuple[bytes, bool]:
    """Ensure chunk bytes are either raw NETC body or raw/zlib/lzma framed bytes accepted by Rust."""
    if not is_framed:
        return payload, False
    if len(payload) >= NET_ROUTE_PACK_HEADER_SIZE and payload[10] in (
        NET_ROUTE_CODEC_RAW,
        NET_ROUTE_CODEC_ZLIB,
        NET_ROUTE_CODEC_LZMA,
    ):
        return payload, True
    return decompress_net_route_chunk_raw(payload), False


def select_chunks_for_nets(index: NetRoutePackIndex, net_names: Iterable[str]) -> list[NetRouteChunkRef]:
    """Select ONLY chunks that can contain any of `net_names` (binary search for name-order, Bloom+range for spatial)."""
    chunks = index.chunks
    if not chunks:
        return []
    targets = [(nm, nm.encode("utf-8"), tuple(p.encode("utf-8") for p in _extract_hier_prefixes(nm))) for nm in net_names if nm]
    if not targets:
        return []
    n_bits_list, p_bits_list, first_keys, last_keys = _get_index_chunk_blooms(index)
    if index.chunk_order != "spatial":
        picked: set[int] = set()
        for _, nb, _ in targets:
            idx = bisect_left(last_keys, nb)
            if idx < len(chunks) and first_keys[idx] <= nb <= last_keys[idx]:
                picked.add(idx)
        return [chunks[i] for i in sorted(picked)]

    out: list[NetRouteChunkRef] = []
    for ci, ck in enumerate(chunks):
        f_b = first_keys[ci]
        l_b = last_keys[ci]
        n_bits = n_bits_list[ci]
        p_bits = p_bits_list[ci]
        matched = False
        for _, nb, pfxs in targets:
            if nb < f_b or nb > l_b:
                continue
            if n_bits is not None and not _bloom_may_contain_net(n_bits, nb):
                continue
            if pfxs and p_bits is not None:
                if not all(_bloom_may_contain_prefix(p_bits, pb) for pb in pfxs):
                    continue
            matched = True
            break
        if matched:
            out.append(ck)
    return out


def select_chunks_for_prefix(index: NetRoutePackIndex, prefix: str) -> list[NetRouteChunkRef]:
    """Return ONLY chunks that can contain nets starting with `prefix` (0% false negative)."""
    chunks = index.chunks
    if not chunks or not prefix:
        return list(chunks)
    p_b = prefix.encode("utf-8")
    hi_b = p_b + b"\xff\xff\xff\xff"
    _, p_bits_list, first_keys, last_keys = _get_index_chunk_blooms(index)
    if index.chunk_order != "spatial":
        lo_idx = bisect_left(last_keys, p_b)
        hi_idx = bisect_right(first_keys, hi_b)
        return chunks[lo_idx:hi_idx]

    req_pfxs = tuple(p.encode("utf-8") for p in _extract_hier_prefixes(prefix))
    out: list[NetRouteChunkRef] = []
    for ci, ck in enumerate(chunks):
        if last_keys[ci] < p_b or first_keys[ci] > hi_b:
            continue
        p_bits = p_bits_list[ci]
        if req_pfxs and p_bits is not None:
            if not all(_bloom_may_contain_prefix(p_bits, pb) for pb in req_pfxs):
                continue
        out.append(ck)
    return out


_RS_SPATIAL_CACHE: OrderedDict[
    str,
    list[tuple[NetRouteChunkRef, float, float, float, float, int, int | None, int | None, bool, float, float]],
] = OrderedDict()
_RS_SPATIAL_LOCK = threading.Lock()


def _get_index_spatial_entries(
    index: NetRoutePackIndex,
) -> list[tuple[NetRouteChunkRef, float, float, float, float, int, int | None, int | None, bool, float, float]]:
    """Cache pre-parsed integer tile masks & chunk AABBs per `pack_id`."""
    ck = index.pack_id
    n_chunks = len(index.chunks)
    with _RS_SPATIAL_LOCK:
        cached = _RS_SPATIAL_CACHE.get(ck)
        if cached is not None and len(cached) == n_chunks:
            _RS_SPATIAL_CACHE.move_to_end(ck)
            return cached
    entries: list[
        tuple[NetRouteChunkRef, float, float, float, float, int, int | None, int | None, bool, float, float]
    ] = []
    for c in index.chunks:
        cx0, cy0, cx1, cy1 = c.bbox_um
        tm16: int | None = None
        tm8: int | None = None
        if c.tile_mask_16_hex:
            try:
                tm16 = int(c.tile_mask_16_hex, 16)
            except ValueError:
                tm16 = None
        elif c.tile_mask_hex:
            try:
                tm8 = int(c.tile_mask_hex, 16)
            except ValueError:
                tm8 = None
        entries.append(
            (
                c,
                cx0,
                cy0,
                cx1,
                cy1,
                c.layer_mask,
                tm16,
                tm8,
                c.spatial_bucket == _SPATIAL_GLOBAL_BUCKET,
                (cx0 + cx1) * 0.5,
                (cy0 + cy1) * 0.5,
            )
        )
    with _RS_SPATIAL_LOCK:
        _RS_SPATIAL_CACHE[ck] = entries
        _RS_SPATIAL_CACHE.move_to_end(ck)
        while len(_RS_SPATIAL_CACHE) > 32:
            _RS_SPATIAL_CACHE.popitem(last=False)
    return entries


def select_chunks_for_bbox(
    index: NetRoutePackIndex,
    bbox_um: tuple[float, float, float, float],
    *,
    layer_indices: set[int] | None = None,
) -> list[NetRouteChunkRef]:
    """Return ONLY chunks whose bounding box, spatial tile mask, and layer mask overlap the viewport."""
    bx0, by0, bx1, by1 = bbox_um
    lmask = 0
    if layer_indices is not None:
        for li in layer_indices:
            lmask |= 1 << li
    q_tile_mask_8 = _bbox_tile_mask(index.die_bbox_um, bbox_um)
    q_tile_mask_16 = _bbox_tile_mask_16(index.die_bbox_um, bbox_um)
    vcx = (bx0 + bx1) * 0.5
    vcy = (by0 + by1) * 0.5
    local_scored: list[tuple[float, int, NetRouteChunkRef]] = []
    global_out: list[NetRouteChunkRef] = []
    for ck, cx0, cy0, cx1, cy1, c_lmask, tm16, tm8, is_global, mx, my in _get_index_spatial_entries(index):
        if layer_indices is not None and (c_lmask & lmask) == 0:
            continue
        if cx1 < bx0 or cx0 > bx1 or cy1 < by0 or cy0 > by1:
            continue
        if tm16 is not None:
            if (tm16 & q_tile_mask_16) == 0:
                continue
        elif tm8 is not None:
            if (tm8 & q_tile_mask_8) == 0:
                continue
        if is_global:
            global_out.append(ck)
        else:
            dx = mx - vcx
            dy = my - vcy
            local_scored.append((dx * dx + dy * dy, ck.chunk_no, ck))
    if len(local_scored) > 1:
        local_scored.sort(key=lambda it: (it[0], it[1]))
    return [it[2] for it in local_scored] + global_out


def diff_net_route_indices(
    index_a: NetRoutePackIndex,
    index_b: NetRoutePackIndex,
) -> tuple[list[str], list[NetRouteChunkRef], list[NetRouteChunkRef]]:
    """Compare two versions' manifests by SHA-256 in O(C) without reading unchanged chunks from storage."""
    set_a = {c.sha256 for c in index_a.chunks}
    set_b = {c.sha256 for c in index_b.chunks}
    unchanged = sorted(set_a & set_b)
    only_a = [c for c in index_a.chunks if c.sha256 not in set_b]
    only_b = [c for c in index_b.chunks if c.sha256 not in set_a]
    return unchanged, only_a, only_b
