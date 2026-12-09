"""Optional Rust (`_floorplan_rs`) native accelerator loader with transparent Python fallback.

Set `DESIGN_ATLAS_DISABLE_RUST=1` to force the pure-Python parallel pipeline.
"""
from __future__ import annotations

import os
from typing import Any

_RS_MOD: Any = None
if os.environ.get("DESIGN_ATLAS_DISABLE_RUST", "").strip().lower() not in ("1", "true", "yes"):
    try:
        from . import _floorplan_rs as _RS_MOD  # type: ignore[attr-defined]
    except Exception:
        _RS_MOD = None


def get_rust_accel() -> Any:
    """Return the loaded `_floorplan_rs` native extension module, or `None` when unavailable."""
    return _RS_MOD
