"""Per-user project focus and project/block favorite preferences stored in immutable WS_CONFIG rows.

Uses revisioned append-only WS_CONFIG keys (no DB DDL changes, no UPDATE/DELETE privileges).
Each user's record is isolated by a SHA-256 hash of actor.user_id and verified against the
stored user_id field on read. Unauthorized, hidden, or deleted project IDs are filtered out
on read and rejected with RESOURCE_NOT_FOUND on write.
"""
from __future__ import annotations

from datetime import datetime, timezone
import hashlib
from typing import Any, Iterable

from common.sanity_clustering import check
from common.sanity_common import ReviewError
from common.sanity_db import lock_key
from oa.sanity_ws_config import read_latest_revisioned_ws_config, write_revisioned_ws_config

NAMESPACE = "atlas-user-project-prefs-v1"
PREFIX = "atlas.upref1."
MAX_FAVORITE_PROJECTS = 200
MAX_FAVORITE_BLOCKS = 200


def _normalize_ids(
    favorite_project_ids: Iterable[str],
    default_project_id: str | None,
    *,
    allowed_project_ids: set[str] | None = None,
) -> tuple[list[str], str | None]:
    deduped: list[str] = []
    seen: set[str] = set()
    for pid in favorite_project_ids:
        if not isinstance(pid, str) or not pid or pid in seen:
            continue
        if allowed_project_ids is not None and pid not in allowed_project_ids:
            continue
        seen.add(pid)
        deduped.append(pid)

    resolved_default = default_project_id if (isinstance(default_project_id, str) and default_project_id) else None
    if resolved_default is not None and allowed_project_ids is not None and resolved_default not in allowed_project_ids:
        resolved_default = None
    if resolved_default is not None and resolved_default not in seen:
        deduped.append(resolved_default)
    return deduped, resolved_default


def _normalize_blocks(
    favorite_blocks: Iterable[Any],
    *,
    allowed_project_ids: set[str] | None = None,
) -> list[dict[str, str]]:
    deduped: list[dict[str, str]] = []
    seen: set[tuple[str, str]] = set()
    for item in favorite_blocks:
        pid, bid = item["project_id"], item["block_id"]
        if (pid, bid) in seen or (allowed_project_ids is not None and pid not in allowed_project_ids):
            continue
        seen.add((pid, bid))
        deduped.append({"project_id": pid, "block_id": bid})
    return deduped


class UserProjectPreferencesStore:
    def __init__(self, db):
        self.db = db

    @staticmethod
    def _prefix(user_id: str) -> str:
        check(isinstance(user_id, str) and 1 <= len(user_id) <= 200, "UNAUTHORIZED")
        return PREFIX + hashlib.sha256(user_id.encode("utf-8")).hexdigest()[:48] + "."

    def _latest(self, user_id: str) -> tuple[dict[str, Any] | None, dict[str, Any] | None]:
        row, value = read_latest_revisioned_ws_config(
            self.db,
            self._prefix(user_id),
            error_code="STATE_CORRUPT",
        )
        if row is None or value is None:
            return None, None
        favs = value.get("favorite_project_ids")
        default_pid = value.get("default_project_id")
        blocks = value.get("favorite_blocks", [])
        valid = (
            isinstance(value, dict)
            and value.get("namespace") == NAMESPACE
            and value.get("user_id") == user_id
            and type(value.get("revision")) is int
            and isinstance(favs, list)
            and all(isinstance(item, str) and bool(item) for item in favs)
            and (default_pid is None or (isinstance(default_pid, str) and bool(default_pid)))
            and isinstance(blocks, list)
            and all(
                isinstance(item, dict)
                and all(isinstance(item.get(key), str) and item[key] for key in ("project_id", "block_id"))
                for item in blocks
            )
        )
        check(valid, "STATE_CORRUPT", "Invalid user project preferences record")
        return row, value

    def get(self, user_id: str, *, allowed_project_ids: set[str] | None = None) -> dict[str, Any]:
        row, value = self._latest(user_id)
        if row is None or value is None:
            return {
                "favorite_project_ids": [],
                "default_project_id": None,
                "favorite_blocks": [],
                "revision": 0,
                "updated_at": None,
            }
        favs, default_pid = _normalize_ids(
            value["favorite_project_ids"],
            value.get("default_project_id"),
            allowed_project_ids=allowed_project_ids,
        )
        updated_at = value.get("updated_at")
        if not isinstance(updated_at, str) and row.get("created_at") is not None:
            updated_at = row["created_at"].isoformat()
        return {
            "favorite_project_ids": favs,
            "default_project_id": default_pid,
            "favorite_blocks": _normalize_blocks(value.get("favorite_blocks", []), allowed_project_ids=allowed_project_ids),
            "revision": int(value["revision"]),
            "updated_at": updated_at if isinstance(updated_at, str) else None,
        }

    def save(
        self,
        user_id: str,
        *,
        favorite_project_ids: list[str],
        default_project_id: str | None,
        allowed_project_ids: set[str],
        favorite_blocks: list[dict[str, str]] | None = None,
    ) -> dict[str, Any]:
        """``favorite_blocks=None`` keeps the stored block favorites."""
        prefix = self._prefix(user_id)
        deduped, resolved_default = _normalize_ids(favorite_project_ids, default_project_id)
        if len(deduped) > MAX_FAVORITE_PROJECTS:
            raise ReviewError("INVALID_REQUEST", f"At most {MAX_FAVORITE_PROJECTS} favorite projects are supported")
        blocks = None if favorite_blocks is None else _normalize_blocks(favorite_blocks)
        if blocks is not None and len(blocks) > MAX_FAVORITE_BLOCKS:
            raise ReviewError("INVALID_REQUEST", f"At most {MAX_FAVORITE_BLOCKS} favorite blocks are supported")
        for pid in [*deduped, *(item["project_id"] for item in blocks or ())]:
            if pid not in allowed_project_ids:
                raise ReviewError("RESOURCE_NOT_FOUND", "Project is not available for this account")

        self.db.execute("SELECT pg_advisory_xact_lock(%s)", (lock_key("atlas-user-prefs:" + user_id),))
        row, value = self._latest(user_id)
        cur_rev = int(value["revision"]) if value is not None else 0
        cur_blocks = _normalize_blocks(
            value.get("favorite_blocks", []) if value is not None else [],
            allowed_project_ids=allowed_project_ids,
        )
        if blocks is None:
            blocks = cur_blocks
        if value is not None:
            cur_favs, cur_default = _normalize_ids(
                value["favorite_project_ids"],
                value.get("default_project_id"),
                allowed_project_ids=allowed_project_ids,
            )
            if cur_favs == deduped and cur_default == resolved_default and cur_blocks == blocks:
                updated_at = value.get("updated_at")
                if not isinstance(updated_at, str) and row is not None and row.get("created_at") is not None:
                    updated_at = row["created_at"].isoformat()
                return {
                    "favorite_project_ids": cur_favs,
                    "default_project_id": cur_default,
                    "favorite_blocks": cur_blocks,
                    "revision": cur_rev,
                    "updated_at": updated_at if isinstance(updated_at, str) else None,
                }

        next_rev = cur_rev + 1
        updated_at = datetime.now(timezone.utc).isoformat()
        payload = {
            "namespace": NAMESPACE,
            "user_id": user_id,
            "revision": next_rev,
            "favorite_project_ids": deduped,
            "default_project_id": resolved_default,
            "favorite_blocks": blocks,
            "updated_at": updated_at,
        }
        write_revisioned_ws_config(self.db, prefix, next_rev, payload)
        return {
            "favorite_project_ids": deduped,
            "default_project_id": resolved_default,
            "favorite_blocks": blocks,
            "revision": next_rev,
            "updated_at": updated_at,
        }
