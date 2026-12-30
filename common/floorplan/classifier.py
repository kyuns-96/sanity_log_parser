"""Abstract Hard Macro & Std-cell classifiers and corporate instance-attribute contracts (VWP local only).

Why these abstractions exist:
- Generic DEF/LEF heuristics MUST NEVER match regexes against full `inst_name` hierarchy paths
  (e.g. standard cells under `u_sram_ctrl/u_arb/U1234` would cause hundreds of thousands of false positives).
- Company-specific master naming, non-standard LEF classes, physical-only / filler / decap / tap /
  endcap / spare cell libraries, and internal instance attributes are known only inside the corporate
  VWP environment.
- Internal VWP AI implements subclasses of `FloorplanMacroClassifier` and `FloorplanCellClassifier`
  under `vwp/integration/company_floorplan/` and wires:
    - `vwp/integration/corporate_floorplan.py:create_macro_classifier()`
    - `vwp/integration/corporate_floorplan.py:create_cell_classifier()`
  without modifying any protected common parser code.
"""
from __future__ import annotations

from abc import ABC, abstractmethod
from dataclasses import dataclass, field
from pathlib import Path
import re
from typing import Any, Literal

MacroKind = Literal["sram", "subblock", "macro"]
VtClass = Literal["lvt", "rvt", "hvt", "slvt", "lvt_llp", "rvt_llp", "hvt_llp", "slvt_llp", "other"]
CellKind = Literal["std", "ff", "lat"]
CELL_KIND_STD = 0
CELL_KIND_FF = 1
CELL_KIND_LAT = 2
CELL_KIND_TO_CODE: dict[str, int] = {"std": CELL_KIND_STD, "ff": CELL_KIND_FF, "lat": CELL_KIND_LAT}
CELL_KIND_FROM_CODE: tuple[CellKind, ...] = ("std", "ff", "lat")
PmkKind = Literal["ls", "els", "iso", "aon", "ret", "psw", "other"]
PMK_KIND_NONE = 0
PMK_KIND_LS = 1
PMK_KIND_ELS = 2
PMK_KIND_ISO = 3
PMK_KIND_AON = 4
PMK_KIND_RET = 5
PMK_KIND_PSW = 6
PMK_KIND_OTHER = 7
PMK_KIND_ORDER: tuple[PmkKind, ...] = ("ls", "els", "iso", "aon", "ret", "psw", "other")
PMK_KIND_TO_CODE: dict[str, int] = {
    "ls": PMK_KIND_LS,
    "els": PMK_KIND_ELS,
    "iso": PMK_KIND_ISO,
    "aon": PMK_KIND_AON,
    "ret": PMK_KIND_RET,
    "psw": PMK_KIND_PSW,
    "other": PMK_KIND_OTHER,
}
PMK_KIND_FROM_CODE: tuple[str, ...] = ("", "ls", "els", "iso", "aon", "ret", "psw", "other")
DriveClass = Literal["sub1x", "d1_d3", "d4_plus", "other"]
CellCategory = Literal[
    "std_cell",
    "filler",
    "decap",
    "tap",
    "endcap",
    "antenna",
    "tie",
    "spare",
    "physical_only",
    "other",
]

# Master-name-only fallback patterns (NEVER applied to `inst_name` hierarchy paths!)
_SRAM_MASTER_RE = re.compile(r"(?:sram|rf_|regfile|rom_|ram_|mem_|spsram|dpsram|2prf|1prf|tcam|cam_)", re.IGNORECASE)
_HARD_IP_MASTER_RE = re.compile(r"(?:pll|phy|serdes|pcie|usb|mipi|ddr|adc|dac|ldo|bandgap|efuse|otp|tsensor|osc|analog|pmu_ip)", re.IGNORECASE)
_STD_EXCLUDE_MASTER_RE = re.compile(r"(?:^(?:fill|decap|welltap|tap_|endcap|bound|tie|ant_|spare)|_(?:fill|decap|tap|endcap)\b)", re.IGNORECASE)

# Conservative built-in physical-only cell master patterns (overridable by corporate FloorplanCellClassifier)
_FILLER_MASTER_RE = re.compile(r"(?:^(?:fill|filler|fcap|gfill|gfiller|sgfill)|_(?:fill|filler)(?:[_0-9]|$))", re.IGNORECASE)
_DECAP_MASTER_RE = re.compile(r"(?:^(?:dcap|decap|gdcap|gdecap)|_(?:dcap|decap)(?:[_0-9]|$))", re.IGNORECASE)
_TAP_MASTER_RE = re.compile(r"(?:^(?:tapcell|welltap|tap_|wtap)|_(?:welltap|tapcell)(?:[_0-9]|$))", re.IGNORECASE)
_ENDCAP_MASTER_RE = re.compile(r"(?:^(?:endcap|ecap|bound|boundary|bndry)|_(?:endcap|boundary)(?:[_0-9]|$))", re.IGNORECASE)
_ANTENNA_MASTER_RE = re.compile(r"(?:^(?:ant_|antenna|diode_ant)|_ant(?:enna)?(?:[_0-9]|$))", re.IGNORECASE)

# Standard foundry/EDA master-name VT patterns (ONLY matched on unique master names, NEVER on inst_name paths!)
_VT_SLVT_RE = re.compile(
    r"(?:^|[^A-Za-z]|(?:PD|OD|BWP|CNOD|LP|LL|HD|HS|HP|SC|LN|SF))(?:SS?LVT|S?ULVT|ELVT)(?:$|[^A-Za-z]|(?:LLP?|LP)(?:$|[^A-Za-z]))",
    re.IGNORECASE,
)
_VT_LVT_RE = re.compile(
    r"(?:^|[^A-Za-z]|(?:PD|OD|BWP|CNOD|LP|LL|HD|HS|HP|SC|LN|SF))LVT(?:$|[^A-Za-z]|(?:LLP?|LP)(?:$|[^A-Za-z]))",
    re.IGNORECASE,
)
_VT_RVT_RE = re.compile(
    r"(?:^|[^A-Za-z]|(?:PD|OD|BWP|CNOD|LP|LL|HD|HS|HP|SC|LN|SF))(?:RVT|SVT|NVT)(?:$|[^A-Za-z]|(?:LLP?|LP)(?:$|[^A-Za-z]))",
    re.IGNORECASE,
)
_VT_HVT_RE = re.compile(
    r"(?:^|[^A-Za-z]|(?:PD|OD|BWP|CNOD|LP|LL|HD|HS|HP|SC|LN|SF))(?:U?S?HVT)(?:$|[^A-Za-z]|(?:LLP?|LP)(?:$|[^A-Za-z]))",
    re.IGNORECASE,
)
# Compact ARM Artisan / Samsung / ASAP7 trailing VT tokens (e.g. _A9TL, _A9TR, _A9TH, _CSC28L, _C30R, _75t_L)
_VT_COMPACT_SUFFIX_RE = re.compile(
    r"(?:_A\d+(?:P\d+)?T|_C(?:SC)?\d+|_\d+T_)(SL|UL|L|R|H)(?:$|[_0-9])",
    re.IGNORECASE,
)
# Low-Leakage-Power / long-channel LLP variant markers (avoids matching process prefixes like LN04LPP_ or LP_)
_VT_LLP_RE = re.compile(
    r"(?:(?:^|[^A-Za-z])LLP(?:$|[^A-Za-z])|(?:SS?LVT|S?ULVT|ELVT|LVT|RVT|SVT|NVT|U?S?HVT)[_-]?LLP?(?:$|[^A-Za-z]))",
    re.IGNORECASE,
)

# Master-name-only FF / Latch / ICG fallback patterns (NEVER applied to `inst_name` hierarchy paths!)
_ICG_MASTER_RE = re.compile(
    r"(?:^|[_\W])(?:(?:pre)?icg|clkgate|clk_?gate|cklnq|cklh|ckg|lcb|cglp|cgln|tlatntsca|tlatsca|latch_?cg)(?:$|[_0-9A-Za-z])",
    re.IGNORECASE,
)
_CLK_CELL_MASTER_RE = re.compile(
    r"(?:^|[_\W])(?:ckbd|cknd|ckbuf|ckinv|clkbuf|clkinv|clk_?buf|clk_?inv|dcck|ckmux|ckxor|ckan|ckor|ckbuf|cbu|cinv|ckd)(?:$|[_0-9A-Za-z])",
    re.IGNORECASE,
)
_LAT_MASTER_RE = re.compile(
    r"(?:^|[_\W])(?:s?e?dl[hlns](?:[a-z0-9_]|$)|dlatch|tlat|latch|lat[a-z0-9]*q|lh[a-z0-9]*q|ln[a-z0-9]*q|ld[a-z0-9]*q|mb\d*[a-z0-9]*lat)",
    re.IGNORECASE,
)
_FF_MASTER_RE = re.compile(
    r"(?:^|[_\W])(?:s?e?dff|s?e?df[a-z0-9]*q|s?df[rsxb][a-z0-9]*p|fdf[a-z0-9]*q|fdf[rsnp]|fsd[npq][a-z0-9]*|mb\d*[a-z0-9]*s?dff|mb\d*[a-z0-9]*df[a-z0-9]*q|d?flop|msff|sdfr|dfr|dfs|sdfs|ff_)",
    re.IGNORECASE,
)

# Conservative vendor-neutral PMK (Power Management Kit) master-name fallback patterns.
# Company-specific PDK naming MUST be implemented inside `FloorplanCellClassifier.classify_cell_master(..., pmk_kind=...)`.
_PMK_ELS_MASTER_RE = re.compile(
    r"(?:^|[_\W])(?:els(?:[0-9]|[_A-Z]|$)|iso_?ls|ls_?iso|lvl_?sh(?:f|if)t?_?en|en_?lvl_?sh|level_?shift(?:er)?_?en)",
    re.IGNORECASE,
)
_PMK_LS_MASTER_RE = re.compile(
    r"(?:^|[_\W])(?:lvl_?sh(?:f|if)t?|level_?shift(?:er)?|ls_?(?:h2l|l2h|hl|lh)|lsh(?:f|if)t|shft_?(?:h2l|l2h))(?:$|[_0-9A-Za-z])",
    re.IGNORECASE,
)
_PMK_ISO_MASTER_RE = re.compile(
    r"(?:^|[_\W])(?:isol(?:ation)?|iso_?(?:cell|hi|lo|high|low|clamp|and|or|buf|inv)|isocel|clamp_?(?:hi|lo|cell|0|1))(?:$|[_0-9A-Za-z])",
    re.IGNORECASE,
)
_PMK_AON_MASTER_RE = re.compile(
    r"(?:^|[_\W])(?:aon_?(?:buf|inv|cell|dly|mux|gate|tie)|always_?on|aobuf|aoinv|ao_?(?:buf|inv))(?:$|[_0-9A-Za-z])",
    re.IGNORECASE,
)
_PMK_RET_MASTER_RE = re.compile(
    r"(?:^|[_\W])(?:ret_?(?:dff|ff|lat|flop|reg)|rdff|rff_?ret|srpg|balloon_?(?:ff|lat)|retention)(?:$|[_0-9A-Za-z])",
    re.IGNORECASE,
)
_PMK_PSW_MASTER_RE = re.compile(
    r"(?:^|[_\W])(?:psw|power_?sw(?:itch)?|pwr_?sw|hdr_?sw|ftr_?sw|head(?:er)?_?sw|foot(?:er)?_?sw|mtcmos|pg_?sw)(?:$|[_0-9A-Za-z])",
    re.IGNORECASE,
)


def infer_pmk_kind_from_master(master: str, lef_info: dict[str, Any] | None = None) -> PmkKind | None:
    """Conservative vendor-neutral fallback to infer PMK cell kind from a unique master name.

    Returns one of `'ls'`, `'els'`, `'iso'`, `'aon'`, `'ret'`, `'psw'`, `'other'`, or `None` for normal std cells.
    Always overridable per-master via `FloorplanCellClassifier.classify_cell_master(..., pmk_kind=...)`.
    """
    _ = lef_info
    m_str = master or ""
    if not m_str:
        return None
    if _PMK_ELS_MASTER_RE.search(m_str):
        return "els"
    if _PMK_LS_MASTER_RE.search(m_str):
        return "ls"
    if _PMK_ISO_MASTER_RE.search(m_str):
        return "iso"
    if _PMK_AON_MASTER_RE.search(m_str):
        return "aon"
    if _PMK_RET_MASTER_RE.search(m_str):
        return "ret"
    if _PMK_PSW_MASTER_RE.search(m_str):
        return "psw"
    return None


def infer_cell_kind_from_master(master: str, lef_info: dict[str, Any] | None = None) -> CellKind:
    """Classify a unique std-cell master into `'ff'` (Flip-Flop), `'lat'` (Latch), or `'std'` (regular cell).

    Priority:
    1. Explicit `cell_kind` already derived from LEF PIN structure (`parse_lef_macros`).
       - Edge-triggered FF (incl. multi-bit FF): clock pin + data/Q pins, excluding ICG clock-gating cells.
       - Level-sensitive Latch (`lat`): gate/enable pin + data + Q pins without edge clock pin, or latch master.
       - Regular std-cell (`std`): combinational, buffer, inverter, clock buffer/inv, ICG, mux, etc.
    2. Master-name-only regex fallback (NEVER run against `inst_name` hierarchy paths).
    """
    m_str = master or ""
    if _ICG_MASTER_RE.search(m_str):
        return "std"
    if lef_info:
        lef_kind = lef_info.get("cell_kind")
        if lef_kind in ("ff", "lat"):
            # Guard against latch-like master whose gate pin was tagged USE CLOCK in LEF
            if lef_kind == "ff" and _LAT_MASTER_RE.search(m_str) and not _FF_MASTER_RE.search(m_str):
                return "lat"
            return lef_kind
        if lef_info.get("has_pins"):
            # LEF had full signal PIN definitions and neither FF nor Latch signature matched
            return "std"
    if not m_str:
        return "std"
    if _LAT_MASTER_RE.search(m_str) and not _FF_MASTER_RE.search(m_str):
        return "lat"
    if _FF_MASTER_RE.search(m_str):
        return "ff"
    return "std"


def infer_vt_class_from_master(master: str) -> VtClass | None:
    """Infer std-cell threshold-voltage family (incl. `_llp` variants) from a unique master name.

    Overridable per-master via `FloorplanCellClassifier.classify_cell_master(..., vt_class=...)`.
    """
    if not master:
        return None
    base: Literal["slvt", "lvt", "rvt", "hvt"] | None = None
    if _VT_SLVT_RE.search(master):
        base = "slvt"
    elif _VT_LVT_RE.search(master):
        base = "lvt"
    elif _VT_RVT_RE.search(master):
        base = "rvt"
    elif _VT_HVT_RE.search(master):
        base = "hvt"
    else:
        m = _VT_COMPACT_SUFFIX_RE.search(master)
        if m:
            tok = m.group(1).upper()
            if tok in ("SL", "UL"):
                base = "slvt"
            elif tok == "L":
                base = "lvt"
            elif tok == "R":
                base = "rvt"
            elif tok == "H":
                base = "hvt"
    if base is None:
        return None
    if _VT_LLP_RE.search(master):
        return f"{base}_llp"  # type: ignore[return-value]
    return base


# Standard foundry/EDA master-name Drive Strength patterns (ONLY matched on unique master names, NEVER on inst_name!)
# Priority 1: delimiter-bounded explicit drive tokens (e.g. `_X0P5_`, `_X1B_`, `_X4M_`, `_D0P7_`, `_D8_`, `_X05`)
_DRV_DELIM_RE = re.compile(
    r"(?:^|[_.\-])[DX](0?[Pp]\d+|\d+(?:[Pp]\d+)?)[ABMN]?(?=$|[_.\-])",
    re.IGNORECASE,
)
# Priority 2: compact foundry D-drive tokens (e.g. `INVD0P5BWP...`, `ND2D1BWP...`, `CKND16BWP...`, `SDFQD4_LVT`)
# Matches trailing `D<val>` before foundry/VT/delimiter boundaries while skipping bare gate names like `ND2`, `AND2`, `NAND4`.
_DRV_COMPACT_D_RE = re.compile(
    r"(?<=[A-Za-z0-9])D(0?[Pp]\d+|\d+(?:[Pp]\d+)?)(?=(?:BWP|CPD|CNOD|TSMC|SS?LVT|S?ULVT|ELVT|LVT|RVT|SVT|NVT|U?S?HVT|LL|LP|HD|HS|HP|SC|LN|SF|[_.\-]|$))",
    re.IGNORECASE,
)
_BARE_NAND_AND_GATE_RE = re.compile(r"^(?:(?:A?N)?D|NAND|AND)$", re.IGNORECASE)
# Priority 3: compact X-drive tokens (e.g. `INVX0P5`, `NAND2X4`, `INVx0p5_ASAP7`, `NAND2xp67_ASAP7`, `MUX4X2_LVT`)
_DRV_COMPACT_X_RE = re.compile(
    r"(?<=[A-Za-z0-9])X(0?[Pp]\d+|\d+(?:[Pp]\d+)?)[ABMN]?(?=$|[_.\-]|(?:SS?LVT|S?ULVT|ELVT|LVT|RVT|SVT|NVT|U?S?HVT|ASAP|BWP|CPD|CNOD))",
    re.IGNORECASE,
)
_ARRAY_DIM_PREFIX_RE = re.compile(r"(?:^|[_.\-])\d+$")


def _parse_drive_strength_token(raw_val: str) -> float | None:
    """Convert foundry drive token (`0P5`, `P67`, `05`, `0`, `1P5`, `4`, `16`) to numeric drive multiplier."""
    s = raw_val.strip().upper()
    if not s:
        return None
    if "P" in s:
        parts = s.split("P", 1)
        int_part = parts[0] or "0"
        frac_part = parts[1]
        if not int_part.isdigit() or not frac_part.isdigit():
            return None
        val = float(f"{int_part}.{frac_part}")
    elif s.isdigit():
        if s == "0":
            # TSMC `D0` denotes sub-1x minimum drive (0.5x)
            return 0.5
        if len(s) >= 2 and s[0] == "0":
            # Compact sub-1x integer encoding: `05` -> 0.5, `07` -> 0.7, `075` -> 0.75
            val = float(f"0.{s[1:]}")
        else:
            val = float(int(s))
    else:
        return None
    if val <= 0.0 or val > 48.0:
        return None
    return val


def _drive_value_to_class(val: float) -> DriveClass:
    if val < 1.0:
        return "sub1x"
    if val < 4.0:
        return "d1_d3"
    return "d4_plus"


def infer_clock_cell_from_master(master: str) -> bool:
    """Return True if a unique std-cell master name looks like a clock buffer/inverter/ICG/clock gate.

    Matched ONLY on unique master names (never on `inst_name` paths) and used solely to build
    coarse anonymized logic-only Drive Strength grids (`logic_d4_plus`, `logic_d8_plus`).
    """
    if not master:
        return False
    return bool(_ICG_MASTER_RE.search(master) or _CLK_CELL_MASTER_RE.search(master))


def infer_drive_value_from_master(master: str) -> float | None:
    """Infer numeric std-cell drive strength multiplier (e.g. 0.5, 1.0, 4.0, 8.0, 16.0) from a unique master name."""
    if not master:
        return None
    for m in _DRV_DELIM_RE.finditer(master):
        val = _parse_drive_strength_token(m.group(1))
        if val is not None:
            return val

    # Scan compact `D<val>` matches from right to left so e.g. `ND2D1BWP` picks `D1`, not `ND2`.
    d_matches = list(_DRV_COMPACT_D_RE.finditer(master))
    for m in reversed(d_matches):
        prefix = master[: m.start() + 1]
        # Reject bare `ND2`/`AND2`/`NAND4` gate-input digits when not followed by a real drive token
        prefix_tok = re.split(r"[_.\-]", prefix)[-1]
        if _BARE_NAND_AND_GATE_RE.match(prefix_tok):
            continue
        val = _parse_drive_strength_token(m.group(1))
        if val is not None:
            return val

    # Scan compact `X<val>` matches from right to left so e.g. `MUX4X2_LVT` picks `X2`, not `MUX4`.
    x_matches = list(_DRV_COMPACT_X_RE.finditer(master))
    for m in reversed(x_matches):
        prefix = master[: m.start()]
        prefix_tok = re.split(r"[_.\-]", prefix)[-1].upper()
        # Reject `MUX2`/`MUX4`/`MX2`/`MX4` mux width digits and memory array dimensions (`256x64`)
        if prefix_tok in ("MU", "M") or _ARRAY_DIM_PREFIX_RE.search(prefix):
            continue
        val = _parse_drive_strength_token(m.group(1))
        if val is not None:
            return val

    return None


def infer_drive_class_from_master(master: str) -> DriveClass | None:
    """Infer std-cell drive strength bucket (`sub1x` (<1x) / `d1_d3` (1x..3x) / `d4_plus` (>=4x)) from a unique master name.

    Matches Area/Power CSV drive groups (`drv_sub1x`, `drv_d1_d3`, `drv_d4_plus`).
    Overridable per-master via `FloorplanCellClassifier.classify_cell_master(..., drive_class=...)`.
    """
    val = infer_drive_value_from_master(master)
    if val is None:
        return None
    return _drive_value_to_class(val)


def sanitize_macro_attributes(raw: dict[str, Any] | None) -> dict[str, str | int | float | bool]:
    """Keep only bounded scalar review attributes (max 24 keys, max 200 chars) safe for FloorplanScene JSON."""
    if not raw or not isinstance(raw, dict):
        return {}
    out: dict[str, str | int | float | bool] = {}
    for k, v in raw.items():
        if len(out) >= 24:
            break
        key = str(k).strip()[:64]
        if not key or v is None:
            continue
        if isinstance(v, (bool, int, float)):
            out[key] = v
        else:
            val = str(v).strip()
            if val:
                out[key] = val[:200]
    return out


@dataclass(frozen=True)
class MacroClassification:
    """Result of classifying a master or enriching a Hard Macro instance."""

    is_hard_macro: bool
    kind: MacroKind = "macro"
    width_um: float | None = None
    height_um: float | None = None
    bist_group: str | None = None
    bist_controller: str | None = None
    attributes: dict[str, Any] = field(default_factory=dict)
    exclude_from_std_cells: bool = False
    polygon: tuple[tuple[float, float], ...] | list[tuple[float, float]] | None = None

    def __post_init__(self) -> None:
        if self.kind == "ip":  # Legacy corporate classifier compatibility
            object.__setattr__(self, "kind", "macro")


@dataclass(frozen=True)
class CellClassification:
    """Result of classifying a non-macro cell master for density, module summary, and cell pack.

    - `include=True`  -> included in std-cell density, module regions, stats, and `DAFPCELL` cell pack.
    - `include=False` -> excluded completely (e.g. filler, decap, welltap, endcap, antenna, spare, dummy);
                         counted only in `scene.stats["ignored_cell_count"]`.
    - `vt_class`      -> optional Vth family (`"lvt"`, `"rvt"`, `"hvt"`, `"slvt"`, `"lvt_llp"`, `"rvt_llp"`,
                         `"hvt_llp"`, `"slvt_llp"`, `"other"`) used ONLY for coarse anonymized 2D VT heatmap
                         grids (`scene.vt_density_grids`); never stored per-cell.
                         When `None`, parser falls back to `infer_vt_class_from_master(master)`.
    - `cell_kind`     -> optional 3-way functional classification (`"std"`, `"ff"`, `"lat"`) stored as a 2-bit
                         tag in `DAFPCELL` v2 and `DAFPNAME` v1 (never stores master names, Vth, or drive).
                         When `None`, parser falls back to `infer_cell_kind_from_master(master, lef_info)`.
    - `drive_class`   -> optional drive strength bucket (`"sub1x"` (<1x), `"d1_d3"` (1x..3x), `"d4_plus"` (>=4x), `"other"`)
                         used ONLY for coarse anonymized 2D Drive Strength heatmap grids (`scene.drive_density_grids`);
                         never stored per-cell. When `None`, parser falls back to `infer_drive_class_from_master(master)`.
    - `pmk_kind`      -> optional orthogonal Power Management Kit (PMK) cell tag (`"ls"` level shifter,
                         `"els"` enable level shifter, `"iso"` isolation/clamp, `"aon"` always-on buf/inv,
                         `"ret"` retention FF/latch, `"psw"` power switch, `"other"`). PMK cells remain included
                         in normal std-cell counts/area/density/cell_pack and are ALSO indexed into the optional
                         on-demand `DAFPPMK1` overlay pack for Floorplan low-power review. When `None`, parser
                         falls back to `infer_pmk_kind_from_master(master, lef_info)`.
    """

    include: bool
    category: CellCategory = "std_cell"
    width_um: float | None = None
    height_um: float | None = None
    vt_class: VtClass | None = None
    cell_kind: CellKind | None = None
    drive_class: DriveClass | None = None
    pmk_kind: PmkKind | None = None
    is_clock: bool | None = None


class FloorplanMacroClassifier(ABC):
    """Abstract corporate classifier & instance-property provider for VWP local DEF/LEF extraction.

    Performance & safety contract:
    1. `prepare(...)` runs ONCE in the parent process before `fork` (read-only inside local VWP files).
    2. `classify_master(...)` runs ONCE per unique DEF/LEF `master` (~500-3,000 calls, memoized by parser):
       - Return `MacroClassification(is_hard_macro=True, kind=...)` to treat all instances of this master as Hard Macros.
       - Return `MacroClassification(is_hard_macro=False)` to force non-macro treatment (overrides built-in macro heuristics;
         set `exclude_from_std_cells=True` or use `FloorplanCellClassifier` to drop filler/physical-only cells).
       - Return `None` to delegate to `DefaultMacroClassifier` (LEF class/size + master-name fallback).
    3. `exact_hard_macro_instances()` optionally returns exact `inst_name` paths known to be Hard Macros
       (checked via O(1) bytes set lookup without scanning regexes over standard-cell hierarchy paths).
    4. `enrich_macro_instance(...)` runs ONLY on identified Hard Macro instances (~10-4,000 calls) to attach
       internal instance attributes (`power_domain`, `macro_family`, `bist_group`, `kind`, `width_um`/`height_um`, etc.),
       or return `None` to exclude a specific instance from `scene.macros`.
    """

    def prepare(
        self,
        *,
        work_dir: Path,
        project: str,
        block: str,
        fp_ver: str,
        scope_kind: str,
        lef_macros: dict[str, dict[str, Any]],
        design_stage: str | None = None,
        net_ver: str | None = None,
        revision: str | None = None,
        layout: str | None = None,
        eco_num: str | None = None,
    ) -> None:
        return None

    def exact_hard_macro_instances(self) -> set[str]:
        return set()

    @abstractmethod
    def classify_master(
        self,
        master: str,
        lef_info: dict[str, Any] | None,
        *,
        scope_kind: str,
    ) -> MacroClassification | None:
        """Classify a unique cell `master` (called once per unique master, never per std-cell instance)."""

    def enrich_macro_instance(
        self,
        inst_name: str,
        master: str,
        base: MacroClassification,
        *,
        status: str,
        llx: float,
        lly: float,
        orient: str,
    ) -> MacroClassification | None:
        """Optionally enrich or filter an identified Hard Macro instance."""
        return base


class FloorplanCellClassifier(ABC):
    """Abstract corporate classifier for filtering non-macro cells (filler, decap, tap, endcap, etc.).

    Performance & safety contract:
    1. `prepare(...)` runs ONCE in the parent process before `fork` (read-only inside local VWP files).
    2. `classify_cell_master(...)` runs ONCE per unique non-macro DEF/LEF `master` (memoized by parser):
       - Return `CellClassification(include=False, category="filler"|"decap"|"tap"|"endcap"|...)` to drop
         all instances of this master from `density_grid`, `module_regions`, `std_cell_count/area`, and `cell_pack`.
       - Return `CellClassification(include=True, category="std_cell", width_um=..., height_um=...)` to
         explicitly keep this master as a functional standard cell (overrides built-in defaults).
       - Return `None` to delegate to `DefaultCellClassifier`.
    3. `ignored_instance_prefixes()` optionally returns exact instance path prefixes (e.g. `("FILLER_", "ENDCAP_")`)
       to skip in O(1) via `bytes.startswith(...)` without scanning Python regexes across millions of cells.
    """

    def prepare(
        self,
        *,
        work_dir: Path,
        project: str,
        block: str,
        fp_ver: str,
        scope_kind: str,
        lef_macros: dict[str, dict[str, Any]],
        design_stage: str | None = None,
        net_ver: str | None = None,
        revision: str | None = None,
        layout: str | None = None,
        eco_num: str | None = None,
    ) -> None:
        return None

    @abstractmethod
    def classify_cell_master(
        self,
        master: str,
        lef_info: dict[str, Any] | None,
        *,
        scope_kind: str,
    ) -> CellClassification | None:
        """Decide whether a unique non-macro `master` is a functional std cell or ignored physical cell."""

    def ignored_instance_prefixes(self) -> tuple[str, ...] | set[str]:
        """Optional instance-name prefixes to ignore in addition to master-level filtering."""
        return ()


class DefaultMacroClassifier(FloorplanMacroClassifier):
    """Built-in LEF-class/size and master-name-only classifier (never matches `inst_name` hierarchy paths)."""

    def classify_master(
        self,
        master: str,
        lef_info: dict[str, Any] | None,
        *,
        scope_kind: str,
    ) -> MacroClassification:
        if _STD_EXCLUDE_MASTER_RE.search(master):
            return MacroClassification(is_hard_macro=False)
        if lef_info:
            mclass = str(lef_info.get("class") or "CORE").upper()
            msub = str(lef_info.get("subclass") or "").upper()
            w = float(lef_info.get("width") or 0.0)
            h = float(lef_info.get("height") or 0.0)
            if mclass in ("ENDCAP", "SPACER") or msub in ("SPACER", "WELLTAP", "TIEHIGH", "TIELOW", "ANTENNACELL", "BUMP"):
                return MacroClassification(is_hard_macro=False)
            if _SRAM_MASTER_RE.search(master):
                return MacroClassification(is_hard_macro=True, kind="sram", width_um=w or None, height_um=h or None)
            if mclass in ("BLOCK", "RING", "COVER", "PAD"):
                if scope_kind == "top" and mclass == "BLOCK" and msub != "RING" and not _HARD_IP_MASTER_RE.search(master):
                    return MacroClassification(is_hard_macro=True, kind="subblock", width_um=w or None, height_um=h or None)
                return MacroClassification(is_hard_macro=True, kind="macro", width_um=w or None, height_um=h or None)
            if min(w, h) >= 5.0 and (w * h) >= 25.0:
                return MacroClassification(is_hard_macro=True, kind="macro", width_um=w, height_um=h)
            return MacroClassification(is_hard_macro=False)

        # No LEF entry available: inspect ONLY `master` name (never `inst_name` hierarchy path!)
        if _SRAM_MASTER_RE.search(master):
            return MacroClassification(is_hard_macro=True, kind="sram")
        if _HARD_IP_MASTER_RE.search(master):
            return MacroClassification(is_hard_macro=True, kind="macro")
        return MacroClassification(is_hard_macro=False)


class DefaultCellClassifier(FloorplanCellClassifier):
    """Built-in LEF-class and conservative master-name filter excluding filler/decap/tap/endcap/antenna cells."""

    def classify_cell_master(
        self,
        master: str,
        lef_info: dict[str, Any] | None,
        *,
        scope_kind: str,
    ) -> CellClassification:
        if lef_info:
            mclass = str(lef_info.get("class") or "CORE").upper()
            msub = str(lef_info.get("subclass") or "").upper()
            if mclass == "ENDCAP":
                return CellClassification(include=False, category="endcap")
            if mclass == "SPACER" or msub == "SPACER":
                return CellClassification(include=False, category="filler")
            if msub == "WELLTAP":
                return CellClassification(include=False, category="tap")
            if msub == "ANTENNACELL":
                return CellClassification(include=False, category="antenna")
            if msub in ("TIEHIGH", "TIELOW"):
                return CellClassification(include=False, category="tie")
            if msub in ("BUMP", "FEEDTHRU"):
                return CellClassification(include=False, category="physical_only")

        if _FILLER_MASTER_RE.search(master):
            return CellClassification(include=False, category="filler")
        if _DECAP_MASTER_RE.search(master):
            return CellClassification(include=False, category="decap")
        if _TAP_MASTER_RE.search(master):
            return CellClassification(include=False, category="tap")
        if _ENDCAP_MASTER_RE.search(master):
            return CellClassification(include=False, category="endcap")
        if _ANTENNA_MASTER_RE.search(master):
            return CellClassification(include=False, category="antenna")

        vt = infer_vt_class_from_master(master)
        ckind = infer_cell_kind_from_master(master, lef_info)
        drv = infer_drive_class_from_master(master)
        pmk = infer_pmk_kind_from_master(master, lef_info)
        if lef_info:
            w = float(lef_info.get("width") or 0.0) or None
            h = float(lef_info.get("height") or 0.0) or None
            return CellClassification(
                include=True,
                category="std_cell",
                width_um=w,
                height_um=h,
                vt_class=vt,
                cell_kind=ckind,
                drive_class=drv,
                pmk_kind=pmk,
            )
        return CellClassification(
            include=True,
            category="std_cell",
            vt_class=vt,
            cell_kind=ckind,
            drive_class=drv,
            pmk_kind=pmk,
        )
