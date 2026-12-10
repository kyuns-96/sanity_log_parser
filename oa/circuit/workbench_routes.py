"""Shared FastAPI route handlers for Workbench Circuit Schematic & AI Analysis.

Mounted on both:
- Production SSO workbench (`/api/workbench/blocks/{block_id}/versions/{version_id}/reports/{report_id}/circuit/...`)
- Local/dev workspace (`/workspace/api/blocks/{block_id}/versions/{version_id}/reports/{report_id}/circuit/...`)
"""
from __future__ import annotations

from contextlib import nullcontext
from typing import Any, Callable, Literal

from fastapi import Depends, Query

from common.sanity_common import ReviewError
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


def _load_scoped_bundle(
    ws: Any,
    host_db: Any,
    user_id: str,
    block_id: str,
    version_id: str,
    report_id: str,
    *,
    mode_name: str = "",
) -> tuple[CircuitBundle, dict[str, Any]]:
    """Authorize report scope and load the cached Netlist/SDC CircuitBundle for this version."""
    version_row = ws.version(user_id, block_id, version_id)
    report_meta = ws.report(user_id, block_id, version_id, report_id, hydrate_source=False)
    vp = version_row.get("payload") if isinstance(version_row, dict) and isinstance(version_row.get("payload"), dict) else {}
    project_id = str(report_meta.get("project_id") or vp.get("project_id") or "")
    net_ver = vp.get("net_ver")
    revision = vp.get("revision")
    layout = vp.get("layout")

    with open_circuit_db_connection(host_db) as (conn, schema):
        if conn is None or not schema:
            bundle = CircuitBundle(
                project_id=project_id,
                block_id=block_id,
                version_id=version_id,
                netlist_graph=None,
                netlist_index=None,
                sdc_index=None,
                sdc_pack_index=None,
                available_modes=[],
            )
        else:
            bundle = load_circuit_bundle(
                conn,
                schema,
                project_id=project_id,
                block_id=block_id,
                version_id=version_id,
                net_ver=net_ver,
                revision=revision,
                layout=layout,
                mode_name=mode_name,
            )
    return bundle, report_meta


def _resolve_oa_advisor_optional(
    host_db: Any,
    *,
    user_id: str,
    is_sso: bool,
    connection_id: str | None = None,
    model_id: str | None = None,
) -> Any:
    """Resolve an OA-direct `OAAdvisor` if configured; return None cleanly when unconfigured."""
    try:
        from oa.sanity_ai_connections import ConnectionStore, is_vwp

        store = ConnectionStore(host_db)
        if connection_id:
            if not is_sso:
                raise ReviewError("AI_AUTHENTICATED_REQUEST_REQUIRED", "SSO authentication is required for managed AI connections")
            value = store.get(connection_id)
            if is_vwp(value["config"]):
                raise ReviewError("AI_OA_CONNECTION_REQUIRED", "Interactive schematic AI requires an OA direct connection")
            store.authorize_user(connection_id, user_id)
            advisor = store.advisor(connection_id, model_id)
            token, _ = store.tokens(value).get_token(user_id)
            return advisor.with_user_token(token)

        if is_sso:
            oa_conns = [c for c in store.user_connections(user_id, include_disabled=False) if c.get("execution_site") != "vwp"]
            ready = next((c for c in oa_conns if c.get("credential_ready")), None)
            if ready is not None:
                cid = ready["id"]
                value = store.get(cid)
                chosen = model_id if (model_id and model_id in ready["models"]) else ready["model"]
                advisor = store.advisor(cid, chosen)
                token, _ = store.tokens(value).get_token(user_id)
                return advisor.with_user_token(token)

        default_adv = store.default_advisor(model_id)
        if default_adv is None:
            return None
        if default_adv.settings.token_source == "user":
            if not is_sso:
                return None
            from oa.sanity_ai_tokens import UserTokenStore

            token, _ = UserTokenStore(host_db, store.settings).get_token(user_id)
            return default_adv.with_user_token(token)
        return default_adv
    except ReviewError as exc:
        if connection_id:
            raise
        if exc.code in ("AI_NOT_CONFIGURED", "AI_USER_TOKEN_REQUIRED", "AI_TOKEN_STORE_NOT_CONFIGURED"):
            return None
        return None
    except Exception:
        return None


def register_circuit_routes(
    router_or_app: Any,
    *,
    report_path: str,
    auth_dep: Any,
    open_scope: Callable[[Any], Any],
    id_type: Any,
    is_sso: bool,
) -> None:
    """Attach `/circuit/status`, `/circuit/cone`, `/circuit/search`, `/circuit/ai-analyze` routes.

    `open_scope(auth_obj)` returns a context manager yielding `(ws, db, user_id)` so DB scopes stay
    bounded and exit cleanly BEFORE remote AI HTTP calls execute.
    """

    @router_or_app.get(report_path + "/circuit/status")
    def circuit_status(
        block_id: id_type,  # type: ignore[valid-type]
        version_id: id_type,  # type: ignore[valid-type]
        report_id: id_type,  # type: ignore[valid-type]
        mode_name: str = Query(default="", max_length=80),
        auth=Depends(auth_dep),
    ):
        with open_scope(auth) as (ws, db, user_id):
            bundle, _ = _load_scoped_bundle(
                ws, db, user_id, block_id, version_id, report_id, mode_name=mode_name
            )
            return get_circuit_status(bundle)

    @router_or_app.post(report_path + "/circuit/cone")
    def circuit_cone(
        block_id: id_type,  # type: ignore[valid-type]
        version_id: id_type,  # type: ignore[valid-type]
        report_id: id_type,  # type: ignore[valid-type]
        body: CircuitConeRequest,
        auth=Depends(auth_dep),
    ):
        with open_scope(auth) as (ws, db, user_id):
            bundle, report_meta = _load_scoped_bundle(
                ws, db, user_id, block_id, version_id, report_id, mode_name=body.mode_name
            )
            req = body
            if not req.gca_rule and report_meta.get("rule"):
                req = body.model_copy(update={"gca_rule": str(report_meta["rule"])})
            return query_circuit_cone(bundle, req)

    @router_or_app.get(report_path + "/circuit/search")
    def circuit_search(
        block_id: id_type,  # type: ignore[valid-type]
        version_id: id_type,  # type: ignore[valid-type]
        report_id: id_type,  # type: ignore[valid-type]
        q: str = Query(min_length=1, max_length=200),
        kind: Literal["all", "instance", "net", "port", "sdc"] = Query(default="all"),
        limit: int = Query(default=30, ge=1, le=100),
        mode_name: str = Query(default="", max_length=80),
        auth=Depends(auth_dep),
    ):
        with open_scope(auth) as (ws, db, user_id):
            bundle, _ = _load_scoped_bundle(
                ws, db, user_id, block_id, version_id, report_id, mode_name=mode_name
            )
            return search_circuit(bundle, q, kind=kind, limit=limit)

    @router_or_app.post(report_path + "/circuit/ai-analyze")
    def circuit_ai_analyze(
        block_id: id_type,  # type: ignore[valid-type]
        version_id: id_type,  # type: ignore[valid-type]
        report_id: id_type,  # type: ignore[valid-type]
        body: SchematicAiAnalysisInput,
        auth=Depends(auth_dep),
    ):
        # Resolve DB-backed cone and credential-bound OA advisor inside short DB scope
        with open_scope(auth) as (ws, db, user_id):
            bundle, report_meta = _load_scoped_bundle(
                ws, db, user_id, block_id, version_id, report_id, mode_name=body.mode_name
            )
            cone_req = CircuitConeRequest(
                target=body.target,
                targets=body.targets,
                group_id=body.group_id,
                gca_rule=body.gca_rule or str(report_meta.get("rule") or ""),
                mode_name=body.mode_name,
                collapse_buffers=body.collapse_buffers,
            )
            cone = query_circuit_cone(bundle, cone_req)
            advisor = _resolve_oa_advisor_optional(
                db,
                user_id=user_id,
                is_sso=is_sso,
                connection_id=body.connection_id,
                model_id=body.model_id,
            )

        # External AI inference runs OUTSIDE the workspace DB gate/transaction
        compact_report = {
            "report_id": report_id,
            "item_id": report_meta.get("item_id"),
            "family": report_meta.get("family"),
            "rule": report_meta.get("rule"),
            "eco": report_meta.get("eco"),
        }
        group_meta = {"group_id": body.group_id} if body.group_id else None
        analysis = analyze_cone_with_ai(
            cone,
            advisor=advisor,
            report_meta=compact_report,
            group_meta=group_meta,
            question=body.question,
        )
        return {"cone": cone, "analysis": analysis}
