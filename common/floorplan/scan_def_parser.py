r"""Streaming IEEE/DEF 5.7-5.8 `SCANCHAINS` parser for standalone `.scandef` and inline DEF files.

Supports:
- Standalone Scan DEF files (`.scandef`, `.scan.def`, `.scandef.gz`, `.def`, `.def.gz`)
- Inline `SCANCHAINS <n> ; ... END SCANCHAINS` inside a full placed/routed DEF
- Standard clauses: `PARTITION <name> [MAXBITS <n>]`, `COMMONSCANPINS`, `START`, `FLOATING`,
  `ORDERED`, `STOP`, `( IN <pin> )`, `( OUT <pin> )`, `( BITS <n> )`, escaped DEF identifiers (`\/`).
"""
from __future__ import annotations

from dataclasses import dataclass
import gzip
from pathlib import Path
import re
from typing import Iterator

from ._rust_accel import get_rust_accel

_DEF_UNESCAPE_RE = re.compile(r"\\(.)")
_TOKEN_RE = re.compile(r"(?:[^\s;()]+|\\.)+|[;()]")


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


def _unescape_def_name(token: str) -> str:
    if "\\" not in token:
        return token
    return _DEF_UNESCAPE_RE.sub(r"\1", token)


def _iter_scanchain_statements(path: Path) -> Iterator[list[str]]:
    """Stream semicolon-delimited token lists inside `SCANCHAINS ... END SCANCHAINS`."""
    opener = gzip.open if path.suffix.lower() == ".gz" else open
    in_section = False
    cur_tokens: list[str] = []
    saw_header_semi = False

    with opener(path, "rt", encoding="utf-8", errors="replace") as fh:
        for raw_line in fh:
            line = raw_line.strip()
            if not line or line.startswith("#"):
                continue
            # Strip inline `#` comments outside escaped tokens (standard DEF comment marker)
            hash_idx = line.find("#")
            if hash_idx >= 0:
                line = line[:hash_idx].strip()
                if not line:
                    continue

            if not in_section:
                upper = line.upper()
                if upper.startswith("SCANCHAINS") and (len(upper) == 10 or upper[10].isspace() or upper[10] == ";"):
                    in_section = True
                    saw_header_semi = ";" in line
                    if saw_header_semi:
                        after = line.split(";", 1)[1].strip()
                        if after:
                            for tok in _TOKEN_RE.findall(after):
                                if tok == ";":
                                    if cur_tokens:
                                        yield cur_tokens
                                        cur_tokens = []
                                else:
                                    cur_tokens.append(tok)
                continue

            if not saw_header_semi:
                if ";" in line:
                    saw_header_semi = True
                    after = line.split(";", 1)[1].strip()
                    if not after:
                        continue
                    line = after
                else:
                    continue

            upper = line.upper()
            if upper.startswith("END") and len(upper) >= 14:
                parts = upper.split()
                if len(parts) >= 2 and parts[0] == "END" and parts[1].startswith("SCANCHAINS"):
                    if cur_tokens:
                        yield cur_tokens
                        cur_tokens = []
                    in_section = False
                    saw_header_semi = False
                    continue

            for tok in _TOKEN_RE.findall(line):
                if tok == ";":
                    if cur_tokens:
                        yield cur_tokens
                        cur_tokens = []
                else:
                    cur_tokens.append(tok)

    if cur_tokens:
        yield cur_tokens


def _consume_paren_group(tokens: list[str], idx: int) -> tuple[list[str], int]:
    """Consume `( ... )` starting at `idx` where `tokens[idx] == '('`."""
    n = len(tokens)
    if idx >= n or tokens[idx] != "(":
        return [], idx
    depth = 0
    inner: list[str] = []
    i = idx
    while i < n:
        t = tokens[i]
        if t == "(":
            depth += 1
            if depth > 1:
                inner.append(t)
        elif t == ")":
            depth -= 1
            if depth <= 0:
                return inner, i + 1
            inner.append(t)
        else:
            inner.append(t)
        i += 1
    return inner, i


def _parse_single_scanchain_stmt(tokens: list[str]) -> ParsedScanChain | None:
    n = len(tokens)
    if n < 2 or tokens[0] != "-":
        return None
    chain_name = _unescape_def_name(tokens[1])
    partition: str | None = None
    maxbits: int | None = None
    start_inst: str | None = None
    start_pin: str | None = None
    start_is_pin = False
    stop_inst: str | None = None
    stop_pin: str | None = None
    stop_is_pin = False
    nodes: list[ParsedScanNode] = []

    i = 2
    while i < n:
        tok = tokens[i]
        if tok != "+":
            i += 1
            continue
        i += 1
        if i >= n:
            break
        kw = tokens[i].upper()
        i += 1

        if kw == "PARTITION":
            if i < n and tokens[i] != "+":
                partition = _unescape_def_name(tokens[i])
                i += 1
            if i + 1 < n and tokens[i].upper() == "MAXBITS":
                try:
                    maxbits = max(1, int(tokens[i + 1]))
                except ValueError:
                    maxbits = None
                i += 2
        elif kw == "COMMONSCANPINS":
            while i < n and tokens[i] != "+":
                if tokens[i] == "(":
                    _, i = _consume_paren_group(tokens, i)
                else:
                    i += 1
        elif kw == "START":
            if i < n and tokens[i] != "+":
                first = tokens[i]
                i += 1
                if first.upper() == "PIN":
                    start_is_pin = True
                    if i < n and tokens[i] != "+":
                        start_pin = _unescape_def_name(tokens[i])
                        i += 1
                else:
                    start_inst = _unescape_def_name(first)
                    if i < n and tokens[i] != "+":
                        start_pin = _unescape_def_name(tokens[i])
                        i += 1
        elif kw == "STOP":
            if i < n and tokens[i] != "+":
                first = tokens[i]
                i += 1
                if first.upper() == "PIN":
                    stop_is_pin = True
                    if i < n and tokens[i] != "+":
                        stop_pin = _unescape_def_name(tokens[i])
                        i += 1
                else:
                    stop_inst = _unescape_def_name(first)
                    if i < n and tokens[i] != "+":
                        stop_pin = _unescape_def_name(tokens[i])
                        i += 1
        elif kw in ("FLOATING", "ORDERED"):
            is_ordered = kw == "ORDERED"
            while i < n and tokens[i] != "+":
                if tokens[i] == "(":
                    _, i = _consume_paren_group(tokens, i)
                    continue
                comp_name = _unescape_def_name(tokens[i])
                i += 1
                bits = 1
                while i < n and tokens[i] == "(":
                    grp, i = _consume_paren_group(tokens, i)
                    if len(grp) >= 2 and grp[0].upper() == "BITS":
                        try:
                            bits = max(1, int(grp[1]))
                        except ValueError:
                            bits = 1
                if comp_name:
                    nodes.append(ParsedScanNode(inst_name=comp_name, is_ordered=is_ordered, bits=bits))
        else:
            # Skip unknown DEF extension clause until next `+`
            while i < n and tokens[i] != "+":
                if tokens[i] == "(":
                    _, i = _consume_paren_group(tokens, i)
                else:
                    i += 1

    return ParsedScanChain(
        name=chain_name,
        partition=partition,
        maxbits=maxbits,
        start_inst=start_inst,
        start_pin=start_pin,
        start_is_pin=start_is_pin,
        stop_inst=stop_inst,
        stop_pin=stop_pin,
        stop_is_pin=stop_is_pin,
        nodes=tuple(nodes),
    )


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
    """Parse `SCANCHAINS` statements directly from pre-indexed section body bytes (zero full-DEF re-scan)."""
    if not body_bytes:
        return []
    rs_mod = get_rust_accel()
    if rs_mod is not None and hasattr(rs_mod, "parse_scanchains_from_bytes_rs"):
        return _rows_to_parsed_chains(rs_mod.parse_scanchains_from_bytes_rs(bytes(body_bytes)))
    chains: list[ParsedScanChain] = []
    seen_names: set[str] = set()
    cur_tokens: list[str] = []
    text = body_bytes.decode("utf-8", errors="replace")
    for raw_line in text.splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        hash_idx = line.find("#")
        if hash_idx >= 0:
            line = line[:hash_idx].strip()
            if not line:
                continue
        for tok in _TOKEN_RE.findall(line):
            if tok == ";":
                if cur_tokens:
                    parsed = _parse_single_scanchain_stmt(cur_tokens)
                    cur_tokens = []
                    if parsed is not None and parsed.name not in seen_names:
                        seen_names.add(parsed.name)
                        chains.append(parsed)
            else:
                cur_tokens.append(tok)
    if cur_tokens:
        parsed = _parse_single_scanchain_stmt(cur_tokens)
        if parsed is not None and parsed.name not in seen_names:
            seen_names.add(parsed.name)
            chains.append(parsed)
    return chains


def parse_scanchains_from_def(path: Path) -> list[ParsedScanChain]:
    """Parse all `SCANCHAINS` entries from a standalone Scan DEF or inline DEF file."""
    rs_mod = get_rust_accel()
    if rs_mod is not None and hasattr(rs_mod, "parse_scanchains_from_def_rs") and path.is_file():
        return _rows_to_parsed_chains(rs_mod.parse_scanchains_from_def_rs(str(path)))
    chains: list[ParsedScanChain] = []
    seen_names: set[str] = set()
    for stmt in _iter_scanchain_statements(path):
        parsed = _parse_single_scanchain_stmt(stmt)
        if parsed is None:
            continue
        if parsed.name in seen_names:
            continue
        seen_names.add(parsed.name)
        chains.append(parsed)
    return chains
