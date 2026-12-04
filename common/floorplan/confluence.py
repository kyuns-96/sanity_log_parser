"""Create-Only (POST-only, zero GET/PUT/DELETE) Confluence Storage Format builder & Protocol."""
from __future__ import annotations

import base64
from dataclasses import dataclass
from html import escape
import re
from typing import Any, Protocol

_PAGE_ID_QUERY_RE = re.compile(r"[?&]pageId=(\d+)")
_PAGES_PATH_RE = re.compile(r"/pages/(?:viewpage\.action/)?(\d+)")
_SPACE_PATH_RE = re.compile(r"/(?:spaces|display)/([A-Za-z0-9_~-]+)")


class ConfluenceNotConfigured(Exception):
    """Raised when the corporate Confluence adapter has not been wired yet."""


class ConfluencePublishError(Exception):
    """Raised when the Confluence server rejects page or attachment creation."""


@dataclass(frozen=True)
class ConfluenceAttachment:
    filename: str
    mime_type: str
    content_bytes: bytes
    comment: str = ""


@dataclass(frozen=True)
class ConfluenceCreateRequest:
    """Strictly Create-Only payload: NO GET, PUT, or DELETE permissions are assumed."""
    space_key: str
    parent_page_id: str
    title: str
    storage_xhtml: str
    attachments: tuple[ConfluenceAttachment, ...]
    personal_pat: str
    actor_user_id: str


@dataclass(frozen=True)
class ConfluenceReceipt:
    page_id: str
    page_url: str | None = None
    uploaded_attachments: tuple[str, ...] = ()


class ConfluencePublisher(Protocol):
    def create_review_page(self, request: ConfluenceCreateRequest) -> ConfluenceReceipt: ...


def parse_confluence_parent_config(raw_url_or_id: str, explicit_space_key: str = "") -> tuple[str, str]:
    """Locally extract (space_key, parent_page_id) from a URL or ID without calling GET on Confluence."""
    text = (raw_url_or_id or "").strip()
    space = (explicit_space_key or "").strip()
    if not space and text:
        sm = _SPACE_PATH_RE.search(text)
        if sm:
            space = sm.group(1)

    page_id = ""
    if text.isdigit():
        page_id = text
    else:
        qm = _PAGE_ID_QUERY_RE.search(text)
        if qm:
            page_id = qm.group(1)
        else:
            pm = _PAGES_PATH_RE.search(text)
            if pm:
                page_id = pm.group(1)
    return space, page_id


def _status_macro_xhtml(verdict: str) -> str:
    v = (verdict or "PENDING").upper()
    colour = "Grey"
    title = v
    if v == "PASS":
        colour = "Green"
    elif v == "WARN":
        colour = "Yellow"
    elif v == "ACTION":
        colour = "Red"
    elif v == "PENDING":
        title = "미검토"
    return (
        '<ac:structured-macro ac:name="status">'
        f'<ac:parameter ac:name="colour">{colour}</ac:parameter>'
        f'<ac:parameter ac:name="title">{escape(title)}</ac:parameter>'
        "</ac:structured-macro>"
    )


def _info_panel_xhtml(title: str, body_html: str) -> str:
    return (
        '<ac:structured-macro ac:name="info">'
        f'<ac:parameter ac:name="title">{escape(title)}</ac:parameter>'
        f"<ac:rich-text-body>{body_html}</ac:rich-text-body>"
        "</ac:structured-macro>"
    )


def _fmt_val(v: Any, suffix: str = "") -> str:
    if v is None or v == "":
        return "—"
    if isinstance(v, (int, float)) and not isinstance(v, bool):
        if isinstance(v, int) or (isinstance(v, float) and v.is_integer()):
            return f"{int(v):,}{suffix}"
        return f"{v:,.2f}{suffix}"
    return f"{escape(str(v))}{suffix}"


def _multiline_html(text: str) -> str:
    return escape(text).replace("\r\n", "\n").replace("\n", "<br/>")


def _safe_hex_color(raw: Any, fallback: str = "#2563eb") -> str:
    s = str(raw or "").strip()
    return s if re.fullmatch(r"#[0-9a-fA-F]{3,8}", s) else fallback


def build_confluence_storage_xhtml(
    *,
    project_name: str,
    block_name: str,
    is_top: bool,
    fp_ver: str,
    prev_fp_ver: str | None,
    linked_net_ver: str | None,
    overall_verdict: str,
    summary_note: str,
    reviewer: str,
    published_at_display: str,
    publish_rev: int,
    dashboard_link: str | None,
    metrics: dict[str, Any] | None,
    checklist_rows: list[dict[str, Any]],
    review_pins: list[dict[str, Any]],
    bist_summary: list[dict[str, Any]],
    proposal_summary: dict[str, Any] | None,
    attachment_specs: list[tuple[str, str]],
    scene_stats: dict[str, Any] | None = None,
    metrics_instances: list[dict[str, Any]] | None = None,
    checklist_attachments: dict[str, list[tuple[str, str]]] | None = None,
    ahb_sram_rows: list[dict[str, Any]] | None = None,
    user_bound_rows: list[dict[str, Any]] | None = None,
    active_instances: list[dict[str, Any]] | None = None,
    memory_groups: list[dict[str, Any]] | None = None,
    cts_clocks_summary: list[dict[str, Any]] | None = None,
    step_progression_rows: list[dict[str, Any]] | None = None,
    screenshot_layout: str = "grid",
) -> str:
    """Build modern Confluence Storage Format XHTML pre-referencing exact attachment filenames.

    Screenshot-first layout: displays user-added Floorplan views and checklist Floorplan screenshots
    immediately above the fold (2-column at-a-glance grid or full-width 1-column stack) without
    burying screenshots under text summary tables.
    """
    scope_label = "TOP (Full-chip)" if is_top else f"Sub-block ({block_name})"
    use_grid = screenshot_layout != "stack"
    included_checklist = [row for row in checklist_rows if row.get("include_in_export", True) is not False]
    chk_att_map = checklist_attachments or {}
    ahb_rows = list(ahb_sram_rows or [])
    bound_rows = list(user_bound_rows or [])
    total_shots = len(attachment_specs) + sum(
        len(chk_att_map.get(str(row.get("item_id") or row.get("id") or "")) or [])
        for row in included_checklist
    )

    verdict_counts = {"PASS": 0, "WARN": 0, "ACTION": 0, "N/A": 0, "PENDING": 0}
    for row in included_checklist:
        vv = str(row.get("verdict") or "PENDING").upper()
        verdict_counts[vv if vv in verdict_counts else "PENDING"] += 1

    # Compact header bar so Floorplan screenshots are immediately visible on the first screen
    ver_str = f"<strong>{escape(fp_ver)}</strong>" + (f" (이전: {escape(prev_fp_ver)})" if prev_fp_ver else "")
    if linked_net_ver:
        ver_str += f" · <code>{escape(str(linked_net_ver))}</code>"
    die_meta = ""
    if scene_stats and scene_stats.get("die_width_um") is not None and scene_stats.get("die_height_um") is not None:
        die_meta = f" · Die {_fmt_val(scene_stats.get('die_width_um'))}×{_fmt_val(scene_stats.get('die_height_um'))} µm"

    out = [
        f"<p><strong>Design Atlas Floorplan Review</strong> · <code>Rev.{publish_rev}</code> · {escape(published_at_display)}"
        + (f' · <a href="{escape(dashboard_link)}">Design Atlas 열기</a>' if dashboard_link else "")
        + "</p>",
        '<table class="fp-meta-tbl"><tbody>',
        f"<tr><th>Project / 대상</th><td><strong>{escape(project_name)}</strong> / {escape(scope_label)}{die_meta}</td>"
        f"<th>Floorplan 버전</th><td>{ver_str}</td>"
        f"<th>종합 판정</th><td>{_status_macro_xhtml(overall_verdict)}</td></tr>",
        f"<tr><th>검토자</th><td>{escape(reviewer)}</td>"
        f"<th>첨부 스크린샷</th><td><strong>{total_shots}장</strong></td>"
        f"<th>체크리스트</th><td>"
        + (
            f"PASS <strong>{verdict_counts['PASS']}</strong> · WARN <strong>{verdict_counts['WARN']}</strong> · "
            f"ACTION <strong>{verdict_counts['ACTION']}</strong> · 미검토 {verdict_counts['PENDING']}"
            if included_checklist
            else "—"
        )
        + "</td></tr>",
        "</tbody></table>",
    ]

    if summary_note.strip():
        out.append(_info_panel_xhtml("종합 검토 의견", f"<p>{_multiline_html(summary_note.strip())}</p>"))

    def _img_block(fname: str, cap: str, width: int) -> str:
        return (
            f'<p class="fp-shot-cap"><strong>{escape(cap)}</strong></p>'
            f'<p><ac:image ac:width="{width}"><ri:attachment ri:filename="{escape(fname)}"/></ac:image></p>'
        )

    def _render_shot_pairs(shots: list[tuple[str, str]]) -> list[str]:
        if not shots:
            return []
        if not use_grid or len(shots) == 1:
            return [_img_block(fn, cap, 920) for fn, cap in shots]
        rows_html = ['<table class="fp-shot-grid"><tbody>']
        for i in range(0, len(shots), 2):
            left = shots[i]
            right = shots[i + 1] if i + 1 < len(shots) else None
            if right is None:
                rows_html.append(
                    f'<tr><td colspan="2" style="width:100%;vertical-align:top;">{_img_block(left[0], left[1], 920)}</td></tr>'
                )
            else:
                rows_html.append(
                    "<tr>"
                    f'<td style="width:50%;vertical-align:top;">{_img_block(left[0], left[1], 520)}</td>'
                    f'<td style="width:50%;vertical-align:top;">{_img_block(right[0], right[1], 520)}</td>'
                    "</tr>"
                )
        rows_html.append("</tbody></table>")
        return rows_html

    def _ahb_table_xhtml(rows: list[dict[str, Any]]) -> list[str]:
        if not rows:
            return ['<p style="color:#92400e;font-size:13px;"><em>※ AHB Bus Access 필요 SRAM Memory List 미등록</em></p>']
        tbl = [
            f"<p><strong>AHB Bus Access 필요 SRAM Memory List ({len(rows)}개)</strong></p>",
            "<table><thead><tr><th>#</th><th>SRAM Instance</th><th>Master</th><th>배치 좌표 (µm)</th><th>방향</th><th>BIST Group</th><th>Async Bridge / 포트 근접 메모</th></tr></thead><tbody>",
        ]
        for r_idx, sr in enumerate(rows, start=1):
            llx_v = sr.get("llx")
            lly_v = sr.get("lly")
            coord_s = f"<code>({llx_v}, {lly_v})</code>" if (llx_v is not None and lly_v is not None) else '<span style="color:#92400e;">도면 미매칭</span>'
            tbl.append(
                f"<tr><td>{r_idx}</td>"
                f"<td><code>{escape(str(sr.get('inst_name') or ''))}</code></td>"
                f"<td><code>{escape(str(sr.get('master') or '—'))}</code></td>"
                f"<td>{coord_s}</td>"
                f"<td><code>{escape(str(sr.get('orient') or '—'))}</code></td>"
                f"<td>{_fmt_val(sr.get('bist_group'))}</td>"
                f"<td>{_multiline_html(str(sr.get('note') or '').strip()) if str(sr.get('note') or '').strip() else '—'}</td></tr>"
            )
        tbl.append("</tbody></table>")
        return tbl

    def _user_bounds_table_xhtml(rows: list[dict[str, Any]]) -> list[str]:
        if not rows:
            return []
        tbl = [
            f"<p><strong>CMU Floorplan Bound 설정 ({len(rows)}개)</strong></p>",
            "<table><thead><tr><th>#</th><th>Bound 이름</th><th>Tool</th><th>유형</th><th>좌표 (µm)</th><th>대상 패턴</th><th>포함률 / 이탈</th></tr></thead><tbody>",
        ]
        cmd_lines: list[str] = []
        for r_idx, br in enumerate(rows, start=1):
            tool_raw = str(br.get("source_tool") or "fusion_compiler")
            tool_lbl = "Fusion Compiler" if tool_raw == "fusion_compiler" else "Innovus"
            btype = str(br.get("bound_type") or "fence").upper()
            ff_only = bool(br.get("ff_only"))
            btype_s = f"{btype} · FF ONLY" if ff_only else btype
            bbox = br.get("bbox")
            if isinstance(bbox, (list, tuple)) and len(bbox) == 4:
                b0, b1, b2, b3 = (escape(str(c)) for c in bbox)
                coord_s = f"<code>({b0}, {b1}) ~ ({b2}, {b3})</code>"
            else:
                coord_s = "—"
            pats = [str(x) for x in (br.get("member_patterns") or []) if str(x).strip()]
            pat_s = ", ".join(f"<code>{escape(p)}</code>" for p in pats[:4]) + (f" 외 {len(pats) - 4}" if len(pats) > 4 else "") if pats else "—"
            inside_pct = br.get("inside_pct")
            out_cells = br.get("outside_cells")
            out_macros = br.get("outside_macros") or []
            pct_val: float | None = None
            if inside_pct is not None:
                try:
                    pct_val = float(inside_pct)
                except (TypeError, ValueError):
                    pct_val = None
            if pct_val is not None:
                col = "#166534" if (pct_val >= 99.5 and not out_macros) else ("#b45309" if (pct_val >= 80 and not out_macros) else "#dc2626")
                extra_parts: list[str] = []
                if out_cells is not None:
                    try:
                        out_cells_i = int(out_cells)
                    except (TypeError, ValueError):
                        out_cells_i = 0
                    if out_cells_i > 0:
                        unit_lbl = "FF/LAT" if ff_only else "cells"
                        extra_parts.append(f"이탈 {'~' if not ff_only else ''}{out_cells_i:,} {unit_lbl}")
                if out_macros and not ff_only:
                    extra_parts.append(f"Macro 이탈 {len(out_macros)}개")
                extra_s = f" ({', '.join(extra_parts)})" if extra_parts else ""
                pct_prefix = "FF/LAT " if ff_only else ""
                contain_s = f'<span style="color:{col};font-weight:700;">{pct_prefix}{pct_val:.1f}% 포함</span>{escape(extra_s)}'
            else:
                contain_s = "—"
            tbl.append(
                f"<tr><td>{r_idx}</td>"
                f"<td><code>{escape(str(br.get('name') or ''))}</code></td>"
                f"<td>{escape(tool_lbl)}</td>"
                f"<td><code>{escape(btype_s)}</code></td>"
                f"<td>{coord_s}</td>"
                f"<td>{pat_s}</td>"
                f"<td>{contain_s}</td></tr>"
            )
            cmd_txt = str(br.get("command") or "").strip()
            if cmd_txt:
                cmd_lines.append(f"# [{tool_lbl}] {br.get('name')}\n{cmd_txt}")
        tbl.append("</tbody></table>")
        if cmd_lines:
            tbl.append(
                f'<pre class="fp-cmd-pre" style="margin:6px 0 12px;padding:9px 12px;border:1px solid #cbd5e1;border-radius:6px;background:#0f172a;color:#e2e8f0;overflow:auto;font-size:11.5px;line-height:1.45;">'
                f'<code style="background:transparent;color:inherit;padding:0;font-size:inherit;">{escape(chr(10).join(cmd_lines))}</code></pre>'
            )
        return tbl

    sec_no = 1

    # 1. User-added Floorplan View Screenshots (FRONT AND CENTER, immediately visible above the fold)
    if attachment_specs:
        out.append(f"<h2>{sec_no}. Floorplan 추가 뷰 스크린샷 ({len(attachment_specs)}장)</h2>")
        sec_no += 1
        out.extend(_render_shot_pairs(attachment_specs))

    # 2. Checklist Floorplan Screenshots (directly visual, no redundant text-only pre-table hiding images)
    ahb_rendered_in_item = False
    bounds_rendered_in_item = False
    if included_checklist:
        out.append(f"<h2>{sec_no}. 체크리스트별 Floorplan 스크린샷</h2>")
        sec_no += 1

        def _render_compact_card_cell(idx: int, row: dict[str, Any], img_width: int = 520) -> str:
            item_id = str(row.get("item_id") or row.get("id") or "")
            verdict = str(row.get("verdict") or "PENDING")
            comment_txt = str(row.get("comment") or "").strip()
            item_atts = chk_att_map.get(item_id) or []
            parts = [
                f'<p class="fp-chk-card-head"><strong>{idx}. {escape(str(row.get("title") or ""))}</strong> {_status_macro_xhtml(verdict)}</p>'
            ]
            if comment_txt:
                parts.append(f'<p class="fp-chk-comment">{_multiline_html(comment_txt)}</p>')
            if item_atts:
                fn, cap = item_atts[0]
                parts.append(_img_block(fn, cap, img_width))
            return "".join(parts)

        pending_grid_cards: list[tuple[int, dict[str, Any]]] = []

        def _flush_grid_cards() -> None:
            if not pending_grid_cards:
                return
            out.append('<table class="fp-shot-grid"><tbody>')
            for i in range(0, len(pending_grid_cards), 2):
                l_idx, l_row = pending_grid_cards[i]
                r_pair = pending_grid_cards[i + 1] if i + 1 < len(pending_grid_cards) else None
                if r_pair is None:
                    out.append(
                        f'<tr><td colspan="2" style="width:100%;vertical-align:top;">{_render_compact_card_cell(l_idx, l_row, 920)}</td></tr>'
                    )
                else:
                    out.append(
                        "<tr>"
                        f'<td style="width:50%;vertical-align:top;">{_render_compact_card_cell(l_idx, l_row, 520)}</td>'
                        f'<td style="width:50%;vertical-align:top;">{_render_compact_card_cell(r_pair[0], r_pair[1], 520)}</td>'
                        "</tr>"
                    )
            out.append("</tbody></table>")
            pending_grid_cards.clear()

        for idx, row in enumerate(included_checklist, start=1):
            item_id = str(row.get("item_id") or row.get("id") or "")
            verdict = str(row.get("verdict") or "PENDING")
            comment_txt = str(row.get("comment") or "").strip()
            item_atts = chk_att_map.get(item_id) or []
            is_wide = (
                (item_id == "chk_async_ahb_sram")
                or (item_id == "chk_cmu_clock_skew" and bool(bound_rows))
                or (len(item_atts) >= 2)
                or (not use_grid)
            )

            if not is_wide:
                pending_grid_cards.append((idx, row))
                continue

            _flush_grid_cards()
            out.append(f"<h3>{idx}. {escape(str(row.get('title') or ''))} {_status_macro_xhtml(verdict)}</h3>")
            if comment_txt:
                out.append(f"<p>{_multiline_html(comment_txt)}</p>")
            if item_id == "chk_cmu_clock_skew" and bound_rows:
                out.extend(_user_bounds_table_xhtml(bound_rows))
                bounds_rendered_in_item = True
            if item_id == "chk_async_ahb_sram":
                out.extend(_ahb_table_xhtml(ahb_rows))
                ahb_rendered_in_item = True
            if item_atts:
                out.extend(_render_shot_pairs(item_atts))

        _flush_grid_cards()

    if bound_rows and not bounds_rendered_in_item:
        out.extend(_user_bounds_table_xhtml(bound_rows))
    if ahb_rows and not ahb_rendered_in_item:
        out.extend(_ahb_table_xhtml(ahb_rows))

    # Optional supplementary tables (only rendered when explicitly opted in)
    if active_instances:
        out.append(f"<h2>{sec_no}. 표시 Instance 물리 배치 요약</h2>")
        sec_no += 1
        out.append("<table><thead><tr><th>Instance 경로</th><th>Std-cell 수</th><th>셀 면적 (µm²)</th><th>소속 Hard Macro</th></tr></thead><tbody>")
        for inst in active_instances[:40]:
            col = _safe_hex_color(inst.get("color"))
            out.append(
                f'<tr><td><span style="display:inline-block;width:10px;height:10px;border-radius:2px;background:{col};margin-right:6px;"></span>'
                f"<code>{escape(str(inst.get('path') or ''))}</code></td>"
                f"<td>{_fmt_val(inst.get('cell_count'))}</td>"
                f"<td>{_fmt_val(inst.get('area_um2'))}</td>"
                f"<td>{_fmt_val(inst.get('macro_count', 0))}</td></tr>"
            )
        out.append("</tbody></table>")

    if cts_clocks_summary:
        out.append(f"<h2>{sec_no}. CTS · Clock Tree QoR 요약</h2>")
        sec_no += 1
        out.append(
            "<table><thead><tr><th>Clock</th><th>Sink 수</th><th>Clock Cell</th><th>Depth (Min~Max)</th>"
            "<th>Latency (Min~Max ps)</th><th>Global Skew (ps)</th><th>Max Slew (ps)</th><th>Bound 이탈</th></tr></thead><tbody>"
        )
        for ck in cts_clocks_summary[:40]:
            lat_lo = ck.get("min_latency_ps")
            lat_hi = ck.get("max_latency_ps")
            lat_s = f"{_fmt_val(lat_lo)} ~ {_fmt_val(lat_hi)}" if (lat_lo is not None and lat_hi is not None) else "—"
            oob = int(ck.get("out_of_bound_sinks") or 0)
            oob_html = f'<span style="color:#dc2626;font-weight:700;">{oob}개</span>' if oob > 0 else "0"
            out.append(
                f"<tr><td><code>{escape(str(ck.get('name') or ''))}</code></td>"
                f"<td>{_fmt_val(ck.get('sink_count'))}</td>"
                f"<td>{_fmt_val(ck.get('cell_count'))}</td>"
                f"<td>{_fmt_val(ck.get('min_depth'))} ~ {_fmt_val(ck.get('max_depth'))}</td>"
                f"<td>{lat_s}</td>"
                f"<td><strong>{_fmt_val(ck.get('global_skew_ps'))}</strong></td>"
                f"<td>{_fmt_val(ck.get('max_slew_ps'))}</td>"
                f"<td>{oob_html}</td></tr>"
            )
        out.append("</tbody></table>")

    if step_progression_rows:
        first_st = str(step_progression_rows[0].get("eco_num") or step_progression_rows[0].get("step") or "").upper()
        last_st = str(step_progression_rows[-1].get("eco_num") or step_progression_rows[-1].get("step") or "").upper()
        range_tag = f" ({first_st} → {last_st})" if first_st and last_st and first_st != last_st else ""
        out.append(f"<h2>{sec_no}. 물리 단계 · ECO 추이 요약{escape(range_tag)}</h2>")
        sec_no += 1
        out.append(
            "<table><thead><tr>"
            "<th>ECO / 단계</th><th>판정</th><th>Std-cell 수</th><th>Density Peak / Mean</th>"
            "<th>Hotspot (≥85%)</th><th>CTS Buffers</th><th>Worst Skew (ps)</th><th>Bound 이탈</th>"
            "</tr></thead><tbody>"
        )
        for row in step_progression_rows:
            st = str(row.get("eco_num") or row.get("step") or "").upper()
            cur_tag = " <strong>(현재)</strong>" if row.get("is_current") else ""
            kpi = row.get("step_kpi") if isinstance(row.get("step_kpi"), dict) else {}
            peak_v = kpi.get("density_peak_pct")
            mean_v = kpi.get("density_mean_pct")
            dens_str = f"{_fmt_val(peak_v, '%')} / {_fmt_val(mean_v, '%')}" if peak_v is not None else "—"
            out.append(
                f"<tr><td><code>{escape(st)}</code>{cur_tag}</td>"
                f"<td>{_status_macro_xhtml(str(row.get('overall_verdict') or 'PENDING'))}</td>"
                f"<td>{_fmt_val(kpi.get('std_cell_count'))}</td>"
                f"<td>{dens_str}</td>"
                f"<td>{_fmt_val(kpi.get('density_hotspot_bins'))}</td>"
                f"<td>{_fmt_val(kpi.get('cts_node_count'))}</td>"
                f"<td>{_fmt_val(kpi.get('cts_worst_skew_ps'))}</td>"
                f"<td>{_fmt_val(kpi.get('cts_out_of_bound_sinks'))}</td></tr>"
            )
        out.append("</tbody></table>")

    if metrics:
        area_m = metrics.get("area") or {}
        vth_m = metrics.get("vth") or {}
        drv_m = metrics.get("drive") or {}
        def _num_pct(src_d: dict[str, Any], key: str) -> float:
            try:
                return max(0.0, float(src_d.get(key) or 0))
            except (ValueError, TypeError):
                return 0.0

        root_slvt = _num_pct(vth_m, "vt_slvt_pct") + _num_pct(vth_m, "vt_slvt_llp_pct")
        root_lvt_llp = _num_pct(vth_m, "vt_lvt_llp_pct")
        root_rvt_llp = _num_pct(vth_m, "vt_rvt_llp_pct")
        root_hvt_llp = _num_pct(vth_m, "vt_hvt_llp_pct")
        has_slvt = root_slvt > 0
        has_llp = (root_lvt_llp + root_rvt_llp + root_hvt_llp) > 0

        def _fmt_vt_fam(label_txt: str, reg_key: str, llp_key: str, strong: bool = False) -> str:
            reg_raw = vth_m.get(reg_key)
            llp_raw = vth_m.get(llp_key)
            if reg_raw is None and llp_raw is None:
                body = f"{label_txt} -"
            else:
                reg_v = _num_pct(vth_m, reg_key)
                llp_v = _num_pct(vth_m, llp_key)
                tot_v = round(reg_v + llp_v, 1)
                if has_llp:
                    body = f"{label_txt} {_fmt_val(tot_v, '%')} (일반 {_fmt_val(round(reg_v, 1), '%')} / LLP {_fmt_val(round(llp_v, 1), '%')})"
                else:
                    body = f"{label_txt} {_fmt_val(reg_raw if llp_v == 0 else tot_v, '%')}"
            return f"<strong>{body}</strong>" if strong else body

        if has_slvt:
            vth_label = "SLVT / LVT / RVT / HVT" + (" (LLP 구분)" if has_llp else "")
            vth_val_html = " · ".join([
                _fmt_vt_fam("SLVT", "vt_slvt_pct", "vt_slvt_llp_pct"),
                _fmt_vt_fam("LVT", "vt_lvt_pct", "vt_lvt_llp_pct", strong=True),
                _fmt_vt_fam("RVT", "vt_rvt_pct", "vt_rvt_llp_pct"),
                _fmt_vt_fam("HVT", "vt_hvt_pct", "vt_hvt_llp_pct"),
            ])
        else:
            vth_label = "LVT / RVT / HVT" + (" (LLP 구분)" if has_llp else "")
            vth_val_html = " · ".join([
                _fmt_vt_fam("LVT", "vt_lvt_pct", "vt_lvt_llp_pct", strong=True),
                _fmt_vt_fam("RVT", "vt_rvt_pct", "vt_rvt_llp_pct"),
                _fmt_vt_fam("HVT", "vt_hvt_pct", "vt_hvt_llp_pct"),
            ])
        out.extend([
            f"<h2>{sec_no}. 물리 지표 요약 (Area · LVT Ratio · Drive Strength)</h2>",
            "<table><thead><tr><th>분류</th><th>주요 지표</th><th>수치</th></tr></thead><tbody>",
            "<tr><td><strong>Area</strong></td><td>Total / Logic / SRAM / CTS(%)</td><td>"
            f"Total {_fmt_val(area_m.get('total_area'))} · Logic {_fmt_val(area_m.get('logic_area'))} · "
            f"SRAM {_fmt_val(area_m.get('sram_area'))} · CTS {_fmt_val(area_m.get('cts_area_pct'), '%')}"
            + (f" · Gate Count {_fmt_val(area_m.get('gate_count'))}" if area_m.get("gate_count") else "")
            + "</td></tr>",
            f"<tr><td><strong>Vth (LVT 비율)</strong></td><td>{vth_label}</td><td>{vth_val_html}</td></tr>",
            "<tr><td><strong>Drive 분포</strong></td><td>sub-1x (&lt;D1) / D1–D3 / D4+</td><td>"
            f"sub-1x {_fmt_val(drv_m.get('drv_sub1x_pct'), '%')} · D1–D3 {_fmt_val(drv_m.get('drv_d1_d3_pct'), '%')} · "
            f"D4+ {_fmt_val(drv_m.get('drv_d4_plus_pct'), '%')}</td></tr>",
            "</tbody></table>",
        ])
        sec_no += 1
        if metrics_instances:
            top_insts = [it for it in metrics_instances if it.get("depth", 1) == 1][:10] or metrics_instances[:10]
            if top_insts:
                lvt_col_hdr = "SLVT+LVT (%)" if has_slvt else "LVT (%)"
                out.append("<h3>주요 Sub-instance별 Area · LVT · Drive</h3>")
                out.append(f"<table><thead><tr><th>Instance</th><th>Total Area</th><th>Logic Area</th><th>SRAM Area</th><th>{lvt_col_hdr}</th><th>D4+ (%)</th></tr></thead><tbody>")
                for it in top_insts:
                    ia = it.get("area") or {}
                    iv = it.get("vth") or {}
                    idrv = it.get("drive") or {}
                    try:
                        if has_slvt:
                            lvt_sum = round(
                                _num_pct(iv, "vt_slvt_pct")
                                + _num_pct(iv, "vt_slvt_llp_pct")
                                + _num_pct(iv, "vt_lvt_pct")
                                + _num_pct(iv, "vt_lvt_llp_pct"),
                                1,
                            )
                        elif iv.get("vt_lvt_pct") is not None or iv.get("vt_lvt_llp_pct") is not None:
                            lvt_sum = round(_num_pct(iv, "vt_lvt_pct") + _num_pct(iv, "vt_lvt_llp_pct"), 1)
                        else:
                            lvt_sum = None
                    except (ValueError, TypeError):
                        lvt_sum = None
                    out.append(
                        f"<tr><td><code>{escape(str(it.get('path') or ''))}</code></td>"
                        f"<td>{_fmt_val(ia.get('total_area'))}</td>"
                        f"<td>{_fmt_val(ia.get('logic_area'))}</td>"
                        f"<td>{_fmt_val(ia.get('sram_area'))}</td>"
                        f"<td>{_fmt_val(lvt_sum, '%')}</td>"
                        f"<td>{_fmt_val(idrv.get('drv_d4_plus_pct'), '%')}</td></tr>"
                    )
                out.append("</tbody></table>")

    if bist_summary or memory_groups:
        out.append(f"<h2>{sec_no}. Memory BIST · Data Memory 그룹 배치 요약</h2>")
        sec_no += 1
    if bist_summary:
        out.append("<h3>Memory BIST Group</h3>")
        out.append("<table><thead><tr><th>BIST Group</th><th>Controller</th><th>SRAM 수</th><th>최대 이격 거리 (µm)</th><th>상태</th></tr></thead><tbody>")
        for b in bist_summary:
            warn = bool(b.get("dispersed_warning"))
            out.append(
                f"<tr><td><code>{escape(str(b.get('bist_group') or ''))}</code></td>"
                f"<td>{_fmt_val(b.get('controller'))}</td>"
                f"<td>{_fmt_val(b.get('member_count'))}</td>"
                f"<td>{_fmt_val(b.get('max_manhattan_span_um'), ' µm')}</td>"
                f"<td>{_status_macro_xhtml('WARN' if warn else 'PASS')}</td></tr>"
            )
        out.append("</tbody></table>")
    if memory_groups:
        out.append("<h3>Data Memory 그룹 (사용자 검토 기준)</h3>")
        out.append("<table><thead><tr><th>그룹명</th><th>메모리 수</th><th>최대 이격 (µm)</th><th>변경 내역</th><th>상태</th></tr></thead><tbody>")
        for mg in memory_groups[:30]:
            col = _safe_hex_color(mg.get("color"))
            delta = str(mg.get("delta_note") or "—")
            warn = bool(mg.get("dispersed"))
            out.append(
                f'<tr><td><span style="display:inline-block;width:10px;height:10px;border-radius:999px;background:{col};margin-right:6px;"></span>'
                f"<strong>{escape(str(mg.get('name') or ''))}</strong></td>"
                f"<td>{_fmt_val(mg.get('member_count'))}</td>"
                f"<td>{_fmt_val(mg.get('max_span_um'), ' µm')}</td>"
                f"<td>{escape(delta)}</td>"
                f"<td>{_status_macro_xhtml('WARN' if warn else 'PASS')}</td></tr>"
            )
        out.append("</tbody></table>")

    if review_pins:
        out.append(f"<h2>{sec_no}. 도면 위치별 코멘트 (Review Pins)</h2>")
        sec_no += 1
        out.append("<table><thead><tr><th>#</th><th>구분</th><th>좌표 (µm)</th><th>제목 및 상세 의견</th><th>상태</th></tr></thead><tbody>")
        for pin in review_pins:
            out.append(
                f"<tr><td><strong>#{int(pin.get('number') or 0)}</strong></td>"
                f"<td>{_status_macro_xhtml(str(pin.get('severity') or 'ACTION'))}</td>"
                f"<td><code>({pin.get('x')}, {pin.get('y')})</code></td>"
                f"<td><strong>{escape(str(pin.get('title') or ''))}</strong>"
                + (f"<br/>{_multiline_html(str(pin.get('comment')))}" if pin.get("comment") else "")
                + f"</td><td>{'해결됨' if pin.get('resolved') else '미해결'}</td></tr>"
            )
        out.append("</tbody></table>")

    if proposal_summary:
        out.extend([
            f"<h2>{sec_no}. Designer Hard Macro 배치 제안안</h2>",
            f"<p><strong>{escape(str(proposal_summary.get('title') or ''))}</strong> · "
            f"변경 매크로 {int(proposal_summary.get('changed_count') or 0)}개 · "
            f"경계 이탈 {int(proposal_summary.get('out_of_bounds_count') or 0)}건 · "
            f"충돌 {int(proposal_summary.get('overlap_count') or 0)}건</p>",
        ])
        overrides_list = proposal_summary.get("overrides") or []
        if overrides_list:
            out.append("<table><thead><tr><th>Hard Macro</th><th>제안 좌표 (µm)</th><th>방향</th><th>Halo (L/B/R/T µm)</th></tr></thead><tbody>")
            for ov in overrides_list[:30]:
                halo = ov.get("halo_um") or [0, 0, 0, 0]
                halo_str = "/".join(str(x) for x in halo)
                out.append(
                    f"<tr><td><code>{escape(str(ov.get('inst_name') or ''))}</code></td>"
                    f"<td><code>({ov.get('llx')}, {ov.get('lly')})</code></td>"
                    f"<td><code>{escape(str(ov.get('orient') or 'N'))}</code></td>"
                    f"<td><code>{escape(halo_str)}</code></td></tr>"
                )
            out.append("</tbody></table>")

    return "\n".join(out)


_STATUS_MACRO_RE = re.compile(
    r'<ac:structured-macro ac:name="status">'
    r'<ac:parameter ac:name="colour">([^<]+)</ac:parameter>'
    r'<ac:parameter ac:name="title">([^<]+)</ac:parameter>'
    r"</ac:structured-macro>",
    flags=re.DOTALL,
)
_INFO_MACRO_RE = re.compile(
    r'<ac:structured-macro ac:name="info">'
    r'<ac:parameter ac:name="title">([^<]+)</ac:parameter>'
    r"<ac:rich-text-body>(.*?)</ac:rich-text-body>"
    r"</ac:structured-macro>",
    flags=re.DOTALL,
)
_AC_IMAGE_RE = re.compile(
    r'<p><ac:image[^>]*><ri:attachment ri:filename="([^"]+)"\s*/></ac:image></p>',
    flags=re.DOTALL,
)


def build_standalone_review_html(
    *,
    title: str,
    body_xhtml: str,
    inline_svgs: list[tuple[str, str]],
    inline_images: dict[str, tuple[str, bytes]] | None = None,
) -> str:
    """Build a self-contained HTML file (and live preview) with inline images, badges, and optional vector SVGs."""
    img_map = inline_images or {}
    embedded_fnames: set[str] = set()

    def _replace_image(m: re.Match[str]) -> str:
        fname = m.group(1)
        hit = img_map.get(fname)
        if not hit:
            return f'<p style="color:#64748b;font-size:12px;">[첨부 이미지: {escape(fname)}]</p>'
        mime, raw = hit
        embedded_fnames.add(fname)
        b64 = base64.b64encode(raw).decode("ascii")
        return (
            f'<figure class="fp-fig"><img src="data:{escape(mime)};base64,{b64}" alt="{escape(fname)}" title="{escape(fname)}" /></figure>'
        )

    def _replace_status(m: re.Match[str]) -> str:
        colour, text = m.group(1), m.group(2)
        palette = {
            "Green": ("#dcfce7", "#166534"),
            "Yellow": ("#fef3c7", "#92400e"),
            "Red": ("#fee2e2", "#991b1b"),
            "Grey": ("#f1f5f9", "#475569"),
        }
        bg, fg = palette.get(colour, ("#e2e8f0", "#334155"))
        return f'<span class="badge" style="background:{bg};color:{fg};">{text}</span>'

    def _replace_info(m: re.Match[str]) -> str:
        return f'<div class="info-box"><strong>{m.group(1)}</strong>{m.group(2)}</div>'

    rendered_body = _AC_IMAGE_RE.sub(_replace_image, body_xhtml)
    rendered_body = _STATUS_MACRO_RE.sub(_replace_status, rendered_body)
    rendered_body = _INFO_MACRO_RE.sub(_replace_info, rendered_body)

    # Append vector SVGs only when not already represented by inline PNGs
    svg_blocks = ""
    if inline_svgs and not embedded_fnames:
        svg_blocks = "".join(
            f'<section style="margin:18px 0;"><h4>{escape(caption)}</h4><div class="svg-box">{svg_markup}</div></section>'
            for caption, svg_markup in inline_svgs
        )

    return f"""<!doctype html>
<html lang="ko">
<head>
<meta charset="utf-8"/>
<title>{escape(title)}</title>
<style>
body {{ font-family: -apple-system, BlinkMacSystemFont, "Pretendard", "Segoe UI", sans-serif; color:#0f172a; background:#ffffff; max-width:1240px; margin:16px auto; padding:0 20px 32px; line-height:1.48; font-size:13.5px; }}
h1 {{ font-size:19px; border-bottom:2px solid #0f172a; padding-bottom:6px; margin:0 0 10px; }}
h2 {{ font-size:15.5px; margin:18px 0 8px; color:#0f172a; border-left:3.5px solid #2563eb; padding-left:9px; }}
h3 {{ font-size:14px; margin:14px 0 6px; color:#1e293b; display:flex; align-items:center; gap:8px; }}
h4 {{ font-size:13.5px; margin:12px 0 6px; color:#1e293b; display:flex; align-items:center; gap:8px; }}
table {{ border-collapse:collapse; width:100%; margin:8px 0 14px; font-size:12.5px; }}
th, td {{ border:1px solid #cbd5e1; padding:6px 9px; text-align:left; vertical-align:top; }}
th {{ background:#f8fafc; font-weight:600; color:#334155; white-space:nowrap; }}
table.fp-shot-grid {{ border-collapse:separate; border-spacing:10px; margin:6px -10px 14px; width:calc(100% + 20px); table-layout:fixed; }}
table.fp-shot-grid td {{ border:1px solid #cbd5e1; border-radius:8px; background:#f8fafc; padding:10px; }}
table.fp-shot-grid td:empty {{ border:none; background:transparent; }}
.fp-chk-card-head {{ margin:0 0 5px; font-size:13px; display:flex; align-items:center; justify-content:space-between; gap:8px; }}
.fp-chk-comment {{ margin:0 0 6px; font-size:12.5px; color:#334155; }}
.fp-shot-cap {{ margin:0 0 6px; font-size:12.5px; color:#1e293b; }}
code {{ font-family: ui-monospace, SFMono-Regular, Menlo, monospace; background:#f1f5f9; padding:1px 5px; border-radius:4px; font-size:12px; }}
pre.fp-cmd-pre {{ margin:6px 0 12px; padding:9px 12px; border:1px solid #cbd5e1; border-radius:6px; background:#0f172a; color:#e2e8f0; overflow:auto; font-size:11.5px; line-height:1.45; }}
pre.fp-cmd-pre code {{ background:transparent; color:inherit; padding:0; font-size:11.5px; }}
.badge {{ display:inline-block; padding:2px 8px; border-radius:4px; font-weight:700; font-size:11px; white-space:nowrap; }}
.info-box {{ margin:10px 0 14px; padding:10px 13px; border:1px solid #bfdbfe; border-left:4px solid #2563eb; border-radius:6px; background:#eff6ff; }}
.info-box strong {{ display:block; margin-bottom:3px; color:#1e3a8a; font-size:13px; }}
.info-box p {{ margin:0; }}
.fp-fig {{ margin:4px 0 8px; padding:6px; border:1px solid #e2e8f0; border-radius:6px; background:#fff; }}
table.fp-shot-grid .fp-fig {{ margin:0; padding:4px; }}
.fp-fig img {{ display:block; width:100%; height:auto; border-radius:4px; background:#fff; }}
.svg-box {{ border:1px solid #cbd5e1; border-radius:8px; overflow:auto; padding:8px; background:#f8fafc; }}
</style>
</head>
<body>
<h1>{escape(title)}</h1>
{rendered_body}
{svg_blocks}
</body>
</html>"""
