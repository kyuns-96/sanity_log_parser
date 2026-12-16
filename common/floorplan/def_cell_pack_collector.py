"""Std-cell hierarchy accumulators, Cell Pack collectors, and Cell Name Pack finalizers.

Split out of `def_lef_parser.py` to isolate streaming std-cell aggregation and binary pack encoding.
"""
from __future__ import annotations

from array import array
import base64
from typing import Any

from ._pack_common import compute_lef_seed_sizes_dbu
from .cell_name_pack import (
    BuiltCellNamePack,
    build_cell_name_pack_from_parent_stream,
)
from .cell_pack import (
    BuiltCellPack,
    CELL_PACK_KIND_SHIFT,
    CELL_PACK_SIZE_MASK,
    CHUNK_GRID_SIZE,
    CellPackNode,
    MAX_HIER_DEPTH,
    MAX_HIER_NODES,
    MAX_NODE_DEPTH,
    MAX_SIZE_TABLE,
    MAX_SIZE_TABLE_V2,
    build_cell_pack_artifacts,
    compute_chunk_quantization,
)
from .classifier import (
    CELL_KIND_FF,
    CELL_KIND_LAT,
    CELL_KIND_STD,
)
from .models import MacroBox, ModuleRegionSummary
from .pin_pack import (
    BuiltPinPack,
    PIN_TEMPLATE_NONE,
    build_canonical_pin_templates,
    build_pin_pack_artifacts,
)

MODULE_TILE_GRID = 64  # 64x64 absolute area occupancy grid per std-cell hierarchy module
MODULE_TILE_COUNT = MODULE_TILE_GRID * MODULE_TILE_GRID
MAX_MOD_SAMPLES = 1200  # Keep 100% of cells for <= 1,200-cell modules; uniform reservoir for larger modules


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


class _CellPackCollector:
    """Per-worker std-cell bbox + 2-bit cell-kind (+ optional pin template/orient) collector (`array('H')` SoA)."""

    __slots__ = (
        "size_map",
        "size_list",
        "master_size_cache",
        "node_map",
        "node_keys",
        "node_counts",
        "node_areas",
        "node_ff_counts",
        "node_lat_counts",
        "chunks",
        "attr_chunks",
        "collect_pins",
        "master_map",
        "master_keys",
        "pin_chunks",
    )

    def __init__(self, *, collect_pins: bool = False) -> None:
        self.size_map: dict[tuple[int, int], int] = {}
        self.size_list: list[tuple[int, int]] = []
        self.master_size_cache: dict[tuple[bytes, bool], int] = {}
        self.node_map: dict[bytes, int] = {}
        self.node_keys: list[bytes] = []
        self.node_counts: list[int] = []
        self.node_areas: list[float] = []
        self.node_ff_counts: list[int] = []
        self.node_lat_counts: list[int] = []
        self.chunks: dict[tuple[int, int, int], tuple[array, array, array]] = {}
        self.attr_chunks: dict[tuple[int, int, int], bytearray] = {}
        self.collect_pins: bool = collect_pins
        self.master_map: dict[bytes, int] = {}
        self.master_keys: list[bytes] = []
        self.pin_chunks: dict[tuple[int, int, int], tuple[array, bytearray]] = {}

    def get_local_master_idx(self, master_b: bytes) -> int:
        mid = self.master_map.get(master_b)
        if mid is not None:
            return mid
        if len(self.master_keys) >= 65_534:
            return PIN_TEMPLATE_NONE
        mid = len(self.master_keys)
        self.master_map[master_b] = mid
        self.master_keys.append(master_b)
        return mid

    def get_size_idx(self, master_b: bytes, rotated: bool, w_um: float, h_um: float, dbu: float) -> int:
        key = (master_b, rotated)
        hit = self.master_size_cache.get(key)
        if hit is not None:
            return hit
        w_dbu = max(1, int(round((h_um if rotated else w_um) * dbu)))
        h_dbu = max(1, int(round((w_um if rotated else h_um) * dbu)))
        dim = (w_dbu, h_dbu)
        sid = self.size_map.get(dim)
        if sid is None:
            if len(self.size_list) < MAX_SIZE_TABLE_V2:
                sid = len(self.size_list)
                self.size_list.append(dim)
                self.size_map[dim] = sid
            else:
                sid = 0
        self.master_size_cache[key] = sid
        return sid

    def add_cell(
        self,
        node_key_b: bytes,
        cx: int,
        cy: int,
        x_q: int,
        y_q: int,
        sid: int,
        c_area: float,
        kind_code: int = CELL_KIND_STD,
        local_mid: int = PIN_TEMPLATE_NONE,
        orient_code: int = 0,
        cell_attr: int = 0,
    ) -> None:
        nid = self.node_map.get(node_key_b)
        if nid is None:
            nid = len(self.node_keys)
            self.node_map[node_key_b] = nid
            self.node_keys.append(node_key_b)
            self.node_counts.append(1)
            self.node_areas.append(c_area)
            self.node_ff_counts.append(1 if kind_code == CELL_KIND_FF else 0)
            self.node_lat_counts.append(1 if kind_code == CELL_KIND_LAT else 0)
        else:
            self.node_counts[nid] += 1
            self.node_areas[nid] += c_area
            if kind_code == CELL_KIND_FF:
                self.node_ff_counts[nid] += 1
            elif kind_code == CELL_KIND_LAT:
                self.node_lat_counts[nid] += 1
        packed_sid = ((kind_code & 3) << CELL_PACK_KIND_SHIFT) | (sid & CELL_PACK_SIZE_MASK)
        ckey = (nid, cx, cy)
        buf = self.chunks.get(ckey)
        if buf is None:
            xs = array("H", (x_q,))
            ys = array("H", (y_q,))
            ss = array("H", (packed_sid,))
            self.chunks[ckey] = (xs, ys, ss)
            self.attr_chunks[ckey] = bytearray((cell_attr & 0xFF,))
            if self.collect_pins:
                self.pin_chunks[ckey] = (array("H", (local_mid,)), bytearray((orient_code & 7,)))
        else:
            buf[0].append(x_q)
            buf[1].append(y_q)
            buf[2].append(packed_sid)
            self.attr_chunks[ckey].append(cell_attr & 0xFF)
            if self.collect_pins:
                pbuf = self.pin_chunks[ckey]
                pbuf[0].append(local_mid)
                pbuf[1].append(orient_code & 7)


class _CellNameCollector:
    """Memory-compact per-worker std-cell name + quantized coord + kind collector (zero per-cell Python str objects)."""

    __slots__ = ("parent_map", "parent_keys", "parent_leaf_blobs", "parent_xs", "parent_ys", "parent_kinds")

    def __init__(self) -> None:
        self.parent_map: dict[bytes, int] = {}
        self.parent_keys: list[bytes] = []
        self.parent_leaf_blobs: list[bytearray] = []
        self.parent_xs: list[array] = []
        self.parent_ys: list[array] = []
        self.parent_kinds: list[bytearray] = []

    def add_cell(self, raw_inst_b: bytes, sep_b: bytes, nx_q: int, ny_q: int, kind_code: int) -> None:
        last_sep = raw_inst_b.rfind(sep_b)
        if last_sep > 0:
            p_b = raw_inst_b[:last_sep]
            l_b = raw_inst_b[last_sep + len(sep_b) :]
            if not l_b:
                p_b = b""
                l_b = raw_inst_b
        else:
            p_b = b""
            l_b = raw_inst_b
        pid = self.parent_map.get(p_b)
        if pid is None:
            pid = len(self.parent_keys)
            self.parent_map[p_b] = pid
            self.parent_keys.append(p_b)
            lb = bytearray(l_b)
            lb.append(10)
            self.parent_leaf_blobs.append(lb)
            self.parent_xs.append(array("H", (nx_q,)))
            self.parent_ys.append(array("H", (ny_q,)))
            self.parent_kinds.append(bytearray((kind_code,)))
        else:
            lb = self.parent_leaf_blobs[pid]
            lb.extend(l_b)
            lb.append(10)
            self.parent_xs[pid].append(nx_q)
            self.parent_ys[pid].append(ny_q)
            self.parent_kinds[pid].append(kind_code)


def _finalize_cell_name_pack(
    collectors: list[_CellNameCollector],
    *,
    fp_ver: str,
    design_name: str,
    hier_separator: str,
    die_bbox_um: tuple[float, float, float, float],
    design_stage: str | None = None,
    workers: int | None = None,
) -> BuiltCellNamePack | None:
    """Merge per-worker name collectors deterministically (`workers=1 == workers=N`) into `DAFPNAME` v1."""
    if not collectors:
        return None

    parent_sources: dict[str, list[tuple[int, int]]] = {}
    for w_idx, col in enumerate(collectors):
        for l_pid, raw_pb in enumerate(col.parent_keys):
            if not raw_pb:
                clean_p = ""
            else:
                pb = raw_pb.replace(b"\\", b"") if b"\\" in raw_pb else raw_pb
                clean_p = pb.decode("utf-8", "replace").strip(hier_separator)
            parent_sources.setdefault(clean_p, []).append((w_idx, l_pid))

    if not parent_sources:
        return None

    sorted_parents = sorted(parent_sources.keys())

    def _iter_runs() -> Iterable[tuple[str, list[bytes], array, array, bytearray]]:
        for p_str in sorted_parents:
            srcs = parent_sources[p_str]
            leaves_raw: list[bytes] = []
            xs_all = array("H")
            ys_all = array("H")
            ks_all = bytearray()
            for w_idx, l_pid in srcs:
                col = collectors[w_idx]
                blob = col.parent_leaf_blobs[l_pid]
                if not blob:
                    continue
                if b"\\" in blob:
                    part_leaves = [lb.replace(b"\\", b"") for lb in bytes(blob[:-1]).split(b"\n")]
                else:
                    part_leaves = bytes(blob[:-1]).split(b"\n")
                leaves_raw.extend(part_leaves)
                xs_all.extend(col.parent_xs[l_pid])
                ys_all.extend(col.parent_ys[l_pid])
                ks_all.extend(col.parent_kinds[l_pid])
                # Free per-parent buffers immediately as we stream to keep peak RAM bounded
                col.parent_leaf_blobs[l_pid] = bytearray()
                col.parent_xs[l_pid] = array("H")
                col.parent_ys[l_pid] = array("H")
                col.parent_kinds[l_pid] = bytearray()

            n = len(leaves_raw)
            if n == 0:
                continue
            if n == 1:
                yield (p_str, leaves_raw, xs_all, ys_all, ks_all)
                continue
            tuples = sorted(zip(leaves_raw, xs_all, ys_all, ks_all))
            s_leaves = [t[0] for t in tuples]
            s_xs = array("H", (t[1] for t in tuples))
            s_ys = array("H", (t[2] for t in tuples))
            s_ks = bytearray(t[3] for t in tuples)
            yield (p_str, s_leaves, s_xs, s_ys, s_ks)

    return build_cell_name_pack_from_parent_stream(
        fp_ver=fp_ver,
        design_name=design_name,
        hier_separator=hier_separator,
        die_bbox_um=die_bbox_um,
        sorted_parent_runs=_iter_runs(),
        design_stage=design_stage,
        workers=workers,
    )


def _finalize_cell_and_pin_pack(
    collectors: list[_CellPackCollector],
    *,
    fp_ver: str,
    design_name: str,
    dbu: int,
    die_bbox_dbu: tuple[int, int, int, int],
    hier_separator: str,
    hier_depth: int,
    design_stage: str | None = None,
    preserved_paths: set[str] | None = None,
    lef_macros: dict[str, dict[str, Any]] | None = None,
    macros: list[MacroBox] | None = None,
    include_pin_pack: bool = False,
    workers: int | None = None,
) -> tuple[BuiltCellPack | None, BuiltPinPack | None]:
    """Merge per-worker collectors deterministically (workers=1 == workers=N) into `DAFPCELL` v2 + `DAFPPIN1` v1."""
    has_std_collectors = bool(collectors)
    all_dims: set[tuple[int, int]] = set()
    for col in collectors:
        all_dims.update(col.size_list)

    # Edge case: no std cells, only Hard Macros with LEF pin geometry
    if not has_std_collectors or not all_dims:
        if include_pin_pack and lef_macros and macros:
            used_macro_masters = {m.master for m in macros if m.master in lef_macros}
            pin_dbu = max(
                max(1, int(dbu)),
                max((int(round(float(lef_macros[m].get("lef_units_dbu") or dbu))) for m in used_macro_masters), default=int(dbu)),
            )
            pin_layers, coord_gcd, templates_dbu, master_to_tid = build_canonical_pin_templates(
                used_macro_masters,
                lef_macros,
                dbu=pin_dbu,
            )
            macro_tids = [master_to_tid.get(m.master, -1) for m in macros]
            built_pin = build_pin_pack_artifacts(
                fp_ver=fp_ver,
                design_name=design_name,
                dbu=pin_dbu,
                pin_layers=pin_layers,
                coord_gcd_dbu=coord_gcd,
                templates_dbu=templates_dbu,
                chunk_blocks=[],
                macro_templates=macro_tids,
                mapped_cell_count=0,
                cell_pack_id=None,
                design_stage=design_stage,
            )
            return None, built_pin
        return None, None

    # 1. Global ECO-stable LEF-seeded size table (capped at MAX_SIZE_TABLE_V2 so top 2 bits carry cell_kind)
    seeded = compute_lef_seed_sizes_dbu(lef_macros, dbu, cap=MAX_SIZE_TABLE_V2)
    seeded_set = set(seeded)
    extra_dims = sorted(d for d in all_dims if d not in seeded_set)
    size_table_dbu = (seeded + extra_dims)[:MAX_SIZE_TABLE_V2]
    global_size_idx = {dim: idx for idx, dim in enumerate(size_table_dbu)}

    # 2. Clean node paths & aggregate direct stats (including FF / LAT counts)
    direct_counts: dict[str, int] = {}
    direct_areas: dict[str, float] = {}
    direct_ff_counts: dict[str, int] = {}
    direct_lat_counts: dict[str, int] = {}
    worker_clean_paths: list[list[str]] = []
    for col in collectors:
        clean_list: list[str] = []
        for idx, raw_b in enumerate(col.node_keys):
            if raw_b == b"(top)":
                path = "(top)"
            else:
                s = raw_b.replace(b"\\", b"").decode("utf-8", "replace").strip(hier_separator)
                path = s if s else "(top)"
            clean_list.append(path)
            direct_counts[path] = direct_counts.get(path, 0) + col.node_counts[idx]
            direct_areas[path] = direct_areas.get(path, 0.0) + col.node_areas[idx]
            direct_ff_counts[path] = direct_ff_counts.get(path, 0) + col.node_ff_counts[idx]
            direct_lat_counts[path] = direct_lat_counts.get(path, 0) + col.node_lat_counts[idx]
        worker_clean_paths.append(clean_list)

    if not direct_counts:
        return None, None

    # 3. Expand ancestor paths (normal nodes up to hier_depth; preserved controller nodes up to MAX_NODE_DEPTH)
    preserved_norm: set[str] = set()
    for pp in preserved_paths or ():
        clean_pp = pp.strip(hier_separator)
        if not clean_pp:
            continue
        pp_segs = [seg for seg in clean_pp.split(hier_separator) if seg]
        if 1 <= len(pp_segs) <= MAX_NODE_DEPTH:
            for d in range(1, len(pp_segs) + 1):
                preserved_norm.add(hier_separator.join(pp_segs[:d]))

    all_paths: set[str] = set()
    for p in direct_counts:
        if p == "(top)":
            all_paths.add("(top)")
            continue
        segs = [seg for seg in p.split(hier_separator) if seg]
        if not segs:
            all_paths.add("(top)")
            continue
        max_d = min(len(segs), MAX_NODE_DEPTH) if p in preserved_norm else min(len(segs), hier_depth)
        for d in range(1, max_d + 1):
            all_paths.add(hier_separator.join(segs[:d]))

    def _path_depth(p: str) -> int:
        return 0 if p == "(top)" else p.count(hier_separator) + 1

    # Enforce MAX_HIER_NODES cap (keep preserved controller paths + ancestors + largest nodes by area)
    if len(all_paths) > MAX_HIER_NODES:
        subtree_area: dict[str, float] = {}
        for p, area in direct_areas.items():
            if p == "(top)":
                subtree_area["(top)"] = subtree_area.get("(top)", 0.0) + area
                continue
            segs = [seg for seg in p.split(hier_separator) if seg]
            max_d = min(len(segs), MAX_NODE_DEPTH) if p in preserved_norm else min(len(segs), hier_depth)
            for d in range(1, max_d + 1):
                anc = hier_separator.join(segs[:d])
                subtree_area[anc] = subtree_area.get(anc, 0.0) + area
        ranked = sorted(
            all_paths,
            key=lambda p: (0 if p in preserved_norm else 1, _path_depth(p), -subtree_area.get(p, 0.0), p),
        )
        kept_set: set[str] = set()
        for p in ranked:
            if len(kept_set) >= MAX_HIER_NODES:
                break
            kept_set.add(p)
        kept_set.add("(top)")
    else:
        kept_set = all_paths

    def _resolve_kept(p: str) -> str:
        if p in kept_set:
            return p
        if p != "(top)":
            segs = [seg for seg in p.split(hier_separator) if seg]
            for d in range(len(segs) - 1, 0, -1):
                anc = hier_separator.join(segs[:d])
                if anc in kept_set:
                    return anc
        return "(top)"

    # Recompute direct stats after optional overflow folding
    folded_counts: dict[str, int] = {p: 0 for p in kept_set}
    folded_areas: dict[str, float] = {p: 0.0 for p in kept_set}
    folded_ff_counts: dict[str, int] = {p: 0 for p in kept_set}
    folded_lat_counts: dict[str, int] = {p: 0 for p in kept_set}
    for p, cnt in direct_counts.items():
        target = _resolve_kept(p)
        folded_counts[target] = folded_counts.get(target, 0) + cnt
        folded_areas[target] = folded_areas.get(target, 0.0) + direct_areas.get(p, 0.0)
        folded_ff_counts[target] = folded_ff_counts.get(target, 0) + direct_ff_counts.get(p, 0)
        folded_lat_counts[target] = folded_lat_counts.get(target, 0) + direct_lat_counts.get(p, 0)

    ordered_paths = sorted(kept_set, key=lambda p: (_path_depth(p), p))
    path_to_gid = {p: idx for idx, p in enumerate(ordered_paths)}
    nodes: list[CellPackNode] = []
    for gid, p in enumerate(ordered_paths):
        if p == "(top)":
            parent_gid = -1
            name = "(top)"
            depth = 0
        else:
            last_sep = p.rfind(hier_separator)
            if last_sep > 0:
                parent_path = p[:last_sep]
                parent_gid = path_to_gid.get(parent_path, -1)
                name = p[last_sep + len(hier_separator) :]
            else:
                parent_gid = -1
                name = p
            depth = _path_depth(p)
        nodes.append(
            CellPackNode(
                id=gid,
                parent=parent_gid,
                name=name[:256] or "(top)",
                path=p[:512],
                depth=depth,
                cell_count=folded_counts.get(p, 0),
                cell_area_um2=round(folded_areas.get(p, 0.0), 2),
                ff_count=folded_ff_counts.get(p, 0),
                lat_count=folded_lat_counts.get(p, 0),
            )
        )

    # 3b. Optional canonical pin template table across actually used std-cell & Hard Macro masters
    build_pins = bool(include_pin_pack and lef_macros and any(col.collect_pins for col in collectors))
    pin_layers: list[str] = []
    pin_coord_gcd = 1
    pin_dbu = max(1, int(dbu))
    templates_dbu: list[Any] = []
    master_to_tid: dict[str, int] = {}
    worker_master_remaps: list[list[int]] = []
    if build_pins and lef_macros is not None:
        used_masters: set[str] = set()
        worker_clean_masters: list[list[str]] = []
        for col in collectors:
            cm_list: list[str] = []
            for raw_mb in col.master_keys:
                raw_ms = raw_mb.decode("utf-8", "replace")
                clean_ms = raw_mb.replace(b"\\", b"").decode("utf-8", "replace") if b"\\" in raw_mb else raw_ms
                chosen = clean_ms if clean_ms in lef_macros else raw_ms
                cm_list.append(chosen)
                if chosen in lef_macros:
                    used_masters.add(chosen)
            worker_clean_masters.append(cm_list)
        for m in macros or ():
            if m.master in lef_macros:
                used_masters.add(m.master)
        max_lef_dbu = max(
            (int(round(float(lef_macros[m].get("lef_units_dbu") or dbu))) for m in used_masters if m in lef_macros),
            default=int(dbu),
        )
        pin_dbu = max(max(1, int(dbu)), max_lef_dbu)
        pin_layers, pin_coord_gcd, templates_dbu, master_to_tid = build_canonical_pin_templates(
            used_masters,
            lef_macros,
            dbu=pin_dbu,
            seed_core_masters=True,
        )
        if not templates_dbu:
            build_pins = False
        else:
            for cm_list in worker_clean_masters:
                worker_master_remaps.append([master_to_tid.get(ms, PIN_TEMPLATE_NONE) for ms in cm_list])

    # 4. Merge chunks into global `(global_nid, cx, cy)` preserving top 2-bit `cell_kind` in `size_idx` & v3 `u8 attr`
    merged_chunks: dict[tuple[int, int, int], tuple[array, array, array]] = {}
    merged_attr_chunks: dict[tuple[int, int, int], bytearray] = {}
    merged_pin_chunks: dict[tuple[int, int, int], tuple[array, bytearray]] | None = {} if build_pins else None
    mapped_cell_count = 0
    kind_mask = ~CELL_PACK_SIZE_MASK & 0xFFFF
    for w_idx, (col, clean_paths) in enumerate(zip(collectors, worker_clean_paths)):
        size_remap = [global_size_idx.get(dim, 0) for dim in col.size_list]
        identity_sizes = all(size_remap[i] == i for i in range(len(size_remap)))
        size_lut: list[int] | None = None
        if not identity_sizes:
            max_local_sz = len(size_remap)
            size_lut = [0] * (0xC000 + max_local_sz)
            for k_bits in (0, 0x4000, 0x8000, 0xC000):
                for l_i, g_i in enumerate(size_remap):
                    size_lut[k_bits | l_i] = k_bits | g_i
        node_remap = [path_to_gid[_resolve_kept(p)] for p in clean_paths]
        m_remap = worker_master_remaps[w_idx] if build_pins else []
        m_remap_get = m_remap.__getitem__ if m_remap else None
        size_lut_get = size_lut.__getitem__ if size_lut is not None else None
        for (lnid, cx, cy), (xs, ys, ss) in col.chunks.items():
            gnid = node_remap[lnid]
            gkey = (gnid, cx, cy)
            remapped_ss = ss if identity_sizes else array("H", map(size_lut_get, ss))  # type: ignore[arg-type]
            dst = merged_chunks.get(gkey)
            src_attrs = col.attr_chunks.get((lnid, cx, cy))
            if src_attrs is None or len(src_attrs) != len(xs):
                src_attrs = bytearray(len(xs))
            if dst is None:
                merged_chunks[gkey] = (xs, ys, remapped_ss)
                merged_attr_chunks[gkey] = bytearray(src_attrs)
            else:
                dst[0].extend(xs)
                dst[1].extend(ys)
                dst[2].extend(remapped_ss)
                merged_attr_chunks[gkey].extend(src_attrs)

            if merged_pin_chunks is not None:
                p_src = col.pin_chunks.get((lnid, cx, cy))
                if p_src is not None:
                    raw_mids, raw_orients = p_src
                    if m_remap_get is not None:
                        remapped_tids = array("H", map(m_remap_get, raw_mids))
                    else:
                        remapped_tids = array("H", [PIN_TEMPLATE_NONE]) * len(raw_mids)
                    mapped_cell_count += len(remapped_tids) - remapped_tids.count(PIN_TEMPLATE_NONE)
                    pdst = merged_pin_chunks.get(gkey)
                    if pdst is None:
                        merged_pin_chunks[gkey] = (remapped_tids, bytearray(raw_orients))
                    else:
                        pdst[0].extend(remapped_tids)
                        pdst[1].extend(raw_orients)
                else:
                    n_c = len(xs)
                    empty_tids = array("H", [PIN_TEMPLATE_NONE]) * n_c
                    empty_ors = bytearray(n_c)
                    pdst = merged_pin_chunks.get(gkey)
                    if pdst is None:
                        merged_pin_chunks[gkey] = (empty_tids, empty_ors)
                    else:
                        pdst[0].extend(empty_tids)
                        pdst[1].extend(empty_ors)

    pin_blocks_out: list[tuple[int, int, int, bytes, int, int]] | None = [] if build_pins else None
    built_cell_pack = build_cell_pack_artifacts(
        fp_ver=fp_ver,
        design_name=design_name,
        dbu=dbu,
        die_bbox_dbu=die_bbox_dbu,
        hier_separator=hier_separator,
        hier_depth=hier_depth,
        size_table_dbu=size_table_dbu,
        nodes=nodes,
        chunks_by_key=merged_chunks,
        design_stage=design_stage,
        has_cell_kinds=True,
        attrs_by_key=merged_attr_chunks,
        pin_chunks_by_key=merged_pin_chunks,
        pin_blocks_out=pin_blocks_out,
        workers=workers,
    )

    built_pin_pack: BuiltPinPack | None = None
    if build_pins and pin_blocks_out is not None:
        macro_tids = [master_to_tid.get(m.master, -1) for m in (macros or ())]
        node_paths_map = {nd.id: nd.path for nd in nodes}
        built_pin_pack = build_pin_pack_artifacts(
            fp_ver=fp_ver,
            design_name=design_name,
            dbu=pin_dbu,
            pin_layers=pin_layers,
            coord_gcd_dbu=pin_coord_gcd,
            templates_dbu=templates_dbu,
            chunk_blocks=pin_blocks_out,
            macro_templates=macro_tids,
            mapped_cell_count=mapped_cell_count,
            cell_pack_id=built_cell_pack.index.pack_id,
            design_stage=design_stage,
            node_paths=node_paths_map,
        )

    return built_cell_pack, built_pin_pack


def _finalize_cell_pack(
    collectors: list[_CellPackCollector],
    *,
    fp_ver: str,
    design_name: str,
    dbu: int,
    die_bbox_dbu: tuple[int, int, int, int],
    hier_separator: str,
    hier_depth: int,
    design_stage: str | None = None,
    preserved_paths: set[str] | None = None,
) -> BuiltCellPack | None:
    """Backward-compatible wrapper returning `BuiltCellPack | None`."""
    cp, _ = _finalize_cell_and_pin_pack(
        collectors,
        fp_ver=fp_ver,
        design_name=design_name,
        dbu=dbu,
        die_bbox_dbu=die_bbox_dbu,
        hier_separator=hier_separator,
        hier_depth=hier_depth,
        design_stage=design_stage,
        preserved_paths=preserved_paths,
        include_pin_pack=False,
    )
    return cp
