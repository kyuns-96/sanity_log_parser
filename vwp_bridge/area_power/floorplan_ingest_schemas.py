"""Pydantic schemas, constants, and feature-flag helpers for VWP-bridge Floorplan ingestion."""
from __future__ import annotations

import os
from typing import Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from common.area_power.jsonutil import digest
from common.floorplan import (
    CELL_NAME_PACK_FORMAT_VERSION,
    CELL_PACK_FORMAT_VERSION,
    CTS_PACK_FORMAT_VERSION,
    FloorplanScene,
    NET_ROUTE_MAX_OVERLAY_DEPTH,
    NET_ROUTE_PACK_FORMAT_VERSION,
    PIN_PACK_FORMAT_VERSION,
    PMK_PACK_FORMAT_VERSION,
    ROUTING_PACK_FORMAT_VERSION,
    SCAN_PACK_FORMAT_VERSION,
)
from common.floorplan.cas_delta_codec import CAS_REVERSE_DELTA_DEFAULT_STRIDE

ALLOWED_ARTIFACT_KINDS = (
    "floorplan",
    "placement",
    "congestion",
    "clock_tree",
    "routing",
    "power_map",
    "ir_drop",
    "timing_map",
    "density_map",
    "drc_map",
    "screenshot",
    "other",
)
ALLOWED_MIMES = ("image/svg+xml", "image/png", "image/webp", "image/jpeg", "application/pdf")
MAX_ARTIFACT_BYTES = 16 * 1024 * 1024


def _env_flag_enabled(env_name: str) -> bool:
    raw = os.environ.get(env_name, "1").strip().lower()
    return raw not in ("0", "false", "off", "no", "disabled")


def _version_record_dedupe_key(area_project_id: UUID, area_block_id: UUID, area_version_id: UUID) -> bytes:
    return digest(["fp_ver_scope", str(area_project_id), str(area_block_id), str(area_version_id)])


class _VersionScopeBase(BaseModel):
    model_config = ConfigDict(extra="forbid")
    project: str = Field(min_length=1, max_length=200)
    block: str = Field(min_length=1, max_length=200)
    version: str | None = Field(default=None, max_length=200)
    net_ver: str | None = Field(default=None, max_length=1000)
    revision: str | None = Field(default=None, max_length=1000)
    layout: Literal["PRE", "POST"] | None = None
    eco_num: str | None = Field(default=None, max_length=100)
    source_namespace: str | None = Field(default=None, max_length=1000)
    tool_name: str | None = Field(default=None, max_length=64)

    @field_validator("tool_name")
    @classmethod
    def _clean_tool(cls, value: str | None) -> str | None:
        if value is None:
            return None
        cleaned = value.strip()
        if not cleaned:
            return None
        if any(ord(ch) < 32 or ord(ch) == 127 for ch in cleaned):
            raise ValueError("tool_name must contain only printable characters.")
        return cleaned

    @model_validator(mode="after")
    def _validate_version_selector(self) -> "_VersionScopeBase":
        if not (self.version and self.version.strip()) and not (self.net_ver and self.net_ver.strip()):
            raise ValueError("Provide --net-ver (with --revision and --eco-num) or --version to identify the target catalog version.")
        return self


class FloorplanIngestInput(_VersionScopeBase):
    scope_kind: Literal["top", "subblock"] = "subblock"
    title: str = Field(default="", max_length=240)
    register_version: bool = False
    previous_version: str | None = Field(default=None, max_length=200)
    previous_net_ver: str | None = Field(default=None, max_length=1000)
    previous_revision: str | None = Field(default=None, max_length=1000)
    previous_layout: Literal["PRE", "POST"] | None = None
    previous_eco_num: str | None = Field(default=None, max_length=100)
    previous_source_namespace: str | None = Field(default=None, max_length=1000)
    scene: FloorplanScene

    @model_validator(mode="after")
    def _validate_registration_fields(self) -> "FloorplanIngestInput":
        has_prev = any(
            v is not None
            for v in (
                self.previous_version,
                self.previous_net_ver,
                self.previous_revision,
                self.previous_layout,
                self.previous_eco_num,
                self.previous_source_namespace,
            )
        )
        if self.register_version:
            if self.version:
                raise ValueError("Version registration uses net_ver, revision, and eco_num, not version.")
            if not (self.net_ver and self.net_ver.strip()) or not (self.revision and self.revision.strip()) or not (self.eco_num and self.eco_num.strip()):
                raise ValueError("register_version requires net_ver, revision, and eco_num.")
        elif has_prev:
            raise ValueError("previous_* lineage fields require register_version=True.")
        return self


class FloorplanAttachmentInput(_VersionScopeBase):
    artifact_kind: str = Field(default="screenshot")
    view_name: str = Field(min_length=1, max_length=120)
    mime_type: str = Field(default="image/png")
    title: str = Field(default="", max_length=240)
    caption: str = Field(default="", max_length=1000)


class _StandardPackInputBase(_VersionScopeBase):
    pack_id: str = Field(min_length=1, max_length=80)
    artifact_type: Literal["part", "index"]
    part_no: int | None = Field(default=None, ge=0, le=65_535)
    part_count: int = Field(ge=0, le=65_535)
    sha256: str = Field(pattern="^[0-9a-f]{64}$")
    rev_chain_len: int = Field(default=0, ge=0, le=64)


class FloorplanCellPackInput(_StandardPackInputBase):
    format_version: Literal[1, 2, 3] = CELL_PACK_FORMAT_VERSION


def is_cell_pack_enabled() -> bool:
    return _env_flag_enabled("FLOORPLAN_CELL_PACK")


class FloorplanCellNamePackInput(_StandardPackInputBase):
    format_version: Literal[1] = CELL_NAME_PACK_FORMAT_VERSION


def is_cell_name_pack_enabled() -> bool:
    return _env_flag_enabled("FLOORPLAN_CELL_NAME_PACK")


class FloorplanPinPackInput(_StandardPackInputBase):
    format_version: Literal[1] = PIN_PACK_FORMAT_VERSION


def is_pin_pack_enabled() -> bool:
    return _env_flag_enabled("FLOORPLAN_PIN_PACK")


class FloorplanPmkPackInput(_StandardPackInputBase):
    format_version: Literal[1] = PMK_PACK_FORMAT_VERSION


def is_pmk_pack_enabled() -> bool:
    return _env_flag_enabled("FLOORPLAN_PMK_PACK")


class FloorplanCtsPackInput(_StandardPackInputBase):
    format_version: Literal[1] = CTS_PACK_FORMAT_VERSION


def is_cts_pack_enabled() -> bool:
    return _env_flag_enabled("FLOORPLAN_CTS_PACK")


class FloorplanRoutingPackInput(_StandardPackInputBase):
    format_version: Literal[1, 2] = ROUTING_PACK_FORMAT_VERSION


def is_routing_pack_enabled() -> bool:
    return _env_flag_enabled("FLOORPLAN_ROUTING_PACK")


class FloorplanScanPackInput(_StandardPackInputBase):
    format_version: Literal[1] = SCAN_PACK_FORMAT_VERSION


def is_scan_pack_enabled() -> bool:
    return _env_flag_enabled("FLOORPLAN_SCAN_PACK")


_FloorplanCasPackFamily = Literal[
    "net_route",
    "cell_pack",
    "cell_name_pack",
    "pin_pack",
    "pmk_pack",
    "cts_pack",
    "routing_pack",
    "scan_pack",
]


class FloorplanCasMissingInput(_VersionScopeBase):
    pack_family: _FloorplanCasPackFamily = "net_route"
    sha256s: list[str] = Field(default_factory=list, max_length=100_000)
    want_reverse_plan: bool = False
    checkpoint_stride: int = Field(default=CAS_REVERSE_DELTA_DEFAULT_STRIDE, ge=2, le=32)
    part_sketches: dict[str, list[str]] | None = None
    part_sizes: dict[str, int] | None = None
    want_index_plan: bool = False
    index_sha256: str | None = Field(default=None, pattern="^[0-9a-f]{64}$")
    want_net_route_seed: bool = False


class FloorplanCasBatchInput(_VersionScopeBase):
    pack_family: _FloorplanCasPackFamily = "net_route"
    skip_server_delta: bool = False
    part_sketches: dict[str, list[str]] | None = None
    part_chain_lens: dict[str, int] | None = None


class FloorplanNetRoutePackInput(_VersionScopeBase):
    pack_id: str = Field(min_length=1, max_length=80)
    chunk_count: int = Field(ge=0, le=100_000)
    sha256: str = Field(pattern="^[0-9a-f]{64}$")
    format_version: Literal[1] = NET_ROUTE_PACK_FORMAT_VERSION
    digest_shas: list[str] = Field(default_factory=list, max_length=64)
    rev_chain_len: int = Field(default=0, ge=0, le=64)


class FloorplanNetRouteAnchorsInput(_VersionScopeBase):
    includes_clock_nets: bool = False
    max_depth: int = Field(default=NET_ROUTE_MAX_OVERLAY_DEPTH, ge=1, le=8)


class FloorplanCasFetchInput(_VersionScopeBase):
    pack_family: _FloorplanCasPackFamily = "net_route"
    purpose: Literal["digest", "reverse_delta"] = "digest"
    sha256s: list[str] = Field(default_factory=list, max_length=128)
    artifact_ids: list[str] = Field(default_factory=list, max_length=16)


class FloorplanCasReverseDeltaInput(_VersionScopeBase):
    pack_family: _FloorplanCasPackFamily = "net_route"
    freeze_shas: list[str] = Field(default_factory=list, max_length=4096)
    index_links: list[dict[str, str]] = Field(default_factory=list, max_length=16)
    freeze_index_ids: list[str] = Field(default_factory=list, max_length=16)


def is_net_route_pack_enabled() -> bool:
    return _env_flag_enabled("FLOORPLAN_NET_ROUTE_PACK")
