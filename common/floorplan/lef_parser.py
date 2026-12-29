"""LEF(.gz) macro geometry, Tech LEF routing rules, and rectilinear OBS outline parser.

LEF macro headers, PIN directions/centers/shapes, and Tech LEF routing rules are parsed in native
Rust (`parse_lef_macros_rs`, `parse_lef_tech_routing_rules_rs`); Python resolves non-rectangular
macro outlines from candidate OBS blocks and provides streaming `.gz` chunk iteration for sibling modules.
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

from ._rust_accel import require_rust_accel
from .models import (
    ensure_ccw,
    is_rect_polygon,
    polygon_area,
    simplify_polygon,
)

CHUNK_BYTES = 16 * 1024 * 1024  # 16 MiB streaming chunks
_COMMENT_B_RE = re.compile(rb"#[^\n]*")

_LEF_OBS_START_B_RE = re.compile(rb"^[ \t]*OBS[ \t]*(?:\r?\n|$)", re.IGNORECASE | re.MULTILINE)
_LEF_OBS_END_B_RE = re.compile(rb"^[ \t]*END(?:[ \t]+OBS)?[ \t]*;?[ \t]*(?:\r?\n|$)", re.IGNORECASE | re.MULTILINE)
_LEF_BOUNDARY_LAYERS: frozenset[str] = frozenset({"PRBOUNDARY", "BOUNDARY", "OUTLINE", "CELL_BOUNDARY", "MACRO_BOUNDARY"})

_SEQ_MASTER_RE = re.compile(
    r"(?:^|[_\W])(?:s?e?dff|s?e?df[a-z0-9]*q|s?df[rsxb][a-z0-9]*p|mb\d*s?dff|flop|latch|dl[hl]|"
    r"lh[a-z0-9]*q|ln[a-z0-9]*q|msff|cklnq|(?:pre)?icg|sdfr|dfr|dfs|sdfs|clkgate)",
    re.IGNORECASE,
)
_LEF_METAL_NAME_RE = re.compile(r"^(?:M|MET|METAL|ML)\s*\d+$", re.IGNORECASE)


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
    if len(polys) == 1 and not rects:
        return _normalize_macro_outline(polys[0], width, height, has_explicit_origin, strict_bbox)
    if all(_is_axis_aligned_poly(p) for p in polys):
        loops = _rectilinear_union_outer_loops(rects, polys)
        if not loops:
            return None
        if strict_bbox and len(loops) != 1:
            return None
        return _normalize_macro_outline(loops[0], width, height, has_explicit_origin, strict_bbox)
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

    if "OVERLAP" in layers:
        r, p = layers["OVERLAP"]
        return _resolve_shapes_to_outline(r, p, width, height, has_explicit_origin, strict_bbox=False)

    for lname, (r, p) in layers.items():
        if lname in _LEF_BOUNDARY_LAYERS:
            hit = _resolve_shapes_to_outline(r, p, width, height, has_explicit_origin, strict_bbox=False)
            if hit:
                return hit

    for r, p in layers.values():
        if p and not r:
            hit = _resolve_shapes_to_outline(r, p, width, height, has_explicit_origin, strict_bbox=True)
            if hit:
                return hit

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


def parse_lef_macros(
    lef_paths: Iterable[Path],
    *,
    extract_pin_shapes: bool = True,
    workers: int | None = None,
) -> dict[str, dict[str, Any]]:
    """Native Rust-accelerated LEF macro extractor; extracts OBS outlines, PIN directions, and physical pin shapes."""
    paths = [Path(p) for p in lef_paths]
    if not paths:
        return {}
    rs_mod = require_rust_accel()
    for p in paths:
        if not p.is_file():
            raise FileNotFoundError(f"LEF file not found: {p}")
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


@dataclass
class LefTechRoutingRules:
    """Routing metal widths, pitches, and NDR layer widths parsed locally from Tech LEF(.gz) files."""

    layer_widths_um: dict[str, float] = field(default_factory=dict)
    layer_pitches_um: dict[str, float] = field(default_factory=dict)
    ndr_layer_widths_um: dict[str, dict[str, float]] = field(default_factory=dict)
    via_layer_pairs: dict[str, tuple[str, str]] = field(default_factory=dict)


def parse_lef_tech_routing_rules(lef_paths: Iterable[Path]) -> LefTechRoutingRules:
    """Extract `LAYER ... TYPE ROUTING ... WIDTH/MINWIDTH/PITCH` and `NONDEFAULTRULE` widths from LEF(.gz) files."""
    paths = [Path(p) for p in lef_paths]
    rules = LefTechRoutingRules()
    rs_mod = require_rust_accel()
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
