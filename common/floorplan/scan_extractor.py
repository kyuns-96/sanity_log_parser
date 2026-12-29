"""Local VWP Floorplan Scan / DFT extractor (`DEF` + standalone/inline `SCANCHAINS` + `FloorplanScanResolver`).

Computes:
- OCC / EDT / WBR / Lockup / SIB / PSE physical placement, intra-cell spread, narrow macro channel
  detection, nearest Scan IO / boundary pin distance, and optional CTS clock domain distance.
- Inter-OCC clustering analysis (pairwise distances, single-linkage clusters, spread area ratio).
- Scan Chain physical topology from standalone `--scan-def` or inline DEF `SCANCHAINS`:
  wirelength, MST lower-bound detour ratio (Scan Reorder quality), long-hop outliers, Hard Macro
  crossing hops, chain bit balance, partition summaries, and compact quantized chain polylines.
"""
from __future__ import annotations

from collections.abc import Iterable, Iterator
import gzip
import math
import os
from pathlib import Path
import re
from typing import Any

from ._rust_accel import require_rust_accel
from .cts_pack import BuiltCtsPack
from .models import FloorplanScene, PinMarker, oriented_size
from .scan_def_parser import ParsedScanChain, parse_scanchains_from_bytes, parse_scanchains_from_def
from .scan_pack import (
    BuiltScanPack,
    ScanChainSummary,
    ScanElementEntry,
    ScanLongHopEntry,
    ScanPackTotals,
    ScanPartitionSummary,
    build_scan_pack_artifacts,
)
from .scan_resolver import (
    FloorplanScanResolver,
    ScanContext,
    ScanElementSpec,
    ScanSourceTool,
    normalize_scan_specs,
)

_DEF_UNESCAPE_RE = re.compile(r"\\(.)")
_PLACED_COORD_RE = re.compile(
    r"\+\s*(?:PLACED|FIXED|COVER)\s*\(\s*([-+]?\d+)\s+([-+]?\d+)\s*\)",
    re.IGNORECASE,
)
_DBU_RE = re.compile(r"^\s*UNITS\s+DISTANCE\s+MICRONS\s+(\d+)", re.IGNORECASE)


def _unescape(tok: str) -> str:
    return _DEF_UNESCAPE_RE.sub(r"\1", tok) if "\\" in tok else tok


def iter_def_placed_components(
    def_path: Path,
    *,
    lef_macros: dict[str, dict[str, Any]] | None = None,
) -> Iterator[tuple[str, str, float, float]]:
    """Stream `(inst_name, master, cx_um, cy_um)` for all placed/fixed components in a DEF file."""
    opener = gzip.open if def_path.suffix.lower() == ".gz" else open
    dbu = 1000.0
    in_comps = False
    buf_lines: list[str] = []

    with opener(def_path, "rt", encoding="utf-8", errors="replace") as fh:
        for raw in fh:
            line = raw.strip()
            if not line or line.startswith("#"):
                continue
            if not in_comps:
                u = line.upper()
                if u.startswith("UNITS "):
                    m = _DBU_RE.match(line)
                    if m:
                        dbu = max(1.0, float(int(m.group(1))))
                elif u.startswith("COMPONENTS") and (len(u) == 10 or u[10].isspace() or u[10] == ";"):
                    in_comps = True
                continue

            u = line.upper()
            if u.startswith("END") and len(u) >= 14:
                parts = u.split()
                if len(parts) >= 2 and parts[0] == "END" and parts[1].startswith("COMPONENTS"):
                    in_comps = False
                    break

            buf_lines.append(line)
            if ";" not in line:
                continue
            stmt = " ".join(buf_lines)
            buf_lines.clear()
            if not stmt.startswith("-"):
                continue
            toks = stmt.split()
            if len(toks) < 3:
                continue
            m = _PLACED_COORD_RE.search(stmt)
            if not m:
                continue
            inst_name = _unescape(toks[1])
            master = _unescape(toks[2])
            x_um = int(m.group(1)) / dbu
            y_um = int(m.group(2)) / dbu
            if lef_macros:
                minfo = lef_macros.get(master)
                if minfo:
                    w = float(minfo.get("width") or minfo.get("width_um") or 0.0)
                    h = float(minfo.get("height") or minfo.get("height_um") or 0.0)
                    if w > 0 and h > 0:
                        x_um += 0.5 * w
                        y_um += 0.5 * h
            yield inst_name, master, x_um, y_um


def _point_in_narrow_macro_channel(
    cx: float,
    cy: float,
    macro_boxes: list[tuple[float, float, float, float, str]],
    *,
    channel_max_um: float = 35.0,
) -> bool:
    """Detect whether `(cx, cy)` sits in a narrow corridor flanked by two hard macros."""
    left_gap = float("inf")
    right_gap = float("inf")
    bottom_gap = float("inf")
    top_gap = float("inf")
    for x0, y0, x1, y1, _ in macro_boxes:
        if y0 <= cy <= y1:
            if x1 <= cx:
                left_gap = min(left_gap, cx - x1)
            elif x0 >= cx:
                right_gap = min(right_gap, x0 - cx)
        if x0 <= cx <= x1:
            if y1 <= cy:
                bottom_gap = min(bottom_gap, cy - y1)
            elif y0 >= cy:
                top_gap = min(top_gap, y0 - cy)
    if left_gap + right_gap <= channel_max_um:
        return True
    if bottom_gap + top_gap <= channel_max_um:
        return True
    return False


def _extract_cts_clock_anchors(cts_pack: BuiltCtsPack | None) -> dict[str, tuple[float, float]]:
    """Map normalized clock domain name -> anchor `(cx_um, cy_um)` from a built CTS pack."""
    if cts_pack is None:
        return {}
    anchors: dict[str, tuple[float, float]] = {}
    idx = cts_pack.index
    for clk in getattr(idx, "clocks", ()) or ():
        cname = str(getattr(clk, "name", "") or "").strip()
        if not cname:
            continue
        root_xy = getattr(clk, "root_xy_um", None)
        bbox = getattr(clk, "bbox_um", None) or getattr(clk, "sink_bbox_um", None)
        if root_xy and len(root_xy) == 2:
            anchors[cname.lower()] = (float(root_xy[0]), float(root_xy[1]))
        elif bbox and len(bbox) == 4:
            anchors[cname.lower()] = (0.5 * (float(bbox[0]) + float(bbox[2])), 0.5 * (float(bbox[1]) + float(bbox[3])))
    return anchors


def extract_and_build_scan_pack(
    *,
    def_path: Path,
    scene: FloorplanScene,
    fp_ver: str,
    design_stage: str | None = None,
    lef_macros: dict[str, dict[str, Any]] | None = None,
    scan_def_paths: Iterable[Path] = (),
    explicit_specs: Iterable[ScanElementSpec] = (),
    source_tool: ScanSourceTool = "def",
    resolver: FloorplanScanResolver | None = None,
    work_dir: Path | None = None,
    project: str = "",
    block: str = "",
    net_ver: str | None = None,
    revision: str | None = None,
    layout: str | None = None,
    eco_num: str | None = None,
    cts_pack: BuiltCtsPack | None = None,
    total_def_ff_count: int | None = None,
    occ_threshold_um: float | None = None,
    def_section_index: Any = None,
    workers: int | None = None,
) -> BuiltScanPack | None:
    """Extract Scan / DFT elements and Scan Chain physical geometry locally and build a `DAFPSCAN` v1 pack."""
    die_bbox = (
        float(scene.die_bbox[0]),
        float(scene.die_bbox[1]),
        float(scene.die_bbox[2]),
        float(scene.die_bbox[3]),
    )
    die_diag = math.hypot(max(1.0, die_bbox[2] - die_bbox[0]), max(1.0, die_bbox[3] - die_bbox[1]))

    all_scan_defs: list[Path] = [Path(p) for p in scan_def_paths if p]
    all_specs: list[ScanElementSpec] = list(explicit_specs)
    eff_source_tool: ScanSourceTool = source_tool

    if resolver is not None:
        ctx = ScanContext(
            work_dir=work_dir or def_path.parent,
            project=project,
            block=block,
            fp_ver=fp_ver,
            def_path=def_path,
            scan_def_paths=tuple(all_scan_defs),
            macros=tuple(scene.macros),
            pins=tuple(scene.pins),
            module_regions=tuple(scene.module_regions),
            lef_macros=lef_macros or {},
            iter_components=lambda: iter_def_placed_components(def_path, lef_macros=lef_macros),
            design_stage=design_stage,
            net_ver=net_ver,
            revision=revision,
            layout=layout,
            eco_num=eco_num,
        )
        resolver.prepare(
            work_dir=ctx.work_dir,
            project=project,
            block=block,
            fp_ver=fp_ver,
            design_stage=design_stage,
            net_ver=net_ver,
            revision=revision,
            layout=layout,
            eco_num=eco_num,
        )
        if not all_scan_defs:
            for discovered in resolver.discover_scan_defs(ctx) or ():
                if discovered:
                    all_scan_defs.append(Path(discovered))
        res_specs, res_defs, res_tool = normalize_scan_specs(resolver.resolve(ctx))
        all_specs.extend(res_specs)
        all_scan_defs.extend(res_defs)
        if res_tool != "def" or eff_source_tool == "def":
            eff_source_tool = res_tool

    unique_scan_defs: list[Path] = []
    seen_def_paths: set[Path] = set()
    for p in all_scan_defs:
        rp = p.resolve()
        if rp.is_file() and rp not in seen_def_paths:
            seen_def_paths.add(rp)
            unique_scan_defs.append(rp)

    parsed_chains: list[ParsedScanChain] = []
    has_scan_def = False
    if unique_scan_defs:
        for sdef in unique_scan_defs:
            parsed_chains.extend(parse_scanchains_from_def(sdef))
        has_scan_def = len(parsed_chains) > 0
    else:
        if def_section_index is not None and getattr(def_section_index, "scanchains_indexed", False):
            sc_bytes = getattr(def_section_index, "scanchains_bytes", b"") or b""
            sc_ranges = getattr(def_section_index, "scanchains_ranges", ()) or ()
            total_sc_range = sum(max(0, e_off - s_off) for s_off, e_off in sc_ranges)
            if sc_ranges and total_sc_range > len(sc_bytes):
                chunks_sc: list[bytes] = []
                with def_path.open("rb") as fh_sc:
                    for s_off, e_off in sc_ranges:
                        if e_off > s_off:
                            fh_sc.seek(s_off)
                            chunks_sc.append(fh_sc.read(e_off - s_off))
                inline_chains = parse_scanchains_from_bytes(b"\n".join(chunks_sc))
            elif sc_bytes:
                inline_chains = parse_scanchains_from_bytes(sc_bytes)
            elif sc_ranges:
                chunks_sc = []
                with def_path.open("rb") as fh_sc:
                    for s_off, e_off in sc_ranges:
                        if e_off > s_off:
                            fh_sc.seek(s_off)
                            chunks_sc.append(fh_sc.read(e_off - s_off))
                inline_chains = parse_scanchains_from_bytes(b"\n".join(chunks_sc))
            else:
                inline_chains = []
        else:
            inline_chains = parse_scanchains_from_def(def_path)
        if inline_chains:
            parsed_chains.extend(inline_chains)
            has_scan_def = True

    if not parsed_chains and not all_specs:
        return None

    needed_chain_insts: set[str] = set()
    for ch in parsed_chains:
        if ch.start_inst and not ch.start_is_pin:
            needed_chain_insts.add(ch.start_inst)
        if ch.stop_inst and not ch.stop_is_pin:
            needed_chain_insts.add(ch.stop_inst)
        for nd in ch.nodes:
            needed_chain_insts.add(nd.inst_name)

    exact_spec_idx: dict[str, list[int]] = {}
    prefix_specs: list[tuple[str, str, int]] = []
    for idx, sp in enumerate(all_specs):
        hp = sp.hier_path.strip("/")
        exact_spec_idx.setdefault(hp, []).append(idx)
        prefix_specs.append((hp, hp + "/", idx))
    prefix_by_root: dict[str, list[tuple[str, int]]] = {}
    for hp, hp_slash, idx in prefix_specs:
        root_seg = hp.split("/", 1)[0]
        prefix_by_root.setdefault(root_seg, []).append((hp_slash, idx))

    spec_acc: list[list[float]] = [[0.0, float("inf"), float("inf"), float("-inf"), float("-inf"), 0.0, 0.0] for _ in all_specs]
    inst_coords: dict[str, tuple[float, float]] = {}

    for m in scene.macros:
        ow, oh = oriented_size(m.width, m.height, m.orient)
        mx0, my0, mx1, my1 = m.llx, m.lly, m.llx + ow, m.lly + oh
        mcx, mcy = 0.5 * (mx0 + mx1), 0.5 * (my0 + my1)
        if m.inst_name in needed_chain_insts:
            inst_coords[m.inst_name] = (mcx, mcy)
        if m.inst_name in exact_spec_idx:
            for sidx in exact_spec_idx[m.inst_name]:
                acc = spec_acc[sidx]
                acc[0] += 1.0
                acc[1] = min(acc[1], mx0)
                acc[2] = min(acc[2], my0)
                acc[3] = max(acc[3], mx1)
                acc[4] = max(acc[4], my1)
                acc[5] += mcx
                acc[6] += mcy

    rs_mod = require_rust_accel()
    if needed_chain_insts or all_specs:
        comp_ranges_rs = (
            list(getattr(def_section_index, "comp_ranges", ()) or ())
            if def_section_index is not None
            else []
        )
        dbu_rs = float(getattr(def_section_index, "dbu", 0.0) or 0.0) if def_section_index is not None else 0.0
        if dbu_rs <= 0.0:
            idx_tmp = rs_mod.index_def_sections_rs(str(def_path))
            dbu_rs = float(idx_tmp.get("dbu") or 1000.0)
            if not comp_ranges_rs:
                comp_ranges_rs = list(idx_tmp.get("comp_ranges") or ())
        master_half_wh: dict[bytes, tuple[float, float]] = {}
        if lef_macros:
            for mname, minfo in lef_macros.items():
                if not minfo:
                    continue
                w = float(minfo.get("width") or minfo.get("width_um") or 0.0)
                h = float(minfo.get("height") or minfo.get("height_um") or 0.0)
                if w > 0.0 and h > 0.0:
                    master_half_wh[mname.encode("utf-8")] = (0.5 * w, 0.5 * h)
        needed_b = [s.encode("utf-8") for s in needed_chain_insts]
        exact_b = {k.encode("utf-8"): v for k, v in exact_spec_idx.items()}
        prefix_b = {
            k.encode("utf-8"): [(hp_s.encode("utf-8"), sidx) for hp_s, sidx in v]
            for k, v in prefix_by_root.items()
        }
        eff_w = min(workers or (os.cpu_count() or 4), 16)
        rs_coords, rs_accs = rs_mod.scan_def_components_for_scan_rs(
            str(def_path),
            comp_ranges_rs,
            dbu_rs,
            master_half_wh,
            needed_b,
            exact_b,
            prefix_b,
            len(all_specs),
            eff_w,
        )
        inst_coords.update(rs_coords)
        for sidx, r_acc in enumerate(rs_accs):
            if r_acc[0] > 0.0:
                acc = spec_acc[sidx]
                acc[0] += r_acc[0]
                acc[1] = min(acc[1], r_acc[1])
                acc[2] = min(acc[2], r_acc[2])
                acc[3] = max(acc[3], r_acc[3])
                acc[4] = max(acc[4], r_acc[4])
                acc[5] += r_acc[5]
                acc[6] += r_acc[6]

    pin_by_name: dict[str, PinMarker] = {p.name: p for p in scene.pins}
    all_pins_xy: list[tuple[str, float, float]] = [(p.name, float(p.x), float(p.y)) for p in scene.pins]
    hard_macros_strict: list[tuple[float, float, float, float, str]] = []
    for m in scene.macros:
        ow, oh = oriented_size(m.width, m.height, m.orient)
        if m.kind in ("sram", "macro", "subblock") and ow > 2.0 and oh > 2.0:
            shrink = min(0.5, 0.1 * min(ow, oh))
            hard_macros_strict.append((
                m.llx + shrink,
                m.lly + shrink,
                m.llx + ow - shrink,
                m.lly + oh - shrink,
                m.inst_name,
            ))

    cts_anchors = _extract_cts_clock_anchors(cts_pack)

    occ_elements: list[ScanElementEntry] = []
    dft_elements: list[ScanElementEntry] = []
    occ_id_seq = 0
    dft_id_seq = 0

    for idx, sp in enumerate(all_specs):
        acc = spec_acc[idx]
        cnt = int(acc[0])
        if cnt <= 0:
            continue
        bx0, by0, bx1, by1 = acc[1], acc[2], acc[3], acc[4]
        cx = acc[5] / cnt
        cy = acc[6] / cnt
        intra_span = math.hypot(max(0.0, bx1 - bx0), max(0.0, by1 - by0))

        cts_root_um: tuple[float, float] | None = None
        cts_dist_um: float | None = None
        if sp.clock_domain and cts_anchors:
            anchor = cts_anchors.get(sp.clock_domain.lower())
            if anchor is None:
                low = sp.clock_domain.lower()
                for ck, xy in cts_anchors.items():
                    if low in ck or ck in low:
                        anchor = xy
                        break
            if anchor is not None:
                cts_root_um = (round(anchor[0], 2), round(anchor[1], 2))
                cts_dist_um = round(abs(cx - anchor[0]) + abs(cy - anchor[1]), 2)

        nearest_pin_name: str | None = None
        nearest_pin_um: float | None = None
        nearest_pin_pos_um: tuple[float, float] | None = None
        cand_pins: list[tuple[str, float, float]] = []
        for pname in sp.related_pins:
            pm = pin_by_name.get(pname)
            if pm is not None:
                cand_pins.append((pm.name, float(pm.x), float(pm.y)))
        if not cand_pins and sp.kind in ("edt", "edt_decomp", "edt_comp", "wbr", "pse") and all_pins_xy:
            cand_pins = all_pins_xy
        if cand_pins:
            best_p_d = float("inf")
            best_p: tuple[str, float, float] | None = None
            for pname, px, py in cand_pins:
                d = abs(cx - px) + abs(cy - py)
                if d < best_p_d:
                    best_p_d = d
                    best_p = (pname, px, py)
            if best_p is not None:
                nearest_pin_name = best_p[0]
                nearest_pin_um = round(best_p_d, 2)
                nearest_pin_pos_um = (round(best_p[1], 2), round(best_p[2], 2))

        in_channel = (
            _point_in_narrow_macro_channel(cx, cy, hard_macros_strict)
            if sp.kind in ("occ", "edt", "edt_decomp", "edt_comp") and hard_macros_strict
            else False
        )

        is_occ = sp.kind == "occ"
        eid = occ_id_seq if is_occ else dft_id_seq
        if is_occ:
            occ_id_seq += 1
        else:
            dft_id_seq += 1

        entry = ScanElementEntry(
            id=eid,
            kind=sp.kind,
            name=sp.name or sp.hier_path.rsplit("/", 1)[-1],
            hier_path=sp.hier_path,
            clock_domain=sp.clock_domain or None,
            cell_count=cnt,
            bbox_um=(round(bx0, 2), round(by0, 2), round(bx1, 2), round(by1, 2)),
            cx_um=round(cx, 2),
            cy_um=round(cy, 2),
            intra_span_um=round(intra_span, 2),
            cts_root_um=cts_root_um,
            cts_dist_um=cts_dist_um,
            nearest_pin_name=nearest_pin_name,
            nearest_pin_um=nearest_pin_um,
            nearest_pin_pos_um=nearest_pin_pos_um,
            in_macro_channel=in_channel,
            note=sp.note or None,
        )
        if is_occ:
            occ_elements.append(entry)
        else:
            dft_elements.append(entry)

    long_hop_thresh = round(max(50.0, die_diag * 0.08), 1)
    chains_with_polylines: list[tuple[ScanChainSummary, bytes | None]] = []
    top_long_hops: list[ScanLongHopEntry] = []
    partitions: list[ScanPartitionSummary] = []
    matched_n = 0
    unresolved_total = 0
    total_scan_bits = 0
    min_bits = 0
    median_bits = 0.0
    max_bits = 0
    imbalance_pct = 0.0
    total_wl = 0.0
    mean_detour = 1.0
    g_p95 = 0.0
    g_max = 0.0
    total_long_hops = 0
    total_cross_macro = 0

    if parsed_chains:
        rs_chains_in = [
            (
                ch.name,
                ch.partition,
                ch.maxbits,
                ch.start_inst,
                ch.start_pin,
                bool(ch.start_is_pin),
                ch.stop_inst,
                ch.stop_pin,
                bool(ch.stop_is_pin),
                [(nd.inst_name, bool(nd.is_ordered), int(nd.bits)) for nd in ch.nodes],
            )
            for ch in parsed_chains
        ]
        pin_coords_rs = {p.name: (float(p.x), float(p.y)) for p in scene.pins}
        eff_w = min(workers or (os.cpu_count() or 4), 16)
        rs_out = rs_mod.compute_scan_chains_metrics_rs(
            rs_chains_in,
            inst_coords,
            pin_coords_rs,
            hard_macros_strict,
            die_bbox,
            long_hop_thresh,
            eff_w,
        )
        for row in rs_out["chains"]:
            summary = ScanChainSummary(
                id=row[0],
                name=row[1],
                partition=row[2],
                start_name=row[3],
                stop_name=row[4],
                node_count=row[5],
                ff_count=row[6],
                bit_count=row[7],
                ordered_count=row[8],
                floating_count=row[9],
                unresolved_count=row[10],
                bbox_um=tuple(row[11]) if row[11] is not None else None,
                total_wl_um=row[12],
                mst_lb_um=row[13],
                detour_ratio=row[14],
                mean_hop_um=row[15],
                p95_hop_um=row[16],
                max_hop_um=row[17],
                long_hop_count=row[18],
                cross_macro_hop_count=row[19],
            )
            chains_with_polylines.append((summary, bytes(row[20]) if row[20] is not None else None))
        top_long_hops = [
            ScanLongHopEntry(
                chain_id=lh[0],
                chain_name=lh[1],
                hop_index=lh[2],
                x0_um=lh[3],
                y0_um=lh[4],
                x1_um=lh[5],
                y1_um=lh[6],
                manhattan_um=lh[7],
                crosses_macro=bool(lh[8]),
                crossed_macro_name=lh[9],
            )
            for lh in rs_out["long_hops"]
        ]
        partitions = [
            ScanPartitionSummary(
                name=pr[0],
                chain_count=pr[1],
                ff_count=pr[2],
                bit_count=pr[3],
                total_wl_um=pr[4],
                bbox_um=tuple(pr[5]) if pr[5] is not None else None,
            )
            for pr in rs_out["partitions"]
        ]
        matched_n = int(rs_out["matched_ff_count"])
        unresolved_total = int(rs_out["unresolved_total"])
        total_scan_bits = int(rs_out["total_scan_bits"])
        min_bits = int(rs_out["min_bits"])
        median_bits = float(rs_out["median_bits"])
        max_bits = int(rs_out["max_bits"])
        imbalance_pct = float(rs_out["imbalance_pct"])
        total_wl = float(rs_out["total_wl"])
        mean_detour = float(rs_out["mean_detour"])
        g_p95 = float(rs_out["g_p95"])
        g_max = float(rs_out["g_max"])
        total_long_hops = int(rs_out["total_long_hops"])
        total_cross_macro = int(rs_out["total_cross_macro"])

    non_scan_ffs: int | None = None
    scan_cov_pct: float | None = None
    if has_scan_def and total_def_ff_count is not None and total_def_ff_count > 0:
        non_scan_ffs = max(0, int(total_def_ff_count) - matched_n)
        scan_cov_pct = round(min(100.0, (matched_n / float(total_def_ff_count)) * 100.0), 2)

    edt_cnt = sum(1 for el in dft_elements if el.kind in ("edt", "edt_decomp", "edt_comp"))
    wbr_cnt = sum(1 for el in dft_elements if el.kind == "wbr")
    lockup_cnt = sum(1 for el in dft_elements if el.kind == "lockup")
    sib_cnt = sum(1 for el in dft_elements if el.kind == "sib")
    pse_cnt = sum(1 for el in dft_elements if el.kind == "pse")
    other_cnt = sum(1 for el in dft_elements if el.kind == "other")

    totals = ScanPackTotals(
        occ_count=len(occ_elements),
        edt_count=edt_cnt,
        wbr_count=wbr_cnt,
        lockup_count=lockup_cnt,
        sib_count=sib_cnt,
        pse_count=pse_cnt,
        other_dft_count=other_cnt,
        chain_count=len(chains_with_polylines),
        partition_count=len(partitions),
        total_scan_ffs=sum(len(ch.nodes) for ch in parsed_chains),
        total_scan_bits=total_scan_bits,
        unresolved_scan_ffs=unresolved_total,
        min_chain_bits=min_bits,
        median_chain_bits=round(median_bits, 1),
        max_chain_bits=max_bits,
        imbalance_pct=imbalance_pct,
        total_wirelength_um=round(total_wl, 2),
        mean_detour_ratio=mean_detour,
        p95_hop_um=g_p95,
        max_hop_um=g_max,
        total_long_hops=total_long_hops,
        total_cross_macro_hops=total_cross_macro,
        long_hop_threshold_um=long_hop_thresh,
        non_scan_ff_count=non_scan_ffs,
        scan_coverage_pct=scan_cov_pct,
    )

    if totals.occ_count == 0 and len(dft_elements) == 0 and totals.chain_count == 0:
        return None

    return build_scan_pack_artifacts(
        fp_ver=fp_ver,
        design_stage=design_stage,
        design_name=scene.design_name,
        source_tool=eff_source_tool,
        has_scan_def=has_scan_def,
        die_bbox_um=die_bbox,
        occ_elements=occ_elements,
        dft_elements=dft_elements,
        chains_with_polylines=chains_with_polylines,
        long_hops=top_long_hops,
        partitions=partitions,
        totals=totals,
        occ_threshold_um=occ_threshold_um,
    )
