"""DEF + LEF(+ optional Liberty) Netlist Pack Builder backed by `_floorplan_rs` (`RsNetlistStore`)."""
from __future__ import annotations

import os
from pathlib import Path
from typing import Any, Callable, Sequence

from common.floorplan._rust_accel import require_rust_accel
from common.floorplan.classifier import CELL_KIND_FF, CELL_KIND_LAT
from common.floorplan.models import FloorplanScene
from common.floorplan.pin_pack import ORIENT_TO_CODE

from .cell_meta import CellMetaLibrary
from .netlist_pack import (
    LOGIC_KIND_TO_CODE,
    NETLIST_L0_PROMOTE_RATIO,
    NETLIST_MAX_OVERLAY_DEPTH,
    NetlistOverlayRef,
    NetlistPackIndex,
    PIN_DIR_TO_CODE,
    PIN_ROLE_TO_CODE,
    assemble_netlist_pack_from_rust,
    select_netlist_overlay_anchor,
)


def build_def_netlist_pack(
    def_path: Path,
    *,
    pack_id: str,
    design_stage: str = "",
    source_label: str = "",
    lef_macros: dict[str, dict[str, Any]] | None = None,
    cell_lib: CellMetaLibrary | None = None,
    scene: FloorplanScene | None = None,
    def_section_index: Any = None,
    include_clock_nets: bool = True,
    max_net_pins: int = 8192,
    workers: int | None = None,
    overlay_anchors: Sequence[dict[str, Any]] | None = None,
    fetch_digest_shards: Callable[[Sequence[str]], list[bytes] | None] | None = None,
    build_digest: bool = False,
    max_overlay_depth: int = NETLIST_MAX_OVERLAY_DEPTH,
    l0_promote_ratio: float = NETLIST_L0_PROMOTE_RATIO,
    overlay_extras_out: dict[str, Any] | None = None,
) -> tuple[bytes, list[bytes], NetlistPackIndex]:
    """Build unified `DAFPNETL` v2 CDC/CAS pack directly from DEF+LEF(+Liberty) using Rust Rayon."""
    if not def_path.is_file():
        raise FileNotFoundError(str(def_path))
    rs_mod = require_rust_accel()
    lef = lef_macros or {}
    lib = cell_lib or CellMetaLibrary()

    lef_sizes: dict[str, tuple[float, float]] = {}
    lef_is_block: list[str] = []
    lef_pin_dirs: dict[str, dict[str, int]] = {}
    lef_pin_centers: dict[str, dict[str, tuple[float, float]]] = {}
    lef_cell_kinds: dict[str, int] = {}

    for mname, info in lef.items():
        lef_sizes[mname] = (float(info.get("width") or 0.0), float(info.get("height") or 0.0))
        if str(info.get("class") or "").upper() in ("BLOCK", "PAD", "RING"):
            lef_is_block.append(mname)
        pdict: dict[str, int] = {}
        for ps in info.get("pin_shapes") or ():
            if len(ps) >= 2:
                dc = int(ps[1]) & 0x3
                pdict[str(ps[0])] = (1, 2, 3, 3)[dc]
        for pnm in info.get("input_pins") or ():
            pdict.setdefault(str(pnm), 1)
        for pnm in info.get("output_pins") or ():
            s = str(pnm)
            pdict[s] = 3 if pdict.get(s) == 1 else 2
        if pdict:
            lef_pin_dirs[mname] = pdict
        pc = info.get("pin_centers")
        if isinstance(pc, dict) and pc:
            lef_pin_centers[mname] = {
                str(pn): (float(v[0]), float(v[1]))
                for pn, v in pc.items()
                if isinstance(v, (tuple, list)) and len(v) >= 2
            }
        ck = info.get("cell_kind")
        if ck == CELL_KIND_FF or ck == "ff":
            lef_cell_kinds[mname] = 1
        elif ck == CELL_KIND_LAT or ck == "lat":
            lef_cell_kinds[mname] = 2
        elif info.get("is_sequential"):
            lef_cell_kinds[mname] = 1

    lib_logic_kinds: dict[str, int] = {}
    lib_pin_meta: dict[str, dict[str, tuple[int, int]]] = {}
    for mname, cm in getattr(lib, "_cells", {}).items():
        if cm.logic_kind and cm.logic_kind != "UNKNOWN":
            lib_logic_kinds[mname] = LOGIC_KIND_TO_CODE.get(cm.logic_kind, 0)
        if cm.pins:
            lib_pin_meta[mname] = {
                pn: (PIN_DIR_TO_CODE.get(pm.direction, 0), PIN_ROLE_TO_CODE.get(pm.role, 0))
                for pn, pm in cm.pins.items()
            }

    scene_macros: list[tuple[str, str, float, float, float, float, int]] = []
    scene_ports: list[tuple[str, int, float, float]] = []
    top_module = scene.design_name if scene is not None else def_path.stem.removesuffix(".def")
    dbu = float(scene.stats.get("dbu_per_micron") or 1000.0) if scene is not None else 1000.0
    if def_section_index is not None and getattr(def_section_index, "dbu", 0):
        dbu = float(def_section_index.dbu)
    die_bbox = scene.die_bbox if scene is not None else None
    if scene is not None:
        for m in scene.macros:
            scene_macros.append(
                (m.inst_name, m.master, float(m.llx), float(m.lly), float(m.width), float(m.height), ORIENT_TO_CODE.get(m.orient, 0))
            )
        for p in scene.pins:
            pdc = PIN_DIR_TO_CODE.get(p.direction, 3) if p.direction in ("INPUT", "OUTPUT", "INOUT") else 3
            scene_ports.append((p.name, pdc, float(p.x), float(p.y)))

    comp_ranges = list(getattr(def_section_index, "comp_ranges", ()) or ()) if (def_section_index is not None and not getattr(def_section_index, "is_gz", False)) else []
    pin_ranges = list(getattr(def_section_index, "pin_ranges", ()) or ()) if (def_section_index is not None and not getattr(def_section_index, "is_gz", False)) else []
    net_ranges = list(getattr(def_section_index, "net_ranges", ()) or ()) if (def_section_index is not None and not getattr(def_section_index, "is_gz", False)) else []
    eff_workers = min(workers or (os.cpu_count() or 4), 16)

    if overlay_anchors or build_digest:
        rs_store = rs_mod.parse_def_netlist_store_rs(
            str(def_path),
            comp_ranges,
            pin_ranges,
            net_ranges,
            lef_sizes,
            lef_is_block,
            lef_pin_dirs,
            lef_pin_centers,
            lef_cell_kinds,
            lib_logic_kinds,
            lib_pin_meta,
            scene_macros,
            scene_ports,
            top_module,
            dbu,
            die_bbox,
            bool(include_clock_nets),
            int(max_net_pins),
            eff_workers,
        )
        best_anc, best_plan, ov_reason = select_netlist_overlay_anchor(
            rs_store,
            overlay_anchors=overlay_anchors,
            fetch_digest_shards=fetch_digest_shards,
            source_kind="def",
            max_overlay_depth=max_overlay_depth,
            l0_promote_ratio=l0_promote_ratio,
            workers=eff_workers,
        )
        eff_max = max(0, min(8, int(max_overlay_depth)))
        new_depth = (int(best_anc["depth"]) + 1) if (best_anc is not None and best_plan is not None) else 0
        want_dig = bool(build_digest) and (new_depth == 0 or new_depth < eff_max)
        rs_out = rs_store.encode_pack(best_plan, want_dig, new_depth, eff_workers)
        overlay_ref: NetlistOverlayRef | None = None
        if best_anc is not None and best_plan is not None:
            tomb_b = bytes(best_plan.tombstone_bytes)
            overlay_ref = NetlistOverlayRef(
                parent_index_sha256=str(best_anc["index_sha256"]),
                base_index_sha256=str(best_anc["base_index_sha256"]),
                depth=new_depth,
                ancestor_layer_net_counts=list(best_plan.ancestor_net_counts),
                ancestor_layer_orphan_counts=list(best_plan.ancestor_orphan_counts),
                tombstone_sha256=str(best_plan.tombstone_sha256),
                tombstone_byte_length=len(tomb_b),
                own_net_count=int(rs_out["own_net_count"]),
                own_orphan_count=int(rs_out["own_orphan_count"]),
                unchanged_net_count=int(best_plan.unchanged_nets),
                changed_net_count=int(best_plan.changed_nets),
                deleted_net_count=int(best_plan.deleted_nets),
                parent_fp_ver=best_anc.get("fp_ver"),
            )
        if overlay_extras_out is not None:
            overlay_extras_out["tombstone_sha256"] = str(best_plan.tombstone_sha256) if overlay_ref is not None else None
            overlay_extras_out["tombstone_bytes"] = bytes(best_plan.tombstone_bytes) if overlay_ref is not None else None
            overlay_extras_out["digest_shards"] = [
                (str(ds), bytes(db), int(dc)) for ds, db, dc in (rs_out.get("digest_shards") or [])
            ]
            overlay_extras_out["overlay_stats"] = {
                "mode": "overlay" if overlay_ref is not None else "base",
                "reason": ov_reason,
                "depth": new_depth,
                "own_net_count": int(rs_out["own_net_count"]),
                "own_orphan_count": int(rs_out["own_orphan_count"]),
                "digest_shard_count": len(overlay_extras_out["digest_shards"]),
            }
        return assemble_netlist_pack_from_rust(
            rs_out,
            pack_id=pack_id,
            design_stage=design_stage,
            source_label=source_label,
            overlay=overlay_ref,
        )

    rs_out = rs_mod.build_def_netlist_pack_rs(
        str(def_path),
        comp_ranges,
        pin_ranges,
        net_ranges,
        lef_sizes,
        lef_is_block,
        lef_pin_dirs,
        lef_pin_centers,
        lef_cell_kinds,
        lib_logic_kinds,
        lib_pin_meta,
        scene_macros,
        scene_ports,
        top_module,
        dbu,
        die_bbox,
        bool(include_clock_nets),
        int(max_net_pins),
        eff_workers,
    )
    return assemble_netlist_pack_from_rust(
        rs_out,
        pack_id=pack_id,
        design_stage=design_stage,
        source_label=source_label,
    )
