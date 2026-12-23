"""Decoupled FastAPI route handlers for Version-Scoped & Report-Scoped Circuit Schematic.

Architecture guarantee:
1. Phase 1 opens a short (~2ms) Sanity workspace/RBAC transaction ONLY to authorize
   `(block_id, version_id[, report_id])` and read immutable version/report metadata
   (plus optional OA AI advisor settings for `/circuit/ai-analyze`).
2. Phase 1 EXITS and releases `Database("oa")` + `pg_advisory_xact_lock_shared`
   BEFORE opening `di_design_artifact`, loading/decoding multi-million-cell Netlist
   graphs, running cone BFS, or invoking external LLM endpoints.
3. Mounted on BOTH clean version-scoped paths (`/blocks/{block_id}/versions/{version_id}/circuit/...`)
   and backward-compatible report-scoped aliases (`.../reports/{report_id}/circuit/...`).
"""
from dataclasses import dataclass
from typing import Any, Callable, Literal, Optional

from fastapi import Depends, Query, Request

from oa.circuit.ai_analyzer import SchematicAiAnalysisInput, analyze_cone_with_ai
from oa.circuit.service import (
    CircuitBundle,
    CircuitConeRequest,
    get_circuit_status,
    load_circuit_bundle,
    open_circuit_db_connection,
    query_circuit_cone,
    search_circuit,
)


@dataclass(frozen=True)
class _CircuitScopeMeta:
    project_id: str
    block_id: str
    version_id: str
    net_ver: str | None
    revision: str | None
    layout: str | None
    report_meta: dict[str, Any] | None = None
    advisor: Any = None


def _resolve_oa_advisor_optional(
    host_db: Any,
    *,
    user_id: str,
    is_sso: bool,
    connection_id: str | None = None,
    model_id: str | None = None,
) -> Any:
    """Resolve an OA-direct `OAAdvisor` if configured; return None cleanly when unconfigured."""
    from oa.sanity_ai_connections import resolve_oa_direct_advisor

    return resolve_oa_direct_advisor(
        host_db,
        user_id=user_id,
        is_sso=is_sso,
        connection_id=connection_id,
        model_id=model_id,
        required=False,
        feature_label="Interactive schematic AI",
    )


def _authorize_scope(
    open_scope: Callable[[], Any],
    *,
    block_id: str,
    version_id: str,
    report_id: str | None = None,
    resolve_advisor: bool = False,
    is_sso: bool = False,
    connection_id: str | None = None,
    model_id: str | None = None,
) -> _CircuitScopeMeta:
    """Authorize version/report scope inside a bounded Sanity DB transaction and release it immediately."""
    with open_scope() as (ws, db, user_id):
        version_row = ws.version(user_id, block_id, version_id)
        report_meta = (
            ws.report(user_id, block_id, version_id, report_id, hydrate_source=False)
            if report_id
            else None
        )
        vp = version_row.get("payload") if isinstance(version_row, dict) and isinstance(version_row.get("payload"), dict) else {}
        project_id = str((report_meta or {}).get("project_id") or vp.get("project_id") or "")
        compact_report = (
            {
                "report_id": report_id,
                "item_id": report_meta.get("item_id"),
                "family": report_meta.get("family"),
                "rule": report_meta.get("rule"),
                "eco": report_meta.get("eco"),
            }
            if report_meta
            else None
        )
        advisor = (
            _resolve_oa_advisor_optional(
                db,
                user_id=user_id,
                is_sso=is_sso,
                connection_id=connection_id,
                model_id=model_id,
            )
            if resolve_advisor
            else None
        )
        return _CircuitScopeMeta(
            project_id=project_id,
            block_id=block_id,
            version_id=version_id,
            net_ver=vp.get("net_ver"),
            revision=vp.get("revision"),
            layout=vp.get("layout"),
            report_meta=compact_report,
            advisor=advisor,
        )


def _load_bundle_unlocked(meta: _CircuitScopeMeta, *, mode_name: str = "") -> CircuitBundle:
    """Load the cached Netlist/SDC CircuitBundle completely OUTSIDE Sanity DB transactions/locks."""
    with open_circuit_db_connection(None) as (conn, schema):
        if conn is None or not schema:
            return CircuitBundle(
                project_id=meta.project_id,
                block_id=meta.block_id,
                version_id=meta.version_id,
                netlist_graph=None,
                netlist_index=None,
                sdc_index=None,
                sdc_pack_index=None,
                available_modes=[],
            )
        return load_circuit_bundle(
            conn,
            schema,
            project_id=meta.project_id,
            block_id=meta.block_id,
            version_id=meta.version_id,
            net_ver=meta.net_ver,
            revision=meta.revision,
            layout=meta.layout,
            mode_name=mode_name,
        )


def register_circuit_routes(
    router_or_app: Any,
    *,
    report_path: str,
    version_path: str | None = None,
    auth_dep: Any,
    open_scope: Callable[..., Any],
    id_type: Any,
    is_sso: bool,
    scope_needs_request: bool = False,
) -> None:
    """Attach decoupled `/circuit/{status,cone,search,ai-analyze}` routes.

    When `scope_needs_request=True`, `open_scope(request, auth)` opens and closes the
    short authorization transaction per call so the Sanity DB lock is NEVER held
    across Circuit DB reads, netlist decoding, cone BFS, or external AI calls.
    """
    derived_version_path = version_path or report_path.rsplit("/reports/", 1)[0]

    def _make_opener(request: Request, auth: Any) -> Callable[[], Any]:
        return (lambda: open_scope(request, auth)) if scope_needs_request else (lambda: open_scope(auth))

    def _handle_status(request: Request, auth: Any, block_id: str, version_id: str, report_id: str | None, mode_name: str):
        meta = _authorize_scope(_make_opener(request, auth), block_id=block_id, version_id=version_id, report_id=report_id)
        bundle = _load_bundle_unlocked(meta, mode_name=mode_name)
        return get_circuit_status(bundle)

    def _handle_cone(request: Request, auth: Any, block_id: str, version_id: str, report_id: str | None, body: CircuitConeRequest):
        meta = _authorize_scope(_make_opener(request, auth), block_id=block_id, version_id=version_id, report_id=report_id)
        bundle = _load_bundle_unlocked(meta, mode_name=body.mode_name)
        req = body
        if not req.gca_rule and meta.report_meta and meta.report_meta.get("rule"):
            req = body.model_copy(update={"gca_rule": str(meta.report_meta["rule"])})
        return query_circuit_cone(bundle, req)

    def _handle_search(
        request: Request,
        auth: Any,
        block_id: str,
        version_id: str,
        report_id: str | None,
        q: str,
        kind: Literal["all", "instance", "net", "port", "sdc"],
        limit: int,
        mode_name: str,
    ):
        meta = _authorize_scope(_make_opener(request, auth), block_id=block_id, version_id=version_id, report_id=report_id)
        bundle = _load_bundle_unlocked(meta, mode_name=mode_name)
        return search_circuit(bundle, q, kind=kind, limit=limit)

    def _handle_ai_analyze(
        request: Request,
        auth: Any,
        block_id: str,
        version_id: str,
        report_id: str | None,
        body: SchematicAiAnalysisInput,
    ):
        meta = _authorize_scope(
            _make_opener(request, auth),
            block_id=block_id,
            version_id=version_id,
            report_id=report_id,
            resolve_advisor=True,
            is_sso=is_sso,
            connection_id=body.connection_id,
            model_id=body.model_id,
        )
        bundle = _load_bundle_unlocked(meta, mode_name=body.mode_name)
        cone_req = CircuitConeRequest(
            target=body.target,
            targets=body.targets,
            group_id=body.group_id,
            gca_rule=body.gca_rule or str((meta.report_meta or {}).get("rule") or ""),
            mode_name=body.mode_name,
            collapse_buffers=body.collapse_buffers,
        )
        cone = query_circuit_cone(bundle, cone_req)
        group_meta = {"group_id": body.group_id} if body.group_id else None
        analysis = analyze_cone_with_ai(
            cone,
            advisor=meta.advisor,
            report_meta=meta.report_meta,
            group_meta=group_meta,
            question=body.question,
        )
        return {"cone": cone, "analysis": analysis}

    # 1. Clean version-scoped routes (primary)
    @router_or_app.get(derived_version_path + "/circuit/status")
    def version_circuit_status(
        block_id: id_type,  # type: ignore[valid-type]
        version_id: id_type,  # type: ignore[valid-type]
        request: Request,
        mode_name: str = Query(default="", max_length=80),
        auth=Depends(auth_dep),
    ):
        return _handle_status(request, auth, block_id, version_id, None, mode_name)

    @router_or_app.post(derived_version_path + "/circuit/cone")
    def version_circuit_cone(
        block_id: id_type,  # type: ignore[valid-type]
        version_id: id_type,  # type: ignore[valid-type]
        body: CircuitConeRequest,
        request: Request,
        auth=Depends(auth_dep),
    ):
        return _handle_cone(request, auth, block_id, version_id, None, body)

    @router_or_app.get(derived_version_path + "/circuit/search")
    def version_circuit_search(
        block_id: id_type,  # type: ignore[valid-type]
        version_id: id_type,  # type: ignore[valid-type]
        request: Request,
        q: str = Query(min_length=1, max_length=200),
        kind: Literal["all", "instance", "net", "port", "sdc"] = Query(default="all"),
        limit: int = Query(default=30, ge=1, le=100),
        mode_name: str = Query(default="", max_length=80),
        auth=Depends(auth_dep),
    ):
        return _handle_search(request, auth, block_id, version_id, None, q, kind, limit, mode_name)

    @router_or_app.post(derived_version_path + "/circuit/ai-analyze")
    def version_circuit_ai_analyze(
        block_id: id_type,  # type: ignore[valid-type]
        version_id: id_type,  # type: ignore[valid-type]
        body: SchematicAiAnalysisInput,
        request: Request,
        auth=Depends(auth_dep),
    ):
        return _handle_ai_analyze(request, auth, block_id, version_id, None, body)

    # 2. Backward-compatible report-scoped aliases (delegating to the exact same unlocked pipeline)
    @router_or_app.get(report_path + "/circuit/status")
    def circuit_status(
        block_id: id_type,  # type: ignore[valid-type]
        version_id: id_type,  # type: ignore[valid-type]
        report_id: id_type,  # type: ignore[valid-type]
        request: Request,
        mode_name: str = Query(default="", max_length=80),
        auth=Depends(auth_dep),
    ):
        return _handle_status(request, auth, block_id, version_id, report_id, mode_name)

    @router_or_app.post(report_path + "/circuit/cone")
    def circuit_cone(
        block_id: id_type,  # type: ignore[valid-type]
        version_id: id_type,  # type: ignore[valid-type]
        report_id: id_type,  # type: ignore[valid-type]
        body: CircuitConeRequest,
        request: Request,
        auth=Depends(auth_dep),
    ):
        return _handle_cone(request, auth, block_id, version_id, report_id, body)

    @router_or_app.get(report_path + "/circuit/search")
    def circuit_search(
        block_id: id_type,  # type: ignore[valid-type]
        version_id: id_type,  # type: ignore[valid-type]
        report_id: id_type,  # type: ignore[valid-type]
        request: Request,
        q: str = Query(min_length=1, max_length=200),
        kind: Literal["all", "instance", "net", "port", "sdc"] = Query(default="all"),
        limit: int = Query(default=30, ge=1, le=100),
        mode_name: str = Query(default="", max_length=80),
        auth=Depends(auth_dep),
    ):
        return _handle_search(request, auth, block_id, version_id, report_id, q, kind, limit, mode_name)

    @router_or_app.post(report_path + "/circuit/ai-analyze")
    def circuit_ai_analyze(
        block_id: id_type,  # type: ignore[valid-type]
        version_id: id_type,  # type: ignore[valid-type]
        report_id: id_type,  # type: ignore[valid-type]
        body: SchematicAiAnalysisInput,
        request: Request,
        auth=Depends(auth_dep),
    ):
        return _handle_ai_analyze(request, auth, block_id, version_id, report_id, body)
