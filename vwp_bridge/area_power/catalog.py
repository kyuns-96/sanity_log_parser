"""Compatibility re-export of shared catalog UUID lookup and registration entrypoints."""
from __future__ import annotations

from common.area_power.catalog import (
    ALLOWED_LAYOUTS,
    BINDING_PREFIX,
    DEFAULT_SOURCE_NAMESPACE,
    VERSION_META_PREFIX,
    VWP_CATALOG_ACTOR,
    _oa_db_configured,
    _resolve_area_only,
    _resolve_with_oa,
    register_version,
    resolve_catalog,
)

__all__ = [
    "ALLOWED_LAYOUTS", "BINDING_PREFIX", "DEFAULT_SOURCE_NAMESPACE", "VERSION_META_PREFIX",
    "VWP_CATALOG_ACTOR", "register_version", "resolve_catalog",
]
