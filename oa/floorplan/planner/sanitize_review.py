"""Strict O(1) dict-dispatched schema sanitizer for Floorplan Review actions (`_sanitize_action`)."""
from __future__ import annotations

from typing import Any

from .catalog import ALLOWED_ACTION_TYPES
from .lenient_json import _clean_str
from .sanitize_action_edit import EDIT_ACTION_HANDLERS, _MACRO_KIND_MAP  # noqa: F401
from .sanitize_action_view import (  # noqa: F401
    ActionHandler,
    VIEW_ACTION_HANDLERS,
    _SPATIAL_SIDE_MAP,
    _sanitize_generic_fields,
)
from .weak_normalizer import _normalize_weak_action_dict

_ACTION_HANDLERS: dict[str, ActionHandler] = {
    **VIEW_ACTION_HANDLERS,
    **EDIT_ACTION_HANDLERS,
}
assert len(_ACTION_HANDLERS) == len(VIEW_ACTION_HANDLERS) + len(EDIT_ACTION_HANDLERS), (
    "Duplicate action handler keys between VIEW_ACTION_HANDLERS and EDIT_ACTION_HANDLERS"
)


def _sanitize_action(raw: Any) -> dict[str, Any] | None:
    """Validate and normalize a single Review action against the strict Floorplan allowlist."""
    norm = _normalize_weak_action_dict(raw, "review")
    if norm is None:
        return None
    action_type = _clean_str(norm.get("type"), 64)
    if not action_type or action_type not in ALLOWED_ACTION_TYPES:
        return None
    handler = _ACTION_HANDLERS.get(action_type)
    if handler is not None:
        return handler(norm)
    return _sanitize_generic_fields(norm)
