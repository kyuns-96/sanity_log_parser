"""Streaming Gate-Level Verilog Netlist Parser and Hierarchical Elaborator.

Supports flat and hierarchical gate-level structural Verilog (`.v`, `.vg`, `.v.gz`):
- `//` and `/* ... */` comments
- Escaped identifiers (`\\u_foo/bar[0] `) normalized to canonical paths
- ANSI and non-ANSI module/port declarations with optional vector ranges `[msb:lsb]`
- `assign` aliases and constant ties (`1'b0`, `1'b1`)
- Named port instantiations `.PIN(net_expr)` including constants, bit slices, and `{a, b}` concatenations
- Automatic hierarchical flattening (when submodules are defined in the same netlist) into flat
  pin-to-pin connectivity ready for compact CSR binary packing (`DAFPNETL`).
"""
from __future__ import annotations

from collections import Counter, defaultdict
from dataclasses import dataclass, field
import gzip
import os
from pathlib import Path
import re
from typing import Iterable

from common.floorplan._rust_accel import get_rust_accel
from .cell_meta import CellMetaLibrary, PinDirection


_CONST_ZERO_RE = re.compile(r"^(?:\d*'[bBhHdD]0+|0)$")
_CONST_ONE_RE = re.compile(r"^(?:\d*'[bBhHdD]0*1|1)$")
_RANGE_RE = re.compile(r"\[\s*(\d+)\s*:\s*(\d+)\s*\]")


def normalize_identifier(raw: str) -> str:
    s = raw.strip()
    if s.startswith("\\"):
        s = s[1:].rstrip()
    return s


def _strip_comments(text: str) -> str:
    # Fast single-pass comment stripper preserving line structure
    out: list[str] = []
    i = 0
    n = len(text)
    while i < n:
        c = text[i]
        if c == "/" and i + 1 < n:
            nxt = text[i + 1]
            if nxt == "/":
                nl = text.find("\n", i + 2)
                if nl == -1:
                    break
                out.append("\n")
                i = nl + 1
                continue
            if nxt == "*":
                end = text.find("*/", i + 2)
                if end == -1:
                    break
                out.append(" ")
                i = end + 2
                continue
        out.append(c)
        i += 1
    return "".join(out)


def _split_top_level(text: str, sep: str = ",") -> list[str]:
    parts: list[str] = []
    buf: list[str] = []
    depth_paren = 0
    depth_brace = 0
    depth_bracket = 0
    in_escape = False
    for ch in text:
        if in_escape:
            if ch.isspace():
                in_escape = False
            buf.append(ch)
            continue
        if ch == "\\":
            in_escape = True
            buf.append(ch)
            continue
        if ch == "(":
            depth_paren += 1
        elif ch == ")":
            depth_paren = max(0, depth_paren - 1)
        elif ch == "{":
            depth_brace += 1
        elif ch == "}":
            depth_brace = max(0, depth_brace - 1)
        elif ch == "[":
            depth_bracket += 1
        elif ch == "]":
            depth_bracket = max(0, depth_bracket - 1)
        elif ch == sep and depth_paren == 0 and depth_brace == 0 and depth_bracket == 0:
            parts.append("".join(buf).strip())
            buf = []
            continue
        buf.append(ch)
    tail = "".join(buf).strip()
    if tail:
        parts.append(tail)
    return parts


def _parse_expr_signals(expr: str) -> list[str]:
    """Flatten a Verilog signal expression into canonical bit/signal names or `__CONST_0__`/`__CONST_1__`."""
    s = expr.strip()
    if not s:
        return []
    if s.startswith("{") and s.endswith("}"):
        items: list[str] = []
        for sub in _split_top_level(s[1:-1], ","):
            items.extend(_parse_expr_signals(sub))
        return items
    if _CONST_ZERO_RE.match(s):
        return ["__CONST_0__"]
    if _CONST_ONE_RE.match(s):
        return ["__CONST_1__"]
    return [normalize_identifier(s)]


def _expand_vector_name(name: str, msb: int | None, lsb: int | None) -> list[str]:
    if msb is None or lsb is None:
        return [name]
    step = -1 if msb >= lsb else 1
    return [f"{name}[{idx}]" for idx in range(msb, lsb + step, step)]


@dataclass
class RawInstance:
    master: str
    inst_name: str
    connections: list[tuple[str, str]]  # (pin_name, raw_expr)


@dataclass
class RawModule:
    name: str
    ports: dict[str, PinDirection] = field(default_factory=dict)  # bit/scalar port_name -> direction
    port_vectors: dict[str, tuple[int, int]] = field(default_factory=dict)  # base_name -> (msb, lsb)
    port_order: list[str] = field(default_factory=list)
    wires: set[str] = field(default_factory=set)
    assigns: list[tuple[str, str]] = field(default_factory=list)
    instances: list[RawInstance] = field(default_factory=list)


_MODULE_START_RE = re.compile(r"\bmodule\s+(\\\S+\s+|[A-Za-z_][A-Za-z0-9_$]*)\s*", re.MULTILINE)
_ENDMODULE_RE = re.compile(r"\bendmodule\b")
_DECL_RE = re.compile(
    r"^(input|output|inout|wire|tri|supply0|supply1)\b(.*)$",
    re.DOTALL,
)
_ASSIGN_RE = re.compile(r"^assign\s+(.+?)\s*=\s*(.+)$", re.DOTALL)
_INST_HEAD_RE = re.compile(
    r"^(\\\S+\s+|[A-Za-z_][A-Za-z0-9_$]*)\s+(?:#\s*\([^)]*\)\s*)?(\\\S+\s+|[A-Za-z_][A-Za-z0-9_$\[\]]*)\s*\((.*)\)\s*$",
    re.DOTALL,
)
_NAMED_CONN_RE = re.compile(r"^\.\s*(\\\S+\s+|[A-Za-z_][A-Za-z0-9_$\[\]]*)\s*\((.*)\)\s*$", re.DOTALL)


def _split_statements(body: str) -> list[str]:
    stmts: list[str] = []
    buf: list[str] = []
    in_escape = False
    for ch in body:
        if in_escape:
            if ch.isspace():
                in_escape = False
            buf.append(ch)
            continue
        if ch == "\\":
            in_escape = True
            buf.append(ch)
            continue
        if ch == ";":
            stmt = "".join(buf).strip()
            if stmt:
                stmts.append(stmt)
            buf = []
            continue
        buf.append(ch)
    return stmts


def _parse_port_header(mod: RawModule, header: str) -> None:
    if not header.strip():
        return
    cur_dir: PinDirection | None = None
    cur_range: tuple[int, int] | None = None
    for token in _split_top_level(header, ","):
        s = token.strip()
        if not s:
            continue
        dir_m = re.match(r"^(input|output|inout)\b(.*)$", s, re.DOTALL)
        if dir_m:
            cur_dir = dir_m.group(1).upper()  # type: ignore[assignment]
            rest = re.sub(r"^(?:wire|reg|logic)\b", "", dir_m.group(2).strip()).strip()
            rm = _RANGE_RE.match(rest)
            if rm:
                cur_range = (int(rm.group(1)), int(rm.group(2)))
                rest = rest[rm.end() :].strip()
            else:
                cur_range = None
            pname = normalize_identifier(rest)
        else:
            rm = _RANGE_RE.match(s)
            if rm:
                cur_range = (int(rm.group(1)), int(rm.group(2)))
                s = s[rm.end() :].strip()
            pname = normalize_identifier(s)
        if not pname:
            continue
        if cur_dir is not None:
            if cur_range is not None:
                mod.port_vectors[pname] = cur_range
                for bit in _expand_vector_name(pname, cur_range[0], cur_range[1]):
                    mod.ports[bit] = cur_dir
                    mod.port_order.append(bit)
            else:
                mod.ports[pname] = cur_dir
                mod.port_order.append(pname)
        else:
            mod.port_order.append(pname)


def _parse_module_statements(mod: RawModule, stmts: Iterable[str]) -> None:
    for stmt in stmts:
        if stmt.startswith(("`", "parameter ", "localparam ", "defparam ", "specparam ")):
            continue
        dm = _DECL_RE.match(stmt)
        if dm:
            kw = dm.group(1)
            rest = dm.group(2).strip()
            rest = re.sub(r"^(?:wire|reg|logic|signed|unsigned)\b\s*", "", rest)
            rm = _RANGE_RE.match(rest)
            msb: int | None = None
            lsb: int | None = None
            if rm:
                msb, lsb = int(rm.group(1)), int(rm.group(2))
                rest = rest[rm.end() :].strip()
            names = [normalize_identifier(x.split("=", 1)[0]) for x in _split_top_level(rest, ",")]
            for nm in names:
                if not nm:
                    continue
                if kw in ("input", "output", "inout"):
                    direction: PinDirection = kw.upper()  # type: ignore[assignment]
                    if msb is not None and lsb is not None:
                        mod.port_vectors[nm] = (msb, lsb)
                        for bit in _expand_vector_name(nm, msb, lsb):
                            mod.ports[bit] = direction
                    else:
                        mod.ports[nm] = direction
                elif kw == "supply0":
                    for bit in _expand_vector_name(nm, msb, lsb):
                        mod.assigns.append((bit, "__CONST_0__"))
                elif kw == "supply1":
                    for bit in _expand_vector_name(nm, msb, lsb):
                        mod.assigns.append((bit, "__CONST_1__"))
                else:
                    for bit in _expand_vector_name(nm, msb, lsb):
                        mod.wires.add(bit)
            continue

        am = _ASSIGN_RE.match(stmt)
        if am:
            lhs = _parse_expr_signals(am.group(1))
            rhs = _parse_expr_signals(am.group(2))
            for idx, lsig in enumerate(lhs):
                if idx < len(rhs):
                    mod.assigns.append((lsig, rhs[idx]))
            continue

        im = _INST_HEAD_RE.match(stmt)
        if im:
            master = normalize_identifier(im.group(1))
            inst_name = normalize_identifier(im.group(2))
            conn_blob = im.group(3).strip()
            conns: list[tuple[str, str]] = []
            if conn_blob:
                for entry in _split_top_level(conn_blob, ","):
                    nm = _NAMED_CONN_RE.match(entry)
                    if nm:
                        conns.append((normalize_identifier(nm.group(1)), nm.group(2).strip()))
            mod.instances.append(RawInstance(master=master, inst_name=inst_name, connections=conns))


def _parse_module_body(mod: RawModule, body: str) -> None:
    _parse_module_statements(mod, _split_statements(body))


def parse_verilog_modules(text: str) -> dict[str, RawModule]:
    clean = _strip_comments(text)
    modules: dict[str, RawModule] = {}
    pos = 0
    n = len(clean)
    while pos < n:
        m = _MODULE_START_RE.search(clean, pos)
        if not m:
            break
        mod_name = normalize_identifier(m.group(1))
        idx = m.end()
        header = ""
        # Skip optional #(parameters)
        if idx < n and clean[idx] == "#":
            p_open = clean.find("(", idx)
            if p_open != -1:
                depth = 1
                idx = p_open + 1
                while idx < n and depth > 0:
                    if clean[idx] == "(":
                        depth += 1
                    elif clean[idx] == ")":
                        depth -= 1
                    idx += 1
                while idx < n and clean[idx].isspace():
                    idx += 1
        if idx < n and clean[idx] == "(":
            depth = 1
            start_h = idx + 1
            idx += 1
            while idx < n and depth > 0:
                if clean[idx] == "(":
                    depth += 1
                elif clean[idx] == ")":
                    depth -= 1
                idx += 1
            header = clean[start_h : idx - 1]
        semi = clean.find(";", idx)
        if semi == -1:
            break
        body_start = semi + 1
        end_m = _ENDMODULE_RE.search(clean, body_start)
        if not end_m:
            break
        body = clean[body_start : end_m.start()]
        mod = RawModule(name=mod_name)
        _parse_port_header(mod, header)
        _parse_module_body(mod, body)
        modules[mod_name] = mod
        pos = end_m.end()
    return modules


@dataclass
class ElaboratedPin:
    pin_name: str
    direction: PinDirection
    role: str
    net_name: str


@dataclass
class ElaboratedInstance:
    inst_name: str
    master: str
    logic_kind: str
    parent_hier: str
    pins: list[ElaboratedPin] = field(default_factory=list)


@dataclass
class ElaboratedNetlist:
    top_module: str
    ports: list[tuple[str, PinDirection, str]]  # (port_name, direction, canonical_net)
    instances: list[ElaboratedInstance]
    net_constants: dict[str, int]  # canonical_net -> 0 or 1
    hierarchy_counts: dict[str, int]
    logic_kind_counts: dict[str, int]
    cell_master_counts: dict[str, int]
    # Optional physical layout metadata populated when extracted from DEF+LEF (empty for pure Verilog)
    source_kind: str = "verilog"
    die_bbox_um: tuple[float, float, float, float] | None = None
    clock_nets: set[str] = field(default_factory=set)
    inst_coords_um: dict[str, tuple[float, float]] = field(default_factory=dict)
    port_coords_um: dict[str, tuple[float, float]] = field(default_factory=dict)
    pin_offsets_um: dict[tuple[str, str], tuple[float, float]] = field(default_factory=dict)


class _UnionFind:
    def __init__(self) -> None:
        self._parent: dict[str, str] = {}

    def find(self, x: str) -> str:
        p = self._parent.get(x, x)
        if p != x:
            p = self.find(p)
            self._parent[x] = p
        return p

    def union(self, a: str, b: str) -> None:
        ra, rb = self.find(a), self.find(b)
        if ra == rb:
            return
        # Prefer constants, then shorter (higher-level) net names as canonical representative
        if ra in ("__CONST_0__", "__CONST_1__"):
            self._parent[rb] = ra
        elif rb in ("__CONST_0__", "__CONST_1__"):
            self._parent[ra] = rb
        elif (ra.count("/"), len(ra), ra) <= (rb.count("/"), len(rb), rb):
            self._parent[rb] = ra
        else:
            self._parent[ra] = rb


def _select_top_module(modules: dict[str, RawModule], explicit_top: str | None) -> str:
    if explicit_top:
        if explicit_top not in modules:
            raise ValueError(f"Top module '{explicit_top}' not found in Verilog netlist.")
        return explicit_top
    if not modules:
        raise ValueError("No Verilog modules found in input.")
    instantiated: set[str] = set()
    for mod in modules.values():
        for inst in mod.instances:
            if inst.master in modules:
                instantiated.add(inst.master)
    roots = [name for name in modules if name not in instantiated]
    return roots[0] if roots else next(iter(modules))


def elaborate_verilog_modules(
    modules: dict[str, RawModule],
    cell_lib: CellMetaLibrary | None = None,
    *,
    top_module: str | None = None,
) -> ElaboratedNetlist:
    lib = cell_lib or CellMetaLibrary()
    top_name = _select_top_module(modules, top_module)
    top_mod = modules[top_name]

    uf = _UnionFind()
    raw_leaf_instances: list[ElaboratedInstance] = []

    def qual(prefix: str, sig: str) -> str:
        if sig in ("__CONST_0__", "__CONST_1__"):
            return sig
        return f"{prefix}/{sig}" if prefix else sig

    def walk(mod: RawModule, prefix: str, depth: int) -> None:
        if depth > 64:
            return
        for lhs, rhs in mod.assigns:
            uf.union(qual(prefix, lhs), qual(prefix, rhs))
        for inst in mod.instances:
            child_prefix = f"{prefix}/{inst.inst_name}" if prefix else inst.inst_name
            sub_mod = modules.get(inst.master)
            if sub_mod is not None:
                # Bridge parent net expression to submodule ports
                for pin_name, raw_expr in inst.connections:
                    parent_sigs = _parse_expr_signals(raw_expr)
                    if not parent_sigs:
                        continue
                    if pin_name in sub_mod.port_vectors:
                        msb, lsb = sub_mod.port_vectors[pin_name]
                        sub_bits = _expand_vector_name(pin_name, msb, lsb)
                        if len(parent_sigs) == 1 and len(sub_bits) > 1 and "[" not in parent_sigs[0] and not parent_sigs[0].startswith("__CONST_"):
                            parent_sigs = _expand_vector_name(parent_sigs[0], msb, lsb)
                        for sb, ps in zip(sub_bits, parent_sigs):
                            uf.union(qual(child_prefix, sb), qual(prefix, ps))
                    else:
                        uf.union(qual(child_prefix, pin_name), qual(prefix, parent_sigs[0]))
                walk(sub_mod, child_prefix, depth + 1)
            else:
                cmeta = lib.get_or_infer(inst.master)
                pins: list[ElaboratedPin] = []
                for pin_name, raw_expr in inst.connections:
                    sigs = _parse_expr_signals(raw_expr)
                    if not sigs:
                        continue
                    pm = lib.pin_meta(inst.master, pin_name)
                    if len(sigs) == 1:
                        pins.append(
                            ElaboratedPin(
                                pin_name=pin_name,
                                direction=pm.direction,
                                role=pm.role,
                                net_name=qual(prefix, sigs[0]),
                            )
                        )
                    else:
                        for bit_i, sig in enumerate(sigs):
                            pins.append(
                                ElaboratedPin(
                                    pin_name=f"{pin_name}[{bit_i}]",
                                    direction=pm.direction,
                                    role=pm.role,
                                    net_name=qual(prefix, sig),
                                )
                            )
                raw_leaf_instances.append(
                    ElaboratedInstance(
                        inst_name=child_prefix,
                        master=inst.master,
                        logic_kind=cmeta.logic_kind,
                        parent_hier=prefix,
                        pins=pins,
                    )
                )

    walk(top_mod, "", 0)

    # Canonicalize net names & collect constants/statistics
    net_constants: dict[str, int] = {}
    ports: list[tuple[str, PinDirection, str]] = []
    seen_ports: set[str] = set()
    for pname, pdir in top_mod.ports.items():
        if pname in seen_ports:
            continue
        seen_ports.add(pname)
        canon = uf.find(pname)
        if canon == "__CONST_0__":
            net_constants[pname] = 0
            canon = pname
        elif canon == "__CONST_1__":
            net_constants[pname] = 1
            canon = pname
        ports.append((pname, pdir, canon))

    hier_counts: Counter[str] = Counter()
    kind_counts: Counter[str] = Counter()
    master_counts: Counter[str] = Counter()

    for inst in raw_leaf_instances:
        hier_key = inst.parent_hier or "<top>"
        hier_counts[hier_key] += 1
        kind_counts[inst.logic_kind] += 1
        master_counts[inst.master] += 1
        for p in inst.pins:
            canon = uf.find(p.net_name)
            if canon == "__CONST_0__":
                net_constants["__CONST_0__"] = 0
            elif canon == "__CONST_1__":
                net_constants["__CONST_1__"] = 1
            p.net_name = canon
        if inst.logic_kind == "TIE_LO":
            for p in inst.pins:
                if p.direction == "OUTPUT":
                    net_constants[p.net_name] = 0
        elif inst.logic_kind == "TIE_HI":
            for p in inst.pins:
                if p.direction == "OUTPUT":
                    net_constants[p.net_name] = 1

    return ElaboratedNetlist(
        top_module=top_name,
        ports=ports,
        instances=raw_leaf_instances,
        net_constants=net_constants,
        hierarchy_counts=dict(hier_counts),
        logic_kind_counts=dict(kind_counts),
        cell_master_counts=dict(master_counts),
    )


def _serialize_cell_lib_overrides(
    cell_lib: CellMetaLibrary | None,
) -> dict[str, tuple[str, list[tuple[str, str, str]]]] | None:
    if cell_lib is None:
        return None
    raw_cells = getattr(cell_lib, "_cells", None)
    if not raw_cells:
        return None
    return {
        master: (
            cmeta.logic_kind,
            [(pname, pm.direction, pm.role) for pname, pm in cmeta.pins.items()],
        )
        for master, cmeta in raw_cells.items()
    }


def _elab_dict_to_netlist(res: dict) -> ElaboratedNetlist:
    instances = [
        ElaboratedInstance(
            inst_name=inst_name,
            master=master,
            logic_kind=logic_kind,
            parent_hier=parent_hier,
            pins=[
                ElaboratedPin(pin_name=pn, direction=pd, role=pr, net_name=nn)
                for pn, pd, pr, nn in raw_pins
            ],
        )
        for inst_name, master, logic_kind, parent_hier, raw_pins in res["instances"]
    ]
    return ElaboratedNetlist(
        top_module=res["top_module"],
        ports=list(res["ports"]),
        instances=instances,
        net_constants=dict(res["net_constants"]),
        hierarchy_counts=dict(res["hierarchy_counts"]),
        logic_kind_counts=dict(res["logic_kind_counts"]),
        cell_master_counts=dict(res["cell_master_counts"]),
    )


def parse_verilog_files(
    paths: Iterable[str | Path],
    cell_lib: CellMetaLibrary | None = None,
    *,
    top_module: str | None = None,
    workers: int | None = None,
) -> ElaboratedNetlist:
    path_list = [Path(p) for p in paths]
    rs_mod = get_rust_accel()
    if (
        rs_mod is not None
        and hasattr(rs_mod, "elaborate_verilog_files_rs")
        and path_list
        and all(p.is_file() for p in path_list)
    ):
        eff_workers = min(workers or (os.cpu_count() or 4), 16)
        res = rs_mod.elaborate_verilog_files_rs(
            [str(p) for p in path_list],
            top_module,
            _serialize_cell_lib_overrides(cell_lib),
            eff_workers,
        )
        return _elab_dict_to_netlist(res)
    merged: dict[str, RawModule] = {}
    if rs_mod is not None and hasattr(rs_mod, "prescan_verilog_files_rs") and path_list and all(p.is_file() for p in path_list):
        eff_workers = min(workers or (os.cpu_count() or 4), 16)
        raw_mods = rs_mod.prescan_verilog_files_rs([str(p) for p in path_list], eff_workers)
        for mod_name, header, stmts in raw_mods:
            norm_name = normalize_identifier(mod_name)
            mod = RawModule(name=norm_name)
            if header:
                _parse_port_header(mod, header)
            _parse_module_statements(mod, stmts)
            merged[norm_name] = mod
    else:
        for path in path_list:
            if path.suffix.lower() == ".gz":
                with gzip.open(path, "rt", encoding="utf-8", errors="replace") as fh:
                    text = fh.read()
            else:
                text = path.read_text(encoding="utf-8", errors="replace")
            merged.update(parse_verilog_modules(text))
    return elaborate_verilog_modules(merged, cell_lib=cell_lib, top_module=top_module)


def parse_verilog_text(
    text: str,
    cell_lib: CellMetaLibrary | None = None,
    *,
    top_module: str | None = None,
) -> ElaboratedNetlist:
    rs_mod = get_rust_accel()
    if rs_mod is not None and hasattr(rs_mod, "elaborate_verilog_text_rs"):
        res = rs_mod.elaborate_verilog_text_rs(
            text,
            top_module,
            _serialize_cell_lib_overrides(cell_lib),
        )
        return _elab_dict_to_netlist(res)
    modules = parse_verilog_modules(text)
    return elaborate_verilog_modules(modules, cell_lib=cell_lib, top_module=top_module)
