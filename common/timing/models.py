"""Canonical Pydantic contracts for Timing / STA QoR, Signoff Summary Matrix, Endpoints, Path Traces, and Target Specs.

Zero-DDL storage contracts:
- Tier 1 QoR summary, 9-category Signoff Matrix (`Total` + `Total(uniq)`), & target specs live in
  `di_area_power_tracking_record` (`tm_summary`, `tm_spec`).
- Tier 2/3 binary packs (`DATIM1`/`DATIM2`) live in `di_design_artifact` (`artifact_kind='timing_map'`).
"""
from __future__ import annotations

import math
from typing import Literal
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
    "setup_io",
    "setup_r2r",
    "hold_io",
    "hold_r2r",
    "clk_mttv",
    "data_mttv",
    "max_cap",
    "cpc",
    "gnoise",
    "min_pulse",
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
    "setup_io",
    "setup_r2r",
    "hold_io",
    "hold_r2r",
    "clk_mttv",
    "data_mttv",
    "max_cap",
    "cpc",
    "gnoise",
    "min_pulse",
)

SignoffCategoryKey = Literal[
    "setup_io",
    "setup_r2r",
    "hold_io",
    "hold_r2r",
    "clk_mttv",
    "data_mttv",
    "max_cap",
    "cpc",
    "gnoise",
    "min_pulse",
]

SIGNOFF_CATEGORY_KEYS: tuple[SignoffCategoryKey, ...] = (
    "setup_io",
    "setup_r2r",
    "hold_io",
    "hold_r2r",
    "clk_mttv",
    "data_mttv",
    "max_cap",
    "cpc",
    "gnoise",
    "min_pulse",
)

SIGNOFF_CATEGORY_LABELS: dict[str, str] = {
    "setup_io": "setup(io)",
    "setup_r2r": "setup(r2r)",
    "hold_io": "hold(io)",
    "hold_r2r": "hold(r2r)",
    "clk_mttv": "clk_mttv",
    "data_mttv": "data_mttv",
    "max_cap": "max_cap",
    "cpc": "cpc",
    "gnoise": "gnoise",
    "min_pulse": "min_pulse",
}

SIGNOFF_CATEGORY_DEFAULT_UNITS: dict[str, str] = {
    "setup_io": "ps",
    "setup_r2r": "ps",
    "hold_io": "ps",
    "hold_r2r": "ps",
    "clk_mttv": "ps",
    "data_mttv": "ps",
    "max_cap": "fF",
    "cpc": "ps",
    "gnoise": "mV",
    "min_pulse": "ps",
}

SLACK_HISTOGRAM_LABELS: tuple[str, ...] = (
    "0..-0.01ns",
    "-0.01..-0.025ns",
    "-0.025..-0.05ns",
    "-0.05..-0.1ns",
    "-0.1..-0.25ns",
    "<-0.25ns",
)


class _StrictModel(BaseModel):
    model_config = ConfigDict(extra="forbid")


class SignoffCellMetric(_StrictModel):
    """WNS / TNS / NVP triplet for one signoff category cell."""

    wns: float | None = None
    tns: float | None = None
    nvp: int | None = Field(default=None, ge=0)

    @field_validator("wns", "tns")
    @classmethod
    def _finite_opt(cls, v: float | None) -> float | None:
        if v is None:
            return None
        if not math.isfinite(v):
            raise ValueError("Signoff timing metric must be finite.")
        return round(float(v), 3)


class SignoffRow(_StrictModel):
    """One (mode, corner) scenario row in the 9-category STA Signoff Summary Matrix."""

    scenario: str = Field(min_length=1, max_length=200)
    mode: str = Field(min_length=1, max_length=100)
    corner: str = Field(min_length=1, max_length=160)
    pvt: str | None = Field(default=None, max_length=160)
    rc: str | None = Field(default=None, max_length=100)
    metrics: dict[SignoffCategoryKey, SignoffCellMetric] = Field(default_factory=dict)


class SignoffSummaryTable(_StrictModel):
    """Complete Overall STA Signoff Table: Mode x Corner rows + Total + Total(uniq)."""

    rows: list[SignoffRow] = Field(default_factory=list, max_length=5000)
    total: dict[SignoffCategoryKey, SignoffCellMetric] = Field(default_factory=dict)
    total_uniq: dict[SignoffCategoryKey, SignoffCellMetric] = Field(default_factory=dict)
    uniq_source: Literal["explicit", "computed_endpoints", "unavailable"] = "unavailable"
    units: dict[SignoffCategoryKey, str] = Field(default_factory=dict)


class TimingViolatorPoint(_StrictModel):
    """Lightweight per-endpoint/pin violation record used to compute exact cross-scenario Total(uniq)."""

    scenario: str = Field(min_length=1, max_length=200)
    category: SignoffCategoryKey
    endpoint: str = Field(min_length=1, max_length=1024)
    slack: float

    @field_validator("slack")
    @classmethod
    def _finite_slack(cls, v: float) -> float:
        if not math.isfinite(v):
            raise ValueError("Violator slack must be finite.")
        return round(float(v), 3)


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
    is_capture_clock: bool = False
    is_common_point: bool = False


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
