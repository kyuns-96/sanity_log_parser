"""Rust (`_floorplan_rs`) native accelerator loader.

`require_rust_accel()` is mandatory across `common.floorplan` and `common.circuit` compute/codec paths;
`get_rust_accel()` remains available for optional pure-stdlib callers.
"""
from __future__ import annotations

import os
from typing import Any

from common.area_power.errors import DomainError

_RS_MOD: Any = None
if os.environ.get("DESIGN_ATLAS_DISABLE_RUST", "").strip().lower() not in ("1", "true", "yes"):
    try:
        from . import _floorplan_rs as _RS_MOD  # type: ignore[attr-defined]
    except Exception:
        _RS_MOD = None


def get_rust_accel() -> Any:
    """Return the loaded `_floorplan_rs` native extension module, or `None` when unavailable."""
    return _RS_MOD


def require_rust_accel() -> Any:
    """Return the loaded `_floorplan_rs` module or raise a 503 `DomainError` when unavailable."""
    if _RS_MOD is None:
        raise DomainError(
            "Rust floorplan acceleration module (_floorplan_rs) is unavailable.",
            code="rust_accel_unavailable",
            status_code=503,
        )
    return _RS_MOD
