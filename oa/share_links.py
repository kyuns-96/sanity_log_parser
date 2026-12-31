"""RBAC-scoped shareable view snapshot links persisted as immutable WS_CONFIG rows.

Zero-DDL storage: each share link lives in ``WS_CONFIG`` under ``share_link_v1.<token>``.
Creation checks the caller's project/scope access; resolution re-checks the recipient's
live RBAC grants on every request and never returns snapshot state or hidden project
metadata when access is missing.
"""
from __future__ import annotations

from datetime import datetime, timezone
import math
import re
import secrets
from typing import Any
from urllib.parse import parse_qsl, urlencode, urlsplit

from common.sanity_common import ReviewError, canonical_json
from oa.sanity_workspace_core import WorkspaceCoreStore
from oa.sanity_ws_config import verify_ws_config_row

SHARE_LINK_NAMESPACE = "oa-share-link-v1"
SHARE_LINK_PREFIX = "share_link_v1."

ALLOWED_SHARE_PAGES = frozenset({
    "home",
    "versions",
    "workbench",
    "review",
    "area-power",
    "timing",
    "floorplan",
    "admin",
})
BUSINESS_SHARE_PAGES = frozenset({
    "versions",
    "workbench",
    "review",
    "area-power",
    "timing",
    "floorplan",
})
FORBIDDEN_QUERY_KEYS = frozenset({"demo", "flow", "dataset", "share"})

TOKEN_RE = re.compile(r"^[a-f0-9]{12,32}$")
CONTROL_CHAR_RE = re.compile(r"[\x00-\x1f\x7f]")

MAX_HREF_LEN = 2048
MAX_TITLE_LEN = 160
MAX_STATE_BYTES = 192 * 1024
MAX_STATE_DEPTH = 10
MAX_STATE_NODES = 6000
MAX_LIST_LEN = 2000
MAX_DICT_KEYS = 500
MAX_STRING_LEN = 65536


def _fail(code: str, message: str = "Invalid share link request") -> None:
    raise ReviewError(code, message)


def sanitize_share_href(raw: str, page: str) -> str:
    """Ensure share href stays on root '/' with safe, canonical query params."""
    if not isinstance(raw, str):
        _fail("INVALID_REQUEST", "Share href must be a string")
    cleaned = raw.strip()
    if not cleaned or len(cleaned) > MAX_HREF_LEN or CONTROL_CHAR_RE.search(cleaned):
        _fail("INVALID_REQUEST", "Share href is empty or malformed")
    if cleaned.startswith("//"):
        _fail("INVALID_REQUEST", "Protocol-relative href is not allowed")
    parsed = urlsplit(cleaned)
    if parsed.scheme or parsed.netloc or parsed.fragment:
        _fail("INVALID_REQUEST", "Absolute or fragment href is not allowed")
    if parsed.path not in {"/", ""}:
        _fail("INVALID_REQUEST", "Only root dashboard hrefs are allowed")

    pairs: list[tuple[str, str]] = []
    for key, val in parse_qsl(parsed.query, keep_blank_values=False):
        if key in FORBIDDEN_QUERY_KEYS or key == "page":
            continue
        if CONTROL_CHAR_RE.search(key) or CONTROL_CHAR_RE.search(val):
            _fail("INVALID_REQUEST", "Control characters are not allowed in query")
        pairs.append((key, val))
    if page != "home":
        pairs.insert(0, ("page", page))
    if page == "area-power":
        pairs = [(k, v) for k, v in pairs if k != "view"]
    query = urlencode(pairs, doseq=True)
    result = f"/?{query}" if query else "/"
    if len(result) > MAX_HREF_LEN:
        _fail("INVALID_REQUEST", "Share href exceeds maximum length")
    return result


def sanitize_share_title(raw: Any) -> str:
    if raw is None:
        return ""
    if not isinstance(raw, str):
        _fail("INVALID_REQUEST", "Share title must be a string")
    cleaned = CONTROL_CHAR_RE.sub(" ", raw).strip()
    return cleaned[:MAX_TITLE_LEN]


def sanitize_share_state(raw: Any) -> dict[str, Any]:
    """Recursively validate a bounded JSON-safe snapshot payload."""
    if raw is None:
        return {}
    if not isinstance(raw, dict):
        _fail("INVALID_REQUEST", "Share state must be an object")

    nodes = 0

    def walk(value: Any, depth: int) -> Any:
        nonlocal nodes
        nodes += 1
        if nodes > MAX_STATE_NODES:
            _fail("INVALID_REQUEST", "Share state has too many nodes")
        if depth > MAX_STATE_DEPTH:
            _fail("INVALID_REQUEST", "Share state nesting depth exceeded")
        if value is None or isinstance(value, bool):
            return value
        if isinstance(value, int):
            return value
        if isinstance(value, float):
            if not math.isfinite(value):
                _fail("INVALID_REQUEST", "Share state contains non-finite number")
            return value
        if isinstance(value, str):
            if "\x00" in value or len(value) > MAX_STRING_LEN:
                _fail("INVALID_REQUEST", "Share state string is invalid or too long")
            return value
        if isinstance(value, list):
            if len(value) > MAX_LIST_LEN:
                _fail("INVALID_REQUEST", "Share state list is too long")
            return [walk(item, depth + 1) for item in value]
        if isinstance(value, dict):
            if len(value) > MAX_DICT_KEYS:
                _fail("INVALID_REQUEST", "Share state object has too many keys")
            out: dict[str, Any] = {}
            for k, v in value.items():
                if not isinstance(k, str) or not k or len(k) > 128 or CONTROL_CHAR_RE.search(k):
                    _fail("INVALID_REQUEST", "Share state contains invalid key")
                out[k] = walk(v, depth + 1)
            return out
        _fail("INVALID_REQUEST", "Share state contains unsupported value type")

    sanitized = walk(raw, 0)
    encoded = canonical_json(sanitized)
    if len(encoded) > MAX_STATE_BYTES:
        _fail("INVALID_REQUEST", "Share state exceeds maximum byte limit")
    return sanitized


class ShareLinkStore:
    """Create and RBAC-resolve Design Atlas shareable view snapshot links."""

    def __init__(self, catalog) -> None:
        self.catalog = catalog
        self.db = catalog.db
        self.ws_core = WorkspaceCoreStore(catalog.db)

    def create(
        self,
        *,
        page: str,
        href: str,
        project_id: str | None = None,
        block_id: str | None = None,
        version_id: str | None = None,
        title: str = "",
        state: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        if page not in ALLOWED_SHARE_PAGES:
            _fail("INVALID_REQUEST", "Unsupported dashboard page")
        if page == "admin" and not self.catalog.can_manage:
            _fail("FORBIDDEN", "Admin privileges required")
        if (block_id or version_id) and not project_id:
            _fail("INVALID_REQUEST", "Block or version requires a project")
        if version_id and not block_id:
            _fail("INVALID_REQUEST", "Version requires a block")

        if project_id:
            self.catalog.scope(project_id, block_id or None, version_id or None)

        safe_href = sanitize_share_href(href, page)
        href_projects = [v for k, v in parse_qsl(urlsplit(safe_href).query, keep_blank_values=False) if k == "project"]
        if href_projects and (not project_id or any(p != project_id for p in href_projects)):
            _fail("INVALID_REQUEST", "Share href project must match project_id")
        safe_title = sanitize_share_title(title)
        safe_state = sanitize_share_state(state)

        token = ""
        for _ in range(4):
            candidate = secrets.token_hex(8)
            existing = self.db.execute(
                "SELECT 1 FROM {oa} WHERE record_type='WS_CONFIG' AND workspace_key=%s",
                (SHARE_LINK_PREFIX + candidate,),
            ).fetchone()
            if not existing:
                token = candidate
                break
        if not token:
            _fail("REQUEST_CONFLICT", "Unable to allocate unique share token")

        created_at = datetime.now(timezone.utc).isoformat()
        payload = {
            "namespace": SHARE_LINK_NAMESPACE,
            "id": token,
            "page": page,
            "project_id": project_id or None,
            "block_id": block_id or None,
            "version_id": version_id or None,
            "href": safe_href,
            "title": safe_title,
            "state": safe_state,
            "created_by": {
                "user_id": self.catalog.actor.user_id,
                "reviewer": self.catalog.actor.reviewer,
            },
            "created_at": created_at,
        }
        self.ws_core.put("WS_CONFIG", SHARE_LINK_PREFIX + token, payload)
        return {
            "id": token,
            "page": page,
            "href": safe_href,
            "created_at": created_at,
        }

    def resolve(self, share_id: str) -> dict[str, Any]:
        if not isinstance(share_id, str) or TOKEN_RE.fullmatch(share_id) is None:
            _fail("RESOURCE_NOT_FOUND", "Share link not found")
        key = SHARE_LINK_PREFIX + share_id
        row = self.db.execute(
            "SELECT * FROM {oa} WHERE record_type='WS_CONFIG' AND workspace_key=%s",
            (key,),
        ).fetchone()
        if not row:
            _fail("RESOURCE_NOT_FOUND", "Share link not found")
        payload = verify_ws_config_row(row, key, error_code="STATE_CORRUPT")
        if payload.get("namespace") != SHARE_LINK_NAMESPACE or payload.get("id") != share_id:
            _fail("STATE_CORRUPT", "Invalid share link record")

        page = payload.get("page")
        if page not in ALLOWED_SHARE_PAGES:
            _fail("STATE_CORRUPT", "Invalid share link page")
        project_id = payload.get("project_id") or None

        if page == "admin" and not self.catalog.can_manage:
            return {
                "accessible": False,
                "code": "ADMIN_REQUIRED",
                "page": "admin",
            }

        if project_id:
            has_project = False
            try:
                self.catalog.project(project_id)
                has_project = True
            except ReviewError:
                has_project = False
            if not has_project:
                if not self.catalog.local:
                    visible_projects = self.catalog.access.catalog(include_hidden=False).get("projects", [])
                    found = next((p for p in visible_projects if p.get("id") == project_id), None)
                    if found is not None:
                        return {
                            "accessible": False,
                            "code": "PROJECT_ACCESS_REQUIRED",
                            "project_id": project_id,
                            "project_name": found.get("name") or project_id,
                            "page": page,
                        }
                _fail("RESOURCE_NOT_FOUND", "Share link not found")

        if page in BUSINESS_SHARE_PAGES and not self.catalog.local:
            if not self.catalog.access.can_read_business(self.catalog.actor.user_id):
                return {
                    "accessible": False,
                    "code": "BUSINESS_ACCESS_REQUIRED",
                    "page": page,
                }

        return {
            "accessible": True,
            "id": payload["id"],
            "page": page,
            "project_id": project_id,
            "block_id": payload.get("block_id") or None,
            "version_id": payload.get("version_id") or None,
            "href": payload.get("href") or "/",
            "title": payload.get("title") or "",
            "state": payload.get("state") or {},
            "created_by": payload.get("created_by") or {},
            "created_at": payload.get("created_at"),
        }
