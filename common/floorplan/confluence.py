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
    mapping = {
        "PASS": ("Green", "PASS"),
        "WARN": ("Yellow", "WARN"),
        "ACTION": ("Red", "ACTION"),
        "N/A": ("Grey", "N/A"),
        "PENDING": ("Grey", "미검토"),
    }
    colour, title = mapping.get(v, ("Grey", v))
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
    active_instances: list[dict[str, Any]] | None = None,
    memory_groups: list[dict[str, Any]] | None = None,
    cts_clocks_summary: list[dict[str, Any]] | None = None,
) -> str:
    """Build modern Confluence Storage Format XHTML pre-referencing exact attachment filenames.

    Pre-referencing `<ac:image><ri:attachment ri:filename="..."/></ac:image>` inside the initial
    `POST /rest/api/content` body allows subsequent `POST .../child/attachment` calls to populate
    all images without ever needing `PUT` (update) or `GET` (read) permissions!
    """
    scope_label = "TOP (Full-chip)" if is_top else f"Sub-block ({block_name})"
    included_checklist = [row for row in checklist_rows if row.get("include_in_export", True) is not False]
    verdict_counts = {"PASS": 0, "WARN": 0, "ACTION": 0, "N/A": 0, "PENDING": 0}
    for row in included_checklist:
        vv = str(row.get("verdict") or "PENDING").upper()
        verdict_counts[vv if vv in verdict_counts else "PENDING"] += 1

    out = [
        f"<p><strong>Design Atlas Floorplan Review</strong> · 게시 회차 <code>Rev.{publish_rev}</code> · {escape(published_at_display)}</p>",
        "<table><tbody>",
        f"<tr><th>Project</th><td><strong>{escape(project_name)}</strong></td><th>대상</th><td>{escape(scope_label)}</td></tr>",
        f"<tr><th>Floorplan 버전</th><td><strong>{escape(fp_ver)}</strong>"
        + (f" (이전: {escape(prev_fp_ver)})" if prev_fp_ver else "")
        + f"</td><th>연결 NET_VER</th><td>{_fmt_val(linked_net_ver)}</td></tr>",
        f"<tr><th>종합 판정</th><td>{_status_macro_xhtml(overall_verdict)}</td><th>검토자</th><td>{escape(reviewer)}</td></tr>",
    ]
    if scene_stats:
        dw = scene_stats.get("die_width_um")
        dh = scene_stats.get("die_height_um")
        die_str = f"{_fmt_val(dw)} × {_fmt_val(dh)} µm" if dw is not None and dh is not None else "—"
        mac_cnt = scene_stats.get("macro_count")
        sram_cnt = scene_stats.get("sram_count")
        std_cnt = scene_stats.get("std_cell_count")
        ign_cnt = scene_stats.get("ignored_cell_count")
        cell_parts = []
        if std_cnt is not None:
            cell_parts.append(f"Std-cell {_fmt_val(std_cnt)}")
        if ign_cnt:
            cell_parts.append(f"제외(Filler 등) {_fmt_val(ign_cnt)}")
        mac_str = f"Hard Macro {_fmt_val(mac_cnt)}" + (f" (SRAM {_fmt_val(sram_cnt)})" if sram_cnt is not None else "")
        out.append(
            f"<tr><th>Die 크기</th><td>{die_str}</td><th>배치 규모</th><td>{mac_str}"
            + (f" · {' / '.join(cell_parts)}" if cell_parts else "")
            + "</td></tr>"
        )
    if included_checklist:
        out.append(
            "<tr><th>체크리스트 현황</th><td colspan=\"3\">"
            f"총 <strong>{len(included_checklist)}</strong>개 항목 — "
            f"PASS <strong>{verdict_counts['PASS']}</strong> · "
            f"WARN <strong>{verdict_counts['WARN']}</strong> · "
            f"ACTION <strong>{verdict_counts['ACTION']}</strong> · "
            f"N/A {verdict_counts['N/A']} · "
            f"미검토 {verdict_counts['PENDING']}</td></tr>"
        )
    if dashboard_link:
        out.append(f'<tr><th>Design Atlas 링크</th><td colspan="3"><a href="{escape(dashboard_link)}">{escape(dashboard_link)}</a></td></tr>')
    out.append("</tbody></table>")

    if summary_note.strip():
        out.append(_info_panel_xhtml("종합 검토 의견", f"<p>{_multiline_html(summary_note.strip())}</p>"))

    # 1. Checklist Review Summary + Detailed Per-Item Confluence Sections
    chk_att_map = checklist_attachments or {}
    ahb_rows = list(ahb_sram_rows or [])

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

    ahb_rendered_in_item = False
    if included_checklist:
        out.append("<h2>1. 체크리스트 기반 Floorplan 검토 결과</h2>")
        out.append("<table><thead><tr><th>#</th><th>확인 항목</th><th>판정</th><th>작성 코멘트 / 근거</th><th>첨부 도면</th></tr></thead><tbody>")
        for idx, row in enumerate(included_checklist, start=1):
            item_id = str(row.get("item_id") or row.get("id") or "")
            item_atts = chk_att_map.get(item_id) or []
            comment_txt = str(row.get("comment") or "").strip()
            att_label = f"{len(item_atts)}장" if item_atts else "—"
            extra_tag = ""
            if item_id == "chk_async_ahb_sram":
                extra_tag = f"<br/><span style=\"color:#1d4ed8;font-size:12px;\">AHB SRAM Memory List: {len(ahb_rows)}개</span>"
            out.append(
                f"<tr><td><strong>{idx}</strong></td>"
                f"<td><strong>{escape(str(row.get('title') or ''))}</strong>"
                + (f"<br/><span style=\"color:#64748b;font-size:12px;\">{escape(str(row.get('description')))}</span>" if row.get("description") else "")
                + extra_tag
                + "</td>"
                f"<td>{_status_macro_xhtml(str(row.get('verdict') or 'PENDING'))}</td>"
                f"<td>{_multiline_html(comment_txt) if comment_txt else '—'}</td>"
                f"<td>{att_label}</td></tr>"
            )
        out.append("</tbody></table>")

        detailed_items = [
            (idx, row)
            for idx, row in enumerate(included_checklist, start=1)
            if str(row.get("comment") or "").strip()
            or (chk_att_map.get(str(row.get("item_id") or row.get("id") or "")))
            or (str(row.get("item_id") or row.get("id") or "") == "chk_async_ahb_sram" and ahb_rows)
        ]
        if detailed_items:
            out.append("<h3>항목별 상세 검토 및 첨부 도면</h3>")
            for idx, row in detailed_items:
                item_id = str(row.get("item_id") or row.get("id") or "")
                verdict = str(row.get("verdict") or "PENDING")
                comment_txt = str(row.get("comment") or "").strip()
                item_atts = chk_att_map.get(item_id) or []
                out.append(f"<h4>1.{idx}. {escape(str(row.get('title') or ''))} {_status_macro_xhtml(verdict)}</h4>")
                if row.get("description"):
                    out.append(f'<p style="color:#475569;font-size:13px;"><em>확인 기준: {escape(str(row.get("description")))}</em></p>')
                if comment_txt:
                    out.append(f"<p>{_multiline_html(comment_txt)}</p>")
                if item_id == "chk_async_ahb_sram":
                    out.extend(_ahb_table_xhtml(ahb_rows))
                    ahb_rendered_in_item = True
                for fname, cap in item_atts:
                    out.append(
                        f"<p><strong>{escape(cap)}</strong></p>"
                        f'<p><ac:image ac:width="920"><ri:attachment ri:filename="{escape(fname)}"/></ac:image></p>'
                    )

    if ahb_rows and not ahb_rendered_in_item:
        out.extend(_ahb_table_xhtml(ahb_rows))

    # 2. Main Floorplan Snapshots (Live Cell View / Overview / BIST / Data-path / Proposal)
    if attachment_specs:
        out.append("<h2>2. Floorplan 도면 스냅샷</h2>")
        for fname, caption in attachment_specs:
            out.append(
                f"<h4>{escape(caption)}</h4>"
                f'<p><ac:image ac:width="920"><ri:attachment ri:filename="{escape(fname)}"/></ac:image></p>'
            )

    # 3. Active Instance Placement Summary (from live Cell View / Instance coloring)
    if active_instances:
        out.append("<h2>3. 표시 Instance 물리 배치 요약</h2>")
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

    # 3b. CTS / Clock Tree QoR Summary
    if cts_clocks_summary:
        out.append("<h2>CTS · Clock Tree QoR 요약</h2>")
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

    # 4. Quantitative metrics (Area, Vth/LVT, Drive Strength)
    if metrics:
        area_m = metrics.get("area") or {}
        vth_m = metrics.get("vth") or {}
        drv_m = metrics.get("drive") or {}
        out.extend([
            "<h2>4. 물리 지표 요약 (Area · LVT Ratio · Drive Strength)</h2>",
            "<table><thead><tr><th>분류</th><th>주요 지표</th><th>수치</th></tr></thead><tbody>",
            "<tr><td><strong>Area</strong></td><td>Total / Logic / SRAM / CTS(%)</td><td>"
            f"Total {_fmt_val(area_m.get('total_area'))} · Logic {_fmt_val(area_m.get('logic_area'))} · "
            f"SRAM {_fmt_val(area_m.get('sram_area'))} · CTS {_fmt_val(area_m.get('cts_area_pct'), '%')}"
            + (f" · Gate Count {_fmt_val(area_m.get('gate_count'))}" if area_m.get("gate_count") else "")
            + "</td></tr>",
            "<tr><td><strong>Vth (LVT 비율)</strong></td><td>SLVT / LVT / RVT / HVT</td><td>"
            f"SLVT {_fmt_val(vth_m.get('vt_slvt_pct'), '%')} · <strong>LVT {_fmt_val(vth_m.get('vt_lvt_pct'), '%')}</strong> · "
            f"RVT {_fmt_val(vth_m.get('vt_rvt_pct'), '%')} · HVT {_fmt_val(vth_m.get('vt_hvt_pct'), '%')}</td></tr>",
            "<tr><td><strong>Drive 분포</strong></td><td>sub-1x (&lt;D1) / D1–D3 / D4+</td><td>"
            f"sub-1x {_fmt_val(drv_m.get('drv_sub1x_pct'), '%')} · D1–D3 {_fmt_val(drv_m.get('drv_d1_d3_pct'), '%')} · "
            f"D4+ {_fmt_val(drv_m.get('drv_d4_plus_pct'), '%')}</td></tr>",
            "</tbody></table>",
        ])
        if metrics_instances:
            top_insts = [it for it in metrics_instances if it.get("depth", 1) == 1][:10] or metrics_instances[:10]
            if top_insts:
                out.append("<h3>주요 Sub-instance별 Area · LVT · Drive</h3>")
                out.append("<table><thead><tr><th>Instance</th><th>Total Area</th><th>Logic Area</th><th>SRAM Area</th><th>SLVT+LVT (%)</th><th>D4+ (%)</th></tr></thead><tbody>")
                for it in top_insts:
                    ia = it.get("area") or {}
                    iv = it.get("vth") or {}
                    idrv = it.get("drive") or {}
                    try:
                        lvt_sum = round(float(iv.get("vt_slvt_pct") or 0) + float(iv.get("vt_lvt_pct") or 0), 1)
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

    # 5. Memory BIST & Data Memory Groups
    if bist_summary or memory_groups:
        out.append("<h2>5. Memory BIST · Data Memory 그룹 배치 요약</h2>")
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

    # 6. Coordinate Review Pins
    if review_pins:
        out.append("<h2>6. 도면 위치별 코멘트 (Review Pins)</h2>")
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

    # 7. Designer Placement Proposal
    if proposal_summary:
        out.extend([
            "<h2>7. Designer Hard Macro 배치 제안안</h2>",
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
            f'<figure class="fp-fig"><img src="data:{escape(mime)};base64,{b64}" alt="{escape(fname)}" />'
            f"<figcaption>{escape(fname)}</figcaption></figure>"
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
body {{ font-family: -apple-system, BlinkMacSystemFont, "Pretendard", "Segoe UI", sans-serif; color:#0f172a; background:#ffffff; max-width:1180px; margin:20px auto; padding:0 22px 32px; line-height:1.55; font-size:14px; }}
h1 {{ font-size:20px; border-bottom:2px solid #0f172a; padding-bottom:8px; margin:0 0 14px; }}
h2 {{ font-size:16px; margin:26px 0 10px; color:#0f172a; border-left:3.5px solid #2563eb; padding-left:9px; }}
h3 {{ font-size:14.5px; margin:18px 0 8px; color:#1e293b; }}
h4 {{ font-size:13.5px; margin:14px 0 6px; color:#1e293b; display:flex; align-items:center; gap:8px; }}
table {{ border-collapse:collapse; width:100%; margin:10px 0 18px; font-size:13px; }}
th, td {{ border:1px solid #cbd5e1; padding:7px 11px; text-align:left; vertical-align:top; }}
th {{ background:#f8fafc; font-weight:600; color:#334155; }}
code {{ font-family: ui-monospace, SFMono-Regular, Menlo, monospace; background:#f1f5f9; padding:1px 5px; border-radius:4px; font-size:12px; }}
.badge {{ display:inline-block; padding:2px 8px; border-radius:4px; font-weight:700; font-size:11.5px; white-space:nowrap; }}
.info-box {{ margin:14px 0 18px; padding:12px 14px; border:1px solid #bfdbfe; border-left:4px solid #2563eb; border-radius:6px; background:#eff6ff; }}
.info-box strong {{ display:block; margin-bottom:4px; color:#1e3a8a; font-size:13.5px; }}
.info-box p {{ margin:0; }}
.fp-fig {{ margin:8px 0 18px; padding:10px; border:1px solid #cbd5e1; border-radius:8px; background:#f8fafc; }}
.fp-fig img {{ display:block; max-width:100%; height:auto; border-radius:4px; background:#fff; }}
.fp-fig figcaption {{ margin-top:6px; font-size:11.5px; color:#64748b; font-family:monospace; }}
.svg-box {{ border:1px solid #cbd5e1; border-radius:8px; overflow:auto; padding:8px; background:#f8fafc; }}
</style>
</head>
<body>
<h1>{escape(title)}</h1>
{rendered_body}
{svg_blocks}
</body>
</html>"""
