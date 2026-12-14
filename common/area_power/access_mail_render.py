"""Plain-text and HTML email rendering for Design Atlas access-request notifications."""
from __future__ import annotations

from datetime import datetime, timedelta, timezone
from typing import Any
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from .mail import (
    MAIL_MAX_HTML_BODY_BYTES,
    cap_text_body,
    format_mail_subject,
    truncate_utf8_bytes,
    utf8_len,
)
from .mail_html import (
    FONT_MONO,
    callout,
    cta_block,
    esc,
    meta_table,
    pill,
    render_email_shell,
    safe_dashboard_url,
)

ADMIN_RELATIVE_PATH = "/?page=admin"
HOME_RELATIVE_PATH = "/"
WELCOME_RELATIVE_PATH = "/?page=welcome"
ROLE_DISPLAY_LABEL = "프로젝트 멤버 (조회 · 검토 · 수정)"


def _kst_zone():
    try:
        return ZoneInfo("Asia/Seoul")
    except ZoneInfoNotFoundError:
        return timezone(timedelta(hours=9))


def _format_kst_timestamp(raw: Any) -> str:
    text = str(raw or "").strip()
    if not text:
        return "—"
    try:
        iso = text[:-1] + "+00:00" if text.endswith("Z") else text
        dt = datetime.fromisoformat(iso)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.astimezone(_kst_zone()).strftime("%Y-%m-%d %H:%M:%S KST")
    except ValueError:
        return text


def _multiline_html(value: str) -> str:
    return esc(value).replace("\r\n", "\n").replace("\r", "\n").replace("\n", "<br>")


def _render_test_mail(
    payload: dict[str, Any],
    *,
    dashboard_url: str | None = None,
) -> tuple[str, str, str]:
    triggered_name = str(payload.get("requester_display_name") or "").strip()
    triggered_id = str(payload.get("requester_user_id") or "").strip()
    actor_text = (
        f"{triggered_name} ({triggered_id})"
        if triggered_name and triggered_id and triggered_name != triggered_id
        else (triggered_name or triggered_id or "관리자")
    )
    recipients = [str(item).strip() for item in (payload.get("recipients") or []) if str(item).strip()]
    requested_at = _format_kst_timestamp(payload.get("requested_at"))
    admin_url = safe_dashboard_url(dashboard_url, ADMIN_RELATIVE_PATH)

    subject = format_mail_subject("[Design Atlas]", "권한 신청 알림 메일 테스트")
    lines = [
        "Design Atlas 권한 신청 알림 메일 테스트입니다.",
        "",
        "이 메일이 정상적으로 도착했다면, 앞으로 사용자가 프로젝트 수정 권한을 신청할 때",
        "설정된 수신자 목록으로 알림 메일이 자동 발송됩니다.",
        "",
        f"테스트 요청 관리자: {actor_text}",
        f"설정된 수신자 ({len(recipients)}명): {', '.join(recipients) if recipients else '—'}",
        f"요청 시각: {requested_at}",
        "",
        f"관리자 화면: {admin_url or ADMIN_RELATIVE_PATH}",
        "",
        "수신자 변경 또는 알림 해제는 Design Atlas 관리자 화면(/?page=admin) → 프로젝트·권한 탭에서 할 수 있습니다.",
    ]
    text_body = cap_text_body("\n".join(lines))

    actor_html = (
        f'<strong>{esc(triggered_name)}</strong> '
        f'<span style="font-family:{FONT_MONO};color:#64748b;font-size:11.5px;">({esc(triggered_id)})</span>'
        if triggered_name and triggered_id and triggered_name != triggered_id
        else esc(actor_text)
    )
    recipients_html = (
        f'<span style="font-family:{FONT_MONO};font-size:12px;">{esc(", ".join(recipients))}</span>'
        if recipients
        else "—"
    )
    body_parts = [
        callout(
            "알림 메일 설정 연결 확인",
            [
                "테스트 메일이 정상적으로 발송되었습니다. 사용자가 프로젝트 수정 권한을 신청하면 현재 설정된 수신자에게 안내 메일이 발송됩니다."
            ],
            tone="success",
        ),
        meta_table([
            ("테스트 요청자", actor_html),
            (f"수신자 ({len(recipients)}명)", recipients_html),
            ("요청 시각", f'<span style="font-family:{FONT_MONO};">{esc(requested_at)}</span>'),
        ]),
        cta_block(
            label="관리자 화면 열기",
            url=admin_url,
            fallback_path=ADMIN_RELATIVE_PATH,
            note="Design Atlas 관리자 화면(/?page=admin) → 프로젝트·권한 탭에서 권한 신청 알림 설정을 변경할 수 있습니다.",
        ),
    ]
    html_body = render_email_shell(
        preheader="Design Atlas 권한 신청 알림 메일 테스트가 정상 발송되었습니다.",
        category="ACCESS NOTIFICATION TEST",
        title="권한 신청 알림 메일 연결 확인",
        subtitle="관리자 권한 신청 알림 설정 테스트",
        header_badges=[pill("테스트 발송", "dark_success")],
        body_html="".join(body_parts),
        footer_notes=[
            "이 메일은 Design Atlas 관리자 화면에서 실행한 테스트 발송 요청에 의해 전송되었습니다.",
            "알림 수신자 변경 또는 해제는 관리자 화면(/?page=admin)의 ‘권한 신청 알림 메일’ 설정에서 할 수 있습니다.",
        ],
    )
    return subject, text_body, html_body


def _render_request_html(
    *,
    requester_name: str,
    requester_id: str,
    project_name: str,
    project_id: str,
    reason: str,
    request_id: str,
    requested_at: str,
    pending_count: int | None,
    admin_url: str | None,
) -> str:
    requester_label = (
        f"{requester_name} ({requester_id})"
        if requester_name and requester_id and requester_name != requester_id
        else (requester_name or requester_id or "—")
    )
    requester_html = (
        f'<strong>{esc(requester_name)}</strong> '
        f'<span style="font-family:{FONT_MONO};color:#64748b;font-size:11.5px;">({esc(requester_id)})</span>'
        if requester_name and requester_id and requester_name != requester_id
        else f"<strong>{esc(requester_label)}</strong>"
    )
    project_html = (
        f'<strong>{esc(project_name)}</strong> '
        f'<span style="font-family:{FONT_MONO};color:#64748b;font-size:11.5px;">({esc(project_id)})</span>'
        if project_id and project_id != project_name
        else f"<strong>{esc(project_name)}</strong>"
    )
    badges = [pill("승인 대기", "dark_warning")]
    if isinstance(pending_count, int) and pending_count > 1:
        badges.append(pill(f"현재 대기 {pending_count}건", "dark_info"))

    rows: list[tuple[str, str]] = [
        ("신청자", requester_html),
        ("대상 프로젝트", project_html),
        ("요청 권한", f"{pill('프로젝트 멤버', 'info')}&nbsp;&nbsp;조회 · 검토 · 수정"),
        ("신청 시각", f'<span style="font-family:{FONT_MONO};">{esc(requested_at)}</span>'),
    ]
    if request_id:
        rows.append(("요청 ID", f'<span style="font-family:{FONT_MONO};font-size:11.5px;color:#475569;">{esc(request_id)}</span>'))

    body_parts = [meta_table(rows)]
    if reason:
        body_parts.append(callout("신청 사유", [_multiline_html(reason)], tone="info"))
    body_parts.append(
        cta_block(
            label="관리자 화면에서 승인 · 거절하기",
            url=admin_url,
            fallback_path=ADMIN_RELATIVE_PATH,
            note="Design Atlas 관리자 화면(/?page=admin) → 프로젝트·권한 탭의 ‘승인 대기’ 목록에서 처리할 수 있습니다.",
        )
    )
    return render_email_shell(
        preheader=f"{requester_label}님이 {project_name} 프로젝트 수정 권한을 신청했습니다.",
        category="ACCESS REQUEST",
        title="새 프로젝트 수정 권한 신청",
        subtitle=f"{project_name} · 프로젝트 멤버 권한 요청",
        header_badges=badges,
        body_html="".join(body_parts),
        footer_notes=[
            "이 메일은 Design Atlas 관리자 권한 신청 알림 설정에 등록된 수신자에게 자동 발송되었습니다.",
            "알림 수신자 변경 또는 해제는 관리자 화면(/?page=admin)의 ‘권한 신청 알림 메일’ 설정에서 할 수 있습니다.",
        ],
    )


def _render_decision_html(
    *,
    approved: bool,
    requester_name: str,
    requester_id: str,
    decider_name: str,
    decider_id: str,
    project_name: str,
    project_id: str,
    decision_reason: str,
    request_reason: str,
    request_id: str,
    decided_at: str,
    target_url: str | None,
) -> str:
    requester_label = (
        f"{requester_name} ({requester_id})"
        if requester_name and requester_id and requester_name != requester_id
        else (requester_name or requester_id or "—")
    )
    requester_html = (
        f'<strong>{esc(requester_name)}</strong> '
        f'<span style="font-family:{FONT_MONO};color:#64748b;font-size:11.5px;">({esc(requester_id)})</span>'
        if requester_name and requester_id and requester_name != requester_id
        else f"<strong>{esc(requester_label)}</strong>"
    )
    decider_label = (
        f"{decider_name} ({decider_id})"
        if decider_name and decider_id and decider_name != decider_id
        else (decider_name or decider_id or "관리자")
    )
    decider_html = (
        f'<strong>{esc(decider_name)}</strong> '
        f'<span style="font-family:{FONT_MONO};color:#64748b;font-size:11.5px;">({esc(decider_id)})</span>'
        if decider_name and decider_id and decider_name != decider_id
        else esc(decider_label)
    )
    project_html = (
        f'<strong>{esc(project_name)}</strong> '
        f'<span style="font-family:{FONT_MONO};color:#64748b;font-size:11.5px;">({esc(project_id)})</span>'
        if project_id and project_id != project_name
        else f"<strong>{esc(project_name)}</strong>"
    )

    rows: list[tuple[str, str]] = [
        ("신청자", requester_html),
        ("대상 프로젝트", project_html),
        (
            "부여 권한" if approved else "요청 권한",
            f"{pill('프로젝트 멤버', 'success' if approved else 'neutral')}&nbsp;&nbsp;조회 · 검토 · 수정",
        ),
        ("승인자" if approved else "처리 관리자", decider_html),
        ("승인 시각" if approved else "처리 시각", f'<span style="font-family:{FONT_MONO};">{esc(decided_at)}</span>'),
    ]
    if request_id:
        rows.append(("요청 ID", f'<span style="font-family:{FONT_MONO};font-size:11.5px;color:#475569;">{esc(request_id)}</span>'))

    summary_callout = callout(
        "프로젝트 멤버 권한이 승인되었습니다" if approved else "프로젝트 멤버 권한 신청이 거절되었습니다",
        [
            (
                f"<strong>{esc(project_name)}</strong> 프로젝트의 조회 · 검토 · 수정 권한이 부여되었습니다. "
                "지금 바로 Design Atlas에 접속해 해당 프로젝트의 설계 자료를 확인할 수 있습니다."
            )
            if approved
            else (
                f"<strong>{esc(project_name)}</strong> 프로젝트의 멤버 권한 신청이 거절되었습니다. "
                + (
                    "아래 관리자 안내 사유를 확인한 뒤 필요하면 권한을 다시 요청해 주세요."
                    if decision_reason
                    else "필요한 경우 내 프로젝트·권한 화면에서 다시 요청하거나 관리자에게 문의해 주세요."
                )
            )
        ],
        tone="success" if approved else "danger",
    )

    body_parts = [
        summary_callout,
        meta_table(rows),
    ]
    if decision_reason:
        body_parts.append(
            callout(
                "관리자 승인 메모" if approved else "관리자 거절 사유",
                [_multiline_html(decision_reason)],
                tone="info" if approved else "warning",
            )
        )
    if request_reason:
        body_parts.append(
            callout("내 신청 사유", [_multiline_html(request_reason)], tone="neutral")
        )
    body_parts.append(
        cta_block(
            label="Design Atlas에서 프로젝트 열기" if approved else "내 프로젝트·권한 확인하기",
            url=target_url,
            fallback_path=HOME_RELATIVE_PATH if approved else WELCOME_RELATIVE_PATH,
            note=(
                "이미 Design Atlas가 열려 있다면 화면을 새로고침하면 부여된 프로젝트가 바로 표시됩니다."
                if approved
                else "내 프로젝트·권한 화면(/?page=welcome)에서 처리 이력을 확인하거나 다시 요청할 수 있습니다."
            ),
        )
    )

    return render_email_shell(
        preheader=(
            f"{project_name} 프로젝트 멤버 권한이 승인되었습니다."
            if approved
            else f"{project_name} 프로젝트 멤버 권한 신청이 거절되었습니다."
        ),
        category="ACCESS APPROVED" if approved else "ACCESS REJECTED",
        title="프로젝트 권한 승인 완료" if approved else "프로젝트 권한 신청 거절 안내",
        subtitle=f"{project_name} · 프로젝트 멤버 권한 {'승인' if approved else '거절'}",
        header_badges=[pill("승인 완료", "dark_success") if approved else pill("신청 거절", "dark_danger")],
        body_html="".join(body_parts),
        footer_notes=[
            "이 메일은 Design Atlas 관리자가 권한 요청을 처리함에 따라 신청자에게 자동 발송되었습니다.",
            "문의 사항이 있으면 처리 관리자 또는 Design Atlas 운영 담당자에게 연락해 주세요.",
        ],
    )


def _render_decision_mail(
    payload: dict[str, Any],
    *,
    approved: bool,
    dashboard_url: str | None = None,
) -> tuple[str, str, str]:
    requester_name = str(payload.get("requester_display_name") or "").strip()
    requester_id = str(payload.get("requester_user_id") or "").strip()
    requester_full = (
        f"{requester_name} ({requester_id})"
        if requester_name and requester_id and requester_name != requester_id
        else (requester_name or requester_id or "사용자")
    )
    decider_name = str(payload.get("decided_by_display_name") or "").strip()
    decider_id = str(payload.get("decided_by_user_id") or "").strip()
    decider_full = (
        f"{decider_name} ({decider_id})"
        if decider_name and decider_id and decider_name != decider_id
        else (decider_name or decider_id or "관리자")
    )
    project_name = str(payload.get("project_name") or payload.get("project_id") or "프로젝트").strip()
    project_id = str(payload.get("project_id") or "").strip()
    decision_reason = str(payload.get("decision_reason") or "").strip()
    request_reason = str(payload.get("request_reason") or "").strip()
    request_id = str(payload.get("request_id") or "").strip()
    decided_at = _format_kst_timestamp(payload.get("decided_at"))
    rel_path = HOME_RELATIVE_PATH if approved else WELCOME_RELATIVE_PATH
    target_url = safe_dashboard_url(dashboard_url, rel_path)

    subject = format_mail_subject(
        "[Design Atlas]",
        f"권한 승인 완료 · {project_name}" if approved else f"권한 신청 거절 안내 · {project_name}",
    )
    lines = [
        (
            f"Design Atlas의 {project_name} 프로젝트 멤버 권한이 승인되었습니다."
            if approved
            else f"Design Atlas의 {project_name} 프로젝트 멤버 권한 신청이 거절되었습니다."
        ),
        "",
        f"신청자: {requester_full}",
        f"대상 프로젝트: {project_name}" + (f" ({project_id})" if project_id and project_id != project_name else ""),
        f"{'부여 권한' if approved else '요청 권한'}: {ROLE_DISPLAY_LABEL}",
        f"{'승인자' if approved else '처리 관리자'}: {decider_full}",
        f"{'승인 시각' if approved else '처리 시각'}: {decided_at}",
    ]
    if request_id:
        lines.append(f"요청 ID: {request_id}")
    if decision_reason:
        lines += [
            "",
            "■ 관리자 승인 메모" if approved else "■ 관리자 거절 사유",
            decision_reason,
        ]
    if request_reason:
        lines += [
            "",
            "■ 내 신청 사유",
            request_reason,
        ]
    lines += [
        "",
        (
            f"Design Atlas 열기: {target_url or HOME_RELATIVE_PATH}"
            if approved
            else f"내 프로젝트·권한 확인하기: {target_url or WELCOME_RELATIVE_PATH}"
        ),
        "",
        (
            "이미 Design Atlas가 열려 있다면 화면을 새로고침하면 부여된 프로젝트가 바로 표시됩니다."
            if approved
            else "필요한 경우 내 프로젝트·권한 화면에서 다시 신청하거나 관리자에게 문의해 주세요."
        ),
    ]
    text_body = cap_text_body("\n".join(lines))

    html_body = _render_decision_html(
        approved=approved,
        requester_name=requester_name,
        requester_id=requester_id,
        decider_name=decider_name,
        decider_id=decider_id,
        project_name=project_name,
        project_id=project_id,
        decision_reason=decision_reason,
        request_reason=request_reason,
        request_id=request_id,
        decided_at=decided_at,
        target_url=target_url,
    )
    if utf8_len(html_body) > MAIL_MAX_HTML_BODY_BYTES:
        html_body = _render_decision_html(
            approved=approved,
            requester_name=requester_name,
            requester_id=requester_id,
            decider_name=decider_name,
            decider_id=decider_id,
            project_name=project_name,
            project_id=project_id,
            decision_reason=truncate_utf8_bytes(decision_reason, 4096),
            request_reason=truncate_utf8_bytes(request_reason, 2048),
            request_id=request_id,
            decided_at=decided_at,
            target_url=target_url,
        )
    return subject, text_body, html_body


def render_access_request_mail(
    payload: dict[str, Any],
    *,
    dashboard_url: str | None = None,
) -> tuple[str, str, str]:
    """Render (subject, text_body, html_body) for one access_request_mail record payload."""
    effective_dashboard_url = dashboard_url or (
        payload.get("dashboard_url") if isinstance(payload.get("dashboard_url"), str) else None
    )
    kind = str(payload.get("kind") or "access_request").strip()
    if kind == "test":
        return _render_test_mail(payload, dashboard_url=effective_dashboard_url)
    if kind == "access_approved":
        return _render_decision_mail(payload, approved=True, dashboard_url=effective_dashboard_url)
    if kind == "access_rejected":
        return _render_decision_mail(payload, approved=False, dashboard_url=effective_dashboard_url)

    requester_name = str(payload.get("requester_display_name") or "").strip()
    requester_id = str(payload.get("requester_user_id") or "").strip()
    requester_short = requester_name or requester_id or "사용자"
    requester_full = (
        f"{requester_name} ({requester_id})"
        if requester_name and requester_id and requester_name != requester_id
        else requester_short
    )
    project_name = str(payload.get("project_name") or payload.get("project_id") or "프로젝트").strip()
    project_id = str(payload.get("project_id") or "").strip()
    reason = str(payload.get("reason") or "").strip()
    request_id = str(payload.get("request_id") or "").strip()
    requested_at = _format_kst_timestamp(payload.get("requested_at"))
    raw_pending = payload.get("pending_count")
    pending_count = raw_pending if type(raw_pending) is int and raw_pending >= 1 else None
    admin_url = safe_dashboard_url(effective_dashboard_url, ADMIN_RELATIVE_PATH)

    subject = format_mail_subject(
        "[Design Atlas]",
        f"권한 신청 · {project_name}",
        f"({requester_short})",
    )
    lines = [
        "Design Atlas에 새 프로젝트 수정 권한 신청이 접수되었습니다.",
        "",
        f"신청자: {requester_full}",
        f"대상 프로젝트: {project_name}" + (f" ({project_id})" if project_id and project_id != project_name else ""),
        f"요청 권한: {ROLE_DISPLAY_LABEL}",
        f"신청 시각: {requested_at}",
    ]
    if pending_count is not None:
        lines.append(f"현재 승인 대기 요청: {pending_count}건")
    if request_id:
        lines.append(f"요청 ID: {request_id}")
    if reason:
        lines += [
            "",
            "■ 신청 사유",
            reason,
        ]
    lines += [
        "",
        f"관리자 화면에서 승인 · 거절하기: {admin_url or ADMIN_RELATIVE_PATH}",
        "",
        "알림 수신자 변경 또는 해제는 Design Atlas 관리자 화면(/?page=admin)의 ‘권한 신청 알림 메일’ 설정에서 할 수 있습니다.",
    ]
    text_body = cap_text_body("\n".join(lines))

    html_body = _render_request_html(
        requester_name=requester_name,
        requester_id=requester_id,
        project_name=project_name,
        project_id=project_id,
        reason=reason,
        request_id=request_id,
        requested_at=requested_at,
        pending_count=pending_count,
        admin_url=admin_url,
    )
    if utf8_len(html_body) > MAIL_MAX_HTML_BODY_BYTES:
        trimmed_reason = truncate_utf8_bytes(reason, 4096)
        html_body = _render_request_html(
            requester_name=requester_name,
            requester_id=requester_id,
            project_name=project_name,
            project_id=project_id,
            reason=trimmed_reason,
            request_id=request_id,
            requested_at=requested_at,
            pending_count=pending_count,
            admin_url=admin_url,
        )
    return subject, text_body, html_body
