"""Floorplan Scan / DFT Review Pack (`DAFPSCAN` v1) codec, OCC clustering engine, & strict validator.

DATA & SECURITY BOUNDARY:
- Stores ONLY:
  - Quantized die coordinates (`u16 x_q`, `u16 y_q`) for scan chain polylines and DFT element bboxes.
  - Scan chain physical metrics (length, detour ratio, bit balance, cross-macro hops, long-hop outliers).
  - Validated DFT element entries (OCC, EDT, WBR, Lockup, SIB, PSE) and inter-OCC cluster analysis.
- NEVER stores library master names, Vth/drive strength, signal routing, timing/power numbers, or
  raw DEF/LEF/Scan DEF text.
- Index JSON is strictly validated with Pydantic `extra="forbid"`.
- Every artifact (index or data part) is strictly <= 3.5 MiB.
"""
from __future__ import annotations

from array import array
from collections import deque
from dataclasses import dataclass
from hashlib import sha256
import json
import math
import os
import struct
from typing import Literal, Sequence
from uuid import UUID
import zlib

from pydantic import BaseModel, ConfigDict, Field, model_validator

from common.area_power.errors import DomainError
from ._rust_accel import get_rust_accel
from ._pack_common import (
    PACK_FRAME_HEADER as SCAN_PACK_HEADER,
    PACK_FRAME_HEADER_SIZE as SCAN_PACK_HEADER_SIZE,
    PackFrameSpec,
    compress_zlib_deterministic,
    is_printable_ascii as _is_printable,
    pack_blocks_into_cdc_parts,
)
from .cts_pack import dequantize_coord_u16, quantize_coord_u16
from .scan_resolver import ScanElementKind, ScanSourceTool

SCAN_PACK_MAGIC = b"DAFPSCAN"
SCAN_PACK_FORMAT = "design-atlas.fp-scan"
SCAN_PACK_FORMAT_VERSION = 1
SCAN_ARTIFACT_TYPE_INDEX = 1
SCAN_ARTIFACT_TYPE_PART = 2

MAX_SCAN_PACK_ARTIFACT_BYTES = 3_670_016  # 3.5 MiB
MAX_SCAN_PACK_BODY_BYTES = MAX_SCAN_PACK_ARTIFACT_BYTES - SCAN_PACK_HEADER_SIZE
MAX_SCAN_INDEX_UNCOMPRESSED_BYTES = 12 * 1024 * 1024
MAX_SCAN_PACK_PARTS = 256

SCAN_CHAIN_POLY_HEADER = struct.Struct("<IH")  # n_nodes(u32), version(u16 = 1)
SCAN_NODE_FLAG_ORDERED = 0x01
SCAN_NODE_FLAG_CROSS_MACRO = 0x02
SCAN_NODE_FLAG_LONG_HOP = 0x04
SCAN_NODE_FLAG_ENDPOINT = 0x08

_SCAN_FRAME_SPEC = PackFrameSpec(
    magic=SCAN_PACK_MAGIC,
    label="Scan pack",
    max_artifact_bytes=MAX_SCAN_PACK_ARTIFACT_BYTES,
    invalid_code="invalid_scan_pack",
    too_large_code="scan_pack_too_large",
    inflate_overflow_code="invalid_scan_pack",
    inflate_overflow_status=422,
    require_eof=True,
)


class ScanElementEntry(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: int = Field(ge=0, le=100_000)
    kind: ScanElementKind
    name: str = Field(min_length=1, max_length=160)
    hier_path: str = Field(min_length=1, max_length=512)
    clock_domain: str | None = Field(default=None, max_length=128)
    cell_count: int = Field(ge=1, default=1)
    bbox_um: tuple[float, float, float, float]
    cx_um: float
    cy_um: float
    intra_span_um: float = Field(ge=0.0, default=0.0)
    nearest_peer_um: float | None = Field(default=None, ge=0.0)
    nearest_peer_id: int | None = Field(default=None, ge=0)
    cluster_id: int | None = Field(default=None, ge=0)
    cts_root_um: tuple[float, float] | None = None
    cts_dist_um: float | None = Field(default=None, ge=0.0)
    nearest_pin_name: str | None = Field(default=None, max_length=160)
    nearest_pin_um: float | None = Field(default=None, ge=0.0)
    nearest_pin_pos_um: tuple[float, float] | None = None
    in_macro_channel: bool = False
    note: str | None = Field(default=None, max_length=300)

    @model_validator(mode="after")
    def _check_strings(self) -> "ScanElementEntry":
        if not _is_printable(self.name) or not _is_printable(self.hier_path):
            raise ValueError("ScanElementEntry name and hier_path must be printable.")
        x0, y0, x1, y1 = self.bbox_um
        if x1 < x0 or y1 < y0:
            raise ValueError("ScanElementEntry bbox_um must satisfy x1 >= x0 and y1 >= y0.")
        return self


class OccClusterEntry(BaseModel):
    model_config = ConfigDict(extra="forbid")
    cluster_id: int = Field(ge=0, le=10_000)
    occ_ids: list[int] = Field(min_length=2, max_length=512)
    size: int = Field(ge=2, le=512)
    bbox_um: tuple[float, float, float, float]
    cx_um: float
    cy_um: float
    span_um: float = Field(ge=0.0)
    mean_pair_um: float = Field(ge=0.0)
    min_pair_um: float = Field(ge=0.0)
    clock_domains: list[str] = Field(default_factory=list, max_length=64)


class OccClusterSummary(BaseModel):
    model_config = ConfigDict(extra="forbid")
    occ_count: int = Field(ge=0, default=0)
    default_threshold_um: float = Field(gt=0.0, default=25.0)
    clustered_occ_count: int = Field(ge=0, default=0)
    cluster_count: int = Field(ge=0, default=0)
    max_cluster_size: int = Field(ge=0, default=0)
    min_pair_um: float | None = Field(default=None, ge=0.0)
    median_nnd_um: float | None = Field(default=None, ge=0.0)
    max_pair_um: float | None = Field(default=None, ge=0.0)
    hull_bbox_um: tuple[float, float, float, float] | None = None
    spread_area_ratio: float = Field(ge=0.0, le=1.0, default=0.0)
    clusters: list[OccClusterEntry] = Field(default_factory=list, max_length=256)


class ScanChainSummary(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: int = Field(ge=0, le=100_000)
    name: str = Field(min_length=1, max_length=200)
    partition: str | None = Field(default=None, max_length=160)
    start_name: str | None = Field(default=None, max_length=200)
    stop_name: str | None = Field(default=None, max_length=200)
    node_count: int = Field(ge=0, default=0)
    ff_count: int = Field(ge=0, default=0)
    bit_count: int = Field(ge=0, default=0)
    ordered_count: int = Field(ge=0, default=0)
    floating_count: int = Field(ge=0, default=0)
    unresolved_count: int = Field(ge=0, default=0)
    bbox_um: tuple[float, float, float, float] | None = None
    total_wl_um: float = Field(ge=0.0, default=0.0)
    mst_lb_um: float = Field(ge=0.0, default=0.0)
    detour_ratio: float = Field(ge=0.0, default=1.0)
    mean_hop_um: float = Field(ge=0.0, default=0.0)
    p95_hop_um: float = Field(ge=0.0, default=0.0)
    max_hop_um: float = Field(ge=0.0, default=0.0)
    long_hop_count: int = Field(ge=0, default=0)
    cross_macro_hop_count: int = Field(ge=0, default=0)
    part_no: int | None = Field(default=None, ge=0, le=65_535)
    offset: int = Field(ge=0, default=0)
    length: int = Field(ge=0, default=0)

    @model_validator(mode="after")
    def _check_chain(self) -> "ScanChainSummary":
        if not _is_printable(self.name):
            raise ValueError("ScanChainSummary name must be printable.")
        return self


class ScanLongHopEntry(BaseModel):
    model_config = ConfigDict(extra="forbid")
    chain_id: int = Field(ge=0)
    chain_name: str = Field(min_length=1, max_length=200)
    hop_index: int = Field(ge=0)
    x0_um: float
    y0_um: float
    x1_um: float
    y1_um: float
    manhattan_um: float = Field(ge=0.0)
    crosses_macro: bool = False
    crossed_macro_name: str | None = Field(default=None, max_length=256)


class ScanPartitionSummary(BaseModel):
    model_config = ConfigDict(extra="forbid")
    name: str = Field(min_length=1, max_length=160)
    chain_count: int = Field(ge=0, default=0)
    ff_count: int = Field(ge=0, default=0)
    bit_count: int = Field(ge=0, default=0)
    total_wl_um: float = Field(ge=0.0, default=0.0)
    bbox_um: tuple[float, float, float, float] | None = None


class ScanPackPartRef(BaseModel):
    model_config = ConfigDict(extra="forbid")
    part_no: int = Field(ge=0, le=65_535)
    sha256: str = Field(pattern="^[0-9a-f]{64}$")
    byte_length: int = Field(gt=SCAN_PACK_HEADER_SIZE, le=MAX_SCAN_PACK_ARTIFACT_BYTES)


class ScanPackTotals(BaseModel):
    model_config = ConfigDict(extra="forbid")
    occ_count: int = Field(ge=0, default=0)
    occ_cluster_count: int = Field(ge=0, default=0)
    occ_clustered_count: int = Field(ge=0, default=0)
    edt_count: int = Field(ge=0, default=0)
    wbr_count: int = Field(ge=0, default=0)
    lockup_count: int = Field(ge=0, default=0)
    sib_count: int = Field(ge=0, default=0)
    pse_count: int = Field(ge=0, default=0)
    other_dft_count: int = Field(ge=0, default=0)
    chain_count: int = Field(ge=0, default=0)
    partition_count: int = Field(ge=0, default=0)
    total_scan_ffs: int = Field(ge=0, default=0)
    total_scan_bits: int = Field(ge=0, default=0)
    unresolved_scan_ffs: int = Field(ge=0, default=0)
    min_chain_bits: int = Field(ge=0, default=0)
    median_chain_bits: float = Field(ge=0.0, default=0.0)
    max_chain_bits: int = Field(ge=0, default=0)
    imbalance_pct: float = Field(ge=0.0, le=100.0, default=0.0)
    total_wirelength_um: float = Field(ge=0.0, default=0.0)
    mean_detour_ratio: float = Field(ge=0.0, default=1.0)
    p95_hop_um: float = Field(ge=0.0, default=0.0)
    max_hop_um: float = Field(ge=0.0, default=0.0)
    total_long_hops: int = Field(ge=0, default=0)
    total_cross_macro_hops: int = Field(ge=0, default=0)
    long_hop_threshold_um: float = Field(gt=0.0, default=50.0)
    non_scan_ff_count: int | None = Field(default=None, ge=0)
    scan_coverage_pct: float | None = Field(default=None, ge=0.0, le=100.0)


class ScanPackIndex(BaseModel):
    model_config = ConfigDict(extra="forbid")
    format: Literal["design-atlas.fp-scan"] = SCAN_PACK_FORMAT
    format_version: Literal[1] = SCAN_PACK_FORMAT_VERSION
    pack_id: str = Field(min_length=1, max_length=80)
    fp_ver: str = Field(min_length=1, max_length=120)
    design_stage: str | None = Field(default=None, max_length=100)
    design_name: str = Field(min_length=1, max_length=256)
    source_tool: ScanSourceTool = "def"
    has_scan_def: bool = False
    die_bbox_um: tuple[float, float, float, float]
    occ_analysis: OccClusterSummary = Field(default_factory=OccClusterSummary)
    occ_elements: list[ScanElementEntry] = Field(default_factory=list, max_length=1024)
    dft_elements: list[ScanElementEntry] = Field(default_factory=list, max_length=4096)
    chains: list[ScanChainSummary] = Field(default_factory=list, max_length=8192)
    long_hops: list[ScanLongHopEntry] = Field(default_factory=list, max_length=400)
    partitions: list[ScanPartitionSummary] = Field(default_factory=list, max_length=256)
    parts: list[ScanPackPartRef] = Field(default_factory=list, max_length=MAX_SCAN_PACK_PARTS)
    totals: ScanPackTotals = Field(default_factory=ScanPackTotals)

    @model_validator(mode="after")
    def _validate_integrity(self) -> "ScanPackIndex":
        if not _is_printable(self.fp_ver) or not _is_printable(self.design_name):
            raise ValueError("fp_ver and design_name must be printable.")
        if self.design_stage is not None and not _is_printable(self.design_stage):
            raise ValueError("design_stage must be printable.")
        x0, y0, x1, y1 = self.die_bbox_um
        if x1 <= x0 or y1 <= y0:
            raise ValueError("die_bbox_um must have positive width and height.")
        part_limits: dict[int, int] = {}
        for idx, pref in enumerate(self.parts):
            if pref.part_no != idx:
                raise ValueError(f"parts[{idx}].part_no must equal {idx}.")
            part_limits[pref.part_no] = pref.byte_length - SCAN_PACK_HEADER_SIZE
        for ch in self.chains:
            if ch.part_no is not None:
                if ch.part_no not in part_limits:
                    raise ValueError(f"chain {ch.name} references unknown part_no {ch.part_no}.")
                if ch.offset + ch.length > part_limits[ch.part_no]:
                    raise ValueError(
                        f"chain {ch.name} slice [{ch.offset}:{ch.offset + ch.length}] exceeds part {ch.part_no}."
                    )
        return self


@dataclass(frozen=True)
class BuiltScanPack:
    index: ScanPackIndex
    index_bytes: bytes
    index_sha256: str
    parts: list[tuple[int, bytes, str]]  # (part_no, raw_framed_bytes, sha256_hex)

    @property
    def total_bytes(self) -> int:
        return len(self.index_bytes) + sum(len(b) for _, b, _ in self.parts)


def pack_scan_frame(artifact_type: int, body: bytes) -> bytes:
    return _SCAN_FRAME_SPEC.pack(artifact_type, body)


def unpack_scan_frame(raw: bytes) -> tuple[int, int, bytes]:
    return _SCAN_FRAME_SPEC.unpack(raw)


def decode_scan_index_artifact(raw: bytes) -> ScanPackIndex:
    return _SCAN_FRAME_SPEC.decode_index(
        raw,
        ScanPackIndex,
        max_uncompressed_bytes=MAX_SCAN_INDEX_UNCOMPRESSED_BYTES,
    )


def encode_scan_chain_polyline(
    coords_um: Sequence[tuple[float, float]],
    flags: Sequence[int],
    die_bbox_um: tuple[float, float, float, float],
) -> bytes:
    """Encode a chain polyline into compact zlib-compressed quantized `u16` arrays."""
    n = len(coords_um)
    if len(flags) != n:
        raise ValueError("flags length must equal coords_um length.")
    rs_mod = get_rust_accel()
    if rs_mod is not None and hasattr(rs_mod, "encode_scan_chain_polyline_rs"):
        return bytes(
            rs_mod.encode_scan_chain_polyline_rs(
                [(float(cx), float(cy)) for cx, cy in coords_um],
                [int(f) & 0xFF for f in flags],
                (float(die_bbox_um[0]), float(die_bbox_um[1]), float(die_bbox_um[2]), float(die_bbox_um[3])),
            )
        )
    x0, y0, x1, y1 = die_bbox_um
    xs = array("H")
    ys = array("H")
    fs = bytearray(n)
    for i, (cx, cy) in enumerate(coords_um):
        xs.append(quantize_coord_u16(cx, x0, x1))
        ys.append(quantize_coord_u16(cy, y0, y1))
        fs[i] = int(flags[i]) & 0xFF
    if struct.pack("<H", 1) != array("H", [1]).tobytes():
        xs.byteswap()
        ys.byteswap()
    raw = SCAN_CHAIN_POLY_HEADER.pack(n, 1) + xs.tobytes() + ys.tobytes() + bytes(fs)
    return compress_zlib_deterministic(raw, 6)


def decode_scan_chain_polyline(
    comp_bytes: bytes,
    die_bbox_um: tuple[float, float, float, float],
) -> tuple[list[tuple[float, float]], list[int]]:
    """Decode a compressed chain polyline back to `(coords_um, flags)`."""
    rs_mod = get_rust_accel()
    if rs_mod is not None and hasattr(rs_mod, "decode_scan_chain_polyline_rs"):
        try:
            coords, fs = rs_mod.decode_scan_chain_polyline_rs(
                bytes(comp_bytes),
                (float(die_bbox_um[0]), float(die_bbox_um[1]), float(die_bbox_um[2]), float(die_bbox_um[3])),
            )
            return list(coords), list(fs)
        except ValueError as exc:
            raise DomainError(str(exc), code="invalid_scan_pack", status_code=422) from exc
    raw = zlib.decompress(comp_bytes)
    if len(raw) < SCAN_CHAIN_POLY_HEADER.size:
        raise DomainError("Truncated scan chain polyline payload.", code="invalid_scan_pack", status_code=422)
    n, ver = SCAN_CHAIN_POLY_HEADER.unpack_from(raw, 0)
    if ver != 1:
        raise DomainError(f"Unsupported scan chain polyline version {ver}.", code="invalid_scan_pack", status_code=422)
    expected = SCAN_CHAIN_POLY_HEADER.size + n * 5
    if len(raw) != expected:
        raise DomainError("Scan chain polyline length mismatch.", code="invalid_scan_pack", status_code=422)
    off = SCAN_CHAIN_POLY_HEADER.size
    xs = array("H")
    xs.frombytes(raw[off : off + n * 2])
    off += n * 2
    ys = array("H")
    ys.frombytes(raw[off : off + n * 2])
    off += n * 2
    if struct.pack("<H", 1) != array("H", [1]).tobytes():
        xs.byteswap()
        ys.byteswap()
    fs = list(raw[off : off + n])
    x0, y0, x1, y1 = die_bbox_um
    coords = [
        (round(dequantize_coord_u16(xs[i], x0, x1), 2), round(dequantize_coord_u16(ys[i], y0, y1), 2))
        for i in range(n)
    ]
    return coords, fs


def compute_occ_clustering(
    occ_elements: list[ScanElementEntry],
    die_bbox_um: tuple[float, float, float, float],
    *,
    threshold_um: float | None = None,
) -> tuple[list[ScanElementEntry], OccClusterSummary]:
    """Compute inter-OCC spatial clustering (single-linkage Euclidean center distance) and pairwise metrics."""
    rs_mod = get_rust_accel()
    if rs_mod is not None and hasattr(rs_mod, "compute_occ_clustering_rs"):
        rs_in = [
            (
                int(el.id),
                float(el.cx_um),
                float(el.cy_um),
                (float(el.bbox_um[0]), float(el.bbox_um[1]), float(el.bbox_um[2]), float(el.bbox_um[3])),
                el.clock_domain,
            )
            for el in occ_elements
        ]
        rs_out = rs_mod.compute_occ_clustering_rs(
            rs_in,
            (float(die_bbox_um[0]), float(die_bbox_um[1]), float(die_bbox_um[2]), float(die_bbox_um[3])),
            float(threshold_um) if threshold_um is not None else None,
        )
        thresh_rs = float(rs_out["threshold_um"])
        if not occ_elements:
            return [], OccClusterSummary(occ_count=0, default_threshold_um=thresh_rs)
        updated_occs = [
            el.model_copy(
                update={
                    "nearest_peer_um": nv,
                    "nearest_peer_id": np_id,
                    "cluster_id": cid,
                }
            )
            for el, (nv, np_id, cid) in zip(occ_elements, rs_out["per_occ"])
        ]
        clusters = [
            OccClusterEntry(
                cluster_id=c[0],
                occ_ids=list(c[1]),
                size=c[2],
                bbox_um=tuple(c[3]),
                cx_um=c[4],
                cy_um=c[5],
                span_um=c[6],
                mean_pair_um=c[7],
                min_pair_um=c[8],
                clock_domains=list(c[9]),
            )
            for c in rs_out["clusters"]
        ]
        summary = OccClusterSummary(
            occ_count=len(occ_elements),
            default_threshold_um=thresh_rs,
            clustered_occ_count=int(rs_out["clustered_occ_count"]),
            cluster_count=len(clusters),
            max_cluster_size=int(rs_out["max_cluster_size"]),
            min_pair_um=rs_out["min_pair_um"],
            median_nnd_um=rs_out["median_nnd_um"],
            max_pair_um=rs_out["max_pair_um"],
            hull_bbox_um=tuple(rs_out["hull_bbox_um"]) if rs_out["hull_bbox_um"] is not None else None,
            spread_area_ratio=float(rs_out["spread_area_ratio"]),
            clusters=clusters,
        )
        return updated_occs, summary
    x0, y0, x1, y1 = die_bbox_um
    die_w = max(1e-6, x1 - x0)
    die_h = max(1e-6, y1 - y0)
    die_diag = math.hypot(die_w, die_h)
    die_area = die_w * die_h
    thresh = round(max(20.0, die_diag * 0.05), 1) if threshold_um is None else max(1.0, float(threshold_um))

    n = len(occ_elements)
    if n == 0:
        return [], OccClusterSummary(occ_count=0, default_threshold_um=thresh)

    # Pairwise Euclidean center distances & nearest neighbor per OCC
    adj: list[list[int]] = [[] for _ in range(n)]
    nnd_list: list[float] = []
    nnd_peer: list[int | None] = [None] * n
    nnd_val: list[float | None] = [None] * n
    min_pair: float | None = None
    max_pair: float | None = None

    for i in range(n):
        best_d = float("inf")
        best_j: int | None = None
        xi, yi = occ_elements[i].cx_um, occ_elements[i].cy_um
        for j in range(n):
            if i == j:
                continue
            d = math.hypot(xi - occ_elements[j].cx_um, yi - occ_elements[j].cy_um)
            if d < best_d:
                best_d = d
                best_j = occ_elements[j].id
            if j > i:
                if min_pair is None or d < min_pair:
                    min_pair = d
                if max_pair is None or d > max_pair:
                    max_pair = d
                if d <= thresh:
                    adj[i].append(j)
                    adj[j].append(i)
        if best_j is not None:
            nnd_val[i] = round(best_d, 2)
            nnd_peer[i] = best_j
            nnd_list.append(best_d)

    # Connected components (size >= 2 are clusters)
    visited = [False] * n
    raw_clusters: list[list[int]] = []
    for i in range(n):
        if visited[i]:
            continue
        comp: list[int] = []
        q: deque[int] = deque([i])
        visited[i] = True
        while q:
            u = q.popleft()
            comp.append(u)
            for v in adj[u]:
                if not visited[v]:
                    visited[v] = True
                    q.append(v)
        if len(comp) >= 2:
            raw_clusters.append(sorted(comp))

    # Build OccClusterEntry list sorted by (-size, span_um, min_occ_id)
    cluster_rows: list[tuple[tuple[int, float, int], list[int], OccClusterEntry]] = []
    for comp in raw_clusters:
        bx0 = min(occ_elements[i].bbox_um[0] for i in comp)
        by0 = min(occ_elements[i].bbox_um[1] for i in comp)
        bx1 = max(occ_elements[i].bbox_um[2] for i in comp)
        by1 = max(occ_elements[i].bbox_um[3] for i in comp)
        cx = sum(occ_elements[i].cx_um for i in comp) / len(comp)
        cy = sum(occ_elements[i].cy_um for i in comp) / len(comp)
        span = math.hypot(bx1 - bx0, by1 - by0)
        pair_dists: list[float] = []
        for idx_a in range(len(comp)):
            ia = comp[idx_a]
            for idx_b in range(idx_a + 1, len(comp)):
                ib = comp[idx_b]
                pair_dists.append(
                    math.hypot(occ_elements[ia].cx_um - occ_elements[ib].cx_um, occ_elements[ia].cy_um - occ_elements[ib].cy_um)
                )
        mean_p = sum(pair_dists) / len(pair_dists) if pair_dists else 0.0
        min_p = min(pair_dists) if pair_dists else 0.0
        domains = sorted({occ_elements[i].clock_domain for i in comp if occ_elements[i].clock_domain})[:64]
        occ_ids = [occ_elements[i].id for i in comp]
        entry = OccClusterEntry(
            cluster_id=0,
            occ_ids=occ_ids,
            size=len(comp),
            bbox_um=(round(bx0, 2), round(by0, 2), round(bx1, 2), round(by1, 2)),
            cx_um=round(cx, 2),
            cy_um=round(cy, 2),
            span_um=round(span, 2),
            mean_pair_um=round(mean_p, 2),
            min_pair_um=round(min_p, 2),
            clock_domains=domains,
        )
        cluster_rows.append(((-len(comp), span, occ_ids[0]), comp, entry))

    cluster_rows.sort(key=lambda r: r[0])
    idx_to_cluster: dict[int, int] = {}
    clusters: list[OccClusterEntry] = []
    for cid, (_, comp, entry) in enumerate(cluster_rows):
        clusters.append(entry.model_copy(update={"cluster_id": cid}))
        for idx_i in comp:
            idx_to_cluster[idx_i] = cid

    updated_occs: list[ScanElementEntry] = []
    for i, el in enumerate(occ_elements):
        updated_occs.append(
            el.model_copy(
                update={
                    "nearest_peer_um": nnd_val[i],
                    "nearest_peer_id": nnd_peer[i],
                    "cluster_id": idx_to_cluster.get(i),
                }
            )
        )

    hx0 = min(el.bbox_um[0] for el in occ_elements)
    hy0 = min(el.bbox_um[1] for el in occ_elements)
    hx1 = max(el.bbox_um[2] for el in occ_elements)
    hy1 = max(el.bbox_um[3] for el in occ_elements)
    hull_area = max(0.0, hx1 - hx0) * max(0.0, hy1 - hy0)
    spread_ratio = min(1.0, max(0.0, hull_area / die_area)) if die_area > 0 else 0.0

    median_nnd: float | None = None
    if nnd_list:
        s_nnd = sorted(nnd_list)
        mid = len(s_nnd) // 2
        median_nnd = round(s_nnd[mid] if len(s_nnd) % 2 == 1 else 0.5 * (s_nnd[mid - 1] + s_nnd[mid]), 2)

    summary = OccClusterSummary(
        occ_count=n,
        default_threshold_um=thresh,
        clustered_occ_count=len(idx_to_cluster),
        cluster_count=len(clusters),
        max_cluster_size=max((c.size for c in clusters), default=0),
        min_pair_um=round(min_pair, 2) if min_pair is not None else None,
        median_nnd_um=median_nnd,
        max_pair_um=round(max_pair, 2) if max_pair is not None else None,
        hull_bbox_um=(round(hx0, 2), round(hy0, 2), round(hx1, 2), round(hy1, 2)),
        spread_area_ratio=round(spread_ratio, 4),
        clusters=clusters,
    )
    return updated_occs, summary


def build_scan_pack_artifacts(
    *,
    fp_ver: str,
    design_stage: str | None,
    design_name: str,
    source_tool: ScanSourceTool,
    has_scan_def: bool,
    die_bbox_um: tuple[float, float, float, float],
    occ_elements: list[ScanElementEntry],
    dft_elements: list[ScanElementEntry],
    chains_with_polylines: Sequence[tuple[ScanChainSummary, bytes | None]],
    long_hops: list[ScanLongHopEntry],
    partitions: list[ScanPartitionSummary],
    totals: ScanPackTotals,
    occ_threshold_um: float | None = None,
    pack_id: str | None = None,
) -> BuiltScanPack:
    """Pack scan analysis summary + chain polyline payloads into `DAFPSCAN` v1 framed artifacts."""
    updated_occs, occ_summary = compute_occ_clustering(
        occ_elements,
        die_bbox_um,
        threshold_um=occ_threshold_um,
    )
    totals_updated = totals.model_copy(
        update={
            "occ_count": occ_summary.occ_count,
            "occ_cluster_count": occ_summary.cluster_count,
            "occ_clustered_count": occ_summary.clustered_occ_count,
        }
    )

    # Pack chain polylines into CDC-chunked binary parts (0 parts allowed when no chains have polylines)
    blocks: list[tuple[str, str, bytes]] = []
    block_chain_indices: list[int] = []
    for idx, (ch, payload) in enumerate(chains_with_polylines):
        if payload:
            gkey = ch.partition or "default"
            blocks.append((gkey, f"chain:{ch.name}", payload))
            block_chain_indices.append(idx)

    locs, part_bodies = pack_blocks_into_cdc_parts(
        blocks,
        max_part_body_bytes=MAX_SCAN_PACK_BODY_BYTES,
        max_parts=MAX_SCAN_PACK_PARTS,
        min_bytes=24 * 1024,
        target_bytes=96 * 1024,
    )
    loc_by_chain_idx: dict[int, tuple[int, int, int]] = {
        cidx: loc for cidx, loc in zip(block_chain_indices, locs)
    }

    part_refs: list[ScanPackPartRef] = []
    part_tuples: list[tuple[int, bytes, str]] = []
    for pno, pbody in enumerate(part_bodies):
        framed = pack_scan_frame(SCAN_ARTIFACT_TYPE_PART, pbody)
        if len(framed) > MAX_SCAN_PACK_ARTIFACT_BYTES:
            raise DomainError(
                f"Scan pack part {pno} ({len(framed)} bytes) exceeds 3.5 MiB limit.",
                code="scan_pack_too_large",
                status_code=413,
            )
        digest = sha256(framed).hexdigest()
        part_refs.append(ScanPackPartRef(part_no=pno, sha256=digest, byte_length=len(framed)))
        part_tuples.append((pno, framed, digest))

    final_chains: list[ScanChainSummary] = []
    for idx, (ch, _) in enumerate(chains_with_polylines):
        loc = loc_by_chain_idx.get(idx)
        if loc is not None:
            final_chains.append(ch.model_copy(update={"part_no": loc[0], "offset": loc[1], "length": loc[2]}))
        else:
            final_chains.append(ch.model_copy(update={"part_no": None, "offset": 0, "length": 0}))

    pid = pack_id or str(UUID(bytes=os.urandom(16), version=4))
    index_obj = ScanPackIndex(
        pack_id=pid,
        fp_ver=fp_ver,
        design_stage=design_stage,
        design_name=design_name,
        source_tool=source_tool,
        has_scan_def=has_scan_def,
        die_bbox_um=(
            round(float(die_bbox_um[0]), 2),
            round(float(die_bbox_um[1]), 2),
            round(float(die_bbox_um[2]), 2),
            round(float(die_bbox_um[3]), 2),
        ),
        occ_analysis=occ_summary,
        occ_elements=updated_occs[:1024],
        dft_elements=dft_elements[:4096],
        chains=final_chains[:8192],
        long_hops=long_hops[:400],
        partitions=partitions[:256],
        parts=part_refs,
        totals=totals_updated,
    )

    idx_json = json.dumps(index_obj.model_dump(mode="json"), separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    idx_comp = compress_zlib_deterministic(idx_json, 6)
    idx_framed = pack_scan_frame(SCAN_ARTIFACT_TYPE_INDEX, idx_comp)
    if len(idx_framed) > MAX_SCAN_PACK_ARTIFACT_BYTES:
        raise DomainError(
            f"Scan pack index ({len(idx_framed)} bytes) exceeds 3.5 MiB limit.",
            code="scan_pack_too_large",
            status_code=413,
        )
    idx_sha = sha256(idx_framed).hexdigest()
    return BuiltScanPack(
        index=index_obj,
        index_bytes=idx_framed,
        index_sha256=idx_sha,
        parts=part_tuples,
    )
