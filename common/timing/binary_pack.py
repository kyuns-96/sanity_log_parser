"""`DATIM1` v1 lossless columnar binary pack codec for Timing Endpoints & Path Traces.

Designed specifically so OA server CPU/RAM is near-zero:
- VWP CLI (or ingest) encodes endpoints + Top-N detailed path traces into `DATIM1` using RFC 1952 gzip.
- PostgreSQL stores the compact binary in `di_design_artifact` (`artifact_kind='timing_map'`, STORAGE EXTERNAL).
- OA server streams the raw binary straight to the browser without decompressing.
- The user browser decodes `DATIM1` natively via `DecompressionStream('gzip')` in milliseconds.
"""
from __future__ import annotations

from dataclasses import dataclass
import gzip
from hashlib import sha256
import json
import os
import struct
import zlib
from typing import Any, Sequence

from common.area_power.errors import DomainError
from common.binary_codec import encode_front_coded, write_bytes, write_uvar, zz_enc
from common.floorplan._pack_common import compress_gzip_deterministic, should_cut_cdc_masked
from common.floorplan._rust_accel import get_rust_accel
from common.timing.models import TimingEndpointRow, TimingPathTrace

DATIM_MAGIC = b"DATIM1\x00\x01"
DATIM2_MAGIC = b"DATIM2\x00\x01"
DATIM_HEADER = struct.Struct("<8sBBHI")  # magic(8), kind(1), codec(1), flags(2), uncompressed_len(4)
DATIM_HEADER_SIZE = DATIM_HEADER.size

DATIM_KIND_ENDPOINTS = 1
DATIM_KIND_TRACES = 2
DATIM_KIND_BUNDLE = 3
DATIM_KIND_MANIFEST = 4

DATIM_CODEC_GZIP = 1  # RFC 1952 gzip -> browser native DecompressionStream('gzip')
MAX_DATIM_UNCOMPRESSED = 64 * 1024 * 1024
MAX_DATIM_COMPRESSED = 16 * 1024 * 1024
MAX_DATIM2_PARTS = 2_048


@dataclass(frozen=True, slots=True)
class BuiltTimingPackV2:
    """Content-Defined Chunked (`DATIM2` v2) Timing Pack with self-contained `DATIM1` CAS parts."""

    manifest_bytes: bytes
    manifest_sha256: str
    manifest: dict[str, Any]
    # list of (part_no, datim1_chunk_bytes, sha256_hex)
    parts: list[tuple[int, bytes, str]]

    @property
    def total_bytes(self) -> int:
        return len(self.manifest_bytes) + sum(len(pb) for _, pb, _ in self.parts)


def is_datim_pack(data: bytes) -> bool:
    return len(data) >= DATIM_HEADER_SIZE and data[:8] == DATIM_MAGIC


def is_datim2_manifest(data: bytes) -> bool:
    return len(data) >= DATIM_HEADER_SIZE and data[:8] == DATIM2_MAGIC


def _ep_to_rs_tuple(ep: TimingEndpointRow) -> tuple[Any, ...]:
    return (
        ep.scenario,
        ep.check_type,
        ep.path_group,
        ep.startpoint,
        ep.endpoint,
        ep.launch_clock,
        ep.capture_clock,
        float(ep.slack_ps),
        float(ep.arrival_ps),
        float(ep.required_ps),
        float(ep.cell_delay_ps),
        float(ep.net_delay_ps),
        float(ep.skew_ps),
        float(ep.uncertainty_ps),
        float(ep.crpr_ps),
        int(ep.logic_depth),
    )


def _tr_to_rs_tuple(tr: TimingPathTrace) -> tuple[int, list[tuple[Any, ...]]]:
    return (
        int(tr.endpoint_index),
        [
            (
                st.pin,
                st.cell_ref,
                float(st.cell_delay_ps),
                float(st.net_delay_ps),
                float(st.arrival_ps),
                float(st.tran_ps),
                float(st.cap_ff),
                int(st.fanout),
                bool(st.is_clock_path),
                bool(st.is_rising),
                float(st.x_um) if st.x_um is not None else None,
                float(st.y_um) if st.y_um is not None else None,
                bool(st.is_capture_clock),
                bool(st.is_common_point),
            )
            for st in tr.stages
        ],
    )


def _w_uvar_col(buf: bytearray, vals: Sequence[int]) -> None:
    col = bytearray()
    for v in vals:
        write_uvar(col, v)
    write_bytes(buf, bytes(col))


def _w_svar_col(buf: bytearray, vals: Sequence[int], *, delta: bool = False) -> None:
    col = bytearray()
    prev = 0
    for v in vals:
        if delta:
            write_uvar(col, zz_enc(v - prev))
            prev = v
        else:
            write_uvar(col, zz_enc(v))
    write_bytes(buf, bytes(col))


def _ps_to_i(v: float) -> int:
    # Store 0.1 ps fixed-point integers (exact for 1 ps / 0.001 ns STA precision)
    return int(round(v * 10.0))


def _ff_to_i(v: float) -> int:
    return max(0, int(round(v * 10.0)))


def _um_to_nm(v: float) -> int:
    return int(round(v * 1000.0))


def encode_timing_pack(
    endpoints: Sequence[TimingEndpointRow | dict[str, Any]],
    traces: Sequence[TimingPathTrace | dict[str, Any]] = (),
    *,
    compresslevel: int = 6,
    _presorted: bool = False,
) -> bytes:
    """Encode Timing endpoints and optional Top-N detailed path traces into a `DATIM1` v1 gzip pack."""
    ep_models = [e if isinstance(e, TimingEndpointRow) else TimingEndpointRow.model_validate(e) for e in endpoints]
    tr_models = [t if isinstance(t, TimingPathTrace) else TimingPathTrace.model_validate(t) for t in traces]

    rs_mod = get_rust_accel()
    if not _presorted and rs_mod is not None and hasattr(rs_mod, "encode_timing_pack_v1_rs"):
        try:
            framed = bytes(
                rs_mod.encode_timing_pack_v1_rs(
                    [_ep_to_rs_tuple(e) for e in ep_models],
                    [_tr_to_rs_tuple(t) for t in tr_models],
                    int(compresslevel),
                )
            )
        except ValueError as exc:
            msg = str(exc)
            if "64 mib" in msg.lower() or "too large" in msg.lower():
                raise DomainError(msg, code="timing_pack_too_large", status_code=413) from exc
            raise DomainError(msg, code="invalid_timing_input", status_code=422) from exc
        if len(framed) > MAX_DATIM_COMPRESSED:
            raise DomainError("Compressed DATIM1 pack exceeds 16 MiB artifact limit.", code="timing_pack_too_large", status_code=413)
        return framed

    # Sort endpoints by (slack_ps asc, scenario, endpoint) for v1 standalone packs;
    # v2 CDC subpacks preserve canonical `(endpoint, startpoint)` order to match Rust `build_timing_pack_v2_cdc_rs`.
    if _presorted:
        old_to_new = {i: i for i in range(len(ep_models))}
        sorted_eps = ep_models
    else:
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
            fl = (
                (1 if st.is_clock_path else 0)
                | (2 if has_xy else 0)
                | (4 if st.is_rising else 0)
                | (8 if st.is_capture_clock else 0)
                | (16 if st.is_common_point else 0)
            )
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
        write_bytes(body, encode_front_coded(ep_starts))
        write_bytes(body, encode_front_coded(ep_ends))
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
        write_bytes(body, encode_front_coded(st_pins))
        _w_uvar_col(body, st_refs)
        write_bytes(body, bytes(st_flags))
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
    gz_body = compress_gzip_deterministic(raw_body, compresslevel)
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


def encode_timing_pack_v2(
    endpoints: Sequence[TimingEndpointRow | dict[str, Any]],
    traces: Sequence[TimingPathTrace | dict[str, Any]] = (),
    *,
    compresslevel: int = 6,
    workers: int | None = None,
    include_envelope: bool = True,
) -> BuiltTimingPackV2:
    """Encode Timing endpoints + traces into ECO-deduplicating `DATIM2` manifest + self-contained `DATIM1` CDC CAS parts.

    Endpoints are isolated by `(scenario, check_type, path_group)`, sorted canonically by `(endpoint, startpoint)`,
    and cut at deterministic `blake2b(endpoint)` CDC boundaries so untouched scenarios, path groups, and endpoint
    ranges preserve 100% identical SHA-256 across ECO revisions.
    When `include_envelope=True` and `>= 2` scenarios exist, also emits compact `__ALL_WORST__` cross-scenario
    envelope part(s) marked `is_envelope=True` in the manifest for instant <100ms 50-scenario browser loading.
    """
    ep_models = [e if isinstance(e, TimingEndpointRow) else TimingEndpointRow.model_validate(e) for e in endpoints]
    tr_models = [t if isinstance(t, TimingPathTrace) else TimingPathTrace.model_validate(t) for t in traces]

    chunk_records: list[tuple[bytes, str, int, int, int, str, str, str]] = []
    if not ep_models and tr_models:
        # Rare trace-only fallback: emit 1 self-contained DATIM1 chunk
        cbytes = encode_timing_pack([], tr_models, compresslevel=compresslevel)
        hinfo = unpack_timing_pack_header(cbytes)
        chunk_records.append(
            (cbytes, sha256(cbytes).hexdigest(), int(hinfo["uncompressed_bytes"]), 0, len(tr_models), "default", "setup", "ALL")
        )
    elif ep_models:
        rs_mod = get_rust_accel()
        if rs_mod is not None and hasattr(rs_mod, "build_timing_pack_v2_cdc_rs"):
            eff_workers = min(workers or (os.cpu_count() or 4), 16)
            rs_eps = [_ep_to_rs_tuple(e) for e in ep_models]
            rs_trs = [_tr_to_rs_tuple(t) for t in tr_models]
            try:
                rs_chunks = rs_mod.build_timing_pack_v2_cdc_rs(
                    rs_eps,
                    rs_trs,
                    int(compresslevel),
                    eff_workers,
                    bool(include_envelope),
                )
            except TypeError:
                rs_chunks = rs_mod.build_timing_pack_v2_cdc_rs(
                    rs_eps,
                    rs_trs,
                    int(compresslevel),
                    eff_workers,
                )
            for cbytes, csha, rlen, ep_cnt, tr_cnt, sc, ct, pg in rs_chunks:
                chunk_records.append(
                    (bytes(cbytes), str(csha), int(rlen), int(ep_cnt), int(tr_cnt), str(sc), str(ct), str(pg))
                )
        else:
            # Pure-Python deterministic CDC fallback matching Rust `timing_rs.rs`
            trace_by_ep: dict[int, list[TimingPathTrace]] = {}
            for tr in tr_models:
                trace_by_ep.setdefault(tr.endpoint_index, []).append(tr)
            groups: dict[tuple[str, str, str], list[int]] = {}
            for idx, ep in enumerate(ep_models):
                groups.setdefault((ep.scenario, ep.check_type, ep.path_group), []).append(idx)

            _MIN_RAW = 24 * 1024
            _TGT_RAW = 96 * 1024
            _MAX_RAW = 256 * 1024

            for gk in sorted(groups.keys()):
                idxs = sorted(groups[gk], key=lambda i: (ep_models[i].endpoint, ep_models[i].startpoint))
                cur: list[int] = []
                cur_est = 0
                plans: list[list[int]] = []
                for ei in idxs:
                    ep = ep_models[ei]
                    tr_est = sum(len(t.stages) * 48 for t in trace_by_ep.get(ei, ()))
                    est = 48 + len(ep.startpoint) + len(ep.endpoint) + tr_est
                    if cur and (
                        cur_est + est > _MAX_RAW
                        or should_cut_cdc_masked(ep.endpoint.encode("utf-8"), cur_est, _MIN_RAW, _TGT_RAW, _MAX_RAW, 0xFF, 0x3F)
                    ):
                        plans.append(cur)
                        cur = []
                        cur_est = 0
                    cur.append(ei)
                    cur_est += est
                if cur:
                    plans.append(cur)

                for ep_slice in plans:
                    sub_eps = [ep_models[i] for i in ep_slice]
                    sub_trs: list[TimingPathTrace] = []
                    for local_i, orig_i in enumerate(ep_slice):
                        for tr in trace_by_ep.get(orig_i, ()):
                            sub_trs.append(TimingPathTrace.model_construct(endpoint_index=local_i, stages=tr.stages))
                    cbytes = encode_timing_pack(sub_eps, sub_trs, compresslevel=compresslevel, _presorted=True)
                    hinfo = unpack_timing_pack_header(cbytes)
                    chunk_records.append(
                        (
                            cbytes,
                            sha256(cbytes).hexdigest(),
                            int(hinfo["uncompressed_bytes"]),
                            len(sub_eps),
                            len(sub_trs),
                            gk[0],
                            gk[1],
                            gk[2],
                        )
                    )

            # Pure-Python `__ALL_WORST__` cross-scenario worst-slack envelope
            if include_envelope and len({e.scenario for e in ep_models}) >= 2:
                best_by_key: dict[tuple[str, str], int] = {}
                for idx, ep in enumerate(ep_models):
                    k = (ep.check_type, ep.endpoint)
                    prev_i = best_by_key.get(k)
                    if prev_i is None or ep.slack_ps < ep_models[prev_i].slack_ps:
                        best_by_key[k] = idx
                env_by_ct: dict[str, list[int]] = {}
                for (ct, _), idx in best_by_key.items():
                    env_by_ct.setdefault(ct, []).append(idx)
                for ct in sorted(env_by_ct.keys()):
                    idxs = sorted(
                        env_by_ct[ct],
                        key=lambda i: (ep_models[i].slack_ps, ep_models[i].endpoint, ep_models[i].startpoint),
                    )
                    cur = []
                    cur_est = 0
                    env_plans: list[list[int]] = []
                    for ei in idxs:
                        ep = ep_models[ei]
                        tr_est = sum(len(t.stages) * 48 for t in trace_by_ep.get(ei, ()))
                        est = 48 + len(ep.startpoint) + len(ep.endpoint) + tr_est
                        if cur and cur_est + est > _MAX_RAW:
                            env_plans.append(cur)
                            cur = []
                            cur_est = 0
                        cur.append(ei)
                        cur_est += est
                    if cur:
                        env_plans.append(cur)
                    for ep_slice in env_plans:
                        sub_eps = [ep_models[i] for i in ep_slice]
                        sub_trs = []
                        for local_i, orig_i in enumerate(ep_slice):
                            for tr in trace_by_ep.get(orig_i, ()):
                                sub_trs.append(TimingPathTrace.model_construct(endpoint_index=local_i, stages=tr.stages))
                        cbytes = encode_timing_pack(sub_eps, sub_trs, compresslevel=compresslevel, _presorted=True)
                        hinfo = unpack_timing_pack_header(cbytes)
                        chunk_records.append(
                            (
                                cbytes,
                                sha256(cbytes).hexdigest(),
                                int(hinfo["uncompressed_bytes"]),
                                len(sub_eps),
                                len(sub_trs),
                                "__ALL_WORST__",
                                ct,
                                "__ENVELOPE__",
                            )
                        )

    if len(chunk_records) > MAX_DATIM2_PARTS:
        raise DomainError(
            f"DATIM2 timing pack exceeded maximum {MAX_DATIM2_PARTS} chunks ({len(chunk_records)}).",
            code="timing_pack_too_large",
            status_code=413,
        )

    scenarios: list[str] = []
    check_types: list[str] = []
    path_groups: list[str] = []
    seen_sc: set[str] = set()
    seen_ct: set[str] = set()
    seen_pg: set[str] = set()
    parts_meta: list[dict[str, Any]] = []
    built_parts: list[tuple[int, bytes, str]] = []
    total_ep = 0
    total_tr = 0
    env_parts = 0
    env_ep = 0
    total_raw = 0
    total_comp = 0

    for pno, (cbytes, csha, rlen, ep_cnt, tr_cnt, sc, ct, pg) in enumerate(chunk_records):
        is_env = sc == "__ALL_WORST__" and pg == "__ENVELOPE__"
        if not is_env:
            if sc not in seen_sc:
                seen_sc.add(sc)
                scenarios.append(sc)
            if ct not in seen_ct:
                seen_ct.add(ct)
                check_types.append(ct)
            if pg not in seen_pg:
                seen_pg.add(pg)
                path_groups.append(pg)
            total_ep += ep_cnt
            total_tr += tr_cnt
        else:
            env_parts += 1
            env_ep += ep_cnt
        total_raw += rlen
        total_comp += len(cbytes)
        built_parts.append((pno, cbytes, csha))
        p_meta: dict[str, Any] = {
            "part_no": pno,
            "sha256": csha,
            "byte_length": len(cbytes),
            "raw_byte_length": rlen,
            "endpoint_count": ep_cnt,
            "trace_count": tr_cnt,
            "scenario": sc,
            "check_type": ct,
            "path_group": pg,
        }
        if is_env:
            p_meta["is_envelope"] = True
        parts_meta.append(p_meta)

    manifest = {
        "schema": 2,
        "scenarios": scenarios,
        "check_types": check_types,
        "path_groups": path_groups,
        "endpoint_count": total_ep,
        "trace_count": total_tr,
        "part_count": len(parts_meta),
        "envelope_part_count": env_parts,
        "envelope_endpoint_count": env_ep,
        "uncompressed_bytes": total_raw,
        "compressed_part_bytes": total_comp,
        "parts": parts_meta,
    }
    raw_manifest = json.dumps(manifest, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    gz_manifest = compress_gzip_deterministic(raw_manifest, compresslevel)
    framed = DATIM_HEADER.pack(DATIM2_MAGIC, DATIM_KIND_MANIFEST, DATIM_CODEC_GZIP, 0, len(raw_manifest)) + gz_manifest
    if len(framed) > MAX_DATIM_COMPRESSED:
        raise DomainError("Compressed DATIM2 manifest exceeds 16 MiB artifact limit.", code="timing_pack_too_large", status_code=413)
    return BuiltTimingPackV2(
        manifest_bytes=framed,
        manifest_sha256=sha256(framed).hexdigest(),
        manifest=manifest,
        parts=built_parts,
    )


def unpack_timing_pack_v2_manifest(data: bytes) -> dict[str, Any]:
    """Validate a `DATIM2` manifest header + gzip JSON payload and return normalized metadata."""
    if not is_datim2_manifest(data):
        raise DomainError("Invalid DATIM2 manifest header.", code="invalid_timing_pack", status_code=422)
    _, kind, codec, flags, declared_len = DATIM_HEADER.unpack_from(data, 0)
    if kind != DATIM_KIND_MANIFEST or codec != DATIM_CODEC_GZIP or flags != 0:
        raise DomainError("Unsupported DATIM2 manifest header fields.", code="invalid_timing_pack", status_code=422)
    if declared_len <= 2 or declared_len > 16 * 1024 * 1024:
        raise DomainError("Invalid DATIM2 declared manifest size.", code="invalid_timing_pack", status_code=422)
    try:
        dec = zlib.decompressobj(16 + zlib.MAX_WBITS)
        raw_json = dec.decompress(data[DATIM_HEADER_SIZE:], declared_len + 1)
        tail = dec.flush(1)
        if tail:
            raw_json += tail
        if len(raw_json) != declared_len or not dec.eof or dec.unused_data or dec.unconsumed_tail:
            raise DomainError("Corrupt or oversized DATIM2 gzip manifest.", code="invalid_timing_pack", status_code=422)
        manifest = json.loads(raw_json.decode("utf-8"))
    except DomainError:
        raise
    except (zlib.error, ValueError, UnicodeDecodeError) as exc:
        raise DomainError("Corrupt DATIM2 manifest payload.", code="invalid_timing_pack", status_code=422) from exc

    if not isinstance(manifest, dict) or manifest.get("schema") != 2:
        raise DomainError("Unsupported DATIM2 schema version.", code="invalid_timing_pack", status_code=422)
    parts = manifest.get("parts")
    if not isinstance(parts, list) or len(parts) > MAX_DATIM2_PARTS:
        raise DomainError("Invalid DATIM2 parts list.", code="invalid_timing_pack", status_code=422)
    for idx, pref in enumerate(parts):
        if not isinstance(pref, dict):
            raise DomainError("Invalid DATIM2 part entry.", code="invalid_timing_pack", status_code=422)
        if int(pref.get("part_no", -1)) != idx:
            raise DomainError(f"DATIM2 parts[{idx}].part_no mismatch.", code="invalid_timing_pack", status_code=422)
        sha = str(pref.get("sha256") or "")
        if len(sha) != 64 or any(c not in "0123456789abcdef" for c in sha):
            raise DomainError(f"Invalid SHA-256 in DATIM2 parts[{idx}].", code="invalid_timing_pack", status_code=422)
        blen = int(pref.get("byte_length") or 0)
        if blen <= DATIM_HEADER_SIZE or blen > MAX_DATIM_COMPRESSED:
            raise DomainError(f"Invalid byte_length in DATIM2 parts[{idx}].", code="invalid_timing_pack", status_code=422)
    return {
        "kind": kind,
        "format": "DATIM2",
        "format_version": 2,
        "compressed_bytes": int(manifest.get("compressed_part_bytes") or 0) + len(data),
        "manifest_bytes": len(data),
        "uncompressed_bytes": int(manifest.get("uncompressed_bytes") or 0),
        "meta": manifest,
    }
