"""Practical sanity review deliverables export: Markdown summary, UTF-8 CSV, and Waiver TCL draft."""
from __future__ import annotations

from collections import Counter
import csv
import io
import re
from typing import Literal

from common.sanity_clustering import check
from common.sanity_clustering_advice import evidence
from common.sanity_precluster import record_signature_parts
from common.sanity_rule_groups import rule_code as extract_rule_code
from oa.sanity_workspace_diff import compute_diff
from oa.sanity_workspace_pipeline import WorkspacePipelineStore
from oa.sanity_workspace_sources import hydrate


def _sanitize_tcl_comment(text: str) -> str:
    return " ".join((text or "").replace("\r", " ").replace("\n", " ").split())[:220]


def _sanitize_tcl_token(text: str) -> str:
    # Escape brackets/braces/quotes/dollars so generated draft comments/patterns are safe to inspect.
    return (text or "").replace("\\", "\\\\").replace('"', '\\"').replace("$", "\\$").replace("[", "\\[").replace("]", "\\]")


def build_export_deliverable(
    ws,
    user_id: str,
    block_id: str,
    version_id: str,
    report_id: str,
    *,
    fmt: Literal["markdown", "csv", "waiver_tcl"] = "markdown",
    baseline_report_id: str | None = None,
) -> tuple[str, str, str]:
    """Return ``(content, media_type, filename)`` for the current report's review state."""
    pipeline = WorkspacePipelineStore(ws.db, ws=ws)
    context = pipeline.reviews.context(user_id, block_id, version_id, report_id, hydrate_source=False)
    report = context["report"]
    if report.get("source_storage") == "PARTS_V2":
        report = hydrate(ws.db, report)
    records = evidence({"report": report})
    by_id = {r["id"]: r for r in records}

    cluster, rev = pipeline.current(report_id)
    check(cluster is not None, "CLUSTER_NOT_READY", "분류 그룹이 생성된 뒤 내보낼 수 있습니다.")

    decisions = pipeline.judgments(report_id)
    # Fetch full judgment payloads (reason, exception, actor, at) for current report.
    from oa.sanity_workspace_core import record_id as _rec_id
    full_rows = ws.db.execute(
        "SELECT e.payload FROM {oa} h JOIN {oa} e ON e.record_id=h.workspace_pipeline_event_ref "
        "WHERE h.record_type='WS_GROUP_REVIEW' AND h.workspace_pipeline_report_ref=%s",
        (_rec_id("WS_REPORT", report_id),),
    ).fetchall()
    full_by_gid = {row["payload"]["group_id"]: row["payload"] for row in full_rows if row["payload"].get("group_id")}

    diff = compute_diff(ws, user_id, block_id, version_id, report_id, baseline_report_id=baseline_report_id)
    by_group_diff = diff.get("by_group") or {} if diff.get("available") else {}

    version_row = ws.version(user_id, block_id, version_id)
    vp = version_row.get("payload") if isinstance(version_row, dict) and isinstance(version_row.get("payload"), dict) else {}
    version_tag = f"{vp.get('net_ver') or version_id}_{vp.get('revision') or ''}_{vp.get('layout') or ''}".strip("_")
    eco_tag = f"_{report['eco']}" if report.get("eco") else ""
    raw_base = f"sanity_{report.get('item_id') or report_id}_{version_tag}{eco_tag}"
    base_name = re.sub(r"[^A-Za-z0-9_.-]+", "_", raw_base).strip("_")[:100] or "sanity_report"

    rows: list[dict] = []
    status_counts: Counter[str] = Counter()
    rule_summary: dict[str, dict] = {}
    for grp in cluster["groups"]:
        gid = grp["id"]
        rids = grp.get("record_ids") or []
        first_rec = by_id.get(rids[0]) if rids else None
        rc = extract_rule_code(first_rec, report) if first_rec else ""
        parts = record_signature_parts(first_rec, report) if first_rec else {}
        dec_brief = decisions.get(gid)
        dec_full = full_by_gid.get(gid)
        matched = bool(dec_brief and cluster.get("confirmed") and pipeline._decision_matches_group(dec_brief, cluster, grp))
        status = dec_brief["conclusion"] if matched else ("STALE" if dec_brief else "PENDING")
        status_counts[status] += 1

        rs = rule_summary.setdefault(rc or "UNSPECIFIED", {"total": 0, "records": 0, "PASS": 0, "FAIL": 0, "DEFER": 0, "PENDING": 0})
        rs["total"] += 1
        rs["records"] += len(rids)
        rs[status if status in ("PASS", "FAIL", "DEFER") else "PENDING"] += 1

        gdiff = by_group_diff.get(gid) or {}
        exc = (dec_full or {}).get("exception") if matched else None
        actor = ((dec_full or {}).get("actor") or {}).get("name") or ((dec_full or {}).get("actor") or {}).get("id") or ""
        rows.append({
            "group_id": gid,
            "rule_code": rc,
            "label": grp.get("label") or gid,
            "record_count": len(rids),
            "status": status,
            "diff_status": gdiff.get("status") or "",
            "new_count": gdiff.get("new_count", 0),
            "hierarchy_prefix": parts.get("hierarchy_prefix") or "",
            "mode": parts.get("mode") or "",
            "sample_object": parts.get("object") or "",
            "template": parts.get("template") or "",
            "reason": (dec_full or {}).get("reason", "") if matched else "",
            "exception_rule": (exc or {}).get("rule", ""),
            "exception_conditions": (exc or {}).get("conditions", ""),
            "reviewed_by": actor if matched else "",
            "reviewed_at": (dec_full or {}).get("at", "") if matched else "",
        })

    if fmt == "csv":
        buf = io.StringIO()
        buf.write("\ufeff")  # UTF-8 BOM for Excel Korean readability
        writer = csv.writer(buf)
        writer.writerow([
            "rule_code", "group_label", "record_count", "status", "diff_status", "new_count",
            "mode", "hierarchy_prefix", "sample_object", "reason",
            "exception_rule", "exception_conditions", "reviewed_by", "reviewed_at", "group_id",
        ])
        for row in rows:
            writer.writerow([
                row["rule_code"], row["label"], row["record_count"], row["status"],
                row["diff_status"], row["new_count"], row["mode"], row["hierarchy_prefix"],
                row["sample_object"], row["reason"], row["exception_rule"],
                row["exception_conditions"], row["reviewed_by"], row["reviewed_at"], row["group_id"],
            ])
        return buf.getvalue(), "text/csv; charset=utf-8", f"{base_name}_review.csv"

    if fmt == "waiver_tcl":
        lines = [
            "# =============================================================================",
            f"# Sanity Waiver Draft (Generated from Confirmed PASS/Exception Groups)",
            f"# Report : {report.get('item_id')} ({report.get('family')}) | Version: {version_tag}{eco_tag}",
            f"# Cluster Revision: r{rev} | Total Records: {len(records)} | Total Groups: {len(rows)}",
            "# NOTE: Review and adapt command syntax to your signoff tool before applying.",
            "# =============================================================================",
            "",
        ]
        waived = [r for r in rows if r["status"] == "PASS"]
        if not waived:
            lines.append("# No confirmed PASS groups yet.")
        else:
            for idx, r in enumerate(waived, 1):
                pat = f"{r['hierarchy_prefix']}/*" if r["hierarchy_prefix"] else (r["sample_object"] or "*")
                lines.append(f"# [{idx}] {r['label']} ({r['record_count']} records)")
                lines.append(f"#     Rule: {r['rule_code']} | Mode: {r['mode'] or 'ALL'} | Reviewed by: {r['reviewed_by'] or '-'}")
                if r["reason"]:
                    lines.append(f"#     Reason: {_sanitize_tcl_comment(r['reason'])}")
                if r["exception_conditions"]:
                    lines.append(f"#     Exception Conditions: {_sanitize_tcl_comment(r['exception_conditions'])}")
                comment_arg = _sanitize_tcl_token(r["reason"] or r["label"])
                rule_arg = _sanitize_tcl_token(r["rule_code"] or "RULE")
                pat_arg = _sanitize_tcl_token(pat)
                lines.append(f'# waive_violation -rule "{rule_arg}" -object "{pat_arg}" -comment "{comment_arg}"')
                lines.append("")
        return "\n".join(lines), "text/plain; charset=utf-8", f"{base_name}_waivers.tcl"

    # Default: Markdown review summary for Confluence / Jira / email
    md = [
        f"# Sanity 검토 요약 보고서 — {report.get('item_id')} ({report.get('family')})",
        "",
        f"- **버전 / 레이아웃 / ECO**: `{vp.get('net_ver') or version_id}` / `{vp.get('revision') or '-'}` / `{vp.get('layout') or '-'}`"
        + (f" / `{report['eco']}`" if report.get("eco") else ""),
        f"- **전체 로그 / 그룹**: {len(records):,}건 → {len(rows):,}개 그룹 (분류 개정 r{rev}, {'확정' if cluster.get('confirmed') else '초안'})",
        f"- **판정 현황**: PASS {status_counts['PASS']} · FAIL {status_counts['FAIL']} · 보류 {status_counts['DEFER']} · 미판정/재검토 {status_counts['PENDING'] + status_counts['STALE']}",
    ]
    if diff.get("available"):
        ds = diff["summary"]
        md.append(
            f"- **이전 버전 대비 Diff**: 신규 {ds['new']:,}건 · 기존 유지 {ds['carried_over']:,}건 · 해소 {ds['resolved']:,}건"
        )
    md.extend(["", "## 1. Rule별 현황", "", "| Rule Code | 그룹 수 | 위반 건수 | PASS | FAIL | 보류 | 미판정 |", "|---|---:|---:|---:|---:|---:|---:|"])
    for rc, st in sorted(rule_summary.items(), key=lambda kv: (-kv[1]["records"], kv[0])):
        md.append(f"| `{rc}` | {st['total']} | {st['records']:,} | {st['PASS']} | {st['FAIL']} | {st['DEFER']} | {st['PENDING']} |")

    issues = [r for r in rows if r["status"] in ("FAIL", "DEFER")]
    md.extend(["", f"## 2. 조치 필요 항목 (FAIL / 보류: {len(issues)}개 그룹)", ""])
    if not issues:
        md.append("조치 필요한 FAIL/보류 그룹이 없습니다.")
    else:
        md.extend(["| 상태 | 그룹 | 건수 | Diff | 대표 대상 | 사유 |", "|---|---|---:|---|---|---|"])
        for r in sorted(issues, key=lambda x: (0 if x["status"] == "FAIL" else 1, -x["record_count"])):
            reason_cell = _sanitize_tcl_comment(r["reason"]).replace("|", "\\|")
            md.append(f"| **{r['status']}** | {r['label'].replace('|', ' ')} | {r['record_count']:,} | {r['diff_status'] or '-'} | `{r['sample_object'][:60] or '-'}` | {reason_cell or '-'} |")

    waived_rows = [r for r in rows if r["status"] == "PASS"]
    md.extend(["", f"## 3. PASS / Waiver 확정 항목 ({len(waived_rows)}개 그룹)", ""])
    if not waived_rows:
        md.append("확정된 PASS 그룹이 없습니다.")
    else:
        md.extend(["| 그룹 | 건수 | Diff | 확정자 | 확정 사유 |", "|---|---:|---|---|---|"])
        for r in sorted(waived_rows, key=lambda x: -x["record_count"]):
            reason_cell = _sanitize_tcl_comment(r["reason"]).replace("|", "\\|")
            md.append(f"| {r['label'].replace('|', ' ')} | {r['record_count']:,} | {r['diff_status'] or '-'} | {r['reviewed_by'] or '-'} | {reason_cell or '-'} |")

    return "\n".join(md) + "\n", "text/markdown; charset=utf-8", f"{base_name}_summary.md"
