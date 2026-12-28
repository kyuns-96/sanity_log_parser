"""Read any Visio page as it is drawn, without deciding what a shape means.

Hand-drawn floorplans follow no rule: labels sit in separate boxes, outlines are four loose
lines, pads may be missing. So nothing is filtered or named here. Every visible shape comes
back with its outline, colours and text in page millimetres (origin bottom-left), and people
say what is a die, macro or pad on the screen. Shapes whose content cannot be read are counted
in `unread`, never dropped silently.
"""
from __future__ import annotations

import math
import xml.etree.ElementTree as ET
from typing import Any

from .visio_vsdx import (
    MM_PER_INCH,
    TopVisioParseRequest,
    VsdxDocument,
    _affine_apply,
    _affine_mul,
    _extract_cells,
    _extract_geometries,
    _extract_section_rows,
    _extract_shape_text,
    _local_tag,
    _resolve_visio_color,
    _safe_float,
    _shape_local_to_parent_affine,
    open_vsdx,
)

MAX_DRAWING_SHAPES = 6000
MAX_PATH_POINTS = 400
ARC_STEP_RAD = math.pi / 18
JOIN_TOL_MM = 0.3

Affine = tuple[float, float, float, float, float, float]
Point = tuple[float, float]
Cells = dict[str, tuple[str, str, str]]

IDENTITY: Affine = (1.0, 0.0, 0.0, 0.0, 1.0, 0.0)


def read_visio_drawing(req: TopVisioParseRequest) -> dict[str, Any] | None:
    """The chosen page as plain shapes; None when that page was exported by Design Atlas."""
    with open_vsdx(req.content_base64) as doc:
        pages = doc.pages
        if req.page_index is not None and req.page_index < len(pages):
            index = req.page_index
        elif any(p["is_design_atlas"] for p in pages):
            return None
        else:
            index = max(range(len(pages)), key=lambda i: pages[i]["shape_count"])
        page = pages[index]
        if page["is_design_atlas"]:
            return None

        reader = _PageReader(doc, page)
        shapes = join_loose_lines(reader.read())
        return {
            "v": 1,
            "source": req.filename,
            "page": page["name"],
            "page_index": index,
            "pages": [{"index": i, "name": p["name"], "shape_count": p["shape_count"]} for i, p in enumerate(pages)],
            "width": _mm(page["page_width_in"]),
            "height": _mm(page["page_height_in"]),
            "shapes": shapes,
            "unread": {"pictures": reader.pictures, "over_limit": reader.over_limit},
        }


class _PageReader:
    def __init__(self, doc: VsdxDocument, page: dict[str, Any]) -> None:
        self.doc = doc
        self.page = page
        self.shapes: list[dict[str, Any]] = []
        self.pictures = 0
        self.over_limit = 0

    def read(self) -> list[dict[str, Any]]:
        for el in _child_shapes(self.page["pc_root"]):
            self._visit(el, IDENTITY, None, [])
        return self.shapes

    def _visit(self, el: ET.Element, parent: Affine, master_id: str | None, parent_layers: list[int]) -> None:
        master_id = el.get("Master") or master_id
        base = self._master_shape(el, master_id)
        cells: Cells = {**(base["cells"] if base else {}), **_extract_cells(el)}
        layers = _layer_ids(el) or parent_layers

        width, height = _num(cells, "Width"), _num(cells, "Height")
        world = _affine_mul(parent, _shape_local_to_parent_affine(
            _num(cells, "PinX"), _num(cells, "PinY"),
            _num(cells, "LocPinX", width / 2), _num(cells, "LocPinY", height / 2),
            _num(cells, "Angle"), _raw(cells, "FlipX") == "1", _raw(cells, "FlipY") == "1",
        ))

        self._add(el, base, cells, world, width, height, layers)
        for child in _child_shapes(el):
            self._visit(child, world, master_id, layers)

    def _add(
        self, el: ET.Element, base: dict[str, Any] | None, cells: Cells,
        world: Affine, width: float, height: float, layers: list[int],
    ) -> None:
        fill = self._colour(el, base, cells, "fill")
        line = self._colour(el, base, cells, "line")
        text = _extract_shape_text(el) or (base["text"] if base else "")
        kind = "text"
        paths: list[list[Point]] = []

        if el.get("Type") == "Foreign":
            kind = "picture"
            self.pictures += 1
            paths = [[(0, 0), (width, 0), (width, height), (0, height)]]
        else:
            closed = filled = lined = False
            for geo in _merge_geometry(base["geos"] if base else [], _extract_geometries(el)):
                pts = _flatten_path(geo, width, height)
                no_fill = _raw(geo["cells"], "NoFill") == "1" or fill is None
                no_line = _raw(geo["cells"], "NoLine") == "1" or line is None
                if len(pts) < 2 or _raw(geo["cells"], "NoShow") == "1" or (no_fill and no_line):
                    continue
                paths.append(pts)
                loop = len(pts) >= 4 and math.dist(pts[0], pts[-1]) < 1e-3
                closed = closed or loop
                filled = filled or (loop and not no_fill)
                lined = lined or not no_line
            fill = fill if filled else None
            line = line if lined else None
            if paths:
                kind = "area" if closed else "line"
            elif text:
                paths = [[(0, 0), (width, 0), (width, height), (0, height)]]

        if not paths:
            return
        if len(self.shapes) >= MAX_DRAWING_SHAPES:
            self.over_limit += 1
            return

        shape: dict[str, Any] = {
            "id": el.get("ID") or f"n{len(self.shapes)}",
            "kind": kind,
            "paths": [_world_path(world, pts) for pts in paths],
        }
        if kind == "area" and fill:
            shape["fill"] = fill
        if kind in ("area", "line") and line:
            shape["line"] = line
        if text:
            shape["text"] = text[:400]
            shape["font"] = _mm(_text_size_in(el))
            turn = round(math.degrees(math.atan2(world[3], world[0]))) % 360
            if turn:
                shape["turn"] = turn
        names = [self.page["ps_layers"].get(i, "") for i in layers]
        if any(names):
            shape["layer"] = next(n for n in names if n)[:80]
        if layers and all(i in self.page["hidden_layers"] for i in layers):
            shape["hidden"] = True
        self.shapes.append(shape)

    def _master_shape(self, el: ET.Element, master_id: str | None) -> dict[str, Any] | None:
        master = self.doc.masters.get(master_id or "")
        if not master:
            return None
        part = el.get("MasterShape")
        return master["shapes_by_id"].get(part) if part else (master["root"] if el.get("Master") else None)

    def _colour(self, el: ET.Element, base: dict[str, Any] | None, cells: Cells, which: str) -> str | None:
        """Fill or line colour through shape, master and style sheets; None when not drawn."""
        pattern, colour, attr = (
            ("FillPattern", "FillForegnd", "FillStyle") if which == "fill" else ("LinePattern", "LineColor", "LineStyle")
        )
        found = {k: cells[k][0] for k in (pattern, colour) if cells.get(k, ("",))[0]}
        style_id = el.get(attr) or (base[f"{which}_style"] if base else None)
        for _ in range(12):
            style = self.doc.styles.get(style_id or "")
            if style is None or len(found) == 2:
                break
            for k in (pattern, colour):
                if k not in found and style["cells"].get(k, ("",))[0]:
                    found[k] = style["cells"][k][0]
            next_id = style[f"{which}_style"]
            if next_id == style_id:
                break
            style_id = next_id
        if found.get(pattern, "1") == "0":
            return None
        return _resolve_visio_color(found.get(colour), self.doc.colors) or ("#ffffff" if which == "fill" else "#000000")


def join_loose_lines(shapes: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Straight lines that meet end to end in one closed loop become one outline.

    People often draw a die or box as separate lines. Only a clean loop is joined: exactly
    two line ends at every corner. Everything else stays as drawn.
    """
    lines = [s for s in shapes if s["kind"] == "line" and len(s["paths"]) == 1 and not s.get("text")]
    ends: list[tuple[Point, Point]] = [
        ((s["paths"][0][0], s["paths"][0][1]), (s["paths"][0][-2], s["paths"][0][-1])) for s in lines
    ]
    corners: list[Point] = []
    grid: dict[tuple[int, int], list[int]] = {}

    def corner_of(p: Point) -> int:
        cx, cy = math.floor(p[0] / JOIN_TOL_MM), math.floor(p[1] / JOIN_TOL_MM)
        for gx in (cx - 1, cx, cx + 1):
            for gy in (cy - 1, cy, cy + 1):
                for i in grid.get((gx, gy), ()):
                    if math.dist(corners[i], p) <= JOIN_TOL_MM:
                        return i
        corners.append(p)
        grid.setdefault((cx, cy), []).append(len(corners) - 1)
        return len(corners) - 1

    links = [(corner_of(a), corner_of(b)) for a, b in ends]
    at: dict[int, list[int]] = {}
    for i, (a, b) in enumerate(links):
        at.setdefault(a, []).append(i)
        at.setdefault(b, []).append(i)

    joined: dict[str, dict[str, Any]] = {}
    absorbed: set[str] = set()
    seen: set[int] = set()
    for start in range(len(lines)):
        if start in seen:
            continue
        loop: list[int] = []
        path: list[float] = []
        i, corner = start, links[start][0]
        while i not in seen:
            seen.add(i)
            loop.append(i)
            pts = lines[i]["paths"][0]
            forward = links[i][0] == corner
            pairs = list(zip(pts[::2], pts[1::2]))
            for x, y in (pairs if forward else pairs[::-1])[:-1]:
                path += [x, y]
            corner = links[i][1] if forward else links[i][0]
            if len(at[corner]) != 2:
                break
            i = at[corner][1] if at[corner][0] == i else at[corner][0]
        if len(loop) >= 3 and corner == links[start][0] and len(at[corner]) == 2:
            first = lines[start]
            absorbed.update(lines[i]["id"] for i in loop)
            joined[first["id"]] = {**first, "kind": "area", "paths": [path + path[:2]]}

    return [joined.get(s["id"], s) for s in shapes if s["id"] in joined or s["id"] not in absorbed]


# ---------------------------------------------------------------------------
# Cells, layers, text
# ---------------------------------------------------------------------------

def _child_shapes(el: ET.Element) -> list[ET.Element]:
    return [sh for ch in el if _local_tag(ch) == "Shapes" for sh in ch if _local_tag(sh) == "Shape" and sh.get("Del") != "1"]


def _raw(cells: Cells, name: str) -> str:
    return cells.get(name, ("", "", ""))[0]


def _num(cells: Cells, name: str, default: float = 0.0) -> float:
    return _safe_float(_raw(cells, name) or None, default)


def _mm(inches: float) -> float:
    return round(inches * MM_PER_INCH, 3)


def _layer_ids(el: ET.Element) -> list[int]:
    return [
        int(tok)
        for row in _extract_section_rows(el, "LayerMem")
        for tok in _raw(row["cells"], "LayerMember").replace(",", ";").split(";")
        if tok.strip().isdigit()
    ]


def _text_size_in(el: ET.Element) -> float:
    for row in _extract_section_rows(el, "Character"):
        size = _num(row["cells"], "Size")
        if size > 0:
            return size
    return 1 / 9  # Visio default text, 8 pt


# ---------------------------------------------------------------------------
# Geometry
# ---------------------------------------------------------------------------

def _merge_geometry(master: list[dict[str, Any]], own: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """An instance stores only the sections, rows and cells that differ from its master."""
    merged = {g["IX"]: g for g in master}
    for geo in own:
        base = merged.get(geo["IX"])
        if base is None:
            merged[geo["IX"]] = geo
            continue
        rows = {r["IX"]: r for r in base["rows"]}
        for row in geo["rows"]:
            old = rows.get(row["IX"])
            same_kind = old is not None and row["T"] in ("", old["T"])
            rows[row["IX"]] = {**row, "T": old["T"], "cells": {**old["cells"], **row["cells"]}} if same_kind else row
        merged[geo["IX"]] = {
            "IX": geo["IX"],
            "cells": {**base["cells"], **geo["cells"]},
            "rows": [rows[k] for k in sorted(rows, key=lambda ix: int(ix) if ix.isdigit() else 0)],
        }
    return list(merged.values())


def _flatten_path(geo: dict[str, Any], width: float, height: float) -> list[Point]:
    """One geometry section as a polyline in shape-local inches."""
    pts: list[Point] = []
    for row in geo["rows"]:
        kind, c = row["T"], row["cells"]
        sx, sy = (width, height) if kind.startswith("Rel") else (1.0, 1.0)

        def at(x: str, y: str) -> Point:
            return (_num(c, x) * sx, _num(c, y) * sy)

        if kind == "Ellipse":
            pts += _ellipse(at("X", "Y"), at("A", "B"), at("C", "D"))
        elif kind == "InfiniteLine" or "X" not in c or "Y" not in c:
            continue
        elif not pts:
            pts.append(at("X", "Y"))
        elif kind == "ArcTo":
            pts += _bow_arc(pts[-1], at("X", "Y"), _num(c, "A"))
        elif kind in ("EllipticalArcTo", "RelEllipticalArcTo"):
            pts += _arc_through(pts[-1], at("A", "B"), at("X", "Y"), _num(c, "C"), _num(c, "D", 1.0))
        elif kind == "RelQuadBezTo":
            pts += _bezier([pts[-1], at("A", "B"), at("X", "Y")])
        elif kind == "RelCubBezTo":
            pts += _bezier([pts[-1], at("A", "B"), at("C", "D"), at("X", "Y")])
        elif kind == "PolylineTo":
            pts += _polyline(c, width, height)
            pts.append(at("X", "Y"))
        else:  # MoveTo/LineTo and their Rel forms; free curves keep their end points only
            pts.append(at("X", "Y"))
    step = math.ceil(len(pts) / MAX_PATH_POINTS)
    return pts if step <= 1 else [*pts[:-1:step], pts[-1]]


def _polyline(c: Cells, width: float, height: float) -> list[Point]:
    formula = c.get("A", ("", "", ""))
    text = formula[2] if "POLYLINE" in formula[2].upper() else formula[0]
    if "(" not in text:
        return []
    nums = [_safe_float(t) for t in text[text.index("(") + 1:].rstrip(")").split(",")]
    if len(nums) < 4:
        return []
    sx = width if int(nums[0]) == 0 else 1.0
    sy = height if int(nums[1]) == 0 else 1.0
    return [(nums[i] * sx, nums[i + 1] * sy) for i in range(2, len(nums) - 1, 2)]


def _bezier(ctrl: list[Point]) -> list[Point]:
    out: list[Point] = []
    for i in range(1, 13):
        t, layer = i / 12, ctrl
        while len(layer) > 1:
            layer = [(a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t) for a, b in zip(layer, layer[1:])]
        out.append(layer[0])
    return out


def _bow_arc(a: Point, b: Point, bow: float) -> list[Point]:
    chord = math.dist(a, b)
    if chord < 1e-9 or abs(bow) < 1e-9:
        return [b]
    mid = ((a[0] + b[0]) / 2 + (b[1] - a[1]) / chord * bow, (a[1] + b[1]) / 2 - (b[0] - a[0]) / chord * bow)
    return _arc_through(a, mid, b, 0.0, 1.0)


def _arc_through(a: Point, mid: Point, b: Point, angle: float, ratio: float) -> list[Point]:
    """Elliptical arc from `a` to `b` through `mid`; the ellipse is turned by `angle`, major/minor = `ratio`."""
    ratio = ratio or 1.0
    ca, sa = math.cos(angle), math.sin(angle)

    def to_circle(p: Point) -> Point:
        return ((p[0] * ca + p[1] * sa) / ratio, -p[0] * sa + p[1] * ca)

    (x1, y1), (x2, y2), (x3, y3) = to_circle(a), to_circle(mid), to_circle(b)
    d = 2 * (x1 * (y2 - y3) + x2 * (y3 - y1) + x3 * (y1 - y2))
    if abs(d) < 1e-12:
        return [b]
    n1, n2, n3 = x1 * x1 + y1 * y1, x2 * x2 + y2 * y2, x3 * x3 + y3 * y3
    cx = (n1 * (y2 - y3) + n2 * (y3 - y1) + n3 * (y1 - y2)) / d
    cy = (n1 * (x3 - x2) + n2 * (x1 - x3) + n3 * (x2 - x1)) / d
    r = math.hypot(x1 - cx, y1 - cy)
    start = math.atan2(y1 - cy, x1 - cx)
    turn = 2 * math.pi
    to_mid = (math.atan2(y2 - cy, x2 - cx) - start) % turn
    sweep = (math.atan2(y3 - cy, x3 - cx) - start) % turn
    if to_mid > sweep:
        sweep -= turn
    steps = max(2, math.ceil(abs(sweep) / ARC_STEP_RAD))
    out: list[Point] = []
    for i in range(1, steps):
        t = start + sweep * i / steps
        x, y = (cx + r * math.cos(t)) * ratio, cy + r * math.sin(t)
        out.append((x * ca - y * sa, x * sa + y * ca))
    return [*out, b]


def _ellipse(centre: Point, p: Point, q: Point) -> list[Point]:
    ax, ay = p[0] - centre[0], p[1] - centre[1]
    bx, by = q[0] - centre[0], q[1] - centre[1]
    steps = 36
    return [
        (
            centre[0] + ax * math.cos(2 * math.pi * i / steps) + bx * math.sin(2 * math.pi * i / steps),
            centre[1] + ay * math.cos(2 * math.pi * i / steps) + by * math.sin(2 * math.pi * i / steps),
        )
        for i in range(steps + 1)
    ]


def _world_path(world: Affine, pts: list[Point]) -> list[float]:
    out: list[float] = []
    for x, y in pts:
        wx, wy = _affine_apply(world, x, y)
        out += [_mm(wx), _mm(wy)]
    return out
