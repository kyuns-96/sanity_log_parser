"""High-throughput VWP-local DEF(.gz) + LEF(.gz) streaming & parallel extractor.

Raw DEF/LEF files are parsed strictly locally on VWP in bounded chunk memory and NEVER uploaded.
Optimizations for multi-GB DEF files (1.5 GB - 10+ GB):
1. Raw 16 MiB byte-chunk scanner skips `NETS`, `SPECIALNETS`, `FILLS`, `VIAS`, `SCANCHAINS`, etc.
   at C `memmem` / `sre` speed (~2-5 GB/s) with zero per-line Python string allocations.
2. `parse_lef_macros` jumps directly from `MACRO <name>` header (`CLASS`/`SIZE`) to `END <name>`,
   bypassing millions of `PIN` / `OBS` geometry `RECT` lines.
3. `COMPONENTS` uses a zero-regex `bytes` fast path with per-master area/macro memoization, flat
   1024-entry tile arrays, integer DBU binning, and multi-core `fork` range parallelism on Linux
   for uncompressed `.def` files >= 32 MiB (plus `pigz`/`gzip -dc` pipeline for `.def.gz`).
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

from .cell_pack import (
    BuiltCellPack,
    CHUNK_GRID_SIZE,
    CellPackNode,
    MAX_HIER_DEPTH,
    MAX_HIER_NODES,
    MAX_SIZE_TABLE,
    build_cell_pack_artifacts,
    compute_chunk_quantization,
)
from .classifier import (
    CellClassification,
    DefaultCellClassifier,
    DefaultMacroClassifier,
    FloorplanCellClassifier,
    FloorplanMacroClassifier,
    MacroClassification,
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
    VALID_ORIENTS,
    ensure_ccw,
    is_rect_polygon,
    oriented_size,
    polygon_area,
    simplify_polygon,
)

CHUNK_BYTES = 16 * 1024 * 1024  # 16 MiB streaming chunks
COMP_BLOCK_BYTES = 8 * 1024 * 1024  # 8 MiB semicolon-aligned component blocks
PARALLEL_DEF_MIN_BYTES = 32 * 1024 * 1024  # Use fork workers for >= 32 MiB uncompressed DEF
MODULE_TILE_GRID = 64  # 64x64 absolute area occupancy grid per std-cell hierarchy module
MODULE_TILE_COUNT = MODULE_TILE_GRID * MODULE_TILE_GRID
MAX_MOD_SAMPLES = 1200  # Keep 100% of cells for <= 1,200-cell modules; uniform reservoir for larger modules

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
_LEF_OBS_START_B_RE = re.compile(rb"^[ \t]*OBS[ \t]*(?:\r?\n|$)", re.IGNORECASE | re.MULTILINE)
_LEF_OBS_END_B_RE = re.compile(rb"^[ \t]*END(?:[ \t]+OBS)?[ \t]*;?[ \t]*(?:\r?\n|$)", re.IGNORECASE | re.MULTILINE)
_LEF_BOUNDARY_LAYERS: frozenset[str] = frozenset({"PRBOUNDARY", "BOUNDARY", "OUTLINE", "CELL_BOUNDARY", "MACRO_BOUNDARY"})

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


def parse_lef_macros(lef_paths: Iterable[Path]) -> dict[str, dict[str, Any]]:
    """Fast byte-scanning LEF macro extractor; extracts rectilinear/polygonal OBS outlines for Hard Macros."""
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

                    entry: dict[str, Any] = {
                        "class": mclass,
                        "subclass": msub,
                        "width": w,
                        "height": h,
                    }
                    if poly is not None:
                        entry["polygon"] = poly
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
    """Per-worker anonymized std-cell bbox collector (`array('H')` SoA per `(local_nid, cx, cy)`)."""

    __slots__ = ("size_map", "size_list", "master_size_cache", "node_map", "node_keys", "node_counts", "node_areas", "chunks")

    def __init__(self) -> None:
        self.size_map: dict[tuple[int, int], int] = {}
        self.size_list: list[tuple[int, int]] = []
        self.master_size_cache: dict[tuple[bytes, bool], int] = {}
        self.node_map: dict[bytes, int] = {}
        self.node_keys: list[bytes] = []
        self.node_counts: list[int] = []
        self.node_areas: list[float] = []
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
            if len(self.size_list) < MAX_SIZE_TABLE:
                sid = len(self.size_list)
                self.size_list.append(dim)
                self.size_map[dim] = sid
            else:
                sid = 0
        self.master_size_cache[key] = sid
        return sid

    def add_cell(self, node_key_b: bytes, cx: int, cy: int, x_q: int, y_q: int, sid: int, c_area: float) -> None:
        nid = self.node_map.get(node_key_b)
        if nid is None:
            nid = len(self.node_keys)
            self.node_map[node_key_b] = nid
            self.node_keys.append(node_key_b)
            self.node_counts.append(1)
            self.node_areas.append(c_area)
        else:
            self.node_counts[nid] += 1
            self.node_areas[nid] += c_area
        ckey = (nid, cx, cy)
        buf = self.chunks.get(ckey)
        if buf is None:
            xs = array("H", (x_q,))
            ys = array("H", (y_q,))
            ss = array("H", (sid,))
            self.chunks[ckey] = (xs, ys, ss)
        else:
            buf[0].append(x_q)
            buf[1].append(y_q)
            buf[2].append(sid)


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
) -> BuiltCellPack | None:
    """Merge per-worker collectors deterministically (workers=1 == workers=N) and build `DAFPCELL` v1."""
    if not collectors:
        return None

    # 1. Global deterministic size table
    all_dims: set[tuple[int, int]] = set()
    for col in collectors:
        all_dims.update(col.size_list)
    if not all_dims:
        return None
    size_table_dbu = sorted(all_dims)[:MAX_SIZE_TABLE]
    global_size_idx = {dim: idx for idx, dim in enumerate(size_table_dbu)}

    # 2. Clean node paths & aggregate direct stats
    direct_counts: dict[str, int] = {}
    direct_areas: dict[str, float] = {}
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
        worker_clean_paths.append(clean_list)

    if not direct_counts:
        return None

    # 3. Expand ancestor paths (depth 1..hier_depth)
    all_paths: set[str] = set()
    for p in direct_counts:
        if p == "(top)":
            all_paths.add("(top)")
            continue
        segs = [seg for seg in p.split(hier_separator) if seg]
        if not segs:
            all_paths.add("(top)")
            continue
        for d in range(1, min(len(segs), hier_depth) + 1):
            all_paths.add(hier_separator.join(segs[:d]))

    def _path_depth(p: str) -> int:
        return 0 if p == "(top)" else p.count(hier_separator) + 1

    # Enforce MAX_HIER_NODES cap (keep ancestors + largest nodes by area; fold overflow to nearest kept ancestor)
    if len(all_paths) > MAX_HIER_NODES:
        subtree_area: dict[str, float] = {}
        for p, area in direct_areas.items():
            if p == "(top)":
                subtree_area["(top)"] = subtree_area.get("(top)", 0.0) + area
                continue
            segs = [seg for seg in p.split(hier_separator) if seg]
            for d in range(1, min(len(segs), hier_depth) + 1):
                anc = hier_separator.join(segs[:d])
                subtree_area[anc] = subtree_area.get(anc, 0.0) + area
        ranked = sorted(all_paths, key=lambda p: (_path_depth(p), -subtree_area.get(p, 0.0), p))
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
    for p, cnt in direct_counts.items():
        target = _resolve_kept(p)
        folded_counts[target] = folded_counts.get(target, 0) + cnt
        folded_areas[target] = folded_areas.get(target, 0.0) + direct_areas.get(p, 0.0)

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
            )
        )

    # 4. Merge chunks into global `(global_nid, cx, cy)` with global `size_idx`
    merged_chunks: dict[tuple[int, int, int], tuple[array, array, array]] = {}
    for col, clean_paths in zip(collectors, worker_clean_paths):
        size_remap = [global_size_idx.get(dim, 0) for dim in col.size_list]
        identity_sizes = all(size_remap[i] == i for i in range(len(size_remap)))
        node_remap = [path_to_gid[_resolve_kept(p)] for p in clean_paths]
        for (lnid, cx, cy), (xs, ys, ss) in col.chunks.items():
            gnid = node_remap[lnid]
            gkey = (gnid, cx, cy)
            remapped_ss = ss if identity_sizes else array("H", (size_remap[s] for s in ss))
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


def _build_master_seed(
    lef_macros: dict[str, dict[str, Any]],
    scope_kind: str,
    classifier: FloorplanMacroClassifier | None,
    default_classifier: DefaultMacroClassifier,
    cell_classifier: FloorplanCellClassifier | None,
    default_cell_classifier: DefaultCellClassifier,
) -> dict[bytes, tuple[float, float, float] | MacroClassification | Literal[False]]:
    """Pre-classify all LEF masters once into (w_um, h_um, area_um2), MacroClassification, or False (ignored)."""
    seed: dict[bytes, tuple[float, float, float] | MacroClassification | Literal[False]] = {}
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
                seed[mb] = (cw, ch, cw * ch)
    return seed


def _process_components_block(
    block: bytes,
    *,
    master_cache: dict[bytes, tuple[float, float, float] | MacroClassification | Literal[False]],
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
    cell_pack_collector: _CellPackCollector | None = None,
    chunk_span_x: int = 1,
    chunk_span_y: int = 1,
    pos_quantum: int = 1,
    cell_hier_depth: int = 2,
) -> tuple[int, float, int]:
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
    grid_m1 = grid_size - 1

    for st in block.split(b";"):
        st_s = st.lstrip()
        if len(st_s) < 10 or st_s[0] != 45 or st_s[1] > 32:  # Must start with '- '
            continue
        head = st_s[2:].split(None, 2)
        if len(head) < 3:
            continue
        raw_inst_b, master_b, rest_b = head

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
                    info = (sw, sh, sw * sh)
            master_cache[master_b] = info

        if info is False and not has_bist and not has_exact_macros:
            ignored_count += 1
            continue

        # Optional exact instance promotion (O(1) bytes lookup ONLY when corporate set or BIST map is non-empty)
        bist_entry = None
        if has_bist:
            bist_entry = bist_b_lookup.get(raw_inst_b)
            if bist_entry is None and b"\\" in raw_inst_b:
                bist_entry = bist_b_lookup.get(raw_inst_b.replace(b"\\", b""))

        exact_hit = False
        if has_exact_macros:
            exact_hit = raw_inst_b in exact_macro_b_set
            if not exact_hit and b"\\" in raw_inst_b:
                exact_hit = raw_inst_b.replace(b"\\", b"") in exact_macro_b_set

        is_macro = isinstance(info, MacroClassification) or (bist_entry is not None) or exact_hit

        if not is_macro:
            if info is False:
                ignored_count += 1
                continue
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

            c_w_um, c_h_um, c_area = info  # type: ignore[misc]
            std_count += 1
            std_area += c_area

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
            density_out[gy * grid_size + gx] += c_area

            s1 = raw_inst_b.find(sep_b)
            if cell_pack_collector is not None:
                if s1 <= 0:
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
                cell_pack_collector.add_cell(cp_node_b, cx, cy, x_q, y_q, sid, c_area)

            if s1 > 0:
                s2 = raw_inst_b.find(sep_b, s1 + 1)
                prefix_b = raw_inst_b[:s2] if s2 > 0 else raw_inst_b[:s1]
                acc = mod_accs.get(prefix_b)
                if acc is None:
                    if len(mod_accs) < 600:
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

    return std_count, std_area, ignored_count


# Globals populated right before `fork` so child processes inherit read-only state with zero IPC pickling
_FORK_CTX: dict[str, Any] = {}


def _fork_parse_range(
    args: tuple[int, int],
) -> tuple[list[MacroBox], list[float], dict[bytes, _FastModAcc], _CellPackCollector | None, int, float, int]:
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
    chunk_span_x: int = ctx["chunk_span_x"]
    chunk_span_y: int = ctx["chunk_span_y"]
    pos_quantum: int = ctx["pos_quantum"]
    cell_hier_depth: int = ctx["cell_hier_depth"]

    macros_part: list[MacroBox] = []
    density_part = [0.0] * (grid_size * grid_size)
    mod_accs_part: dict[bytes, _FastModAcc] = {}
    cp_collector = _CellPackCollector() if include_cell_pack else None
    total_cnt = 0
    total_area = 0.0
    total_ignored = 0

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
            c, a, ign = _process_components_block(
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
                cell_pack_collector=cp_collector,
                chunk_span_x=chunk_span_x,
                chunk_span_y=chunk_span_y,
                pos_quantum=pos_quantum,
                cell_hier_depth=cell_hier_depth,
            )
            total_cnt += c
            total_area += a
            total_ignored += ign

    if rem.strip():
        c, a, ign = _process_components_block(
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
            cell_pack_collector=cp_collector,
            chunk_span_x=chunk_span_x,
            chunk_span_y=chunk_span_y,
            pos_quantum=pos_quantum,
            cell_hier_depth=cell_hier_depth,
        )
        total_cnt += c
        total_area += a
        total_ignored += ign

    return macros_part, density_part, mod_accs_part, cp_collector, total_cnt, total_area, total_ignored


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


def _compute_bist_summary(macros: list[MacroBox], die_bbox: tuple[float, float, float, float]) -> list[BistGroupSummary]:
    x0, y0, x1, y1 = die_bbox
    bist_groups: dict[str, list[MacroBox]] = {}
    for m in macros:
        if m.bist_group:
            bist_groups.setdefault(m.bist_group, []).append(m)
    die_diag_manhattan = max((x1 - x0) + (y1 - y0), 1.0)
    bist_summary: list[BistGroupSummary] = []
    for gname, members in sorted(bist_groups.items()):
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
) -> tuple[FloorplanScene, BuiltCellPack | None]:
    """High-speed DEF(.gz) + LEF extractor returning `(FloorplanScene, BuiltCellPack | None)`."""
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
    master_seed = _build_master_seed(
        lef_macros, scope_kind, macro_classifier, default_classifier, cell_classifier, default_cell_classifier
    )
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
    density = [0.0] * (grid_size * grid_size)
    mod_accs: dict[bytes, _FastModAcc] = {}
    stream_cp_collector: _CellPackCollector | None = _CellPackCollector() if include_cell_pack else None
    fork_cp_collectors: list[_CellPackCollector] = []
    std_cell_count = 0
    std_cell_area = 0.0
    ignored_cell_count = 0

    is_gz = def_path.name.lower().endswith(".gz")
    file_size = def_path.stat().st_size if def_path.is_file() else 0
    can_fork = (
        not is_gz
        and file_size >= PARALLEL_DEF_MIN_BYTES
        and sys.platform.startswith("linux")
        and "fork" in mp.get_all_start_methods()
        and (workers or (os.cpu_count() or 1)) >= 2
    )
    comp_ranges: list[tuple[int, int]] = []  # Recorded during scan if can_fork is True

    def _grid_factors() -> tuple[int, int, float, float, float, float, int, int, int]:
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
            c_span_x,
            c_span_y,
            pos_q,
        )

    # State machine over 16 MiB raw byte chunks
    mode: bytes = b"TOP"  # TOP | SKIP | COMPONENTS | PINS | BLOCKAGES | REGIONS | HEADER_STMT
    skip_end_tok: bytes = b""
    header_kw: bytes = b""
    sec_buf = bytearray()
    comp_rem = b""
    comp_start_abs = 0
    buf = b""
    buf_abs_start = 0  # Absolute file byte offset corresponding to buf[0]

    for chunk in _iter_raw_chunks(def_path, CHUNK_BYTES):
        buf = buf + chunk
        pos = 0
        blen = len(buf)

        while pos < blen:
            if mode == b"SKIP":
                # C memmem scan across multi-hundred-MB NETS / SPECIALNETS / FILLS / VIAS
                ep = buf.find(skip_end_tok, pos)
                if ep < 0:
                    # Keep last 64 bytes in case 'END NETS' straddles a 16 MiB chunk boundary
                    keep = min(64, blen - pos)
                    drop = blen - keep
                    buf = buf[drop:]
                    buf_abs_start += drop
                    pos = blen  # exit inner while -> read next chunk
                    break
                nl = buf.find(b"\n", ep + len(skip_end_tok))
                pos = (nl + 1) if nl >= 0 else (ep + len(skip_end_tok))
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
                die_x0_i, die_y0_i, inv_gx, inv_gy, inv_tx, inv_ty, c_span_x, c_span_y, pos_q = _grid_factors()
                if end_m is None:
                    work = comp_rem + buf[pos:]
                    last_semi = work.rfind(b";")
                    if last_semi >= 0:
                        c, a, ign = _process_components_block(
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
                            cell_pack_collector=stream_cp_collector,
                            chunk_span_x=c_span_x,
                            chunk_span_y=c_span_y,
                            pos_quantum=pos_q,
                            cell_hier_depth=cell_hier_depth,
                        )
                        std_cell_count += c
                        std_cell_area += a
                        ignored_cell_count += ign
                        comp_rem = work[last_semi + 1 :]
                    else:
                        comp_rem = work
                    buf_abs_start += blen
                    buf = b""
                    break

                work = comp_rem + buf[pos : end_m.start()]
                comp_rem = b""
                if work:
                    c, a, ign = _process_components_block(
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
                        cell_pack_collector=stream_cp_collector,
                        chunk_span_x=c_span_x,
                        chunk_span_y=c_span_y,
                        pos_quantum=pos_q,
                        cell_hier_depth=cell_hier_depth,
                    )
                    std_cell_count += c
                    std_cell_area += a
                    ignored_cell_count += ign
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

            if kw_upper in _SKIP_SECTIONS:
                skip_end_tok = _SKIP_SECTIONS[kw_upper]
                pos = km.end()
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

    # Execute parallel fork range workers for large uncompressed DEF COMPONENTS
    if can_fork and comp_ranges:
        die_x0_i, die_y0_i, inv_gx, inv_gy, inv_tx, inv_ty, c_span_x, c_span_y, pos_q = _grid_factors()
        n_workers = min(workers or (os.cpu_count() or 4), 16)
        sub_ranges: list[tuple[int, int]] = []
        with def_path.open("rb") as f:
            for c_start, c_end in comp_ranges:
                span = c_end - c_start
                if span <= 0:
                    continue
                actual_w = max(1, min(n_workers, span // (4 * 1024 * 1024) or 1))
                cuts = [c_start]
                for wi in range(1, actual_w):
                    approx = c_start + (span * wi) // actual_w
                    f.seek(approx)
                    probe = f.read(min(65536, c_end - approx))
                    semi_off = probe.find(b";")
                    if semi_off >= 0:
                        cuts.append(approx + semi_off + 1)
                cuts.append(c_end)
                for i in range(len(cuts) - 1):
                    if cuts[i + 1] > cuts[i]:
                        sub_ranges.append((cuts[i], cuts[i + 1]))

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
            chunk_span_x=c_span_x,
            chunk_span_y=c_span_y,
            pos_quantum=pos_q,
            cell_hier_depth=cell_hier_depth,
        )
        try:
            ctx_mp = mp.get_context("fork")
            with ctx_mp.Pool(processes=min(len(sub_ranges), n_workers)) as pool:
                results = pool.map(_fork_parse_range, sub_ranges)
        finally:
            _FORK_CTX.clear()

        for m_part, d_part, mod_part, cp_part, cnt_part, area_part, ign_part in results:
            if len(macros) < 4000:
                macros.extend(m_part[: 4000 - len(macros)])
            for idx in range(len(density)):
                density[idx] += d_part[idx]
            for pk, pacc in mod_part.items():
                existing_acc = mod_accs.get(pk)
                if existing_acc is not None:
                    existing_acc.merge_from(pacc)
                elif len(mod_accs) < 800:
                    mod_accs[pk] = pacc
            if cp_part is not None and cp_part.node_keys:
                fork_cp_collectors.append(cp_part)
            std_cell_count += cnt_part
            std_cell_area += area_part
            ignored_cell_count += ign_part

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
        )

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
    sorted_mods = sorted(cleaned_mods.items(), key=lambda kv: kv[1].area, reverse=True)[:250]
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
        module_regions=module_regions,
        bist_summary=bist_summary,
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
            "std_cell_area_um2": round(std_cell_area, 2),
            "ignored_cell_count": ignored_cell_count,
            "macro_area_um2": round(macro_area, 2),
        },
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
    )
    return scene
