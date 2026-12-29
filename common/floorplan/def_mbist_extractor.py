"""Local Tessent MBIST netlist fanout extractor (native Rust solver) and BIST group summary helpers."""
from __future__ import annotations

from array import array
from hashlib import blake2b
import os
from pathlib import Path
import re
import sys

from ._rust_accel import require_rust_accel
from .def_components_parser import _MbistMasterIndex
from .models import (
    BistGroupSummary,
    FloorplanScene,
    MacroBox,
)

MBIST_MAX_FANOUT_DEPTH = 32  # Max combinational hop depth from Tessent MBIST controller outputs to SRAM pins
MBIST_MAX_INTERMEDIATE_FANOUT = 512  # Guard against chip-wide global nets on non-controller intermediate cells

_MBIST_SUFFIX_STR_RE = re.compile(r"_rtl_tessent_mbist_c(\d+)_controller_inst$", re.IGNORECASE)
_NATURAL_NUM_RE = re.compile(r"(\d+)")


def _natural_group_sort_key(name: str) -> tuple[tuple[int, int | str], ...]:
    return tuple((0, int(tok)) if tok.isdigit() else (1, tok) for tok in _NATURAL_NUM_RE.split(name) if tok)


def _compute_bist_summary(macros: list[MacroBox], die_bbox: tuple[float, float, float, float]) -> list[BistGroupSummary]:
    x0, y0, x1, y1 = die_bbox
    bist_groups: dict[str, list[MacroBox]] = {}
    for m in macros:
        if m.bist_group:
            bist_groups.setdefault(m.bist_group, []).append(m)
    die_diag_manhattan = max((x1 - x0) + (y1 - y0), 1.0)
    bist_summary: list[BistGroupSummary] = []
    for gname, members in sorted(bist_groups.items(), key=lambda kv: _natural_group_sort_key(kv[0])):
        g_llx = min(item.llx for item in members)
        g_lly = min(item.lly for item in members)
        g_urx = max(item.bbox()[2] for item in members)
        g_ury = max(item.bbox()[3] for item in members)
        centers = [((it.llx + it.bbox()[2]) * 0.5, (it.lly + it.bbox()[3]) * 0.5) for it in members]
        max_span = 0.0
        for i in range(len(centers)):
            for j in range(i + 1, len(centers)):
                dist = abs(centers[i][0] - centers[j][0]) + abs(centers[i][1] - centers[j][1])
                if dist > max_span:
                    max_span = dist
        ctrl = next((it.bist_controller for it in members if it.bist_controller), None)
        bist_summary.append(
            BistGroupSummary(
                bist_group=gname,
                controller=ctrl,
                member_count=len(members),
                bbox_um=(round(g_llx, 2), round(g_lly, 2), round(g_urx, 2), round(g_ury, 2)),
                max_manhattan_span_um=round(max_span, 2),
                dispersed_warning=len(members) > 1 and (max_span / die_diag_manhattan) > 0.45,
            )
        )
    return bist_summary


def _resolve_mbist_group_names(
    ctrl_to_num: dict[str, str],
    hierarchy_separator: str,
) -> dict[str, str]:
    """Map each Tessent controller module path to `MBIST_C<N>`, adding a prefix only on `<N>` collisions."""
    by_num: dict[str, list[str]] = {}
    for ctrl_path, num_str in ctrl_to_num.items():
        by_num.setdefault(num_str, []).append(ctrl_path)

    result: dict[str, str] = {}
    used_names: set[str] = set()
    for num_str, paths in sorted(by_num.items(), key=lambda kv: _natural_group_sort_key(kv[0])):
        base = f"MBIST_C{num_str}"
        if len(paths) == 1:
            result[paths[0]] = base
            used_names.add(base)
            continue

        sorted_paths = sorted(paths)
        raw_prefixes = [_MBIST_SUFFIX_STR_RE.sub("", p).strip(hierarchy_separator) for p in sorted_paths]
        seg_lists = [[s for s in pref.split(hierarchy_separator) if s] for pref in raw_prefixes]

        common_len = 0
        min_len = min((len(sl) for sl in seg_lists), default=0)
        while common_len < min_len and len({sl[common_len] for sl in seg_lists}) == 1:
            common_len += 1
        trimmed = [sl[common_len:] if len(sl) > common_len else sl[-1:] for sl in seg_lists]

        candidates = [t[0] if t else "" for t in trimmed]
        if len(set(candidates)) < len(sorted_paths):
            candidates = [hierarchy_separator.join(t) if t else raw_prefixes[i] for i, t in enumerate(trimmed)]

        for idx, (ctrl_path, cand) in enumerate(zip(sorted_paths, candidates)):
            label = f"{cand}_{base}" if cand else f"{base}_{idx + 1}"
            label = label[:120]
            if label in used_names:
                suffix = 2
                while f"{label[:112]}_{suffix}" in used_names:
                    suffix += 1
                label = f"{label[:112]}_{suffix}"
            result[ctrl_path] = label
            used_names.add(label)
    return result


def _inst_hash_blake2b(b: bytes) -> int:
    """Deterministic 64-bit signed hash matching Rust `util::inst_hash64`."""
    return int.from_bytes(blake2b(b, digest_size=8).digest(), "little", signed=True)


def _extract_tessent_bist_from_def_rust(
    def_path: Path,
    *,
    macros: list[MacroBox],
    controller_cells: dict[bytes, tuple[str, str]],
    net_ranges: list[tuple[int, int]],
    hierarchy_separator: str,
    workers: int | None,
    mbist_index: _MbistMasterIndex,
    seq_hashes_bytes: bytes,
    exc_hashes_bytes: bytes,
    exc_pids_bytes: bytes,
) -> dict[str, tuple[str, str]]:
    """Rust-accelerated parallel MBIST NETS fanout solver using deterministic blake2b instance hashes."""
    rs_mod = require_rust_accel()
    if not controller_cells or not macros:
        return {}
    if not net_ranges and not str(def_path).lower().endswith(".gz"):
        return {}

    target_sram_list: list[str] = []
    target_sram_bytes: list[bytes] = []
    seen_srams: set[str] = set()
    macro_seq = array("q")
    macro_exc_h = array("q")
    macro_exc_p = array("I")
    for m in macros:
        ib = m.inst_name.encode("utf-8")
        mh = _inst_hash_blake2b(ib)
        macro_seq.append(mh)
        macro_exc_h.append(mh)
        macro_exc_p.append(mbist_index.macro_pid(m.master))
        if m.kind == "sram" and not m.bist_group and m.inst_name not in seen_srams:
            seen_srams.add(m.inst_name)
            target_sram_list.append(m.inst_name)
            target_sram_bytes.append(ib)
    if not target_sram_list:
        return {}

    if sys.byteorder != "little":
        macro_seq.byteswap()
        macro_exc_h.byteswap()
        macro_exc_p.byteswap()
    all_seq_b = seq_hashes_bytes + macro_seq.tobytes()
    all_exc_h_b = exc_hashes_bytes + macro_exc_h.tobytes()
    all_exc_p_b = exc_pids_bytes + macro_exc_p.tobytes()

    ctrl_names = list(controller_cells.keys())
    ctrl_paths = [controller_cells[cn][0] for cn in ctrl_names]
    ctrl_to_num = {c_path: num_str for c_path, num_str in controller_cells.values()}
    profiles_in = [list(p) for p in mbist_index.profiles]
    uout_in = list(mbist_index.univ_out_upper)
    uin_in = list(mbist_index.univ_in_upper)
    eff_workers = min(workers or (os.cpu_count() or 4), 16)

    winners = rs_mod.solve_def_mbist_nets_rs(
        str(def_path),
        list(net_ranges),
        target_sram_bytes,
        ctrl_names,
        ctrl_paths,
        all_seq_b,
        all_exc_h_b,
        all_exc_p_b,
        profiles_in,
        uout_in,
        uin_in,
        bool(mbist_index.default_in_univ),
        MBIST_MAX_INTERMEDIATE_FANOUT,
        MBIST_MAX_FANOUT_DEPTH,
        eff_workers,
    )
    if not winners:
        return {}
    active_ctrl_to_num = {winner_ctrl: ctrl_to_num[winner_ctrl] for _, winner_ctrl in winners}
    group_names = _resolve_mbist_group_names(active_ctrl_to_num, hierarchy_separator)
    return {
        target_sram_list[s_idx]: (group_names[winner_ctrl], winner_ctrl[:256])
        for s_idx, winner_ctrl in winners
    }


def apply_bist_map_to_scene(
    scene: FloorplanScene,
    bist_map: dict[str, dict[str, str | None] | str] | None,
) -> FloorplanScene:
    """Attach/update BIST group assignments on an already-parsed FloorplanScene in O(macros) time."""
    if not bist_map:
        return scene
    bist_lookup: dict[str, tuple[str, str | None]] = {}
    for k, v in bist_map.items():
        clean_k = k.strip().replace("\\", "")
        if isinstance(v, str) and v.strip():
            bist_lookup[clean_k] = (v.strip(), None)
        elif isinstance(v, dict) and v.get("bist_group"):
            bist_lookup[clean_k] = (str(v["bist_group"]).strip(), str(v["controller"]).strip() if v.get("controller") else None)
    if not bist_lookup:
        return scene

    updated_macros: list[MacroBox] = []
    for m in scene.macros:
        entry = bist_lookup.get(m.inst_name)
        if entry:
            updated_macros.append(m.model_copy(update={"kind": "sram", "bist_group": entry[0], "bist_controller": entry[1]}))
        else:
            updated_macros.append(m)
    bist_summary = _compute_bist_summary(updated_macros, scene.die_bbox)
    new_stats = dict(scene.stats)
    new_stats["sram_count"] = sum(1 for m in updated_macros if m.kind == "sram")
    new_stats["bist_group_count"] = len(bist_summary)
    return scene.model_copy(update={"macros": updated_macros, "bist_summary": bist_summary, "stats": new_stats})
