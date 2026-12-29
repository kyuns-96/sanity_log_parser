r"""Streaming IEEE/DEF 5.7-5.8 `SCANCHAINS` parser backed by `_floorplan_rs`.

Supports:
- Standalone Scan DEF files (`.scandef`, `.scan.def`, `.scandef.gz`, `.def`, `.def.gz`)
- Inline `SCANCHAINS <n> ; ... END SCANCHAINS` inside a full placed/routed DEF
- Standard clauses: `PARTITION <name> [MAXBITS <n>]`, `COMMONSCANPINS`, `START`, `FLOATING`,
  `ORDERED`, `STOP`, `( IN <pin> )`, `( OUT <pin> )`, `( BITS <n> )`, escaped DEF identifiers (`\/`).
"""
from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path

from ._rust_accel import require_rust_accel


@dataclass(frozen=True)
class ParsedScanNode:
    """One scan element inside a parsed DEF scan chain."""

    inst_name: str
    is_ordered: bool = False
    bits: int = 1


@dataclass(frozen=True)
class ParsedScanChain:
    """One parsed chain from a DEF `SCANCHAINS` block."""

    name: str
    partition: str | None = None
    maxbits: int | None = None
    start_inst: str | None = None
    start_pin: str | None = None
    start_is_pin: bool = False
    stop_inst: str | None = None
    stop_pin: str | None = None
    stop_is_pin: bool = False
    nodes: tuple[ParsedScanNode, ...] = ()


def _rows_to_parsed_chains(rows: list[tuple]) -> list[ParsedScanChain]:
    return [
        ParsedScanChain(
            name=name,
            partition=partition,
            maxbits=maxbits,
            start_inst=start_inst,
            start_pin=start_pin,
            start_is_pin=bool(start_is_pin),
            stop_inst=stop_inst,
            stop_pin=stop_pin,
            stop_is_pin=bool(stop_is_pin),
            nodes=tuple(
                ParsedScanNode(inst_name=iname, is_ordered=bool(is_ord), bits=int(bits))
                for iname, is_ord, bits in nodes
            ),
        )
        for (
            name,
            partition,
            maxbits,
            start_inst,
            start_pin,
            start_is_pin,
            stop_inst,
            stop_pin,
            stop_is_pin,
            nodes,
        ) in rows
    ]


def parse_scanchains_from_bytes(body_bytes: bytes) -> list[ParsedScanChain]:
    """Parse `SCANCHAINS` statements directly from pre-indexed section body bytes."""
    if not body_bytes:
        return []
    rs_mod = require_rust_accel()
    return _rows_to_parsed_chains(rs_mod.parse_scanchains_from_bytes_rs(bytes(body_bytes)))


def parse_scanchains_from_def(path: Path) -> list[ParsedScanChain]:
    """Parse all `SCANCHAINS` entries from a standalone Scan DEF or inline DEF file."""
    if not path.is_file():
        raise FileNotFoundError(str(path))
    rs_mod = require_rust_accel()
    return _rows_to_parsed_chains(rs_mod.parse_scanchains_from_def_rs(str(path)))
