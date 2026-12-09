"""DEF COMPONENTS / PINS / REGIONS / BLOCKAGES / GROUPS byte-stream & fork-parallel parsers.

Split out of `def_lef_parser.py` to isolate high-throughput component classification,
flat-grid density binning, and fork worker state (`_FORK_CTX`).
"""
from __future__ import annotations

from array import array
from pathlib import Path
import re
import sys
from typing import Any, Literal

from .cell_pack import (
    CHUNK_GRID_SIZE,
    MAX_NODE_DEPTH,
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
from .def_cell_pack_collector import (
    MAX_MOD_SAMPLES,
    MODULE_TILE_COUNT,
    MODULE_TILE_GRID,
    _CellNameCollector,
    _CellPackCollector,
    _FastModAcc,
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
    oriented_size,
    simplify_polygon,
)

COMP_BLOCK_BYTES = 8 * 1024 * 1024  # 8 MiB semicolon-aligned component blocks

_DEFAULT_OUT_PINS_B: frozenset[bytes] = frozenset(
    {b"Y", b"Z", b"ZN", b"Q", b"QN", b"O", b"OUT", b"CO", b"SO", b"SUM", b"YN", b"ZB", b"X", b"GCLK", b"ECK", b"OUTP", b"OUTN"}
)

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

if sys.hash_info.width >= 64:
    _inst_hash = hash
else:
    import hashlib as _hashlib

    def _inst_hash(b: bytes) -> int:  # type: ignore[misc]
        return int.from_bytes(_hashlib.blake2b(b, digest_size=8).digest(), "little", signed=True)

_COMP_PLACE_B_RE = re.compile(rb"\+\s*(FIXED|PLACED|COVER)\s*\(\s*([+-]?\d+)\s+([+-]?\d+)\s*\)\s*(\S+)", re.IGNORECASE)
_HALO_B_RE = re.compile(rb"\+\s*HALO(?:\s+SOFT)?\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)", re.IGNORECASE)
_PT_B_RE = re.compile(rb"\(\s*([+-]?\d+|\*)\s+([+-]?\d+|\*)\s*\)")
_VALID_ORIENTS_B: dict[bytes, Orient] = {k.encode("ascii"): k for k in VALID_ORIENTS}


def _parse_orient_code_b(ob: bytes) -> int:
    """Fast 0-alloc byte parser for DEF orientation -> 3-bit code (0=N,1=S,2=E,3=W,4=FN,5=FS,6=FE,7=FW)."""
    if not ob:
        return 0
    c0 = ob[0]
    if c0 in (78, 110):  # N/n
        return 0
    if c0 in (83, 115):  # S/s
        return 1
    if c0 in (69, 101):  # E/e
        return 2
    if c0 in (87, 119):  # W/w
        return 3
    if c0 in (70, 102) and len(ob) >= 2:  # F/f
        c1 = ob[1]
        if c1 in (78, 110):
            return 4
        if c1 in (83, 115):
            return 5
        if c1 in (69, 101):
            return 6
        if c1 in (87, 119):
            return 7
    return 0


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
            orient_code = 0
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
                            orient_code = _parse_orient_code_b(ob)
                            orient_rot = orient_code in (2, 3, 6, 7)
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
                        orient_code = _parse_orient_code_b(tail)
                        orient_rot = orient_code in (2, 3, 6, 7)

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
                if cell_pack_collector.collect_pins:
                    lmid = cell_pack_collector.get_local_master_idx(master_b)
                    cell_pack_collector.add_cell(cp_node_b, cx, cy, x_q, y_q, sid, c_area, c_kind, lmid, orient_code)
                else:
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
    include_pin_pack: bool = bool(ctx.get("include_pin_pack"))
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
    cp_collector = _CellPackCollector(collect_pins=include_pin_pack) if include_cell_pack else None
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


def _gz_components_queue_worker(task_q: Any, out_q: Any) -> None:
    """Persistent fork worker consuming `.def.gz` semicolon-aligned `COMPONENTS` blocks from `task_q`."""
    try:
        ctx = _FORK_CTX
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
        include_pin_pack: bool = bool(ctx.get("include_pin_pack"))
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
        cp_collector = _CellPackCollector(collect_pins=include_pin_pack) if include_cell_pack else None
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

        while True:
            block = task_q.get()
            if block is None:
                break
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

        out_q.put(
            (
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
        )
    except BaseException as exc:
        out_q.put(exc)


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
