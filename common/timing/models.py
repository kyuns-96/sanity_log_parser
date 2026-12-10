"""Canonical Pydantic contracts for Timing / STA QoR, Endpoints, Path Traces, and Target Specs.

Zero-DDL storage contracts:
- Tier 1 QoR summary & target specs live in `di_area_power_tracking_record` (`tm_summary`, `tm_spec`).
- Tier 2/3 binary packs (`DATIM1`) live in `di_design_artifact` (`artifact_kind='timing_map'`).
"""
from __future__ import annotations

from typing import Any, Literal
from pydantic import BaseModel, ConfigDict, Field, field_validator


CheckType = Literal[
    "setup",
    "hold",
    "recovery",
    "removal",
    "drv_tran",
    "drv_cap",
    "drv_fanout",
    "mpw",
    "clock_gating",
]

ALLOWED_CHECK_TYPES: tuple[str, ...] = (
    "setup",
    "hold",
    "recovery",
    "removal",
    "drv_tran",
    "drv_cap",
    "drv_fanout",
    "mpw",
    "clock_gating",
)

SLACK_HISTOGRAM_LABELS: tuple[str, ...] = (
    "0..-10ps",
    "-10..-25ps",
    "-25..-50ps",
    "-50..-100ps",
    "-100..-250ps",
    "<-250ps",
)


class _StrictModel(BaseModel):
    model_config = ConfigDict(extra="forbid")


class TimingPathGroupQor(_StrictModel):
    """Aggregated QoR metrics for one (scenario, check_type, path_group) slice."""

    scenario: str = Field(min_length=1, max_length=200)
    mode: str | None = Field(default=None, max_length=100)
    corner: str | None = Field(default=None, max_length=160)
    check_type: CheckType = "setup"
    path_group: str = Field(default="ALL", min_length=1, max_length=160)
    clock_name: str | None = Field(default=None, max_length=160)
    target_period_ps: float | None = Field(default=None, gt=0)
    wns_ps: float = 0.0
    tns_ps: float = 0.0
    nvp: int = Field(default=0, ge=0)
    total_endpoints: int | None = Field(default=None, ge=0)
    histogram: list[int] | None = Field(default=None, min_length=6, max_length=6)

    @field_validator("wns_ps", "tns_ps")
    @classmethod
    def _finite_ps(cls, v: float) -> float:
        import math
        if not math.isfinite(v):
            raise ValueError("Timing metric must be finite.")
        return round(float(v), 3)


class TimingDrvSummary(_StrictModel):
    """Design Rule Violation summary per scenario (max_tran / max_cap / max_fanout / mpw)."""

    scenario: str = Field(min_length=1, max_length=200)
    max_tran_worst_ps: float | None = None
    max_tran_tns_ps: float | None = None
    max_tran_count: int = Field(default=0, ge=0)
    max_cap_worst_ff: float | None = None
    max_cap_count: int = Field(default=0, ge=0)
    max_fanout_worst: int | None = None
    max_fanout_count: int = Field(default=0, ge=0)
    mpw_worst_ps: float | None = None
    mpw_count: int = Field(default=0, ge=0)


class TimingEndpointRow(_StrictModel):
    """One violating (or top-N) timing endpoint summary row for Tier 2 `DATIM1` packing."""

    scenario: str = Field(min_length=1, max_length=200)
    check_type: CheckType = "setup"
    path_group: str = Field(default="reg2reg", min_length=1, max_length=160)
    startpoint: str = Field(min_length=1, max_length=1024)
    endpoint: str = Field(min_length=1, max_length=1024)
    launch_clock: str = Field(default="", max_length=160)
    capture_clock: str = Field(default="", max_length=160)
    slack_ps: float
    arrival_ps: float = 0.0
    required_ps: float = 0.0
    cell_delay_ps: float = 0.0
    net_delay_ps: float = 0.0
    skew_ps: float = 0.0
    uncertainty_ps: float = 0.0
    crpr_ps: float = 0.0
    logic_depth: int = Field(default=0, ge=0, le=65535)


class TimingPathStage(_StrictModel):
    """One pin/stage hop inside a Tier 3 detailed Top-N path trace."""

    pin: str = Field(min_length=1, max_length=1024)
    cell_ref: str = Field(default="", max_length=200)
    cell_delay_ps: float = 0.0
    net_delay_ps: float = 0.0
    arrival_ps: float = 0.0
    tran_ps: float = Field(default=0.0, ge=0.0)
    cap_ff: float = Field(default=0.0, ge=0.0)
    fanout: int = Field(default=0, ge=0, le=65535)
    is_clock_path: bool = False
    is_rising: bool = True
    x_um: float | None = None
    y_um: float | None = None


class TimingPathTrace(_StrictModel):
    """Detailed pin-by-pin trace for one critical path, optionally linked to an endpoint row index."""

    endpoint_index: int = Field(default=0, ge=0)
    stages: list[TimingPathStage] = Field(min_length=1, max_length=4096)


class TimingSpecInput(_StrictModel):
    """Block/project target timing spec (stored as `tm_spec` in `di_area_power_tracking_record`)."""

    target_freq_mhz: float | None = Field(default=None, gt=0)
    target_period_ps: float | None = Field(default=None, gt=0)
    setup_wns_limit_ps: float = Field(default=0.0)
    setup_tns_limit_ps: float = Field(default=0.0)
    setup_nvp_limit: int = Field(default=0, ge=0)
    hold_wns_limit_ps: float = Field(default=0.0)
    hold_tns_limit_ps: float = Field(default=0.0)
    hold_nvp_limit: int = Field(default=0, ge=0)
    max_tran_limit_count: int = Field(default=0, ge=0)
    max_cap_limit_count: int = Field(default=0, ge=0)
    max_fanout_limit_count: int = Field(default=0, ge=0)
    mpw_limit_count: int = Field(default=0, ge=0)
    notes: str = Field(default="", max_length=1000)


class TimingIngestSummaryPayload(_StrictModel):
    """Tier 1 QoR summary payload submitted via VWP CLI or Web API."""

    tool_name: str = Field(default="primetime", min_length=1, max_length=100)
    tool_version: str | None = Field(default=None, max_length=100)
    time_unit: Literal["ps", "ns"] = "ps"
    qor_rows: list[TimingPathGroupQor] = Field(default_factory=list, max_length=20000)
    drv_rows: list[TimingDrvSummary] = Field(default_factory=list, max_length=2000)
    metadata: dict[str, Any] = Field(default_factory=dict)
