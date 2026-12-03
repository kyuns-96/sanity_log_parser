"""High-throughput VWP-local DEF(.gz) + LEF(.gz) streaming & parallel extractor.

Raw DEF/LEF files are parsed strictly locally on VWP in bounded chunk memory and NEVER uploaded.
Optimizations for multi-GB DEF files (1.5 GB - 10+ GB):
1. Raw 16 MiB byte-chunk scanner skips `SPECIALNETS`, `FILLS`, `VIAS`, `SCANCHAINS`, etc. (and skips
   `NETS` completely unless Tessent MBIST controller cells + unassigned SRAMs are detected locally).
2. `parse_lef_macros` reads `CLASS`/`SIZE`/`ORIGIN`, fast C-scanned `PIN` directions (`OUTPUT`/`INPUT`/
   sequential, jumping past `PORT`/`RECT` geometry), and candidate Hard Macro `OBS` outlines.
3. `COMPONENTS` uses a zero-regex `bytes` fast path with per-master area/macro memoization, flat
   tile arrays, integer DBU binning, and multi-core `fork` range parallelism on Linux for uncompressed
   `.def` files >= 32 MiB (plus `pigz`/`gzip -dc` pipeline for `.def.gz`).
4. Local Tessent MBIST fanout reuses compact Pass 1 sequential/exception hashes (skipping ~85% standard
   combinational cells), parses `NETS` in parallel across `fork` workers without regex or `+ ROUTED`
   geometry scanning (single-pass pipelined for `.def.gz`), and prunes via 1 reverse BFS from SRAMs.
"""
from __future__ import annotations

from array import array
import base64
from bisect import bisect_left
from collections import deque
import gzip
import multiprocessing as mp
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
from typing import Any, BinaryIO, Iterable, Literal
import zlib

from .cell_name_pack import (
    BuiltCellNamePack,
    build_cell_name_pack_from_parent_stream,
)
from .cell_pack import (
    BuiltCellPack,
    CELL_PACK_KIND_SHIFT,
    CELL_PACK_SIZE_MASK,
    CHUNK_GRID_SIZE,
    CellPackNode,
    MAX_HIER_DEPTH,
    MAX_HIER_NODES,
    MAX_NODE_DEPTH,
    MAX_SIZE_TABLE,
    MAX_SIZE_TABLE_V2,
    build_cell_pack_artifacts,
    compute_chunk_quantization,
)
from .classifier import (
    CELL_KIND_FF,
    CELL_KIND_LAT,
    CELL_KIND_STD,
    CELL_KIND_TO_CODE,
    CellClassification,
    DefaultCellClassifier,
    DefaultMacroClassifier,
    FloorplanCellClassifier,
    FloorplanMacroClassifier,
    MacroClassification,
    infer_cell_kind_from_master,
    infer_drive_class_from_master,
    infer_vt_class_from_master,
    sanitize_macro_attributes,
)
from .models import (
    BistGroupSummary,
    FloorplanScene,
    MacroBox,
    ModuleRegionSummary,
    Orient,
    PinMarker,
    RegionBox,
    TopBusLink,
    VALID_ORIENTS,
    ensure_ccw,
    is_rect_polygon,
    oriented_size,
    polygon_area,
    simplify_polygon,
)
from .top_bus_extractor import extract_top_bus_links_from_def

CHUNK_BYTES = 16 * 1024 * 1024  # 16 MiB streaming chunks
COMP_BLOCK_BYTES = 8 * 1024 * 1024  # 8 MiB semicolon-aligned component blocks
PARALLEL_DEF_MIN_BYTES = 32 * 1024 * 1024  # Use fork workers for >= 32 MiB uncompressed DEF
PARALLEL_NETS_MIN_BYTES = 8 * 1024 * 1024  # Use fork workers for >= 8 MiB NETS MBIST extraction
MBIST_STREAM_BLOCK_BYTES = 4 * 1024 * 1024  # 4 MiB NETS chunks for .def.gz pipelined fork pool
MODULE_TILE_GRID = 64  # 64x64 absolute area occupancy grid per std-cell hierarchy module
MODULE_TILE_COUNT = MODULE_TILE_GRID * MODULE_TILE_GRID
MAX_MOD_SAMPLES = 1200  # Keep 100% of cells for <= 1,200-cell modules; uniform reservoir for larger modules
MBIST_MAX_FANOUT_DEPTH = 32  # Max combinational hop depth from Tessent MBIST controller outputs to SRAM pins
MBIST_MAX_INTERMEDIATE_FANOUT = 512  # Guard against chip-wide global nets on non-controller intermediate cells

if sys.hash_info.width >= 64:
    _inst_hash = hash
else:
    import hashlib as _hashlib

    def _inst_hash(b: bytes) -> int:  # type: ignore[misc]
        return int.from_bytes(_hashlib.blake2b(b, digest_size=8).digest(), "little", signed=True)

_COMMENT_B_RE = re.compile(rb"#[^\n]*")
_COMP_PLACE_B_RE = re.compile(rb"\+\s*(FIXED|PLACED|COVER)\s*\(\s*([+-]?\d+)\s+([+-]?\d+)\s*\)\s*(\S+)", re.IGNORECASE)
_HALO_B_RE = re.compile(rb"\+\s*HALO(?:\s+SOFT)?\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)", re.IGNORECASE)
_PT_B_RE = re.compile(rb"\(\s*([+-]?\d+|\*)\s+([+-]?\d+|\*)\s*\)")

# Top-level DEF keyword matcher (skips ROW/TRACKS/GCELLGRID/comments in C without line splitting)
_TOP_KW_B_RE = re.compile(
    rb"^[ \t]*(DESIGN|UNITS|DIEAREA|COMPONENTS|PINS|BLOCKAGES|REGIONS|"
    rb"VIAS|NONDEFAULTRULES|PROPERTYDEFINITIONS|PINPROPERTIES|SLOTS|FILLS|"
    rb"SPECIALNETS|NETS|SCANCHAINS|GROUPS|STYLES|BEGINEXT)\b",
    re.IGNORECASE | re.MULTILINE,
)

_END_SEC_RES: dict[bytes, re.Pattern[bytes]] = {
    s: re.compile(rb"^[ \t]*END[ \t]+" + s + rb"\b", re.IGNORECASE | re.MULTILINE)
    for s in (b"COMPONENTS", b"PINS", b"BLOCKAGES", b"REGIONS", b"GROUPS")
}
_END_NETS_B_RE = re.compile(rb"^[ \t]*END[ \t]+NETS\b", re.IGNORECASE | re.MULTILINE)

_SKIP_SECTIONS: dict[bytes, bytes] = {
    b"VIAS": b"END VIAS",
    b"NONDEFAULTRULES": b"END NONDEFAULTRULES",
    b"PROPERTYDEFINITIONS": b"END PROPERTYDEFINITIONS",
    b"PINPROPERTIES": b"END PINPROPERTIES",
    b"SLOTS": b"END SLOTS",
    b"FILLS": b"END FILLS",
    b"SPECIALNETS": b"END SPECIALNETS",
    b"NETS": b"END NETS",
    b"SCANCHAINS": b"END SCANCHAINS",
    b"STYLES": b"END STYLES",
    b"BEGINEXT": b"ENDEXT",
}

_LEF_TOP_B_RE = re.compile(
    rb"^[ \t]*(?:(PROPERTYDEFINITIONS)\b|MACRO[ \t]+([^\s;]+)[ \t]*\r?$)",
    re.IGNORECASE | re.MULTILINE,
)
_LEF_PROPDEF_END_B_RE = re.compile(rb"^[ \t]*END[ \t]+PROPERTYDEFINITIONS\b", re.IGNORECASE | re.MULTILINE)
_LEF_CLASS_B_RE = re.compile(rb"^[ \t]*CLASS[ \t]+([^\s;]+)(?:[ \t]+([^\s;]+))?", re.IGNORECASE | re.MULTILINE)
_LEF_SIZE_B_RE = re.compile(rb"^[ \t]*SIZE[ \t]+([0-9.eE+-]+)[ \t]+BY[ \t]+([0-9.eE+-]+)", re.IGNORECASE | re.MULTILINE)
_LEF_ORIGIN_B_RE = re.compile(rb"^[ \t]*ORIGIN[ \t]+([0-9.eE+-]+)[ \t]+([0-9.eE+-]+)", re.IGNORECASE | re.MULTILINE)
_LEF_PIN_START_B_RE = re.compile(rb"^[ \t]*PIN[ \t]+([^\s;]+)", re.IGNORECASE | re.MULTILINE)
_LEF_PIN_DIR_B_RE = re.compile(rb"^[ \t]*DIRECTION[ \t]+([^\s;]+)", re.IGNORECASE | re.MULTILINE)
_LEF_PIN_USE_B_RE = re.compile(rb"^[ \t]*USE[ \t]+([^\s;]+)", re.IGNORECASE | re.MULTILINE)
_LEF_OBS_START_B_RE = re.compile(rb"^[ \t]*OBS[ \t]*(?:\r?\n|$)", re.IGNORECASE | re.MULTILINE)
_LEF_OBS_END_B_RE = re.compile(rb"^[ \t]*END(?:[ \t]+OBS)?[ \t]*;?[ \t]*(?:\r?\n|$)", re.IGNORECASE | re.MULTILINE)
_LEF_BOUNDARY_LAYERS: frozenset[str] = frozenset({"PRBOUNDARY", "BOUNDARY", "OUTLINE", "CELL_BOUNDARY", "MACRO_BOUNDARY"})

_SEQ_CLK_PINS_B: frozenset[bytes] = frozenset({b"CP", b"CK", b"CLK", b"CPN", b"CKN", b"CLKN"})
_SEQ_MASTER_RE = re.compile(
    r"(?:^|[_\W])(?:s?e?dff|s?e?df[a-z0-9]*q|s?df[rsxb][a-z0-9]*p|mb\d*s?dff|flop|latch|dl[hl]|"
    r"lh[a-z0-9]*q|ln[a-z0-9]*q|msff|cklnq|(?:pre)?icg|sdfr|dfr|dfs|sdfs|clkgate)",
    re.IGNORECASE,
)
_DEFAULT_OUT_PINS_B: frozenset[bytes] = frozenset(
    {b"Y", b"Z", b"ZN", b"Q", b"QN", b"O", b"OUT", b"CO", b"SO", b"SUM", b"YN", b"ZB", b"X", b"GCLK", b"ECK", b"OUTP", b"OUTN"}
)
_NET_PIN_CONN_B_RE = re.compile(rb"\(\s*(\S+)\s+(\S+)(?:\s+\+\s*SYNTHESIZED)?\s*\)", re.IGNORECASE)
_NET_PROP_START_B_RE = re.compile(
    rb"\+\s*(?:ROUTED|FIXED|COVER|NOSHIELD|SHIELDNET|VPIN|SUBNET|XTALK|NONDEFAULTRULE|"
    rb"SOURCE|FIXEDBUMP|FREQUENCY|ORIGINAL|USE|PATTERN|ESTCAP|WEIGHT|PROPERTY)\b",
    re.IGNORECASE,
)
_NET_SKIP_USE_B_RE = re.compile(rb"\+\s*USE\s+(?:CLOCK|POWER|GROUND|RESET|ANALOG)\b", re.IGNORECASE)
_MBIST_SUFFIX_STR_RE = re.compile(r"_rtl_tessent_mbist_c(\d+)_controller_inst$", re.IGNORECASE)
_NATURAL_NUM_RE = re.compile(r"(\d+)")

_VALID_ORIENTS_B: dict[bytes, Orient] = {k.encode("ascii"): k for k in VALID_ORIENTS}


def _iter_raw_chunks(path: Path, chunk_size: int = CHUNK_BYTES) -> Iterable[bytes]:
    """Yield raw uncompressed byte chunks using C `pigz`/`gzip` when `.gz`, else direct file reads."""
    if path.name.lower().endswith(".gz"):
        decomp_bin = shutil.which("pigz") or shutil.which("gzip")
        if decomp_bin:
            proc = subprocess.Popen(
                [decomp_bin, "-dc", str(path)],
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
                bufsize=chunk_size,
            )
            assert proc.stdout is not None
            try:
                while True:
                    chunk = proc.stdout.read(chunk_size)
                    if not chunk:
                        break
                    yield chunk
            finally:
                proc.stdout.close()
                proc.wait()
            return
        with path.open("rb") as raw_f:
            zobj = zlib.decompressobj(16 + zlib.MAX_WBITS)
            while True:
                compressed = raw_f.read(4 * 1024 * 1024)
                if not compressed:
                    tail = zobj.flush()
                    if tail:
                        yield tail
                    break
                out = zobj.decompress(compressed)
                if out:
                    yield out
        return

    with path.open("rb") as handle:
        while True:
            chunk = handle.read(chunk_size)
            if not chunk:
                break
            yield chunk


def _find_lef_macro_end(data: bytes, name_b: bytes, start: int) -> tuple[int, int] | None:
    """Locate line-anchored `END <name>` with exact token boundary (avoids matching `END RAM10` for `RAM1`)."""
    n = len(data)
    end_tok = b"END " + name_b
    tok_len = len(end_tok)
    search_from = start
    while search_from < n:
        ep = data.find(end_tok, search_from)
        if ep < 0:
            break
        # Verify line start (preceded only by spaces/tabs after '\n' or start-of-file)
        ls = data.rfind(b"\n", 0, ep)
        lead_ok = all(ch in (32, 9) for ch in data[ls + 1 : ep])
        after_idx = ep + tok_len
        trail_ok = after_idx >= n or data[after_idx] in (32, 9, 10, 13, 59)  # space/tab/LF/CR/';'
        if lead_ok and trail_ok:
            return ep, after_idx
        search_from = ep + tok_len
    # Fallback for lowercase `end` or extra whitespace (`END  <name>` / `END\t<name>`)
    end_re = re.compile(rb"^[ \t]*END[ \t]+" + re.escape(name_b) + rb"(?=[ \t;\r\n]|$)", re.IGNORECASE | re.MULTILINE)
    em = end_re.search(data, start)
    if em:
        return em.start(), em.end()
    return None


def _is_axis_aligned_poly(pts: list[tuple[float, float]], eps: float = 1e-3) -> bool:
    n = len(pts)
    if n < 3:
        return False
    for i in range(n):
        ax, ay = pts[i]
        bx, by = pts[(i + 1) % n]
        if abs(bx - ax) > eps and abs(by - ay) > eps:
            return False
    return True


def _rectilinear_union_outer_loops(
    rects: list[tuple[float, float, float, float]],
    polys: list[list[tuple[float, float]]],
) -> list[list[tuple[float, float]]]:
    """Compute exact outer CCW boundary polygon(s) of the union of axis-aligned RECTs and rectilinear POLYGONs."""
    xs_set: set[float] = set()
    ys_set: set[float] = set()
    for x0, y0, x1, y1 in rects:
        if x1 > x0 and y1 > y0:
            xs_set.add(round(x0, 4))
            xs_set.add(round(x1, 4))
            ys_set.add(round(y0, 4))
            ys_set.add(round(y1, 4))
    for poly in polys:
        for px, py in poly:
            xs_set.add(round(px, 4))
            ys_set.add(round(py, 4))

    xs = sorted(xs_set)
    ys = sorted(ys_set)
    nx = len(xs) - 1
    ny = len(ys) - 1
    if nx <= 0 or ny <= 0 or nx * ny > 250_000:
        return []

    stride = nx + 2
    grid = bytearray(stride * (ny + 2))

    # Fill rectangles into coordinate-compressed grid
    for x0, y0, x1, y1 in rects:
        if x1 <= x0 or y1 <= y0:
            continue
        ix0 = bisect_left(xs, round(x0, 4))
        ix1 = bisect_left(xs, round(x1, 4))
        iy0 = bisect_left(ys, round(y0, 4))
        iy1 = bisect_left(ys, round(y1, 4))
        for iy in range(iy0, iy1):
            row_off = (iy + 1) * stride + 1
            for ix in range(ix0, ix1):
                grid[row_off + ix] = 1

    # Fill rectilinear polygons via exact horizontal scanline parity per slab
    for poly in polys:
        pn = len(poly)
        if pn < 3:
            continue
        for iy in range(ny):
            ym = 0.5 * (ys[iy] + ys[iy + 1])
            hits: list[float] = []
            for i in range(pn):
                ax, ay = poly[i]
                bx, by = poly[(i + 1) % pn]
                if (ay <= ym < by) or (by <= ym < ay):
                    hits.append(ax + (ym - ay) * (bx - ax) / (by - ay))
            if len(hits) < 2:
                continue
            hits.sort()
            row_off = (iy + 1) * stride + 1
            for k in range(0, len(hits) - 1, 2):
                xa, xb = hits[k], hits[k + 1]
                for ix in range(nx):
                    xm = 0.5 * (xs[ix] + xs[ix + 1])
                    if xa < xm < xb:
                        grid[row_off + ix] = 1

    # Flood-fill exterior empty cells starting from 1-cell border (0, 0) -> value 2
    h_tot = ny + 2
    q: deque[int] = deque([0])
    grid[0] = 2
    while q:
        cur = q.popleft()
        cx = cur % stride
        cy = cur // stride
        if cx > 0 and grid[cur - 1] == 0:
            grid[cur - 1] = 2
            q.append(cur - 1)
        if cx + 1 < stride and grid[cur + 1] == 0:
            grid[cur + 1] = 2
            q.append(cur + 1)
        if cy > 0 and grid[cur - stride] == 0:
            grid[cur - stride] = 2
            q.append(cur - stride)
        if cy + 1 < h_tot and grid[cur + stride] == 0:
            grid[cur + stride] = 2
            q.append(cur + stride)

    # Collect CCW boundary edges between interior (grid != 2) and exterior (grid == 2)
    # Direction codes: 0=E (+x), 1=N (+y), 2=W (-x), 3=S (-y)
    outgoing: dict[tuple[int, int], list[tuple[tuple[int, int], int]]] = {}
    for iy in range(ny):
        row_off = (iy + 1) * stride + 1
        for ix in range(nx):
            idx = row_off + ix
            if grid[idx] == 2:
                continue
            if grid[idx - stride] == 2:
                outgoing.setdefault((ix, iy), []).append(((ix + 1, iy), 0))
            if grid[idx + 1] == 2:
                outgoing.setdefault((ix + 1, iy), []).append(((ix + 1, iy + 1), 1))
            if grid[idx + stride] == 2:
                outgoing.setdefault((ix + 1, iy + 1), []).append(((ix, iy + 1), 2))
            if grid[idx - 1] == 2:
                outgoing.setdefault((ix, iy + 1), []).append(((ix, iy), 3))

    if not outgoing:
        return []

    # Trace simple CCW closed loops (left-turn priority decomposes pinch vertices cleanly)
    used: set[tuple[tuple[int, int], tuple[int, int]]] = set()
    loops: list[list[tuple[float, float]]] = []
    for start_v, edges in outgoing.items():
        for nxt_v, first_dir in edges:
            if (start_v, nxt_v) in used:
                continue
            used.add((start_v, nxt_v))
            raw_loop = [start_v, nxt_v]
            cur_v = nxt_v
            cur_dir = first_dir
            guard = 0
            max_steps = (nx + 1) * (ny + 1) * 4 + 16
            while cur_v != start_v and guard < max_steps:
                guard += 1
                cands = [e for e in outgoing.get(cur_v, ()) if (cur_v, e[0]) not in used]
                if not cands:
                    break
                if len(cands) == 1:
                    chosen = cands[0]
                else:
                    pref = ((cur_dir + 1) & 3, cur_dir, (cur_dir - 1) & 3, (cur_dir + 2) & 3)
                    by_d = {d: (nv, d) for nv, d in cands}
                    chosen = next((by_d[d] for d in pref if d in by_d), cands[0])
                used.add((cur_v, chosen[0]))
                cur_v, cur_dir = chosen
                if cur_v != start_v:
                    raw_loop.append(cur_v)
            if cur_v == start_v and len(raw_loop) >= 4:
                pts = simplify_polygon([(xs[vx], ys[vy]) for vx, vy in raw_loop])
                if len(pts) >= 3 and polygon_area(pts) > 1e-6:
                    loops.append(ensure_ccw(pts))

    loops.sort(key=polygon_area, reverse=True)
    return loops


def _parse_lef_obs_layers(
    body: bytes,
    ox: float,
    oy: float,
) -> dict[str, tuple[list[tuple[float, float, float, float]], list[list[tuple[float, float]]]]]:
    """Parse OBS ... END blocks in a LEF MACRO body into per-layer RECT and POLYGON lists."""
    layers: dict[str, tuple[list[tuple[float, float, float, float]], list[list[tuple[float, float]]]]] = {}
    pos = 0
    blen = len(body)
    while pos < blen:
        om = _LEF_OBS_START_B_RE.search(body, pos)
        if not om:
            break
        em = _LEF_OBS_END_B_RE.search(body, om.end())
        if not em:
            break
        obs_chunk = body[om.end() : em.start()]
        pos = em.end()

        cur_layer = ""
        for raw_st in obs_chunk.split(b";"):
            toks = raw_st.split()
            if not toks:
                continue
            kw = toks[0].upper()
            if kw == b"LAYER" and len(toks) >= 2:
                cur_layer = toks[1].decode("ascii", "replace").upper()
                layers.setdefault(cur_layer, ([], []))
                continue
            if not cur_layer:
                continue
            rects, polys = layers[cur_layer]
            if kw == b"RECT":
                idx = 1
                while idx < len(toks):
                    t_up = toks[idx].upper()
                    if t_up == b"MASK":
                        idx += 2
                    elif t_up == b"ITERATE":
                        idx += 1
                    else:
                        break
                if idx + 4 > len(toks):
                    continue
                try:
                    x1 = float(toks[idx]) + ox
                    y1 = float(toks[idx + 1]) + oy
                    x2 = float(toks[idx + 2]) + ox
                    y2 = float(toks[idx + 3]) + oy
                except ValueError:
                    continue
                rx0, rx1 = (x1, x2) if x1 <= x2 else (x2, x1)
                ry0, ry1 = (y1, y2) if y1 <= y2 else (y2, y1)
                idx += 4
                nx_rep, ny_rep, sdx, sdy = 1, 1, 0.0, 0.0
                if idx + 6 < len(toks) and toks[idx].upper() == b"DO" and toks[idx + 2].upper() == b"BY" and toks[idx + 4].upper() == b"STEP":
                    try:
                        nx_rep = max(1, min(64, int(toks[idx + 1])))
                        ny_rep = max(1, min(64, int(toks[idx + 3])))
                        sdx = float(toks[idx + 5])
                        sdy = float(toks[idx + 6])
                    except ValueError:
                        nx_rep, ny_rep = 1, 1
                if len(rects) + nx_rep * ny_rep <= 4000:
                    for ix_r in range(nx_rep):
                        dx_r = ix_r * sdx
                        for iy_r in range(ny_rep):
                            dy_r = iy_r * sdy
                            rects.append((rx0 + dx_r, ry0 + dy_r, rx1 + dx_r, ry1 + dy_r))
            elif kw == b"POLYGON":
                idx = 1
                while idx < len(toks):
                    t_up = toks[idx].upper()
                    if t_up == b"MASK":
                        idx += 2
                    elif t_up == b"ITERATE":
                        idx += 1
                    else:
                        break
                nums: list[float] = []
                while idx < len(toks):
                    if toks[idx].upper() == b"DO":
                        break
                    try:
                        nums.append(float(toks[idx]))
                    except ValueError:
                        break
                    idx += 1
                if len(nums) >= 6:
                    base_pts = [(nums[k] + ox, nums[k + 1] + oy) for k in range(0, len(nums) - 1, 2)]
                    nx_rep, ny_rep, sdx, sdy = 1, 1, 0.0, 0.0
                    if idx + 6 < len(toks) and toks[idx].upper() == b"DO" and toks[idx + 2].upper() == b"BY" and toks[idx + 4].upper() == b"STEP":
                        try:
                            nx_rep = max(1, min(16, int(toks[idx + 1])))
                            ny_rep = max(1, min(16, int(toks[idx + 3])))
                            sdx = float(toks[idx + 5])
                            sdy = float(toks[idx + 6])
                        except ValueError:
                            nx_rep, ny_rep = 1, 1
                    if len(polys) + nx_rep * ny_rep <= 512:
                        for ix_r in range(nx_rep):
                            dx_r = ix_r * sdx
                            for iy_r in range(ny_rep):
                                dy_r = iy_r * sdy
                                polys.append([(px + dx_r, py + dy_r) for px, py in base_pts])
    return layers


def _normalize_macro_outline(
    poly: list[tuple[float, float]],
    width: float,
    height: float,
    has_explicit_origin: bool,
    strict_bbox: bool,
) -> list[tuple[float, float]] | None:
    clean = ensure_ccw(simplify_polygon(poly))
    if len(clean) < 3 or len(clean) > 256:
        return None
    xs = [p[0] for p in clean]
    ys = [p[1] for p in clean]
    bx0, bx1 = min(xs), max(xs)
    by0, by1 = min(ys), max(ys)
    span_x = bx1 - bx0
    span_y = by1 - by0
    if span_x <= 0 or span_y <= 0:
        return None

    tol = max(1.0, 0.03 * max(width, height))
    # If ORIGIN was omitted but LEF geometry is shifted (e.g. centered origin), re-anchor to [0..width] x [0..height]
    if not has_explicit_origin and (bx0 < -tol * 0.25 or by0 < -tol * 0.25) and abs(span_x - width) <= tol and abs(span_y - height) <= tol:
        clean = [(round(px - bx0, 4), round(py - by0, 4)) for px, py in clean]
        bx1 -= bx0
        by1 -= by0
        bx0 = 0.0
        by0 = 0.0

    if is_rect_polygon(clean, width, height):
        return None

    area = polygon_area(clean)
    box_area = max(width * height, 1e-9)
    ratio = area / box_area
    if strict_bbox:
        if (
            abs(bx0) > tol
            or abs(by0) > tol
            or abs(bx1 - width) > tol
            or abs(by1 - height) > tol
            or ratio < 0.15
            or ratio > 0.985
        ):
            return None
    else:
        if ratio < 0.05 or bx0 < -tol * 2 or by0 < -tol * 2 or bx1 > width + tol * 2 or by1 > height + tol * 2:
            return None
    return clean


def _resolve_shapes_to_outline(
    rects: list[tuple[float, float, float, float]],
    polys: list[list[tuple[float, float]]],
    width: float,
    height: float,
    has_explicit_origin: bool,
    strict_bbox: bool,
) -> list[tuple[float, float]] | None:
    if not rects and not polys:
        return None
    # Single explicit POLYGON preserves arbitrary/45-degree angles directly without grid discretization
    if len(polys) == 1 and not rects:
        return _normalize_macro_outline(polys[0], width, height, has_explicit_origin, strict_bbox)
    # Multiple shapes: if all polygons are axis-aligned, compute exact rectilinear union outer contour
    if all(_is_axis_aligned_poly(p) for p in polys):
        loops = _rectilinear_union_outer_loops(rects, polys)
        if not loops:
            return None
        if strict_bbox and len(loops) != 1:
            return None
        return _normalize_macro_outline(loops[0], width, height, has_explicit_origin, strict_bbox)
    # Non-rectilinear multiple polygons fallback: pick largest polygon
    best = max(polys, key=polygon_area)
    return _normalize_macro_outline(best, width, height, has_explicit_origin, strict_bbox)


def _extract_lef_macro_polygon(
    body: bytes,
    width: float,
    height: float,
    ox: float,
    oy: float,
    has_explicit_origin: bool,
) -> list[tuple[float, float]] | None:
    """Extract non-rectangular macro outline from LEF OBS (LAYER OVERLAP -> boundary layer -> rectilinear OBS union)."""
    layers = _parse_lef_obs_layers(body, ox, oy)
    if not layers:
        return None

    # Priority 1: Official LEF 5.7/5.8 rectilinear boundary layer `LAYER OVERLAP`
    if "OVERLAP" in layers:
        r, p = layers["OVERLAP"]
        return _resolve_shapes_to_outline(r, p, width, height, has_explicit_origin, strict_bbox=False)

    # Priority 2: Explicit boundary layer names (`PRBOUNDARY`, `BOUNDARY`, `OUTLINE`, etc.)
    for lname, (r, p) in layers.items():
        if lname in _LEF_BOUNDARY_LAYERS:
            hit = _resolve_shapes_to_outline(r, p, width, height, has_explicit_origin, strict_bbox=False)
            if hit:
                return hit

    # Priority 3a: Any OBS layer carrying an explicit non-rectangular POLYGON matching SIZE
    for r, p in layers.values():
        if p and not r:
            hit = _resolve_shapes_to_outline(r, p, width, height, has_explicit_origin, strict_bbox=True)
            if hit:
                return hit

    # Priority 3b: Combined rectilinear union across all OBS layers (fills internal pin cutouts, preserves outer L/T/U notch)
    all_rects: list[tuple[float, float, float, float]] = []
    all_polys: list[list[tuple[float, float]]] = []
    for r, p in layers.values():
        if len(r) > 2000:
            continue
        if len(all_rects) + len(r) <= 4000:
            all_rects.extend(r)
        if len(all_polys) + len(p) <= 256:
            all_polys.extend(p)
    if all_rects or all_polys:
        return _resolve_shapes_to_outline(all_rects, all_polys, width, height, has_explicit_origin, strict_bbox=True)
    return None


def _find_lef_pin_end(data: bytes, raw_pname: bytes, start: int, limit: int) -> tuple[int, int] | None:
    """Locate token-bounded `END <pin>` inside a LEF MACRO body (skips huge PORT/RECT geometry in C)."""
    end_tok = b"END " + raw_pname
    tok_len = len(end_tok)
    search_from = start
    while search_from < limit:
        ep = data.find(end_tok, search_from, limit)
        if ep < 0:
            break
        lead_ok = ep == start or data[ep - 1] in (32, 9, 10, 13)
        after_idx = ep + tok_len
        trail_ok = after_idx >= limit or data[after_idx] in (32, 9, 10, 13, 59)
        if lead_ok and trail_ok:
            return ep, after_idx
        search_from = ep + tok_len
    return None


def _is_ff_data_pin_upper(p_up: bytes) -> bool:
    if p_up in (b"D", b"DI", b"DIN", b"DA", b"DB", b"D0", b"D1", b"D0_0"):
        return True
    if len(p_up) >= 2 and p_up[0] == 68:  # 'D'
        c1 = p_up[1]
        if 48 <= c1 <= 57 or c1 == 91:  # 'D0'..'D9', 'D['
            return True
    return False


def _is_ff_q_pin_upper(p_up: bytes) -> bool:
    if p_up in (b"Q", b"QN", b"QB", b"Q_N", b"QA", b"Q0", b"Q1", b"QN0", b"QN1"):
        return True
    if len(p_up) >= 2 and p_up[0] == 81:  # 'Q'
        c1 = p_up[1]
        if 48 <= c1 <= 57 or c1 == 91:  # 'Q0'..'Q9', 'Q['
            return True
    if p_up.startswith((b"QN[", b"QB[")):
        return True
    return False


_LEF_PORT_RECT_B_RE = re.compile(
    rb"\bRECT(?:\s+MASK\s+\d+)?\s+([0-9.eE+-]+)\s+([0-9.eE+-]+)\s+([0-9.eE+-]+)\s+([0-9.eE+-]+)",
    re.IGNORECASE,
)
_LEF_PORT_POLY_B_RE = re.compile(
    rb"\bPOLYGON(?:\s+MASK\s+\d+)?\s+([^;]+);",
    re.IGNORECASE,
)


def _extract_lef_pin_center(
    data: bytes,
    p_start: int,
    p_end: int,
    ox: float,
    oy: float,
) -> tuple[float, float] | None:
    """Compute centroid (u, v) in local macro microns from a LEF PIN's first PORT geometry."""
    port_pos = data.find(b"PORT", p_start, p_end)
    if port_pos < 0:
        port_pos = data.find(b"port", p_start, p_end)
    if port_pos < 0:
        return None
    scan_end = min(p_end, port_pos + 16384)
    rm = _LEF_PORT_RECT_B_RE.search(data, port_pos, scan_end)
    if rm is not None:
        try:
            x1 = float(rm.group(1)) + ox
            y1 = float(rm.group(2)) + oy
            x2 = float(rm.group(3)) + ox
            y2 = float(rm.group(4)) + oy
            return (round(0.5 * (x1 + x2), 3), round(0.5 * (y1 + y2), 3))
        except ValueError:
            pass
    pm = _LEF_PORT_POLY_B_RE.search(data, port_pos, scan_end)
    if pm is not None:
        toks = pm.group(1).split()
        nums: list[float] = []
        for t in toks:
            try:
                nums.append(float(t))
            except ValueError:
                break
        if len(nums) >= 4:
            xs = [nums[i] + ox for i in range(0, len(nums) - 1, 2)]
            ys = [nums[i + 1] + oy for i in range(0, len(nums) - 1, 2)]
            return (round(sum(xs) / len(xs), 3), round(sum(ys) / len(ys), 3))
    return None


def _extract_lef_pin_info(
    data: bytes,
    body_start: int,
    end_pos: int,
    *,
    extract_centers: bool = False,
    origin_x: float = 0.0,
    origin_y: float = 0.0,
) -> tuple[tuple[str, ...], tuple[str, ...], bool, bool, str, dict[str, tuple[float, float, str]]]:
    """Extract `(output_pins, input_pins, is_sequential, has_signal_pins, cell_kind, pin_centers)` from `PIN` blocks."""
    first_pin = data.find(b"PIN ", body_start, end_pos)
    use_regex_fallback = False
    if first_pin < 0:
        if (
            data.find(b"PIN\t", body_start, end_pos) < 0
            and data.find(b"pin ", body_start, end_pos) < 0
            and data.find(b"pin\t", body_start, end_pos) < 0
            and data.find(b"Pin ", body_start, end_pos) < 0
        ):
            return (), (), False, False, "std", {}
        use_regex_fallback = True

    output_pins: list[str] = []
    seen_out: set[str] = set()
    input_pins: list[str] = []
    seen_in: set[str] = set()
    pin_centers: dict[str, tuple[float, float, str]] = {}
    has_signal_pins = False
    has_clk = False
    has_true_clk_pin = False
    has_d = False
    has_g = False
    has_te = False
    has_q_out = False
    has_gclk_out = False

    def _consume_pin(raw_pname: bytes, p_start: int, p_end: int) -> None:
        nonlocal has_signal_pins, has_clk, has_true_clk_pin, has_d, has_g, has_te, has_q_out, has_gclk_out
        probe_end = min(p_end, p_start + 1024)
        port_pos = data.find(b"PORT", p_start, probe_end)
        if port_pos > p_start:
            probe_end = port_pos
        um = (
            _LEF_PIN_USE_B_RE.search(data, p_start, probe_end)
            if (data.find(b"USE", p_start, probe_end) >= 0 or data.find(b"use", p_start, probe_end) >= 0)
            else None
        )
        use_up = um.group(1).upper() if um else b""
        if use_up in (b"POWER", b"GROUND"):
            return

        dm = _LEF_PIN_DIR_B_RE.search(data, p_start, probe_end)
        if dm is None and probe_end < p_end:
            dm = _LEF_PIN_DIR_B_RE.search(data, probe_end, p_end)
            if um is None and (data.find(b"USE", probe_end, p_end) >= 0 or data.find(b"use", probe_end, p_end) >= 0):
                um = _LEF_PIN_USE_B_RE.search(data, probe_end, p_end)
                use_up = um.group(1).upper() if um else b""
                if use_up in (b"POWER", b"GROUND"):
                    return

        dir_up = dm.group(1).upper() if dm else b""
        if dir_up in (b"INPUT", b"OUTPUT", b"INOUT", b"FEEDTHRU"):
            has_signal_pins = True

        pname_clean = raw_pname.replace(b"\\", b"") if b"\\" in raw_pname else raw_pname
        p_up = pname_clean.upper()
        p_str = pname_clean.decode("utf-8", "replace")
        dir_str = dir_up.decode("ascii", "replace") if dir_up else "INOUT"
        if extract_centers and p_str not in pin_centers and len(pin_centers) < 20000:
            center = _extract_lef_pin_center(data, p_start, p_end, origin_x, origin_y)
            if center is not None:
                pin_centers[p_str] = (center[0], center[1], dir_str)
        if dir_up == b"OUTPUT":
            if p_str not in seen_out:
                seen_out.add(p_str)
                output_pins.append(p_str)
            if _is_ff_q_pin_upper(p_up):
                has_q_out = True
            elif p_up in (b"GCLK", b"ECK", b"QCK", b"CLKO", b"CLKOUT"):
                has_gclk_out = True
        else:
            if dir_up in (b"INPUT", b"INOUT", b"FEEDTHRU") or not dir_up:
                if p_str not in seen_in:
                    seen_in.add(p_str)
                    input_pins.append(p_str)
            if dir_up == b"INPUT" or not dir_up:
                if p_up in _SEQ_CLK_PINS_B:
                    has_clk = True
                    has_true_clk_pin = True
                elif p_up in (b"G", b"GN", b"GATE", b"LE", b"EN", b"E", b"ENA"):
                    has_g = True
                    if use_up == b"CLOCK":
                        has_clk = True
                elif use_up == b"CLOCK":
                    has_clk = True
                    has_true_clk_pin = True
                elif _is_ff_data_pin_upper(p_up):
                    has_d = True
                elif p_up in (b"TE", b"SE", b"TEST_EN"):
                    has_te = True

    def _classify_pin_kind() -> tuple[bool, str]:
        is_icg_pins = has_true_clk_pin and (not has_d) and (
            has_gclk_out or (has_g and has_te) or (has_g and has_q_out)
        )
        is_ff_pins = (not is_icg_pins) and has_true_clk_pin and (has_d or has_q_out)
        is_lat_pins = (not is_icg_pins) and (not has_true_clk_pin) and has_d and has_g and has_q_out
        is_seq = has_clk or is_ff_pins or is_lat_pins
        ckind = "ff" if is_ff_pins else ("lat" if is_lat_pins else "std")
        return is_seq, ckind

    if not use_regex_fallback:
        p = first_pin
        while p >= 0 and p < end_pos:
            ls = data.rfind(b"\n", body_start, p)
            line_start = (ls + 1) if ls >= 0 else body_start
            if not all(ch in (32, 9) for ch in data[line_start:p]):
                p = data.find(b"PIN ", p + 4, end_pos)
                continue
            ns = p + 4
            while ns < end_pos and data[ns] in (32, 9):
                ns += 1
            ne = ns
            while ne < end_pos and data[ne] not in (32, 9, 10, 13, 59):
                ne += 1
            if ne <= ns:
                p = data.find(b"PIN ", ne, end_pos)
                continue
            raw_pname = data[ns:ne]
            pin_end_hit = _find_lef_pin_end(data, raw_pname, ne, end_pos)
            if pin_end_hit is not None:
                p_end, next_from = pin_end_hit
            else:
                # Non-standard `END  <pin>` / `end <pin>`: bound by next `PIN ` or macro end
                nxt = data.find(b"PIN ", ne, end_pos)
                p_end = nxt if nxt >= 0 else end_pos
                next_from = p_end
            _consume_pin(raw_pname, ne, p_end)
            p = data.find(b"PIN ", next_from, end_pos)

        is_seq, ckind = _classify_pin_kind()
        return tuple(output_pins), tuple(input_pins), is_seq, has_signal_pins, ckind, pin_centers

    scan_end = end_pos
    obs_m = _LEF_OBS_START_B_RE.search(data, body_start, end_pos)
    if (
        obs_m is not None
        and data.find(b"PIN", obs_m.end(), end_pos) < 0
        and data.find(b"pin", obs_m.end(), end_pos) < 0
    ):
        scan_end = obs_m.start()

    matches = list(_LEF_PIN_START_B_RE.finditer(data, body_start, scan_end))
    if not matches:
        return (), (), False, False, "std", {}

    n_matches = len(matches)
    for idx, pm in enumerate(matches):
        raw_pname = pm.group(1)
        p_start = pm.end()
        p_end = matches[idx + 1].start() if idx + 1 < n_matches else scan_end
        _consume_pin(raw_pname, p_start, p_end)

    is_seq, ckind = _classify_pin_kind()
    return tuple(output_pins), tuple(input_pins), is_seq, has_signal_pins, ckind, pin_centers


def parse_lef_macros(lef_paths: Iterable[Path]) -> dict[str, dict[str, Any]]:
    """Fast byte-scanning LEF macro extractor; extracts OBS outlines and PIN directions for fanout analysis."""
    macros: dict[str, dict[str, Any]] = {}
    for path in lef_paths:
        data = b"".join(_iter_raw_chunks(path))
        if b"#" in data:
            data = _COMMENT_B_RE.sub(b"", data)
        pos = 0
        n = len(data)
        while pos < n:
            m = _LEF_TOP_B_RE.search(data, pos)
            if not m:
                break
            if m.group(1) is not None:
                # Skip PROPERTYDEFINITIONS ... END PROPERTYDEFINITIONS (contains `MACRO <prop> STRING ;`)
                pe = _LEF_PROPDEF_END_B_RE.search(data, m.end())
                pos = pe.end() if pe else m.end()
                continue

            name_b = m.group(2)
            body_start = m.end()
            end_hit = _find_lef_macro_end(data, name_b, body_start)
            if end_hit is None:
                # Missing END <name>: resync to the next line instead of aborting the rest of the LEF file
                pos = body_start
                continue
            end_pos, next_pos = end_hit

            # CLASS, ORIGIN, and SIZE are in the macro header right after MACRO <name> (before PIN/OBS)
            probe_end = min(end_pos, body_start + 8192)
            header = data[body_start:probe_end]
            sm = _LEF_SIZE_B_RE.search(header)
            if sm is None and probe_end < end_pos:
                header = data[body_start:end_pos]
                sm = _LEF_SIZE_B_RE.search(header)
            if sm is not None:
                w = float(sm.group(1))
                h = float(sm.group(2))
                if w > 0 and h > 0:
                    cm = _LEF_CLASS_B_RE.search(header)
                    mclass = cm.group(1).decode("ascii", "replace").upper() if cm else "CORE"
                    msub = cm.group(2).decode("ascii", "replace").upper() if (cm and cm.group(2)) else ""
                    om = _LEF_ORIGIN_B_RE.search(header)
                    ox = float(om.group(1)) if om else 0.0
                    oy = float(om.group(2)) if om else 0.0

                    # Only scan OBS for candidate Hard Macros or macros containing LAYER OVERLAP (zero overhead on std-cells)
                    poly: list[tuple[float, float]] | None = None
                    is_candidate_macro = (
                        mclass in ("BLOCK", "RING", "COVER", "PAD")
                        or (min(w, h) >= 5.0 and (w * h) >= 25.0)
                        or data.find(b"OVERLAP", body_start, end_pos) >= 0
                        or data.find(b"overlap", body_start, end_pos) >= 0
                    )
                    if is_candidate_macro and (
                        data.find(b"OBS", body_start, end_pos) >= 0 or data.find(b"obs", body_start, end_pos) >= 0
                    ):
                        poly = _extract_lef_macro_polygon(
                            data[body_start:end_pos],
                            w,
                            h,
                            ox,
                            oy,
                            has_explicit_origin=om is not None,
                        )

                    out_pins, in_pins, is_seq, has_sig_pins, lef_cell_kind, pin_centers = _extract_lef_pin_info(
                        data,
                        body_start,
                        end_pos,
                        extract_centers=is_candidate_macro,
                        origin_x=ox,
                        origin_y=oy,
                    )

                    entry: dict[str, Any] = {
                        "class": mclass,
                        "subclass": msub,
                        "width": w,
                        "height": h,
                    }
                    if poly is not None:
                        entry["polygon"] = poly
                    if has_sig_pins:
                        entry["has_pins"] = True
                        if out_pins:
                            entry["output_pins"] = out_pins
                        entry["input_pins"] = in_pins
                        entry["cell_kind"] = lef_cell_kind
                    if pin_centers:
                        entry["pin_centers"] = pin_centers
                    if is_seq:
                        entry["is_sequential"] = True
                    macros[name_b.decode("utf-8", "replace")] = entry
            pos = next_pos
    return macros


def _expand_def_points_b(raw_pts: list[tuple[bytes, bytes]], dbu: float) -> list[tuple[float, float]]:
    pts: list[tuple[float, float]] = []
    prev_x, prev_y = 0.0, 0.0
    for rx, ry in raw_pts:
        x = prev_x if rx == b"*" else int(rx) / dbu
        y = prev_y if ry == b"*" else int(ry) / dbu
        pts.append((round(x, 4), round(y, 4)))
        prev_x, prev_y = x, y
    if len(pts) == 2:
        (x1, y1), (x2, y2) = pts
        return [(x1, y1), (x2, y1), (x2, y2), (x1, y2)]
    return pts


def _pin_side(x: float, y: float, die_bbox: tuple[float, float, float, float]) -> str:
    x0, y0, x1, y1 = die_bbox
    dists = [("L", abs(x - x0)), ("R", abs(x1 - x)), ("B", abs(y - y0)), ("T", abs(y1 - y))]
    dists.sort(key=lambda item: item[1])
    return dists[0][0]


class _FastModAcc:
    __slots__ = ("count", "area", "sum_ix", "sum_iy", "ixs", "iys", "tiles")

    def __init__(self) -> None:
        self.count = 0
        self.area = 0.0
        self.sum_ix = 0
        self.sum_iy = 0
        self.ixs: list[int] = []
        self.iys: list[int] = []
        self.tiles: list[float] = [0.0] * MODULE_TILE_COUNT

    def merge_from(self, other: "_FastModAcc") -> None:
        n1 = self.count
        n2 = other.count
        total = n1 + n2
        self.count = total
        self.area += other.area
        self.sum_ix += other.sum_ix
        self.sum_iy += other.sum_iy
        if total <= MAX_MOD_SAMPLES:
            self.ixs.extend(other.ixs)
            self.iys.extend(other.iys)
        elif other.ixs:
            target1 = min(len(self.ixs), max(1, int(round(MAX_MOD_SAMPLES * (n1 / total))))) if n1 > 0 else 0
            target2 = min(len(other.ixs), MAX_MOD_SAMPLES - target1)
            if target1 + target2 < MAX_MOD_SAMPLES and len(self.ixs) > target1:
                target1 = min(len(self.ixs), MAX_MOD_SAMPLES - target2)
            if target1 < len(self.ixs):
                step1 = len(self.ixs) / target1 if target1 > 0 else 1.0
                self.ixs = [self.ixs[int(i * step1)] for i in range(target1)]
                self.iys = [self.iys[int(i * step1)] for i in range(target1)]
            if target2 < len(other.ixs):
                step2 = len(other.ixs) / target2 if target2 > 0 else 1.0
                self.ixs.extend(other.ixs[int(i * step2)] for i in range(target2))
                self.iys.extend(other.iys[int(i * step2)] for i in range(target2))
            else:
                self.ixs.extend(other.ixs)
                self.iys.extend(other.iys)
        t_self = self.tiles
        t_other = other.tiles
        for idx in range(MODULE_TILE_COUNT):
            v = t_other[idx]
            if v:
                t_self[idx] += v


class _CellPackCollector:
    """Per-worker std-cell bbox + 2-bit cell-kind collector (`array('H')` SoA per `(local_nid, cx, cy)`)."""

    __slots__ = (
        "size_map",
        "size_list",
        "master_size_cache",
        "node_map",
        "node_keys",
        "node_counts",
        "node_areas",
        "node_ff_counts",
        "node_lat_counts",
        "chunks",
    )

    def __init__(self) -> None:
        self.size_map: dict[tuple[int, int], int] = {}
        self.size_list: list[tuple[int, int]] = []
        self.master_size_cache: dict[tuple[bytes, bool], int] = {}
        self.node_map: dict[bytes, int] = {}
        self.node_keys: list[bytes] = []
        self.node_counts: list[int] = []
        self.node_areas: list[float] = []
        self.node_ff_counts: list[int] = []
        self.node_lat_counts: list[int] = []
        self.chunks: dict[tuple[int, int, int], tuple[array, array, array]] = {}

    def get_size_idx(self, master_b: bytes, rotated: bool, w_um: float, h_um: float, dbu: float) -> int:
        key = (master_b, rotated)
        hit = self.master_size_cache.get(key)
        if hit is not None:
            return hit
        w_dbu = max(1, int(round((h_um if rotated else w_um) * dbu)))
        h_dbu = max(1, int(round((w_um if rotated else h_um) * dbu)))
        dim = (w_dbu, h_dbu)
        sid = self.size_map.get(dim)
        if sid is None:
            if len(self.size_list) < MAX_SIZE_TABLE_V2:
                sid = len(self.size_list)
                self.size_list.append(dim)
                self.size_map[dim] = sid
            else:
                sid = 0
        self.master_size_cache[key] = sid
        return sid

    def add_cell(
        self,
        node_key_b: bytes,
        cx: int,
        cy: int,
        x_q: int,
        y_q: int,
        sid: int,
        c_area: float,
        kind_code: int = CELL_KIND_STD,
    ) -> None:
        nid = self.node_map.get(node_key_b)
        if nid is None:
            nid = len(self.node_keys)
            self.node_map[node_key_b] = nid
            self.node_keys.append(node_key_b)
            self.node_counts.append(1)
            self.node_areas.append(c_area)
            self.node_ff_counts.append(1 if kind_code == CELL_KIND_FF else 0)
            self.node_lat_counts.append(1 if kind_code == CELL_KIND_LAT else 0)
        else:
            self.node_counts[nid] += 1
            self.node_areas[nid] += c_area
            if kind_code == CELL_KIND_FF:
                self.node_ff_counts[nid] += 1
            elif kind_code == CELL_KIND_LAT:
                self.node_lat_counts[nid] += 1
        packed_sid = ((kind_code & 3) << CELL_PACK_KIND_SHIFT) | (sid & CELL_PACK_SIZE_MASK)
        ckey = (nid, cx, cy)
        buf = self.chunks.get(ckey)
        if buf is None:
            xs = array("H", (x_q,))
            ys = array("H", (y_q,))
            ss = array("H", (packed_sid,))
            self.chunks[ckey] = (xs, ys, ss)
        else:
            buf[0].append(x_q)
            buf[1].append(y_q)
            buf[2].append(packed_sid)


class _CellNameCollector:
    """Memory-compact per-worker std-cell name + quantized coord + kind collector (zero per-cell Python str objects)."""

    __slots__ = ("parent_map", "parent_keys", "parent_leaf_blobs", "parent_xs", "parent_ys", "parent_kinds")

    def __init__(self) -> None:
        self.parent_map: dict[bytes, int] = {}
        self.parent_keys: list[bytes] = []
        self.parent_leaf_blobs: list[bytearray] = []
        self.parent_xs: list[array] = []
        self.parent_ys: list[array] = []
        self.parent_kinds: list[bytearray] = []

    def add_cell(self, raw_inst_b: bytes, sep_b: bytes, nx_q: int, ny_q: int, kind_code: int) -> None:
        last_sep = raw_inst_b.rfind(sep_b)
        if last_sep > 0:
            p_b = raw_inst_b[:last_sep]
            l_b = raw_inst_b[last_sep + len(sep_b) :]
            if not l_b:
                p_b = b""
                l_b = raw_inst_b
        else:
            p_b = b""
            l_b = raw_inst_b
        pid = self.parent_map.get(p_b)
        if pid is None:
            pid = len(self.parent_keys)
            self.parent_map[p_b] = pid
            self.parent_keys.append(p_b)
            lb = bytearray(l_b)
            lb.append(10)
            self.parent_leaf_blobs.append(lb)
            self.parent_xs.append(array("H", (nx_q,)))
            self.parent_ys.append(array("H", (ny_q,)))
            self.parent_kinds.append(bytearray((kind_code,)))
        else:
            lb = self.parent_leaf_blobs[pid]
            lb.extend(l_b)
            lb.append(10)
            self.parent_xs[pid].append(nx_q)
            self.parent_ys[pid].append(ny_q)
            self.parent_kinds[pid].append(kind_code)


def _finalize_cell_name_pack(
    collectors: list[_CellNameCollector],
    *,
    fp_ver: str,
    design_name: str,
    hier_separator: str,
    die_bbox_um: tuple[float, float, float, float],
    design_stage: str | None = None,
) -> BuiltCellNamePack | None:
    """Merge per-worker name collectors deterministically (`workers=1 == workers=N`) into `DAFPNAME` v1."""
    if not collectors:
        return None

    parent_sources: dict[str, list[tuple[int, int]]] = {}
    for w_idx, col in enumerate(collectors):
        for l_pid, raw_pb in enumerate(col.parent_keys):
            if not raw_pb:
                clean_p = ""
            else:
                pb = raw_pb.replace(b"\\", b"") if b"\\" in raw_pb else raw_pb
                clean_p = pb.decode("utf-8", "replace").strip(hier_separator)
            parent_sources.setdefault(clean_p, []).append((w_idx, l_pid))

    if not parent_sources:
        return None

    sorted_parents = sorted(parent_sources.keys())

    def _iter_runs() -> Iterable[tuple[str, list[bytes], array, array, bytearray]]:
        for p_str in sorted_parents:
            srcs = parent_sources[p_str]
            leaves_raw: list[bytes] = []
            xs_all = array("H")
            ys_all = array("H")
            ks_all = bytearray()
            for w_idx, l_pid in srcs:
                col = collectors[w_idx]
                blob = col.parent_leaf_blobs[l_pid]
                if not blob:
                    continue
                if b"\\" in blob:
                    part_leaves = [lb.replace(b"\\", b"") for lb in bytes(blob[:-1]).split(b"\n")]
                else:
                    part_leaves = bytes(blob[:-1]).split(b"\n")
                leaves_raw.extend(part_leaves)
                xs_all.extend(col.parent_xs[l_pid])
                ys_all.extend(col.parent_ys[l_pid])
                ks_all.extend(col.parent_kinds[l_pid])
                # Free per-parent buffers immediately as we stream to keep peak RAM bounded
                col.parent_leaf_blobs[l_pid] = bytearray()
                col.parent_xs[l_pid] = array("H")
                col.parent_ys[l_pid] = array("H")
                col.parent_kinds[l_pid] = bytearray()

            n = len(leaves_raw)
            if n == 0:
                continue
            if n == 1:
                yield (p_str, leaves_raw, xs_all, ys_all, ks_all)
                continue
            order = sorted(range(n), key=lambda i: (leaves_raw[i], xs_all[i], ys_all[i], ks_all[i]))
            s_leaves = [leaves_raw[i] for i in order]
            s_xs = array("H", (xs_all[i] for i in order))
            s_ys = array("H", (ys_all[i] for i in order))
            s_ks = bytearray(ks_all[i] for i in order)
            yield (p_str, s_leaves, s_xs, s_ys, s_ks)

    return build_cell_name_pack_from_parent_stream(
        fp_ver=fp_ver,
        design_name=design_name,
        hier_separator=hier_separator,
        die_bbox_um=die_bbox_um,
        sorted_parent_runs=_iter_runs(),
        design_stage=design_stage,
    )


def _finalize_cell_pack(
    collectors: list[_CellPackCollector],
    *,
    fp_ver: str,
    design_name: str,
    dbu: int,
    die_bbox_dbu: tuple[int, int, int, int],
    hier_separator: str,
    hier_depth: int,
    design_stage: str | None = None,
    preserved_paths: set[str] | None = None,
) -> BuiltCellPack | None:
    """Merge per-worker collectors deterministically (workers=1 == workers=N) and build `DAFPCELL` v1."""
    if not collectors:
        return None

    # 1. Global deterministic size table (capped at MAX_SIZE_TABLE_V2 so top 2 bits carry cell_kind)
    all_dims: set[tuple[int, int]] = set()
    for col in collectors:
        all_dims.update(col.size_list)
    if not all_dims:
        return None
    size_table_dbu = sorted(all_dims)[:MAX_SIZE_TABLE_V2]
    global_size_idx = {dim: idx for idx, dim in enumerate(size_table_dbu)}

    # 2. Clean node paths & aggregate direct stats (including FF / LAT counts)
    direct_counts: dict[str, int] = {}
    direct_areas: dict[str, float] = {}
    direct_ff_counts: dict[str, int] = {}
    direct_lat_counts: dict[str, int] = {}
    worker_clean_paths: list[list[str]] = []
    for col in collectors:
        clean_list: list[str] = []
        for idx, raw_b in enumerate(col.node_keys):
            if raw_b == b"(top)":
                path = "(top)"
            else:
                s = raw_b.replace(b"\\", b"").decode("utf-8", "replace").strip(hier_separator)
                path = s if s else "(top)"
            clean_list.append(path)
            direct_counts[path] = direct_counts.get(path, 0) + col.node_counts[idx]
            direct_areas[path] = direct_areas.get(path, 0.0) + col.node_areas[idx]
            direct_ff_counts[path] = direct_ff_counts.get(path, 0) + col.node_ff_counts[idx]
            direct_lat_counts[path] = direct_lat_counts.get(path, 0) + col.node_lat_counts[idx]
        worker_clean_paths.append(clean_list)

    if not direct_counts:
        return None

    # 3. Expand ancestor paths (normal nodes up to hier_depth; preserved controller nodes up to MAX_NODE_DEPTH)
    preserved_norm: set[str] = set()
    for pp in preserved_paths or ():
        clean_pp = pp.strip(hier_separator)
        if not clean_pp:
            continue
        pp_segs = [seg for seg in clean_pp.split(hier_separator) if seg]
        if 1 <= len(pp_segs) <= MAX_NODE_DEPTH:
            for d in range(1, len(pp_segs) + 1):
                preserved_norm.add(hier_separator.join(pp_segs[:d]))

    all_paths: set[str] = set()
    for p in direct_counts:
        if p == "(top)":
            all_paths.add("(top)")
            continue
        segs = [seg for seg in p.split(hier_separator) if seg]
        if not segs:
            all_paths.add("(top)")
            continue
        max_d = min(len(segs), MAX_NODE_DEPTH) if p in preserved_norm else min(len(segs), hier_depth)
        for d in range(1, max_d + 1):
            all_paths.add(hier_separator.join(segs[:d]))

    def _path_depth(p: str) -> int:
        return 0 if p == "(top)" else p.count(hier_separator) + 1

    # Enforce MAX_HIER_NODES cap (keep preserved controller paths + ancestors + largest nodes by area)
    if len(all_paths) > MAX_HIER_NODES:
        subtree_area: dict[str, float] = {}
        for p, area in direct_areas.items():
            if p == "(top)":
                subtree_area["(top)"] = subtree_area.get("(top)", 0.0) + area
                continue
            segs = [seg for seg in p.split(hier_separator) if seg]
            max_d = min(len(segs), MAX_NODE_DEPTH) if p in preserved_norm else min(len(segs), hier_depth)
            for d in range(1, max_d + 1):
                anc = hier_separator.join(segs[:d])
                subtree_area[anc] = subtree_area.get(anc, 0.0) + area
        ranked = sorted(
            all_paths,
            key=lambda p: (0 if p in preserved_norm else 1, _path_depth(p), -subtree_area.get(p, 0.0), p),
        )
        kept_set: set[str] = set()
        for p in ranked:
            if len(kept_set) >= MAX_HIER_NODES:
                break
            kept_set.add(p)
        kept_set.add("(top)")
    else:
        kept_set = all_paths

    def _resolve_kept(p: str) -> str:
        if p in kept_set:
            return p
        if p != "(top)":
            segs = [seg for seg in p.split(hier_separator) if seg]
            for d in range(len(segs) - 1, 0, -1):
                anc = hier_separator.join(segs[:d])
                if anc in kept_set:
                    return anc
        return "(top)"

    # Recompute direct stats after optional overflow folding
    folded_counts: dict[str, int] = {p: 0 for p in kept_set}
    folded_areas: dict[str, float] = {p: 0.0 for p in kept_set}
    folded_ff_counts: dict[str, int] = {p: 0 for p in kept_set}
    folded_lat_counts: dict[str, int] = {p: 0 for p in kept_set}
    for p, cnt in direct_counts.items():
        target = _resolve_kept(p)
        folded_counts[target] = folded_counts.get(target, 0) + cnt
        folded_areas[target] = folded_areas.get(target, 0.0) + direct_areas.get(p, 0.0)
        folded_ff_counts[target] = folded_ff_counts.get(target, 0) + direct_ff_counts.get(p, 0)
        folded_lat_counts[target] = folded_lat_counts.get(target, 0) + direct_lat_counts.get(p, 0)

    ordered_paths = sorted(kept_set, key=lambda p: (_path_depth(p), p))
    path_to_gid = {p: idx for idx, p in enumerate(ordered_paths)}
    nodes: list[CellPackNode] = []
    for gid, p in enumerate(ordered_paths):
        if p == "(top)":
            parent_gid = -1
            name = "(top)"
            depth = 0
        else:
            last_sep = p.rfind(hier_separator)
            if last_sep > 0:
                parent_path = p[:last_sep]
                parent_gid = path_to_gid.get(parent_path, -1)
                name = p[last_sep + len(hier_separator) :]
            else:
                parent_gid = -1
                name = p
            depth = _path_depth(p)
        nodes.append(
            CellPackNode(
                id=gid,
                parent=parent_gid,
                name=name[:256] or "(top)",
                path=p[:512],
                depth=depth,
                cell_count=folded_counts.get(p, 0),
                cell_area_um2=round(folded_areas.get(p, 0.0), 2),
                ff_count=folded_ff_counts.get(p, 0),
                lat_count=folded_lat_counts.get(p, 0),
            )
        )

    # 4. Merge chunks into global `(global_nid, cx, cy)` preserving top 2-bit `cell_kind` in `size_idx`
    merged_chunks: dict[tuple[int, int, int], tuple[array, array, array]] = {}
    kind_mask = ~CELL_PACK_SIZE_MASK & 0xFFFF
    for col, clean_paths in zip(collectors, worker_clean_paths):
        size_remap = [global_size_idx.get(dim, 0) for dim in col.size_list]
        identity_sizes = all(size_remap[i] == i for i in range(len(size_remap)))
        node_remap = [path_to_gid[_resolve_kept(p)] for p in clean_paths]
        for (lnid, cx, cy), (xs, ys, ss) in col.chunks.items():
            gnid = node_remap[lnid]
            gkey = (gnid, cx, cy)
            remapped_ss = (
                ss
                if identity_sizes
                else array("H", ((s & kind_mask) | size_remap[s & CELL_PACK_SIZE_MASK] for s in ss))
            )
            dst = merged_chunks.get(gkey)
            if dst is None:
                if identity_sizes:
                    merged_chunks[gkey] = (xs, ys, ss)
                else:
                    merged_chunks[gkey] = (xs, ys, remapped_ss)
            else:
                dst[0].extend(xs)
                dst[1].extend(ys)
                dst[2].extend(remapped_ss)

    return build_cell_pack_artifacts(
        fp_ver=fp_ver,
        design_name=design_name,
        dbu=dbu,
        die_bbox_dbu=die_bbox_dbu,
        hier_separator=hier_separator,
        hier_depth=hier_depth,
        size_table_dbu=size_table_dbu,
        nodes=nodes,
        chunks_by_key=merged_chunks,
        design_stage=design_stage,
        has_cell_kinds=True,
    )


def _classify_master_with_fallback(
    master: str,
    lef_info: dict[str, Any] | None,
    *,
    scope_kind: str,
    classifier: FloorplanMacroClassifier | None,
    default_classifier: DefaultMacroClassifier,
) -> MacroClassification:
    if classifier is not None:
        res = classifier.classify_master(master, lef_info, scope_kind=scope_kind)
        if res is not None:
            return res
    return default_classifier.classify_master(master, lef_info, scope_kind=scope_kind)


def _classify_cell_with_fallback(
    master: str,
    lef_info: dict[str, Any] | None,
    *,
    scope_kind: str,
    cell_classifier: FloorplanCellClassifier | None,
    default_cell_classifier: DefaultCellClassifier,
) -> CellClassification:
    if cell_classifier is not None:
        res = cell_classifier.classify_cell_master(master, lef_info, scope_kind=scope_kind)
        if res is not None:
            return res
    return default_cell_classifier.classify_cell_master(master, lef_info, scope_kind=scope_kind)


class _MbistMasterIndex:
    """Immutable LEF pin-direction & sequential lookup shared read-only across Pass 1 and NETS fork workers.

    `mcode` encoding per std-cell master:
      0              -> standard combinational cell (matches universal output/input pin sets; zero per-cell storage)
      1              -> standard sequential cell (store 64-bit hash in `seq_hashes` only)
      ((pid+1)<<1)|s -> exceptional master whose pins conflict with universal sets (store hash + `pid`, plus seq if `s`)
    """

    __slots__ = (
        "profiles",
        "univ_out_upper",
        "univ_in_upper",
        "default_in_univ",
        "clean_master_codes",
        "clean_macro_pids",
    )

    def __init__(
        self,
        profiles: tuple[frozenset[bytes], ...],
        univ_out_upper: frozenset[bytes],
        univ_in_upper: frozenset[bytes],
        default_in_univ: bool,
        clean_master_codes: dict[str, int],
        clean_macro_pids: dict[str, int],
    ) -> None:
        self.profiles = profiles
        self.univ_out_upper = univ_out_upper
        self.univ_in_upper = univ_in_upper
        self.default_in_univ = default_in_univ
        self.clean_master_codes = clean_master_codes
        self.clean_macro_pids = clean_macro_pids

    def classify_master_bytes(self, master_b: bytes) -> int:
        raw_m = master_b.decode("utf-8", "replace")
        clean_m = master_b.replace(b"\\", b"").decode("utf-8", "replace") if b"\\" in master_b else raw_m
        hit = self.clean_master_codes.get(clean_m)
        if hit is not None:
            return hit
        if raw_m != clean_m:
            hit = self.clean_master_codes.get(raw_m)
            if hit is not None:
                return hit
        is_seq = 1 if _SEQ_MASTER_RE.search(clean_m) else 0
        if self.default_in_univ:
            return is_seq
        return 2 | is_seq  # pid = 0 fallback profile

    def macro_pid(self, master_str: str) -> int:
        return self.clean_macro_pids.get(master_str, 0)


_VT_CLASS_TO_CODE: dict[str, int] = {
    "lvt": 1,
    "rvt": 2,
    "hvt": 3,
    "slvt": 4,
    "lvt_llp": 5,
    "rvt_llp": 6,
    "hvt_llp": 7,
    "slvt_llp": 8,
}

_DRIVE_CLASS_TO_CODE: dict[str, int] = {
    "sub1x": 1,
    "d1_d3": 2,
    "d4_plus": 3,
}


def _resolve_vt_code(cres: CellClassification, master: str) -> int:
    vt = cres.vt_class if cres.vt_class is not None else infer_vt_class_from_master(master)
    if not vt:
        return 0
    return _VT_CLASS_TO_CODE.get(vt, 0)


def _resolve_cell_kind_code(cres: CellClassification, master: str, lef_info: dict[str, Any] | None) -> int:
    ck = cres.cell_kind if cres.cell_kind is not None else infer_cell_kind_from_master(master, lef_info)
    return CELL_KIND_TO_CODE.get(ck, CELL_KIND_STD)


def _resolve_drive_code(cres: CellClassification, master: str) -> int:
    drv = cres.drive_class if cres.drive_class is not None else infer_drive_class_from_master(master)
    if not drv:
        return 0
    return _DRIVE_CLASS_TO_CODE.get(drv, 0)


def _build_mbist_master_index(
    lef_macros: dict[str, dict[str, Any]],
    master_seed: dict[bytes, tuple[float, float, float, int, int, int, int] | MacroClassification | Literal[False]],
) -> _MbistMasterIndex:
    """Build universal combinational/sequential output pin sets and enrich std-cell `master_seed` entries."""
    profiles_list: list[frozenset[bytes]] = [_DEFAULT_OUT_PINS_B]
    profile_map: dict[frozenset[bytes], int] = {_DEFAULT_OUT_PINS_B: 0}

    def _get_pid(out_pins: frozenset[bytes]) -> int:
        pid = profile_map.get(out_pins)
        if pid is None:
            pid = len(profiles_list)
            profiles_list.append(out_pins)
            profile_map[out_pins] = pid
        return pid

    # Pass A: collect union of output and input pin names across non-macro, non-excluded LEF masters
    all_std_outs: set[bytes] = set()
    all_std_ins: set[bytes] = set()
    parsed_std: list[tuple[str, bytes, frozenset[bytes] | None, frozenset[bytes] | None, bool, bool]] = []
    clean_macro_pids: dict[str, int] = {}

    for master, info in lef_macros.items():
        mb = master.encode("utf-8")
        seed_val = master_seed.get(mb)
        raw_outs = info.get("output_pins")
        has_pins = bool(info.get("has_pins"))
        if raw_outs:
            out_set: frozenset[bytes] | None = frozenset(str(p).upper().encode("utf-8") for p in raw_outs)
            pid = _get_pid(out_set)
        elif has_pins:
            out_set = frozenset()
            pid = _get_pid(out_set)
        else:
            out_set = None
            pid = 0
        clean_macro_pids[master] = pid

        if seed_val is False or isinstance(seed_val, MacroClassification):
            continue

        is_seq = bool(info.get("is_sequential")) or bool(_SEQ_MASTER_RE.search(master))
        has_in_field = "input_pins" in info
        if has_pins and has_in_field:
            in_set: frozenset[bytes] | None = frozenset(str(p).upper().encode("utf-8") for p in info["input_pins"])
        else:
            in_set = None

        has_bracket = False
        if out_set is not None and any(b"[" in p for p in out_set):
            has_bracket = True
        if in_set is not None and any(b"[" in p for p in in_set):
            has_bracket = True

        if not has_bracket:
            if out_set is not None:
                all_std_outs.update(out_set)
            if in_set is not None:
                all_std_ins.update(in_set)

        parsed_std.append((master, mb, out_set, in_set, is_seq, has_bracket))

    univ_out_upper = frozenset((all_std_outs | _DEFAULT_OUT_PINS_B) - all_std_ins)
    univ_in_upper = frozenset(all_std_ins - univ_out_upper)
    default_in_univ = _DEFAULT_OUT_PINS_B <= univ_out_upper

    # Pass B: assign compact `mcode` per std-cell master and patch `master_seed` tuples in place
    clean_master_codes: dict[str, int] = {}
    for master, mb, out_set, in_set, is_seq, has_bracket in parsed_std:
        seq_bit = 1 if is_seq else 0
        pid = clean_macro_pids[master]
        if out_set is None:
            # No LEF PIN block -> fallback to _DEFAULT_OUT_PINS_B (pid == 0)
            mcode = seq_bit if default_in_univ else (2 | seq_bit)
        elif not has_bracket and in_set is not None and (out_set <= univ_out_upper) and univ_out_upper.isdisjoint(in_set):
            # Matches universal pin sets cleanly -> zero per-instance profile storage
            mcode = seq_bit
        else:
            mcode = ((pid + 1) << 1) | seq_bit
        clean_master_codes[master] = mcode
        seed_val = master_seed.get(mb)
        if isinstance(seed_val, tuple):
            master_seed[mb] = (seed_val[0], seed_val[1], seed_val[2], mcode, seed_val[4], seed_val[5], seed_val[6])

    return _MbistMasterIndex(
        profiles=tuple(profiles_list),
        univ_out_upper=univ_out_upper,
        univ_in_upper=univ_in_upper,
        default_in_univ=default_in_univ,
        clean_master_codes=clean_master_codes,
        clean_macro_pids=clean_macro_pids,
    )


def _build_master_seed(
    lef_macros: dict[str, dict[str, Any]],
    scope_kind: str,
    classifier: FloorplanMacroClassifier | None,
    default_classifier: DefaultMacroClassifier,
    cell_classifier: FloorplanCellClassifier | None,
    default_cell_classifier: DefaultCellClassifier,
) -> dict[bytes, tuple[float, float, float, int, int, int, int] | MacroClassification | Literal[False]]:
    """Pre-classify all LEF masters once into (w_um, h_um, area_um2, mbist_code, vt_code, kind_code, drv_code), MacroClassification, or False (ignored)."""
    seed: dict[bytes, tuple[float, float, float, int, int, int, int] | MacroClassification | Literal[False]] = {}
    for master, info in lef_macros.items():
        mb = master.encode("utf-8")
        res = _classify_master_with_fallback(
            master, info, scope_kind=scope_kind, classifier=classifier, default_classifier=default_classifier
        )
        w = float(info.get("width") or 0.5)
        h = float(info.get("height") or 0.5)
        if res.is_hard_macro:
            lef_poly = info.get("polygon")
            poly = res.polygon if res.polygon is not None else lef_poly
            if res.width_um is None or res.height_um is None or (res.polygon is None and poly is not None):
                res = MacroClassification(
                    is_hard_macro=True,
                    kind=res.kind,
                    width_um=res.width_um or w,
                    height_um=res.height_um or h,
                    bist_group=res.bist_group,
                    bist_controller=res.bist_controller,
                    attributes=res.attributes,
                    polygon=tuple(poly) if poly else None,
                )
            seed[mb] = res
        elif res.exclude_from_std_cells:
            seed[mb] = False
        else:
            cres = _classify_cell_with_fallback(
                master,
                info,
                scope_kind=scope_kind,
                cell_classifier=cell_classifier,
                default_cell_classifier=default_cell_classifier,
            )
            if not cres.include:
                seed[mb] = False
            else:
                cw = float(cres.width_um or w)
                ch = float(cres.height_um or h)
                seed[mb] = (
                    cw,
                    ch,
                    cw * ch,
                    0,
                    _resolve_vt_code(cres, master),
                    _resolve_cell_kind_code(cres, master, info),
                    _resolve_drive_code(cres, master),
                )
    return seed


def _process_components_block(
    block: bytes,
    *,
    master_cache: dict[bytes, tuple[float, float, float, int, int, int, int] | MacroClassification | Literal[False]],
    lef_macros: dict[str, dict[str, Any]],
    classifier: FloorplanMacroClassifier | None,
    default_classifier: DefaultMacroClassifier,
    cell_classifier: FloorplanCellClassifier | None,
    default_cell_classifier: DefaultCellClassifier,
    ignored_inst_prefixes_b: tuple[bytes, ...],
    has_ignored_inst_prefixes: bool,
    scope_kind: str,
    exact_macro_b_set: set[bytes],
    has_exact_macros: bool,
    bist_b_lookup: dict[bytes, tuple[str, str | None]],
    has_bist: bool,
    dbu: float,
    die_x0_i: int,
    die_y0_i: int,
    inv_span_x_grid: float,
    inv_span_y_grid: float,
    inv_span_x_tile: float,
    inv_span_y_tile: float,
    grid_size: int,
    sep_b: bytes,
    macros_out: list[MacroBox],
    density_out: list[float],
    mod_accs: dict[bytes, _FastModAcc],
    vt_outs: tuple[list[float] | None, ...] | None = None,
    drv_sub1x_out: list[float] | None = None,
    drv_d1_d3_out: list[float] | None = None,
    drv_d4_plus_out: list[float] | None = None,
    cell_pack_collector: _CellPackCollector | None = None,
    cell_name_collector: _CellNameCollector | None = None,
    inv_span_x_name: float = 0.0,
    inv_span_y_name: float = 0.0,
    chunk_span_x: int = 1,
    chunk_span_y: int = 1,
    pos_quantum: int = 1,
    cell_hier_depth: int = 2,
    mbist_ctrl_re: re.Pattern[bytes] | None = None,
    controller_cells_out: dict[bytes, tuple[str, str]] | None = None,
    mbist_index: _MbistMasterIndex | None = None,
    mbist_seq_hashes_out: array | None = None,
    mbist_exc_hashes_out: array | None = None,
    mbist_exc_pids_out: array | None = None,
    bist_ctrl_prefixes_b: tuple[tuple[bytes, bytes], ...] = (),
) -> tuple[int, float, int, int, int]:
    """Ultra-fast zero-regex bytes parser for a semicolon-aligned COMPONENTS block.

    NEVER runs regexes against `inst_name` hierarchy paths (avoids false positives on std cells inside
    e.g. `u_sram_ctrl/...`). Macro promotion uses ONLY `master` / LEF / corporate classifier / exact instance sets,
    and filler / physical-only exclusion is memoized per unique master (`False` sentinel in `master_cache`).
    """
    if b"#" in block:
        block = _COMMENT_B_RE.sub(b"", block)

    std_count = 0
    std_area = 0.0
    ignored_count = 0
    ff_count = 0
    lat_count = 0
    grid_m1 = grid_size - 1
    check_mbist_ctrl = (
        mbist_ctrl_re is not None
        and controller_cells_out is not None
        and (b"tessent_mbist" in block or b"TESSENT_MBIST" in block)
    )
    collect_mbist_state = mbist_seq_hashes_out is not None
    ihash = _inst_hash

    for st in block.split(b";"):
        st_s = st.lstrip()
        if len(st_s) < 5 or st_s[0] != 45 or st_s[1] > 32:  # Must start with '- '
            continue
        head = st_s[2:].split(None, 2)
        if len(head) < 2:
            continue
        raw_inst_b = head[0]
        master_b = head[1]
        if len(head) < 3:
            if check_mbist_ctrl or collect_mbist_state:
                u_info = master_cache.get(master_b)
                if u_info is not False:
                    clean_inst_b: bytes | None = None
                    if check_mbist_ctrl and (b"tessent_mbist" in raw_inst_b or b"TESSENT_MBIST" in raw_inst_b):
                        clean_inst_b = raw_inst_b.replace(b"\\", b"") if b"\\" in raw_inst_b else raw_inst_b
                        cm_bist = mbist_ctrl_re.match(clean_inst_b)  # type: ignore[union-attr]
                        if cm_bist is not None:
                            controller_cells_out[clean_inst_b] = (  # type: ignore[index]
                                cm_bist.group(1).decode("utf-8", "replace"),
                                cm_bist.group(2).decode("ascii", "replace"),
                            )
                    if collect_mbist_state:
                        if isinstance(u_info, tuple):
                            u_mcode = u_info[3]
                        elif u_info is None and mbist_index is not None:
                            u_mcode = mbist_index.classify_master_bytes(master_b)
                        else:
                            u_mcode = 0
                        if u_mcode:
                            if clean_inst_b is None:
                                clean_inst_b = raw_inst_b.replace(b"\\", b"") if b"\\" in raw_inst_b else raw_inst_b
                            ih = ihash(clean_inst_b)
                            if u_mcode & 1:
                                mbist_seq_hashes_out.append(ih)  # type: ignore[union-attr]
                            if u_mcode >= 2:
                                mbist_exc_hashes_out.append(ih)  # type: ignore[union-attr]
                                mbist_exc_pids_out.append((u_mcode >> 1) - 1)  # type: ignore[union-attr]
            continue
        rest_b = head[2]

        info = master_cache.get(master_b)
        if info is None:
            raw_master_str = master_b.decode("utf-8", "replace")
            clean_master_str = master_b.replace(b"\\", b"").decode("utf-8", "replace") if b"\\" in master_b else raw_master_str
            lef_info = lef_macros.get(clean_master_str) or lef_macros.get(raw_master_str)
            res = _classify_master_with_fallback(
                clean_master_str, lef_info, scope_kind=scope_kind, classifier=classifier, default_classifier=default_classifier
            )
            if res.is_hard_macro:
                lef_poly = lef_info.get("polygon") if lef_info else None
                poly = res.polygon if res.polygon is not None else lef_poly
                if (lef_info and (res.width_um is None or res.height_um is None)) or (res.polygon is None and poly is not None):
                    res = MacroClassification(
                        is_hard_macro=True,
                        kind=res.kind,
                        width_um=res.width_um or float((lef_info or {}).get("width") or 40.0),
                        height_um=res.height_um or float((lef_info or {}).get("height") or 40.0),
                        bist_group=res.bist_group,
                        bist_controller=res.bist_controller,
                        attributes=res.attributes,
                        polygon=tuple(poly) if poly else None,
                    )
                info = res
            elif res.exclude_from_std_cells:
                info = False
            else:
                cres = _classify_cell_with_fallback(
                    clean_master_str,
                    lef_info,
                    scope_kind=scope_kind,
                    cell_classifier=cell_classifier,
                    default_cell_classifier=default_cell_classifier,
                )
                if not cres.include:
                    info = False
                else:
                    sw = float(cres.width_um or (lef_info.get("width") if lef_info else 0.0) or 0.5)
                    sh = float(cres.height_um or (lef_info.get("height") if lef_info else 0.0) or 0.5)
                    mcode = mbist_index.classify_master_bytes(master_b) if mbist_index is not None else 0
                    info = (
                        sw,
                        sh,
                        sw * sh,
                        mcode,
                        _resolve_vt_code(cres, clean_master_str),
                        _resolve_cell_kind_code(cres, clean_master_str, lef_info),
                        _resolve_drive_code(cres, clean_master_str),
                    )
            master_cache[master_b] = info

        if info is False and not has_bist and not has_exact_macros:
            ignored_count += 1
            continue

        clean_inst_cached: bytes | None = None
        bist_ctrl_node_b: bytes | None = None
        if (
            check_mbist_ctrl
            and info is not False
            and (b"tessent_mbist" in raw_inst_b or b"TESSENT_MBIST" in raw_inst_b)
        ):
            clean_inst_cached = raw_inst_b.replace(b"\\", b"") if b"\\" in raw_inst_b else raw_inst_b
            cm_bist = mbist_ctrl_re.match(clean_inst_cached)  # type: ignore[union-attr]
            if cm_bist is not None:
                ctrl_path_b = cm_bist.group(1)
                controller_cells_out[clean_inst_cached] = (  # type: ignore[index]
                    ctrl_path_b.decode("utf-8", "replace"),
                    cm_bist.group(2).decode("ascii", "replace"),
                )
                if ctrl_path_b.count(sep_b) + 1 <= MAX_NODE_DEPTH:
                    bist_ctrl_node_b = ctrl_path_b
        if bist_ctrl_node_b is None and bist_ctrl_prefixes_b and info is not False:
            if clean_inst_cached is None:
                clean_inst_cached = raw_inst_b.replace(b"\\", b"") if b"\\" in raw_inst_b else raw_inst_b
            for cp_b, cp_sep_b in bist_ctrl_prefixes_b:
                if clean_inst_cached == cp_b or clean_inst_cached.startswith(cp_sep_b):
                    bist_ctrl_node_b = cp_b
                    break

        # Optional exact instance promotion (O(1) bytes lookup ONLY when corporate set or BIST map is non-empty)
        bist_entry = None
        if has_bist:
            bist_entry = bist_b_lookup.get(raw_inst_b)
            if bist_entry is None and b"\\" in raw_inst_b:
                if clean_inst_cached is None:
                    clean_inst_cached = raw_inst_b.replace(b"\\", b"")
                bist_entry = bist_b_lookup.get(clean_inst_cached)

        exact_hit = False
        if has_exact_macros:
            exact_hit = raw_inst_b in exact_macro_b_set
            if not exact_hit and b"\\" in raw_inst_b:
                if clean_inst_cached is None:
                    clean_inst_cached = raw_inst_b.replace(b"\\", b"")
                exact_hit = clean_inst_cached in exact_macro_b_set

        is_macro = isinstance(info, MacroClassification) or (bist_entry is not None) or exact_hit

        if not is_macro:
            if info is False:
                ignored_count += 1
                continue
            c_w_um, c_h_um, c_area, c_mcode, c_vt, c_kind, c_drv = info  # type: ignore[misc]
            if c_mcode and collect_mbist_state:
                if clean_inst_cached is None:
                    clean_inst_cached = raw_inst_b.replace(b"\\", b"") if b"\\" in raw_inst_b else raw_inst_b
                ih = ihash(clean_inst_cached)
                if c_mcode & 1:
                    mbist_seq_hashes_out.append(ih)  # type: ignore[union-attr]
                if c_mcode >= 2:
                    mbist_exc_hashes_out.append(ih)  # type: ignore[union-attr]
                    mbist_exc_pids_out.append((c_mcode >> 1) - 1)  # type: ignore[union-attr]
            if has_ignored_inst_prefixes:
                if raw_inst_b.startswith(ignored_inst_prefixes_b) or (
                    b"\\" in raw_inst_b and raw_inst_b.replace(b"\\", b"").startswith(ignored_inst_prefixes_b)
                ):
                    ignored_count += 1
                    continue
            # === HOT PATH: 99.99% Standard Cell ===
            orient_rot = False
            kw = rest_b.find(b"+ PLACED")
            if kw < 0:
                kw = rest_b.find(b"+ FIXED")
                if kw < 0:
                    kw = rest_b.find(b"+ COVER")
                    if kw < 0:
                        pm_std = _COMP_PLACE_B_RE.search(rest_b)
                        if pm_std is None:
                            continue
                        ix = int(pm_std.group(2))
                        iy = int(pm_std.group(3))
                        ob = pm_std.group(4)
                        if ob:
                            c0 = ob[0]
                            if c0 in (69, 87, 101, 119):
                                orient_rot = True
                            elif c0 in (70, 102) and len(ob) >= 2 and ob[1] in (69, 87, 101, 119):
                                orient_rot = True
                        kw = -2
            if kw >= 0:
                lp = rest_b.find(b"(", kw + 7)
                if lp < 0:
                    continue
                rp = rest_b.find(b")", lp + 1)
                if rp < 0:
                    continue
                xy = rest_b[lp + 1 : rp].split()
                if len(xy) < 2:
                    continue
                ix = int(xy[0])
                iy = int(xy[1])
                if cell_pack_collector is not None:
                    tail = rest_b[rp + 1 :].lstrip()
                    if tail:
                        c0 = tail[0]
                        if c0 in (69, 87, 101, 119):
                            orient_rot = True
                        elif c0 in (70, 102) and len(tail) >= 2 and tail[1] in (69, 87, 101, 119):
                            orient_rot = True

            std_count += 1
            std_area += c_area
            if c_kind == CELL_KIND_FF:
                ff_count += 1
            elif c_kind == CELL_KIND_LAT:
                lat_count += 1

            gx = int((ix - die_x0_i) * inv_span_x_grid)
            if gx < 0:
                gx = 0
            elif gx > grid_m1:
                gx = grid_m1
            gy = int((iy - die_y0_i) * inv_span_y_grid)
            if gy < 0:
                gy = 0
            elif gy > grid_m1:
                gy = grid_m1
            t_idx = gy * grid_size + gx
            density_out[t_idx] += c_area
            if c_vt and vt_outs is not None:
                vt_buf = vt_outs[c_vt]
                if vt_buf is not None:
                    vt_buf[t_idx] += c_area
            if c_drv == 1 and drv_sub1x_out is not None:
                drv_sub1x_out[t_idx] += c_area
            elif c_drv == 2 and drv_d1_d3_out is not None:
                drv_d1_d3_out[t_idx] += c_area
            elif c_drv == 3 and drv_d4_plus_out is not None:
                drv_d4_plus_out[t_idx] += c_area

            s1 = raw_inst_b.find(sep_b)
            if cell_pack_collector is not None:
                if bist_ctrl_node_b is not None:
                    cp_node_b = bist_ctrl_node_b
                elif s1 <= 0:
                    cp_node_b = b"(top)"
                else:
                    d_found = 1
                    p_sep = s1
                    while d_found < cell_hier_depth:
                        nxt_sep = raw_inst_b.find(sep_b, p_sep + 1)
                        if nxt_sep < 0:
                            break
                        p_sep = nxt_sep
                        d_found += 1
                    cp_node_b = raw_inst_b[:p_sep]
                dx_rel = ix - die_x0_i
                dy_rel = iy - die_y0_i
                if dx_rel <= 0:
                    cx = 0
                    x_q = 0
                else:
                    cx = dx_rel // chunk_span_x
                    if cx >= CHUNK_GRID_SIZE:
                        cx = CHUNK_GRID_SIZE - 1
                        x_q = 65535
                    else:
                        x_q = ((dx_rel - cx * chunk_span_x) + (pos_quantum >> 1)) // pos_quantum
                        if x_q > 65535:
                            x_q = 65535
                if dy_rel <= 0:
                    cy = 0
                    y_q = 0
                else:
                    cy = dy_rel // chunk_span_y
                    if cy >= CHUNK_GRID_SIZE:
                        cy = CHUNK_GRID_SIZE - 1
                        y_q = 65535
                    else:
                        y_q = ((dy_rel - cy * chunk_span_y) + (pos_quantum >> 1)) // pos_quantum
                        if y_q > 65535:
                            y_q = 65535
                sid = cell_pack_collector.get_size_idx(master_b, orient_rot, c_w_um, c_h_um, dbu)
                cell_pack_collector.add_cell(cp_node_b, cx, cy, x_q, y_q, sid, c_area, c_kind)

            if cell_name_collector is not None:
                nx_q = int((ix - die_x0_i) * inv_span_x_name + 0.5)
                if nx_q < 0:
                    nx_q = 0
                elif nx_q > 65535:
                    nx_q = 65535
                ny_q = int((iy - die_y0_i) * inv_span_y_name + 0.5)
                if ny_q < 0:
                    ny_q = 0
                elif ny_q > 65535:
                    ny_q = 65535
                cell_name_collector.add_cell(raw_inst_b, sep_b, nx_q, ny_q, c_kind)

            if bist_ctrl_node_b is not None or s1 > 0:
                if bist_ctrl_node_b is not None:
                    prefix_b = bist_ctrl_node_b
                else:
                    s2 = raw_inst_b.find(sep_b, s1 + 1)
                    prefix_b = raw_inst_b[:s2] if s2 > 0 else raw_inst_b[:s1]
                acc = mod_accs.get(prefix_b)
                if acc is None:
                    if len(mod_accs) < 600 or (bist_ctrl_node_b is not None and len(mod_accs) < 1000):
                        acc = _FastModAcc()
                        mod_accs[prefix_b] = acc
                    else:
                        continue
                cnt = acc.count + 1
                acc.count = cnt
                acc.area += c_area
                acc.sum_ix += ix
                acc.sum_iy += iy
                if cnt <= MAX_MOD_SAMPLES:
                    acc.ixs.append(ix)
                    acc.iys.append(iy)
                else:
                    h = (cnt * 2654435761) & 0xFFFFFFFF
                    r = ((h ^ (h >> 16)) * cnt) >> 32
                    if r < MAX_MOD_SAMPLES:
                        acc.ixs[r] = ix
                        acc.iys[r] = iy
                tx = int((ix - die_x0_i) * inv_span_x_tile)
                if tx < 0:
                    tx = 0
                elif tx > 63:
                    tx = 63
                ty = int((iy - die_y0_i) * inv_span_y_tile)
                if ty < 0:
                    ty = 0
                elif ty > 63:
                    ty = 63
                acc.tiles[(ty << 6) | tx] += c_area
            continue

        # === COLD PATH: Hard Macro (SRAM / IP / Custom Macro / Sub-block) ===
        if len(macros_out) >= 4000:
            continue
        pm = _COMP_PLACE_B_RE.search(rest_b)
        if pm is None:
            continue
        status_raw = pm.group(1).upper()
        status_str = "FIXED" if status_raw in (b"FIXED", b"COVER") else "PLACED"
        ix = int(pm.group(2))
        iy = int(pm.group(3))
        orient_b = pm.group(4).upper()
        orient: Orient = _VALID_ORIENTS_B.get(orient_b, "N")
        inst_str = raw_inst_b.replace(b"\\", b"").decode("utf-8", "replace")
        master_str = master_b.replace(b"\\", b"").decode("utf-8", "replace")
        llx_um = round(ix / dbu, 4)
        lly_um = round(iy / dbu, 4)

        if isinstance(info, MacroClassification):
            base_cls = info
        else:
            base_cls = MacroClassification(
                is_hard_macro=True,
                kind="sram" if bist_entry is not None else "macro",
            )

        final_cls: MacroClassification | None = base_cls
        if classifier is not None:
            final_cls = classifier.enrich_macro_instance(
                inst_str,
                master_str,
                base_cls,
                status=status_str,
                llx=llx_um,
                lly=lly_um,
                orient=orient,
            )
            if final_cls is None or not final_cls.is_hard_macro:
                continue

        mkind = "sram" if bist_entry is not None else final_cls.kind
        w = float(final_cls.width_um or 40.0)
        h = float(final_cls.height_um or 40.0)
        bist_grp = (bist_entry[0] if bist_entry else None) or final_cls.bist_group
        bist_ctrl = (bist_entry[1] if bist_entry else None) or final_cls.bist_controller
        attrs = sanitize_macro_attributes(final_cls.attributes)

        halo = (0.0, 0.0, 0.0, 0.0)
        if b"HALO" in rest_b or b"halo" in rest_b:
            hm = _HALO_B_RE.search(rest_b)
            if hm:
                halo = tuple(round(int(hm.group(i)) / dbu, 3) for i in range(1, 5))  # type: ignore[assignment]

        sep_str = sep_b.decode("ascii")
        hier_pref = ""
        if sep_str in inst_str:
            parts = [p for p in inst_str.split(sep_str) if p]
            if len(parts) > 1:
                hier_pref = sep_str.join(parts[: min(2, len(parts) - 1)])

        macro_poly: list[tuple[float, float]] | None = None
        if final_cls.polygon and len(final_cls.polygon) >= 3:
            cleaned = ensure_ccw(simplify_polygon([(float(px), float(py)) for px, py in final_cls.polygon]))
            if len(cleaned) >= 3 and len(cleaned) <= 256 and not is_rect_polygon(cleaned, w, h):
                macro_poly = cleaned

        macros_out.append(
            MacroBox(
                inst_name=inst_str,
                master=master_str,
                kind=mkind,  # type: ignore[arg-type]
                llx=llx_um,
                lly=lly_um,
                width=round(w, 4),
                height=round(h, 4),
                orient=orient,
                status="FIXED" if status_str == "FIXED" else "PLACED",
                halo_um=halo,
                bist_group=bist_grp,
                bist_controller=bist_ctrl,
                hier_prefix=hier_pref,
                polygon=macro_poly,
                attributes=attrs,
            )
        )

    return std_count, std_area, ignored_count, ff_count, lat_count


# Globals populated right before `fork` so child processes inherit read-only state with zero IPC pickling
_FORK_CTX: dict[str, Any] = {}


def _fork_parse_range(
    args: tuple[int, int],
) -> tuple[
    list[MacroBox],
    list[float],
    tuple[list[float], ...],
    tuple[list[float], list[float], list[float]],
    dict[bytes, _FastModAcc],
    _CellPackCollector | None,
    _CellNameCollector | None,
    dict[bytes, tuple[str, str]],
    array | None,
    array | None,
    array | None,
    int,
    float,
    int,
    int,
    int,
]:
    start_off, end_off = args
    ctx = _FORK_CTX
    def_path: Path = ctx["def_path"]
    grid_size: int = ctx["grid_size"]
    master_cache = dict(ctx["master_seed"])
    lef_macros: dict[str, dict[str, Any]] = ctx["lef_macros"]
    classifier: FloorplanMacroClassifier | None = ctx["classifier"]
    default_classifier: DefaultMacroClassifier = ctx["default_classifier"]
    cell_classifier: FloorplanCellClassifier | None = ctx["cell_classifier"]
    default_cell_classifier: DefaultCellClassifier = ctx["default_cell_classifier"]
    ignored_inst_prefixes_b: tuple[bytes, ...] = ctx["ignored_inst_prefixes_b"]
    has_ignored_inst_prefixes: bool = ctx["has_ignored_inst_prefixes"]
    scope_kind: str = ctx["scope_kind"]
    exact_macro_b_set: set[bytes] = ctx["exact_macro_b_set"]
    has_exact_macros: bool = ctx["has_exact_macros"]
    bist_b_lookup: dict[bytes, tuple[str, str | None]] = ctx["bist_b_lookup"]
    has_bist: bool = ctx["has_bist"]
    dbu: float = ctx["dbu"]
    die_x0_i: int = ctx["die_x0_i"]
    die_y0_i: int = ctx["die_y0_i"]
    inv_span_x_grid: float = ctx["inv_span_x_grid"]
    inv_span_y_grid: float = ctx["inv_span_y_grid"]
    inv_span_x_tile: float = ctx["inv_span_x_tile"]
    inv_span_y_tile: float = ctx["inv_span_y_tile"]
    sep_b: bytes = ctx["sep_b"]
    include_cell_pack: bool = ctx["include_cell_pack"]
    include_cell_name_pack: bool = ctx["include_cell_name_pack"]
    inv_span_x_name: float = ctx["inv_span_x_name"]
    inv_span_y_name: float = ctx["inv_span_y_name"]
    chunk_span_x: int = ctx["chunk_span_x"]
    chunk_span_y: int = ctx["chunk_span_y"]
    pos_quantum: int = ctx["pos_quantum"]
    cell_hier_depth: int = ctx["cell_hier_depth"]
    mbist_ctrl_re: re.Pattern[bytes] | None = ctx["mbist_ctrl_re"]
    mbist_index: _MbistMasterIndex | None = ctx["mbist_index"]
    bist_ctrl_prefixes_b: tuple[tuple[bytes, bytes], ...] = ctx["bist_ctrl_prefixes_b"]

    macros_part: list[MacroBox] = []
    grid_len = grid_size * grid_size
    density_part = [0.0] * grid_len
    vt_lvt_part = [0.0] * grid_len
    vt_rvt_part = [0.0] * grid_len
    vt_hvt_part = [0.0] * grid_len
    vt_slvt_part = [0.0] * grid_len
    vt_lvt_llp_part = [0.0] * grid_len
    vt_rvt_llp_part = [0.0] * grid_len
    vt_hvt_llp_part = [0.0] * grid_len
    vt_slvt_llp_part = [0.0] * grid_len
    vt_outs_part: tuple[list[float] | None, ...] = (
        None,
        vt_lvt_part,
        vt_rvt_part,
        vt_hvt_part,
        vt_slvt_part,
        vt_lvt_llp_part,
        vt_rvt_llp_part,
        vt_hvt_llp_part,
        vt_slvt_llp_part,
    )
    drv_sub1x_part = [0.0] * grid_len
    drv_d1_d3_part = [0.0] * grid_len
    drv_d4_plus_part = [0.0] * grid_len
    mod_accs_part: dict[bytes, _FastModAcc] = {}
    cp_collector = _CellPackCollector() if include_cell_pack else None
    cn_collector = _CellNameCollector() if include_cell_name_pack else None
    controller_cells_part: dict[bytes, tuple[str, str]] = {}
    seq_hashes_part: array | None = array("q") if mbist_index is not None else None
    exc_hashes_part: array | None = array("q") if mbist_index is not None else None
    exc_pids_part: array | None = array("I") if mbist_index is not None else None
    total_cnt = 0
    total_area = 0.0
    total_ignored = 0
    total_ff = 0
    total_lat = 0

    rem = b""
    pos = start_off
    with def_path.open("rb") as f:
        f.seek(start_off)
        while pos < end_off:
            to_read = min(COMP_BLOCK_BYTES, end_off - pos)
            chunk = f.read(to_read)
            if not chunk:
                break
            pos += len(chunk)
            buf = rem + chunk
            last_semi = buf.rfind(b";")
            if last_semi < 0:
                rem = buf
                continue
            block = buf[: last_semi + 1]
            rem = buf[last_semi + 1 :]
            c, a, ign, ffc, latc = _process_components_block(
                block,
                master_cache=master_cache,
                lef_macros=lef_macros,
                classifier=classifier,
                default_classifier=default_classifier,
                cell_classifier=cell_classifier,
                default_cell_classifier=default_cell_classifier,
                ignored_inst_prefixes_b=ignored_inst_prefixes_b,
                has_ignored_inst_prefixes=has_ignored_inst_prefixes,
                scope_kind=scope_kind,
                exact_macro_b_set=exact_macro_b_set,
                has_exact_macros=has_exact_macros,
                bist_b_lookup=bist_b_lookup,
                has_bist=has_bist,
                dbu=dbu,
                die_x0_i=die_x0_i,
                die_y0_i=die_y0_i,
                inv_span_x_grid=inv_span_x_grid,
                inv_span_y_grid=inv_span_y_grid,
                inv_span_x_tile=inv_span_x_tile,
                inv_span_y_tile=inv_span_y_tile,
                grid_size=grid_size,
                sep_b=sep_b,
                macros_out=macros_part,
                density_out=density_part,
                mod_accs=mod_accs_part,
                vt_outs=vt_outs_part,
                drv_sub1x_out=drv_sub1x_part,
                drv_d1_d3_out=drv_d1_d3_part,
                drv_d4_plus_out=drv_d4_plus_part,
                cell_pack_collector=cp_collector,
                cell_name_collector=cn_collector,
                inv_span_x_name=inv_span_x_name,
                inv_span_y_name=inv_span_y_name,
                chunk_span_x=chunk_span_x,
                chunk_span_y=chunk_span_y,
                pos_quantum=pos_quantum,
                cell_hier_depth=cell_hier_depth,
                mbist_ctrl_re=mbist_ctrl_re,
                controller_cells_out=controller_cells_part,
                mbist_index=mbist_index,
                mbist_seq_hashes_out=seq_hashes_part,
                mbist_exc_hashes_out=exc_hashes_part,
                mbist_exc_pids_out=exc_pids_part,
                bist_ctrl_prefixes_b=bist_ctrl_prefixes_b,
            )
            total_cnt += c
            total_area += a
            total_ignored += ign
            total_ff += ffc
            total_lat += latc

    if rem.strip():
        c, a, ign, ffc, latc = _process_components_block(
            rem,
            master_cache=master_cache,
            lef_macros=lef_macros,
            classifier=classifier,
            default_classifier=default_classifier,
            cell_classifier=cell_classifier,
            default_cell_classifier=default_cell_classifier,
            ignored_inst_prefixes_b=ignored_inst_prefixes_b,
            has_ignored_inst_prefixes=has_ignored_inst_prefixes,
            scope_kind=scope_kind,
            exact_macro_b_set=exact_macro_b_set,
            has_exact_macros=has_exact_macros,
            bist_b_lookup=bist_b_lookup,
            has_bist=has_bist,
            dbu=dbu,
            die_x0_i=die_x0_i,
            die_y0_i=die_y0_i,
            inv_span_x_grid=inv_span_x_grid,
            inv_span_y_grid=inv_span_y_grid,
            inv_span_x_tile=inv_span_x_tile,
            inv_span_y_tile=inv_span_y_tile,
            grid_size=grid_size,
            sep_b=sep_b,
            macros_out=macros_part,
            density_out=density_part,
            mod_accs=mod_accs_part,
            vt_outs=vt_outs_part,
            drv_sub1x_out=drv_sub1x_part,
            drv_d1_d3_out=drv_d1_d3_part,
            drv_d4_plus_out=drv_d4_plus_part,
            cell_pack_collector=cp_collector,
            cell_name_collector=cn_collector,
            inv_span_x_name=inv_span_x_name,
            inv_span_y_name=inv_span_y_name,
            chunk_span_x=chunk_span_x,
            chunk_span_y=chunk_span_y,
            pos_quantum=pos_quantum,
            cell_hier_depth=cell_hier_depth,
            mbist_ctrl_re=mbist_ctrl_re,
            controller_cells_out=controller_cells_part,
            mbist_index=mbist_index,
            mbist_seq_hashes_out=seq_hashes_part,
            mbist_exc_hashes_out=exc_hashes_part,
            mbist_exc_pids_out=exc_pids_part,
            bist_ctrl_prefixes_b=bist_ctrl_prefixes_b,
        )
        total_cnt += c
        total_area += a
        total_ignored += ign
        total_ff += ffc
        total_lat += latc

    return (
        macros_part,
        density_part,
        (
            vt_lvt_part,
            vt_rvt_part,
            vt_hvt_part,
            vt_slvt_part,
            vt_lvt_llp_part,
            vt_rvt_llp_part,
            vt_hvt_llp_part,
            vt_slvt_llp_part,
        ),
        (drv_sub1x_part, drv_d1_d3_part, drv_d4_plus_part),
        mod_accs_part,
        cp_collector,
        cn_collector,
        controller_cells_part,
        seq_hashes_part,
        exc_hashes_part,
        exc_pids_part,
        total_cnt,
        total_area,
        total_ignored,
        total_ff,
        total_lat,
    )


def _parse_pins_bytes(buf: bytes, dbu: float, die_bbox: tuple[float, float, float, float], pins_out: list[PinMarker]) -> None:
    if b"#" in buf:
        buf = _COMMENT_B_RE.sub(b"", buf)
    dir_re = re.compile(rb"\+\s*DIRECTION\s+(INPUT|OUTPUT|INOUT|FEEDTHRU)", re.IGNORECASE)
    loc_re = re.compile(rb"\+\s*(?:PLACED|FIXED|COVER)\s*\(\s*([+-]?\d+)\s+([+-]?\d+)\s*\)", re.IGNORECASE)
    lay_re = re.compile(rb"\+\s*LAYER\s+(\S+)", re.IGNORECASE)
    use_pg_re = re.compile(rb"\+\s*USE\s+(?:POWER|GROUND)\b", re.IGNORECASE)
    for st in buf.split(b";"):
        if len(pins_out) >= 4000:
            break
        st_s = st.lstrip()
        if len(st_s) < 6 or st_s[0] != 45 or st_s[1] > 32:
            continue
        if use_pg_re.search(st_s):
            continue
        parts = st_s[2:].split(None, 1)
        if not parts:
            continue
        name = parts[0].decode("utf-8", "replace")
        lm = loc_re.search(st_s)
        if lm:
            px, py = int(lm.group(1)) / dbu, int(lm.group(2)) / dbu
        else:
            pts = _PT_B_RE.findall(st_s)
            if not pts or pts[0][0] == b"*" or pts[0][1] == b"*":
                continue
            px, py = int(pts[0][0]) / dbu, int(pts[0][1]) / dbu
        dm = dir_re.search(st_s)
        direction = dm.group(1).decode("ascii").upper() if dm else "INOUT"
        lay_m = lay_re.search(st_s)
        pins_out.append(
            PinMarker(
                name=name,
                direction=direction,  # type: ignore[arg-type]
                x=round(px, 4),
                y=round(py, 4),
                layer=lay_m.group(1).decode("utf-8", "replace") if lay_m else None,
                side=_pin_side(px, py, die_bbox),  # type: ignore[arg-type]
            )
        )


_REGION_TYPE_B_RE = re.compile(rb"\+\s*TYPE\s+(FENCE|GUIDE)\b", re.IGNORECASE)
_GROUP_REGION_B_RE = re.compile(rb"\+\s*REGION\s+(\S+)", re.IGNORECASE)


def _parse_regions_or_blockages_bytes(buf: bytes, sec: bytes, dbu: float, regions_out: list[RegionBox]) -> None:
    if b"#" in buf:
        buf = _COMMENT_B_RE.sub(b"", buf)
    is_blk = sec == b"BLOCKAGES"
    for st in buf.split(b";"):
        if len(regions_out) >= 1000:
            break
        st_s = st.lstrip()
        if len(st_s) < 6 or st_s[0] != 45:
            continue
        raw_pts = _PT_B_RE.findall(st_s)
        if len(raw_pts) < 2:
            continue
        if is_blk:
            up = st_s.upper()
            if b"LAYER" in up and b"PLACEMENT" not in up:
                continue
            kind = "soft_blockage" if (b"SOFT" in up or b"PARTIAL" in up) else "blockage"
            for i in range(0, len(raw_pts) - 1, 2):
                box = _expand_def_points_b([raw_pts[i], raw_pts[i + 1]], dbu)
                if len(box) >= 3 and len(regions_out) < 1000:
                    regions_out.append(RegionBox(name=f"BLK_{len(regions_out) + 1}", kind=kind, bound_type=kind, points=box))  # type: ignore[arg-type]
        else:
            parts = st_s[1:].split(None, 1)
            rname = parts[0].decode("utf-8", "replace") if parts else f"REG_{len(regions_out) + 1}"
            tm = _REGION_TYPE_B_RE.search(st_s)
            btype = tm.group(1).decode("ascii", "ignore").lower() if tm else "region"
            for i in range(0, len(raw_pts) - 1, 2):
                box = _expand_def_points_b([raw_pts[i], raw_pts[i + 1]], dbu)
                if len(box) >= 3 and len(regions_out) < 1000:
                    regions_out.append(RegionBox(name=rname, kind="region", bound_type=btype, points=box))  # type: ignore[arg-type]


def _parse_groups_bytes(buf: bytes, groups_to_region: dict[str, list[str]]) -> None:
    if b"#" in buf:
        buf = _COMMENT_B_RE.sub(b"", buf)
    for st in buf.split(b";"):
        st_s = st.lstrip()
        if len(st_s) < 4 or st_s[0] != 45:
            continue
        rm = _GROUP_REGION_B_RE.search(st_s)
        if not rm:
            continue
        rname = rm.group(1).decode("utf-8", "replace").strip()
        if not rname:
            continue
        head = st_s[1 : st_s.find(b"+") if b"+" in st_s else len(st_s)]
        toks = [t.decode("utf-8", "replace").replace("\\/", "/") for t in head.split()]
        if len(toks) < 2:
            continue
        pats = groups_to_region.setdefault(rname, [])
        for pat in toks[1:]:
            if len(pats) >= 64:
                break
            if pat and pat not in pats:
                pats.append(pat[:256])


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


def _solve_mbist_from_edges(
    edge_parts: list[tuple[array, array, list[tuple[int, int, bytes]]]],
    *,
    target_sram_list: list[str],
    controller_cells: dict[bytes, tuple[str, str]],
    hierarchy_separator: str,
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

    ihash = _inst_hash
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


def parse_def_with_packs(
    def_path: Path,
    lef_macros: dict[str, dict[str, Any]],
    *,
    fp_ver: str,
    prev_fp_ver: str | None = None,
    design_stage: str | None = None,
    tool_name: str | None = None,
    net_ver: str | None = None,
    revision: str | None = None,
    layout: str | None = None,
    eco_num: str | None = None,
    scope_kind: str = "subblock",
    bist_map: dict[str, dict[str, str | None] | str] | None = None,
    macro_classifier: FloorplanMacroClassifier | None = None,
    cell_classifier: FloorplanCellClassifier | None = None,
    hierarchy_separator: str = "/",
    grid_size: int = 64,
    workers: int | None = None,
    include_cell_pack: bool = True,
    include_cell_name_pack: bool = True,
    cell_hier_depth: int = 2,
    auto_detect_bist: bool = True,
) -> tuple[FloorplanScene, BuiltCellPack | None, BuiltCellNamePack | None]:
    """High-speed DEF(.gz) + LEF extractor returning `(FloorplanScene, BuiltCellPack | None, BuiltCellNamePack | None)`."""
    if not (1 <= cell_hier_depth <= MAX_HIER_DEPTH):
        raise ValueError(f"cell_hier_depth must be between 1 and {MAX_HIER_DEPTH}.")
    bist_b_lookup: dict[bytes, tuple[str, str | None]] = {}
    for k, v in (bist_map or {}).items():
        clean_b = k.strip().replace("\\", "").encode("utf-8")
        if isinstance(v, str) and v.strip():
            bist_b_lookup[clean_b] = (v.strip(), None)
        elif isinstance(v, dict) and v.get("bist_group"):
            bist_b_lookup[clean_b] = (
                str(v["bist_group"]).strip(),
                str(v["controller"]).strip() if v.get("controller") else None,
            )
    has_bist = bool(bist_b_lookup)
    mbist_ctrl_re = _compile_mbist_ctrl_re(hierarchy_separator) if auto_detect_bist else None
    controller_cells: dict[bytes, tuple[str, str]] = {}
    default_classifier = DefaultMacroClassifier()
    default_cell_classifier = DefaultCellClassifier()
    exact_macro_b_set: set[bytes] = set()
    if macro_classifier is not None:
        for raw_inst in macro_classifier.exact_hard_macro_instances() or ():
            clean_inst = str(raw_inst).strip().replace("\\", "")
            if clean_inst:
                exact_macro_b_set.add(clean_inst.encode("utf-8"))
    has_exact_macros = bool(exact_macro_b_set)
    ignored_inst_prefixes_list: list[bytes] = []
    if cell_classifier is not None:
        for raw_pref in cell_classifier.ignored_instance_prefixes() or ():
            clean_pref = str(raw_pref).strip().replace("\\", "")
            if clean_pref:
                ignored_inst_prefixes_list.append(clean_pref.encode("utf-8"))
    ignored_inst_prefixes_b = tuple(ignored_inst_prefixes_list)
    has_ignored_inst_prefixes = bool(ignored_inst_prefixes_b)
    sep_b = hierarchy_separator.encode("ascii")
    bist_ctrl_set_s: set[str] = set()
    for _, ctrl_s in bist_b_lookup.values():
        if not ctrl_s:
            continue
        clean_ctrl = ctrl_s.replace("\\", "").strip().strip(hierarchy_separator)
        if clean_ctrl and clean_ctrl.count(hierarchy_separator) + 1 <= MAX_NODE_DEPTH:
            bist_ctrl_set_s.add(clean_ctrl)
    bist_ctrl_prefixes_b: tuple[tuple[bytes, bytes], ...] = tuple(
        (cp_b, cp_b + sep_b)
        for cp_b in sorted((s.encode("utf-8") for s in bist_ctrl_set_s), key=len, reverse=True)
    )
    master_seed = _build_master_seed(
        lef_macros, scope_kind, macro_classifier, default_classifier, cell_classifier, default_cell_classifier
    )
    mbist_index: _MbistMasterIndex | None = _build_mbist_master_index(lef_macros, master_seed) if auto_detect_bist else None
    master_cache = dict(master_seed)

    design_name = def_path.stem.removesuffix(".def")
    dbu = 1000.0
    raw_die_pts: list[tuple[bytes, bytes]] = []
    die_polygon: list[tuple[float, float]] = []
    die_bbox: tuple[float, float, float, float] = (0.0, 0.0, 1000.0, 1000.0)
    macros: list[MacroBox] = []
    pins: list[PinMarker] = []
    regions: list[RegionBox] = []
    groups_to_region: dict[str, list[str]] = {}
    grid_len = grid_size * grid_size
    density = [0.0] * grid_len
    vt_lvt = [0.0] * grid_len
    vt_rvt = [0.0] * grid_len
    vt_hvt = [0.0] * grid_len
    vt_slvt = [0.0] * grid_len
    vt_lvt_llp = [0.0] * grid_len
    vt_rvt_llp = [0.0] * grid_len
    vt_hvt_llp = [0.0] * grid_len
    vt_slvt_llp = [0.0] * grid_len
    vt_outs_stream: tuple[list[float] | None, ...] = (
        None,
        vt_lvt,
        vt_rvt,
        vt_hvt,
        vt_slvt,
        vt_lvt_llp,
        vt_rvt_llp,
        vt_hvt_llp,
        vt_slvt_llp,
    )
    drv_sub1x = [0.0] * grid_len
    drv_d1_d3 = [0.0] * grid_len
    drv_d4_plus = [0.0] * grid_len
    mod_accs: dict[bytes, _FastModAcc] = {}
    stream_cp_collector: _CellPackCollector | None = _CellPackCollector() if include_cell_pack else None
    fork_cp_collectors: list[_CellPackCollector] = []
    stream_cn_collector: _CellNameCollector | None = _CellNameCollector() if include_cell_name_pack else None
    fork_cn_collectors: list[_CellNameCollector] = []
    stream_seq_hashes: array | None = array("q") if auto_detect_bist else None
    stream_exc_hashes: array | None = array("q") if auto_detect_bist else None
    stream_exc_pids: array | None = array("I") if auto_detect_bist else None
    fork_seq_hashes_parts: list[array] = []
    fork_exc_hashes_parts: list[array] = []
    fork_exc_pids_parts: list[array] = []
    std_cell_count = 0
    std_cell_area = 0.0
    ignored_cell_count = 0
    ff_cell_count = 0
    lat_cell_count = 0

    is_gz = def_path.name.lower().endswith(".gz")
    file_size = def_path.stat().st_size if def_path.is_file() else 0
    n_workers_cfg = min(workers or (os.cpu_count() or 1), 16)
    has_fork_support = sys.platform.startswith("linux") and "fork" in mp.get_all_start_methods() and n_workers_cfg >= 2
    can_fork = (not is_gz) and file_size >= PARALLEL_DEF_MIN_BYTES and has_fork_support
    comp_ranges: list[tuple[int, int]] = []  # Recorded during scan for uncompressed DEF
    net_ranges: list[tuple[int, int]] = []  # Recorded during scan for uncompressed DEF (local MBIST fanout)

    def _grid_factors() -> tuple[int, int, float, float, float, float, float, float, int, int, int]:
        x0, y0, x1, y1 = die_bbox
        x0_i = int(round(x0 * dbu))
        y0_i = int(round(y0 * dbu))
        x1_i = max(x0_i + 1, int(round(x1 * dbu)))
        y1_i = max(y0_i + 1, int(round(y1 * dbu)))
        dx_i = max(x1_i - x0_i, 1)
        dy_i = max(y1_i - y0_i, 1)
        (c_span_x, c_span_y), pos_q = compute_chunk_quantization((x0_i, y0_i, x1_i, y1_i))
        return (
            x0_i,
            y0_i,
            grid_size / dx_i,
            grid_size / dy_i,
            float(MODULE_TILE_GRID) / dx_i,
            float(MODULE_TILE_GRID) / dy_i,
            65535.0 / dx_i,
            65535.0 / dy_i,
            c_span_x,
            c_span_y,
            pos_q,
        )

    # State machine over 16 MiB raw byte chunks
    mode: bytes = b"TOP"  # TOP | SKIP | COMPONENTS | NETS_MBIST | PINS | BLOCKAGES | REGIONS | HEADER_STMT
    skip_kw: bytes = b""
    skip_end_tok: bytes = b""
    skip_start_abs = 0
    header_kw: bytes = b""
    sec_buf = bytearray()
    comp_rem = b""
    comp_start_abs = 0
    saw_components_stream = False
    nets_rem = b""
    mbist_stream_done = False
    mbist_stream_target_srams: list[str] = []
    mbist_stream_edge_parts: list[tuple[array, array, list[tuple[int, int, bytes]]]] = []
    mbist_stream_ctx: dict[str, Any] | None = None
    mbist_pool: Any = None
    mbist_in_flight: deque[Any] = deque()
    mbist_max_inflight = max(2, n_workers_cfg * 2)
    mbist_inline_es = array("q")
    mbist_inline_ed = array("q")
    mbist_inline_se: list[tuple[int, int, bytes]] = []

    def _submit_stream_nets(chunk_b: bytes) -> None:
        if not chunk_b or mbist_stream_ctx is None:
            return
        if mbist_pool is not None:
            for sub_b in _iter_semi_subblocks(chunk_b, MBIST_STREAM_BLOCK_BYTES):
                mbist_in_flight.append(mbist_pool.apply_async(_fork_parse_nets_block, (sub_b,)))
                while len(mbist_in_flight) >= mbist_max_inflight:
                    mbist_stream_edge_parts.append(mbist_in_flight.popleft().get())
        else:
            _parse_nets_block_fast(chunk_b, mbist_stream_ctx, mbist_inline_es, mbist_inline_ed, mbist_inline_se)

    def _finish_stream_nets(*, drain: bool) -> None:
        nonlocal mbist_pool, mbist_stream_done
        if drain:
            while mbist_in_flight:
                mbist_stream_edge_parts.append(mbist_in_flight.popleft().get())
            if mbist_inline_es or mbist_inline_se:
                mbist_stream_edge_parts.append((mbist_inline_es, mbist_inline_ed, mbist_inline_se))
            mbist_stream_done = True
        if mbist_pool is not None:
            if drain:
                mbist_pool.close()
                mbist_pool.join()
            else:
                mbist_pool.terminate()
                mbist_pool.join()
            mbist_pool = None
        _NETS_FORK_CTX.clear()

    buf = b""
    buf_abs_start = 0  # Absolute file byte offset corresponding to buf[0]

    try:
        for chunk in _iter_raw_chunks(def_path, CHUNK_BYTES):
            buf = buf + chunk
            pos = 0
            blen = len(buf)

            while pos < blen:
                if mode == b"SKIP":
                    if skip_kw == b"NETS":
                        end_m = _find_end_nets(buf, pos)
                        if end_m is None:
                            keep = min(64, blen - pos)
                            drop = blen - keep
                            buf = buf[drop:]
                            buf_abs_start += drop
                            pos = blen
                            break
                        if not is_gz:
                            net_ranges.append((skip_start_abs, buf_abs_start + end_m.start()))
                        pos = end_m.end()
                        skip_kw = b""
                        mode = b"TOP"
                        continue
                    # C memmem scan across multi-hundred-MB SPECIALNETS / FILLS / VIAS
                    ep = buf.find(skip_end_tok, pos)
                    if ep < 0:
                        # Keep last 64 bytes in case 'END ...' straddles a 16 MiB chunk boundary
                        keep = min(64, blen - pos)
                        drop = blen - keep
                        buf = buf[drop:]
                        buf_abs_start += drop
                        pos = blen  # exit inner while -> read next chunk
                        break
                    nl = buf.find(b"\n", ep + len(skip_end_tok))
                    pos = (nl + 1) if nl >= 0 else (ep + len(skip_end_tok))
                    skip_kw = b""
                    mode = b"TOP"
                    continue

                if mode == b"NETS_MBIST":
                    rem_len = len(nets_rem)
                    work = (nets_rem + buf[pos:]) if rem_len else buf[pos:]
                    end_m = _find_end_nets(work, 0)
                    if end_m is None:
                        last_semi = work.rfind(b";")
                        if last_semi >= 0:
                            _submit_stream_nets(work[: last_semi + 1])
                            nets_rem = work[last_semi + 1 :]
                        else:
                            nets_rem = work
                        buf_abs_start += blen
                        buf = b""
                        break
                    nets_rem = b""
                    if end_m.start() > 0:
                        _submit_stream_nets(work[: end_m.start()])
                    _finish_stream_nets(drain=True)
                    pos += max(0, end_m.end() - rem_len)
                    mode = b"TOP"
                    continue

                if mode == b"HEADER_STMT":
                    semi = buf.find(b";", pos)
                    if semi < 0:
                        sec_buf.extend(buf[pos:])
                        buf_abs_start += blen
                        buf = b""
                        break
                    sec_buf.extend(buf[pos : semi + 1])
                    pos = semi + 1
                    stmt_b = bytes(sec_buf)
                    sec_buf.clear()
                    if b"#" in stmt_b:
                        stmt_b = _COMMENT_B_RE.sub(b"", stmt_b)
                    if header_kw == b"DESIGN":
                        dm = re.search(rb"DESIGN\s+([^\s;]+)", stmt_b, re.IGNORECASE)
                        if dm:
                            design_name = dm.group(1).decode("utf-8", "replace")
                    elif header_kw == b"UNITS":
                        um = re.search(rb"MICRONS\s+(\d+)", stmt_b, re.IGNORECASE)
                        if um:
                            dbu = float(int(um.group(1)))
                            if raw_die_pts:
                                pts = _expand_def_points_b(raw_die_pts, dbu)
                                if len(pts) >= 3:
                                    die_polygon = pts
                                    xs = [p[0] for p in pts]
                                    ys = [p[1] for p in pts]
                                    die_bbox = (min(xs), min(ys), max(xs), max(ys))
                    elif header_kw == b"DIEAREA":
                        raw_die_pts = _PT_B_RE.findall(stmt_b)
                        pts = _expand_def_points_b(raw_die_pts, dbu)
                        if len(pts) >= 3:
                            die_polygon = pts
                            xs = [p[0] for p in pts]
                            ys = [p[1] for p in pts]
                            die_bbox = (min(xs), min(ys), max(xs), max(ys))
                    mode = b"TOP"
                    continue

                if mode == b"COMPONENTS":
                    if can_fork:
                        ep = buf.find(b"END COMPONENTS", pos)
                        if ep >= 0:
                            end_m = _END_SEC_RES[b"COMPONENTS"].search(buf, max(pos, ep - 16), min(blen, ep + 32))
                        elif buf.find(b"END  COMPONENTS", pos) >= 0 or buf.find(b"END\tCOMPONENTS", pos) >= 0 or buf.find(b"end components", pos) >= 0:
                            end_m = _END_SEC_RES[b"COMPONENTS"].search(buf, pos)
                        else:
                            end_m = None
                        if end_m is None:
                            keep = min(64, blen - pos)
                            drop = blen - keep
                            buf = buf[drop:]
                            buf_abs_start += drop
                            break
                        comp_end_abs = buf_abs_start + end_m.start()
                        comp_ranges.append((comp_start_abs, comp_end_abs))
                        pos = end_m.end()
                        mode = b"TOP"
                        continue

                    end_m = _END_SEC_RES[b"COMPONENTS"].search(buf, pos)
                    # Streaming single-process bytes fast path (for .def.gz or < 32 MiB .def)
                    die_x0_i, die_y0_i, inv_gx, inv_gy, inv_tx, inv_ty, inv_nx, inv_ny, c_span_x, c_span_y, pos_q = _grid_factors()
                    if end_m is None:
                        work = comp_rem + buf[pos:]
                        last_semi = work.rfind(b";")
                        if last_semi >= 0:
                            c, a, ign, ffc, latc = _process_components_block(
                                work[: last_semi + 1],
                                master_cache=master_cache,
                                lef_macros=lef_macros,
                                classifier=macro_classifier,
                                default_classifier=default_classifier,
                                cell_classifier=cell_classifier,
                                default_cell_classifier=default_cell_classifier,
                                ignored_inst_prefixes_b=ignored_inst_prefixes_b,
                                has_ignored_inst_prefixes=has_ignored_inst_prefixes,
                                scope_kind=scope_kind,
                                exact_macro_b_set=exact_macro_b_set,
                                has_exact_macros=has_exact_macros,
                                bist_b_lookup=bist_b_lookup,
                                has_bist=has_bist,
                                dbu=dbu,
                                die_x0_i=die_x0_i,
                                die_y0_i=die_y0_i,
                                inv_span_x_grid=inv_gx,
                                inv_span_y_grid=inv_gy,
                                inv_span_x_tile=inv_tx,
                                inv_span_y_tile=inv_ty,
                                grid_size=grid_size,
                                sep_b=sep_b,
                                macros_out=macros,
                                density_out=density,
                                mod_accs=mod_accs,
                                vt_outs=vt_outs_stream,
                                drv_sub1x_out=drv_sub1x,
                                drv_d1_d3_out=drv_d1_d3,
                                drv_d4_plus_out=drv_d4_plus,
                                cell_pack_collector=stream_cp_collector,
                                cell_name_collector=stream_cn_collector,
                                inv_span_x_name=inv_nx,
                                inv_span_y_name=inv_ny,
                                chunk_span_x=c_span_x,
                                chunk_span_y=c_span_y,
                                pos_quantum=pos_q,
                                cell_hier_depth=cell_hier_depth,
                                mbist_ctrl_re=mbist_ctrl_re,
                                controller_cells_out=controller_cells,
                                mbist_index=mbist_index,
                                mbist_seq_hashes_out=stream_seq_hashes,
                                mbist_exc_hashes_out=stream_exc_hashes,
                                mbist_exc_pids_out=stream_exc_pids,
                                bist_ctrl_prefixes_b=bist_ctrl_prefixes_b,
                            )
                            std_cell_count += c
                            std_cell_area += a
                            ignored_cell_count += ign
                            ff_cell_count += ffc
                            lat_cell_count += latc
                            comp_rem = work[last_semi + 1 :]
                        else:
                            comp_rem = work
                        buf_abs_start += blen
                        buf = b""
                        break

                    work = comp_rem + buf[pos : end_m.start()]
                    comp_rem = b""
                    if work:
                        c, a, ign, ffc, latc = _process_components_block(
                            work,
                            master_cache=master_cache,
                            lef_macros=lef_macros,
                            classifier=macro_classifier,
                            default_classifier=default_classifier,
                            cell_classifier=cell_classifier,
                            default_cell_classifier=default_cell_classifier,
                            ignored_inst_prefixes_b=ignored_inst_prefixes_b,
                            has_ignored_inst_prefixes=has_ignored_inst_prefixes,
                            scope_kind=scope_kind,
                            exact_macro_b_set=exact_macro_b_set,
                            has_exact_macros=has_exact_macros,
                            bist_b_lookup=bist_b_lookup,
                            has_bist=has_bist,
                            dbu=dbu,
                            die_x0_i=die_x0_i,
                            die_y0_i=die_y0_i,
                            inv_span_x_grid=inv_gx,
                            inv_span_y_grid=inv_gy,
                            inv_span_x_tile=inv_tx,
                            inv_span_y_tile=inv_ty,
                            grid_size=grid_size,
                            sep_b=sep_b,
                            macros_out=macros,
                            density_out=density,
                            mod_accs=mod_accs,
                            vt_outs=vt_outs_stream,
                            drv_sub1x_out=drv_sub1x,
                            drv_d1_d3_out=drv_d1_d3,
                            drv_d4_plus_out=drv_d4_plus,
                            cell_pack_collector=stream_cp_collector,
                            cell_name_collector=stream_cn_collector,
                            inv_span_x_name=inv_nx,
                            inv_span_y_name=inv_ny,
                            chunk_span_x=c_span_x,
                            chunk_span_y=c_span_y,
                            pos_quantum=pos_q,
                            cell_hier_depth=cell_hier_depth,
                            mbist_ctrl_re=mbist_ctrl_re,
                            controller_cells_out=controller_cells,
                            mbist_index=mbist_index,
                            mbist_seq_hashes_out=stream_seq_hashes,
                            mbist_exc_hashes_out=stream_exc_hashes,
                            mbist_exc_pids_out=stream_exc_pids,
                            bist_ctrl_prefixes_b=bist_ctrl_prefixes_b,
                        )
                        std_cell_count += c
                        std_cell_area += a
                        ignored_cell_count += ign
                        ff_cell_count += ffc
                        lat_cell_count += latc
                    if not is_gz:
                        comp_ranges.append((comp_start_abs, buf_abs_start + end_m.start()))
                    saw_components_stream = True
                    pos = end_m.end()
                    mode = b"TOP"
                    continue

                if mode in (b"PINS", b"BLOCKAGES", b"REGIONS", b"GROUPS"):
                    em = _END_SEC_RES[mode].search(buf, pos)
                    cap_reached = (
                        (mode == b"PINS" and len(pins) >= 4000)
                        or (mode in (b"BLOCKAGES", b"REGIONS") and len(regions) >= 1000)
                        or (mode == b"GROUPS" and len(groups_to_region) >= 500)
                    )
                    if cap_reached:
                        skip_kw = mode
                        skip_end_tok = b"END " + mode
                        mode = b"SKIP"
                        continue
                    if em is None:
                        # Flush complete statements incrementally so memory stays bounded even on huge PINS
                        work = bytes(sec_buf) + buf[pos:]
                        sec_buf.clear()
                        last_semi = work.rfind(b";")
                        if last_semi >= 0:
                            ready = work[: last_semi + 1]
                            sec_buf.extend(work[last_semi + 1 :])
                            if mode == b"PINS":
                                _parse_pins_bytes(ready, dbu, die_bbox, pins)
                            elif mode == b"GROUPS":
                                _parse_groups_bytes(ready, groups_to_region)
                            else:
                                _parse_regions_or_blockages_bytes(ready, mode, dbu, regions)
                        else:
                            sec_buf.extend(work)
                        buf_abs_start += blen
                        buf = b""
                        break

                    ready = bytes(sec_buf) + buf[pos : em.start()]
                    sec_buf.clear()
                    if ready:
                        if mode == b"PINS":
                            _parse_pins_bytes(ready, dbu, die_bbox, pins)
                        elif mode == b"GROUPS":
                            _parse_groups_bytes(ready, groups_to_region)
                        else:
                            _parse_regions_or_blockages_bytes(ready, mode, dbu, regions)
                    pos = em.end()
                    mode = b"TOP"
                    continue

                # === mode == b"TOP": C regex jumps over ROW / TRACKS / GCELLGRID / comments ===
                km = _TOP_KW_B_RE.search(buf, pos)
                if km is None:
                    keep = min(64, blen - pos)
                    drop = blen - keep
                    buf = buf[drop:]
                    buf_abs_start += drop
                    break

                kw_upper = km.group(1).upper()
                if kw_upper in (b"DESIGN", b"UNITS", b"DIEAREA"):
                    header_kw = kw_upper
                    sec_buf.clear()
                    pos = km.start(1)
                    mode = b"HEADER_STMT"
                    continue

                if kw_upper == b"NETS" and is_gz and auto_detect_bist and saw_components_stream and controller_cells and mbist_index is not None:
                    semi = buf.find(b";", km.end())
                    if semi < 0:
                        drop = km.start()
                        buf = buf[drop:]
                        buf_abs_start += drop
                        break
                    seq_set = set(stream_seq_hashes) if stream_seq_hashes else set()
                    exc_dict = (
                        dict(zip(stream_exc_hashes, stream_exc_pids))
                        if (stream_exc_hashes and stream_exc_pids)
                        else {}
                    )
                    prep = _prepare_mbist_nets_ctx(
                        def_path=def_path,
                        macros=macros,
                        controller_cells=controller_cells,
                        seq_hashes=seq_set,
                        exc_inst_profile=exc_dict,
                        mbist_index=mbist_index,
                    )
                    if prep is not None:
                        mbist_stream_ctx, mbist_stream_target_srams = prep
                        if has_fork_support:
                            _NETS_FORK_CTX.clear()
                            _NETS_FORK_CTX.update(mbist_stream_ctx)
                            mbist_pool = mp.get_context("fork").Pool(processes=n_workers_cfg)
                        pos = semi + 1
                        nets_rem = b""
                        mode = b"NETS_MBIST"
                        continue

                if kw_upper in _SKIP_SECTIONS:
                    skip_kw = kw_upper
                    skip_end_tok = _SKIP_SECTIONS[kw_upper]
                    pos = km.end()
                    skip_start_abs = buf_abs_start + pos
                    mode = b"SKIP"
                    continue

                # COMPONENTS | PINS | BLOCKAGES | REGIONS -> advance past header ';'
                semi = buf.find(b";", km.end())
                if semi < 0:
                    # Section header ';' is in the next chunk; keep from keyword start
                    drop = km.start()
                    buf = buf[drop:]
                    buf_abs_start += drop
                    break
                pos = semi + 1
                if kw_upper == b"COMPONENTS":
                    comp_rem = b""
                    comp_start_abs = buf_abs_start + pos
                    mode = b"COMPONENTS"
                else:
                    sec_buf.clear()
                    mode = kw_upper

            else:
                buf_abs_start += blen
                buf = b""
    finally:
        if mbist_pool is not None:
            _finish_stream_nets(drain=False)

    # Execute parallel fork range workers for large uncompressed DEF COMPONENTS
    if can_fork and comp_ranges:
        die_x0_i, die_y0_i, inv_gx, inv_gy, inv_tx, inv_ty, inv_nx, inv_ny, c_span_x, c_span_y, pos_q = _grid_factors()
        n_workers = min(workers or (os.cpu_count() or 4), 16)
        sub_ranges = _split_semicolon_ranges(def_path, comp_ranges, n_workers, min_slice_bytes=4 * 1024 * 1024)

        _FORK_CTX.clear()
        _FORK_CTX.update(
            def_path=def_path,
            grid_size=grid_size,
            master_seed=master_seed,
            lef_macros=lef_macros,
            classifier=macro_classifier,
            default_classifier=default_classifier,
            cell_classifier=cell_classifier,
            default_cell_classifier=default_cell_classifier,
            ignored_inst_prefixes_b=ignored_inst_prefixes_b,
            has_ignored_inst_prefixes=has_ignored_inst_prefixes,
            scope_kind=scope_kind,
            exact_macro_b_set=exact_macro_b_set,
            has_exact_macros=has_exact_macros,
            bist_b_lookup=bist_b_lookup,
            has_bist=has_bist,
            dbu=dbu,
            die_x0_i=die_x0_i,
            die_y0_i=die_y0_i,
            inv_span_x_grid=inv_gx,
            inv_span_y_grid=inv_gy,
            inv_span_x_tile=inv_tx,
            inv_span_y_tile=inv_ty,
            sep_b=sep_b,
            include_cell_pack=include_cell_pack,
            include_cell_name_pack=include_cell_name_pack,
            inv_span_x_name=inv_nx,
            inv_span_y_name=inv_ny,
            chunk_span_x=c_span_x,
            chunk_span_y=c_span_y,
            pos_quantum=pos_q,
            cell_hier_depth=cell_hier_depth,
            mbist_ctrl_re=mbist_ctrl_re,
            mbist_index=mbist_index,
            bist_ctrl_prefixes_b=bist_ctrl_prefixes_b,
        )
        try:
            ctx_mp = mp.get_context("fork")
            with ctx_mp.Pool(processes=min(len(sub_ranges), n_workers)) as pool:
                results = pool.map(_fork_parse_range, sub_ranges)
        finally:
            _FORK_CTX.clear()

        for (
            m_part,
            d_part,
            vt_parts,
            drv_parts,
            mod_part,
            cp_part,
            cn_part,
            ctrl_part,
            seq_part,
            exc_h_part,
            exc_p_part,
            cnt_part,
            area_part,
            ign_part,
            ff_part,
            lat_part,
        ) in results:
            if len(macros) < 4000:
                macros.extend(m_part[: 4000 - len(macros)])
            (
                vt_lvt_p,
                vt_rvt_p,
                vt_hvt_p,
                vt_slvt_p,
                vt_lvt_llp_p,
                vt_rvt_llp_p,
                vt_hvt_llp_p,
                vt_slvt_llp_p,
            ) = vt_parts
            drv_sub1x_p, drv_d1_d3_p, drv_d4_plus_p = drv_parts
            for idx in range(len(density)):
                density[idx] += d_part[idx]
                vt_lvt[idx] += vt_lvt_p[idx]
                vt_rvt[idx] += vt_rvt_p[idx]
                vt_hvt[idx] += vt_hvt_p[idx]
                vt_slvt[idx] += vt_slvt_p[idx]
                vt_lvt_llp[idx] += vt_lvt_llp_p[idx]
                vt_rvt_llp[idx] += vt_rvt_llp_p[idx]
                vt_hvt_llp[idx] += vt_hvt_llp_p[idx]
                vt_slvt_llp[idx] += vt_slvt_llp_p[idx]
                drv_sub1x[idx] += drv_sub1x_p[idx]
                drv_d1_d3[idx] += drv_d1_d3_p[idx]
                drv_d4_plus[idx] += drv_d4_plus_p[idx]
            for pk, pacc in mod_part.items():
                existing_acc = mod_accs.get(pk)
                if existing_acc is not None:
                    existing_acc.merge_from(pacc)
                elif len(mod_accs) < 1000:
                    mod_accs[pk] = pacc
            if cp_part is not None and cp_part.node_keys:
                fork_cp_collectors.append(cp_part)
            if cn_part is not None and cn_part.parent_keys:
                fork_cn_collectors.append(cn_part)
            if ctrl_part:
                controller_cells.update(ctrl_part)
            if seq_part:
                fork_seq_hashes_parts.append(seq_part)
            if exc_h_part and exc_p_part:
                fork_exc_hashes_parts.append(exc_h_part)
                fork_exc_pids_parts.append(exc_p_part)
            std_cell_count += cnt_part
            std_cell_area += area_part
            ignored_cell_count += ign_part
            ff_cell_count += ff_part
            lat_cell_count += lat_part

    if not die_polygon:
        if macros:
            xs = [b for m in macros for b in (m.llx, m.bbox()[2])]
            ys = [b for m in macros for b in (m.lly, m.bbox()[3])]
            pad = 20.0
            die_bbox = (round(min(xs) - pad, 2), round(min(ys) - pad, 2), round(max(xs) + pad, 2), round(max(ys) + pad, 2))
        x0, y0, x1, y1 = die_bbox
        die_polygon = [(x0, y0), (x1, y0), (x1, y1), (x0, y1)]

    if groups_to_region and regions:
        for reg in regions:
            if reg.kind == "region" and reg.name in groups_to_region:
                reg.member_patterns = list(groups_to_region[reg.name][:64])

    x0, y0, x1, y1 = die_bbox
    tile_area = max(((x1 - x0) / grid_size) * ((y1 - y0) / grid_size), 1e-6)
    density_pct = [min(100, int(round((val / tile_area) * 100))) for val in density]

    total_vt_lvt_area = sum(vt_lvt)
    total_vt_rvt_area = sum(vt_rvt)
    total_vt_hvt_area = sum(vt_hvt)
    total_vt_slvt_area = sum(vt_slvt)
    total_vt_lvt_llp_area = sum(vt_lvt_llp)
    total_vt_rvt_llp_area = sum(vt_rvt_llp)
    total_vt_hvt_llp_area = sum(vt_hvt_llp)
    total_vt_slvt_llp_area = sum(vt_slvt_llp)
    total_vt_llp_area = total_vt_lvt_llp_area + total_vt_rvt_llp_area + total_vt_hvt_llp_area
    total_vt_classified_area = (
        total_vt_lvt_area
        + total_vt_rvt_area
        + total_vt_hvt_area
        + total_vt_slvt_area
        + total_vt_llp_area
        + total_vt_slvt_llp_area
    )
    vt_density_grids: dict[str, list[int]] = {}
    if std_cell_area > 0.0 and total_vt_classified_area >= std_cell_area * 0.05:
        lvt_grid = [0] * grid_len
        rvt_grid = [0] * grid_len
        hvt_grid = [0] * grid_len
        has_llp = total_vt_llp_area > 0.0
        lvt_llp_grid = [0] * grid_len if has_llp else None
        rvt_llp_grid = [0] * grid_len if has_llp else None
        hvt_llp_grid = [0] * grid_len if has_llp else None
        for idx in range(grid_len):
            # Strict std-cell-only area basis: macros, SRAMs, fillers, and empty die area are excluded.
            tile_std_area = density[idx]
            if tile_std_area > 0.0:
                inv_std = 100.0 / tile_std_area
                lvt_grid[idx] = min(100, int(round(vt_lvt[idx] * inv_std)))
                rvt_grid[idx] = min(100, int(round(vt_rvt[idx] * inv_std)))
                hvt_grid[idx] = min(100, int(round(vt_hvt[idx] * inv_std)))
                if has_llp and lvt_llp_grid is not None and rvt_llp_grid is not None and hvt_llp_grid is not None:
                    lvt_llp_grid[idx] = min(100, int(round(vt_lvt_llp[idx] * inv_std)))
                    rvt_llp_grid[idx] = min(100, int(round(vt_rvt_llp[idx] * inv_std)))
                    hvt_llp_grid[idx] = min(100, int(round(vt_hvt_llp[idx] * inv_std)))
        vt_density_grids = {
            "lvt": lvt_grid,
            "rvt": rvt_grid,
            "hvt": hvt_grid,
        }
        if has_llp and lvt_llp_grid is not None and rvt_llp_grid is not None and hvt_llp_grid is not None:
            vt_density_grids["lvt_llp"] = lvt_llp_grid
            vt_density_grids["rvt_llp"] = rvt_llp_grid
            vt_density_grids["hvt_llp"] = hvt_llp_grid

    total_drv_sub1x_area = sum(drv_sub1x)
    total_drv_d1_d3_area = sum(drv_d1_d3)
    total_drv_d4_plus_area = sum(drv_d4_plus)
    total_drv_classified_area = total_drv_sub1x_area + total_drv_d1_d3_area + total_drv_d4_plus_area
    drive_density_grids: dict[str, list[int]] = {}
    if std_cell_area > 0.0 and total_drv_classified_area >= std_cell_area * 0.05:
        sub1x_grid = [0] * grid_len
        d1_d3_grid = [0] * grid_len
        d4_plus_grid = [0] * grid_len
        for idx in range(grid_len):
            # Strict std-cell-only area basis: macros, SRAMs, fillers, and empty die area are excluded.
            tile_std_area = density[idx]
            if tile_std_area > 0.0:
                inv_std = 100.0 / tile_std_area
                sub1x_grid[idx] = min(100, int(round(drv_sub1x[idx] * inv_std)))
                d1_d3_grid[idx] = min(100, int(round(drv_d1_d3[idx] * inv_std)))
                d4_plus_grid[idx] = min(100, int(round(drv_d4_plus[idx] * inv_std)))
        drive_density_grids = {
            "sub1x": sub1x_grid,
            "d1_d3": d1_d3_grid,
            "d4_plus": d4_plus_grid,
        }

    preserved_ctrl_paths: set[str] = set(bist_ctrl_set_s)
    for ctrl_path, _ in controller_cells.values():
        clean_cp = ctrl_path.strip(hierarchy_separator)
        if clean_cp and clean_cp.count(hierarchy_separator) + 1 <= MAX_NODE_DEPTH:
            preserved_ctrl_paths.add(clean_cp)

    built_cell_pack: BuiltCellPack | None = None
    if include_cell_pack and std_cell_count > 0:
        cp_collectors = list(fork_cp_collectors)
        if stream_cp_collector is not None and stream_cp_collector.node_keys:
            cp_collectors.append(stream_cp_collector)
        x0_i = int(round(x0 * dbu))
        y0_i = int(round(y0 * dbu))
        x1_i = max(x0_i + 1, int(round(x1 * dbu)))
        y1_i = max(y0_i + 1, int(round(y1 * dbu)))
        built_cell_pack = _finalize_cell_pack(
            cp_collectors,
            fp_ver=fp_ver,
            design_name=design_name,
            dbu=max(1, int(round(dbu))),
            die_bbox_dbu=(x0_i, y0_i, x1_i, y1_i),
            hier_separator=hierarchy_separator,
            hier_depth=cell_hier_depth,
            design_stage=design_stage,
            preserved_paths=preserved_ctrl_paths or None,
        )

    built_cell_name_pack: BuiltCellNamePack | None = None
    if include_cell_name_pack and std_cell_count > 0:
        cn_collectors = list(fork_cn_collectors)
        if stream_cn_collector is not None and stream_cn_collector.parent_keys:
            cn_collectors.append(stream_cn_collector)
        built_cell_name_pack = _finalize_cell_name_pack(
            cn_collectors,
            fp_ver=fp_ver,
            design_name=design_name,
            hier_separator=hierarchy_separator,
            die_bbox_um=die_bbox,
            design_stage=design_stage,
        )
        fork_cn_collectors.clear()
        stream_cn_collector = None

    # Clean escaped backslashes on the <= 600 module keys once (instead of 10M times per cell)
    cleaned_mods: dict[str, _FastModAcc] = {}
    for raw_pk, acc in mod_accs.items():
        if acc.count == 0:
            continue
        pk_str = raw_pk.replace(b"\\", b"").decode("utf-8", "replace").strip(hierarchy_separator)
        if not pk_str:
            continue
        prev_acc = cleaned_mods.get(pk_str)
        if prev_acc is not None:
            prev_acc.merge_from(acc)
        else:
            cleaned_mods[pk_str] = acc

    inv_dbu = 1.0 / dbu
    mod_tile_area = max(((x1 - x0) / MODULE_TILE_GRID) * ((y1 - y0) / MODULE_TILE_GRID), 1e-6)
    inv_span_x_q = 65535.0 / max(x1 - x0, 1e-6)
    inv_span_y_q = 65535.0 / max(y1 - y0, 1e-6)
    sorted_mods = sorted(
        cleaned_mods.items(),
        key=lambda kv: (0 if kv[0] in preserved_ctrl_paths else 1, -kv[1].area, kv[0]),
    )[:250]
    module_regions: list[ModuleRegionSummary] = []
    emit_sample_points = built_cell_pack is None
    for path_key, acc in sorted_mods:
        sxs = sorted(acc.ixs)
        sys_ = sorted(acc.iys)
        n = len(sxs)
        p10_x = sxs[int(n * 0.1)] * inv_dbu
        p90_x = sxs[min(n - 1, int(n * 0.9))] * inv_dbu
        p10_y = sys_[int(n * 0.1)] * inv_dbu
        p90_y = sys_[min(n - 1, int(n * 0.9))] * inv_dbu
        ranked_tiles = sorted(
            ((t_idx, area_val) for t_idx, area_val in enumerate(acc.tiles) if area_val > 0.0),
            key=lambda kv: kv[1],
            reverse=True,
        )
        bins: list[tuple[int, int, int]] = []
        for t_idx, area_val in ranked_tiles[:2048]:
            permille = min(1000, max(1, int(round((area_val / mod_tile_area) * 1000.0))))
            if permille < 3 and len(bins) >= 64:
                break
            bins.append((t_idx & 63, t_idx >> 6, permille))
        sample_points_b64: str | None = None
        sample_point_count = 0
        if emit_sample_points:
            pts_buf = array("H")
            for px_i, py_i in zip(acc.ixs, acc.iys):
                qx = int(round((px_i * inv_dbu - x0) * inv_span_x_q))
                qy = int(round((py_i * inv_dbu - y0) * inv_span_y_q))
                pts_buf.append(0 if qx < 0 else (65535 if qx > 65535 else qx))
                pts_buf.append(0 if qy < 0 else (65535 if qy > 65535 else qy))
            if sys.byteorder != "little":
                pts_buf.byteswap()
            sample_points_b64 = base64.b64encode(pts_buf.tobytes()).decode("ascii") if pts_buf else None
            sample_point_count = len(acc.ixs)
        module_regions.append(
            ModuleRegionSummary(
                hier_path=path_key,
                cell_count=acc.count,
                area_um2=round(acc.area, 2),
                cx=round((acc.sum_ix / acc.count) * inv_dbu, 2),
                cy=round((acc.sum_iy / acc.count) * inv_dbu, 2),
                p10_x=round(p10_x, 2),
                p10_y=round(p10_y, 2),
                p90_x=round(p90_x, 2),
                p90_y=round(p90_y, 2),
                bins=bins,
                bins_grid_size=MODULE_TILE_GRID,
                bin_metric="occ_permille",
                sample_points_b64=sample_points_b64,
                sample_point_count=sample_point_count,
            )
        )

    if auto_detect_bist and controller_cells and macros:
        if mbist_stream_done and mbist_stream_target_srams:
            auto_bist = _solve_mbist_from_edges(
                mbist_stream_edge_parts,
                target_sram_list=mbist_stream_target_srams,
                controller_cells=controller_cells,
                hierarchy_separator=hierarchy_separator,
            )
            mbist_stream_edge_parts.clear()
        else:
            seq_hashes_all: set[int] = set()
            if stream_seq_hashes:
                seq_hashes_all.update(stream_seq_hashes)
                stream_seq_hashes = None
            for sp in fork_seq_hashes_parts:
                seq_hashes_all.update(sp)
            fork_seq_hashes_parts.clear()

            exc_inst_all: dict[int, int] = {}
            if stream_exc_hashes and stream_exc_pids:
                exc_inst_all.update(zip(stream_exc_hashes, stream_exc_pids))
                stream_exc_hashes = None
                stream_exc_pids = None
            for eh, ep in zip(fork_exc_hashes_parts, fork_exc_pids_parts):
                exc_inst_all.update(zip(eh, ep))
            fork_exc_hashes_parts.clear()
            fork_exc_pids_parts.clear()

            auto_bist = _extract_tessent_bist_from_def(
                def_path,
                lef_macros=lef_macros,
                master_seed=master_seed,
                macros=macros,
                controller_cells=controller_cells,
                comp_ranges=comp_ranges if not is_gz else [],
                net_ranges=net_ranges if not is_gz else [],
                hierarchy_separator=hierarchy_separator,
                workers=workers,
                mbist_index=mbist_index,
                seq_hashes=seq_hashes_all,
                exc_inst_profile=exc_inst_all,
            )
        if auto_bist:
            macros = [
                m.model_copy(
                    update={
                        "bist_group": auto_bist[m.inst_name][0],
                        "bist_controller": auto_bist[m.inst_name][1],
                    }
                )
                if (m.kind == "sram" and not m.bist_group and m.inst_name in auto_bist)
                else m
                for m in macros
            ]

    top_bus_links: list[TopBusLink] = []
    top_bus_net_count = 0
    if scope_kind == "top" and macros:
        top_bus_links, top_bus_net_count = extract_top_bus_links_from_def(
            def_path,
            macros=macros,
            pins=pins,
            lef_macros=lef_macros,
            net_ranges=net_ranges if not is_gz else None,
            iter_chunks_fn=_iter_raw_chunks,
        )

    bist_summary = _compute_bist_summary(macros, die_bbox)
    macro_area = sum(
        polygon_area(m.polygon) if (m.polygon and len(m.polygon) >= 3) else (m.width * m.height)
        for m in macros
    )
    die_area = max(polygon_area(die_polygon) if len(die_polygon) >= 3 else (x1 - x0) * (y1 - y0), 1.0)
    scene = FloorplanScene(
        scope_kind="top" if scope_kind == "top" else "subblock",
        design_name=design_name,
        fp_ver=fp_ver,
        prev_fp_ver=prev_fp_ver,
        design_stage=design_stage,
        tool_name=tool_name,
        net_ver=net_ver,
        revision=revision,
        layout=layout if layout in ("PRE", "POST") else None,
        eco_num=eco_num,
        die_bbox=die_bbox,
        die_polygon=die_polygon,
        macros=macros,
        pins=pins,
        regions=regions,
        density_grid_size=grid_size,
        density_grid=density_pct,
        vt_density_grids=vt_density_grids,
        drive_density_grids=drive_density_grids,
        module_regions=module_regions,
        bist_summary=bist_summary,
        top_bus_links=top_bus_links,
        stats={
            "die_width_um": round(x1 - x0, 2),
            "die_height_um": round(y1 - y0, 2),
            "die_area_um2": round(die_area, 2),
            "macro_count": len(macros),
            "polygonal_macro_count": sum(1 for m in macros if m.polygon and len(m.polygon) >= 3),
            "sram_count": sum(1 for m in macros if m.kind == "sram"),
            "ip_count": sum(1 for m in macros if m.kind == "ip"),
            "subblock_count": sum(1 for m in macros if m.kind == "subblock"),
            "custom_macro_count": sum(1 for m in macros if m.kind == "macro"),
            "bist_group_count": len(bist_summary),
            "pin_count": len(pins),
            "std_cell_count": std_cell_count,
            "ff_cell_count": ff_cell_count,
            "lat_cell_count": lat_cell_count,
            "std_logic_cell_count": max(0, std_cell_count - ff_cell_count - lat_cell_count),
            "std_cell_area_um2": round(std_cell_area, 2),
            "ignored_cell_count": ignored_cell_count,
            "macro_area_um2": round(macro_area, 2),
            **(
                {
                    "top_bus_link_count": len(top_bus_links),
                    "top_bus_net_count": top_bus_net_count,
                }
                if top_bus_links
                else {}
            ),
            **(
                {
                    "vt_area_basis": "std_cell_only",
                    "vt_classified_pct": round(min(100.0, (total_vt_classified_area / std_cell_area) * 100.0), 1),
                    "vt_lvt_area_pct": round((total_vt_lvt_area / std_cell_area) * 100.0, 1),
                    "vt_rvt_area_pct": round((total_vt_rvt_area / std_cell_area) * 100.0, 1),
                    "vt_hvt_area_pct": round((total_vt_hvt_area / std_cell_area) * 100.0, 1),
                    **(
                        {
                            "vt_lvt_llp_area_pct": round((total_vt_lvt_llp_area / std_cell_area) * 100.0, 1),
                            "vt_rvt_llp_area_pct": round((total_vt_rvt_llp_area / std_cell_area) * 100.0, 1),
                            "vt_hvt_llp_area_pct": round((total_vt_hvt_llp_area / std_cell_area) * 100.0, 1),
                        }
                        if total_vt_llp_area > 0.0
                        else {}
                    ),
                }
                if vt_density_grids and total_vt_classified_area > 0.0 and std_cell_area > 0.0
                else {}
            ),
            **(
                {
                    "drive_area_basis": "std_cell_only",
                    "drive_classified_pct": round(min(100.0, (total_drv_classified_area / std_cell_area) * 100.0), 1),
                    "drive_sub1x_area_pct": round((total_drv_sub1x_area / std_cell_area) * 100.0, 1),
                    "drive_d1_d3_area_pct": round((total_drv_d1_d3_area / std_cell_area) * 100.0, 1),
                    "drive_d4_plus_area_pct": round((total_drv_d4_plus_area / std_cell_area) * 100.0, 1),
                }
                if drive_density_grids and total_drv_classified_area > 0.0 and std_cell_area > 0.0
                else {}
            ),
        },
    )
    return scene, built_cell_pack, built_cell_name_pack


def parse_def_with_cell_pack(
    def_path: Path,
    lef_macros: dict[str, dict[str, Any]],
    *,
    fp_ver: str,
    prev_fp_ver: str | None = None,
    design_stage: str | None = None,
    tool_name: str | None = None,
    net_ver: str | None = None,
    revision: str | None = None,
    layout: str | None = None,
    eco_num: str | None = None,
    scope_kind: str = "subblock",
    bist_map: dict[str, dict[str, str | None] | str] | None = None,
    macro_classifier: FloorplanMacroClassifier | None = None,
    cell_classifier: FloorplanCellClassifier | None = None,
    hierarchy_separator: str = "/",
    grid_size: int = 64,
    workers: int | None = None,
    include_cell_pack: bool = True,
    cell_hier_depth: int = 2,
    auto_detect_bist: bool = True,
) -> tuple[FloorplanScene, BuiltCellPack | None]:
    """Backward-compatible DEF(.gz) + LEF extractor returning `(FloorplanScene, BuiltCellPack | None)`."""
    scene, built_cell_pack, _ = parse_def_with_packs(
        def_path,
        lef_macros,
        fp_ver=fp_ver,
        prev_fp_ver=prev_fp_ver,
        design_stage=design_stage,
        tool_name=tool_name,
        net_ver=net_ver,
        revision=revision,
        layout=layout,
        eco_num=eco_num,
        scope_kind=scope_kind,
        bist_map=bist_map,
        macro_classifier=macro_classifier,
        cell_classifier=cell_classifier,
        hierarchy_separator=hierarchy_separator,
        grid_size=grid_size,
        workers=workers,
        include_cell_pack=include_cell_pack,
        include_cell_name_pack=False,
        cell_hier_depth=cell_hier_depth,
        auto_detect_bist=auto_detect_bist,
    )
    return scene, built_cell_pack


def parse_def_to_scene(
    def_path: Path,
    lef_macros: dict[str, dict[str, Any]],
    *,
    fp_ver: str,
    prev_fp_ver: str | None = None,
    design_stage: str | None = None,
    tool_name: str | None = None,
    net_ver: str | None = None,
    revision: str | None = None,
    layout: str | None = None,
    eco_num: str | None = None,
    scope_kind: str = "subblock",
    bist_map: dict[str, dict[str, str | None] | str] | None = None,
    macro_classifier: FloorplanMacroClassifier | None = None,
    cell_classifier: FloorplanCellClassifier | None = None,
    hierarchy_separator: str = "/",
    grid_size: int = 64,
    workers: int | None = None,
    auto_detect_bist: bool = True,
) -> FloorplanScene:
    """Backward-compatible DEF(.gz) + LEF scene extractor returning `FloorplanScene` only."""
    scene, _ = parse_def_with_cell_pack(
        def_path,
        lef_macros,
        fp_ver=fp_ver,
        prev_fp_ver=prev_fp_ver,
        design_stage=design_stage,
        tool_name=tool_name,
        net_ver=net_ver,
        revision=revision,
        layout=layout,
        eco_num=eco_num,
        scope_kind=scope_kind,
        bist_map=bist_map,
        macro_classifier=macro_classifier,
        cell_classifier=cell_classifier,
        hierarchy_separator=hierarchy_separator,
        grid_size=grid_size,
        workers=workers,
        include_cell_pack=False,
        auto_detect_bist=auto_detect_bist,
    )
    return scene
