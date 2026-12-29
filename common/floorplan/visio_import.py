"""Native Microsoft Visio (.vsdx) OOXML reader & TOP Floorplan parser."""
from __future__ import annotations

import base64
import io
import json
import math
import posixpath
import re
import xml.etree.ElementTree as ET
import zipfile
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from typing import Any, Literal

from .models import Orient, TopBusProtocol
from .visio_geometry import (
    DA_VSDX_FORMAT,
    MAX_VSDX_BYTES,
    MAX_VSDX_SHAPES,
    MAX_VSDX_UNCOMPRESSED_BYTES,
    MAX_VSDX_ZIP_ENTRIES,
    MM_PER_INCH,
    PKG_REL_NS,
    REL_NS,
    TOP_IO_INST,
    TOP_SUBBLOCK_PALETTE,
    VALID_PROTOCOLS,
    VISIO_DEFAULT_COLORS,
    VISIO_NS,
    VISIO_NS_2011,
    TopVisioParseRequest,
    VisioVsdxError,
    _infer_protocol,
    _normalize_hex_color,
    _safe_parse_xml,
    compose_orient_with_visio_xform,
    is_axis_aligned_rectangle,
    is_rectilinear_polygon,
    oriented_size,
    polygon_area,
    simplify_polygon,
    snap_near_rectilinear,
    transform_world_to_local,
)

# ---------------------------------------------------------------------------
# Import: Visio .vsdx -> TOP Floorplan Preview & Structured Plan
# ---------------------------------------------------------------------------

def _local_tag(el: ET.Element) -> str:
    tag = el.tag
    if not isinstance(tag, str):
        return ""
    if "}" in tag:
        return tag.rsplit("}", 1)[1]
    return tag


def _safe_float(v: str | None, default: float = 0.0) -> float:
    if v is None:
        return default
    try:
        f = float(v.strip())
        return f if math.isfinite(f) else default
    except (ValueError, TypeError):
        return default


def _parse_rels(zf: zipfile.ZipFile, rels_path: str) -> dict[str, tuple[str, str]]:
    """Return mapping rId -> (type, resolved_target_path)."""
    if rels_path not in zf.namelist():
        return {}
    raw = zf.read(rels_path)
    root = _safe_parse_xml(raw)
    base_dir = posixpath.dirname(posixpath.dirname(rels_path))
    out: dict[str, tuple[str, str]] = {}
    for el in root:
        if _local_tag(el) != "Relationship":
            continue
        rid = el.get("Id") or ""
        rtype = el.get("Type") or ""
        target = el.get("Target") or ""
        if not rid or not target:
            continue
        if target.startswith("/"):
            resolved = posixpath.normpath(target.lstrip("/"))
        else:
            resolved = posixpath.normpath(posixpath.join(base_dir, target)) if base_dir else posixpath.normpath(target)
        if not resolved.startswith(".."):
            out[rid] = (rtype, resolved)
    return out


def _rels_path_for(part_path: str) -> str:
    d = posixpath.dirname(part_path)
    b = posixpath.basename(part_path)
    return posixpath.join(d, "_rels", f"{b}.rels") if d else posixpath.join("_rels", f"{b}.rels")


def _extract_cells(el: ET.Element) -> dict[str, tuple[str, str, str]]:
    """Extract direct `<Cell N=... V=... U=... F=...>` children (also legacy VDX XForm/Misc if present)."""
    cells: dict[str, tuple[str, str, str]] = {}
    for ch in el:
        tag = _local_tag(ch)
        if tag == "Cell":
            n = ch.get("N")
            if n:
                cells[n] = (ch.get("V") or "", ch.get("U") or "", ch.get("F") or "")
        elif tag in ("XForm", "XForm1D", "Line", "Fill", "Misc"):
            for sub in ch:
                if _local_tag(sub) == "Cell":
                    n = sub.get("N")
                    if n:
                        cells[n] = (sub.get("V") or "", sub.get("U") or "", sub.get("F") or "")
    return cells


def _extract_section_rows(el: ET.Element, sec_name: str) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    for ch in el:
        if _local_tag(ch) == "Section" and ch.get("N") == sec_name:
            for row in ch:
                if _local_tag(row) != "Row":
                    continue
                rcells = _extract_cells(row)
                rows.append({
                    "N": row.get("N") or "",
                    "T": row.get("T") or "",
                    "IX": row.get("IX") or "",
                    "cells": rcells,
                })
    return rows


def _extract_user_dict(el: ET.Element) -> dict[str, str]:
    out: dict[str, str] = {}
    for row in _extract_section_rows(el, "User"):
        name = row["N"]
        if name and "Value" in row["cells"]:
            out[name] = row["cells"]["Value"][0]
    return out


def _extract_prop_dict(el: ET.Element) -> dict[str, str]:
    out: dict[str, str] = {}
    for row in _extract_section_rows(el, "Property"):
        name = row["N"]
        if name and "Value" in row["cells"]:
            out[name] = row["cells"]["Value"][0]
    return out


def _extract_geometries(el: ET.Element) -> list[dict[str, Any]]:
    geos: list[dict[str, Any]] = []
    for ch in el:
        if _local_tag(ch) == "Section" and ch.get("N") == "Geometry":
            gcells = _extract_cells(ch)
            rows: list[dict[str, Any]] = []
            for row in ch:
                if _local_tag(row) != "Row":
                    continue
                rows.append({
                    "T": row.get("T") or "",
                    "IX": row.get("IX") or "",
                    "cells": _extract_cells(row),
                })
            geos.append({"IX": ch.get("IX") or "0", "cells": gcells, "rows": rows})
    return geos


def _extract_shape_text(el: ET.Element) -> str:
    for ch in el:
        if _local_tag(ch) == "Text":
            raw = "".join(ch.itertext())
            cleaned = raw.replace("\r\n", "\n").replace("\r", "\n").replace("\xa0", " ").strip()
            return cleaned
    return ""


def _resolve_visio_color(raw: str | None, color_table: dict[int, str]) -> str | None:
    if not raw:
        return None
    s = raw.strip()
    if re.fullmatch(r"#[0-9a-fA-F]{6}", s):
        return s.lower()
    if re.fullmatch(r"#[0-9a-fA-F]{3}", s):
        return f"#{s[1]*2}{s[2]*2}{s[3]*2}".lower()
    m = re.match(r"rgb\s*\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)", s, re.I)
    if m:
        r, g, b = (max(0, min(255, int(m.group(i)))) for i in (1, 2, 3))
        return f"#{r:02x}{g:02x}{b:02x}"
    if re.fullmatch(r"\d+", s):
        idx = int(s)
        return color_table.get(idx) or VISIO_DEFAULT_COLORS.get(idx)
    return None


def _affine_mul(
    a: tuple[float, float, float, float, float, float],
    b: tuple[float, float, float, float, float, float],
) -> tuple[float, float, float, float, float, float]:
    """Multiply 2D affine matrices (m00, m01, tx, m10, m11, ty)."""
    return (
        a[0] * b[0] + a[1] * b[3],
        a[0] * b[1] + a[1] * b[4],
        a[0] * b[2] + a[1] * b[5] + a[2],
        a[3] * b[0] + a[4] * b[3],
        a[3] * b[1] + a[4] * b[4],
        a[3] * b[2] + a[4] * b[5] + a[5],
    )


def _affine_apply(m: tuple[float, float, float, float, float, float], x: float, y: float) -> tuple[float, float]:
    return (m[0] * x + m[1] * y + m[2], m[3] * x + m[4] * y + m[5])


def _shape_local_to_parent_affine(
    pin_x: float,
    pin_y: float,
    loc_pin_x: float,
    loc_pin_y: float,
    angle: float,
    flip_x: bool,
    flip_y: bool,
) -> tuple[float, float, float, float, float, float]:
    """Visio ShapeSheet local -> parent coordinate transform."""
    # Translate(-loc_pin) -> Scale(fx, fy) -> Rotate(angle) -> Translate(pin)
    fx = -1.0 if flip_x else 1.0
    fy = -1.0 if flip_y else 1.0
    ca = math.cos(angle)
    sa = math.sin(angle)
    m_t0 = (1.0, 0.0, -loc_pin_x, 0.0, 1.0, -loc_pin_y)
    m_fl = (fx, 0.0, 0.0, 0.0, fy, 0.0)
    m_rot = (ca, -sa, 0.0, sa, ca, 0.0)
    m_t1 = (1.0, 0.0, pin_x, 0.0, 1.0, pin_y)
    return _affine_mul(m_t1, _affine_mul(m_rot, _affine_mul(m_fl, m_t0)))


def _eval_geometry_points(
    geos: list[dict[str, Any]],
    width: float,
    height: float,
) -> tuple[list[tuple[float, float]], bool, bool]:
    """Extract first visible geometry path points in shape-local inches.
    Returns (points, is_closed, has_visible_fill).
    """
    best_pts: list[tuple[float, float]] = []
    best_closed = False
    best_fill = False

    for geo in geos:
        gcells = geo["cells"]
        if gcells.get("NoShow", ("0", "", ""))[0] == "1":
            continue
        no_fill = gcells.get("NoFill", ("0", "", ""))[0] == "1"
        no_line = gcells.get("NoLine", ("0", "", ""))[0] == "1"
        if no_fill and no_line:
            continue

        pts: list[tuple[float, float]] = []
        for row in geo["rows"]:
            rtype = row["T"]
            rc = row["cells"]
            if rtype in ("MoveTo", "LineTo", "ArcTo", "EllipticalArcTo", "NURBSTo", "SplineStart", "SplineKnot"):
                if "X" in rc and "Y" in rc:
                    pts.append((_safe_float(rc["X"][0]), _safe_float(rc["Y"][0])))
            elif rtype in ("RelMoveTo", "RelLineTo", "RelQuadBezTo", "RelCubBezTo", "RelEllipticalArcTo"):
                if "X" in rc and "Y" in rc:
                    pts.append((_safe_float(rc["X"][0]) * width, _safe_float(rc["Y"][0]) * height))
            elif rtype == "PolylineTo":
                # Formula: POLYLINE(xType, yType, x1, y1, x2, y2, ...)
                formula = rc.get("A", ("", "", ""))[2] or rc.get("A", ("", "", ""))[0]
                pm = re.search(r"POLYLINE\s*\(([^)]+)\)", formula, re.I)
                if pm:
                    nums = [_safe_float(t) for t in pm.group(1).split(",")]
                    if len(nums) >= 4:
                        x_rel = int(nums[0]) == 1
                        y_rel = int(nums[1]) == 1
                        coords = nums[2:]
                        for i in range(0, len(coords) - 1, 2):
                            px = coords[i] * width if x_rel else coords[i]
                            py = coords[i + 1] * height if y_rel else coords[i + 1]
                            pts.append((px, py))
                if "X" in rc and "Y" in rc:
                    pts.append((_safe_float(rc["X"][0]), _safe_float(rc["Y"][0])))

        if len(pts) >= 2:
            closed = len(pts) >= 4 and math.hypot(pts[0][0] - pts[-1][0], pts[0][1] - pts[-1][1]) <= max(1e-3, max(abs(width), abs(height)) * 0.01)
            if not best_pts or (closed and not best_closed) or (not no_fill and not best_fill):
                best_pts = pts
                best_closed = closed
                best_fill = not no_fill
                if closed and not no_fill:
                    break

    return best_pts, best_closed, best_fill


def _load_masters(zf: zipfile.ZipFile, doc_rels: dict[str, tuple[str, str]]) -> dict[str, dict[str, Any]]:
    """Load master shape defaults (`visio/masters/masters.xml` + `master*.xml`)."""
    masters_xml_path = None
    for _, (rtype, target) in doc_rels.items():
        if rtype.endswith("/masters") or target.endswith("masters.xml"):
            masters_xml_path = target
            break
    if not masters_xml_path or masters_xml_path not in zf.namelist():
        return {}

    m_rels = _parse_rels(zf, _rels_path_for(masters_xml_path))
    m_root = _safe_parse_xml(zf.read(masters_xml_path))
    masters: dict[str, dict[str, Any]] = {}

    for m_el in m_root:
        if _local_tag(m_el) != "Master":
            continue
        mid = m_el.get("ID") or ""
        m_name = m_el.get("NameU") or m_el.get("Name") or ""
        rel_id = None
        for ch in m_el:
            if _local_tag(ch) == "Rel":
                rel_id = ch.get(f"{{{REL_NS}}}id")
                break
        if not mid or not rel_id or rel_id not in m_rels:
            continue
        m_target = m_rels[rel_id][1]
        if m_target not in zf.namelist():
            continue
        try:
            mc_root = _safe_parse_xml(zf.read(m_target))
        except VisioVsdxError:
            continue
        shapes_by_id: dict[str, dict[str, Any]] = {}
        first_shape: dict[str, Any] | None = None

        def _collect_master_shapes(parent: ET.Element) -> None:
            nonlocal first_shape
            for ch in parent:
                if _local_tag(ch) == "Shapes":
                    for sh in ch:
                        if _local_tag(sh) != "Shape":
                            continue
                        info = {
                            "id": sh.get("ID") or "",
                            "name": sh.get("NameU") or sh.get("Name") or m_name,
                            "type": sh.get("Type") or "Shape",
                            "cells": _extract_cells(sh),
                            "geos": _extract_geometries(sh),
                            "user": _extract_user_dict(sh),
                            "text": _extract_shape_text(sh),
                            "fill_style": sh.get("FillStyle"),
                            "line_style": sh.get("LineStyle"),
                        }
                        if info["id"]:
                            shapes_by_id[info["id"]] = info
                        if first_shape is None:
                            first_shape = info
                        _collect_master_shapes(sh)

        _collect_master_shapes(mc_root)
        masters[mid] = {
            "id": mid,
            "name": m_name,
            "root": first_shape,
            "shapes_by_id": shapes_by_id,
        }
    return masters


def _load_doc_colors(doc_root: ET.Element) -> dict[int, str]:
    table = dict(VISIO_DEFAULT_COLORS)
    for ch in doc_root:
        if _local_tag(ch) == "Colors":
            for ce in ch:
                if _local_tag(ce) == "ColorEntry":
                    ix = ce.get("IX")
                    rgb = ce.get("RGB")
                    if ix is not None and rgb and re.fullmatch(r"\d+", ix):
                        norm = _normalize_hex_color(rgb, "")
                        if norm:
                            table[int(ix)] = norm
    return table


def _parse_block_label_text(raw_text: str, fallback: str) -> tuple[str, str]:
    """Extract clean block identifier and remaining note from multi-line Visio text."""
    lines = [ln.strip() for ln in (raw_text or "").splitlines() if ln.strip()]
    if not lines:
        return fallback, ""
    first = lines[0]
    # Strip trailing parenthesized dimensions / util tags e.g. "u_cpu (1200x800)"
    cleaned = re.sub(r"\s*[\[(][^)\]]*(?:µm|um|mm|%|db|bb|macro)[^)\]]*[\])]\s*$", "", first, flags=re.I).strip()
    cleaned = cleaned or first
    note_lines = lines[1:]
    # Ignore auto-generated dimension/util line from our own export
    if note_lines and re.match(r"^\d+(?:\.\d+)?\s*[×xX]\s*\d+(?:\.\d+)?\s*(?:µm|um)\b", note_lines[0]):
        note_lines = note_lines[1:]
    return cleaned[:120], " / ".join(note_lines)[:300]


def _parse_bus_label_text(raw_text: str) -> tuple[str, TopBusProtocol | None, int | None]:
    txt = " ".join((raw_text or "").split()).strip()
    if not txt:
        return "", None, None
    bit_width: int | None = None
    bm = re.search(r"[\[(]?\s*(\d{1,5})\s*(?:bits?|b)\s*[\])]?", txt, re.I)
    if bm:
        bw = int(bm.group(1))
        if 1 <= bw <= 200_000:
            bit_width = bw
    clean_name = re.sub(r"\s*[\[(]?\s*\d{1,5}\s*(?:bits?|b)\s*[\])]?\s*", " ", txt, flags=re.I).strip()
    clean_name = re.sub(r"\s+", "_", clean_name).strip("_")[:120]
    proto = _infer_protocol(txt)
    return clean_name, proto, bit_width


def _detect_dimension_hint_um(text: str) -> tuple[float, float] | None:
    """Detect explicit die dimensions like '3000 x 2400 um' or '4.5 x 3.2 mm' in text."""
    if not text:
        return None
    m = re.search(
        r"(\d+(?:\.\d+)?)\s*[×xX*]\s*(\d+(?:\.\d+)?)\s*(µm|um|mm)\b",
        text,
        re.I,
    )
    if not m:
        return None
    w = float(m.group(1))
    h = float(m.group(2))
    unit = m.group(3).lower()
    if unit == "mm":
        w *= 1000.0
        h *= 1000.0
    if 50.0 <= w <= 500_000.0 and 50.0 <= h <= 500_000.0:
        return (w, h)
    return None


def _point_to_bbox_distance(px: float, py: float, bbox: tuple[float, float, float, float]) -> float:
    x0, y0, x1, y1 = bbox
    dx = max(x0 - px, 0.0, px - x1)
    dy = max(y0 - py, 0.0, py - y1)
    return math.hypot(dx, dy)


def _infer_side_from_bbox(px: float, py: float, bbox: tuple[float, float, float, float]) -> Literal["L", "R", "B", "T"]:
    x0, y0, x1, y1 = bbox
    dl = abs(px - x0)
    dr = abs(x1 - px)
    db = abs(py - y0)
    dt = abs(y1 - py)
    m = min(dl, dr, db, dt)
    if m == dl:
        return "L"
    if m == dr:
        return "R"
    if m == db:
        return "B"
    return "T"


def _snap_val(v: float, grid: float) -> float:
    if grid > 0:
        return round(round(v / grid) * grid, 2)
    return round(v, 2)


def _bbox_contains(outer: tuple[float, float, float, float], inner: tuple[float, float, float, float], tol: float) -> bool:
    return (
        inner[0] >= outer[0] - tol
        and inner[1] >= outer[1] - tol
        and inner[2] <= outer[2] + tol
        and inner[3] <= outer[3] + tol
    )


def _bbox_overlap_ratio(a: tuple[float, float, float, float], b: tuple[float, float, float, float]) -> float:
    ix0 = max(a[0], b[0])
    iy0 = max(a[1], b[1])
    ix1 = min(a[2], b[2])
    iy1 = min(a[3], b[3])
    if ix1 <= ix0 or iy1 <= iy0:
        return 0.0
    inter = (ix1 - ix0) * (iy1 - iy0)
    min_a = min((a[2] - a[0]) * (a[3] - a[1]), (b[2] - b[0]) * (b[3] - b[1]))
    return inter / min_a if min_a > 1e-9 else 0.0


@dataclass(frozen=True)
class VsdxDocument:
    colors: dict[int, str]
    styles: dict[str, dict[str, Any]]
    masters: dict[str, dict[str, Any]]
    pages: list[dict[str, Any]]


def _load_styles(doc_root: ET.Element) -> dict[str, dict[str, Any]]:
    """Style sheets by ID: their own cells and the fill/line styles they are based on."""
    out: dict[str, dict[str, Any]] = {}
    for ch in doc_root:
        if _local_tag(ch) != "StyleSheets":
            continue
        for el in ch:
            if _local_tag(el) == "StyleSheet" and el.get("ID"):
                out[el.get("ID") or ""] = {
                    "cells": _extract_cells(el),
                    "fill_style": el.get("FillStyle"),
                    "line_style": el.get("LineStyle"),
                }
    return out


@contextmanager
def open_vsdx(content_base64: str) -> Iterator[VsdxDocument]:
    """Check a base64 `.vsdx` against the size/zip limits and open its readable pages."""
    try:
        raw_bytes = base64.b64decode(content_base64, validate=True)
    except Exception as exc:
        raise VisioVsdxError("업로드된 파일의 Base64 디코딩에 실패했습니다.") from exc

    if len(raw_bytes) == 0:
        raise VisioVsdxError("빈 파일입니다.")
    if len(raw_bytes) > MAX_VSDX_BYTES:
        raise VisioVsdxError(
            f"파일 크기가 제한({MAX_VSDX_BYTES // (1024 * 1024)} MB)을 초과했습니다.",
            code="visio_file_too_large",
        )

    # Detect legacy binary Visio .vsd (OLE2 Compound Document magic)
    if raw_bytes[:8] == b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1":
        raise VisioVsdxError(
            "구형 바이너리 Visio(.vsd) 형식은 직접 읽을 수 없습니다. "
            "Microsoft Visio에서 [파일 → 다른 이름으로 저장 → Visio 드로잉(*.vsdx)]으로 변환한 뒤 다시 업로드해 주세요.",
            code="visio_legacy_vsd",
        )

    if not raw_bytes.startswith(b"PK"):
        raise VisioVsdxError("유효한 Visio(.vsdx) ZIP 패키지가 아닙니다.")

    try:
        zf = zipfile.ZipFile(io.BytesIO(raw_bytes), mode="r")
    except zipfile.BadZipFile as exc:
        raise VisioVsdxError("손상되었거나 유효하지 않은 .vsdx 파일입니다.") from exc

    with zf:
        infos = zf.infolist()
        if len(infos) > MAX_VSDX_ZIP_ENTRIES:
            raise VisioVsdxError("ZIP 내부 항목 수가 보안 제한을 초과했습니다.")
        total_uncompressed = 0
        for info in infos:
            if ".." in info.filename.split("/") or info.filename.startswith("/"):
                raise VisioVsdxError("안전하지 않은 경로가 포함된 .vsdx 파일입니다.")
            total_uncompressed += info.file_size
            if total_uncompressed > MAX_VSDX_UNCOMPRESSED_BYTES:
                raise VisioVsdxError("압축 해제 크기가 보안 제한을 초과했습니다.")

        root_rels = _parse_rels(zf, "_rels/.rels")
        doc_path = None
        for _, (rtype, target) in root_rels.items():
            if rtype.endswith("/document") or target.endswith("visio/document.xml"):
                doc_path = target
                break
        if not doc_path:
            doc_path = "visio/document.xml"
        if doc_path not in zf.namelist():
            raise VisioVsdxError("Visio 문서 본문(visio/document.xml)을 찾을 수 없습니다.")

        doc_root = _safe_parse_xml(zf.read(doc_path))
        color_table = _load_doc_colors(doc_root)
        doc_rels = _parse_rels(zf, _rels_path_for(doc_path))
        masters = _load_masters(zf, doc_rels)

        pages_xml_path = None
        for _, (rtype, target) in doc_rels.items():
            if rtype.endswith("/pages") or target.endswith("pages.xml"):
                pages_xml_path = target
                break
        if not pages_xml_path:
            pages_xml_path = "visio/pages/pages.xml"
        if pages_xml_path not in zf.namelist():
            raise VisioVsdxError("Visio 페이지 목록(visio/pages/pages.xml)을 찾을 수 없습니다.")

        pages_rels = _parse_rels(zf, _rels_path_for(pages_xml_path))
        pages_root = _safe_parse_xml(zf.read(pages_xml_path))

        page_entries: list[dict[str, Any]] = []
        for p_el in pages_root:
            if _local_tag(p_el) != "Page":
                continue
            is_bg = p_el.get("Background") == "1"
            rel_id = None
            page_sheet_el = None
            for ch in p_el:
                lt = _local_tag(ch)
                if lt == "Rel":
                    rel_id = ch.get(f"{{{REL_NS}}}id")
                elif lt == "PageSheet":
                    page_sheet_el = ch
            if not rel_id or rel_id not in pages_rels:
                continue
            target_part = pages_rels[rel_id][1]
            if target_part not in zf.namelist():
                continue

            ps_cells = _extract_cells(page_sheet_el) if page_sheet_el is not None else {}
            ps_user = _extract_user_dict(page_sheet_el) if page_sheet_el is not None else {}
            ps_layers: dict[int, str] = {}
            hidden_layers: set[int] = set()
            if page_sheet_el is not None:
                for lrow in _extract_section_rows(page_sheet_el, "Layer"):
                    if lrow["IX"] and re.fullmatch(r"\d+", lrow["IX"]):
                        lname = lrow["cells"].get("Name", ("", "", ""))[0] or lrow["cells"].get("NameUniv", ("", "", ""))[0]
                        ps_layers[int(lrow["IX"])] = lname
                        if lrow["cells"].get("Visible", ("1", "", ""))[0] == "0":
                            hidden_layers.add(int(lrow["IX"]))

            page_w_in = _safe_float(ps_cells.get("PageWidth", ("11", "", ""))[0], 11.0)
            page_h_in = _safe_float(ps_cells.get("PageHeight", ("8.5", "", ""))[0], 8.5)
            page_scale_in = _safe_float(ps_cells.get("PageScale", ("1", "", ""))[0], 1.0)
            draw_scale_in = _safe_float(ps_cells.get("DrawingScale", ("1", "", ""))[0], 1.0)
            draw_unit = ps_cells.get("DrawingScale", ("", "IN", ""))[1] or ps_cells.get("PageWidth", ("", "IN", ""))[1] or "IN"
            is_da = ps_user.get("da_format") == DA_VSDX_FORMAT

            # Quick shape count
            pc_root = _safe_parse_xml(zf.read(target_part))
            s_count = sum(1 for el in pc_root.iter() if _local_tag(el) == "Shape")

            page_entries.append({
                "id": p_el.get("ID") or str(len(page_entries)),
                "name": p_el.get("Name") or p_el.get("NameU") or f"Page-{len(page_entries) + 1}",
                "is_background": is_bg,
                "is_design_atlas": is_da,
                "shape_count": s_count,
                "page_width_in": round(page_w_in, 4),
                "page_height_in": round(page_h_in, 4),
                "page_scale_in": page_scale_in,
                "drawing_scale_in": draw_scale_in,
                "drawing_unit": draw_unit,
                "ps_user": ps_user,
                "ps_layers": ps_layers,
                "hidden_layers": hidden_layers,
                "pc_root": pc_root,
            })

        fg_pages = [p for p in page_entries if not p["is_background"]]
        usable_pages = fg_pages if fg_pages else page_entries
        if not usable_pages:
            raise VisioVsdxError("Visio 파일에 읽을 수 있는 페이지가 없습니다.")

        yield VsdxDocument(colors=color_table, styles=_load_styles(doc_root), masters=masters, pages=usable_pages)


def parse_vsdx_for_top_plan(req: TopVisioParseRequest) -> dict[str, Any]:
    """Parse a base64-encoded Visio `.vsdx` into a TOP Planning preview & draft."""
    with open_vsdx(req.content_base64) as doc:
        color_table, masters, usable_pages = doc.colors, doc.masters, doc.pages

        # Choose target page
        if req.page_index is not None and 0 <= req.page_index < len(usable_pages):
            sel_idx = req.page_index
        else:
            da_idx = next((i for i, p in enumerate(usable_pages) if p["is_design_atlas"]), 0)
            sel_idx = da_idx

        page = usable_pages[sel_idx]
        pc_root: ET.Element = page["pc_root"]
        ps_user: dict[str, str] = page["ps_user"]
        ps_layers: dict[int, str] = page["ps_layers"]
        is_roundtrip = bool(page["is_design_atlas"])

        warnings: list[str] = []

        # Parse <Connects>
        # connector_shape_id -> {"begin": target_shape_id, "end": target_shape_id}
        connects_map: dict[str, dict[str, str]] = {}
        for ch in pc_root:
            if _local_tag(ch) == "Connects":
                for conn in ch:
                    if _local_tag(conn) != "Connect":
                        continue
                    fsh = conn.get("FromSheet") or ""
                    fcell = conn.get("FromCell") or ""
                    tsh = conn.get("ToSheet") or ""
                    if not fsh or not tsh:
                        continue
                    if fcell in ("BeginX", "BeginY"):
                        connects_map.setdefault(fsh, {})["begin"] = tsh
                    elif fcell in ("EndX", "EndY"):
                        connects_map.setdefault(fsh, {})["end"] = tsh

        # Traverse all shapes recursively, computing exact page coordinates
        parsed_shapes: list[dict[str, Any]] = []
        child_to_group_owner: dict[str, str] = {}
        visited_count = 0

        def _merge_master(sh_el: ET.Element, master_id: str | None) -> tuple[dict[str, tuple[str, str, str]], list[dict[str, Any]], dict[str, str], str]:
            m_cells: dict[str, tuple[str, str, str]] = {}
            m_geos: list[dict[str, Any]] = []
            m_user: dict[str, str] = {}
            m_name = ""
            if master_id and master_id in masters:
                m_info = masters[master_id]
                m_name = m_info["name"]
                ms_id = sh_el.get("MasterShape")
                target_m = m_info["shapes_by_id"].get(ms_id) if ms_id else m_info["root"]
                if target_m:
                    m_cells.update(target_m["cells"])
                    m_geos = list(target_m["geos"])
                    m_user.update(target_m["user"])
            own_cells = _extract_cells(sh_el)
            m_cells.update(own_cells)
            own_geos = _extract_geometries(sh_el)
            if own_geos:
                m_geos = own_geos
            m_user.update(_extract_user_dict(sh_el))
            return m_cells, m_geos, m_user, m_name

        def _shape_layer_names(sh_el: ET.Element) -> list[str]:
            names: list[str] = []
            for row in _extract_section_rows(sh_el, "LayerMem"):
                raw_mem = row["cells"].get("LayerMember", ("", "", ""))[0]
                for tok in re.split(r"[;,\s]+", raw_mem):
                    if tok and re.fullmatch(r"\d+", tok):
                        lname = ps_layers.get(int(tok))
                        if lname:
                            names.append(lname)
            return names

        def _extract_node(
            sh_el: ET.Element,
            parent_affine: tuple[float, float, float, float, float, float],
            inherited_master: str | None,
            parent_layers: list[str],
        ) -> dict[str, Any] | None:
            nonlocal visited_count
            if visited_count >= MAX_VSDX_SHAPES:
                return None
            visited_count += 1

            sid = sh_el.get("ID") or f"s_{visited_count}"
            stype = sh_el.get("Type") or "Shape"
            master_id = sh_el.get("Master") or inherited_master
            cells, geos, user_meta, master_name = _merge_master(sh_el, master_id)
            props = _extract_prop_dict(sh_el)
            own_layers = _shape_layer_names(sh_el) or list(parent_layers)
            text = _extract_shape_text(sh_el)

            pin_x = _safe_float(cells.get("PinX", ("0", "", ""))[0])
            pin_y = _safe_float(cells.get("PinY", ("0", "", ""))[0])
            w = _safe_float(cells.get("Width", ("0", "", ""))[0])
            h = _safe_float(cells.get("Height", ("0", "", ""))[0])
            loc_pin_x = _safe_float(cells.get("LocPinX", (str(w * 0.5), "", ""))[0], w * 0.5)
            loc_pin_y = _safe_float(cells.get("LocPinY", (str(h * 0.5), "", ""))[0], h * 0.5)
            angle = _safe_float(cells.get("Angle", ("0", "", ""))[0])
            flip_x = cells.get("FlipX", ("0", "", ""))[0] == "1"
            flip_y = cells.get("FlipY", ("0", "", ""))[0] == "1"

            local_aff = _shape_local_to_parent_affine(pin_x, pin_y, loc_pin_x, loc_pin_y, angle, flip_x, flip_y)
            world_aff = _affine_mul(parent_affine, local_aff)

            da_role = user_meta.get("da_role", "")
            obj_type = cells.get("ObjType", ("", "", ""))[0]
            has_1d = "BeginX" in cells and "EndX" in cells and "BeginY" in cells and "EndY" in cells
            is_connector = (
                da_role == "bus"
                or obj_type == "2"
                or has_1d
                or ("connector" in master_name.lower())
            )

            # Handle connectors
            if is_connector and stype != "Group":
                bx_l = _safe_float(cells.get("BeginX", ("0", "", ""))[0])
                by_l = _safe_float(cells.get("BeginY", ("0", "", ""))[0])
                ex_l = _safe_float(cells.get("EndX", ("0", "", ""))[0])
                ey_l = _safe_float(cells.get("EndY", ("0", "", ""))[0])
                b_world = _affine_apply(parent_affine, bx_l, by_l)
                e_world = _affine_apply(parent_affine, ex_l, ey_l)
                line_color = _resolve_visio_color(cells.get("LineColor", ("", "", ""))[0], color_table)
                return {
                    "id": sid,
                    "kind_type": "connector",
                    "da_role": da_role,
                    "name": sh_el.get("Name") or sh_el.get("NameU") or "",
                    "text": text,
                    "layers": own_layers,
                    "user": user_meta,
                    "props": props,
                    "begin_in": b_world,
                    "end_in": e_world,
                    "color": line_color,
                }

            # Handle Groups recursively
            children: list[dict[str, Any]] = []
            if stype == "Group":
                for ch in sh_el:
                    if _local_tag(ch) == "Shapes":
                        for sub in ch:
                            if _local_tag(sub) == "Shape":
                                sub_node = _extract_node(sub, world_aff, master_id, own_layers)
                                if sub_node is not None:
                                    children.append(sub_node)

            # Evaluate own 2D polygon in page inches
            geo_pts, _, geo_has_fill = _eval_geometry_points(geos, w, h)
            if len(geo_pts) >= 3:
                world_pts = [_affine_apply(world_aff, px, py) for px, py in geo_pts]
            elif abs(w) > 1e-4 and abs(h) > 1e-4:
                corners = [(0.0, 0.0), (w, 0.0), (w, h), (0.0, h)]
                world_pts = [_affine_apply(world_aff, px, py) for px, py in corners]
            else:
                world_pts = []

            if not world_pts and children:
                all_xs = [c["bbox_in"][0] for c in children if "bbox_in" in c] + [c["bbox_in"][2] for c in children if "bbox_in" in c]
                all_ys = [c["bbox_in"][1] for c in children if "bbox_in" in c] + [c["bbox_in"][3] for c in children if "bbox_in" in c]
                if all_xs and all_ys:
                    x0, x1 = min(all_xs), max(all_xs)
                    y0, y1 = min(all_ys), max(all_ys)
                    world_pts = [(x0, y0), (x1, y0), (x1, y1), (x0, y1)]

            if not world_pts:
                return None

            xs = [p[0] for p in world_pts]
            ys = [p[1] for p in world_pts]
            bbox_in = (min(xs), min(ys), max(xs), max(ys))
            fill_pat = cells.get("FillPattern", ("1", "", ""))[0]
            line_pat = cells.get("LinePattern", ("1", "", ""))[0]
            no_fill = (fill_pat == "0") or (bool(geos) and not geo_has_fill)
            no_line = (line_pat == "0")
            fill_color = _resolve_visio_color(cells.get("FillForegnd", ("", "", ""))[0], color_table)
            line_color = _resolve_visio_color(cells.get("LineColor", ("", "", ""))[0], color_table)

            return {
                "id": sid,
                "kind_type": "group" if stype == "Group" else "shape",
                "da_role": da_role,
                "name": sh_el.get("Name") or sh_el.get("NameU") or "",
                "master_name": master_name,
                "text": text,
                "layers": own_layers,
                "user": user_meta,
                "props": props,
                "world_pts_in": world_pts,
                "bbox_in": bbox_in,
                "angle_rad": angle,
                "flip_x": flip_x,
                "flip_y": flip_y,
                "no_fill": no_fill,
                "no_line": no_line,
                "fill_color": fill_color,
                "line_color": line_color,
                "children": children,
            }

        identity_aff = (1.0, 0.0, 0.0, 0.0, 1.0, 0.0)
        raw_top_nodes: list[dict[str, Any]] = []
        for ch in pc_root:
            if _local_tag(ch) == "Shapes":
                for sh_el in ch:
                    if _local_tag(sh_el) == "Shape":
                        node = _extract_node(sh_el, identity_aff, None, [])
                        if node is not None:
                            raw_top_nodes.append(node)

        # Flatten groups intelligently:
        # - Container group (2+ distinct non-overlapping visible 2D children) -> unwrap children
        # - Single labeled block group (1 main box + text/decorations) -> keep as 1 block, merge text
        def _flatten_nodes(nodes: list[dict[str, Any]]) -> None:
            for node in nodes:
                if node["kind_type"] == "connector":
                    parsed_shapes.append(node)
                    continue
                if node["kind_type"] != "group" or not node["children"] or node["da_role"]:
                    parsed_shapes.append(node)
                    continue
                child_conns = [c for c in node["children"] if c["kind_type"] == "connector"]
                child_2d = [c for c in node["children"] if c["kind_type"] != "connector"]
                # Count visible non-text-only children that are reasonably sized (>10% of group area)
                g_area = max(1e-6, (node["bbox_in"][2] - node["bbox_in"][0]) * (node["bbox_in"][3] - node["bbox_in"][1]))
                substantive = [
                    c for c in child_2d
                    if not (c["no_fill"] and c["no_line"])
                    and ((c["bbox_in"][2] - c["bbox_in"][0]) * (c["bbox_in"][3] - c["bbox_in"][1])) >= g_area * 0.06
                ]
                # Check if substantive children are mostly disjoint (container group) vs nested/overlapping
                disjoint_pairs = 0
                for i in range(len(substantive)):
                    for j in range(i + 1, len(substantive)):
                        if _bbox_overlap_ratio(substantive[i]["bbox_in"], substantive[j]["bbox_in"]) < 0.25:
                            disjoint_pairs += 1

                if len(substantive) >= 2 and disjoint_pairs >= 1:
                    # Unwrap container group
                    _flatten_nodes(node["children"])
                else:
                    # Single logical block group: merge child text & map child IDs to group ID
                    merged_texts = [node["text"]] if node["text"] else []
                    for c in child_2d:
                        child_to_group_owner[c["id"]] = node["id"]
                        if c.get("text"):
                            merged_texts.append(c["text"])
                    node["text"] = "\n".join(t for t in merged_texts if t)
                    # Inherit geometry/color from largest visible child if group itself has no fill/line
                    if substantive:
                        main_c = max(
                            substantive,
                            key=lambda c: (c["bbox_in"][2] - c["bbox_in"][0]) * (c["bbox_in"][3] - c["bbox_in"][1]),
                        )
                        if node["no_fill"] and not main_c["no_fill"]:
                            node["fill_color"] = main_c["fill_color"]
                            node["no_fill"] = False
                        if node["no_line"] and not main_c["no_line"]:
                            node["line_color"] = main_c["line_color"]
                            node["no_line"] = False
                        if len(main_c["world_pts_in"]) > len(node["world_pts_in"]):
                            node["world_pts_in"] = main_c["world_pts_in"]
                            node["bbox_in"] = main_c["bbox_in"]
                    parsed_shapes.append(node)
                    parsed_shapes.extend(child_conns)

        _flatten_nodes(raw_top_nodes)

        shapes_2d = [s for s in parsed_shapes if s["kind_type"] != "connector"]
        connectors = [s for s in parsed_shapes if s["kind_type"] == "connector"]

        # Separate explicit non-block round-trip roles
        non_block_roles = {"annotation", "halo", "internal_macro", "top_pin", "pad"}
        top_pin_shapes = [s for s in shapes_2d if s["da_role"] == "top_pin"]
        candidate_2d = [s for s in shapes_2d if s["da_role"] not in non_block_roles]

        # Identify Die candidates
        die_candidates: list[dict[str, Any]] = []
        die_name_re = re.compile(r"\b(die|chip|top|soc|outline|boundary|frame|floorplan)\b", re.I)

        for s in candidate_2d:
            bw = s["bbox_in"][2] - s["bbox_in"][0]
            bh = s["bbox_in"][3] - s["bbox_in"][1]
            if bw <= 1e-4 or bh <= 1e-4:
                continue
            area = bw * bh
            tol = max(bw, bh) * 0.02
            enclosed = sum(
                1 for other in candidate_2d
                if other["id"] != s["id"]
                and (other["bbox_in"][2] - other["bbox_in"][0]) * (other["bbox_in"][3] - other["bbox_in"][1]) < area * 0.92
                and _bbox_contains(s["bbox_in"], other["bbox_in"], tol)
            )
            layer_joined = " ".join(s["layers"]).lower()
            is_die_role = s["da_role"] == "die"
            name_match = bool(die_name_re.search(s["text"] or "") or die_name_re.search(s["name"] or "") or "die" in layer_joined)
            score = (1000 if is_die_role else 0) + enclosed * 20 + (40 if name_match else 0)
            if is_die_role or enclosed >= 1 or name_match:
                die_candidates.append({
                    "shape_id": s["id"],
                    "label": (s["text"].splitlines()[0] if s["text"] else s["name"] or f"Shape #{s['id']}")[:60],
                    "enclosed_count": enclosed,
                    "is_roundtrip_die": is_die_role,
                    "width_in": round(bw, 4),
                    "height_in": round(bh, 4),
                    "score": score,
                    "_shape": s,
                })

        die_candidates.sort(key=lambda d: (-d["score"], -(d["width_in"] * d["height_in"])))

        # Pick active Die shape
        die_shape: dict[str, Any] | None = None
        if req.die_shape_id == "none":
            die_shape = None
        elif req.die_shape_id and req.die_shape_id != "auto":
            die_shape = next((s for s in candidate_2d if s["id"] == req.die_shape_id), None)
        else:
            # Auto detect: explicit da_role=="die", OR largest enclosing shape covering >= 2 blocks (or 1 block + die name)
            for dc in die_candidates:
                if dc["is_roundtrip_die"] or dc["enclosed_count"] >= 2 or (dc["enclosed_count"] >= 1 and dc["score"] >= 60):
                    die_shape = dc["_shape"]
                    break

        # Compute reference Die bbox in Visio inches
        non_die_2d = [s for s in candidate_2d if die_shape is None or s["id"] != die_shape["id"]]
        if die_shape is not None:
            die_bbox_in = die_shape["bbox_in"]
        elif non_die_2d:
            x0 = min(s["bbox_in"][0] for s in non_die_2d)
            y0 = min(s["bbox_in"][1] for s in non_die_2d)
            x1 = max(s["bbox_in"][2] for s in non_die_2d)
            y1 = max(s["bbox_in"][3] for s in non_die_2d)
            pad = max(x1 - x0, y1 - y0) * 0.04
            die_bbox_in = (x0 - pad, y0 - pad, x1 + pad, y1 + pad)
        else:
            die_bbox_in = (0.0, 0.0, max(1.0, page["page_width_in"]), max(1.0, page["page_height_in"]))

        die_w_in = max(1e-4, die_bbox_in[2] - die_bbox_in[0])
        die_h_in = max(1e-4, die_bbox_in[3] - die_bbox_in[1])

        # Determine coordinate scale (um_per_in_x, um_per_in_y) and origin
        origin_x_in = die_bbox_in[0]
        origin_y_in = die_bbox_in[1]
        scale_source = "auto"
        scale_label = ""

        if req.target_die_width_um and req.target_die_height_um:
            um_per_in_x = req.target_die_width_um / die_w_in
            um_per_in_y = req.target_die_height_um / die_h_in
            scale_source = "target_die"
            scale_label = f"사용자 지정 Die ({req.target_die_width_um:.0f} × {req.target_die_height_um:.0f} µm)"
        elif req.target_die_width_um:
            um_per_in_x = req.target_die_width_um / die_w_in
            um_per_in_y = um_per_in_x
            scale_source = "target_die_width"
            scale_label = f"Die 폭 기준 ({req.target_die_width_um:.0f} µm · 1 mm = {um_per_in_x / MM_PER_INCH:.2f} µm)"
        elif req.target_die_height_um:
            um_per_in_y = req.target_die_height_um / die_h_in
            um_per_in_x = um_per_in_y
            scale_source = "target_die_height"
            scale_label = f"Die 높이 기준 ({req.target_die_height_um:.0f} µm · 1 mm = {um_per_in_y / MM_PER_INCH:.2f} µm)"
        elif req.scale_override_um_per_in:
            um_per_in_x = req.scale_override_um_per_in
            um_per_in_y = req.scale_override_um_per_in
            scale_source = "manual_scale"
            scale_label = f"수동 축척 (1 mm = {um_per_in_x / MM_PER_INCH:.2f} µm)"
        elif is_roundtrip and ps_user.get("da_um_per_in"):
            um_per_in_x = _safe_float(ps_user["da_um_per_in"], 254.0)
            um_per_in_y = um_per_in_x
            if die_shape is None and ps_user.get("da_origin_x_in") and ps_user.get("da_origin_y_in"):
                origin_x_in = _safe_float(ps_user["da_origin_x_in"], origin_x_in)
                origin_y_in = _safe_float(ps_user["da_origin_y_in"], origin_y_in)
            scale_source = "roundtrip"
            scale_label = f"Design Atlas Round-trip (1 mm = {um_per_in_x / MM_PER_INCH:.2f} µm)"
        else:
            # Check dimension hint inside Die text or page name
            hint = _detect_dimension_hint_um((die_shape["text"] if die_shape else "") + " " + page["name"])
            if hint:
                um_per_in_x = hint[0] / die_w_in
                um_per_in_y = hint[1] / die_h_in
                scale_source = "text_hint"
                scale_label = f"도면 치수 텍스트 감지 ({hint[0]:.0f} × {hint[1]:.0f} µm)"
            else:
                # Inspect drawing size in mm
                die_w_mm = die_w_in * MM_PER_INCH
                die_h_mm = die_h_in * MM_PER_INCH
                max_mm = max(die_w_mm, die_h_mm)
                if 0.5 <= max_mm <= 40.0 and page["drawing_unit"].upper() == "MM":
                    # Real silicon mm (1 mm = 1000 um)
                    um_per_in_x = 1000.0 * MM_PER_INCH
                    um_per_in_y = um_per_in_x
                    scale_source = "visio_mm"
                    scale_label = "Visio 실제 mm 인식 (1 mm = 1,000 µm)"
                elif 200.0 <= max_mm <= 100_000.0 and page["drawing_unit"].upper() == "MM" and page["drawing_scale_in"] != page["page_scale_in"]:
                    # Architectural 1 mm = 1 um
                    um_per_in_x = MM_PER_INCH
                    um_per_in_y = um_per_in_x
                    scale_source = "visio_um"
                    scale_label = "Visio 축척 인식 (1 mm = 1 µm)"
                else:
                    # Clean default: 1 mm on page = 10 um (e.g. 300 mm drawing = 3000 um Die)
                    um_per_in_x = 10.0 * MM_PER_INCH
                    um_per_in_y = um_per_in_x
                    scale_source = "default_10um_per_mm"
                    scale_label = "기본 축척 (1 mm = 10 µm · 아래에서 Die 크기 보정 가능)"

        snap = req.snap_grid_um

        def to_um(pt_in: tuple[float, float]) -> tuple[float, float]:
            return (
                _snap_val((pt_in[0] - origin_x_in) * um_per_in_x, snap),
                _snap_val((pt_in[1] - origin_y_in) * um_per_in_y, snap),
            )

        die_width_um = max(40.0, round(die_w_in * um_per_in_x, 2))
        die_height_um = max(40.0, round(die_h_in * um_per_in_y, 2))

        die_polygon_um: list[list[float]] | None = None
        if die_shape is not None:
            d_pts_um = [to_um(p) for p in die_shape["world_pts_in"]]
            d_pts_um = snap_near_rectilinear(d_pts_um, tol=max(1.0, min(die_width_um, die_height_um) * 0.004))
            if len(d_pts_um) >= 4 and not is_axis_aligned_rectangle(d_pts_um, tol=1.0):
                die_polygon_um = [[round(p[0], 2), round(p[1], 2)] for p in d_pts_um]
        if die_polygon_um is None and is_roundtrip and ps_user.get("da_die_polygon_json"):
            try:
                loaded_dp = json.loads(ps_user["da_die_polygon_json"])
                if isinstance(loaded_dp, list) and len(loaded_dp) >= 3:
                    die_polygon_um = [[round(float(p[0]), 2), round(float(p[1]), 2)] for p in loaded_dp]
            except Exception:
                pass

        # Convert candidate 2D shapes into TopSubblockEntry drafts
        ignore_layer_re = re.compile(r"(annot|legend|title|note|dim|halo|internal|grid|border|callout)", re.I)
        die_area_um2 = die_width_um * die_height_um
        used_inst_names: set[str] = set()
        shape_id_to_inst: dict[str, str] = {}
        if die_shape is not None:
            shape_id_to_inst[die_shape["id"]] = TOP_IO_INST

        subblocks_out: list[dict[str, Any]] = []
        block_bbox_um_by_inst: dict[str, tuple[float, float, float, float]] = {}

        for idx, s in enumerate(non_die_2d):
            um_pts = [to_um(p) for p in s["world_pts_in"]]
            wx0 = min(p[0] for p in um_pts)
            wy0 = min(p[1] for p in um_pts)
            wx1 = max(p[0] for p in um_pts)
            wy1 = max(p[1] for p in um_pts)
            ow = round(wx1 - wx0, 2)
            oh = round(wy1 - wy0, 2)
            if ow < 1.0 or oh < 1.0:
                continue

            u_meta = s["user"]
            p_meta = s["props"]
            is_rt_shape = u_meta.get("da_role") in ("subblock", "macro")

            # Determine inclusion / exclusion for non-block visual elements
            included = True
            exclude_reason = ""
            if not is_rt_shape:
                layer_str = " ".join(s["layers"])
                if ignore_layer_re.search(layer_str):
                    included = False
                    exclude_reason = f"주석/보조 레이어 ({layer_str})"
                elif s["no_fill"] and s["no_line"]:
                    included = False
                    exclude_reason = "텍스트 전용 상자"
                elif die_shape is not None:
                    # Check if center lies clearly outside Die boundary
                    cx = (wx0 + wx1) * 0.5
                    cy = (wy0 + wy1) * 0.5
                    tol_out = max(die_width_um, die_height_um) * 0.04
                    if cx < -tol_out or cx > die_width_um + tol_out or cy < -tol_out or cy > die_height_um + tol_out:
                        included = False
                        exclude_reason = "Die 영역 밖 도형"
                if included and (ow * oh) < die_area_um2 * 0.0015 and not s["text"]:
                    included = False
                    exclude_reason = "미세 장식 도형"

            # Name resolution
            parsed_label, parsed_note = _parse_block_label_text(s["text"], s["name"] or f"u_blk_{idx + 1}")
            raw_inst = (
                (p_meta.get("InstName") or "").strip()
                or (u_meta.get("da_inst_name") or "").strip()
                or parsed_label
            )
            if not raw_inst:
                raw_inst = f"u_blk_{idx + 1}"

            # Deduplicate inst_name cleanly
            inst_name = raw_inst
            if inst_name.lower() in used_inst_names:
                suffix = 2
                while f"{raw_inst}_{suffix}".lower() in used_inst_names:
                    suffix += 1
                inst_name = f"{raw_inst}_{suffix}"
                if included:
                    warnings.append(f"중복 블록 이름 '{raw_inst}'을(를) '{inst_name}'으로 자동 보정했습니다.")
            if included:
                used_inst_names.add(inst_name.lower())

            # Orient & local dimensions / polygon recovery
            base_orient = (p_meta.get("Orient") or u_meta.get("da_orient") or "N").strip().upper()
            if base_orient not in ("N", "S", "E", "W", "FN", "FS", "FE", "FW"):
                base_orient = "N"
            if is_rt_shape:
                orient: Orient = compose_orient_with_visio_xform(
                    base_orient,
                    s["angle_rad"],
                    s["flip_x"],
                    s["flip_y"],
                )
            else:
                orient = "N"

            loc_w, loc_h = oriented_size(ow, oh, orient) if orient in ("E", "W", "FE", "FW") else (ow, oh)
            loc_w = max(20.0, round(loc_w, 2))
            loc_h = max(20.0, round(loc_h, 2))

            # Recover rectilinear polygon if non-rectangular
            poly_tol = max(0.8, min(ow, oh) * 0.008)
            snapped_world = snap_near_rectilinear(um_pts, tol=poly_tol)
            local_poly: list[list[float]] | None = None
            if len(snapped_world) >= 6 and not is_axis_aligned_rectangle(snapped_world, tol=poly_tol):
                if is_rectilinear_polygon(snapped_world, tol=poly_tol * 1.5):
                    lpts = [
                        transform_world_to_local(px, py, loc_w, loc_h, orient, wx0, wy0)
                        for px, py in snapped_world
                    ]
                    local_poly = [
                        [round(max(0.0, min(loc_w, u)), 2), round(max(0.0, min(loc_h, v)), 2)]
                        for u, v in lpts
                    ]
                else:
                    warnings.append(f"'{inst_name}'은(는) 비직교 다각형이어서 외접 사각형({loc_w:.0f}×{loc_h:.0f} µm)으로 변환했습니다.")

            # Metadata restoration (round-trip) or sensible defaults (hand-drawn)
            raw_kind = (p_meta.get("Kind") or u_meta.get("da_kind") or "subblock").strip().lower()
            kind: Literal["subblock", "macro"] = "macro" if raw_kind in ("macro", "ip") else "subblock"
            raw_mode = (p_meta.get("Mode") or u_meta.get("da_mode") or "blackbox").strip().lower()
            mode: Literal["blackbox", "real_db"] = "real_db" if raw_mode == "real_db" else "blackbox"
            master = (p_meta.get("Master") or u_meta.get("da_master") or inst_name).strip() or inst_name
            color = _normalize_hex_color(
                u_meta.get("da_color") or s["line_color"] or s["fill_color"],
                TOP_SUBBLOCK_PALETTE[len(subblocks_out) % len(TOP_SUBBLOCK_PALETTE)],
            )
            # Avoid pure white/black as block accent color for hand-drawn shapes
            if not is_rt_shape and color in ("#ffffff", "#000000", "#f8fafc"):
                color = TOP_SUBBLOCK_PALETTE[len(subblocks_out) % len(TOP_SUBBLOCK_PALETTE)]

            halo_um = [0.0, 0.0, 0.0, 0.0]
            if u_meta.get("da_halo_um"):
                parts = [_safe_float(x, 0.0) for x in u_meta["da_halo_um"].split(",")]
                if len(parts) >= 4:
                    halo_um = [max(0.0, parts[i]) for i in range(4)]

            custom_pins: list[dict[str, Any]] = []
            if u_meta.get("da_custom_pins_json"):
                try:
                    loaded_cp = json.loads(u_meta["da_custom_pins_json"])
                    if isinstance(loaded_cp, list):
                        custom_pins = loaded_cp[:256]
                except Exception:
                    pass

            est_std = _safe_float(u_meta.get("da_est_std_area_um2"), 0.0)
            est_mac = _safe_float(u_meta.get("da_est_macro_area_um2"), 0.0)
            area_src_raw = (u_meta.get("da_area_source") or "manual").strip()
            area_source: Literal["manual", "fp_db", "area_db"] = (
                area_src_raw if area_src_raw in ("manual", "fp_db", "area_db") else "manual"
            )
            if not is_rt_shape and kind == "subblock" and est_std == 0.0 and est_mac == 0.0:
                box_a = polygon_area([(p[0], p[1]) for p in local_poly]) if local_poly else (loc_w * loc_h)
                est_std = round(box_a * 0.56, 1)
                est_mac = round(box_a * 0.14, 1)

            entry = {
                "id": u_meta.get("da_id") or inst_name,
                "inst_name": inst_name,
                "master": master,
                "kind": kind,
                "mode": mode,
                "llx": round(wx0, 2),
                "lly": round(wy0, 2),
                "width": loc_w,
                "height": loc_h,
                "orient": orient,
                "halo_um": halo_um,
                "core_margin_um": max(0.0, _safe_float(u_meta.get("da_core_margin_um"), 0.0)),
                "polygon": local_poly,
                "color": color,
                "locked": u_meta.get("da_locked") == "1",
                "bound_block_id": u_meta.get("da_bound_block_id") or None,
                "bound_block_name": u_meta.get("da_bound_block_name") or None,
                "bound_fp_version_id": u_meta.get("da_bound_fp_version_id") or None,
                "bound_fp_ver": u_meta.get("da_bound_fp_ver") or None,
                "bound_area_upload_id": u_meta.get("da_bound_area_upload_id") or None,
                "orig_db_width": _safe_float(u_meta.get("da_orig_db_width")) or None,
                "orig_db_height": _safe_float(u_meta.get("da_orig_db_height")) or None,
                "est_std_area_um2": est_std,
                "est_macro_area_um2": est_mac,
                "area_source": area_source,
                "target_util_pct": _safe_float(u_meta.get("da_target_util_pct")) or None,
                "custom_pins": custom_pins,
                "note": (p_meta.get("Note") or u_meta.get("da_note") or parsed_note or "")[:500],
                # Preview metadata fields (stripped before plan commit)
                "_visio_shape_id": s["id"],
                "_included": included,
                "_exclude_reason": exclude_reason,
                "_raw_text": (s["text"] or "")[:200],
                "_is_roundtrip": is_rt_shape,
                "_is_polygon": local_poly is not None,
            }
            subblocks_out.append(entry)
            if included:
                shape_id_to_inst[s["id"]] = inst_name
                block_bbox_um_by_inst[inst_name] = (wx0, wy0, wx1, wy1)

        # Map children of flattened single-block groups to their owner's inst_name
        for child_id, group_id in child_to_group_owner.items():
            if group_id in shape_id_to_inst:
                shape_id_to_inst[child_id] = shape_id_to_inst[group_id]

        # Extract TOP IO Pins
        top_pins_out: list[dict[str, Any]] = []
        for idx, ps_sh in enumerate(top_pin_shapes[:1000]):
            cx_in = (ps_sh["bbox_in"][0] + ps_sh["bbox_in"][2]) * 0.5
            cy_in = (ps_sh["bbox_in"][1] + ps_sh["bbox_in"][3]) * 0.5
            px, py = to_um((cx_in, cy_in))
            um = ps_sh["user"]
            top_pins_out.append({
                "name": um.get("da_pin_name") or ps_sh["text"] or f"PIN_{idx + 1}",
                "x": px,
                "y": py,
                "layer": um.get("da_pin_layer") or "M4",
                "side": um.get("da_pin_side") or _infer_side_from_bbox(px, py, (0.0, 0.0, die_width_um, die_height_um)),
                "direction": um.get("da_pin_direction") or "INOUT",
            })

        pads_out: list[dict[str, Any]] = []
        for pad_sh in (s for s in shapes_2d if s["da_role"] == "pad"):
            (llx, lly), (urx, ury) = to_um(pad_sh["bbox_in"][:2]), to_um(pad_sh["bbox_in"][2:])
            if urx > llx and ury > lly:
                name = pad_sh["user"].get("da_pad_name") or pad_sh["text"] or f"pad_{len(pads_out) + 1}"
                pads_out.append({
                    "id": f"pad_{pad_sh['id']}",
                    "name": name[:200],
                    "llx": llx,
                    "lly": lly,
                    "width": round(urx - llx, 2),
                    "height": round(ury - lly, 2),
                })

        # Extract Bus Links from 1-D connectors
        bus_links_out: list[dict[str, Any]] = []
        spatial_tol_um = max(25.0, min(die_width_um, die_height_um) * 0.06)

        def _match_endpoint_spatial(pt_um: tuple[float, float]) -> str | None:
            best_inst: str | None = None
            best_dist = spatial_tol_um
            for inst, bb in block_bbox_um_by_inst.items():
                d = _point_to_bbox_distance(pt_um[0], pt_um[1], bb)
                if d <= best_dist:
                    best_dist = d
                    best_inst = inst
            if best_inst is not None:
                return best_inst
            # Check Die boundary -> TOP_IO_INST
            d_die = min(
                abs(pt_um[0]),
                abs(die_width_um - pt_um[0]),
                abs(pt_um[1]),
                abs(die_height_um - pt_um[1]),
            )
            if d_die <= spatial_tol_um:
                return TOP_IO_INST
            return None

        unmatched_conn_count = 0
        for cidx, conn in enumerate(connectors):
            u_meta = conn["user"]
            p_meta = conn["props"]
            c_id = conn["id"]
            b_um = to_um(conn["begin_in"])
            e_um = to_um(conn["end_in"])
            glued = connects_map.get(c_id, {})

            src_inst: str | None = None
            dst_inst: str | None = None
            matched_by = "glued"

            if glued.get("begin") in shape_id_to_inst:
                src_inst = shape_id_to_inst[glued["begin"]]
            if glued.get("end") in shape_id_to_inst:
                dst_inst = shape_id_to_inst[glued["end"]]

            # Round-trip fallback if user did not detach endpoints
            if not src_inst and u_meta.get("da_src_inst") and (
                u_meta["da_src_inst"] == TOP_IO_INST or u_meta["da_src_inst"] in block_bbox_um_by_inst
            ):
                src_inst = u_meta["da_src_inst"]
                matched_by = "roundtrip"
            if not dst_inst and u_meta.get("da_dst_inst") and (
                u_meta["da_dst_inst"] == TOP_IO_INST or u_meta["da_dst_inst"] in block_bbox_um_by_inst
            ):
                dst_inst = u_meta["da_dst_inst"]
                matched_by = "roundtrip"

            # Spatial proximity fallback for unglued hand-drawn connectors
            if not src_inst:
                src_inst = _match_endpoint_spatial(b_um)
                matched_by = "spatial"
            if not dst_inst:
                dst_inst = _match_endpoint_spatial(e_um)
                matched_by = "spatial"

            if not src_inst or not dst_inst or src_inst == dst_inst:
                unmatched_conn_count += 1
                continue

            parsed_bname, parsed_proto, parsed_bw = _parse_bus_label_text(conn["text"])
            bus_name = (
                (p_meta.get("BusName") or "").strip()
                or parsed_bname
                or (u_meta.get("da_bus_name") or "").strip()
                or f"bus_{cidx + 1}"
            )
            raw_proto = (
                (p_meta.get("Protocol") or "").strip().upper()
                or (u_meta.get("da_protocol") or "").strip().upper()
                or (parsed_proto or _infer_protocol(bus_name))
            )
            protocol: TopBusProtocol = raw_proto if raw_proto in VALID_PROTOCOLS else "OTHER"
            raw_bw = p_meta.get("BitWidth") or (str(parsed_bw) if parsed_bw else "") or u_meta.get("da_bit_width") or "32"
            bit_width = max(1, min(200_000, int(_safe_float(raw_bw, 32.0))))

            src_side = u_meta.get("da_src_side") or (
                _infer_side_from_bbox(b_um[0], b_um[1], block_bbox_um_by_inst[src_inst])
                if src_inst in block_bbox_um_by_inst else None
            )
            dst_side = u_meta.get("da_dst_side") or (
                _infer_side_from_bbox(e_um[0], e_um[1], block_bbox_um_by_inst[dst_inst])
                if dst_inst in block_bbox_um_by_inst else None
            )
            src_local_xy = None
            dst_local_xy = None
            if u_meta.get("da_src_local_xy"):
                parts = [_safe_float(x) for x in u_meta["da_src_local_xy"].split(",")]
                if len(parts) >= 2:
                    src_local_xy = [parts[0], parts[1]]
            if u_meta.get("da_dst_local_xy"):
                parts = [_safe_float(x) for x in u_meta["da_dst_local_xy"].split(",")]
                if len(parts) >= 2:
                    dst_local_xy = [parts[0], parts[1]]

            raw_src = u_meta.get("da_source") or "manual"
            link_source: Literal["corporate", "manual", "csv"] = (
                raw_src if raw_src in ("corporate", "manual", "csv") else "manual"
            )

            bus_links_out.append({
                "id": u_meta.get("da_bus_id") or f"visio_bus_{c_id}",
                "bus_name": bus_name[:200],
                "protocol": protocol,
                "src_inst": src_inst,
                "dst_inst": dst_inst,
                "bit_width": bit_width,
                "src_local_xy": src_local_xy,
                "dst_local_xy": dst_local_xy,
                "src_side": src_side if src_side in ("L", "R", "B", "T") else None,
                "dst_side": dst_side if dst_side in ("L", "R", "B", "T") else None,
                "src_pins": [],
                "dst_pins": [],
                "source": link_source,
                "color": u_meta.get("da_color") or conn["color"],
                "note": (u_meta.get("da_note") or "")[:400],
                "_visio_shape_id": c_id,
                "_matched_by": matched_by,
            })

        if unmatched_conn_count > 0:
            warnings.append(f"블록에 연결되지 않은 선/커넥터 {unmatched_conn_count}건은 버스 목록에서 제외했습니다.")

        default_title = (
            ps_user.get("da_title")
            or re.sub(r"\.vsdx$", "", req.filename, flags=re.I)
            or page["name"]
            or "Visio Imported TOP Plan"
        )
        included_count = sum(1 for sb in subblocks_out if sb["_included"])
        excluded_count = len(subblocks_out) - included_count
        polygon_count = sum(1 for sb in subblocks_out if sb["_included"] and sb["_is_polygon"])

        return {
            "is_design_atlas_roundtrip": is_roundtrip,
            "pages": [
                {
                    "index": i,
                    "id": p["id"],
                    "name": p["name"],
                    "is_design_atlas": p["is_design_atlas"],
                    "shape_count": p["shape_count"],
                    "page_width_in": p["page_width_in"],
                    "page_height_in": p["page_height_in"],
                    "drawing_unit": p["drawing_unit"],
                }
                for i, p in enumerate(usable_pages)
            ],
            "selected_page_index": sel_idx,
            "scale_info": {
                "um_per_in_x": round(um_per_in_x, 4),
                "um_per_in_y": round(um_per_in_y, 4),
                "um_per_mm_x": round(um_per_in_x / MM_PER_INCH, 4),
                "um_per_mm_y": round(um_per_in_y / MM_PER_INCH, 4),
                "page_scale_in": page["page_scale_in"],
                "drawing_scale_in": page["drawing_scale_in"],
                "drawing_unit": page["drawing_unit"],
                "source": scale_source,
                "label": scale_label,
            },
            "die_candidates": [
                {
                    "shape_id": dc["shape_id"],
                    "label": dc["label"],
                    "enclosed_count": dc["enclosed_count"],
                    "is_roundtrip_die": dc["is_roundtrip_die"],
                    "width_in": dc["width_in"],
                    "height_in": dc["height_in"],
                }
                for dc in die_candidates[:20]
            ],
            "selected_die_shape_id": die_shape["id"] if die_shape is not None else None,
            "plan_meta": {
                "title": default_title[:200],
                "note": (ps_user.get("da_note") or f"Imported from Visio ({req.filename} / {page['name']})")[:2000],
                "die_width_um": die_width_um,
                "die_height_um": die_height_um,
                "die_polygon": die_polygon_um,
                "target_util_pct": max(10.0, min(98.0, _safe_float(ps_user.get("da_target_util_pct"), 70.0))),
                "base_fp_version_id": ps_user.get("da_base_fp_version_id") or None,
            },
            "subblocks": subblocks_out,
            "bus_links": bus_links_out,
            "top_pins": top_pins_out,
            "pads": pads_out,
            "warnings": warnings,
            "stats": {
                "total_shapes": len(parsed_shapes),
                "block_count": included_count,
                "excluded_count": excluded_count,
                "polygon_count": polygon_count,
                "bus_count": len(bus_links_out),
                "pin_count": len(top_pins_out),
            },
        }
