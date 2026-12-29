"""Gate-Level Verilog Netlist Parser and Hierarchical Elaborator backed by `_floorplan_rs`."""
from __future__ import annotations

from dataclasses import dataclass, field
import os
from pathlib import Path
from typing import Iterable

from common.floorplan._rust_accel import require_rust_accel
from .cell_meta import CellMetaLibrary, PinDirection


def normalize_identifier(raw: str) -> str:
    s = raw.strip()
    if s.startswith("\\"):
        s = s[1:].rstrip()
    return s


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
    source_kind: str = "verilog"
    die_bbox_um: tuple[float, float, float, float] | None = None
    clock_nets: set[str] = field(default_factory=set)
    inst_coords_um: dict[str, tuple[float, float]] = field(default_factory=dict)
    port_coords_um: dict[str, tuple[float, float]] = field(default_factory=dict)
    pin_offsets_um: dict[tuple[str, str], tuple[float, float]] = field(default_factory=dict)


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
    if not path_list:
        raise ValueError("No Verilog modules found in input.")
    for p in path_list:
        if not p.is_file():
            raise FileNotFoundError(str(p))
    rs_mod = require_rust_accel()
    eff_workers = min(workers or (os.cpu_count() or 4), 16)
    res = rs_mod.elaborate_verilog_files_rs(
        [str(p) for p in path_list],
        top_module,
        _serialize_cell_lib_overrides(cell_lib),
        eff_workers,
    )
    return _elab_dict_to_netlist(res)


def parse_verilog_text(
    text: str,
    cell_lib: CellMetaLibrary | None = None,
    *,
    top_module: str | None = None,
) -> ElaboratedNetlist:
    rs_mod = require_rust_accel()
    res = rs_mod.elaborate_verilog_text_rs(
        text,
        top_module,
        _serialize_cell_lib_overrides(cell_lib),
    )
    return _elab_dict_to_netlist(res)
