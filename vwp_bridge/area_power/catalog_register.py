"""Compatibility re-export of shared catalog version registration helpers."""
from __future__ import annotations

from common.area_power.catalog_register import (
    VWP_CATALOG_ACTOR,
    _infer_source_namespace,
    _oa_db_configured,
    _register_version_area_only,
    _register_version_with_oa,
    register_version,
)

__all__ = ["VWP_CATALOG_ACTOR", "register_version"]
