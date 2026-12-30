"""Combi / F/F / Latch / Clock cell composition summary & DAFPCELL v2/v3 streaming aggregator.

Neutral module inside `common/floorplan/`: shared by VWP DEF/LEF extraction (`def_lef_parser.py`)
and OA Floorplan Review on-demand composition API (`oa/floorplan/cell_composition_service.py`)
so newly extracted chips (0ms precomputed) and already-uploaded DAFPCELL v2/v3 chips (Rust-scanned
and cached) return one identical schema.
"""
from __future__ import annotations

import struct
from typing import Any, Sequence
import zlib

from ._rust_accel import get_rust_accel
from .cell_pack import CELL_PACK_CLOCK_BIT, CELL_PACK_KIND_SHIFT, CELL_PACK_SIZE_MASK

KIND_BUCKET_ORDER: tuple[str, ...] = ("comb", "ff", "lat", "clk")

# Matches `cell_pack_rs::VT_RASTER_CHANNELS` / `_VT_CLASS_TO_CODE`
_VT_IDX_NAMES: tuple[str, ...] = (
    "other",
    "lvt",
    "rvt",
    "hvt",
    "slvt",
    "lvt_llp",
    "rvt_llp",
    "hvt_llp",
    "slvt_llp",
)
# Matches `cell_pack_rs` drive codes: 0=other, 1=sub1x, 2=d1_d3, 3=d4_d7, 4=d8_plus
_DRV_IDX_NAMES: tuple[str, ...] = ("other", "sub1x", "d1_d3", "d4_d7", "d8_plus")


def _r2(val: float) -> float:
    return round(float(val), 2)


def _pct(num: float, den: float) -> float | None:
    if den <= 0.0:
        return None
    return round(min(100.0, max(0.0, (num / den) * 100.0)), 2)


def _vth_pct_dict(vt_areas: Sequence[float], total_area: float) -> dict[str, float] | None:
    if total_area <= 0.0 or len(vt_areas) < 9:
        return None
    classified = sum(float(vt_areas[i]) for i in range(1, 9))
    if classified <= 0.0:
        return None
    lvt_reg = float(vt_areas[1])
    rvt_reg = float(vt_areas[2])
    hvt_reg = float(vt_areas[3])
    slvt_reg = float(vt_areas[4])
    lvt_llp = float(vt_areas[5])
    rvt_llp = float(vt_areas[6])
    hvt_llp = float(vt_areas[7])
    slvt_llp = float(vt_areas[8])
    out: dict[str, float] = {
        "classified_pct": round(min(100.0, (classified / total_area) * 100.0), 1),
        "lvt_all_pct": round(((lvt_reg + lvt_llp + slvt_reg + slvt_llp) / total_area) * 100.0, 1),
        "lvt_pct": round((lvt_reg / total_area) * 100.0, 1),
        "rvt_pct": round((rvt_reg / total_area) * 100.0, 1),
        "hvt_pct": round((hvt_reg / total_area) * 100.0, 1),
    }
    if slvt_reg > 0.0:
        out["slvt_pct"] = round((slvt_reg / total_area) * 100.0, 1)
    if lvt_llp + rvt_llp + hvt_llp + slvt_llp > 0.0:
        out["lvt_llp_pct"] = round((lvt_llp / total_area) * 100.0, 1)
        out["rvt_llp_pct"] = round((rvt_llp / total_area) * 100.0, 1)
        out["hvt_llp_pct"] = round((hvt_llp / total_area) * 100.0, 1)
        if slvt_llp > 0.0:
            out["slvt_llp_pct"] = round((slvt_llp / total_area) * 100.0, 1)
    return out


def _drv_pct_dict(drv_areas: Sequence[float], total_area: float) -> dict[str, float] | None:
    if total_area <= 0.0 or len(drv_areas) < 5:
        return None
    sub1x = float(drv_areas[1])
    d1_d3 = float(drv_areas[2])
    d4_d7 = float(drv_areas[3])
    d8_plus = float(drv_areas[4])
    classified = sub1x + d1_d3 + d4_d7 + d8_plus
    if classified <= 0.0:
        return None
    d4_plus = d4_d7 + d8_plus
    out: dict[str, float] = {
        "classified_pct": round(min(100.0, (classified / total_area) * 100.0), 1),
        "sub1x_pct": round((sub1x / total_area) * 100.0, 1),
        "d1_d3_pct": round((d1_d3 / total_area) * 100.0, 1),
        "d4_plus_pct": round((d4_plus / total_area) * 100.0, 1),
    }
    if d8_plus > 0.0:
        out["d8_plus_pct"] = round((d8_plus / total_area) * 100.0, 1)
    return out


def build_bucket_entry(
    *,
    count: int,
    area_um2: float,
    std_area_um2: float,
    total_cell_area_um2: float,
    die_area_um2: float,
    vt_areas: Sequence[float] | None = None,
    drv_areas: Sequence[float] | None = None,
) -> dict[str, Any]:
    entry: dict[str, Any] = {
        "count": int(count),
        "area_um2": _r2(area_um2),
        "pct_of_std": _pct(area_um2, std_area_um2),
        "pct_of_total_cell": _pct(area_um2, total_cell_area_um2),
        "pct_of_die": _pct(area_um2, die_area_um2),
    }
    if vt_areas is not None:
        vth = _vth_pct_dict(vt_areas, area_um2)
        if vth is not None:
            entry["vth"] = vth
    if drv_areas is not None:
        drv = _drv_pct_dict(drv_areas, area_um2)
        if drv is not None:
            entry["drive"] = drv
    return entry


def build_cell_composition_summary(
    *,
    counts: Sequence[int],
    areas: Sequence[float],
    macro_area_um2: float,
    die_area_um2: float,
    vt_areas: Sequence[Sequence[float]] | None = None,
    drv_areas: Sequence[Sequence[float]] | None = None,
    has_clock_split: bool = True,
) -> dict[str, Any]:
    """Build normalized global `comb / ff / lat / clk / seq / all` summary with all 3 area denominators."""
    c_comb, c_ff, c_lat, c_clk = (int(counts[0]), int(counts[1]), int(counts[2]), int(counts[3]))
    a_comb, a_ff, a_lat, a_clk = (float(areas[0]), float(areas[1]), float(areas[2]), float(areas[3]))
    std_count = c_comb + c_ff + c_lat + c_clk
    std_area = a_comb + a_ff + a_lat + a_clk
    macro_a = max(0.0, float(macro_area_um2))
    die_a = max(0.0, float(die_area_um2))
    total_cell_area = std_area + macro_a

    def _vt(idx: int) -> Sequence[float] | None:
        return vt_areas[idx] if vt_areas is not None and len(vt_areas) > idx else None

    def _drv(idx: int) -> Sequence[float] | None:
        return drv_areas[idx] if drv_areas is not None and len(drv_areas) > idx else None

    seq_vt = (
        [float(vt_areas[1][i]) + float(vt_areas[2][i]) for i in range(9)]
        if vt_areas is not None and len(vt_areas) >= 3
        else None
    )
    seq_drv = (
        [float(drv_areas[1][i]) + float(drv_areas[2][i]) for i in range(5)]
        if drv_areas is not None and len(drv_areas) >= 3
        else None
    )
    all_vt = (
        [sum(float(vt_areas[k][i]) for k in range(4)) for i in range(9)]
        if vt_areas is not None and len(vt_areas) >= 4
        else None
    )
    all_drv = (
        [sum(float(drv_areas[k][i]) for k in range(4)) for i in range(5)]
        if drv_areas is not None and len(drv_areas) >= 4
        else None
    )

    comb_entry = build_bucket_entry(
        count=c_comb,
        area_um2=a_comb,
        std_area_um2=std_area,
        total_cell_area_um2=total_cell_area,
        die_area_um2=die_a,
        vt_areas=_vt(0),
        drv_areas=_drv(0),
    )
    ff_entry = build_bucket_entry(
        count=c_ff,
        area_um2=a_ff,
        std_area_um2=std_area,
        total_cell_area_um2=total_cell_area,
        die_area_um2=die_a,
        vt_areas=_vt(1),
        drv_areas=_drv(1),
    )
    lat_entry = build_bucket_entry(
        count=c_lat,
        area_um2=a_lat,
        std_area_um2=std_area,
        total_cell_area_um2=total_cell_area,
        die_area_um2=die_a,
        vt_areas=_vt(2),
        drv_areas=_drv(2),
    )
    clk_entry = build_bucket_entry(
        count=c_clk,
        area_um2=a_clk,
        std_area_um2=std_area,
        total_cell_area_um2=total_cell_area,
        die_area_um2=die_a,
        vt_areas=_vt(3),
        drv_areas=_drv(3),
    )
    seq_entry = build_bucket_entry(
        count=c_ff + c_lat,
        area_um2=a_ff + a_lat,
        std_area_um2=std_area,
        total_cell_area_um2=total_cell_area,
        die_area_um2=die_a,
        vt_areas=seq_vt,
        drv_areas=seq_drv,
    )
    all_entry = build_bucket_entry(
        count=std_count,
        area_um2=std_area,
        std_area_um2=std_area,
        total_cell_area_um2=total_cell_area,
        die_area_um2=die_a,
        vt_areas=all_vt,
        drv_areas=all_drv,
    )
    has_attr = any("vth" in b or "drive" in b for b in (comb_entry, ff_entry, all_entry))
    return {
        "has_clock_split": bool(has_clock_split),
        "has_attr_breakdown": bool(has_attr),
        "denominators": {
            "std_cell_area_um2": _r2(std_area),
            "macro_area_um2": _r2(macro_a),
            "total_cell_area_um2": _r2(total_cell_area),
            "die_area_um2": _r2(die_a),
        },
        "comb": comb_entry,
        "ff": ff_entry,
        "lat": lat_entry,
        "clk": clk_entry,
        "seq": seq_entry,
        "all": all_entry,
    }


def build_scene_composition_stats(
    *,
    std_cell_count: int,
    std_cell_area: float,
    ff_cell_count: int,
    lat_cell_count: int,
    clk_cell_count: int,
    ff_cell_area: float,
    lat_cell_area: float,
    clk_cell_area: float,
    macro_area: float,
    die_area: float,
    kind_vt_areas: Sequence[Sequence[float]] | None = None,
    kind_drv_areas: Sequence[Sequence[float]] | None = None,
) -> dict[str, Any]:
    """Build flat KPI stats + nested `cell_composition` dict for `FloorplanScene.stats`."""
    comb_count = max(0, int(std_cell_count) - int(ff_cell_count) - int(lat_cell_count) - int(clk_cell_count))
    comb_area = max(0.0, float(std_cell_area) - float(ff_cell_area) - float(lat_cell_area) - float(clk_cell_area))
    comp = build_cell_composition_summary(
        counts=(comb_count, int(ff_cell_count), int(lat_cell_count), int(clk_cell_count)),
        areas=(comb_area, float(ff_cell_area), float(lat_cell_area), float(clk_cell_area)),
        macro_area_um2=macro_area,
        die_area_um2=die_area,
        vt_areas=kind_vt_areas,
        drv_areas=kind_drv_areas,
        has_clock_split=True,
    )
    out: dict[str, Any] = {
        "comb_cell_count": comb_count,
        "clk_cell_count": int(clk_cell_count),
        "comb_area_um2": _r2(comb_area),
        "ff_area_um2": _r2(ff_cell_area),
        "lat_area_um2": _r2(lat_cell_area),
        "clk_area_um2": _r2(clk_cell_area),
        "ff_area_pct_of_std": comp["ff"]["pct_of_std"],
        "comb_area_pct_of_std": comp["comb"]["pct_of_std"],
        "lat_area_pct_of_std": comp["lat"]["pct_of_std"],
        "clk_area_pct_of_std": comp["clk"]["pct_of_std"],
        "ff_area_pct_of_total": comp["ff"]["pct_of_total_cell"],
        "comb_area_pct_of_total": comp["comb"]["pct_of_total_cell"],
        "ff_area_pct_of_die": comp["ff"]["pct_of_die"],
        "comb_area_pct_of_die": comp["comb"]["pct_of_die"],
        "cell_composition": comp,
    }
    return out


def aggregate_cell_pack_composition(
    chunks: Sequence[tuple[int, bytes, int]],
    size_table_dbu: Sequence[tuple[int, int]],
    dbu: float,
    *,
    has_cell_kinds: bool,
    has_cell_attrs: bool,
    num_threads: int = 4,
) -> dict[str, Any]:
    """Aggregate exact global & per-node Combi/FF/Lat/Clk counts, areas, Vth, Drive from compressed chunks.

    Uses Rust/Rayon `aggregate_cell_pack_composition_rs` when available with an exact pure-Python fallback.
    """
    rs_mod = get_rust_accel()
    rs_fn = getattr(rs_mod, "aggregate_cell_pack_composition_rs", None) if rs_mod is not None else None
    if rs_fn is not None:
        return rs_fn(
            list(chunks),
            [(int(w), int(h)) for w, h in size_table_dbu],
            float(max(1.0, dbu)),
            bool(has_cell_kinds),
            bool(has_cell_attrs),
            max(1, min(16, int(num_threads))),
        )

    inv_dbu2 = 1.0 / (max(1.0, float(dbu)) ** 2)
    size_area_um2 = [(int(w) * int(h)) * inv_dbu2 for w, h in size_table_dbu]
    st_len = len(size_area_um2)
    sid_mask = CELL_PACK_SIZE_MASK if has_cell_kinds else 0xFFFF

    def _new_acc() -> dict[str, Any]:
        return {
            "counts": [0, 0, 0, 0],
            "areas": [0.0, 0.0, 0.0, 0.0],
            "vt_areas": [[0.0] * 9 for _ in range(4)],
            "drv_areas": [[0.0] * 5 for _ in range(4)],
        }

    totals = _new_acc()
    by_node: dict[int, dict[str, Any]] = {}

    for nid, comp_bytes, cell_count in chunks:
        n = int(cell_count)
        if n <= 0 or not comp_bytes:
            continue
        raw = zlib.decompress(comp_bytes)
        if len(raw) < n * 6:
            continue
        chunk_has_attrs = bool(has_cell_attrs and len(raw) >= n * 7)
        sids = struct.unpack_from(f"<{n}H", raw, n * 4)
        attrs = raw[n * 6 : n * 7] if chunk_has_attrs else None
        nacc = by_node.get(nid)
        if nacc is None:
            nacc = _new_acc()
            by_node[nid] = nacc
        for i in range(n):
            raw_sid = sids[i]
            sid = raw_sid & sid_mask
            if sid >= st_len:
                continue
            area = size_area_um2[sid]
            kind = ((raw_sid >> CELL_PACK_KIND_SHIFT) & 3) if has_cell_kinds else 0
            attr = attrs[i] if attrs is not None else 0
            if kind == 1:
                kb = 1
            elif kind == 2:
                kb = 2
            elif chunk_has_attrs and (attr & CELL_PACK_CLOCK_BIT):
                kb = 3
            else:
                kb = 0
            nacc["counts"][kb] += 1
            nacc["areas"][kb] += area
            totals["counts"][kb] += 1
            totals["areas"][kb] += area
            if chunk_has_attrs:
                vt = attr & 0x0F
                vt_i = vt if vt <= 8 else 0
                nacc["vt_areas"][kb][vt_i] += area
                totals["vt_areas"][kb][vt_i] += area
                drv = (attr >> 4) & 0x07
                drv_i = drv if drv <= 4 else 0
                nacc["drv_areas"][kb][drv_i] += area
                totals["drv_areas"][kb][drv_i] += area

    return {"totals": totals, "nodes": by_node}
