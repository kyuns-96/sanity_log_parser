"""`DATIM1` v1 lossless columnar binary pack codec for Timing Endpoints & Path Traces.

Designed specifically so OA server CPU/RAM is near-zero:
- VWP CLI (or ingest) encodes endpoints + Top-N detailed path traces into `DATIM1` using RFC 1952 gzip.
- PostgreSQL stores the compact binary in `di_design_artifact` (`artifact_kind='timing_map'`, STORAGE EXTERNAL).
- OA server streams the raw binary straight to the browser without decompressing.
- The user browser decodes `DATIM1` natively via `DecompressionStream('gzip')` in milliseconds.
"""
from __future__ import annotations

import gzip
import json
import struct
import zlib
from typing import Any, Sequence

from common.area_power.errors import DomainError
from common.timing.models import TimingEndpointRow, TimingPathStage, TimingPathTrace

DATIM_MAGIC = b"DATIM1\x00\x01"
DATIM_HEADER = struct.Struct("<8sBBHI")  # magic(8), kind(1), codec(1), flags(2), uncompressed_len(4)
DATIM_HEADER_SIZE = DATIM_HEADER.size

DATIM_KIND_ENDPOINTS = 1
DATIM_KIND_TRACES = 2
DATIM_KIND_BUNDLE = 3

DATIM_CODEC_GZIP = 1  # RFC 1952 gzip -> browser native DecompressionStream('gzip')
MAX_DATIM_UNCOMPRESSED = 64 * 1024 * 1024
MAX_DATIM_COMPRESSED = 16 * 1024 * 1024


def is_datim_pack(data: bytes) -> bool:
    return len(data) >= DATIM_HEADER_SIZE and data[:8] == DATIM_MAGIC


def _w_uvar(buf: bytearray, val: int) -> None:
    if val < 0:
        raise ValueError("uvarint requires non-negative integer")
    while val >= 0x80:
        buf.append((val & 0x7F) | 0x80)
        val >>= 7
    buf.append(val)


def _r_uvar(view: memoryview, pos: int) -> tuple[int, int]:
    shift = 0
    val = 0
    n = len(view)
    while pos < n:
        b = view[pos]
        pos += 1
        val |= (b & 0x7F) << shift
        if b < 0x80:
            return val, pos
        shift += 7
        if shift > 63:
            raise DomainError("Corrupt DATIM1 varint.", code="invalid_timing_pack", status_code=422)
    raise DomainError("Truncated DATIM1 varint.", code="invalid_timing_pack", status_code=422)


def _zz_enc(v: int) -> int:
    return (v << 1) if v >= 0 else ((-v) << 1) - 1


def _zz_dec(v: int) -> int:
    return (v >> 1) if (v & 1) == 0 else -((v >> 1) + 1)


def _w_bytes(buf: bytearray, payload: bytes) -> None:
    _w_uvar(buf, len(payload))
    buf.extend(payload)


def _r_bytes(view: memoryview, pos: int) -> tuple[bytes, int]:
    length, pos = _r_uvar(view, pos)
    end = pos + length
    if end > len(view):
        raise DomainError("Truncated DATIM1 byte slice.", code="invalid_timing_pack", status_code=422)
    return bytes(view[pos:end]), end


def _encode_front_coded(strings: Sequence[str]) -> bytes:
    out = bytearray()
    prev = b""
    for s in strings:
        raw = s.encode("utf-8")
        limit = min(len(prev), len(raw))
        lcp = 0
        while lcp < limit and prev[lcp] == raw[lcp]:
            lcp += 1
        suffix = raw[lcp:]
        _w_uvar(out, lcp)
        _w_uvar(out, len(suffix))
        out.extend(suffix)
        prev = raw
    return bytes(out)


def _decode_front_coded(data: bytes, count: int) -> list[str]:
    view = memoryview(data)
    pos = 0
    prev = b""
    out: list[str] = []
    for _ in range(count):
        lcp, pos = _r_uvar(view, pos)
        slen, pos = _r_uvar(view, pos)
        end = pos + slen
        if lcp > len(prev) or end > len(view):
            raise DomainError("Corrupt DATIM1 front-coded string column.", code="invalid_timing_pack", status_code=422)
        cur = prev[:lcp] + bytes(view[pos:end])
        pos = end
        prev = cur
        try:
            out.append(cur.decode("utf-8"))
        except UnicodeDecodeError as exc:
            raise DomainError("Invalid UTF-8 inside DATIM1 string column.", code="invalid_timing_pack", status_code=422) from exc
    if pos != len(view):
        raise DomainError("Trailing bytes in DATIM1 front-coded column.", code="invalid_timing_pack", status_code=422)
    return out


def _w_uvar_col(buf: bytearray, vals: Sequence[int]) -> None:
    col = bytearray()
    for v in vals:
        _w_uvar(col, v)
    _w_bytes(buf, bytes(col))


def _r_uvar_col(view: memoryview, pos: int, count: int) -> tuple[list[int], int]:
    raw, pos = _r_bytes(view, pos)
    cv = memoryview(raw)
    cp = 0
    out: list[int] = []
    for _ in range(count):
        v, cp = _r_uvar(cv, cp)
        out.append(v)
    if cp != len(cv):
        raise DomainError("Trailing bytes in DATIM1 uvar column.", code="invalid_timing_pack", status_code=422)
    return out, pos


def _w_svar_col(buf: bytearray, vals: Sequence[int], *, delta: bool = False) -> None:
    col = bytearray()
    prev = 0
    for v in vals:
        if delta:
            _w_uvar(col, _zz_enc(v - prev))
            prev = v
        else:
            _w_uvar(col, _zz_enc(v))
    _w_bytes(buf, bytes(col))


def _r_svar_col(view: memoryview, pos: int, count: int, *, delta: bool = False) -> tuple[list[int], int]:
    raw, pos = _r_bytes(view, pos)
    cv = memoryview(raw)
    cp = 0
    out: list[int] = []
    prev = 0
    for _ in range(count):
        z, cp = _r_uvar(cv, cp)
        v = _zz_dec(z)
        if delta:
            v = prev + v
            prev = v
        out.append(v)
    if cp != len(cv):
        raise DomainError("Trailing bytes in DATIM1 svar column.", code="invalid_timing_pack", status_code=422)
    return out, pos


def _ps_to_i(v: float) -> int:
    # Store 0.1 ps fixed-point integers (exact for 1 ps / 0.001 ns STA precision)
    return int(round(v * 10.0))


def _i_to_ps(v: int) -> float:
    return round(v / 10.0, 1)


def _ff_to_i(v: float) -> int:
    return max(0, int(round(v * 10.0)))


def _i_to_ff(v: int) -> float:
    return round(v / 10.0, 1)


def _um_to_nm(v: float) -> int:
    return int(round(v * 1000.0))


def _nm_to_um(v: int) -> float:
    return round(v / 1000.0, 3)


def encode_timing_pack(
    endpoints: Sequence[TimingEndpointRow | dict[str, Any]],
    traces: Sequence[TimingPathTrace | dict[str, Any]] = (),
    *,
    compresslevel: int = 6,
) -> bytes:
    """Encode Timing endpoints and optional Top-N detailed path traces into a `DATIM1` v1 gzip pack."""
    ep_models = [e if isinstance(e, TimingEndpointRow) else TimingEndpointRow.model_validate(e) for e in endpoints]
    tr_models = [t if isinstance(t, TimingPathTrace) else TimingPathTrace.model_validate(t) for t in traces]

    # Sort endpoints by (slack_ps asc, scenario, endpoint) so worst paths come first & delta-coding is tight.
    orig_order = list(range(len(ep_models)))
    sorted_pairs = sorted(
        zip(orig_order, ep_models),
        key=lambda item: (item[1].slack_ps, item[1].scenario, item[1].check_type, item[1].endpoint, item[1].startpoint),
    )
    old_to_new = {old_idx: new_idx for new_idx, (old_idx, _) in enumerate(sorted_pairs)}
    sorted_eps = [ep for _, ep in sorted_pairs]

    # Remap trace endpoint_index to sorted index and build 1-based lookup
    remapped_traces: list[tuple[int, TimingPathTrace]] = []
    ep_to_trace_1based: dict[int, int] = {}
    for tr in tr_models:
        new_ep_idx = old_to_new.get(tr.endpoint_index, 0) if sorted_eps else 0
        remapped_traces.append((new_ep_idx, tr))
        if sorted_eps and new_ep_idx not in ep_to_trace_1based:
            ep_to_trace_1based[new_ep_idx] = len(remapped_traces)

    # Build compact string tables
    def _intern(table: list[str], idx_map: dict[str, int], val: str) -> int:
        hit = idx_map.get(val)
        if hit is not None:
            return hit
        nid = len(table)
        table.append(val)
        idx_map[val] = nid
        return nid

    scenarios: list[str] = []
    sc_map: dict[str, int] = {}
    check_types: list[str] = []
    ct_map: dict[str, int] = {}
    path_groups: list[str] = []
    pg_map: dict[str, int] = {}
    clocks: list[str] = []
    clk_map: dict[str, int] = {}
    cell_refs: list[str] = []
    ref_map: dict[str, int] = {}

    ep_sc, ep_ct, ep_pg, ep_lclk, ep_cclk = [], [], [], [], []
    ep_slack, ep_arr, ep_req, ep_cdly, ep_ndly = [], [], [], [], []
    ep_skew, ep_unc, ep_crpr, ep_depth, ep_tidx = [], [], [], [], []
    ep_starts, ep_ends = [], []

    for new_i, ep in enumerate(sorted_eps):
        ep_sc.append(_intern(scenarios, sc_map, ep.scenario))
        ep_ct.append(_intern(check_types, ct_map, ep.check_type))
        ep_pg.append(_intern(path_groups, pg_map, ep.path_group))
        ep_lclk.append(_intern(clocks, clk_map, ep.launch_clock) + 1 if ep.launch_clock else 0)
        ep_cclk.append(_intern(clocks, clk_map, ep.capture_clock) + 1 if ep.capture_clock else 0)
        ep_starts.append(ep.startpoint)
        ep_ends.append(ep.endpoint)
        ep_slack.append(_ps_to_i(ep.slack_ps))
        ep_arr.append(_ps_to_i(ep.arrival_ps))
        ep_req.append(_ps_to_i(ep.required_ps))
        ep_cdly.append(_ps_to_i(ep.cell_delay_ps))
        ep_ndly.append(_ps_to_i(ep.net_delay_ps))
        ep_skew.append(_ps_to_i(ep.skew_ps))
        ep_unc.append(_ps_to_i(ep.uncertainty_ps))
        ep_crpr.append(_ps_to_i(ep.crpr_ps))
        ep_depth.append(int(ep.logic_depth))
        ep_tidx.append(ep_to_trace_1based.get(new_i, 0))

    tr_counts: list[int] = []
    tr_ep_indices: list[int] = []
    st_pins: list[str] = []
    st_refs: list[int] = []
    st_flags = bytearray()
    st_cdly: list[int] = []
    st_ndly: list[int] = []
    st_arr: list[int] = []
    st_tran: list[int] = []
    st_cap: list[int] = []
    st_fo: list[int] = []
    st_xs: list[int] = []
    st_ys: list[int] = []

    for ep_i, tr in remapped_traces:
        tr_ep_indices.append(ep_i)
        tr_counts.append(len(tr.stages))
        for st in tr.stages:
            st_pins.append(st.pin)
            st_refs.append(_intern(cell_refs, ref_map, st.cell_ref) + 1 if st.cell_ref else 0)
            has_xy = st.x_um is not None and st.y_um is not None
            fl = (1 if st.is_clock_path else 0) | (2 if has_xy else 0) | (4 if st.is_rising else 0)
            st_flags.append(fl)
            st_cdly.append(_ps_to_i(st.cell_delay_ps))
            st_ndly.append(_ps_to_i(st.net_delay_ps))
            st_arr.append(_ps_to_i(st.arrival_ps))
            st_tran.append(max(0, _ps_to_i(st.tran_ps)))
            st_cap.append(_ff_to_i(st.cap_ff))
            st_fo.append(int(st.fanout))
            if has_xy:
                assert st.x_um is not None and st.y_um is not None
                st_xs.append(_um_to_nm(st.x_um))
                st_ys.append(_um_to_nm(st.y_um))

    kind = (
        DATIM_KIND_BUNDLE
        if (sorted_eps and remapped_traces)
        else (DATIM_KIND_TRACES if remapped_traces else DATIM_KIND_ENDPOINTS)
    )
    meta = {
        "schema": 1,
        "scenarios": scenarios,
        "check_types": check_types,
        "path_groups": path_groups,
        "clocks": clocks,
        "cell_refs": cell_refs,
        "endpoint_count": len(sorted_eps),
        "trace_count": len(remapped_traces),
        "total_stages": len(st_pins),
        "xy_stage_count": len(st_xs),
    }
    meta_bytes = json.dumps(meta, separators=(",", ":"), ensure_ascii=False).encode("utf-8")

    body = bytearray()
    body.extend(struct.pack("<I", len(meta_bytes)))
    body.extend(meta_bytes)

    if sorted_eps:
        _w_bytes(body, _encode_front_coded(ep_starts))
        _w_bytes(body, _encode_front_coded(ep_ends))
        _w_uvar_col(body, ep_sc)
        _w_uvar_col(body, ep_ct)
        _w_uvar_col(body, ep_pg)
        _w_uvar_col(body, ep_lclk)
        _w_uvar_col(body, ep_cclk)
        _w_svar_col(body, ep_slack, delta=True)
        _w_svar_col(body, ep_arr)
        _w_svar_col(body, ep_req)
        _w_svar_col(body, ep_cdly)
        _w_svar_col(body, ep_ndly)
        _w_svar_col(body, ep_skew)
        _w_svar_col(body, ep_unc)
        _w_svar_col(body, ep_crpr)
        _w_uvar_col(body, ep_depth)
        _w_uvar_col(body, ep_tidx)

    if remapped_traces:
        _w_uvar_col(body, tr_ep_indices)
        _w_uvar_col(body, tr_counts)
        _w_bytes(body, _encode_front_coded(st_pins))
        _w_uvar_col(body, st_refs)
        _w_bytes(body, bytes(st_flags))
        _w_svar_col(body, st_cdly)
        _w_svar_col(body, st_ndly)
        _w_svar_col(body, st_arr)
        _w_uvar_col(body, st_tran)
        _w_uvar_col(body, st_cap)
        _w_uvar_col(body, st_fo)
        if st_xs:
            _w_svar_col(body, st_xs, delta=True)
            _w_svar_col(body, st_ys, delta=True)

    raw_body = bytes(body)
    if len(raw_body) > MAX_DATIM_UNCOMPRESSED:
        raise DomainError("Uncompressed DATIM1 pack exceeds 64 MiB limit.", code="timing_pack_too_large", status_code=413)
    gz_body = gzip.compress(raw_body, compresslevel=compresslevel, mtime=0)
    framed = DATIM_HEADER.pack(DATIM_MAGIC, kind, DATIM_CODEC_GZIP, 0, len(raw_body)) + gz_body
    if len(framed) > MAX_DATIM_COMPRESSED:
        raise DomainError("Compressed DATIM1 pack exceeds 16 MiB artifact limit.", code="timing_pack_too_large", status_code=413)
    return framed


def unpack_timing_pack_header(data: bytes) -> dict[str, Any]:
    """Validate `DATIM1` header + compressed integrity and return pack metadata summary."""
    if not is_datim_pack(data):
        raise DomainError("Invalid DATIM1 binary header.", code="invalid_timing_pack", status_code=422)
    _, kind, codec, flags, declared_len = DATIM_HEADER.unpack_from(data, 0)
    if kind not in (DATIM_KIND_ENDPOINTS, DATIM_KIND_TRACES, DATIM_KIND_BUNDLE):
        raise DomainError("Unsupported DATIM1 pack kind.", code="invalid_timing_pack", status_code=422)
    if codec != DATIM_CODEC_GZIP or flags != 0:
        raise DomainError("Unsupported DATIM1 codec or flags.", code="invalid_timing_pack", status_code=422)
    if declared_len <= 4 or declared_len > MAX_DATIM_UNCOMPRESSED:
        raise DomainError("Invalid DATIM1 declared uncompressed size.", code="invalid_timing_pack", status_code=422)

    try:
        dec = zlib.decompressobj(16 + zlib.MAX_WBITS)
        raw_body = dec.decompress(data[DATIM_HEADER_SIZE:], declared_len + 1)
        tail = dec.flush(1)
        if tail:
            raw_body += tail
        if len(raw_body) != declared_len or not dec.eof or dec.unused_data or dec.unconsumed_tail:
            raise DomainError("Corrupt or oversized DATIM1 gzip stream.", code="invalid_timing_pack", status_code=422)
    except DomainError:
        raise
    except zlib.error as exc:
        raise DomainError("Corrupt DATIM1 gzip stream.", code="invalid_timing_pack", status_code=422) from exc

    meta_len = struct.unpack_from("<I", raw_body, 0)[0]
    if 4 + meta_len > len(raw_body):
        raise DomainError("Truncated DATIM1 metadata header.", code="invalid_timing_pack", status_code=422)
    try:
        meta = json.loads(raw_body[4 : 4 + meta_len].decode("utf-8"))
    except (ValueError, UnicodeDecodeError) as exc:
        raise DomainError("Corrupt DATIM1 metadata JSON.", code="invalid_timing_pack", status_code=422) from exc
    if not isinstance(meta, dict) or meta.get("schema") != 1:
        raise DomainError("Unsupported DATIM1 schema version.", code="invalid_timing_pack", status_code=422)
    return {"kind": kind, "uncompressed_bytes": declared_len, "compressed_bytes": len(data), "meta": meta, "_raw_body": raw_body, "_body_offset": 4 + meta_len}


def decode_timing_pack(data: bytes) -> dict[str, Any]:
    """Decode a `DATIM1` v1 binary pack into exact `endpoints` and `traces` Python dicts."""
    info = unpack_timing_pack_header(data)
    meta = info["meta"]
    view = memoryview(info["_raw_body"])
    pos = info["_body_offset"]

    scenarios: list[str] = meta["scenarios"]
    check_types: list[str] = meta["check_types"]
    path_groups: list[str] = meta["path_groups"]
    clocks: list[str] = meta["clocks"]
    cell_refs: list[str] = meta["cell_refs"]
    ep_count = int(meta["endpoint_count"])
    tr_count = int(meta["trace_count"])
    total_stages = int(meta["total_stages"])
    xy_count = int(meta["xy_stage_count"])

    endpoints: list[dict[str, Any]] = []
    if ep_count > 0:
        starts_b, pos = _r_bytes(view, pos)
        ends_b, pos = _r_bytes(view, pos)
        ep_starts = _decode_front_coded(starts_b, ep_count)
        ep_ends = _decode_front_coded(ends_b, ep_count)
        ep_sc, pos = _r_uvar_col(view, pos, ep_count)
        ep_ct, pos = _r_uvar_col(view, pos, ep_count)
        ep_pg, pos = _r_uvar_col(view, pos, ep_count)
        ep_lclk, pos = _r_uvar_col(view, pos, ep_count)
        ep_cclk, pos = _r_uvar_col(view, pos, ep_count)
        ep_slack, pos = _r_svar_col(view, pos, ep_count, delta=True)
        ep_arr, pos = _r_svar_col(view, pos, ep_count)
        ep_req, pos = _r_svar_col(view, pos, ep_count)
        ep_cdly, pos = _r_svar_col(view, pos, ep_count)
        ep_ndly, pos = _r_svar_col(view, pos, ep_count)
        ep_skew, pos = _r_svar_col(view, pos, ep_count)
        ep_unc, pos = _r_svar_col(view, pos, ep_count)
        ep_crpr, pos = _r_svar_col(view, pos, ep_count)
        ep_depth, pos = _r_uvar_col(view, pos, ep_count)
        ep_tidx, pos = _r_uvar_col(view, pos, ep_count)
        for i in range(ep_count):
            endpoints.append({
                "scenario": scenarios[ep_sc[i]],
                "check_type": check_types[ep_ct[i]],
                "path_group": path_groups[ep_pg[i]],
                "startpoint": ep_starts[i],
                "endpoint": ep_ends[i],
                "launch_clock": clocks[ep_lclk[i] - 1] if ep_lclk[i] > 0 else "",
                "capture_clock": clocks[ep_cclk[i] - 1] if ep_cclk[i] > 0 else "",
                "slack_ps": _i_to_ps(ep_slack[i]),
                "arrival_ps": _i_to_ps(ep_arr[i]),
                "required_ps": _i_to_ps(ep_req[i]),
                "cell_delay_ps": _i_to_ps(ep_cdly[i]),
                "net_delay_ps": _i_to_ps(ep_ndly[i]),
                "skew_ps": _i_to_ps(ep_skew[i]),
                "uncertainty_ps": _i_to_ps(ep_unc[i]),
                "crpr_ps": _i_to_ps(ep_crpr[i]),
                "logic_depth": ep_depth[i],
                "trace_index": ep_tidx[i] - 1 if ep_tidx[i] > 0 else None,
            })

    traces: list[dict[str, Any]] = []
    if tr_count > 0:
        tr_ep_idx, pos = _r_uvar_col(view, pos, tr_count)
        tr_counts, pos = _r_uvar_col(view, pos, tr_count)
        pins_b, pos = _r_bytes(view, pos)
        st_pins = _decode_front_coded(pins_b, total_stages)
        st_refs, pos = _r_uvar_col(view, pos, total_stages)
        flags_b, pos = _r_bytes(view, pos)
        if len(flags_b) != total_stages:
            raise DomainError("Corrupt DATIM1 stage flags length.", code="invalid_timing_pack", status_code=422)
        st_cdly, pos = _r_svar_col(view, pos, total_stages)
        st_ndly, pos = _r_svar_col(view, pos, total_stages)
        st_arr, pos = _r_svar_col(view, pos, total_stages)
        st_tran, pos = _r_uvar_col(view, pos, total_stages)
        st_cap, pos = _r_uvar_col(view, pos, total_stages)
        st_fo, pos = _r_uvar_col(view, pos, total_stages)
        st_xs: list[int] = []
        st_ys: list[int] = []
        if xy_count > 0:
            st_xs, pos = _r_svar_col(view, pos, xy_count, delta=True)
            st_ys, pos = _r_svar_col(view, pos, xy_count, delta=True)
        si = 0
        xyi = 0
        for ti in range(tr_count):
            cnt = tr_counts[ti]
            stages: list[dict[str, Any]] = []
            for _ in range(cnt):
                fl = flags_b[si]
                has_xy = bool(fl & 2)
                x_um = _nm_to_um(st_xs[xyi]) if has_xy else None
                y_um = _nm_to_um(st_ys[xyi]) if has_xy else None
                if has_xy:
                    xyi += 1
                stages.append({
                    "pin": st_pins[si],
                    "cell_ref": cell_refs[st_refs[si] - 1] if st_refs[si] > 0 else "",
                    "cell_delay_ps": _i_to_ps(st_cdly[si]),
                    "net_delay_ps": _i_to_ps(st_ndly[si]),
                    "arrival_ps": _i_to_ps(st_arr[si]),
                    "tran_ps": _i_to_ps(st_tran[si]),
                    "cap_ff": _i_to_ff(st_cap[si]),
                    "fanout": st_fo[si],
                    "is_clock_path": bool(fl & 1),
                    "is_rising": bool(fl & 4),
                    "x_um": x_um,
                    "y_um": y_um,
                })
                si += 1
            traces.append({"endpoint_index": tr_ep_idx[ti], "stages": stages})

    if pos != len(view):
        raise DomainError("Trailing bytes in DATIM1 body.", code="invalid_timing_pack", status_code=422)
    return {
        "meta": meta,
        "endpoints": endpoints,
        "traces": traces,
    }
