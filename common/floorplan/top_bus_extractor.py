"""TOP DEF `NETS` streaming helper for corporate TOP bus resolvers (VWP local only).

Bus grouping/naming is NOT inferred here. `iter_top_def_nets()` only streams raw TOP DEF net connectivity
so a corporate `TopBusResolver` (see `top_bus_resolver.py`) can apply company conventions locally.
"""
from __future__ import annotations

from collections.abc import Iterator
import os
from pathlib import Path
import re
from typing import Any

from ._rust_accel import get_rust_accel
from .lef_parser import _iter_raw_chunks
from .top_bus_resolver import TOP_IO_INST

_END_NETS_RE = re.compile(rb"^[ \t]*END[ \t]+NETS\b", re.IGNORECASE | re.MULTILINE)
_NETS_HDR_RE = re.compile(rb"^[ \t]*NETS\b", re.IGNORECASE | re.MULTILINE)
_NET_SKIP_USE_RE = re.compile(rb"\+\s*USE\s+(?:POWER|GROUND|ANALOG)\b", re.IGNORECASE)
_NET_PROP_RE = re.compile(
    rb"\+\s*(?:ROUTED|FIXED|COVER|NOSHIELD|SHIELDNET|VPIN|SUBNET|XTALK|NONDEFAULTRULE|"
    rb"SOURCE|FIXEDBUMP|FREQUENCY|ORIGINAL|USE|PATTERN|ESTCAP|WEIGHT|PROPERTY)\b",
    re.IGNORECASE,
)


def _iter_def_nets_statements(
    def_path: Path,
    net_ranges: list[tuple[int, int]] | None,
    iter_chunks_fn: Any,
) -> Iterator[bytes]:
    """Yield raw DEF `NETS` statements (bytes ending right before `;`, routing section stripped)."""
    if net_ranges:
        with def_path.open("rb") as fh:
            for start_off, end_off in net_ranges:
                fh.seek(start_off)
                remaining = max(0, end_off - start_off)
                buf = b""
                first_chunk = True
                while remaining > 0:
                    rd = min(8 * 1024 * 1024, remaining)
                    chunk = fh.read(rd)
                    if not chunk:
                        break
                    remaining -= len(chunk)
                    buf += chunk
                    if first_chunk:
                        # Skip optional `NETS <count> ;` header if net_ranges started at keyword end
                        semi0 = buf.find(b";")
                        dash0 = buf.find(b"- ")
                        if semi0 >= 0 and (dash0 < 0 or semi0 < dash0):
                            buf = buf[semi0 + 1 :]
                        first_chunk = False
                    last_semi = buf.rfind(b";")
                    if last_semi >= 0:
                        for stmt in buf[:last_semi].split(b";"):
                            yield stmt
                        buf = buf[last_semi + 1 :]
                if buf.strip():
                    yield buf
        return

    # Streaming fallback for `.def.gz` or when `net_ranges` was not pre-indexed
    in_nets = False
    rem = b""
    for chunk in iter_chunks_fn(def_path):
        work = rem + chunk
        pos = 0
        wlen = len(work)
        while pos < wlen:
            if not in_nets:
                m = _NETS_HDR_RE.search(work, pos)
                if not m:
                    keep = min(64, wlen - pos)
                    rem = work[wlen - keep :]
                    pos = wlen
                    break
                semi = work.find(b";", m.end())
                if semi < 0:
                    rem = work[m.start() :]
                    pos = wlen
                    break
                in_nets = True
                pos = semi + 1
                continue
            end_m = _END_NETS_RE.search(work, pos)
            if end_m is None:
                last_semi = work.rfind(b";", pos)
                if last_semi >= pos:
                    for stmt in work[pos:last_semi].split(b";"):
                        yield stmt
                    rem = work[last_semi + 1 :]
                else:
                    rem = work[pos:]
                pos = wlen
                break
            body = work[pos : end_m.start()]
            for stmt in body.split(b";"):
                yield stmt
            in_nets = False
            pos = end_m.end()
            rem = b""
        else:
            rem = b""


def _parse_net_pins_fast(stmt: bytes) -> tuple[bytes, list[tuple[bytes, bytes]]] | None:
    """Extract `(net_name, [(inst, pin), ...])` from a single DEF NET statement (ignoring + ROUTED)."""
    s = stmt.lstrip()
    if not s or not s.startswith(b"-"):
        return None
    if len(s) < 2 or s[1] not in (32, 9, 10, 13):
        return None
    # Skip POWER / GROUND / ANALOG nets immediately
    if b"USE" in s or b"use" in s:
        if _NET_SKIP_USE_RE.search(s):
            return None
    # Strip + ROUTED / + FIXED / + USE / + PROPERTY tail
    pm = _NET_PROP_RE.search(s)
    head = s[: pm.start()] if pm else s
    # Find net name after '-'
    i = 1
    hlen = len(head)
    while i < hlen and head[i] in (32, 9, 10, 13):
        i += 1
    ns = i
    while i < hlen and head[i] not in (32, 9, 10, 13, 40):
        i += 1
    if i <= ns:
        return None
    net_name = head[ns:i]

    conns: list[tuple[bytes, bytes]] = []
    pos = i
    while pos < hlen:
        lp = head.find(b"(", pos)
        if lp < 0:
            break
        rp = head.find(b")", lp + 1)
        if rp < 0:
            break
        toks = head[lp + 1 : rp].split()
        if len(toks) >= 2:
            conns.append((toks[0], toks[1]))
        pos = rp + 1
    if len(conns) < 2:
        return None
    return net_name, conns


def iter_top_def_nets(
    def_path: Path,
    net_ranges: list[tuple[int, int]] | None = None,
    iter_chunks_fn: Any = None,
    workers: int | None = None,
) -> Iterator[tuple[str, tuple[tuple[str, str], ...]]]:
    """Stream TOP DEF signal nets as `(net_name, ((inst, pin), ...))`; DEF `PIN` connections use `TOP_IO_INST`.

    POWER/GROUND/ANALOG nets and routing geometry are skipped. Escapes (`\\`) are removed from names.
    """
    rs_mod = get_rust_accel()
    is_gz = def_path.name.lower().endswith(".gz")
    if (
        rs_mod is not None
        and iter_chunks_fn is None
        and hasattr(rs_mod, "scan_top_def_nets_rs")
    ):
        ranges = list(net_ranges) if net_ranges is not None else []
        if not ranges and not is_gz and hasattr(rs_mod, "index_def_sections_rs"):
            idx = rs_mod.index_def_sections_rs(str(def_path))
            ranges = list(idx.get("net_ranges") or ())
        if ranges or is_gz:
            eff_workers = min(workers or (os.cpu_count() or 4), 16)
            rows = rs_mod.scan_top_def_nets_rs(str(def_path), ranges, eff_workers)
            for net_name, conns in rows:
                yield net_name, tuple((TOP_IO_INST if i == "PIN" else i, p) for i, p in conns)
            return

    def _clean(raw: bytes) -> str:
        return raw.replace(b"\\", b"").decode("utf-8", "replace")

    for stmt in _iter_def_nets_statements(def_path, net_ranges, iter_chunks_fn or _iter_raw_chunks):
        parsed = _parse_net_pins_fast(stmt)
        if parsed is None:
            continue
        net_b, conns = parsed
        yield _clean(net_b), tuple(
            (TOP_IO_INST if inst_b == b"PIN" else _clean(inst_b), _clean(pin_b)) for inst_b, pin_b in conns
        )
