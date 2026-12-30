"""Server-side Rust-accelerated Combi / F/F / Latch / Clock cell composition service (Layer 2).

Works seamlessly on BOTH:
1. Newly extracted Floorplan versions (`scene.stats.cell_composition` + `CellPackNode.ff_area_um2`) -> ~0ms
2. Existing already-uploaded `DAFPCELL` v2/v3 packs -> streams chunks once, aggregates via Rust/Rayon
   `aggregate_cell_pack_composition_rs`, rolls up every hierarchy node, and caches in LRU memory.
"""
from __future__ import annotations

from collections import OrderedDict
import fnmatch
import threading
from typing import Any
from uuid import UUID

from psycopg import sql

from common.area_power.db import design_artifact_table_exists as _artifact_table_exists
from common.area_power.errors import DomainError
from common.floorplan import (
    aggregate_cell_pack_composition,
    build_bucket_entry,
    build_cell_composition_summary,
    decode_index_artifact,
    unpack_frame,
)
from common.floorplan.cas_delta import (
    is_cas_delta_bytes,
    is_cas_delta_metadata,
    resolve_cas_artifacts_batch,
)
from common.floorplan.temp_artifact_fallback import temp_get_artifact
from oa.common_artifacts import fetch_artifact_resolved_bytes
from ._service_common import _authorize_fp_version, _load_master_scene

_COMP_CACHE_MAX = 16
_comp_cache: OrderedDict[tuple[str, str, int], dict[str, Any]] = OrderedDict()
_comp_cache_lock = threading.Lock()


def _r2(val: float) -> float:
    return round(float(val), 2)


def _pct(num: float, den: float) -> float | None:
    if den <= 0.0:
        return None
    return round(min(100.0, max(0.0, (num / den) * 100.0)), 2)


def _load_cell_pack_all_chunks(
    conn: Any,
    schema: str,
    table_exists: bool,
    cell_pack_meta: dict[str, Any],
) -> tuple[Any, list[tuple[int, bytes, int]]] | None:
    idx_raw = cell_pack_meta.get("index_artifact_id")
    raw_parts = cell_pack_meta.get("parts") or []
    if not idx_raw or not isinstance(raw_parts, list):
        return None
    try:
        idx_aid = UUID(str(idx_raw))
    except (ValueError, TypeError):
        return None

    idx_bytes, _ = fetch_artifact_resolved_bytes(
        conn,
        schema,
        idx_aid,
        table_exists=table_exists,
        artifact_kind="placement",
    )
    if not idx_bytes:
        return None
    index = decode_index_artifact(idx_bytes)
    if not index.chunks:
        return index, []

    part_aid_by_no: dict[int, UUID] = {}
    for p in raw_parts:
        if not isinstance(p, dict):
            continue
        pno = p.get("part_no")
        paid = p.get("artifact_id")
        if pno is None or not paid:
            continue
        try:
            part_aid_by_no[int(pno)] = UUID(str(paid))
        except (ValueError, TypeError):
            continue

    needed_pnos = sorted({int(ch[3]) for ch in index.chunks if int(ch[3]) in part_aid_by_no})
    if not needed_pnos:
        return index, []

    unique_aids = list(dict.fromkeys(part_aid_by_no[pno] for pno in needed_pnos))
    tbl = sql.Identifier(schema, "di_design_artifact")
    rows_by_id: dict[UUID, dict[str, Any]] = {}
    if table_exists and unique_aids:
        rows = conn.execute(
            sql.SQL(
                "SELECT id, project_id, block_id, artifact_kind, metadata, artifact_bytes "
                "FROM {} WHERE id = ANY(%s) AND state='active'"
            ).format(tbl),
            (unique_aids,),
        ).fetchall()
        for r in rows:
            if r.get("artifact_bytes") is not None:
                rows_by_id[r["id"]] = r

    for aid in unique_aids:
        if aid not in rows_by_id:
            trow = temp_get_artifact(conn, schema, aid, include_bytes=True)
            if trow and trow.get("state") == "active" and trow.get("artifact_bytes") is not None:
                rows_by_id[aid] = trow

    body_by_aid: dict[UUID, bytes] = {}
    delta_pending: list[tuple[UUID, dict[str, Any]]] = []
    for aid, row in rows_by_id.items():
        rb = bytes(row["artifact_bytes"])
        rmeta = row.get("metadata") if isinstance(row.get("metadata"), dict) else {}
        if is_cas_delta_metadata(rmeta) or is_cas_delta_bytes(rb):
            delta_pending.append((
                aid,
                {
                    "raw_bytes": rb,
                    "metadata": rmeta,
                    "artifact_id": aid,
                    "project_id": str(row.get("project_id") or "") or None,
                    "block_id": str(row.get("block_id") or "") or None,
                    "artifact_kind": str(row.get("artifact_kind") or "placement"),
                },
            ))
        else:
            _, body = unpack_frame(rb)
            body_by_aid[aid] = body

    if delta_pending:
        resolved = resolve_cas_artifacts_batch(conn, schema, [item for _, item in delta_pending])
        for (aid, _), rec_b in zip(delta_pending, resolved):
            if rec_b:
                _, body = unpack_frame(rec_b)
                body_by_aid[aid] = body

    chunks_out: list[tuple[int, bytes, int]] = []
    for nid, _cx, _cy, pno, off, length, cnt in index.chunks:
        aid = part_aid_by_no.get(int(pno))
        if aid is None:
            continue
        body = body_by_aid.get(aid)
        if body is None or off < 0 or off + length > len(body):
            continue
        chunks_out.append((int(nid), body[off : off + length], int(cnt)))
    return index, chunks_out


def _build_module_rollup_from_index(
    index: Any,
    *,
    per_node_raw: dict[int, dict[str, Any]] | None,
    std_area_total: float,
    total_cell_area: float,
    die_area: float,
    has_attrs: bool,
) -> list[dict[str, Any]]:
    children: dict[int, list[int]] = {}
    by_id: dict[int, Any] = {}
    for nd in index.nodes:
        by_id[nd.id] = nd
        children.setdefault(nd.parent, []).append(nd.id)

    memo: dict[int, tuple[list[int], list[float], list[list[float]] | None, list[list[float]] | None]] = {}

    def _roll(nid: int) -> tuple[list[int], list[float], list[list[float]] | None, list[list[float]] | None]:
        hit = memo.get(nid)
        if hit is not None:
            return hit
        nd = by_id[nid]
        if per_node_raw is not None:
            raw = per_node_raw.get(nid)
            if raw is not None:
                c = [int(x) for x in raw["counts"]]
                a = [float(x) for x in raw["areas"]]
                vt = [[float(x) for x in row] for row in raw["vt_areas"]] if has_attrs else None
                dr = [[float(x) for x in row] for row in raw["drv_areas"]] if has_attrs else None
            else:
                c = [0, 0, 0, 0]
                a = [0.0, 0.0, 0.0, 0.0]
                vt = [[0.0] * 9 for _ in range(4)] if has_attrs else None
                dr = [[0.0] * 5 for _ in range(4)] if has_attrs else None
        else:
            c_ff = int(nd.ff_count or 0)
            c_lat = int(nd.lat_count or 0)
            c_clk = int(nd.clk_count or 0)
            c_comb = max(0, int(nd.cell_count) - c_ff - c_lat - c_clk)
            a_ff = float(nd.ff_area_um2 or 0.0)
            a_lat = float(nd.lat_area_um2 or 0.0)
            a_clk = float(nd.clk_area_um2 or 0.0)
            a_comb = max(0.0, float(nd.cell_area_um2) - a_ff - a_lat - a_clk)
            c = [c_comb, c_ff, c_lat, c_clk]
            a = [a_comb, a_ff, a_lat, a_clk]
            vt = None
            dr = None

        for cid in children.get(nid, ()):
            cc, ca, cvt, cdr = _roll(cid)
            for k in range(4):
                c[k] += cc[k]
                a[k] += ca[k]
                if vt is not None and cvt is not None:
                    for v in range(9):
                        vt[k][v] += cvt[k][v]
                if dr is not None and cdr is not None:
                    for d in range(5):
                        dr[k][d] += cdr[k][d]
        res = (c, a, vt, dr)
        memo[nid] = res
        return res

    modules: list[dict[str, Any]] = []
    for nd in index.nodes:
        c, a, vt, dr = _roll(nd.id)
        tot_cnt = sum(c)
        tot_area = sum(a)
        if tot_cnt <= 0 and tot_area <= 0.0:
            continue
        comb_e = build_bucket_entry(
            count=c[0],
            area_um2=a[0],
            std_area_um2=tot_area,
            total_cell_area_um2=total_cell_area,
            die_area_um2=die_area,
            vt_areas=vt[0] if vt is not None else None,
            drv_areas=dr[0] if dr is not None else None,
        )
        ff_e = build_bucket_entry(
            count=c[1],
            area_um2=a[1],
            std_area_um2=tot_area,
            total_cell_area_um2=total_cell_area,
            die_area_um2=die_area,
            vt_areas=vt[1] if vt is not None else None,
            drv_areas=dr[1] if dr is not None else None,
        )
        row: dict[str, Any] = {
            "path": nd.path,
            "name": nd.name,
            "depth": int(nd.depth),
            "cell_count": tot_cnt,
            "cell_area_um2": _r2(tot_area),
            "comb_count": c[0],
            "comb_area_um2": _r2(a[0]),
            "ff_count": c[1],
            "ff_area_um2": _r2(a[1]),
            "lat_count": c[2],
            "lat_area_um2": _r2(a[2]),
            "clk_count": c[3],
            "clk_area_um2": _r2(a[3]),
            "seq_count": c[1] + c[2],
            "seq_area_um2": _r2(a[1] + a[2]),
            "comb_area_pct": _pct(a[0], tot_area),
            "ff_area_pct": _pct(a[1], tot_area),
            "seq_area_pct": _pct(a[1] + a[2], tot_area),
            "clk_area_pct": _pct(a[3], tot_area),
            "share_of_block_std_pct": _pct(tot_area, std_area_total),
            "share_of_block_ff_pct": None,  # filled below once total ff area known
        }
        if "vth" in comb_e:
            row["comb_lvt_pct"] = comb_e["vth"].get("lvt_all_pct")
        if "vth" in ff_e:
            row["ff_lvt_pct"] = ff_e["vth"].get("lvt_all_pct")
        if "drive" in comb_e:
            row["comb_d4_plus_pct"] = comb_e["drive"].get("d4_plus_pct")
        if "drive" in ff_e:
            row["ff_d4_plus_pct"] = ff_e["drive"].get("d4_plus_pct")
        modules.append(row)
    return modules


def _compute_full_composition(
    service: Any,
    conn: Any,
    schema: str,
    fp_row: dict[str, Any],
) -> dict[str, Any]:
    payload = fp_row.get("payload") or {}
    scene_dict: dict[str, Any] = {}
    if isinstance(payload.get("scene"), dict):
        scene_dict = payload["scene"]
    else:
        try:
            scene_dict = _load_master_scene(conn, schema, fp_row).model_dump(mode="python")
        except DomainError:
            scene_dict = {}

    stats = scene_dict.get("stats") if isinstance(scene_dict.get("stats"), dict) else {}
    macro_area = float(stats.get("macro_area_um2") or 0.0)
    die_area = float(stats.get("die_area_um2") or 0.0)
    if die_area <= 0.0 and isinstance(scene_dict.get("die_bbox"), (list, tuple)) and len(scene_dict["die_bbox"]) >= 4:
        bx0, by0, bx1, by1 = [float(v) for v in scene_dict["die_bbox"][:4]]
        die_area = max(0.0, (bx1 - bx0) * (by1 - by0))

    cp_meta = payload.get("cell_pack") if isinstance(payload.get("cell_pack"), dict) else None
    precomputed = stats.get("cell_composition") if isinstance(stats.get("cell_composition"), dict) else None
    table_exists = _artifact_table_exists(conn, schema)

    # Fast path: precomputed scene summary + cell_pack index already has per-node ff_area_um2
    if precomputed is not None and cp_meta and cp_meta.get("index_artifact_id"):
        try:
            idx_bytes, _ = fetch_artifact_resolved_bytes(
                conn,
                schema,
                UUID(str(cp_meta["index_artifact_id"])),
                table_exists=table_exists,
                artifact_kind="placement",
            )
            if idx_bytes:
                idx = decode_index_artifact(idx_bytes)
                if any(nd.ff_area_um2 is not None for nd in idx.nodes):
                    den = precomputed.get("denominators") or {}
                    std_a = float(den.get("std_cell_area_um2") or idx.totals.cell_area_um2 or 0.0)
                    tot_cell_a = float(den.get("total_cell_area_um2") or (std_a + macro_area))
                    die_a = float(den.get("die_area_um2") or die_area)
                    tot_ff_a = float((precomputed.get("ff") or {}).get("area_um2") or 0.0)
                    mods = _build_module_rollup_from_index(
                        idx,
                        per_node_raw=None,
                        std_area_total=std_a,
                        total_cell_area=tot_cell_a,
                        die_area=die_a,
                        has_attrs=False,
                    )
                    if tot_ff_a > 0.0:
                        for m in mods:
                            m["share_of_block_ff_pct"] = _pct(float(m["ff_area_um2"]), tot_ff_a)
                    return {
                        "fp_version_id": str(fp_row["id"]),
                        "source": "precomputed",
                        "has_area_breakdown": True,
                        "has_clock_split": bool(precomputed.get("has_clock_split", True)),
                        "has_attr_breakdown": bool(precomputed.get("has_attr_breakdown", False)),
                        "denominators": den,
                        "totals": {
                            k: precomputed[k]
                            for k in ("comb", "ff", "lat", "clk", "seq", "all")
                            if k in precomputed
                        },
                        "modules": mods,
                        "hier_depth": int(idx.hier_depth),
                    }
        except Exception:
            pass

    # Streaming Rust scan path: works on ALL already-uploaded DAFPCELL v2/v3 packs!
    if cp_meta:
        loaded = _load_cell_pack_all_chunks(conn, schema, table_exists, cp_meta)
        if loaded is not None:
            index, chunks = loaded
            has_kinds = int(index.format_version) >= 2
            has_attrs = int(index.format_version) >= 3
            if has_kinds and chunks:
                agg = aggregate_cell_pack_composition(
                    chunks,
                    index.size_table_dbu,
                    float(index.dbu),
                    has_cell_kinds=True,
                    has_cell_attrs=has_attrs,
                    num_threads=4,
                )
                tot_raw = agg["totals"]
                summary = build_cell_composition_summary(
                    counts=tot_raw["counts"],
                    areas=tot_raw["areas"],
                    macro_area_um2=macro_area,
                    die_area_um2=die_area,
                    vt_areas=tot_raw["vt_areas"] if has_attrs else None,
                    drv_areas=tot_raw["drv_areas"] if has_attrs else None,
                    has_clock_split=has_attrs,
                )
                std_a = float(summary["denominators"]["std_cell_area_um2"])
                tot_cell_a = float(summary["denominators"]["total_cell_area_um2"])
                tot_ff_a = float(summary["ff"]["area_um2"])
                mods = _build_module_rollup_from_index(
                    index,
                    per_node_raw=agg["nodes"],
                    std_area_total=std_a,
                    total_cell_area=tot_cell_a,
                    die_area=die_area,
                    has_attrs=has_attrs,
                )
                if tot_ff_a > 0.0:
                    for m in mods:
                        m["share_of_block_ff_pct"] = _pct(float(m["ff_area_um2"]), tot_ff_a)
                return {
                    "fp_version_id": str(fp_row["id"]),
                    "source": "cell_pack_scan",
                    "has_area_breakdown": True,
                    "has_clock_split": has_attrs,
                    "has_attr_breakdown": bool(summary.get("has_attr_breakdown", False)),
                    "denominators": summary["denominators"],
                    "totals": {
                        k: summary[k]
                        for k in ("comb", "ff", "lat", "clk", "seq", "all")
                    },
                    "modules": mods,
                    "hier_depth": int(index.hier_depth),
                }

    # Precomputed scene stats without cell_pack
    if precomputed is not None:
        return {
            "fp_version_id": str(fp_row["id"]),
            "source": "precomputed",
            "has_area_breakdown": True,
            "has_clock_split": bool(precomputed.get("has_clock_split", True)),
            "has_attr_breakdown": bool(precomputed.get("has_attr_breakdown", False)),
            "denominators": precomputed.get("denominators") or {},
            "totals": {
                k: precomputed[k]
                for k in ("comb", "ff", "lat", "clk", "seq", "all")
                if k in precomputed
            },
            "modules": [],
            "hier_depth": 0,
        }

    # Graceful counts-only fallback for v1 packs or scenes without cell_pack
    std_cnt = int(stats.get("std_cell_count") or 0)
    ff_cnt = int(stats.get("ff_cell_count") or 0)
    lat_cnt = int(stats.get("lat_cell_count") or 0)
    std_a = float(stats.get("std_cell_area_um2") or 0.0)
    return {
        "fp_version_id": str(fp_row["id"]),
        "source": "scene_counts_only",
        "has_area_breakdown": False,
        "has_clock_split": False,
        "has_attr_breakdown": False,
        "denominators": {
            "std_cell_area_um2": _r2(std_a),
            "macro_area_um2": _r2(macro_area),
            "total_cell_area_um2": _r2(std_a + macro_area),
            "die_area_um2": _r2(die_area),
        },
        "totals": {
            "comb": {"count": max(0, std_cnt - ff_cnt - lat_cnt), "area_um2": None, "pct_of_std": None, "pct_of_total_cell": None, "pct_of_die": None},
            "ff": {"count": ff_cnt, "area_um2": None, "pct_of_std": None, "pct_of_total_cell": None, "pct_of_die": None},
            "lat": {"count": lat_cnt, "area_um2": None, "pct_of_std": None, "pct_of_total_cell": None, "pct_of_die": None},
            "clk": {"count": 0, "area_um2": None, "pct_of_std": None, "pct_of_total_cell": None, "pct_of_die": None},
            "seq": {"count": ff_cnt + lat_cnt, "area_um2": None, "pct_of_std": None, "pct_of_total_cell": None, "pct_of_die": None},
            "all": {"count": std_cnt, "area_um2": _r2(std_a), "pct_of_std": 100.0 if std_a > 0 else None, "pct_of_total_cell": _pct(std_a, std_a + macro_area), "pct_of_die": _pct(std_a, die_area)},
        },
        "modules": [],
        "hier_depth": 0,
    }


def get_version_cell_composition(
    service: Any,
    fp_version_id: UUID,
    *,
    pattern: str | None = None,
    sort_by: str = "ff_area",
    limit: int = 50,
    max_depth: int | None = None,
) -> dict[str, Any]:
    """Return authorized Combi / F/F / Latch / Clock area, count, Vth & Drive breakdown for a version."""
    schema = str(getattr(getattr(getattr(service, "db", None), "raw", None), "settings", None).db_schema or "")
    with service.db.connect() as conn:
        fp_row, _ = _authorize_fp_version(service, conn, fp_version_id, write=False)
        rv = int(fp_row.get("row_version") or 0)
        ckey = (schema, str(fp_row["id"]), rv)
        with _comp_cache_lock:
            cached = _comp_cache.get(ckey)
            if cached is not None:
                _comp_cache.move_to_end(ckey)
        if cached is None:
            cached = _compute_full_composition(service, conn, schema, fp_row)
            with _comp_cache_lock:
                _comp_cache[ckey] = cached
                _comp_cache.move_to_end(ckey)
                while len(_comp_cache) > _COMP_CACHE_MAX:
                    _comp_cache.popitem(last=False)

    mods = list(cached.get("modules") or [])
    if max_depth is not None and max_depth >= 0:
        mods = [m for m in mods if int(m.get("depth") or 0) <= max_depth]
    q = (pattern or "").strip()
    if q:
        q_low = q.lower()
        has_wild = "*" in q_low or "?" in q_low
        if has_wild:
            mods = [
                m for m in mods
                if fnmatch.fnmatchcase(str(m.get("path") or "").lower(), q_low)
                or fnmatch.fnmatchcase(str(m.get("name") or "").lower(), q_low)
            ]
        else:
            mods = [
                m for m in mods
                if q_low in str(m.get("path") or "").lower()
                or q_low in str(m.get("name") or "").lower()
            ]

    sort_key_map = {
        "ff_area": lambda m: (-(float(m.get("ff_area_um2") or 0.0)), -(float(m.get("cell_area_um2") or 0.0))),
        "ff_area_pct": lambda m: (-(float(m.get("ff_area_pct") or 0.0)), -(float(m.get("ff_area_um2") or 0.0))),
        "comb_area": lambda m: (-(float(m.get("comb_area_um2") or 0.0)), -(float(m.get("cell_area_um2") or 0.0))),
        "total_area": lambda m: (-(float(m.get("cell_area_um2") or 0.0)), str(m.get("path") or "")),
        "ff_count": lambda m: (-(int(m.get("ff_count") or 0)), -(float(m.get("ff_area_um2") or 0.0))),
    }
    mods.sort(key=sort_key_map.get(sort_by, sort_key_map["ff_area"]))
    lim = max(1, min(200, int(limit)))
    return {
        **cached,
        "total_modules": len(mods),
        "modules": mods[:lim],
    }
