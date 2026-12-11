"""Shared Zero-DDL `di_design_artifact` view-name keys and `<8sHHI` binary frame helpers."""
from __future__ import annotations

import struct

CAS_SENTINEL = "__cas__"
NETLIST_INDEX_VIEW = "circuit_netlist_pack:index"
SDC_INDEX_VIEW = "circuit_sdc_pack:index"
CIRCUIT_FRAME_HEADER = struct.Struct("<8sHHI")
CIRCUIT_FRAME_HEADER_SIZE = CIRCUIT_FRAME_HEADER.size


def pack_circuit_frame(
    magic: bytes,
    format_version: int,
    artifact_type: int,
    body: bytes,
) -> bytes:
    return CIRCUIT_FRAME_HEADER.pack(magic, format_version, artifact_type, len(body)) + body


def unpack_circuit_frame(
    raw: bytes,
    *,
    expected_magic: bytes,
    expected_version: int,
    label: str,
) -> tuple[int, int, bytes]:
    if len(raw) < CIRCUIT_FRAME_HEADER_SIZE:
        raise ValueError(f"{label} pack frame is truncated.")
    magic, version, artifact_type, body_len = CIRCUIT_FRAME_HEADER.unpack_from(raw, 0)
    kind_name = label if label.isupper() else label.lower()
    if magic != expected_magic:
        raise ValueError(f"Invalid {kind_name} pack magic header.")
    if version != expected_version:
        raise ValueError(f"Unsupported {kind_name} pack version {version}.")
    body = raw[CIRCUIT_FRAME_HEADER_SIZE:]
    if len(body) != body_len:
        raise ValueError(f"{label} pack frame body length mismatch.")
    return version, artifact_type, body


def cas_view_name(pack_family: str, sha_hex: str) -> str:
    return f"cas_chunk:{pack_family}:{sha_hex.lower()}"


def sdc_index_view_name(mode_name: str = "") -> str:
    clean = mode_name.strip()
    if not clean or clean.lower() in ("default", "primary"):
        return SDC_INDEX_VIEW
    safe = "".join(ch if (ch.isalnum() or ch in ("_", "-", ".")) else "_" for ch in clean)[:48]
    return f"{SDC_INDEX_VIEW}:{safe}"
