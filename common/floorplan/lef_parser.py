"""LEF(.gz) macro geometry, pin direction/center, and rectilinear OBS outline parser.

Split out of `def_lef_parser.py` to keep LEF parsing, rectilinear union geometry, and
streaming byte-chunk decompression self-contained.
"""
from __future__ import annotations

from bisect import bisect_left
from collections import deque
from dataclasses import dataclass, field
import os
from pathlib import Path
import re
import shutil
import subprocess
from typing import Any, Iterable
import zlib

from ._rust_accel import get_rust_accel

from .models import (
    ensure_ccw,
    is_rect_polygon,
    polygon_area,
    simplify_polygon,
)
from .pin_pack import (
    PIN_DIR_FEEDTHRU,
    PIN_DIR_INOUT,
    PIN_DIR_INPUT,
    PIN_DIR_OUTPUT,
    PIN_USE_ANALOG,
    PIN_USE_CLOCK,
    PIN_USE_OTHER,
    PIN_USE_SIGNAL,
)

CHUNK_BYTES = 16 * 1024 * 1024  # 16 MiB streaming chunks
_COMMENT_B_RE = re.compile(rb"#[^\n]*")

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


def _parse_lef_layer_geometries(
    chunk: bytes,
    layers_map: dict[str, tuple[list[tuple[float, float, float, float]], list[list[tuple[float, float]]]]],
    *,
    ox: float,
    oy: float,
    uppercase_layers: bool,
    max_rects: int,
    max_polys: int,
) -> None:
    """Parse `LAYER` / `RECT [MASK n] [ITERATE] ... [DO nx BY ny STEP sdx sdy]` / `POLYGON ...` statements."""
    cur_layer = ""
    for raw_st in chunk.split(b";"):
        toks = raw_st.split()
        if not toks:
            continue
        kw = toks[0].upper()
        if kw == b"LAYER" and len(toks) >= 2:
            lname = toks[1].decode("utf-8", "replace").strip()
            if uppercase_layers:
                lname = lname.upper()
            cur_layer = lname
            if cur_layer and cur_layer not in layers_map:
                layers_map[cur_layer] = ([], [])
            continue
        if not cur_layer:
            continue
        rects, polys = layers_map[cur_layer]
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
            if (
                idx + 6 < len(toks)
                and toks[idx].upper() == b"DO"
                and toks[idx + 2].upper() == b"BY"
                and toks[idx + 4].upper() == b"STEP"
            ):
                try:
                    nx_rep = max(1, min(64, int(toks[idx + 1])))
                    ny_rep = max(1, min(64, int(toks[idx + 3])))
                    sdx = float(toks[idx + 5])
                    sdy = float(toks[idx + 6])
                except ValueError:
                    nx_rep, ny_rep = 1, 1
            if len(rects) + nx_rep * ny_rep <= max_rects:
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
                if (
                    idx + 6 < len(toks)
                    and toks[idx].upper() == b"DO"
                    and toks[idx + 2].upper() == b"BY"
                    and toks[idx + 4].upper() == b"STEP"
                ):
                    try:
                        nx_rep = max(1, min(16, int(toks[idx + 1])))
                        ny_rep = max(1, min(16, int(toks[idx + 3])))
                        sdx = float(toks[idx + 5])
                        sdy = float(toks[idx + 6])
                    except ValueError:
                        nx_rep, ny_rep = 1, 1
                if len(polys) + nx_rep * ny_rep <= max_polys:
                    for ix_r in range(nx_rep):
                        dx_r = ix_r * sdx
                        for iy_r in range(ny_rep):
                            dy_r = iy_r * sdy
                            polys.append([(px + dx_r, py + dy_r) for px, py in base_pts])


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
        _parse_lef_layer_geometries(
            obs_chunk,
            layers,
            ox=ox,
            oy=oy,
            uppercase_layers=True,
            max_rects=4000,
            max_polys=512,
        )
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


_LEF_UNITS_DBU_B_RE = re.compile(rb"\bDATABASE[ \t]+MICRONS[ \t]+([0-9]+(?:\.[0-9]+)?)", re.IGNORECASE)
_LEF_PORT_START_B_RE = re.compile(rb"^[ \t]*PORT\b", re.IGNORECASE | re.MULTILINE)
_LEF_PORT_END_B_RE = re.compile(rb"^[ \t]*END[ \t]*(?:;|\r?\n|$)", re.IGNORECASE | re.MULTILINE)
_LEF_PORT_RECT_B_RE = re.compile(
    rb"\bRECT(?:\s+MASK\s+\d+)?\s+([0-9.eE+-]+)\s+([0-9.eE+-]+)\s+([0-9.eE+-]+)\s+([0-9.eE+-]+)",
    re.IGNORECASE,
)
_LEF_PORT_POLY_B_RE = re.compile(
    rb"\bPOLYGON(?:\s+MASK\s+\d+)?\s+([^;]+);",
    re.IGNORECASE,
)


def _extract_lef_pin_ports_geometry(
    data: bytes,
    p_start: int,
    p_end: int,
    ox: float,
    oy: float,
) -> list[tuple[str, list[tuple[float, float, float, float]], list[list[tuple[float, float]]]]]:
    """Parse all `PORT ... END` blocks of a LEF `PIN` into `[(layer_name, rects, polys), ...]` in local macro µm."""
    if data.find(b"PORT", p_start, p_end) < 0 and data.find(b"port", p_start, p_end) < 0:
        return []
    layers_map: dict[str, tuple[list[tuple[float, float, float, float]], list[list[tuple[float, float]]]]] = {}
    pos = p_start
    while pos < p_end:
        pm = _LEF_PORT_START_B_RE.search(data, pos, p_end)
        if pm is None:
            break
        em = _LEF_PORT_END_B_RE.search(data, pm.end(), p_end)
        chunk_end = em.start() if em is not None else p_end
        port_chunk = data[pm.end() : chunk_end]
        pos = em.end() if em is not None else p_end
        _parse_lef_layer_geometries(
            port_chunk,
            layers_map,
            ox=ox,
            oy=oy,
            uppercase_layers=False,
            max_rects=2048,
            max_polys=256,
        )

    return [(lname, r, p) for lname, (r, p) in layers_map.items() if r or p]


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
    extract_pin_shapes: bool = False,
    origin_x: float = 0.0,
    origin_y: float = 0.0,
) -> tuple[
    tuple[str, ...],
    tuple[str, ...],
    bool,
    bool,
    str,
    dict[str, tuple[float, float, str]],
    list[tuple[str, int, int, list[tuple[str, list[tuple[float, float, float, float]], list[list[tuple[float, float]]]]]]],
]:
    """Extract `(output_pins, input_pins, is_sequential, has_signal_pins, cell_kind, pin_centers, pin_shapes)` from `PIN` blocks."""
    first_pin = data.find(b"PIN ", body_start, end_pos)
    use_regex_fallback = False
    if first_pin < 0:
        if (
            data.find(b"PIN\t", body_start, end_pos) < 0
            and data.find(b"pin ", body_start, end_pos) < 0
            and data.find(b"pin\t", body_start, end_pos) < 0
            and data.find(b"Pin ", body_start, end_pos) < 0
        ):
            return (), (), False, False, "std", {}, []
        use_regex_fallback = True

    output_pins: list[str] = []
    seen_out: set[str] = set()
    input_pins: list[str] = []
    seen_in: set[str] = set()
    pin_centers: dict[str, tuple[float, float, str]] = {}
    pin_shapes: list[
        tuple[str, int, int, list[tuple[str, list[tuple[float, float, float, float]], list[list[tuple[float, float]]]]]]
    ] = []
    seen_shape_pins: set[str] = set()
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
        if dir_up == b"INPUT":
            dir_code = PIN_DIR_INPUT
        elif dir_up == b"OUTPUT":
            dir_code = PIN_DIR_OUTPUT
        elif dir_up == b"FEEDTHRU":
            dir_code = PIN_DIR_FEEDTHRU
        else:
            dir_code = PIN_DIR_INOUT
        if use_up == b"CLOCK":
            use_code = PIN_USE_CLOCK
        elif use_up == b"ANALOG":
            use_code = PIN_USE_ANALOG
        elif not use_up or use_up == b"SIGNAL":
            use_code = PIN_USE_SIGNAL
        else:
            use_code = PIN_USE_OTHER

        if extract_pin_shapes and p_str not in seen_shape_pins and len(pin_shapes) < 20000:
            layer_groups = _extract_lef_pin_ports_geometry(data, p_start, p_end, origin_x, origin_y)
            if layer_groups:
                seen_shape_pins.add(p_str)
                pin_shapes.append((p_str, dir_code, use_code, layer_groups))
                if extract_centers and p_str not in pin_centers and len(pin_centers) < 20000:
                    _, first_rects, first_polys = layer_groups[0]
                    if first_rects:
                        rx0, ry0, rx1, ry1 = first_rects[0]
                        pin_centers[p_str] = (round(0.5 * (rx0 + rx1), 3), round(0.5 * (ry0 + ry1), 3), dir_str)
                    elif first_polys:
                        fp = first_polys[0]
                        pin_centers[p_str] = (
                            round(sum(pt[0] for pt in fp) / len(fp), 3),
                            round(sum(pt[1] for pt in fp) / len(fp), 3),
                            dir_str,
                        )
        elif extract_centers and p_str not in pin_centers and len(pin_centers) < 20000:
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
        return tuple(output_pins), tuple(input_pins), is_seq, has_signal_pins, ckind, pin_centers, pin_shapes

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
        return (), (), False, False, "std", {}, []

    n_matches = len(matches)
    for idx, pm in enumerate(matches):
        raw_pname = pm.group(1)
        p_start = pm.end()
        p_end = matches[idx + 1].start() if idx + 1 < n_matches else scan_end
        _consume_pin(raw_pname, p_start, p_end)

    is_seq, ckind = _classify_pin_kind()
    return tuple(output_pins), tuple(input_pins), is_seq, has_signal_pins, ckind, pin_centers, pin_shapes


def parse_lef_macros(
    lef_paths: Iterable[Path],
    *,
    extract_pin_shapes: bool = True,
    workers: int | None = None,
) -> dict[str, dict[str, Any]]:
    """Fast byte-scanning LEF macro extractor; extracts OBS outlines, PIN directions, and physical pin shapes."""
    paths = [Path(p) for p in lef_paths]
    if not paths:
        return {}
    rs_mod = get_rust_accel()
    if rs_mod is not None and hasattr(rs_mod, "parse_lef_macros_rs") and all(p.is_file() for p in paths):
        eff_workers = min(workers or (os.cpu_count() or 4), 16)
        macros: dict[str, dict[str, Any]] = rs_mod.parse_lef_macros_rs(
            [str(p) for p in paths],
            bool(extract_pin_shapes),
            eff_workers,
        )
        for entry in macros.values():
            obs_body = entry.pop("_obs_body_rs", None)
            has_exp_origin = bool(entry.pop("_has_explicit_origin_rs", False))
            if obs_body:
                orig = entry.get("origin")
                ox, oy = (float(orig[0]), float(orig[1])) if orig else (0.0, 0.0)
                poly = _extract_lef_macro_polygon(
                    obs_body,
                    float(entry["width"]),
                    float(entry["height"]),
                    ox,
                    oy,
                    has_explicit_origin=has_exp_origin,
                )
                if poly is not None:
                    entry["polygon"] = poly
        return macros

    macros = {}
    for path in paths:
        data = b"".join(_iter_raw_chunks(path))
        if b"#" in data:
            data = _COMMENT_B_RE.sub(b"", data)
        units_dbu = 1000.0
        first_macro_pos = data.find(b"MACRO ")
        units_probe_end = min(len(data), first_macro_pos if first_macro_pos > 0 else 65536)
        um_lef = _LEF_UNITS_DBU_B_RE.search(data, 0, units_probe_end)
        if um_lef is not None:
            try:
                parsed_u = float(um_lef.group(1))
                if parsed_u > 0:
                    units_dbu = parsed_u
            except ValueError:
                pass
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

                    out_pins, in_pins, is_seq, has_sig_pins, lef_cell_kind, pin_centers, pin_shapes = _extract_lef_pin_info(
                        data,
                        body_start,
                        end_pos,
                        extract_centers=is_candidate_macro,
                        extract_pin_shapes=extract_pin_shapes,
                        origin_x=ox,
                        origin_y=oy,
                    )

                    entry: dict[str, Any] = {
                        "class": mclass,
                        "subclass": msub,
                        "width": w,
                        "height": h,
                        "lef_units_dbu": units_dbu,
                    }
                    if ox != 0.0 or oy != 0.0:
                        entry["origin"] = (ox, oy)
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
                    if pin_shapes:
                        entry["pin_shapes"] = pin_shapes
                    if is_seq:
                        entry["is_sequential"] = True
                    macros[name_b.decode("utf-8", "replace")] = entry
            pos = next_pos
    return macros


@dataclass
class LefTechRoutingRules:
    """Routing metal widths, pitches, and NDR layer widths parsed locally from Tech LEF(.gz) files."""

    layer_widths_um: dict[str, float] = field(default_factory=dict)
    layer_pitches_um: dict[str, float] = field(default_factory=dict)
    ndr_layer_widths_um: dict[str, dict[str, float]] = field(default_factory=dict)
    # Via master -> (lower, upper) routing layer, from top-level and NONDEFAULTRULE `VIA` definitions
    via_layer_pairs: dict[str, tuple[str, str]] = field(default_factory=dict)


_LEF_TECH_TOP_B_RE = re.compile(
    rb"^[ \t]*(?:(PROPERTYDEFINITIONS)\b|(MACRO)[ \t]+([^\s;]+)|(LAYER)[ \t]+([^\s;]+)|(NONDEFAULTRULE)[ \t]+([^\s;]+)"
    rb"|(VIA)[ \t]+([^\s;]+)|(VIARULE)[ \t]+([^\s;]+))",
    re.IGNORECASE | re.MULTILINE,
)
_LEF_VIA_BLOCK_B_RE = re.compile(rb"^[ \t]*VIA[ \t]+([^\s;]+)", re.IGNORECASE | re.MULTILINE)
_LEF_VIA_LAYER_B_RE = re.compile(rb"(?:^|[;\r\n])[ \t]*LAYER[ \t]+([^\s;]+)", re.IGNORECASE)
_LEF_VIA_LAYERS_B_RE = re.compile(rb"(?:^|[;\r\n])[ \t]*LAYERS[ \t]+([^\s;]+)[ \t]+[^\s;]+[ \t]+([^\s;]+)", re.IGNORECASE)
_LEF_METAL_NAME_RE = re.compile(r"^(?:M|MET|METAL|ML)\s*\d+$", re.IGNORECASE)


def _lef_via_layer_names(body: bytes) -> list[str]:
    """Layer names referenced by one LEF `VIA` body (`LAYER x ;` shapes or `LAYERS bot cut top ;`)."""
    names: list[str] = []
    lm = _LEF_VIA_LAYERS_B_RE.search(body)
    if lm is not None:
        for g in (lm.group(1), lm.group(2)):
            names.append(g.decode("utf-8", "replace").strip())
    for vm in _LEF_VIA_LAYER_B_RE.finditer(body):
        nm = vm.group(1).decode("utf-8", "replace").strip()
        if nm and nm not in names:
            names.append(nm)
    return names
_LEF_LAYER_TYPE_ROUTING_B_RE = re.compile(
    rb"(?:^|[;\r\n])[ \t]*TYPE[ \t]+ROUTING\b",
    re.IGNORECASE,
)
_LEF_LAYER_WIDTH_B_RE = re.compile(
    rb"(?:^|[;\r\n])[ \t]*WIDTH[ \t]+([0-9]+(?:\.[0-9]+)?(?:[eE][+-]?\d+)?)",
    re.IGNORECASE,
)
_LEF_LAYER_MINWIDTH_B_RE = re.compile(
    rb"(?:^|[;\r\n])[ \t]*MINWIDTH[ \t]+([0-9]+(?:\.[0-9]+)?(?:[eE][+-]?\d+)?)",
    re.IGNORECASE,
)
_LEF_LAYER_PITCH_B_RE = re.compile(
    rb"(?:^|[;\r\n])[ \t]*PITCH[ \t]+([0-9]+(?:\.[0-9]+)?(?:[eE][+-]?\d+)?)",
    re.IGNORECASE,
)
_LEF_NDR_LAYER_B_RE = re.compile(
    rb"^[ \t]*LAYER[ \t]+([^\s;]+)",
    re.IGNORECASE | re.MULTILINE,
)


def _find_lef_named_end(data: bytes, name_b: bytes, start: int, end_limit: int | None = None) -> tuple[int, int] | None:
    """Find line-anchored `END <name>` within `data[start:end_limit]`."""
    limit = len(data) if end_limit is None else end_limit
    if end_limit is None:
        fast = _find_lef_macro_end(data, name_b, start)
        if fast is not None:
            return fast
    pat = re.compile(
        rb"^[ \t]*END[ \t]+" + re.escape(name_b) + rb"(?:[ \t;]|$)",
        re.IGNORECASE | re.MULTILINE,
    )
    m = pat.search(data, start, limit)
    if m is None:
        return None
    return m.start(), m.end()


def parse_lef_tech_routing_rules(lef_paths: Iterable[Path]) -> LefTechRoutingRules:
    """Extract `LAYER ... TYPE ROUTING ... WIDTH/MINWIDTH/PITCH` and `NONDEFAULTRULE` widths from LEF(.gz) files.

    Earlier paths take precedence (pass `--tech-lef` before `--lef`). Pure macro LEFs without routing
    layers are skipped in <1 ms once the first `MACRO` section begins.
    """
    paths = [Path(p) for p in lef_paths]
    rules = LefTechRoutingRules()
    rs_mod = get_rust_accel()
    if rs_mod is not None and hasattr(rs_mod, "parse_lef_tech_routing_rules_rs"):
        existing = [str(p) for p in paths if p.is_file()]
        if not existing:
            return rules
        lw, lp, ndr, raw_via_layers, routing_layers_list = rs_mod.parse_lef_tech_routing_rules_rs(existing)
        rules.layer_widths_um = lw
        rules.layer_pitches_um = lp
        rules.ndr_layer_widths_um = ndr
        routing_layers = set(routing_layers_list)
        if raw_via_layers:
            from .routing_extractor import _natural_metal_sort_key

            for vname, lnames in raw_via_layers.items():
                metals = {
                    nm for nm in lnames if (nm in routing_layers) or (not routing_layers and _LEF_METAL_NAME_RE.match(nm))
                }
                if len(metals) >= 2:
                    ordered = sorted(metals, key=_natural_metal_sort_key)
                    rules.via_layer_pairs.setdefault(vname, (ordered[0], ordered[-1]))
        return rules

    routing_layers = set()
    raw_via_layers: dict[str, list[str]] = {}
    for path in paths:
        if not path.is_file():
            continue
        data = b"".join(_iter_raw_chunks(path))
        if b"#" in data:
            data = _COMMENT_B_RE.sub(b"", data)
        n = len(data)
        # Fast-skip scan limit: if no routing LAYER or NONDEFAULTRULE appears after the first MACRO, stop there.
        scan_end = n
        first_macro = data.find(b"\nMACRO ")
        if first_macro < 0:
            first_macro = data.find(b"\nMACRO\t")
        if first_macro >= 0:
            has_routing_after = (
                data.find(b"TYPE ROUTING", first_macro) >= 0
                or data.find(b"TYPE  ROUTING", first_macro) >= 0
                or data.find(b"type routing", first_macro) >= 0
                or data.find(b"NONDEFAULTRULE", first_macro) >= 0
                or data.find(b"nondefaultrule", first_macro) >= 0
            )
            if not has_routing_after:
                scan_end = first_macro

        pos = 0
        while pos < scan_end:
            m = _LEF_TECH_TOP_B_RE.search(data, pos, scan_end)
            if m is None:
                break
            if m.group(1) is not None:
                pe = _LEF_PROPDEF_END_B_RE.search(data, m.end(), scan_end)
                pos = pe.end() if pe else m.end()
                continue
            if m.group(2) is not None:
                # Skip top-level MACRO ... END <name> so pin PORT LAYER lines are never misread as Tech LAYER blocks
                end_hit = _find_lef_named_end(data, m.group(3), m.end(), scan_end)
                pos = end_hit[1] if end_hit is not None else m.end()
                continue
            if m.group(4) is not None:
                lname_b = m.group(5)
                end_hit = _find_lef_named_end(data, lname_b, m.end(), scan_end)
                if end_hit is None:
                    pos = m.end()
                    continue
                body = data[m.end() : end_hit[0]]
                pos = end_hit[1]
                if _LEF_LAYER_TYPE_ROUTING_B_RE.search(body) is None:
                    continue
                lname = lname_b.decode("utf-8", "replace").strip()
                if not lname:
                    continue
                routing_layers.add(lname)
                wm = _LEF_LAYER_WIDTH_B_RE.search(body) or _LEF_LAYER_MINWIDTH_B_RE.search(body)
                if wm is not None:
                    try:
                        w_um = float(wm.group(1))
                        if w_um > 0.0:
                            rules.layer_widths_um.setdefault(lname, round(w_um, 5))
                    except ValueError:
                        pass
                pm = _LEF_LAYER_PITCH_B_RE.search(body)
                if pm is not None:
                    try:
                        p_um = float(pm.group(1))
                        if p_um > 0.0:
                            rules.layer_pitches_um.setdefault(lname, round(p_um, 5))
                    except ValueError:
                        pass
                continue
            if m.group(6) is not None:
                rname_b = m.group(7)
                end_hit = _find_lef_named_end(data, rname_b, m.end(), scan_end)
                if end_hit is None:
                    pos = m.end()
                    continue
                rname = rname_b.decode("utf-8", "replace").strip()
                ndr_start = m.end()
                ndr_end = end_hit[0]
                pos = end_hit[1]
                if not rname:
                    continue
                vpos = ndr_start
                while vpos < ndr_end:
                    vm = _LEF_VIA_BLOCK_B_RE.search(data, vpos, ndr_end)
                    if vm is None:
                        break
                    vend = _find_lef_named_end(data, vm.group(1), vm.end(), ndr_end)
                    if vend is None:
                        vpos = vm.end()
                        continue
                    vname = vm.group(1).decode("utf-8", "replace").strip()
                    if vname:
                        raw_via_layers.setdefault(vname, _lef_via_layer_names(data[vm.end() : vend[0]]))
                    vpos = vend[1]
                lpos = ndr_start
                while lpos < ndr_end:
                    lm = _LEF_NDR_LAYER_B_RE.search(data, lpos, ndr_end)
                    if lm is None:
                        break
                    nlname_b = lm.group(1)
                    lend = _find_lef_named_end(data, nlname_b, lm.end(), ndr_end)
                    if lend is None:
                        lpos = lm.end()
                        continue
                    lbody = data[lm.end() : lend[0]]
                    lpos = lend[1]
                    wm = _LEF_LAYER_WIDTH_B_RE.search(lbody)
                    if wm is not None:
                        try:
                            w_um = float(wm.group(1))
                            if w_um > 0.0:
                                nlname = nlname_b.decode("utf-8", "replace").strip()
                                if nlname:
                                    rules.ndr_layer_widths_um.setdefault(rname, {}).setdefault(nlname, round(w_um, 5))
                        except ValueError:
                            pass
                continue
            if m.group(8) is not None or m.group(10) is not None:
                # `VIA name ... END name` (record its layers) / `VIARULE name ... END name` (skip as one block
                # so inner `LAYER x ;` lines are never misread as top-level routing LAYER blocks)
                is_via = m.group(8) is not None
                bname_b = m.group(9) if is_via else m.group(11)
                end_hit = _find_lef_named_end(data, bname_b, m.end(), scan_end)
                if end_hit is None:
                    pos = m.end()
                    continue
                if is_via:
                    vname = bname_b.decode("utf-8", "replace").strip()
                    if vname:
                        raw_via_layers.setdefault(vname, _lef_via_layer_names(data[m.end() : end_hit[0]]))
                pos = end_hit[1]
                continue

    if raw_via_layers:
        from .routing_extractor import _natural_metal_sort_key

        for vname, lnames in raw_via_layers.items():
            metals = {
                nm for nm in lnames if (nm in routing_layers) or (not routing_layers and _LEF_METAL_NAME_RE.match(nm))
            }
            if len(metals) >= 2:
                ordered = sorted(metals, key=_natural_metal_sort_key)
                rules.via_layer_pairs.setdefault(vname, (ordered[0], ordered[-1]))
    return rules
