"""Pure-Python + Rust binary delta (`DAFPDLT1` v1) codec, header inspector, and MinHash sketch matcher.

Strictly 100% free of `psycopg` / database driver imports so local `vwp/` CLI packages and
lightweight tools can import and run `DAFPDLT1` encoding/sketching without a DB environment.
"""
from __future__ import annotations

import os
import struct
from typing import Any, Mapping, Sequence

from common.area_power.errors import DomainError
from ._rust_accel import get_rust_accel

CAS_DELTA_MAGIC = b"DAFPDLT1"
CAS_DELTA_MAX_DEPTH = 8
CAS_DELTA_MAX_HOPS = 64
CAS_REVERSE_DELTA_DEFAULT_STRIDE = 8
CAS_DELTA_MAX_RATIO = 0.65
CAS_DELTA_LEAF_REANCHOR_RATIO = 0.25
CAS_DELTA_MIN_PART_BYTES = 512

CAS_DELTA_PACK_FAMILIES: frozenset[str] = frozenset(
    {
        "net_route",
        "cell_pack",
        "cell_name_pack",
        "pin_pack",
        "pmk_pack",
        "cts_pack",
        "routing_pack",
        "scan_pack",
        "timing_pack",
        "sdc_pack",
        "netlist_pack",
    }
)


def is_cas_delta_enabled() -> bool:
    raw = os.environ.get("AREA_POWER_CAS_DELTA_ENABLED", "1").strip().lower()
    return raw not in ("0", "false", "no", "off")


def is_bridge_server_delta_enabled() -> bool:
    """Allow ops to disable server-side forward-delta fallback on modest vwp-bridge hosts (`AREA_POWER_BRIDGE_SERVER_DELTA=0`)."""
    raw = os.environ.get("AREA_POWER_BRIDGE_SERVER_DELTA", "1").strip().lower()
    return raw not in ("0", "false", "no", "off")


def is_cas_delta_bytes(data: bytes | memoryview | None) -> bool:
    if not data or len(data) < 92:
        return False
    return bytes(data[:8]) == CAS_DELTA_MAGIC


def is_cas_delta_metadata(meta: dict[str, Any] | None) -> bool:
    return isinstance(meta, dict) and meta.get("delta_magic") == "DAFPDLT1"


def compute_cas_part_sketch(part_bytes: bytes) -> list[str]:
    rs = get_rust_accel()
    if rs is None or not hasattr(rs, "compute_cas_part_sketch_rs") or not part_bytes:
        return []
    vals = rs.compute_cas_part_sketch_rs(part_bytes)
    return [f"{int(v):016x}" for v in vals]


def compute_cas_part_sketches_batch(parts: Sequence[bytes], *, workers: int = 0) -> list[list[str]]:
    if not parts:
        return []
    rs = get_rust_accel()
    if rs is not None and hasattr(rs, "compute_cas_part_sketches_batch_rs"):
        rows = rs.compute_cas_part_sketches_batch_rs([bytes(p) for p in parts], int(workers))
        return [[f"{int(v):016x}" for v in r] for r in rows]
    return [compute_cas_part_sketch(bytes(p)) for p in parts]


def sketch_overlap_score(a: Sequence[str], b: Sequence[str]) -> int:
    if not a or not b or len(a) != len(b):
        return 0
    return sum(1 for x, y in zip(a, b) if x == y)


def inspect_cas_delta_header(delta_frame: bytes) -> tuple[str, int, str]:
    rs = get_rust_accel()
    if rs is not None and hasattr(rs, "inspect_cas_delta_header_rs"):
        try:
            base_sha, orig_len, orig_sha = rs.inspect_cas_delta_header_rs(delta_frame)
            return str(base_sha), int(orig_len), str(orig_sha)
        except ValueError as exc:
            raise DomainError(str(exc), code="corrupt_cas_delta", status_code=500) from exc
    if len(delta_frame) < 92 or delta_frame[:8] != CAS_DELTA_MAGIC:
        raise DomainError("Invalid DAFPDLT1 delta frame.", code="corrupt_cas_delta", status_code=500)
    version = struct.unpack_from("<H", delta_frame, 8)[0]
    if version != 1:
        raise DomainError(f"Unsupported DAFPDLT1 version {version}.", code="corrupt_cas_delta", status_code=500)
    base_sha = delta_frame[12:44].hex()
    orig_len = struct.unpack_from("<I", delta_frame, 44)[0]
    orig_sha = delta_frame[48:80].hex()
    return base_sha, int(orig_len), orig_sha


def encode_cas_delta(
    base_bytes: bytes,
    child_bytes: bytes,
    *,
    max_ratio: float = CAS_DELTA_MAX_RATIO,
) -> bytes | None:
    rs = get_rust_accel()
    if rs is None or not hasattr(rs, "encode_cas_delta_rs"):
        return None
    out = rs.encode_cas_delta_rs(base_bytes, child_bytes, float(max_ratio))
    return bytes(out) if out is not None else None


def encode_cas_delta_batch(
    pairs: Sequence[tuple[bytes, bytes]],
    *,
    max_ratio: float = CAS_DELTA_MAX_RATIO,
    workers: int = 0,
) -> list[bytes | None]:
    if not pairs:
        return []
    rs = get_rust_accel()
    if rs is not None and hasattr(rs, "encode_cas_delta_batch_rs"):
        res = rs.encode_cas_delta_batch_rs([(bytes(b), bytes(c)) for b, c in pairs], float(max_ratio), int(workers))
        return [bytes(x) if x is not None else None for x in res]
    return [encode_cas_delta(b, c, max_ratio=max_ratio) for b, c in pairs]


def reconstruct_cas_delta_chain(base_bytes: bytes, delta_frames: Sequence[bytes]) -> bytes:
    if not delta_frames:
        return base_bytes
    rs = get_rust_accel()
    if rs is None or not hasattr(rs, "reconstruct_cas_delta_chain_rs"):
        raise DomainError(
            "Rust floorplan accelerator is required to reconstruct DAFPDLT1 delta artifacts.",
            code="cas_delta_accel_missing",
            status_code=503,
        )
    try:
        return bytes(rs.reconstruct_cas_delta_chain_rs(base_bytes, [bytes(d) for d in delta_frames]))
    except Exception as exc:
        raise DomainError(
            f"Failed to reconstruct DAFPDLT1 delta artifact: {exc}",
            code="corrupt_cas_delta",
            status_code=500,
        ) from exc


def reconstruct_cas_delta_chains_batch(
    chains: Sequence[tuple[bytes, Sequence[bytes]]],
    *,
    workers: int = 0,
) -> list[bytes]:
    if not chains:
        return []
    if len(chains) == 1:
        return [reconstruct_cas_delta_chain(chains[0][0], chains[0][1])]
    rs = get_rust_accel()
    if rs is not None and hasattr(rs, "reconstruct_cas_delta_chains_batch_rs"):
        try:
            payload = [(bytes(b), [bytes(d) for d in ds]) for b, ds in chains]
            return [bytes(x) for x in rs.reconstruct_cas_delta_chains_batch_rs(payload, int(workers))]
        except Exception as exc:
            raise DomainError(
                f"Failed to batch-reconstruct DAFPDLT1 delta artifacts: {exc}",
                code="corrupt_cas_delta",
                status_code=500,
            ) from exc
    return [reconstruct_cas_delta_chain(b, ds) for b, ds in chains]


def _build_sketch_inverted_index(pool: Sequence[dict[str, Any]]) -> list[dict[str, list[int]]]:
    """Map each positional `(slot_idx, token)` of 16-salt MinHash sketches to pool indices."""
    slots: list[dict[str, list[int]]] = [{} for _ in range(16)]
    for idx, c in enumerate(pool):
        if int(c.get("logical_byte_length") or 0) < CAS_DELTA_MIN_PART_BYTES:
            continue
        sk = c.get("sketch") or ()
        if len(sk) != 16:
            continue
        for k, tok in enumerate(sk):
            if tok:
                slots[k].setdefault(tok, []).append(idx)
    return slots


def _match_best_l0_target(
    new_sha: str,
    new_sketch: Sequence[str],
    new_size: int,
    pool: Sequence[dict[str, Any]],
    used_shas: set[str],
    sketch_inv: Sequence[Mapping[str, Sequence[int]]] | None = None,
) -> dict[str, Any] | None:
    """Greedy best-sketch 1-to-1 match for one new L0 part against an L0 target pool."""
    if not pool or new_size < CAS_DELTA_MIN_PART_BYTES:
        return None
    best_item: dict[str, Any] | None = None
    best_key: tuple[int, int, int] | None = None
    pool_size = len(pool)

    # Fast positional inverted-index path when pool > 16 and new_sketch has all 16 salts:
    # computes exact positional `sketch_overlap_score` in O(candidates) instead of O(pool_size * 16).
    if sketch_inv is not None and pool_size > 16 and len(new_sketch) == 16 and len(sketch_inv) == 16:
        cand_counts: dict[int, int] = {}
        for k, tok in enumerate(new_sketch):
            if not tok:
                continue
            for idx in sketch_inv[k].get(tok, ()):
                cand_counts[idx] = cand_counts.get(idx, 0) + 1
        for idx, ov in cand_counts.items():
            c = pool[idx]
            c_sha = c["logical_sha256"]
            if c_sha == new_sha or c_sha in used_shas:
                continue
            c_len = int(c.get("logical_byte_length") or 0)
            if c_len > new_size * 4 or new_size > c_len * 4:
                continue
            pref_bonus = 1 if c.get("preferred") else 0
            key = (ov, pref_bonus, -abs(c_len - new_size))
            if best_key is None or key > best_key:
                best_key = key
                best_item = c
        return best_item

    for c in pool:
        c_sha = c["logical_sha256"]
        if c_sha == new_sha or c_sha in used_shas:
            continue
        c_len = int(c.get("logical_byte_length") or 0)
        if c_len < CAS_DELTA_MIN_PART_BYTES:
            continue
        if c_len > new_size * 4 or new_size > c_len * 4:
            continue
        c_sk = c.get("sketch") or ()
        ov = sketch_overlap_score(new_sketch, c_sk) if (new_sketch and c_sk) else 0
        if ov == 0:
            if pool_size > 16 or c_len > new_size * 3 or new_size > c_len * 3:
                continue
        pref_bonus = 1 if c.get("preferred") else 0
        key = (ov, pref_bonus, -abs(c_len - new_size))
        if best_key is None or key > best_key:
            best_key = key
            best_item = c
    return best_item
