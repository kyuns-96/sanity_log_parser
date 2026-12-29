"""Auto-Placement Execution Worker & Text-LLM Expert Review Loop (Phase 3 — 1st Stage).

Responsibilities:
1. Execute Rust Phase 2 kernels (`run_macro_placement` / `run_top_partition_shaping`) inside 4CPU/8GB bounds.
2. Run Text-LLM Expert Review grounded in MAGE 6 Expert Placement Principles, 4 Normalized Human-Likeness
   Metrics (S_notch, S_whitespace, S_pocket, S_alignment), and human-approved corpus examples.
   (Image/VLM multimodal review hook `flyline_image_ref` is preserved for Phase 3b.)
3. Support default fast mode (1-2 rounds) and opt-in GWTW Tournament mode (up to 6 variants -> top 3 survivors
   cloned 3/2/1 with reflection feedback inheritance).
4. Enforce hard Rust Geometric Legality Gate (`legalize_macro_placement` + `evaluate_placement_metrics`)
   before and after every LLM proposal so 0 illegal placements ever reach the DB or UI.
5. Preserve sanity_log_parser reliability contracts: max 5 transient retries, ETA estimation after >= 2 calls.
"""
from __future__ import annotations

from copy import deepcopy
from datetime import datetime, timezone
import json
import logging
import time
from typing import Any, Callable
from uuid import UUID

from common.floorplan.auto_placement_pack import (
    AutoPlacementRequest,
    evaluate_placement_metrics,
    legalize_macro_placement,
    normalize_ui_orient,
    run_macro_placement,
    run_top_partition_shaping,
    synthesize_input_pack_from_scene,
    ui_to_openroad_orient,
)
from oa.floorplan.auto_placement_store import (
    claim_next_placement_job,
    list_corpus_examples,
    list_golden_fp_profiles,
    load_input_pack_for_version,
    load_latest_golden_playbook,
    save_placement_result,
    update_job_metadata,
)
from oa.floorplan.golden_vlm_engine import (
    MultimodalVlmCaller,
    run_golden_vlm_b2b_pipeline,
)

_LOG = logging.getLogger(__name__)

MAX_LLM_RETRIES = 5
_RETRY_BACKOFF_S = (0.4, 1.0, 2.0, 3.5, 5.0)

EXPERT_6_PRINCIPLES = (
    "1. Boundary placement: anchor hard macros cleanly along core walls/corners to preserve a large contiguous standard-cell center.",
    "2. Macro stacking: align identical-master and shared-bus macros into regular rows/columns with zero jagged step notches.",
    "3. Pin-aware orientation: orient macro pins toward their connected standard-cell logic / open core space, never into dead walls.",
    "4. IO keepouts: maintain >= 10*c_w clearance near dense boundary I/O pin clusters to prevent pin access congestion.",
    "5. Pocket minimization: eliminate narrow (< c_w) enclosed whitespace pockets where standard cells cannot legally place.",
    "6. Whitespace quality: maximize single contiguous core whitespace (high S_whitespace, S_notch, S_pocket, S_alignment).",
)


def _compact_candidate_summary(cand: dict[str, Any], input_pack: dict[str, Any]) -> dict[str, Any]:
    """Produce a token-bounded geometric + metric summary for Text-LLM review (no raw DEF/LEF)."""
    canvas = input_pack.get("canvas") or {}
    macros = cand.get("macro_placements") or []
    sub_blocks = cand.get("sub_block_polygons") or []
    return {
        "candidate_id": cand.get("candidate_id"),
        "profile": cand.get("profile"),
        "label": cand.get("label"),
        "core_bbox": canvas.get("core_bbox") or canvas.get("die_bbox"),
        "legality_check": {
            "passed": (cand.get("legality_check") or {}).get("passed"),
            "channel_violations": (cand.get("legality_check") or {}).get("channel_violations", 0),
            "io_keepout_violations": (cand.get("legality_check") or {}).get("io_keepout_violations", 0),
            "pdn_snap_misaligned": (cand.get("legality_check") or {}).get("pdn_snap_misaligned", 0),
        },
        "human_likeness_scores": cand.get("human_likeness_scores") or {},
        "proxy_metrics": cand.get("proxy_metrics") or {},
        "macros_sample": [
            {
                "inst_name": m.get("inst_name"),
                "x": m.get("x"),
                "y": m.get("y"),
                "w": m.get("width_um"),
                "h": m.get("height_um"),
                "orient": m.get("orient"),
                "locked": bool(m.get("locked")),
            }
            for m in macros[:60]
        ],
        "macro_total_count": len(macros),
        "sub_blocks": [
            {
                "block_id": sb.get("block_id"),
                "name": sb.get("name"),
                "bbox": sb.get("bbox"),
                "is_rectilinear_l": sb.get("is_rectilinear_l"),
                "utilization_pct": sb.get("utilization_pct"),
                "recycled_area_um2": sb.get("recycled_area_um2"),
            }
            for sb in sub_blocks[:20]
        ],
    }


def build_llm_review_prompt(
    candidates: list[dict[str, Any]],
    input_pack: dict[str, Any],
    mode: str,
    corpus_examples: list[dict[str, Any]],
    prior_reflection: str = "",
) -> tuple[str, str]:
    """Build compact system & user prompts for MAGE 6-principle text-LLM critique & structured edits."""
    system_prompt = (
        "You are a senior VLSI physical design floorplan reviewer.\n"
        "Evaluate candidate placements strictly against the 6 Expert Placement Principles:\n"
        + "\n".join(EXPERT_6_PRINCIPLES)
        + "\n\nRespond ONLY with valid JSON matching this schema:\n"
        "{\n"
        '  "recommended_candidate_id": "<id>",\n'
        '  "verdict": "PASS" | "REFINE" | "WARN",\n'
        '  "critique_summary": "<concise Korean/English technical assessment>",\n'
        '  "reflection": "<lesson for next refinement round>",\n'
        '  "edits": [\n'
        '    {"candidate_id": "<id>", "inst_name": "<macro>", "x": 10.0, "y": 20.0, "orient": "N|W|S|E|FN|FS|FW|FE", "reason": "<why>"}\n'
        "  ]\n"
        "}\n"
        "Never move locked macros or place macros outside core_bbox. If placements are already strong, return edits: []."
    )
    user_payload = {
        "mode": mode,
        "design_name": input_pack.get("design_name") or "",
        "pdn_spec": input_pack.get("pdn_spec") or {},
        "candidates": [_compact_candidate_summary(c, input_pack) for c in candidates],
        "human_approved_corpus_examples": corpus_examples[:5],
        "prior_reflection": prior_reflection[:800] if prior_reflection else "",
    }
    user_prompt = json.dumps(user_payload, ensure_ascii=False, separators=(",", ":"))
    return system_prompt, user_prompt


def _parse_json_object(raw_text: str) -> dict[str, Any]:
    text = (raw_text or "").strip()
    if text.startswith("```"):
        lines = text.splitlines()
        if lines and lines[0].startswith("```"):
            lines = lines[1:]
        if lines and lines[-1].strip() == "```":
            lines = lines[:-1]
        text = "\n".join(lines).strip()
    start = text.find("{")
    end = text.rfind("}")
    if start >= 0 and end > start:
        text = text[start : end + 1]
    obj = json.loads(text)
    if not isinstance(obj, dict):
        raise ValueError("LLM review response must be a JSON object.")
    return obj


def _invoke_llm_with_retry(
    llm_call: Callable[[str, str], str],
    system_prompt: str,
    user_prompt: str,
    *,
    call_durations: list[float],
    on_progress: Callable[[int, float | None], None] | None = None,
    total_calls_est: int = 1,
) -> dict[str, Any]:
    """Invoke LLM gateway with up to 5 transient retries and ETA reporting after >= 2 calls."""
    last_exc: Exception | None = None
    for attempt in range(MAX_LLM_RETRIES):
        t0 = time.monotonic()
        try:
            raw = llm_call(system_prompt, user_prompt)
            parsed = _parse_json_object(raw)
            call_durations.append(time.monotonic() - t0)
            eta = None
            if len(call_durations) >= 2:
                avg = sum(call_durations) / len(call_durations)
                rem = max(0, total_calls_est - len(call_durations))
                eta = round(avg * rem, 1)
            if on_progress:
                on_progress(len(call_durations), eta)
            return parsed
        except Exception as exc:
            last_exc = exc
            if attempt + 1 < MAX_LLM_RETRIES:
                time.sleep(_RETRY_BACKOFF_S[min(attempt, len(_RETRY_BACKOFF_S) - 1)])
    raise RuntimeError(f"LLM review failed after {MAX_LLM_RETRIES} retries: {type(last_exc).__name__}") from last_exc


def apply_llm_edits_with_geometric_gate(
    input_pack: dict[str, Any],
    candidate: dict[str, Any],
    edits: list[dict[str, Any]],
    req_dict: dict[str, Any],
) -> tuple[dict[str, Any], dict[str, Any]]:
    """Apply LLM macro move/orient edits strictly through the Rust Geometric Legality Gate.

    Guarantees:
    - Locked macros are never modified.
    - Illegal edits are deterministically legalized by Rust `legalize_macro_placement`.
    - If legalized result is still illegal OR degrades legality/composite drastically, reverts cleanly.
    - 0 illegal placements can ever pass this gate.
    """
    cand_id = str(candidate.get("candidate_id") or "")
    relevant = [
        e for e in edits
        if isinstance(e, dict)
        and (not e.get("candidate_id") or str(e.get("candidate_id")) == cand_id)
        and e.get("inst_name")
    ]
    if not relevant:
        return candidate, {"applied": 0, "rejected": 0, "legalized": 0, "kept": False}

    base_placements = deepcopy(candidate.get("macro_placements") or [])
    by_name = {str(m.get("inst_name")): m for m in base_placements}
    applied = 0
    rejected = 0

    for edit in relevant:
        name = str(edit.get("inst_name"))
        target = by_name.get(name)
        if target is None or target.get("locked"):
            rejected += 1
            continue
        if "x" in edit and edit["x"] is not None:
            try:
                target["x"] = float(edit["x"])
            except (TypeError, ValueError):
                rejected += 1
                continue
        if "y" in edit and edit["y"] is not None:
            try:
                target["y"] = float(edit["y"])
            except (TypeError, ValueError):
                rejected += 1
                continue
        if edit.get("orient"):
            ui_o = normalize_ui_orient(str(edit["orient"]))
            target["orient"] = ui_o
            target["openroad_orient"] = ui_to_openroad_orient(ui_o)
        applied += 1

    if applied == 0:
        return candidate, {"applied": 0, "rejected": rejected, "legalized": 0, "kept": False}

    # Pre-check raw LLM edit; if illegal, pass through Rust deterministic legalizer
    raw_eval = evaluate_placement_metrics(input_pack, base_placements, req_dict)
    legalized_flag = 0
    if (raw_eval.get("legality_check") or {}).get("passed"):
        final_placements = base_placements
        final_eval = raw_eval
    else:
        legalized_flag = 1
        leg_out = legalize_macro_placement(input_pack, base_placements, req_dict)
        final_placements = leg_out.get("macro_placements") or base_placements
        final_eval = {
            "legality_check": leg_out.get("legality_check") or {},
            "human_likeness_scores": leg_out.get("human_likeness_scores") or {},
            "proxy_metrics": leg_out.get("proxy_metrics") or {},
        }

    # Hard Gate: NEVER accept an illegal or incomplete placement!
    if (
        not (final_eval.get("legality_check") or {}).get("passed")
        or len(final_placements) < len(base_placements)
    ):
        return candidate, {"applied": applied, "rejected": rejected + applied, "legalized": legalized_flag, "kept": False}

    updated = deepcopy(candidate)
    updated["macro_placements"] = final_placements
    updated["legality_check"] = final_eval["legality_check"]
    updated["human_likeness_scores"] = final_eval["human_likeness_scores"]
    updated["proxy_metrics"] = final_eval["proxy_metrics"]
    return updated, {"applied": applied, "rejected": rejected, "legalized": legalized_flag, "kept": True}


def _candidate_rank_key(cand: dict[str, Any]) -> tuple[int, float, float]:
    legal = 1 if (cand.get("legality_check") or {}).get("passed") else 0
    comp = float((cand.get("human_likeness_scores") or {}).get("composite_score") or 0.0)
    wl = float((cand.get("proxy_metrics") or {}).get("weighted_hpwl_um") or 0.0)
    return (legal, comp, -wl)


def run_text_llm_review_loop(
    input_pack: dict[str, Any],
    candidates: list[dict[str, Any]],
    req_dict: dict[str, Any],
    corpus_examples: list[dict[str, Any]],
    *,
    llm_call: Callable[[str, str], str] | None = None,
    on_progress: Callable[[str, int, int, float | None], None] | None = None,
) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    """Run deterministic 6-principle evaluation + optional Text-LLM refinement (fast or GWTW tournament)."""
    mode = str(req_dict.get("mode") or "macro_place")
    enable_llm = bool(req_dict.get("enable_llm_review", True)) and llm_call is not None
    enable_gwtw = bool(req_dict.get("enable_gwtw", False))
    rounds = max(1, min(3, int(req_dict.get("llm_rounds") or 1)))

    # Always run deterministic geometric verification gate on all initial Rust candidates.
    # For macro placement modes, ONLY 100%-legal full inside-die placements may pass;
    # illegal/incomplete candidates are strictly rejected (never pushed outside die or returned).
    expected_macro_count = len((input_pack.get("hypergraph_summary") or {}).get("macros") or [])
    verified: list[dict[str, Any]] = []
    rejected_illegal_candidates = 0
    for c in candidates:
        if mode != "top_partition" and not (c.get("legality_check") or {}).get("passed"):
            leg = legalize_macro_placement(input_pack, c.get("macro_placements") or [], req_dict)
            c = deepcopy(c)
            c["macro_placements"] = leg.get("macro_placements") or c.get("macro_placements") or []
            c["legality_check"] = leg.get("legality_check") or c.get("legality_check") or {}
            c["human_likeness_scores"] = leg.get("human_likeness_scores") or c.get("human_likeness_scores") or {}
            c["proxy_metrics"] = leg.get("proxy_metrics") or c.get("proxy_metrics") or {}
        if mode != "top_partition":
            leg_chk = c.get("legality_check") or {}
            placed_cnt = len(c.get("macro_placements") or [])
            if not leg_chk.get("passed") or (expected_macro_count > 0 and placed_cnt < expected_macro_count):
                rejected_illegal_candidates += 1
                continue
        verified.append(c)

    if mode != "top_partition" and not verified:
        return [], {
            "enabled": False,
            "mode": "deterministic_geometric_gate_rejected",
            "gwtw_enabled": False,
            "rounds_completed": 0,
            "corpus_examples_used": len(corpus_examples),
            "recommended_candidate_id": None,
            "illegal_filtered_count": rejected_illegal_candidates,
            "critique_summary": (
                "모든 매크로를 Die 윤곽선 안에 겹침 없이 배치할 수 있는 합법 후보안이 없어 기존 배치를 유지했습니다. "
                "Halo/채널 간격을 줄이거나 Hard Blockage 회피 옵션을 해제해 보세요."
            ),
        }

    if not enable_llm or llm_call is None:
        # Deterministic 6-principle audit summary when LLM gateway is disabled/unconfigured
        best = max(verified, key=_candidate_rank_key) if verified else None
        for c in verified:
            sc = c.get("human_likeness_scores") or {}
            leg = c.get("legality_check") or {}
            c["llm_review"] = {
                "mode": "deterministic_geometric_audit",
                "verdict": "PASS" if leg.get("passed") else "WARN",
                "recommended": bool(best and c.get("candidate_id") == best.get("candidate_id")),
                "critique_summary": (
                    f"6대 원칙 정량 검수 완료 (Notch={sc.get('notch_score', 0):.2f}, "
                    f"Whitespace={sc.get('whitespace_score', 0):.2f}, "
                    f"Pocket={sc.get('pocket_score', 0):.2f}, Align={sc.get('alignment_score', 0):.2f}). "
                    f"기하학 검증 게이트={'PASS' if leg.get('passed') else 'FAIL'}."
                ),
                "gate_stats": {"applied": 0, "rejected": 0, "legalized": 0},
            }
        return verified, {
            "enabled": False,
            "mode": "deterministic_geometric_audit",
            "gwtw_enabled": False,
            "rounds_completed": 0,
            "corpus_examples_used": len(corpus_examples),
            "recommended_candidate_id": best.get("candidate_id") if best else None,
            "illegal_filtered_count": rejected_illegal_candidates,
        }

    call_durations: list[float] = []
    total_calls_est = rounds * (3 if enable_gwtw else 1)
    reflection = ""
    illegal_filtered = rejected_illegal_candidates
    recommended_id: str | None = None
    last_critique = ""

    working = verified
    for r_idx in range(rounds):
        if on_progress:
            on_progress(f"llm_review_round_{r_idx + 1}", 65 + int(25 * r_idx / rounds), len(call_durations), None)

        if enable_gwtw and mode != "top_partition" and len(working) >= 1:
            # MAGE Go-With-The-Winners (GWTW) tournament:
            # Evaluate up to 6 variants, keep top 3 survivors cloned 3/2/1 with reflection feedback inheritance
            survivors = sorted(working, key=_candidate_rank_key, reverse=True)[:3]
            clone_counts = (3, 2, 1)
            variants: list[dict[str, Any]] = []
            for s_idx, surv in enumerate(survivors):
                for clone_i in range(clone_counts[s_idx]):
                    if len(variants) >= 6:
                        break
                    v = deepcopy(surv)
                    v["candidate_id"] = f"{surv.get('candidate_id')}_gwtw_r{r_idx + 1}_c{clone_i + 1}"
                    variants.append(v)

            sys_p, usr_p = build_llm_review_prompt(variants[:6], input_pack, mode, corpus_examples, reflection)
            resp = _invoke_llm_with_retry(
                llm_call,
                sys_p,
                usr_p,
                call_durations=call_durations,
                on_progress=lambda done, eta: on_progress(f"gwtw_round_{r_idx + 1}", 75, done, eta) if on_progress else None,
                total_calls_est=total_calls_est,
            )
            edits = resp.get("edits") if isinstance(resp.get("edits"), list) else []
            reflection = str(resp.get("reflection") or resp.get("critique_summary") or "")
            last_critique = str(resp.get("critique_summary") or "")
            recommended_id = str(resp.get("recommended_candidate_id") or "") or recommended_id

            refined_pool: list[dict[str, Any]] = []
            for v in variants:
                updated, gstats = apply_llm_edits_with_geometric_gate(input_pack, v, edits, req_dict)
                illegal_filtered += int(gstats.get("rejected") or 0)
                updated["llm_review"] = {
                    "mode": "text_llm_gwtw",
                    "verdict": str(resp.get("verdict") or "PASS"),
                    "critique_summary": last_critique,
                    "reflection": reflection,
                    "gate_stats": gstats,
                }
                refined_pool.append(updated)
            # Keep top 3 unique profiles/variants for next round or final output
            refined_pool.sort(key=_candidate_rank_key, reverse=True)
            working = refined_pool[: max(1, min(3, int(req_dict.get("candidate_count") or 3)))]
        else:
            sys_p, usr_p = build_llm_review_prompt(working, input_pack, mode, corpus_examples, reflection)
            resp = _invoke_llm_with_retry(
                llm_call,
                sys_p,
                usr_p,
                call_durations=call_durations,
                on_progress=lambda done, eta: on_progress(f"llm_review_round_{r_idx + 1}", 80, done, eta) if on_progress else None,
                total_calls_est=total_calls_est,
            )
            edits = resp.get("edits") if isinstance(resp.get("edits"), list) else []
            reflection = str(resp.get("reflection") or resp.get("critique_summary") or "")
            last_critique = str(resp.get("critique_summary") or "")
            recommended_id = str(resp.get("recommended_candidate_id") or "") or recommended_id

            next_working = []
            for cand in working:
                if mode != "top_partition":
                    updated, gstats = apply_llm_edits_with_geometric_gate(input_pack, cand, edits, req_dict)
                else:
                    updated, gstats = cand, {"applied": 0, "rejected": 0, "legalized": 0, "kept": False}
                illegal_filtered += int(gstats.get("rejected") or 0)
                updated["llm_review"] = {
                    "mode": "text_llm_review",
                    "verdict": str(resp.get("verdict") or "PASS"),
                    "recommended": str(updated.get("candidate_id")) == recommended_id,
                    "critique_summary": last_critique,
                    "reflection": reflection,
                    "gate_stats": gstats,
                }
                next_working.append(updated)
            working = next_working

    working.sort(key=_candidate_rank_key, reverse=True)
    if not recommended_id and working:
        recommended_id = str(working[0].get("candidate_id") or "")
    for c in working:
        rev = c.setdefault("llm_review", {})
        rev["recommended"] = str(c.get("candidate_id")) == recommended_id

    return working, {
        "enabled": True,
        "mode": "text_llm_gwtw" if enable_gwtw else "text_llm_review",
        "gwtw_enabled": enable_gwtw,
        "rounds_completed": rounds,
        "llm_calls_completed": len(call_durations),
        "corpus_examples_used": len(corpus_examples),
        "recommended_candidate_id": recommended_id,
        "critique_summary": last_critique,
        "illegal_filtered_count": illegal_filtered,
    }


def build_default_advisor_caller(
    advisor: Any | None,
    *,
    model_id: str | None = None,
) -> Callable[[str, str], str] | None:
    """Wrap an OA `OAAdvisor` (if configured) as a simple `(system_prompt, user_prompt) -> str` text caller."""
    if advisor is None:
        return None
    target = advisor
    if model_id and hasattr(advisor, "for_model"):
        try:
            target = advisor.for_model(model_id)
        except Exception:
            target = advisor

    def _call(system_prompt: str, user_prompt: str) -> str:
        if hasattr(target, "infer_json"):
            try:
                pkt = json.loads(user_prompt)
            except Exception:
                pkt = {"prompt": user_prompt}
            val, _meta = target.infer_json(
                pkt,
                system_prompt,
                "oa-floorplan-auto-place-text-v1",
                decoder=_parse_json_object,
                lenient_content=True,
                max_output_tokens=2048,
            )
            return json.dumps(val, ensure_ascii=False)
        if hasattr(target, "complete_text"):
            return str(target.complete_text(system_prompt, user_prompt))
        if hasattr(target, "call"):
            resp = target.call(
                messages=[
                    {"role": "system", "content": system_prompt},
                    {"role": "user", "content": user_prompt},
                ],
                max_output_tokens=2048,
            )
            if isinstance(resp, dict):
                return str(resp.get("text") or resp.get("content") or json.dumps(resp))
            return str(resp)
        raise RuntimeError("Advisor does not expose a supported completion interface.")

    return _call


def execute_placement_job_core(
    input_pack: dict[str, Any],
    req_dict: dict[str, Any],
    *,
    corpus_examples: list[dict[str, Any]] | None = None,
    golden_entries: list[dict[str, Any]] | None = None,
    playbook: dict[str, Any] | None = None,
    llm_call: Callable[[str, str], str] | None = None,
    vlm_caller: MultimodalVlmCaller | None = None,
    on_progress: Callable[[str, int, int, float | None], None] | None = None,
) -> dict[str, Any]:
    """Pure execution pipeline:
    - Macro placement modes -> Golden-10 VLM + Rust Bay/Bank B2B Engine (with exact-polygon & MaxRects fallback)
    - Top partition mode -> TritonPart + RPolyPlan/PARSAC + WISP + optional text-LLM review
    """
    t0 = time.monotonic()
    req = AutoPlacementRequest.model_validate(req_dict)
    clean_req = req.model_dump(mode="python")
    mode = clean_req["mode"]

    if mode != "top_partition":
        eff_vlm = vlm_caller
        if eff_vlm is None and llm_call is not None and clean_req.get("enable_llm_review", True):
            # Wrap legacy text-only llm_call into MultimodalVlmCaller for test/compat callers
            def _text_bridge(instruction: str, packet: dict[str, Any], _images: list[dict[str, str]]) -> dict[str, Any]:
                raw = llm_call(instruction, json.dumps(packet, ensure_ascii=False, separators=(",", ":")))
                return _parse_json_object(raw)

            eff_vlm = MultimodalVlmCaller(None, image_packing_mode="auto", custom_fn=_text_bridge)
        return run_golden_vlm_b2b_pipeline(
            input_pack,
            {**clean_req, "_target_project_id": req_dict.get("_target_project_id")},
            golden_entries=golden_entries,
            playbook=playbook,
            vlm_caller=eff_vlm,
            on_progress=on_progress,
        )

    if on_progress:
        on_progress("rust_solver", 20, 0, None)

    raw_candidates = run_top_partition_shaping(input_pack, clean_req)

    if on_progress:
        on_progress("llm_review", 60, 0, None)

    reviewed_candidates, review_summary = run_text_llm_review_loop(
        input_pack,
        raw_candidates,
        clean_req,
        corpus_examples or [],
        llm_call=llm_call,
        on_progress=on_progress,
    )

    elapsed = round(time.monotonic() - t0, 3)
    return {
        "schema_version": 1,
        "mode": mode,
        "ignore_existing_cells": bool(clean_req.get("ignore_existing_cells", True)),
        "elapsed_sec": elapsed,
        "candidates": reviewed_candidates,
        "llm_review_summary": review_summary,
        "completed_at": datetime.now(timezone.utc).isoformat(),
    }


def process_one_queued_placement_job(
    area_db: Any,
    schema: str,
    worker_owner: str,
    *,
    advisor: Any | None = None,
) -> dict[str, Any] | None:
    """Claim and run at most 1 queued Floorplan auto-placement job from PostgreSQL.

    Called periodically by `oa/ai_worker.py` (central VWP AI worker) without blocking Sanity jobs.
    """
    from oa.floorplan.service import _load_master_scene

    with area_db.connect() as conn:
        claimed = claim_next_placement_job(conn, schema, worker_owner)
    if claimed is None:
        return None

    job_id = claimed["job_id"]
    req_dict = claimed["request"]
    fp_version_id = claimed["fp_version_id"]
    scope = claimed["scope"]

    try:
        with area_db.connect() as conn:
            fp_row = area_db.record(conn, UUID(fp_version_id), kind="fp_version")
            input_pack, _ = load_input_pack_for_version(conn, schema, fp_row)
            if input_pack is None:
                scene = _load_master_scene(conn, schema, fp_row)
                locked_names = [str(m.get("inst_name")) for m in (req_dict.get("locked_macros") or []) if m.get("inst_name")]
                input_pack = synthesize_input_pack_from_scene(
                    scene,
                    locked_macro_names=locked_names,
                    ignore_existing_cells=bool(req_dict.get("ignore_existing_cells", True)),
                )
            corpus = list_corpus_examples(
                conn,
                schema,
                project_id=str(scope["project_id"]),
                block_id=str(scope["block_id"]),
                limit=5,
            )
            use_golden = bool(req_dict.get("use_golden_pool", True))
            if use_golden:
                raw_allowed = req_dict.get("allowed_golden_project_ids")
                if isinstance(raw_allowed, list):
                    allowed_ids: set[str] | None = {str(x) for x in raw_allowed if x}
                else:
                    allowed_ids = {str(scope["project_id"])}
                    if scope.get("area_project_id"):
                        allowed_ids.add(str(scope["area_project_id"]))
                golden_entries = list_golden_fp_profiles(
                    conn,
                    schema,
                    project_filter=req_dict.get("golden_project_filter"),
                    prefer_project_id=str(scope["project_id"]),
                    allowed_project_ids=allowed_ids,
                    include_full_pack=False,
                    limit=20,
                )
                playbook = load_latest_golden_playbook(
                    conn,
                    schema,
                    allowed_project_ids=allowed_ids,
                    project_filter=req_dict.get("golden_project_filter"),
                )
            else:
                golden_entries = []
                playbook = None

        def _on_progress(stage: str, pct: int, done_calls: int, eta: float | None) -> None:
            try:
                with area_db.connect() as pconn:
                    update_job_metadata(pconn, schema, job_id, {
                        "status": "reviewing" if "llm" in stage or "vlm" in stage or "gwtw" in stage else "running",
                        "progress_stage": stage,
                        "progress_pct": pct,
                        "completed_calls": done_calls,
                        "eta_seconds": eta,
                    })
            except Exception:
                pass

        eff_model_id = req_dict.get("vlm_model_id") or req_dict.get("model_id")
        vlm_caller = MultimodalVlmCaller(
            advisor,
            model_id=eff_model_id,
            image_packing_mode=str(req_dict.get("image_packing_mode") or "auto"),
        )
        llm_caller = build_default_advisor_caller(advisor, model_id=eff_model_id)
        result_doc = execute_placement_job_core(
            input_pack,
            {**req_dict, "_target_project_id": str(scope["project_id"])},
            corpus_examples=corpus,
            golden_entries=golden_entries,
            playbook=playbook,
            llm_call=llm_caller,
            vlm_caller=vlm_caller,
            on_progress=_on_progress,
        )
        result_doc["job_id"] = job_id

        with area_db.connect() as conn:
            saved_res = save_placement_result(conn, schema, scope, job_id, result_doc, claimed["uploaded_by"])
            update_job_metadata(conn, schema, job_id, {
                "status": "completed",
                "progress_stage": "completed",
                "progress_pct": 100,
                "completed_at": datetime.now(timezone.utc).isoformat(),
                "result_artifact_id": saved_res["artifact_id"],
                "candidate_count": len(result_doc.get("candidates") or []),
                "recommended_candidate_id": (result_doc.get("llm_review_summary") or {}).get("recommended_candidate_id"),
            })
        return {"status": "COMPLETED", "job_id": job_id}
    except Exception as exc:
        _LOG.exception("Auto-placement job %s failed", job_id)
        try:
            with area_db.connect() as conn:
                update_job_metadata(conn, schema, job_id, {
                    "status": "failed",
                    "progress_stage": "failed",
                    "error_code": type(exc).__name__,
                    "error_message": str(exc)[:400],
                })
        except Exception:
            pass
        return {"status": "FAILED", "job_id": job_id, "error": type(exc).__name__}
