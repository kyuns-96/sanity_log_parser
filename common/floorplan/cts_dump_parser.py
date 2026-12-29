"""CTS bounds file parser and unified EDA CTS dump parser (JSON + native Rust TSV)."""
from __future__ import annotations

import gzip
import json
from pathlib import Path

from ._rust_accel import require_rust_accel
from .cts_models import (
    RawCtsBound,
    RawCtsClockMeta,
    RawCtsData,
    RawCtsNode,
    RawCtsRoute,
    RawCtsSink,
    _PLACEHOLDER_PIN_TOKENS,
    _bool_val,
    _clean_opt_token,
    _float_or_none,
    _parse_source_pins,
)


def _open_text_maybe_gz(path: Path) -> str:
    if path.name.lower().endswith(".gz"):
        with gzip.open(path, "rt", encoding="utf-8-sig", errors="replace") as f:
            return f.read()
    return path.read_text(encoding="utf-8-sig", errors="replace")


def parse_cts_bounds_file(path: Path) -> list[RawCtsBound]:
    """Parse extra EDA movebounds from JSON or TSV(.gz) (ICC2 `get_bounds` / Innovus `get_db regions`)."""
    text = _open_text_maybe_gz(path)
    out: list[RawCtsBound] = []
    if path.name.lower().endswith((".json", ".json.gz")):
        raw = json.loads(text)
        items = raw.get("bounds", raw) if isinstance(raw, dict) else raw
        for item in items or []:
            if not isinstance(item, dict):
                continue
            name = str(item.get("name") or "").strip()
            if not name:
                continue
            btype = str(item.get("bound_type") or item.get("type") or "movebound").strip().lower()
            if btype not in ("fence", "guide", "soft", "exclusive", "movebound", "region"):
                btype = "movebound"
            polys: list[list[tuple[float, float]]] = []
            for p in item.get("polygons") or []:
                pts = [(round(float(pt[0]), 4), round(float(pt[1]), 4)) for pt in p if len(pt) >= 2]
                if len(pts) >= 3:
                    polys.append(pts)
            for rect in item.get("rects") or ([] if "bbox" not in item else [item["bbox"]]):
                if len(rect) >= 4:
                    x0, y0, x1, y1 = [round(float(v), 4) for v in rect[:4]]
                    if x1 > x0 and y1 > y0:
                        polys.append([(x0, y0), (x1, y0), (x1, y1), (x0, y1)])
            if polys:
                pats = [str(p).strip() for p in (item.get("member_patterns") or item.get("patterns") or []) if str(p).strip()]
                out.append(RawCtsBound(name=name[:256], bound_type=btype, polygons=polys[:64], member_patterns=pats[:64]))  # type: ignore[arg-type]
        return out

    # TSV format: BOUND <name> <type> <x0,y0;x1,y1;... or x0,y0,x1,y1> [pat1,pat2]
    for line in text.splitlines():
        s = line.strip()
        if not s or s.startswith("#"):
            continue
        cols = s.split("\t")
        if cols[0].upper() == "BOUND":
            cols = cols[1:]
        if len(cols) < 3:
            continue
        name = cols[0].strip()
        btype = cols[1].strip().lower()
        if btype not in ("fence", "guide", "soft", "exclusive", "movebound", "region"):
            btype = "movebound"
        geom = cols[2].strip()
        polys = []
        for shape in geom.split("|"):
            shape = shape.strip()
            if ";" in shape:
                pts = []
                for pair in shape.split(";"):
                    xy = [v.strip() for v in pair.split(",") if v.strip()]
                    if len(xy) >= 2:
                        pts.append((round(float(xy[0]), 4), round(float(xy[1]), 4)))
                if len(pts) >= 3:
                    polys.append(pts)
            else:
                vals = [float(v.strip()) for v in shape.split(",") if v.strip()]
                if len(vals) >= 4:
                    x0, y0, x1, y1 = vals[:4]
                    if x1 > x0 and y1 > y0:
                        polys.append([(x0, y0), (x1, y0), (x1, y1), (x0, y1)])
        pats = [p.strip() for p in (cols[3].split(",") if len(cols) > 3 else []) if p.strip()]
        if name and polys:
            out.append(RawCtsBound(name=name[:256], bound_type=btype, polygons=polys[:64], member_patterns=pats[:64]))  # type: ignore[arg-type]
    return out


def parse_cts_dump_file(path: Path) -> RawCtsData:
    """Parse unified lightweight CTS dump (JSON/JSON.gz or TSV/TSV.gz) from ICC2/Fusion Compiler or Innovus."""
    if not path.is_file():
        raise FileNotFoundError(f"CTS dump file not found: {path}")
    data = RawCtsData()
    lower = path.name.lower()

    if not lower.endswith((".json", ".json.gz")):
        rs_mod = require_rust_accel()
        parsed = rs_mod.parse_cts_tsv_dump_rs(str(path))
        data.source_tool = parsed["source_tool"]  # type: ignore[assignment]
        data.corner = parsed["corner"]
        for cname, resolved_rpin, rx, ry, parent_clk, is_gen, gen_rule, p_ns, src_pins in parsed["clocks"]:
            data.clock_roots[cname] = (resolved_rpin, rx, ry)
            data.clock_meta[cname] = RawCtsClockMeta(
                parent_clock=parent_clk,
                is_generated=is_gen,
                gen_rule=gen_rule,
                period_ns=p_ns,
                source_pins=tuple(src_pins),
            )
        for bname, btype, poly, pats in parsed["bounds"]:
            data.bounds.append(RawCtsBound(
                name=bname,
                bound_type=btype,  # type: ignore[arg-type]
                polygons=[list(poly)],
                member_patterns=list(pats),
            ))
        for nid, pid, clk, dep, role, x, y, arr, slew, fo, sg, bnd, hint, sviol in parsed["nodes"]:
            data.nodes.append(RawCtsNode(
                node_id=nid,
                parent_id=pid,
                clock=clk,
                x=x,
                y=y,
                depth=dep,
                role=role,
                skew_group=sg,
                arrival_ps=arr,
                slew_ps=slew,
                fanout=fo,
                bound=bnd,
                inst_hint=hint,
                slew_violation=sviol,
            ))
        for pid, clk, dep, x, y, arr, skew, slew, is_mac, is_lat, mac_inst, pin_nm, sg, bnd, hint, sviol in parsed["sinks"]:
            data.sinks.append(RawCtsSink(
                parent_node_id=pid,
                clock=clk,
                x=x,
                y=y,
                depth=dep,
                skew_group=sg,
                arrival_ps=arr,
                skew_ps=skew,
                slew_ps=slew,
                is_macro=is_mac,
                is_latch=is_lat,
                macro_inst=mac_inst,
                pin_name=pin_nm,
                bound=bnd,
                inst_hint=hint,
                slew_violation=sviol,
            ))
        for clk, lay, dep, x0, y0, x1, y1, w, is_tr, is_lf, is_ndr, is_sh in parsed["routes"]:
            data.routes.append(RawCtsRoute(
                clock=clk,
                layer=lay,
                x0=x0,
                y0=y0,
                x1=x1,
                y1=y1,
                depth=dep,
                width_um=w,
                is_trunk=is_tr,
                is_leaf=is_lf,
                is_ndr=is_ndr,
                is_shield=is_sh,
            ))
        return data

    text = _open_text_maybe_gz(path)
    raw = json.loads(text)
    tool_raw = str(raw.get("tool") or raw.get("source_tool") or "icc2").strip().lower()
    data.source_tool = tool_raw if tool_raw in ("icc2", "fc", "innovus", "def", "mixed") else "mixed"  # type: ignore[assignment]
    data.corner = str(raw.get("corner") or raw.get("scenario") or "").strip()[:120]
    for ck in raw.get("clocks") or []:
        if isinstance(ck, dict) and ck.get("name"):
            cname = str(ck["name"]).strip()
            if not cname:
                continue
            src_inst = str(ck.get("source_inst") or "").strip()
            if "sources" in ck:
                src_pins = _parse_source_pins(ck.get("sources"), source_inst=src_inst)
            elif "source_pins" in ck:
                src_pins = _parse_source_pins(ck.get("source_pins"), source_inst=src_inst)
            else:
                src_pins = _parse_source_pins(ck.get("source_pin"), ck.get("root_pin"), source_inst=src_inst)
            raw_rpin = str(ck.get("root_pin") or "").strip()
            if raw_rpin.upper() in _PLACEHOLDER_PIN_TOKENS:
                raw_rpin = ""
            if ("sources" in ck or "source_pins" in ck) and not src_pins:
                resolved_rpin = ""
            else:
                resolved_rpin = raw_rpin or (src_pins[0] if src_pins else "")
            data.clock_roots[cname] = (
                resolved_rpin,
                float(ck.get("root_x") or 0.0),
                float(ck.get("root_y") or 0.0),
            )
            parent_clk = str(ck.get("parent_clock") or ck.get("master_clock") or "").strip()
            if parent_clk.upper() in _PLACEHOLDER_PIN_TOKENS:
                parent_clk = ""
            raw_parents = ck.get("parent_clocks") or ck.get("master_clocks")
            parent_clks_list: list[str] = []
            if parent_clk:
                parent_clks_list.append(parent_clk[:256])
            if isinstance(raw_parents, (list, tuple)):
                for rp in raw_parents:
                    s_rp = str(rp or "").strip()[:256]
                    if s_rp and s_rp.upper() not in _PLACEHOLDER_PIN_TOKENS and s_rp not in parent_clks_list:
                        parent_clks_list.append(s_rp)
            if not parent_clk and parent_clks_list:
                parent_clk = parent_clks_list[0]
            is_gen = _bool_val(ck.get("is_generated")) or bool(parent_clks_list)
            gen_rule = str(ck.get("gen_rule") or "").strip()
            if not gen_rule and ck.get("divide_by"):
                gen_rule = f"/{ck['divide_by']}"
            elif not gen_rule and ck.get("multiply_by"):
                gen_rule = f"*{ck['multiply_by']}"
            p_ns = _float_or_none(ck.get("period_ns") if ck.get("period_ns") is not None else ck.get("period"))
            if p_ns is not None and p_ns <= 0:
                p_ns = None
            data.clock_meta[cname] = RawCtsClockMeta(
                parent_clock=parent_clk[:256],
                parent_clocks=tuple(parent_clks_list),
                is_generated=is_gen,
                gen_rule=gen_rule[:32],
                period_ns=p_ns,
                source_pins=src_pins,
            )
    for b in raw.get("bounds") or []:
        if not isinstance(b, dict) or not b.get("name"):
            continue
        btype = str(b.get("bound_type") or b.get("type") or "movebound").strip().lower()
        if btype not in ("fence", "guide", "soft", "exclusive", "movebound", "region"):
            btype = "movebound"
        polys: list[list[tuple[float, float]]] = []
        for p in b.get("polygons") or []:
            pts = [(round(float(pt[0]), 4), round(float(pt[1]), 4)) for pt in p if len(pt) >= 2]
            if len(pts) >= 3:
                polys.append(pts)
        for rect in b.get("rects") or ([] if "bbox" not in b else [b["bbox"]]):
            if len(rect) >= 4:
                x0, y0, x1, y1 = [round(float(v), 4) for v in rect[:4]]
                if x1 > x0 and y1 > y0:
                    polys.append([(x0, y0), (x1, y0), (x1, y1), (x0, y1)])
        if polys:
            pats = [str(p).strip() for p in (b.get("member_patterns") or []) if str(p).strip()]
            data.bounds.append(RawCtsBound(name=str(b["name"])[:256], bound_type=btype, polygons=polys[:64], member_patterns=pats[:64]))  # type: ignore[arg-type]
    for nd in raw.get("nodes") or []:
        data.nodes.append(RawCtsNode(
            node_id=int(nd["id"]),
            parent_id=int(nd.get("parent_id", -1)),
            clock=str(nd["clock"]),
            x=float(nd.get("x") or 0.0),
            y=float(nd.get("y") or 0.0),
            depth=int(nd.get("depth", 0)),
            role=str(nd.get("role") or "buf").lower(),
            skew_group=_clean_opt_token(nd.get("skew_group")),
            arrival_ps=_float_or_none(nd.get("arrival_ps")),
            slew_ps=_float_or_none(nd.get("slew_ps")),
            fanout=int(nd.get("fanout", 0)),
            bound=_clean_opt_token(nd.get("bound")),
            expected_bound=_clean_opt_token(nd.get("expected_bound")),
            inst_hint=_clean_opt_token(nd.get("inst") or nd.get("inst_hint")),
            reconvergent=_bool_val(nd.get("reconvergent")),
            slew_violation=_bool_val(nd.get("slew_violation")),
        ))
    for sk in raw.get("sinks") or []:
        raw_pid = sk.get("parent_id") if sk.get("parent_id") is not None else sk.get("parent_node_id")
        raw_pin = _clean_opt_token(sk.get("pin_name") or sk.get("pin"))
        raw_hint = _clean_opt_token(
            sk.get("inst") or sk.get("inst_hint") or sk.get("pin_full_name") or sk.get("full_name")
        )
        data.sinks.append(RawCtsSink(
            parent_node_id=int(raw_pid) if raw_pid is not None else -1,
            clock=str(sk["clock"]),
            x=float(sk.get("x") or 0.0),
            y=float(sk.get("y") or 0.0),
            depth=int(sk.get("depth", 0)),
            skew_group=_clean_opt_token(sk.get("skew_group")),
            arrival_ps=_float_or_none(sk.get("arrival_ps")),
            skew_ps=_float_or_none(sk.get("skew_ps")),
            slew_ps=_float_or_none(sk.get("slew_ps")),
            is_macro=_bool_val(sk.get("is_macro")),
            is_latch=_bool_val(sk.get("is_latch")),
            macro_inst=_clean_opt_token(sk.get("macro_inst")),
            pin_name=raw_pin or "CLK",
            bound=_clean_opt_token(sk.get("bound")),
            expected_bound=_clean_opt_token(sk.get("expected_bound")),
            inst_hint=raw_hint,
            out_of_bound=_bool_val(sk.get("out_of_bound")),
            slew_violation=_bool_val(sk.get("slew_violation")),
        ))
    for rt in raw.get("routes") or []:
        data.routes.append(RawCtsRoute(
            clock=str(rt["clock"]),
            layer=str(rt["layer"]),
            x0=float(rt["x0"]),
            y0=float(rt["y0"]),
            x1=float(rt["x1"]),
            y1=float(rt["y1"]),
            depth=int(rt.get("depth", 0)),
            width_um=float(rt.get("width_um") or 0.0),
            is_trunk=_bool_val(rt.get("is_trunk", True)),
            is_leaf=_bool_val(rt.get("is_leaf", False)),
            is_ndr=_bool_val(rt.get("is_ndr", False)),
            is_shield=_bool_val(rt.get("is_shield", False)),
        ))
    return data
