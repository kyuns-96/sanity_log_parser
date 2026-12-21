"""Local Tessent MBIST netlist fanout extractor and BIST group summary helpers.

Split out of `def_lef_parser.py` to isolate NETS fast scanning, fork-pool fanout workers
(`_NETS_FORK_CTX`), reverse BFS pruning from SRAMs, and BIST mapping application.
"""
from __future__ import annotations

from array import array
from bisect import bisect_left
from collections import deque
from hashlib import blake2b
import multiprocessing as mp
import os
from pathlib import Path
import re
import sys
from typing import Any, Iterable

from ._rust_accel import get_rust_accel
from .classifier import MacroClassification
from .def_components_parser import (
    COMP_BLOCK_BYTES,
    _DEFAULT_OUT_PINS_B,
    _END_SEC_RES,
    _MbistMasterIndex,
    _SKIP_SECTIONS,
    _TOP_KW_B_RE,
    _build_mbist_master_index,
    _inst_hash,
)
from .lef_parser import (
    CHUNK_BYTES,
    _COMMENT_B_RE,
    _iter_raw_chunks,
)
from .models import (
    BistGroupSummary,
    FloorplanScene,
    MacroBox,
)

PARALLEL_NETS_MIN_BYTES = 8 * 1024 * 1024  # Use fork workers for >= 8 MiB NETS MBIST extraction
MBIST_STREAM_BLOCK_BYTES = 4 * 1024 * 1024  # 4 MiB NETS chunks for .def.gz pipelined fork pool
MBIST_MAX_FANOUT_DEPTH = 32  # Max combinational hop depth from Tessent MBIST controller outputs to SRAM pins
MBIST_MAX_INTERMEDIATE_FANOUT = 512  # Guard against chip-wide global nets on non-controller intermediate cells

_END_NETS_B_RE = re.compile(rb"^[ \t]*END[ \t]+NETS\b", re.IGNORECASE | re.MULTILINE)
_NET_PIN_CONN_B_RE = re.compile(rb"\(\s*(\S+)\s+(\S+)(?:\s+\+\s*SYNTHESIZED)?\s*\)", re.IGNORECASE)
_NET_PROP_START_B_RE = re.compile(
    rb"\+\s*(?:ROUTED|FIXED|COVER|NOSHIELD|SHIELDNET|VPIN|SUBNET|XTALK|NONDEFAULTRULE|"
    rb"SOURCE|FIXEDBUMP|FREQUENCY|ORIGINAL|USE|PATTERN|ESTCAP|WEIGHT|PROPERTY)\b",
    re.IGNORECASE,
)
_NET_SKIP_USE_B_RE = re.compile(rb"\+\s*USE\s+(?:CLOCK|POWER|GROUND|RESET|ANALOG)\b", re.IGNORECASE)
_MBIST_SUFFIX_STR_RE = re.compile(r"_rtl_tessent_mbist_c(\d+)_controller_inst$", re.IGNORECASE)
_NATURAL_NUM_RE = re.compile(r"(\d+)")


def _natural_group_sort_key(name: str) -> tuple[tuple[int, int | str], ...]:
    return tuple((0, int(tok)) if tok.isdigit() else (1, tok) for tok in _NATURAL_NUM_RE.split(name) if tok)


def _compute_bist_summary(macros: list[MacroBox], die_bbox: tuple[float, float, float, float]) -> list[BistGroupSummary]:
    x0, y0, x1, y1 = die_bbox
    bist_groups: dict[str, list[MacroBox]] = {}
    for m in macros:
        if m.bist_group:
            bist_groups.setdefault(m.bist_group, []).append(m)
    die_diag_manhattan = max((x1 - x0) + (y1 - y0), 1.0)
    bist_summary: list[BistGroupSummary] = []
    for gname, members in sorted(bist_groups.items(), key=lambda kv: _natural_group_sort_key(kv[0])):
        g_llx = min(item.llx for item in members)
        g_lly = min(item.lly for item in members)
        g_urx = max(item.bbox()[2] for item in members)
        g_ury = max(item.bbox()[3] for item in members)
        centers = [((it.llx + it.bbox()[2]) * 0.5, (it.lly + it.bbox()[3]) * 0.5) for it in members]
        max_span = 0.0
        for i in range(len(centers)):
            for j in range(i + 1, len(centers)):
                dist = abs(centers[i][0] - centers[j][0]) + abs(centers[i][1] - centers[j][1])
                if dist > max_span:
                    max_span = dist
        ctrl = next((it.bist_controller for it in members if it.bist_controller), None)
        bist_summary.append(
            BistGroupSummary(
                bist_group=gname,
                controller=ctrl,
                member_count=len(members),
                bbox_um=(round(g_llx, 2), round(g_lly, 2), round(g_urx, 2), round(g_ury, 2)),
                max_manhattan_span_um=round(max_span, 2),
                dispersed_warning=len(members) > 1 and (max_span / die_diag_manhattan) > 0.45,
            )
        )
    return bist_summary


def _compile_mbist_ctrl_re(hierarchy_separator: str) -> re.Pattern[bytes]:
    sep_esc = re.escape(hierarchy_separator.encode("ascii"))
    return re.compile(
        rb"^(.*_rtl_tessent_mbist_c(\d+)_controller_inst)(?:" + sep_esc + rb"|$)",
        re.IGNORECASE,
    )


def _find_end_nets(buf: bytes, start: int) -> re.Match[bytes] | None:
    blen = len(buf)
    search_from = start
    while search_from < blen:
        ep = buf.find(b"NETS", search_from)
        if ep < 0:
            break
        ls = buf.rfind(b"\n", start, ep)
        line_start = (ls + 1) if ls >= 0 else start
        em = _END_NETS_B_RE.search(buf, line_start, min(blen, ep + 8))
        if em is not None:
            return em
        search_from = ep + 4
    if buf.find(b"end nets", start) >= 0 or (
        blen - start <= 131072 and (buf.find(b"nets", start) >= 0 or buf.find(b"Nets", start) >= 0)
    ):
        return _END_NETS_B_RE.search(buf, start)
    return None


def _resolve_mbist_group_names(
    ctrl_to_num: dict[str, str],
    hierarchy_separator: str,
) -> dict[str, str]:
    """Map each Tessent controller module path to `MBIST_C<N>`, adding a prefix only on `<N>` collisions."""
    by_num: dict[str, list[str]] = {}
    for ctrl_path, num_str in ctrl_to_num.items():
        by_num.setdefault(num_str, []).append(ctrl_path)

    result: dict[str, str] = {}
    used_names: set[str] = set()
    for num_str, paths in sorted(by_num.items(), key=lambda kv: _natural_group_sort_key(kv[0])):
        base = f"MBIST_C{num_str}"
        if len(paths) == 1:
            result[paths[0]] = base
            used_names.add(base)
            continue

        sorted_paths = sorted(paths)
        raw_prefixes = [_MBIST_SUFFIX_STR_RE.sub("", p).strip(hierarchy_separator) for p in sorted_paths]
        seg_lists = [[s for s in pref.split(hierarchy_separator) if s] for pref in raw_prefixes]

        common_len = 0
        min_len = min((len(sl) for sl in seg_lists), default=0)
        while common_len < min_len and len({sl[common_len] for sl in seg_lists}) == 1:
            common_len += 1
        trimmed = [sl[common_len:] if len(sl) > common_len else sl[-1:] for sl in seg_lists]

        candidates = [t[0] if t else "" for t in trimmed]
        if len(set(candidates)) < len(sorted_paths):
            candidates = [hierarchy_separator.join(t) if t else raw_prefixes[i] for i, t in enumerate(trimmed)]

        for idx, (ctrl_path, cand) in enumerate(zip(sorted_paths, candidates)):
            label = f"{cand}_{base}" if cand else f"{base}_{idx + 1}"
            label = label[:120]
            if label in used_names:
                suffix = 2
                while f"{label[:112]}_{suffix}" in used_names:
                    suffix += 1
                label = f"{label[:112]}_{suffix}"
            result[ctrl_path] = label
            used_names.add(label)
    return result


_NETS_FORK_CTX: dict[str, Any] = {}


def _skip_net_use_tail(
    block: bytes,
    conn_end: int,
    semi: int,
    has_upper_use: bool,
    has_lower_use: bool,
) -> bool:
    """Return True if DEF NET property tail declares `+ USE CLOCK|POWER|GROUND|RESET|ANALOG` (O(1) fast path for `+ USE SIGNAL`)."""
    find = block.find
    # O(1) fast accept for the ~99% of nets whose `+ USE SIGNAL` appears at the very end or start of properties
    tail_probe_start = semi - 32
    if tail_probe_start < conn_end:
        tail_probe_start = conn_end
    if find(b"+ USE SIGNAL", tail_probe_start, semi) >= 0:
        return False
    head_probe_end = conn_end + 32
    if head_probe_end > semi:
        head_probe_end = semi
    if find(b"+ USE SIGNAL", conn_end, head_probe_end) >= 0:
        return False
    if (has_upper_use and find(b"USE", conn_end, semi) >= 0) or (has_lower_use and find(b"use", conn_end, semi) >= 0):
        return _NET_SKIP_USE_B_RE.search(block, conn_end, semi) is not None
    return False


def _parse_nets_block_fast(
    block: bytes,
    ctx: dict[str, Any],
    edge_src: array,
    edge_dst: array,
    sram_edges: list[tuple[int, int, bytes]],
) -> None:
    """Zero-regex, routing-skipping DEF `NETS` block parser emitting compact 64-bit hash edges."""
    if b"#" in block:
        block = _COMMENT_B_RE.sub(b"", block)

    profiles: tuple[frozenset[bytes], ...] = ctx["profiles"]
    uout_upper: frozenset[bytes] = ctx["univ_out_upper"]
    uin_upper: frozenset[bytes] = ctx["univ_in_upper"]
    default_in_univ: bool = ctx["default_in_univ"]
    ncnc: set[int] = ctx["non_comb_non_ctrl"]
    ctrl_hashes: set[int] = ctx["ctrl_hashes"]
    nssl: set[int] = ctx["non_sram_stop_load"]
    sram_get = ctx["sram_hash_to_idx"].get
    spec_get = ctx["special_profile"].get
    max_fanout = MBIST_MAX_INTERMEDIATE_FANOUT
    def_outs = _DEFAULT_OUT_PINS_B
    ihash = _inst_hash
    es_app = edge_src.append
    ed_app = edge_dst.append
    se_app = sram_edges.append

    has_upper_use = b"USE" in block
    has_lower_use = b"use" in block
    has_any_use = has_upper_use or has_lower_use

    def _is_out_slow(pin_b: bytes, sp_pid: int | None) -> bool:
        pin_clean = pin_b.replace(b"\\", b"") if b"\\" in pin_b else pin_b
        pin_up = pin_clean.upper()
        if sp_pid is None:
            if pin_up in uout_upper:
                return True
            if default_in_univ and b"[" in pin_up:
                bkt = pin_up.find(b"[")
                if bkt > 0:
                    return pin_up[:bkt] in def_outs
            return False
        if sp_pid == 0:
            bkt = pin_up.find(b"[")
            base_p = pin_up[:bkt] if bkt > 0 else pin_up
            return base_p in def_outs
        return pin_up in profiles[sp_pid]

    def _emit_general_pairs(
        pairs: list[tuple[bytes, bytes]],
        conn_end: int,
        semi: int,
    ) -> None:
        drivers: list[int] = []
        valid_loads: list[tuple[int, bytes]] = []
        total_loads = 0
        for raw_inst, raw_pin in pairs:
            inst_b = raw_inst.replace(b"\\", b"") if b"\\" in raw_inst else raw_inst
            if inst_b == b"PIN":
                continue
            ih = ihash(inst_b)
            sp = spec_get(ih)
            if sp is None:
                if raw_pin in uout_upper:
                    is_out = True
                elif raw_pin in uin_upper:
                    is_out = False
                else:
                    is_out = _is_out_slow(raw_pin, None)
            else:
                is_out = _is_out_slow(raw_pin, sp)
            if is_out:
                if ih not in ncnc:
                    drivers.append(ih)
            else:
                total_loads += 1
                if ih not in nssl:
                    valid_loads.append((ih, raw_pin))
        if not drivers or not valid_loads:
            return
        if total_loads > max_fanout:
            drivers = [dh for dh in drivers if dh in ctrl_hashes]
            if not drivers:
                return
        if has_any_use and conn_end < semi and _skip_net_use_tail(block, conn_end, semi, has_upper_use, has_lower_use):
            return
        s_loads: list[tuple[int, bytes]] = []
        c_loads: list[int] = []
        for lh, lpin in valid_loads:
            s_idx = sram_get(lh)
            if s_idx is not None:
                pin_up = lpin.replace(b"\\", b"").upper() if b"\\" in lpin else lpin.upper()
                s_loads.append((s_idx, pin_up))
            else:
                c_loads.append(lh)
        for dh in drivers:
            for s_idx, pin_up in s_loads:
                se_app((dh, s_idx, pin_up))
            for lh in c_loads:
                if lh != dh:
                    es_app(dh)
                    ed_app(lh)

    blen = len(block)
    pos = 0
    find = block.find
    while pos < blen:
        semi = find(b";", pos)
        if semi < 0:
            break
        dash = find(b"-", pos, semi)
        next_pos = semi + 1
        if dash < 0 or dash + 4 >= semi or block[dash + 1] > 32 or (dash > pos and block[dash - 1] > 32):
            pos = next_pos
            continue

        # Fast O(1) MUSTJOIN check (only slice if first byte after '- ' is M/m or whitespace)
        b_after = block[dash + 2]
        if b_after in (77, 109, 32, 9, 10, 13):
            head = block[dash + 2 : min(semi, dash + 32)].lstrip()
            if len(head) >= 8 and head[:8].upper() == b"MUSTJOIN" and (len(head) == 8 or head[8] <= 32):
                pos = next_pos
                continue

        # Locate end of pin connections without scanning multi-KB `+ ROUTED` geometry
        plus = find(b"+", dash + 2, semi)
        if plus > 0:
            b1 = block[plus + 1] if plus + 1 < semi else 0
            b2 = block[plus + 2] if plus + 2 < semi else 0
            if (
                block[plus - 1] == 92
                or b1 in (83, 115)
                or (b1 in (32, 9, 10, 13) and b2 in (83, 115, 32, 9, 10, 13))
            ):
                if block[plus - 1] == 92 or b"SYNTHESIZED" in block[plus : min(semi, plus + 24)].upper():
                    pm = _NET_PROP_START_B_RE.search(block, dash + 2, semi)
                    while pm is not None and pm.start() > dash + 2 and block[pm.start() - 1] == 92:
                        pm = _NET_PROP_START_B_RE.search(block, pm.end(), semi)
                    conn_end = pm.start() if pm is not None else semi
                else:
                    conn_end = plus
            else:
                conn_end = plus
        else:
            conn_end = semi

        lp = find(b"(", dash + 2, conn_end)
        while lp > dash + 2 and block[lp - 1] == 92:
            lp = find(b"(", lp + 1, conn_end)
        if lp < 0:
            pos = next_pos
            continue

        toks = block[lp:conn_end].split()
        nt = len(toks)

        # === Ultra-fast 2-pin net path (~50-65% of PnR nets; zero list allocations) ===
        if nt == 8 and toks[0] == b"(" and toks[3] == b")" and toks[4] == b"(" and toks[7] == b")":
            i0 = toks[1]
            i1 = toks[5]
            if i0 != b"PIN" and i1 != b"PIN":
                if b"\\" in i0:
                    i0 = i0.replace(b"\\", b"")
                if b"\\" in i1:
                    i1 = i1.replace(b"\\", b"")
                if i0 != b"PIN" and i1 != b"PIN":
                    h0 = ihash(i0)
                    h1 = ihash(i1)
                    p0 = toks[2]
                    p1 = toks[6]
                    sp0 = spec_get(h0)
                    if sp0 is None:
                        o0 = True if p0 in uout_upper else (False if p0 in uin_upper else _is_out_slow(p0, None))
                    else:
                        o0 = _is_out_slow(p0, sp0)
                    sp1 = spec_get(h1)
                    if sp1 is None:
                        o1 = True if p1 in uout_upper else (False if p1 in uin_upper else _is_out_slow(p1, None))
                    else:
                        o1 = _is_out_slow(p1, sp1)
                    if o0 != o1:
                        if o1:
                            h0, h1 = h1, h0
                            p1 = p0
                        if h0 not in ncnc and h1 not in nssl and h1 != h0:
                            if not (
                                has_any_use
                                and conn_end < semi
                                and _skip_net_use_tail(block, conn_end, semi, has_upper_use, has_lower_use)
                            ):
                                s_idx = sram_get(h1)
                                if s_idx is not None:
                                    pin_up = p1.replace(b"\\", b"").upper() if b"\\" in p1 else p1.upper()
                                    se_app((h0, s_idx, pin_up))
                                else:
                                    es_app(h0)
                                    ed_app(h1)
            pos = next_pos
            continue

        # === Fast 3-pin single-driver net path (~15-25% of PnR nets; zero list allocations) ===
        if (
            nt == 12
            and toks[0] == b"("
            and toks[3] == b")"
            and toks[4] == b"("
            and toks[7] == b")"
            and toks[8] == b"("
            and toks[11] == b")"
        ):
            i0, p0, i1, p1, i2, p2 = toks[1], toks[2], toks[5], toks[6], toks[9], toks[10]
            if i0 != b"PIN" and i1 != b"PIN" and i2 != b"PIN":
                if b"\\" in i0:
                    i0 = i0.replace(b"\\", b"")
                if b"\\" in i1:
                    i1 = i1.replace(b"\\", b"")
                if b"\\" in i2:
                    i2 = i2.replace(b"\\", b"")
                if i0 != b"PIN" and i1 != b"PIN" and i2 != b"PIN":
                    h0 = ihash(i0)
                    h1 = ihash(i1)
                    h2 = ihash(i2)
                    sp0 = spec_get(h0)
                    o0 = (
                        (True if p0 in uout_upper else (False if p0 in uin_upper else _is_out_slow(p0, None)))
                        if sp0 is None
                        else _is_out_slow(p0, sp0)
                    )
                    sp1 = spec_get(h1)
                    o1 = (
                        (True if p1 in uout_upper else (False if p1 in uin_upper else _is_out_slow(p1, None)))
                        if sp1 is None
                        else _is_out_slow(p1, sp1)
                    )
                    sp2 = spec_get(h2)
                    o2 = (
                        (True if p2 in uout_upper else (False if p2 in uin_upper else _is_out_slow(p2, None)))
                        if sp2 is None
                        else _is_out_slow(p2, sp2)
                    )
                    n_out = o0 + o1 + o2
                    if n_out == 0 or n_out == 3:
                        pos = next_pos
                        continue
                    if n_out == 1:
                        if o0:
                            dh, lh1, lp1, lh2, lp2 = h0, h1, p1, h2, p2
                        elif o1:
                            dh, lh1, lp1, lh2, lp2 = h1, h0, p0, h2, p2
                        else:
                            dh, lh1, lp1, lh2, lp2 = h2, h0, p0, h1, p1
                        if dh not in ncnc:
                            ok1 = lh1 not in nssl and lh1 != dh
                            ok2 = lh2 not in nssl and lh2 != dh
                            if (ok1 or ok2) and not (
                                has_any_use
                                and conn_end < semi
                                and _skip_net_use_tail(block, conn_end, semi, has_upper_use, has_lower_use)
                            ):
                                if ok1:
                                    si1 = sram_get(lh1)
                                    if si1 is not None:
                                        se_app((dh, si1, lp1.replace(b"\\", b"").upper() if b"\\" in lp1 else lp1.upper()))
                                    else:
                                        es_app(dh)
                                        ed_app(lh1)
                                if ok2:
                                    si2 = sram_get(lh2)
                                    if si2 is not None:
                                        se_app((dh, si2, lp2.replace(b"\\", b"").upper() if b"\\" in lp2 else lp2.upper()))
                                    else:
                                        es_app(dh)
                                        ed_app(lh2)
                        pos = next_pos
                        continue

        # === Fast space-separated N-pin net path ===
        if (nt & 3) == 0 and nt >= 8 and toks[0] == b"(" and toks[3] == b")":
            ok_fmt = True
            for k in range(0, nt, 4):
                if toks[k] != b"(" or toks[k + 3] != b")":
                    ok_fmt = False
                    break
            if ok_fmt:
                drivers: list[int] = []
                valid_loads: list[tuple[int, bytes]] = []
                total_loads = 0
                for k in range(0, nt, 4):
                    raw_i = toks[k + 1]
                    if raw_i == b"PIN":
                        continue
                    inst_b = raw_i.replace(b"\\", b"") if b"\\" in raw_i else raw_i
                    if inst_b == b"PIN":
                        continue
                    raw_p = toks[k + 2]
                    ih = ihash(inst_b)
                    sp = spec_get(ih)
                    if sp is None:
                        is_out = True if raw_p in uout_upper else (False if raw_p in uin_upper else _is_out_slow(raw_p, None))
                    else:
                        is_out = _is_out_slow(raw_p, sp)
                    if is_out:
                        if ih not in ncnc:
                            drivers.append(ih)
                    else:
                        total_loads += 1
                        if ih not in nssl:
                            valid_loads.append((ih, raw_p))
                if drivers and valid_loads:
                    if total_loads > max_fanout:
                        drivers = [dh for dh in drivers if dh in ctrl_hashes]
                    if drivers and not (
                        has_any_use
                        and conn_end < semi
                        and _skip_net_use_tail(block, conn_end, semi, has_upper_use, has_lower_use)
                    ):
                        s_loads: list[tuple[int, bytes]] = []
                        c_loads: list[int] = []
                        for lh, lpin in valid_loads:
                            s_idx = sram_get(lh)
                            if s_idx is not None:
                                pin_up = lpin.replace(b"\\", b"").upper() if b"\\" in lpin else lpin.upper()
                                s_loads.append((s_idx, pin_up))
                            else:
                                c_loads.append(lh)
                        for dh in drivers:
                            for s_idx, pin_up in s_loads:
                                se_app((dh, s_idx, pin_up))
                            for lh in c_loads:
                                if lh != dh:
                                    es_app(dh)
                                    ed_app(lh)
                pos = next_pos
                continue

        # === Exact regex fallback for non-spaced `(inst pin)` or `+ SYNTHESIZED` ===
        conns = _NET_PIN_CONN_B_RE.findall(block[lp:conn_end])
        if len(conns) >= 2:
            _emit_general_pairs(conns, conn_end, semi)
        pos = next_pos


def _fork_parse_nets_range(args: tuple[int, int]) -> tuple[array, array, list[tuple[int, int, bytes]]]:
    start_off, end_off = args
    ctx = _NETS_FORK_CTX
    def_path: Path = ctx["def_path"]
    edge_src = array("q")
    edge_dst = array("q")
    sram_edges: list[tuple[int, int, bytes]] = []
    rem = b""
    pos = start_off
    with def_path.open("rb") as f:
        f.seek(start_off)
        while pos < end_off:
            chunk = f.read(min(COMP_BLOCK_BYTES, end_off - pos))
            if not chunk:
                break
            pos += len(chunk)
            buf = (rem + chunk) if rem else chunk
            last_semi = buf.rfind(b";")
            if last_semi < 0:
                rem = buf
                continue
            _parse_nets_block_fast(buf[: last_semi + 1], ctx, edge_src, edge_dst, sram_edges)
            rem = buf[last_semi + 1 :]
    if rem.strip():
        _parse_nets_block_fast(rem, ctx, edge_src, edge_dst, sram_edges)
    return edge_src, edge_dst, sram_edges


def _iter_semi_subblocks(data: bytes, target_size: int = MBIST_STREAM_BLOCK_BYTES) -> Iterable[bytes]:
    """Yield semicolon-aligned sub-blocks of ~`target_size` bytes so streaming chunks fan out across workers."""
    n = len(data)
    if n <= target_size:
        if data:
            yield data
        return
    pos = 0
    while pos < n:
        end = pos + target_size
        if end >= n:
            yield data[pos:]
            break
        semi = data.find(b";", end)
        if semi < 0:
            yield data[pos:]
            break
        yield data[pos : semi + 1]
        pos = semi + 1


def _fork_parse_nets_block(block: bytes) -> tuple[array, array, list[tuple[int, int, bytes]]]:
    ctx = _NETS_FORK_CTX
    edge_src = array("q")
    edge_dst = array("q")
    sram_edges: list[tuple[int, int, bytes]] = []
    _parse_nets_block_fast(block, ctx, edge_src, edge_dst, sram_edges)
    return edge_src, edge_dst, sram_edges


def _split_semicolon_ranges(
    def_path: Path,
    ranges: list[tuple[int, int]],
    n_workers: int,
    min_slice_bytes: int = 4 * 1024 * 1024,
) -> list[tuple[int, int]]:
    """Split file byte ranges into semicolon-aligned worker slices (handles arbitrarily long routed statements)."""
    sub_ranges: list[tuple[int, int]] = []
    with def_path.open("rb") as f:
        for r_start, r_end in ranges:
            span = r_end - r_start
            if span <= 0:
                continue
            actual_w = max(1, min(n_workers, span // min_slice_bytes or 1))
            cuts = [r_start]
            for wi in range(1, actual_w):
                approx = r_start + (span * wi) // actual_w
                if approx <= cuts[-1]:
                    continue
                f.seek(approx)
                probe_pos = approx
                found_cut = -1
                while probe_pos < r_end:
                    probe = f.read(min(262144, r_end - probe_pos))
                    if not probe:
                        break
                    so = probe.find(b";")
                    if so >= 0:
                        found_cut = probe_pos + so + 1
                        break
                    probe_pos += len(probe)
                if found_cut > cuts[-1] and found_cut < r_end:
                    cuts.append(found_cut)
            cuts.append(r_end)
            for i in range(len(cuts) - 1):
                if cuts[i + 1] > cuts[i]:
                    sub_ranges.append((cuts[i], cuts[i + 1]))
    return sub_ranges


def _prepare_mbist_nets_ctx(
    *,
    def_path: Path,
    macros: list[MacroBox],
    controller_cells: dict[bytes, tuple[str, str]],
    seq_hashes: set[int],
    exc_inst_profile: dict[int, int],
    mbist_index: _MbistMasterIndex,
) -> tuple[dict[str, Any], list[str]] | None:
    """Build compact read-only worker context for parallel DEF `NETS` MBIST extraction."""
    if not controller_cells or not macros:
        return None
    ihash = _inst_hash
    target_sram_list: list[str] = []
    sram_hash_to_idx: dict[int, int] = {}
    macro_hashes: set[int] = set()
    special_profile: dict[int, int] = dict(exc_inst_profile)

    for m in macros:
        ib = m.inst_name.encode("utf-8")
        mh = ihash(ib)
        macro_hashes.add(mh)
        special_profile[mh] = mbist_index.macro_pid(m.master)
        if m.kind == "sram" and not m.bist_group and mh not in sram_hash_to_idx:
            sram_hash_to_idx[mh] = len(target_sram_list)
            target_sram_list.append(m.inst_name)

    if not target_sram_list:
        return None

    ctrl_hashes = {ihash(c_inst_b) for c_inst_b in controller_cells}
    non_comb_non_ctrl = (seq_hashes | macro_hashes) - ctrl_hashes
    non_sram_stop_load = (seq_hashes | macro_hashes | ctrl_hashes) - set(sram_hash_to_idx.keys())
    ctx: dict[str, Any] = {
        "def_path": def_path,
        "profiles": mbist_index.profiles,
        "univ_out_upper": mbist_index.univ_out_upper,
        "univ_in_upper": mbist_index.univ_in_upper,
        "default_in_univ": mbist_index.default_in_univ,
        "non_comb_non_ctrl": non_comb_non_ctrl,
        "ctrl_hashes": ctrl_hashes,
        "non_sram_stop_load": non_sram_stop_load,
        "sram_hash_to_idx": sram_hash_to_idx,
        "special_profile": special_profile,
    }
    return ctx, target_sram_list


def _inst_hash_blake2b(b: bytes) -> int:
    """Deterministic 64-bit signed hash matching Rust `util::inst_hash64`."""
    return int.from_bytes(blake2b(b, digest_size=8).digest(), "little", signed=True)


def _solve_mbist_from_edges(
    edge_parts: list[tuple[array, array, list[tuple[int, int, bytes]]]],
    *,
    target_sram_list: list[str],
    controller_cells: dict[bytes, tuple[str, str]],
    hierarchy_separator: str,
    inst_hash_fn: Any = None,
) -> dict[str, tuple[str, str]]:
    """Prune combinational graph via 1 reverse BFS from SRAMs, then run exact per-controller forward BFS."""
    pin_vocab: dict[bytes, int] = {}
    sram_adj: dict[int, list[tuple[int, int]]] = {}
    for _, _, s_part in edge_parts:
        for src_h, s_idx, pin_up in s_part:
            pid_v = pin_vocab.get(pin_up)
            if pid_v is None:
                pid_v = len(pin_vocab)
                pin_vocab[pin_up] = pid_v
            sram_adj.setdefault(src_h, []).append((s_idx, pid_v))

    if not sram_adj:
        return {}

    # Build single reverse adjacency map (dst -> src) across all worker edge arrays
    rev_adj: dict[int, int | list[int]] = {}
    rev_get = rev_adj.get
    _list = list
    for es_part, ed_part, _ in edge_parts:
        for s_h, d_h in zip(es_part, ed_part):
            cur = rev_get(d_h)
            if cur is None:
                rev_adj[d_h] = s_h
            elif type(cur) is _list:
                cur.append(s_h)
            else:
                rev_adj[d_h] = [cur, s_h]

    # Reverse BFS from SRAM direct drivers (<= MBIST_MAX_FANOUT_DEPTH) keeps ONLY SRAM-reaching subgraph
    rdist: dict[int, int] = {u: 0 for u in sram_adj}
    rq: deque[int] = deque(sram_adj.keys())
    fwd_sub: dict[int, list[int]] = {}
    while rq:
        v = rq.popleft()
        rd = rdist[v]
        if rd >= MBIST_MAX_FANOUT_DEPTH:
            continue
        preds = rev_get(v)
        if preds is None:
            continue
        nxt_rd = rd + 1
        if type(preds) is _list:
            for u in preds:
                fwd_sub.setdefault(u, []).append(v)
                if u not in rdist:
                    rdist[u] = nxt_rd
                    rq.append(u)
        else:
            u = preds  # type: ignore[assignment]
            fwd_sub.setdefault(u, []).append(v)
            if u not in rdist:
                rdist[u] = nxt_rd
                rq.append(u)
    del rev_adj

    ihash = inst_hash_fn or _inst_hash
    ctrl_seeds: dict[str, list[int]] = {}
    ctrl_to_num: dict[str, str] = {}
    for c_inst_b, (c_path, num_str) in controller_cells.items():
        ch = ihash(c_inst_b)
        if ch in rdist:
            ctrl_seeds.setdefault(c_path, []).append(ch)
            ctrl_to_num[c_path] = num_str
    if not ctrl_seeds:
        return {}

    # Exact directed combinational forward BFS per controller over the pruned SRAM-reaching subgraph
    sram_candidates: dict[int, list[tuple[int, int, str]]] = {}
    for ctrl_path, seeds in sorted(ctrl_seeds.items()):
        visited: set[int] = set()
        q: deque[tuple[int, int]] = deque()
        for sid in seeds:
            if sid not in visited:
                visited.add(sid)
                q.append((sid, 0))

        sram_pins_hit: dict[int, set[int]] = {}
        sram_min_depth: dict[int, int] = {}
        while q:
            u, depth = q.popleft()
            s_hits = sram_adj.get(u)
            if s_hits:
                hit_depth = depth + 1
                for s_idx, p_id in s_hits:
                    sram_pins_hit.setdefault(s_idx, set()).add(p_id)
                    prev_d = sram_min_depth.get(s_idx)
                    if prev_d is None or hit_depth < prev_d:
                        sram_min_depth[s_idx] = hit_depth
            if depth >= MBIST_MAX_FANOUT_DEPTH:
                continue
            nbrs = fwd_sub.get(u)
            if nbrs:
                nxt_depth = depth + 1
                for v in nbrs:
                    if v not in visited:
                        visited.add(v)
                        q.append((v, nxt_depth))

        for s_idx, pins_hit in sram_pins_hit.items():
            sram_candidates.setdefault(s_idx, []).append((len(pins_hit), sram_min_depth[s_idx], ctrl_path))

    if not sram_candidates:
        return {}

    sram_winner: dict[int, str] = {}
    active_ctrl_to_num: dict[str, str] = {}
    for s_idx, cands in sram_candidates.items():
        # Highest distinct SRAM pin count -> shortest combinational hop depth -> deterministic controller path
        cands.sort(key=lambda item: (-item[0], item[1], item[2]))
        winner_ctrl = cands[0][2]
        sram_winner[s_idx] = winner_ctrl
        active_ctrl_to_num[winner_ctrl] = ctrl_to_num[winner_ctrl]

    group_names = _resolve_mbist_group_names(active_ctrl_to_num, hierarchy_separator)
    out: dict[str, tuple[str, str]] = {}
    for s_idx, winner_ctrl in sram_winner.items():
        out[target_sram_list[s_idx]] = (group_names[winner_ctrl], winner_ctrl[:256])
    return out


def _extract_tessent_bist_from_def_rust(
    def_path: Path,
    *,
    macros: list[MacroBox],
    controller_cells: dict[bytes, tuple[str, str]],
    net_ranges: list[tuple[int, int]],
    hierarchy_separator: str,
    workers: int | None,
    mbist_index: _MbistMasterIndex,
    seq_hashes_bytes: bytes,
    exc_hashes_bytes: bytes,
    exc_pids_bytes: bytes,
) -> dict[str, tuple[str, str]]:
    """Rust-accelerated parallel MBIST NETS fanout scanner using deterministic blake2b instance hashes."""
    rs_mod = get_rust_accel()
    if rs_mod is None or not hasattr(rs_mod, "scan_def_mbist_nets_rs") or not controller_cells or not macros:
        return {}
    target_sram_list: list[str] = []
    target_sram_bytes: list[bytes] = []
    seen_srams: set[str] = set()
    macro_seq = array("q")
    macro_exc_h = array("q")
    macro_exc_p = array("I")
    for m in macros:
        ib = m.inst_name.encode("utf-8")
        mh = _inst_hash_blake2b(ib)
        macro_seq.append(mh)
        macro_exc_h.append(mh)
        macro_exc_p.append(mbist_index.macro_pid(m.master))
        if m.kind == "sram" and not m.bist_group and m.inst_name not in seen_srams:
            seen_srams.add(m.inst_name)
            target_sram_list.append(m.inst_name)
            target_sram_bytes.append(ib)
    if not target_sram_list:
        return {}

    if sys.byteorder != "little":
        macro_seq.byteswap()
        macro_exc_h.byteswap()
        macro_exc_p.byteswap()
    all_seq_b = seq_hashes_bytes + macro_seq.tobytes()
    all_exc_h_b = exc_hashes_bytes + macro_exc_h.tobytes()
    all_exc_p_b = exc_pids_bytes + macro_exc_p.tobytes()

    ctrl_names = list(controller_cells.keys())
    profiles_in = [list(p) for p in mbist_index.profiles]
    uout_in = list(mbist_index.univ_out_upper)
    uin_in = list(mbist_index.univ_in_upper)
    eff_workers = min(workers or (os.cpu_count() or 4), 16)

    if not net_ranges and not str(def_path).lower().endswith(".gz"):
        return {}
    if hasattr(rs_mod, "solve_def_mbist_nets_rs"):
        ctrl_paths = [controller_cells[cn][0] for cn in ctrl_names]
        ctrl_to_num = {c_path: num_str for c_path, num_str in controller_cells.values()}
        winners = rs_mod.solve_def_mbist_nets_rs(
            str(def_path),
            list(net_ranges),
            target_sram_bytes,
            ctrl_names,
            ctrl_paths,
            all_seq_b,
            all_exc_h_b,
            all_exc_p_b,
            profiles_in,
            uout_in,
            uin_in,
            bool(mbist_index.default_in_univ),
            MBIST_MAX_INTERMEDIATE_FANOUT,
            MBIST_MAX_FANOUT_DEPTH,
            eff_workers,
        )
        if not winners:
            return {}
        active_ctrl_to_num = {winner_ctrl: ctrl_to_num[winner_ctrl] for _, winner_ctrl in winners}
        group_names = _resolve_mbist_group_names(active_ctrl_to_num, hierarchy_separator)
        return {
            target_sram_list[s_idx]: (group_names[winner_ctrl], winner_ctrl[:256])
            for s_idx, winner_ctrl in winners
        }

    rs_res = rs_mod.scan_def_mbist_nets_rs(
        str(def_path),
        list(net_ranges),
        target_sram_bytes,
        ctrl_names,
        all_seq_b,
        all_exc_h_b,
        all_exc_p_b,
        profiles_in,
        uout_in,
        uin_in,
        bool(mbist_index.default_in_univ),
        MBIST_MAX_INTERMEDIATE_FANOUT,
        eff_workers,
    )
    es = array("q")
    ed = array("q")
    es.frombytes(rs_res["edge_src_bytes"])
    ed.frombytes(rs_res["edge_dst_bytes"])
    if sys.byteorder != "little":
        es.byteswap()
        ed.byteswap()
    se: list[tuple[int, int, bytes]] = [
        (int(dh), int(s_idx), bytes(pin_up)) for dh, s_idx, pin_up in rs_res["sram_edges"]
    ]
    return _solve_mbist_from_edges(
        [(es, ed, se)],
        target_sram_list=target_sram_list,
        controller_cells=controller_cells,
        hierarchy_separator=hierarchy_separator,
        inst_hash_fn=_inst_hash_blake2b,
    )


def _extract_tessent_bist_from_def(
    def_path: Path,
    *,
    lef_macros: dict[str, dict[str, Any]],
    master_seed: dict[bytes, tuple[float, float, float, int, int, int, int] | MacroClassification | Literal[False]],
    macros: list[MacroBox],
    controller_cells: dict[bytes, tuple[str, str]],
    comp_ranges: list[tuple[int, int]],
    net_ranges: list[tuple[int, int]],
    hierarchy_separator: str,
    workers: int | None = None,
    mbist_index: _MbistMasterIndex | None = None,
    seq_hashes: set[int] | None = None,
    exc_inst_profile: dict[int, int] | None = None,
) -> dict[str, tuple[str, str]]:
    """Locally trace directed combinational fanout from Tessent MBIST controllers to `kind == 'sram'` macros.

    Runs strictly locally on VWP using DEF `COMPONENTS` + `NETS` and LEF `PIN DIRECTION`;
    no raw netlist or leaf FF instance names are exported — only `(bist_group, controller_module_path)`.
    """
    if not controller_cells or not macros:
        return {}
    if comp_ranges and not net_ranges:
        # Uncompressed DEF has no NETS section at all
        return {}

    if mbist_index is None:
        mbist_index = _build_mbist_master_index(lef_macros, dict(master_seed))

    # Standalone fallback: if caller didn't supply Pass 1 sequential/exception index, scan COMPONENTS once
    if seq_hashes is None or exc_inst_profile is None:
        seq_hashes = set()
        exc_inst_profile = {}
        macro_inst_hashes = {_inst_hash(m.inst_name.encode("utf-8")) for m in macros}
        mcode_cache: dict[bytes, int] = {}

        def _index_comp_fallback(block: bytes) -> None:
            if b"#" in block:
                block = _COMMENT_B_RE.sub(b"", block)
            ihash = _inst_hash
            for st in block.split(b";"):
                st_s = st.lstrip()
                if len(st_s) < 5 or st_s[0] != 45 or st_s[1] > 32:
                    continue
                head = st_s[2:].split(None, 2)
                if len(head) < 2:
                    continue
                mb = head[1]
                mc = mcode_cache.get(mb)
                if mc is None:
                    sv = master_seed.get(mb)
                    if sv is False or isinstance(sv, MacroClassification):
                        mc = -1
                    elif isinstance(sv, tuple):
                        mc = sv[3]
                    else:
                        mc = mbist_index.classify_master_bytes(mb)
                    mcode_cache[mb] = mc
                if mc <= 0:
                    continue
                raw_ib = head[0]
                ib = raw_ib.replace(b"\\", b"") if b"\\" in raw_ib else raw_ib
                ih = ihash(ib)
                if ih in macro_inst_hashes:
                    continue
                if mc & 1:
                    seq_hashes.add(ih)
                if mc >= 2:
                    exc_inst_profile[ih] = (mc >> 1) - 1

        if comp_ranges:
            with def_path.open("rb") as f:
                for r_start, r_end in comp_ranges:
                    if r_end <= r_start:
                        continue
                    f.seek(r_start)
                    pos = r_start
                    rem = b""
                    while pos < r_end:
                        chunk = f.read(min(COMP_BLOCK_BYTES, r_end - pos))
                        if not chunk:
                            break
                        pos += len(chunk)
                        buf = (rem + chunk) if rem else chunk
                        ls = buf.rfind(b";")
                        if ls < 0:
                            rem = buf
                            continue
                        _index_comp_fallback(buf[: ls + 1])
                        rem = buf[ls + 1 :]
                    if rem.strip():
                        _index_comp_fallback(rem)
        else:
            s_mode: bytes = b"TOP"
            s_skip_end: bytes = b""
            s_rem = b""
            s_buf = b""
            for chunk in _iter_raw_chunks(def_path, CHUNK_BYTES):
                s_buf = s_buf + chunk
                pos = 0
                blen = len(s_buf)
                saw_comp = False
                while pos < blen:
                    if s_mode == b"SKIP":
                        ep = s_buf.find(s_skip_end, pos)
                        if ep < 0:
                            s_buf = s_buf[blen - min(64, blen - pos) :]
                            break
                        nl = s_buf.find(b"\n", ep + len(s_skip_end))
                        pos = (nl + 1) if nl >= 0 else (ep + len(s_skip_end))
                        s_mode = b"TOP"
                        continue
                    if s_mode == b"COMPONENTS":
                        rem_len = len(s_rem)
                        work = (s_rem + s_buf[pos:]) if rem_len else s_buf[pos:]
                        em = _END_SEC_RES[b"COMPONENTS"].search(work)
                        if em is None:
                            ls = work.rfind(b";")
                            if ls >= 0:
                                _index_comp_fallback(work[: ls + 1])
                                s_rem = work[ls + 1 :]
                            else:
                                s_rem = work
                            s_buf = b""
                            break
                        s_rem = b""
                        if em.start() > 0:
                            _index_comp_fallback(work[: em.start()])
                        saw_comp = True
                        s_mode = b"TOP"
                        pos += max(0, em.end() - rem_len)
                        continue
                    km = _TOP_KW_B_RE.search(s_buf, pos)
                    if km is None:
                        s_buf = s_buf[blen - min(64, blen - pos) :]
                        break
                    kw = km.group(1).upper()
                    if kw == b"COMPONENTS":
                        semi = s_buf.find(b";", km.end())
                        if semi < 0:
                            s_buf = s_buf[km.start() :]
                            break
                        pos = semi + 1
                        s_rem = b""
                        s_mode = b"COMPONENTS"
                        continue
                    if kw in _SKIP_SECTIONS:
                        s_skip_end = _SKIP_SECTIONS[kw]
                        pos = km.end()
                        s_mode = b"SKIP"
                        continue
                    if kw in _END_SEC_RES:
                        s_skip_end = b"END " + kw
                        pos = km.end()
                        s_mode = b"SKIP"
                        continue
                    pos = km.end()
                else:
                    s_buf = b""
                if saw_comp:
                    break

    prep = _prepare_mbist_nets_ctx(
        def_path=def_path,
        macros=macros,
        controller_cells=controller_cells,
        seq_hashes=seq_hashes,
        exc_inst_profile=exc_inst_profile,
        mbist_index=mbist_index,
    )
    if prep is None:
        return {}
    nets_ctx, target_sram_list = prep

    n_workers = min(workers or (os.cpu_count() or 4), 16)
    can_fork_nets = (
        sys.platform.startswith("linux")
        and "fork" in mp.get_all_start_methods()
        and n_workers >= 2
    )

    edge_parts: list[tuple[array, array, list[tuple[int, int, bytes]]]] = []
    if net_ranges:
        total_net_bytes = sum(max(0, r_end - r_start) for r_start, r_end in net_ranges)
        if can_fork_nets and total_net_bytes >= PARALLEL_NETS_MIN_BYTES:
            sub_ranges = _split_semicolon_ranges(def_path, net_ranges, n_workers, min_slice_bytes=4 * 1024 * 1024)
            _NETS_FORK_CTX.clear()
            _NETS_FORK_CTX.update(nets_ctx)
            try:
                ctx_mp = mp.get_context("fork")
                with ctx_mp.Pool(processes=min(len(sub_ranges), n_workers)) as pool:
                    edge_parts = pool.map(_fork_parse_nets_range, sub_ranges)
            finally:
                _NETS_FORK_CTX.clear()
        else:
            _NETS_FORK_CTX.clear()
            _NETS_FORK_CTX.update(nets_ctx)
            try:
                for rng in net_ranges:
                    if rng[1] > rng[0]:
                        edge_parts.append(_fork_parse_nets_range(rng))
            finally:
                _NETS_FORK_CTX.clear()
    else:
        # Rare `.def.gz` fallback when NETS appeared before COMPONENTS (Pass 1 already indexed COMPONENTS)
        s_mode = b"TOP"
        s_skip_end = b""
        s_rem = b""
        s_buf = b""
        saw_nets = False
        pool_obj: Any = None
        in_flight: deque[Any] = deque()
        max_inflight = n_workers * 2
        inline_es = array("q")
        inline_ed = array("q")
        inline_se: list[tuple[int, int, bytes]] = []

        def _dispatch_nets_chunk(chunk_b: bytes) -> None:
            if not chunk_b:
                return
            if pool_obj is not None:
                for sub_b in _iter_semi_subblocks(chunk_b, MBIST_STREAM_BLOCK_BYTES):
                    in_flight.append(pool_obj.apply_async(_fork_parse_nets_block, (sub_b,)))
                    while len(in_flight) >= max_inflight:
                        edge_parts.append(in_flight.popleft().get())
            else:
                _parse_nets_block_fast(chunk_b, nets_ctx, inline_es, inline_ed, inline_se)

        try:
            for chunk in _iter_raw_chunks(def_path, CHUNK_BYTES):
                s_buf = s_buf + chunk
                pos = 0
                blen = len(s_buf)
                while pos < blen:
                    if s_mode == b"SKIP":
                        ep = s_buf.find(s_skip_end, pos)
                        if ep < 0:
                            s_buf = s_buf[blen - min(64, blen - pos) :]
                            break
                        nl = s_buf.find(b"\n", ep + len(s_skip_end))
                        pos = (nl + 1) if nl >= 0 else (ep + len(s_skip_end))
                        s_mode = b"TOP"
                        continue
                    if s_mode == b"NETS":
                        rem_len = len(s_rem)
                        work = (s_rem + s_buf[pos:]) if rem_len else s_buf[pos:]
                        em = _find_end_nets(work, 0)
                        if em is None:
                            ls = work.rfind(b";")
                            if ls >= 0:
                                _dispatch_nets_chunk(work[: ls + 1])
                                s_rem = work[ls + 1 :]
                            else:
                                s_rem = work
                            s_buf = b""
                            break
                        s_rem = b""
                        if em.start() > 0:
                            _dispatch_nets_chunk(work[: em.start()])
                        saw_nets = True
                        pos += max(0, em.end() - rem_len)
                        s_mode = b"TOP"
                        continue

                    km = _TOP_KW_B_RE.search(s_buf, pos)
                    if km is None:
                        s_buf = s_buf[blen - min(64, blen - pos) :]
                        break
                    kw = km.group(1).upper()
                    if kw == b"NETS":
                        semi = s_buf.find(b";", km.end())
                        if semi < 0:
                            s_buf = s_buf[km.start() :]
                            break
                        if can_fork_nets and pool_obj is None:
                            _NETS_FORK_CTX.clear()
                            _NETS_FORK_CTX.update(nets_ctx)
                            pool_obj = mp.get_context("fork").Pool(processes=n_workers)
                        pos = semi + 1
                        s_rem = b""
                        s_mode = b"NETS"
                        continue
                    if kw in _SKIP_SECTIONS:
                        s_skip_end = _SKIP_SECTIONS[kw]
                        pos = km.end()
                        s_mode = b"SKIP"
                        continue
                    if kw in _END_SEC_RES:
                        s_skip_end = b"END " + kw
                        pos = km.end()
                        s_mode = b"SKIP"
                        continue
                    pos = km.end()
                else:
                    s_buf = b""
                if saw_nets:
                    break
            while in_flight:
                edge_parts.append(in_flight.popleft().get())
        finally:
            if pool_obj is not None:
                pool_obj.close()
                pool_obj.join()
            _NETS_FORK_CTX.clear()
        if inline_es or inline_se:
            edge_parts.append((inline_es, inline_ed, inline_se))

    return _solve_mbist_from_edges(
        edge_parts,
        target_sram_list=target_sram_list,
        controller_cells=controller_cells,
        hierarchy_separator=hierarchy_separator,
    )


def apply_bist_map_to_scene(
    scene: FloorplanScene,
    bist_map: dict[str, dict[str, str | None] | str] | None,
) -> FloorplanScene:
    """Attach/update BIST group assignments on an already-parsed FloorplanScene in O(macros) time."""
    if not bist_map:
        return scene
    bist_lookup: dict[str, tuple[str, str | None]] = {}
    for k, v in bist_map.items():
        clean_k = k.strip().replace("\\", "")
        if isinstance(v, str) and v.strip():
            bist_lookup[clean_k] = (v.strip(), None)
        elif isinstance(v, dict) and v.get("bist_group"):
            bist_lookup[clean_k] = (str(v["bist_group"]).strip(), str(v["controller"]).strip() if v.get("controller") else None)
    if not bist_lookup:
        return scene

    updated_macros: list[MacroBox] = []
    for m in scene.macros:
        entry = bist_lookup.get(m.inst_name)
        if entry:
            updated_macros.append(m.model_copy(update={"kind": "sram", "bist_group": entry[0], "bist_controller": entry[1]}))
        else:
            updated_macros.append(m)
    bist_summary = _compute_bist_summary(updated_macros, scene.die_bbox)
    new_stats = dict(scene.stats)
    new_stats["sram_count"] = sum(1 for m in updated_macros if m.kind == "sram")
    new_stats["bist_group_count"] = len(bist_summary)
    return scene.model_copy(update={"macros": updated_macros, "bist_summary": bist_summary, "stats": new_stats})
