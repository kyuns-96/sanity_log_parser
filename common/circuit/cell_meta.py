"""Cell pin direction, role, and logic-symbol resolution for gate-level netlists.

Resolution priority:
1. Optional lightweight Liberty (`.lib`) cell/pin metadata (direction, clock, is_seq, is_icg).
2. Optional LEF macro/pin direction metadata (`MACRO ... PIN ... DIRECTION`).
3. Standard EDA cell-master and pin-name heuristics fallback.

Also provides deterministic 2-valued constant propagation and blocking-pin analysis
used by the GCA schematic cone engine.
"""
from __future__ import annotations

from dataclasses import dataclass, field
import gzip
from pathlib import Path
import re
from typing import Iterable, Literal

LogicKind = Literal[
    "PORT_IN",
    "PORT_OUT",
    "PORT_INOUT",
    "FF",
    "LATCH",
    "ICG",
    "MUX",
    "BUF",
    "INV",
    "AND",
    "NAND",
    "OR",
    "NOR",
    "XOR",
    "XNOR",
    "TIE_HI",
    "TIE_LO",
    "MACRO",
    "COMBO",
    "BUF_CHAIN",
    "UNKNOWN",
]

PinDirection = Literal["INPUT", "OUTPUT", "INOUT", "UNKNOWN"]
PinRole = Literal["DATA_IN", "DATA_OUT", "CLOCK", "SELECT", "ENABLE", "RESET", "SET", "TIE", "INOUT", "UNKNOWN"]

LOGIC_KIND_TO_CODE: dict[str, int] = {
    "UNKNOWN": 0,
    "FF": 1,
    "LATCH": 2,
    "ICG": 3,
    "MUX": 4,
    "BUF": 5,
    "INV": 6,
    "AND": 7,
    "NAND": 8,
    "OR": 9,
    "NOR": 10,
    "XOR": 11,
    "XNOR": 12,
    "TIE_HI": 13,
    "TIE_LO": 14,
    "MACRO": 15,
    "COMBO": 16,
    "PORT_IN": 17,
    "PORT_OUT": 18,
    "PORT_INOUT": 19,
    "BUF_CHAIN": 20,
}
CODE_TO_LOGIC_KIND: dict[int, str] = {v: k for k, v in LOGIC_KIND_TO_CODE.items()}

PIN_DIR_TO_CODE: dict[str, int] = {"UNKNOWN": 0, "INPUT": 1, "OUTPUT": 2, "INOUT": 3}
CODE_TO_PIN_DIR: dict[int, str] = {v: k for k, v in PIN_DIR_TO_CODE.items()}

PIN_ROLE_TO_CODE: dict[str, int] = {
    "UNKNOWN": 0,
    "DATA_IN": 1,
    "DATA_OUT": 2,
    "CLOCK": 3,
    "SELECT": 4,
    "ENABLE": 5,
    "RESET": 6,
    "SET": 7,
    "TIE": 8,
    "INOUT": 9,
}
CODE_TO_PIN_ROLE: dict[int, str] = {v: k for k, v in PIN_ROLE_TO_CODE.items()}


@dataclass
class PinMeta:
    direction: PinDirection = "UNKNOWN"
    role: PinRole = "UNKNOWN"


@dataclass
class CellMeta:
    master: str
    logic_kind: LogicKind = "UNKNOWN"
    area: float | None = None
    pins: dict[str, PinMeta] = field(default_factory=dict)


_CLOCK_PIN_RE = re.compile(r"^(?:CK|CP|CLK|CLKIN|GCK|GCLK_IN|CKN|CPN)\d*$", re.IGNORECASE)
_OUTPUT_PIN_RE = re.compile(
    r"^(?:Z|ZN|Y|YN|Q|QN|QB|Q_N|GCLK|ECK|QCLK|OUT|O|CO|COUT|S_OUT|SO|SUM|H|L|HI|LO|Y0|Y1)$",
    re.IGNORECASE,
)
_SELECT_PIN_RE = re.compile(r"^(?:S|S0|S1|S2|SEL|SEL0|SEL1)$", re.IGNORECASE)
_ENABLE_PIN_RE = re.compile(r"^(?:E|EN|ENB|TE|SE|CE|CEN|G|GN|GATE)$", re.IGNORECASE)
_RESET_PIN_RE = re.compile(r"^(?:R|RN|RST|RSTN|RSTB|CDN|CD|CLR|CLRN|RESET|RESETN)$", re.IGNORECASE)
_SET_PIN_RE = re.compile(r"^(?:SDN|SD|SET|SETN|PRE|PREN|SN|PST)$", re.IGNORECASE)
_INPUT_PIN_RE = re.compile(
    r"^(?:A|A0|A1|A2|A3|A4|B|B0|B1|B2|B3|C|C0|C1|D|D0|D1|DA|DB|DI|DIN|I|I0|I1|I2|I3|IN|IN0|IN1|SI|SCAN_IN|TI)$",
    re.IGNORECASE,
)


def infer_logic_kind_from_master(master: str) -> LogicKind:
    u = master.upper()
    # Explicit tie cells first
    if re.search(r"(?:^|_)TIEH|TIE1|TIEHI|LOGIC1", u):
        return "TIE_HI"
    if re.search(r"(?:^|_)TIEL|TIE0|TIELO|LOGIC0", u):
        return "TIE_LO"
    # Clock gating cells
    if re.search(r"ICG|CKLNQ|CKLHQ|CLKGAT|CGLP|PREICG|LATCG|CG_CELL", u):
        return "ICG"
    # Sequential: Flip-Flop / Latch
    if re.search(r"(?:^|_)S?DFF|DFF|FLOP|FD[A-Z0-9]*_|^FD[NPRS]|MSFF|SYNCFF", u):
        return "FF"
    if re.search(r"LATCH|DLH|DLL|LDN|LDP|TLAT", u):
        return "LATCH"
    # Macro / hard IP
    if re.search(r"SRAM|ROM|RF_|REGFILE|PLL|DLL_|PHY|ADC|DAC|MEM_|MACRO|PAD|IO_", u):
        return "MACRO"
    # Multiplexers
    if re.search(r"MUX|MX[248]|MXI[248]|CKMUX", u):
        return "MUX"
    # Inverters & buffers (clock or regular)
    if re.search(r"(?:^|_)C?K?INV|INVD|CKND|INVX|^IV", u):
        return "INV"
    if re.search(r"(?:^|_)C?K?BUF|BUFD|BUFX|CKBD|DEL[0-9]|DLY", u):
        return "BUF"
    # Basic logic gates (check negated forms before positive forms, anchored on token boundaries)
    if re.search(r"(?:^|_)C?K?XNOR|(?:^|_)XNR[234]", u):
        return "XNOR"
    if re.search(r"(?:^|_)C?K?XOR|(?:^|_)XR[234]", u):
        return "XOR"
    if re.search(r"(?:^|_)C?K?NAND|(?:^|_)ND[234]", u):
        return "NAND"
    if re.search(r"(?:^|_)C?K?NOR|(?:^|_)NR[234]", u):
        return "NOR"
    if re.search(r"(?:^|_)C?K?AND|(?:^|_)AN[234]", u):
        return "AND"
    if re.search(r"(?:^|_)C?K?OR[234]|(?:^|_)OR[234]X|(?:^|_)OR\b", u):
        return "OR"
    if re.search(r"AOI|OAI|AO[23]|OA[23]|FA|HA|ADD|MAJ", u):
        return "COMBO"
    return "UNKNOWN"


def infer_pin_meta(pin_name: str, logic_kind: LogicKind = "UNKNOWN") -> PinMeta:
    base = pin_name.split("[", 1)[0].strip()
    u = base.upper()
    if logic_kind in ("TIE_HI", "TIE_LO"):
        return PinMeta(direction="OUTPUT", role="TIE")
    if logic_kind == "ICG":
        if _CLOCK_PIN_RE.match(base) or u in ("CP", "CK", "CLK"):
            return PinMeta(direction="INPUT", role="CLOCK")
        if u in ("Q", "GCLK", "ECK", "Z", "Y", "QCLK", "CLKOUT"):
            return PinMeta(direction="OUTPUT", role="DATA_OUT")
        if _ENABLE_PIN_RE.match(base) or u in ("E", "EN", "TE", "SE"):
            return PinMeta(direction="INPUT", role="ENABLE")
    if logic_kind in ("FF", "LATCH"):
        if _CLOCK_PIN_RE.match(base) or (logic_kind == "LATCH" and u in ("G", "GN", "EN")):
            return PinMeta(direction="INPUT", role="CLOCK")
        if _RESET_PIN_RE.match(base):
            return PinMeta(direction="INPUT", role="RESET")
        if _SET_PIN_RE.match(base):
            return PinMeta(direction="INPUT", role="SET")
        if u in ("Q", "QN", "QB", "Q_N", "SO", "S_OUT"):
            return PinMeta(direction="OUTPUT", role="DATA_OUT")
        if u in ("SE", "TE", "EN", "CE"):
            return PinMeta(direction="INPUT", role="ENABLE")
        if _INPUT_PIN_RE.match(base) or u in ("D", "SI", "NEXT_STATE"):
            return PinMeta(direction="INPUT", role="DATA_IN")
    if logic_kind == "MUX":
        if _SELECT_PIN_RE.match(base):
            return PinMeta(direction="INPUT", role="SELECT")
        if _OUTPUT_PIN_RE.match(base):
            return PinMeta(direction="OUTPUT", role="DATA_OUT")
        if _INPUT_PIN_RE.match(base):
            return PinMeta(direction="INPUT", role="DATA_IN")
    if _OUTPUT_PIN_RE.match(base):
        return PinMeta(direction="OUTPUT", role="DATA_OUT")
    if _CLOCK_PIN_RE.match(base):
        return PinMeta(direction="INPUT", role="CLOCK")
    if _RESET_PIN_RE.match(base):
        return PinMeta(direction="INPUT", role="RESET")
    if _SET_PIN_RE.match(base):
        return PinMeta(direction="INPUT", role="SET")
    if _SELECT_PIN_RE.match(base):
        return PinMeta(direction="INPUT", role="SELECT")
    if _ENABLE_PIN_RE.match(base):
        return PinMeta(direction="INPUT", role="ENABLE")
    if _INPUT_PIN_RE.match(base):
        return PinMeta(direction="INPUT", role="DATA_IN")
    # Fallback heuristics for macro or non-standard pins
    if any(tok in u for tok in ("OUT", "_Q", "RDATA", "DOUT")):
        return PinMeta(direction="OUTPUT", role="DATA_OUT")
    if any(tok in u for tok in ("CLK", "CK")):
        return PinMeta(direction="INPUT", role="CLOCK")
    if any(tok in u for tok in ("RST", "RESET", "CLR")):
        return PinMeta(direction="INPUT", role="RESET")
    if any(tok in u for tok in ("IN", "ADDR", "WDATA", "DIN", "WE", "ME", "CS", "CE")):
        return PinMeta(direction="INPUT", role="DATA_IN")
    return PinMeta(direction="INPUT", role="DATA_IN")


def _open_text(path: Path):
    if path.suffix.lower() == ".gz":
        return gzip.open(path, "rt", encoding="utf-8", errors="replace")
    return path.open("rt", encoding="utf-8", errors="replace")


class CellMetaLibrary:
    """Merged cell metadata registry (Liberty + LEF + heuristic fallback)."""

    def __init__(self) -> None:
        self._cells: dict[str, CellMeta] = {}

    def get_or_infer(self, master: str) -> CellMeta:
        meta = self._cells.get(master)
        if meta is None:
            meta = CellMeta(master=master, logic_kind=infer_logic_kind_from_master(master))
            self._cells[master] = meta
        elif meta.logic_kind == "UNKNOWN":
            meta.logic_kind = infer_logic_kind_from_master(master)
        return meta

    def pin_meta(self, master: str, pin_name: str) -> PinMeta:
        cell = self.get_or_infer(master)
        pm = cell.pins.get(pin_name)
        if pm is None:
            base = pin_name.split("[", 1)[0]
            pm = cell.pins.get(base)
        if pm is not None and pm.direction != "UNKNOWN":
            if pm.role == "UNKNOWN":
                inferred = infer_pin_meta(pin_name, cell.logic_kind)
                pm.role = inferred.role if inferred.direction == pm.direction else (
                    "DATA_OUT" if pm.direction == "OUTPUT" else ("INOUT" if pm.direction == "INOUT" else "DATA_IN")
                )
            return pm
        return infer_pin_meta(pin_name, cell.logic_kind)

    def load_lef(self, paths: Iterable[str | Path]) -> int:
        """Streaming LEF MACRO/PIN direction scan (Rust accelerated when available)."""
        path_list = [Path(p) for p in paths if Path(p).is_file()]
        if not path_list:
            return 0
        try:
            from common.floorplan._rust_accel import get_rust_accel

            rs_mod = get_rust_accel()
            if rs_mod is not None and hasattr(rs_mod, "parse_lef_cell_meta_rs"):
                parsed = rs_mod.parse_lef_cell_meta_rs([str(p) for p in path_list], 0)
                loaded_rs = 0
                for mname, is_block, pins_list in parsed:
                    cell = self.get_or_infer(mname)
                    loaded_rs += 1
                    if is_block:
                        cell.logic_kind = "MACRO"
                    for pname, d_up in pins_list:
                        direction: PinDirection = d_up  # type: ignore[assignment]
                        inferred = infer_pin_meta(pname, cell.logic_kind)
                        role: PinRole = inferred.role
                        if direction == "OUTPUT":
                            role = "TIE" if cell.logic_kind in ("TIE_HI", "TIE_LO") else "DATA_OUT"
                        elif direction == "INOUT":
                            role = "INOUT"
                        elif role in ("DATA_OUT", "UNKNOWN"):
                            role = "DATA_IN"
                        cell.pins[pname] = PinMeta(direction=direction, role=role)
                return loaded_rs
        except Exception:
            pass
        loaded = 0
        propdef_start_re = re.compile(r"^\s*PROPERTYDEFINITIONS\b", re.IGNORECASE)
        propdef_end_re = re.compile(r"^\s*END\s+PROPERTYDEFINITIONS\b", re.IGNORECASE)
        macro_re = re.compile(r"^\s*MACRO\s+([^\s;]+)", re.IGNORECASE)
        class_re = re.compile(r"^\s*CLASS\s+([^\s;]+)", re.IGNORECASE)
        pin_re = re.compile(r"^\s*PIN\s+([^\s;]+)", re.IGNORECASE)
        dir_re = re.compile(r"^\s*DIRECTION\s+(INPUT|OUTPUT|INOUT)\b", re.IGNORECASE)
        end_re = re.compile(r"^\s*END\s+([^\s;]+)", re.IGNORECASE)
        for path in path_list:
            cur_macro: str | None = None
            cur_pin: str | None = None
            in_propdefs = False
            with _open_text(path) as fh:
                for line in fh:
                    stripped = line.lstrip()
                    if not stripped or stripped.startswith("#"):
                        continue
                    if in_propdefs:
                        if propdef_end_re.match(line):
                            in_propdefs = False
                        continue
                    if propdef_start_re.match(line):
                        in_propdefs = True
                        continue
                    m = macro_re.match(line)
                    if m:
                        cur_macro = m.group(1)
                        cur_pin = None
                        self.get_or_infer(cur_macro)
                        loaded += 1
                        continue
                    if cur_macro is None:
                        continue
                    if cur_pin is None:
                        cm = class_re.match(line)
                        if cm and cm.group(1).upper() == "BLOCK":
                            self._cells[cur_macro].logic_kind = "MACRO"
                            continue
                        pm = pin_re.match(line)
                        if pm:
                            cur_pin = pm.group(1)
                            continue
                        em = end_re.match(line)
                        if em and em.group(1) == cur_macro:
                            cur_macro = None
                            continue
                    else:
                        dm = dir_re.match(line)
                        if dm:
                            direction: PinDirection = dm.group(1).upper()  # type: ignore[assignment]
                            cell = self._cells[cur_macro]
                            inferred = infer_pin_meta(cur_pin, cell.logic_kind)
                            role: PinRole = inferred.role
                            if direction == "OUTPUT":
                                role = "TIE" if cell.logic_kind in ("TIE_HI", "TIE_LO") else "DATA_OUT"
                            elif direction == "INOUT":
                                role = "INOUT"
                            elif role in ("DATA_OUT", "UNKNOWN"):
                                role = "DATA_IN"
                            cell.pins[cur_pin] = PinMeta(direction=direction, role=role)
                            continue
                        em = end_re.match(line)
                        if em and em.group(1) == cur_pin:
                            cur_pin = None
        return loaded

    def load_liberty(self, paths: Iterable[str | Path]) -> int:
        """Lightweight streaming Liberty (`.lib`) cell/pin metadata reader (Rust accelerated when available).

        Reads only cell names, area, ff/latch/clock_gating indicators, and pin directions/clock flags
        while ignoring timing/power lookup tables.
        """
        path_list = [Path(p) for p in paths if Path(p).is_file()]
        if not path_list:
            return 0
        try:
            from common.floorplan._rust_accel import get_rust_accel

            rs_mod = get_rust_accel()
            if rs_mod is not None and hasattr(rs_mod, "parse_liberty_cells_rs"):
                parsed_cells = rs_mod.parse_liberty_cells_rs([str(p) for p in path_list], 0)
                loaded_rs = 0
                for cname, area_opt, kind_hint, pins_list in parsed_cells:
                    cur_cell = self.get_or_infer(cname)
                    loaded_rs += 1
                    if area_opt is not None:
                        cur_cell.area = float(area_opt)
                    if kind_hint == 3:
                        cur_cell.logic_kind = "ICG"
                    elif kind_hint == 1 and cur_cell.logic_kind not in ("ICG", "MACRO"):
                        cur_cell.logic_kind = "FF"
                    elif kind_hint == 2 and cur_cell.logic_kind not in ("ICG", "FF", "MACRO"):
                        cur_cell.logic_kind = "LATCH"
                    for pname, dir_opt, is_clk in pins_list:
                        if dir_opt in ("INPUT", "OUTPUT", "INOUT"):
                            direction: PinDirection = dir_opt  # type: ignore[assignment]
                            inferred = infer_pin_meta(pname, cur_cell.logic_kind)
                            existing = cur_cell.pins.get(pname)
                            role = existing.role if existing and existing.role != "UNKNOWN" else inferred.role
                            if direction == "OUTPUT":
                                role = "TIE" if cur_cell.logic_kind in ("TIE_HI", "TIE_LO") else "DATA_OUT"
                            elif direction == "INOUT":
                                role = "INOUT"
                            elif role in ("DATA_OUT", "UNKNOWN"):
                                role = "DATA_IN"
                            cur_cell.pins[pname] = PinMeta(direction=direction, role=role)
                        if is_clk:
                            existing = cur_cell.pins.get(pname)
                            cdir = existing.direction if existing and existing.direction != "UNKNOWN" else "INPUT"
                            cur_cell.pins[pname] = PinMeta(direction=cdir, role="CLOCK")
                return loaded_rs
        except Exception:
            pass
        loaded = 0
        cell_re = re.compile(r"^\s*cell\s*\(\s*\"?([^\"\)\s]+)\"?\s*\)\s*\{")
        pin_re = re.compile(r"^\s*(?:pin|bus)\s*\(\s*\"?([^\"\)\s]+)\"?\s*\)\s*\{")
        dir_re = re.compile(r"\bdirection\s*:\s*\"?(input|output|inout)\"?\s*;", re.IGNORECASE)
        clk_re = re.compile(r"\bclock\s*:\s*true\s*;", re.IGNORECASE)
        area_re = re.compile(r"^\s*area\s*:\s*([0-9.eE+-]+)\s*;")
        icg_re = re.compile(r"^\s*clock_gating_integrated_cell\s*:", re.IGNORECASE)
        ff_re = re.compile(r"^\s*ff(?:_bank)?\s*\(", re.IGNORECASE)
        latch_re = re.compile(r"^\s*latch(?:_bank)?\s*\(", re.IGNORECASE)

        def finalize_cell_pins(cell_obj: CellMeta, pending_pins: list[tuple[str, PinDirection | None, bool]]) -> None:
            for pname, dir_opt, is_clk in pending_pins:
                if dir_opt in ("INPUT", "OUTPUT", "INOUT"):
                    direction: PinDirection = dir_opt
                    inferred = infer_pin_meta(pname, cell_obj.logic_kind)
                    existing = cell_obj.pins.get(pname)
                    role = existing.role if existing and existing.role != "UNKNOWN" else inferred.role
                    if direction == "OUTPUT":
                        role = "TIE" if cell_obj.logic_kind in ("TIE_HI", "TIE_LO") else "DATA_OUT"
                    elif direction == "INOUT":
                        role = "INOUT"
                    elif role in ("DATA_OUT", "UNKNOWN"):
                        role = "DATA_IN"
                    cell_obj.pins[pname] = PinMeta(direction=direction, role=role)
                if is_clk:
                    existing = cell_obj.pins.get(pname)
                    cdir = existing.direction if existing and existing.direction != "UNKNOWN" else "INPUT"
                    cell_obj.pins[pname] = PinMeta(direction=cdir, role="CLOCK")

        for raw_path in paths:
            path = Path(raw_path)
            if not path.is_file():
                continue
            depth = 0
            cell_depth: int | None = None
            pin_depth: int | None = None
            cur_cell: CellMeta | None = None
            cur_pin_idx: int | None = None
            pending_pins: list[tuple[str, PinDirection | None, bool]] = []
            with _open_text(path) as fh:
                for line in fh:
                    opens = line.count("{")
                    closes = line.count("}")
                    if cur_cell is None:
                        cm = cell_re.match(line)
                        if cm:
                            cur_cell = self.get_or_infer(cm.group(1))
                            cell_depth = depth + 1
                            pending_pins = []
                            loaded += 1
                    else:
                        if cur_pin_idx is None:
                            am = area_re.match(line)
                            if am:
                                try:
                                    val = float(am.group(1))
                                    if val == val and abs(val) != float("inf"):
                                        cur_cell.area = val
                                except ValueError:
                                    pass
                            elif icg_re.match(line):
                                cur_cell.logic_kind = "ICG"
                            elif ff_re.match(line) and cur_cell.logic_kind not in ("ICG", "MACRO"):
                                cur_cell.logic_kind = "FF"
                            elif latch_re.match(line) and cur_cell.logic_kind not in ("ICG", "FF", "MACRO"):
                                cur_cell.logic_kind = "LATCH"
                            pm = pin_re.match(line)
                            if pm:
                                pname = pm.group(1)
                                tail = line[pm.end() :]
                                dm = dir_re.search(tail)
                                d_val: PinDirection | None = dm.group(1).upper() if dm else None  # type: ignore[assignment]
                                is_c = bool(clk_re.search(tail))
                                pending_pins.append((pname, d_val, is_c))
                                cur_pin_idx = len(pending_pins) - 1
                                pin_depth = depth + 1
                        else:
                            pname, d_val, is_c = pending_pins[cur_pin_idx]
                            dm = dir_re.search(line)
                            if dm:
                                d_val = dm.group(1).upper()  # type: ignore[assignment]
                            if clk_re.search(line):
                                is_c = True
                            pending_pins[cur_pin_idx] = (pname, d_val, is_c)
                    depth += opens - closes
                    if pin_depth is not None and depth < pin_depth:
                        cur_pin_idx = None
                        pin_depth = None
                    if cell_depth is not None and depth < cell_depth:
                        if cur_cell is not None:
                            finalize_cell_pins(cur_cell, pending_pins)
                        cur_cell = None
                        cell_depth = None
                        pending_pins = []
            if cur_cell is not None:
                finalize_cell_pins(cur_cell, pending_pins)
        return loaded


@dataclass(frozen=True)
class GateEvalResult:
    output_const: int | None  # 0, 1, or None (dynamic/unknown)
    blocked_inputs: dict[str, str]  # pin_name -> human-readable reason


def evaluate_gate_constants(
    logic_kind: str,
    input_values: dict[str, tuple[int | None, str]],
) -> GateEvalResult:
    """Evaluate 2-valued constant propagation and blocked inputs for a gate.

    `input_values`: `{pin_name: (const_val_or_None, pin_role)}`
    """
    if logic_kind == "TIE_HI":
        return GateEvalResult(1, {})
    if logic_kind == "TIE_LO":
        return GateEvalResult(0, {})
    if not input_values:
        return GateEvalResult(None, {})

    if logic_kind == "BUF":
        vals = [v for v, _ in input_values.values()]
        return GateEvalResult(vals[0] if len(vals) == 1 else None, {})
    if logic_kind == "INV":
        vals = [v for v, _ in input_values.values()]
        if len(vals) == 1 and vals[0] in (0, 1):
            return GateEvalResult(1 - vals[0], {})
        return GateEvalResult(None, {})

    if logic_kind in ("AND", "NAND"):
        invert = logic_kind == "NAND"
        zero_pins = [p for p, (v, _) in input_values.items() if v == 0]
        if zero_pins:
            ctrl = zero_pins[0]
            blocked = {
                p: f"AND/NAND 제어 입력 {ctrl}=0에 의해 차단"
                for p in input_values
                if p != ctrl
            }
            return GateEvalResult(1 if invert else 0, blocked)
        if all(v == 1 for v, _ in input_values.values()):
            return GateEvalResult(0 if invert else 1, {})
        return GateEvalResult(None, {})

    if logic_kind in ("OR", "NOR"):
        invert = logic_kind == "NOR"
        one_pins = [p for p, (v, _) in input_values.items() if v == 1]
        if one_pins:
            ctrl = one_pins[0]
            blocked = {
                p: f"OR/NOR 제어 입력 {ctrl}=1에 의해 차단"
                for p in input_values
                if p != ctrl
            }
            return GateEvalResult(0 if invert else 1, blocked)
        if all(v == 0 for v, _ in input_values.values()):
            return GateEvalResult(1 if invert else 0, {})
        return GateEvalResult(None, {})

    if logic_kind in ("XOR", "XNOR"):
        vals = [v for v, _ in input_values.values()]
        if all(v in (0, 1) for v in vals):
            parity = 0
            for v in vals:
                parity ^= int(v or 0)
            return GateEvalResult(1 - parity if logic_kind == "XNOR" else parity, {})
        return GateEvalResult(None, {})

    if logic_kind == "MUX":
        sel_pins = [(p, v) for p, (v, role) in input_values.items() if role == "SELECT" or _SELECT_PIN_RE.match(p)]
        data_pins = sorted(
            [p for p in input_values if p not in {sp for sp, _ in sel_pins}],
            key=lambda name: (re.sub(r"\d+", "", name), int(m.group(0)) if (m := re.search(r"\d+", name)) else 0),
        )
        if len(sel_pins) == 1 and sel_pins[0][1] in (0, 1) and len(data_pins) >= 2:
            sel_pin, sel_val = sel_pins[0]
            chosen = data_pins[int(sel_val)]
            blocked = {
                p: f"MUX 선택 핀 {sel_pin}={sel_val} (선택: {chosen})에 의해 차단"
                for p in data_pins
                if p != chosen
            }
            chosen_val = input_values[chosen][0]
            return GateEvalResult(chosen_val, blocked)
        return GateEvalResult(None, {})

    if logic_kind == "ICG":
        en_pins = [(p, v) for p, (v, role) in input_values.items() if role == "ENABLE" or _ENABLE_PIN_RE.match(p)]
        clk_pins = [p for p, (_, role) in input_values.items() if role == "CLOCK" or _CLOCK_PIN_RE.match(p)]
        # ICG enables if E==1 OR TE==1; disabled only when all known enable pins are 0 and at least one exists
        if en_pins and all(v == 0 for _, v in en_pins):
            en_desc = ", ".join(f"{p}=0" for p, _ in en_pins)
            blocked = {p: f"ICG Enable 비활성({en_desc})으로 클럭 차단" for p in clk_pins}
            return GateEvalResult(0, blocked)
        return GateEvalResult(None, {})

    return GateEvalResult(None, {})
