"""DEF component master classification, hard-macro builder, and PINS / REGIONS / BLOCKAGES / GROUPS parsers.

Std-cell streaming, density binning, and binary Cell/Name/Pin/PMK pack generation run in native Rust
(`scan_def_components_rs`); this module provides LEF master seeding, corporate classifier callbacks,
std-cell module region accumulators (`_FastModAcc`), hard-macro enrichment, and small header-section parsers.
"""
from __future__ import annotations

import re
from typing import Any, Literal

from .classifier import (
    CELL_KIND_STD,
    CELL_KIND_TO_CODE,
    CellClassification,
    DefaultCellClassifier,
    DefaultMacroClassifier,
    FloorplanCellClassifier,
    FloorplanMacroClassifier,
    MacroClassification,
    PMK_KIND_NONE,
    PMK_KIND_TO_CODE,
    infer_cell_kind_from_master,
    infer_clock_cell_from_master,
    infer_drive_class_from_master,
    infer_drive_value_from_master,
    infer_pmk_kind_from_master,
    infer_vt_class_from_master,
    sanitize_macro_attributes,
)
from .lef_parser import _COMMENT_B_RE, _SEQ_MASTER_RE
from .models import (
    MacroBox,
    Orient,
    PinMarker,
    RegionBox,
    VALID_ORIENTS,
    ensure_ccw,
    is_rect_polygon,
    simplify_polygon,
)

MODULE_TILE_GRID = 64  # 64x64 absolute area occupancy grid per std-cell hierarchy module
MODULE_TILE_COUNT = MODULE_TILE_GRID * MODULE_TILE_GRID
MAX_MOD_SAMPLES = 1200  # Keep 100% of cells for <= 1,200-cell modules; uniform reservoir for larger modules

_DEFAULT_OUT_PINS_B: frozenset[bytes] = frozenset(
    {b"Y", b"Z", b"ZN", b"Q", b"QN", b"O", b"OUT", b"CO", b"SO", b"SUM", b"YN", b"ZB", b"X", b"GCLK", b"ECK", b"OUTP", b"OUTN"}
)

_COMP_PLACE_B_RE = re.compile(rb"\+\s*(FIXED|PLACED|COVER)\s*\(\s*([+-]?\d+)\s+([+-]?\d+)\s*\)\s*(\S+)", re.IGNORECASE)
_HALO_B_RE = re.compile(rb"\+\s*HALO(?:\s+SOFT)?\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)", re.IGNORECASE)
_PT_B_RE = re.compile(rb"\(\s*([+-]?\d+|\*)\s+([+-]?\d+|\*)\s*\)")
_VALID_ORIENTS_B: dict[bytes, Orient] = {k.encode("ascii"): k for k in VALID_ORIENTS}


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
    """Immutable LEF pin-direction & sequential lookup for Rust MBIST NETS fanout solving."""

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


def _resolve_pmk_code(cres: CellClassification, master: str, lef_info: dict[str, Any] | None) -> int:
    pk = cres.pmk_kind if cres.pmk_kind is not None else infer_pmk_kind_from_master(master, lef_info)
    if not pk:
        return PMK_KIND_NONE
    return PMK_KIND_TO_CODE.get(pk, PMK_KIND_NONE)


_DRIVE_CLASS_FALLBACK_X10: dict[int, int] = {
    1: 6,   # sub1x (~0.6x)
    2: 18,  # d1_d3 (~1.8x)
    3: 55,  # d4_plus (~5.5x)
}


def _resolve_drive_code(cres: CellClassification, master: str) -> int:
    """Bit-pack std-cell drive metadata into one int:
    - bits 0..1: class code (1=sub1x, 2=d1_d3, 3=d4_plus)
    - bit 2 (4): is_d8_plus (>=8x ultra-high drive)
    - bit 3 (8): is_clock_cell (clock buffer/inverter/ICG)
    - bits 4.. : drive_x10 (round(drive_val * 10), clamped 1..480)
    """
    val = infer_drive_value_from_master(master)
    if cres.drive_class is not None:
        cls_code = _DRIVE_CLASS_TO_CODE.get(cres.drive_class, 0)
    elif val is not None:
        cls_code = 1 if val < 1.0 else (2 if val < 4.0 else 3)
    else:
        drv = infer_drive_class_from_master(master)
        cls_code = _DRIVE_CLASS_TO_CODE.get(drv, 0) if drv else 0
    is_clk = 8 if (cres.is_clock if cres.is_clock is not None else infer_clock_cell_from_master(master)) else 0
    if cls_code == 0:
        return is_clk
    is_d8 = 4 if (val is not None and val >= 8.0 and cls_code == 3) else 0
    if val is not None:
        x10 = max(1, min(480, int(round(val * 10.0))))
    else:
        x10 = _DRIVE_CLASS_FALLBACK_X10.get(cls_code, 18)
    return cls_code | is_d8 | is_clk | (x10 << 4)


def _build_mbist_master_index(
    lef_macros: dict[str, dict[str, Any]],
    master_seed: dict[bytes, tuple[float, float, float, int, int, int, int, int] | MacroClassification | Literal[False]],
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

    clean_master_codes: dict[str, int] = {}
    for master, mb, out_set, in_set, is_seq, has_bracket in parsed_std:
        seq_bit = 1 if is_seq else 0
        pid = clean_macro_pids[master]
        if out_set is None:
            mcode = seq_bit if default_in_univ else (2 | seq_bit)
        elif not has_bracket and in_set is not None and (out_set <= univ_out_upper) and univ_out_upper.isdisjoint(in_set):
            mcode = seq_bit
        else:
            mcode = ((pid + 1) << 1) | seq_bit
        clean_master_codes[master] = mcode
        seed_val = master_seed.get(mb)
        if isinstance(seed_val, tuple):
            master_seed[mb] = (
                seed_val[0],
                seed_val[1],
                seed_val[2],
                mcode,
                seed_val[4],
                seed_val[5],
                seed_val[6],
                seed_val[7],
            )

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
) -> dict[bytes, tuple[float, float, float, int, int, int, int, int] | MacroClassification | Literal[False]]:
    """Pre-classify all LEF masters once into std-cell tuple, `MacroClassification`, or `False` (ignored)."""
    seed: dict[bytes, tuple[float, float, float, int, int, int, int, int] | MacroClassification | Literal[False]] = {}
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
                    _resolve_pmk_code(cres, master, info),
                )
    return seed


def _parse_macro_components_block(
    block: bytes,
    *,
    master_cache: dict[bytes, tuple[float, float, float, int, int, int, int, int] | MacroClassification | Literal[False]],
    lef_macros: dict[str, dict[str, Any]],
    classifier: FloorplanMacroClassifier | None,
    default_classifier: DefaultMacroClassifier,
    scope_kind: str,
    exact_macro_b_set: set[bytes],
    has_exact_macros: bool,
    bist_b_lookup: dict[bytes, tuple[str, str | None]],
    has_bist: bool,
    dbu: float,
    sep_b: bytes,
    macros_out: list[MacroBox],
) -> None:
    """Build `MacroBox` records (including corporate `enrich_macro_instance`) from Rust-filtered macro statements."""
    if b"#" in block:
        block = _COMMENT_B_RE.sub(b"", block)

    sep_str = sep_b.decode("ascii")
    for st in block.split(b";"):
        if len(macros_out) >= 4000:
            break
        st_s = st.lstrip()
        if len(st_s) < 5 or st_s[0] != 45 or st_s[1] > 32:
            continue
        head = st_s[2:].split(None, 2)
        if len(head) < 3:
            continue
        raw_inst_b, master_b, rest_b = head[0], head[1], head[2]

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
            else:
                info = False
            master_cache[master_b] = info

        clean_inst_cached: bytes | None = None
        bist_entry = None
        if has_bist:
            bist_entry = bist_b_lookup.get(raw_inst_b)
            if bist_entry is None and b"\\" in raw_inst_b:
                clean_inst_cached = raw_inst_b.replace(b"\\", b"")
                bist_entry = bist_b_lookup.get(clean_inst_cached)

        exact_hit = False
        if has_exact_macros:
            exact_hit = raw_inst_b in exact_macro_b_set
            if not exact_hit and b"\\" in raw_inst_b:
                if clean_inst_cached is None:
                    clean_inst_cached = raw_inst_b.replace(b"\\", b"")
                exact_hit = clean_inst_cached in exact_macro_b_set

        if not (isinstance(info, MacroClassification) or (bist_entry is not None) or exact_hit):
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
            raw_m_s = master_b.decode("utf-8", "replace")
            linfo_fb = lef_macros.get(master_str) or lef_macros.get(raw_m_s)
            fb_poly = linfo_fb.get("polygon") if linfo_fb else None
            base_cls = MacroClassification(
                is_hard_macro=True,
                kind="sram" if bist_entry is not None else "macro",
                width_um=float(linfo_fb["width"]) if (linfo_fb and linfo_fb.get("width")) else None,
                height_um=float(linfo_fb["height"]) if (linfo_fb and linfo_fb.get("height")) else None,
                polygon=tuple(fb_poly) if fb_poly else None,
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
