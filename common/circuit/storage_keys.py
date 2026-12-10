"""Shared Zero-DDL `di_design_artifact` view-name keys for Netlist/SDC packs and CAS chunks."""
from __future__ import annotations

CAS_SENTINEL = "__cas__"
NETLIST_INDEX_VIEW = "circuit_netlist_pack:index"
SDC_INDEX_VIEW = "circuit_sdc_pack:index"


def cas_view_name(pack_family: str, sha_hex: str) -> str:
    return f"cas_chunk:{pack_family}:{sha_hex.lower()}"


def sdc_index_view_name(mode_name: str = "") -> str:
    clean = mode_name.strip()
    if not clean or clean.lower() in ("default", "primary"):
        return SDC_INDEX_VIEW
    safe = "".join(ch if (ch.isalnum() or ch in ("_", "-", ".")) else "_" for ch in clean)[:48]
    return f"{SDC_INDEX_VIEW}:{safe}"
