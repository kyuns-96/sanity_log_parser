"""Schematic-Based GCA AI Analysis using OA's OpenAI-compatible Advisor + Deterministic Fallback."""
from __future__ import annotations

import json
import re
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field

from common.circuit import build_ai_cone_context

SCHEMATIC_AI_PROMPT_VERSION = "gca-schematic-ai-v1"

_SCHEMATIC_AI_INSTRUCTION = """\
당신은 반도체 STA / PrimeTime GCA(Global Constraints Analysis) 및 게이트 레벨 회로도(Schematic) 전문 검증 엔지니어입니다.
입력으로 주어진 `annotated_cone` (넷리스트 연결 서브그래프, 버퍼 체인 축약, SDC 제약 배지, set_case_analysis 상수 전파 및 차단 지점, 다건 위반의 공통 상류 원인 노드, 과거 확정 검토 사례)을 근거로 분석하세요.

반드시 아래 JSON 스키마만 출력하세요 (코드 펜스나 여분의 텍스트 금지):
{
  "verdict": "PASS" | "FAIL" | "DEFER",
  "action_type": "SDC_FIX" | "WAIVE" | "RTL_OR_NETLIST_FIX" | "NEEDS_MORE_CONE",
  "confidence": "HIGH" | "MEDIUM" | "LOW",
  "summary": "핵심 원인 1문장 요약 (한국어, 120자 이내)",
  "explanation": "회로도 경로·차단 핀·SDC 근거·공통 원인을 인용한 상세 설명 (한국어, 800자 이내)",
  "root_cause_node_id": "입력 nodes[].id 중 정확히 일치하는 핵심 원인 노드 ID 또는 null",
  "root_cause_pin": "핵심 원인 인스턴스/핀 이름 또는 null",
  "highlight_nodes": ["입력 nodes[].id 중 회로도에서 강조할 노드 ID 목록 (최대 8개)"],
  "highlight_edges": ["입력 edges[] 중 강조할 'src->dst' 또는 edge id 목록 (최대 8개)"],
  "sdc_citations": ["인용할 SDC 파일:라인 목록"],
  "suggested_fix_or_waiver": "권장 SDC 수정 명령 또는 Waiver 근거 초안 (한국어)"
}

규칙:
1. 입력 JSON에 없는 인스턴스/핀/SDC 라인을 지어내지 마세요.
2. `blocking_findings`에 MUX/ICG/AND/OR 상수 차단이나 `set_disable_timing`이 있으면 이를 최우선 근본 원인으로 검증하세요.
3. `common_root_cause`가 있으면 다수 위반의 공통 상류 원인으로 명시하세요.
4. `highlight_nodes`에는 반드시 입력 `nodes[].id`에 실제 존재하는 값만 넣으세요.
"""


class SchematicAiAnalysisInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    target: str | None = Field(default=None, max_length=500)
    targets: list[str] = Field(default_factory=list, max_length=64)
    group_id: str | None = Field(default=None, max_length=200)
    gca_rule: str | None = Field(default=None, max_length=200)
    mode_name: str = Field(default="", max_length=80)
    collapse_buffers: bool = True
    connection_id: str | None = Field(default=None, max_length=80)
    model_id: str | None = Field(default=None, max_length=200)
    question: str | None = Field(default=None, max_length=1000)


def _extract_json_object(raw: str) -> dict[str, Any]:
    s = raw.strip()
    if s.startswith("```"):
        s = re.sub(r"^```[a-zA-Z0-9_-]*\n?", "", s)
        s = re.sub(r"\n?```$", "", s).strip()
    try:
        parsed = json.loads(s)
        if isinstance(parsed, dict):
            return parsed
    except json.JSONDecodeError:
        pass
    first = s.find("{")
    last = s.rfind("}")
    if first != -1 and last > first:
        parsed = json.loads(s[first : last + 1])
        if isinstance(parsed, dict):
            return parsed
    raise ValueError("AI schematic analysis response is not a valid JSON object.")


def _sanitize_ai_result(raw: dict[str, Any], cone: dict[str, Any]) -> dict[str, Any]:
    valid_node_ids = {nd["id"] for nd in cone.get("nodes", [])}
    valid_edge_ids = {e["id"] for e in cone.get("edges", [])}
    edge_by_pair = {f"{e['source']}/{e['source_pin']}->{e['target']}/{e['target_pin']}": e["id"] for e in cone.get("edges", [])}

    verdict = str(raw.get("verdict") or "DEFER").upper()
    if verdict not in ("PASS", "FAIL", "DEFER"):
        verdict = "DEFER"
    action_type = str(raw.get("action_type") or "NEEDS_MORE_CONE").upper()
    if action_type not in ("SDC_FIX", "WAIVE", "RTL_OR_NETLIST_FIX", "NEEDS_MORE_CONE"):
        action_type = "NEEDS_MORE_CONE"
    confidence = str(raw.get("confidence") or "MEDIUM").upper()
    if confidence not in ("HIGH", "MEDIUM", "LOW"):
        confidence = "MEDIUM"

    root_node_id = raw.get("root_cause_node_id")
    if not isinstance(root_node_id, str) or root_node_id not in valid_node_ids:
        root_node_id = None

    hl_nodes: list[str] = []
    for item in raw.get("highlight_nodes") or []:
        if isinstance(item, str) and item in valid_node_ids and item not in hl_nodes:
            hl_nodes.append(item)
    if root_node_id and root_node_id not in hl_nodes:
        hl_nodes.insert(0, root_node_id)

    hl_edges: list[str] = []
    for item in raw.get("highlight_edges") or []:
        if not isinstance(item, str):
            continue
        eid = item if item in valid_edge_ids else edge_by_pair.get(item)
        if eid and eid not in hl_edges:
            hl_edges.append(eid)

    citations = [str(c).strip() for c in (raw.get("sdc_citations") or []) if isinstance(c, str) and c.strip()][:10]
    return {
        "verdict": verdict,
        "action_type": action_type,
        "confidence": confidence,
        "summary": str(raw.get("summary") or "회로도 기반 분석을 완료했습니다.").strip()[:300],
        "explanation": str(raw.get("explanation") or "").strip()[:2000],
        "root_cause_node_id": root_node_id,
        "root_cause_pin": str(raw.get("root_cause_pin")).strip()[:240] if raw.get("root_cause_pin") else None,
        "highlight_nodes": hl_nodes[:12],
        "highlight_edges": hl_edges[:12],
        "sdc_citations": citations,
        "suggested_fix_or_waiver": str(raw.get("suggested_fix_or_waiver") or "").strip()[:1000],
    }


def analyze_cone_deterministic(cone: dict[str, Any]) -> dict[str, Any]:
    """Deterministic circuit-evidence analyzer used when no OA LLM connection is configured."""
    blocking = cone.get("blocking_findings") or []
    common_root = cone.get("common_root_cause")
    exceptions = cone.get("exceptions") or []
    clk_groups = cone.get("clock_groups") or []
    nodes = cone.get("nodes") or []
    edges = cone.get("edges") or []

    hl_nodes: list[str] = []
    hl_edges: list[str] = []
    citations: list[str] = []

    for nd in nodes:
        for b in nd.get("sdc_badges") or []:
            if b.get("line_ref") and b["line_ref"] not in citations:
                citations.append(b["line_ref"])

    if blocking:
        top_blk = blocking[0]
        root_nid = top_blk["node_id"]
        hl_nodes.append(root_nid)
        for e in edges:
            if e["signal_state"] == "blocked":
                hl_edges.append(e["id"])
                if e["source"] not in hl_nodes:
                    hl_nodes.append(e["source"])
            elif e["target"] == root_nid and e["signal_state"] in ("constant_0", "constant_1"):
                hl_edges.append(e["id"])
                if e["source"] not in hl_nodes:
                    hl_nodes.append(e["source"])
        root_note = (
            f" 또한 그룹 샘플 {common_root['sample_count']}건 중 {common_root['covered_count']}건({common_root['coverage_pct']}%)이 공통 상류 노드 `{common_root['name']}`를 경유합니다."
            if common_root
            else ""
        )
        src_note = f" [{top_blk['const_source']}]" if top_blk.get("const_source") else ""
        is_sdc_case = "set_case_analysis" in (top_blk.get("const_source") or "")
        return {
            "analysis_mode": "deterministic_rule",
            "model": None,
            "verdict": "FAIL" if is_sdc_case else "DEFER",
            "action_type": "SDC_FIX" if is_sdc_case else "RTL_OR_NETLIST_FIX",
            "confidence": "HIGH",
            "summary": f"`{top_blk['node_name']}/{top_blk['pin']}` 경로가 {top_blk['reason']}되었습니다.",
            "explanation": (
                f"회로도 상수 전파 분석 결과 `{top_blk['node_name']}`의 `{top_blk['pin']}` 입력(넷 `{top_blk['net']}`)이 "
                f"{top_blk['reason']}되어 상류 신호/클럭 전달이 끊겼습니다.{src_note}{root_note}"
            ),
            "root_cause_node_id": root_nid,
            "root_cause_pin": f"{top_blk['node_name']}/{top_blk['pin']}",
            "highlight_nodes": hl_nodes[:10],
            "highlight_edges": hl_edges[:10],
            "sdc_citations": citations[:8],
            "suggested_fix_or_waiver": (
                "현재 모드가 Functional 검증이라면 해당 `set_case_analysis` 값(예: test_mode/scan_en)이 반대로 설정되지 않았는지 SDC를 수정하세요. "
                "의도된 Test/DFT 모드라면 모드 조건을 명시해 Waiver 처리할 수 있습니다."
                if is_sdc_case
                else "상수 tie(1'b0/1'b1)로 차단된 경로가 의도된 비활성 로직인지 확인한 뒤 Waiver 또는 RTL/넷리스트 수정을 결정하세요."
            ),
        }

    if exceptions or clk_groups:
        focus_ids = [nd["id"] for nd in nodes if nd.get("is_focus")]
        ex_desc = ", ".join(f"{ex['kind']}({ex.get('source_file', '')}:{ex.get('line_no', '')})" for ex in exceptions[:3])
        cg_desc = ", ".join(f"clock_groups({cg['relation']})" for cg in clk_groups[:2])
        return {
            "analysis_mode": "deterministic_rule",
            "model": None,
            "verdict": "PASS",
            "action_type": "WAIVE",
            "confidence": "MEDIUM",
            "summary": f"회로도 경로에 상수 차단은 없으며 SDC 예외/클럭 그룹({ex_desc or cg_desc})이 존재합니다.",
            "explanation": (
                f"대상 콘에서 상수/disable 차단 지점은 발견되지 않았고, 관련 SDC 제약({ex_desc or cg_desc})이 적용되어 있습니다. "
                "해당 예외 범위가 의도된 비동기 CDC 또는 멀티사이클 경로와 일치하는지 확인 후 Waiver/PASS 확정을 검토하세요."
            ),
            "root_cause_node_id": common_root["node_id"] if common_root else (focus_ids[0] if focus_ids else None),
            "root_cause_pin": common_root["name"] if common_root else None,
            "highlight_nodes": focus_ids[:8],
            "highlight_edges": [],
            "sdc_citations": citations[:8],
            "suggested_fix_or_waiver": "SDC 예외/비동기 클럭 그룹 적용 범위와 실제 동기화기(2-FF 등) 구조를 확인해 PASS 근거로 등록하세요.",
        }

    focus_ids = [nd["id"] for nd in nodes if nd.get("is_focus")]
    return {
        "analysis_mode": "deterministic_rule",
        "model": None,
        "verdict": "DEFER",
        "action_type": "NEEDS_MORE_CONE",
        "confidence": "LOW",
        "summary": "현재 콘 범위에서 명시적 상수 차단이나 매칭 SDC 제약을 찾지 못했습니다.",
        "explanation": (
            f"표시된 {len(nodes)}개 노드·{len(edges)}개 엣지 범위 내에 직접적인 상수 차단이나 예외 제약이 없습니다. "
            "상류 핀을 클릭해 Fanin을 추가로 확장하거나, 누락된 `create_clock` / `create_generated_clock` 정의 여부를 확인하세요."
        ),
        "root_cause_node_id": common_root["node_id"] if common_root else (focus_ids[0] if focus_ids else None),
        "root_cause_pin": common_root["name"] if common_root else None,
        "highlight_nodes": focus_ids[:8],
        "highlight_edges": [],
        "sdc_citations": citations[:8],
        "suggested_fix_or_waiver": "상류 클럭 루트까지 Fanin을 확장해 클럭 정의 누락 여부를 확인하세요.",
    }


def analyze_cone_with_ai(
    cone: dict[str, Any],
    *,
    advisor: Any = None,
    report_meta: dict[str, Any] | None = None,
    group_meta: dict[str, Any] | None = None,
    sample_records: list[dict[str, Any]] | None = None,
    past_cases: list[dict[str, Any]] | None = None,
    question: str | None = None,
) -> dict[str, Any]:
    """Run Schematic-based GCA AI analysis via OA `OAAdvisor` (falling back transparently if unconfigured)."""
    if not cone.get("found"):
        return {
            "analysis_mode": "unavailable",
            "model": None,
            "verdict": "DEFER",
            "action_type": "NEEDS_MORE_CONE",
            "confidence": "LOW",
            "summary": cone.get("message") or "회로도 콘을 추출하지 못해 분석할 수 없습니다.",
            "explanation": "",
            "root_cause_node_id": None,
            "root_cause_pin": None,
            "highlight_nodes": [],
            "highlight_edges": [],
            "sdc_citations": [],
            "suggested_fix_or_waiver": "",
        }

    ai_context = build_ai_cone_context(
        cone,
        report_meta=report_meta,
        group_meta=group_meta,
        sample_records=sample_records,
        past_cases=past_cases,
    )
    if advisor is None:
        res = analyze_cone_deterministic(cone)
        res["ai_context_bytes"] = len(json.dumps(ai_context, ensure_ascii=False))
        return res

    packet: dict[str, Any] = {"annotated_cone": ai_context}
    if question and question.strip():
        packet["user_question"] = question.strip()

    raw_resp = advisor.infer_json(
        packet,
        _SCHEMATIC_AI_INSTRUCTION,
        SCHEMATIC_AI_PROMPT_VERSION,
        decoder=_extract_json_object,
        lenient_content=True,
        max_output_tokens=1400,
    )
    payload = raw_resp[0] if isinstance(raw_resp, tuple) else raw_resp
    sanitized = _sanitize_ai_result(payload if isinstance(payload, dict) else {}, cone)
    model_name = getattr(getattr(advisor, "settings", None), "model", None)
    return {
        "analysis_mode": "oa_llm",
        "model": model_name,
        "ai_context_bytes": len(json.dumps(ai_context, ensure_ascii=False)),
        **sanitized,
    }
