"""Structured SDC Parser, Compact Binary Pack (`DAFPSDC1` v1), and Constraint Query Index backed by `_floorplan_rs`."""
from __future__ import annotations

from dataclasses import dataclass
from hashlib import sha256
from pathlib import Path
from typing import Any, Literal
import zlib

from pydantic import BaseModel, ConfigDict, Field

from common.floorplan._pack_common import compress_zlib_deterministic
from common.floorplan._rust_accel import require_rust_accel
from .storage_keys import CIRCUIT_FRAME_HEADER_SIZE, pack_circuit_frame, unpack_circuit_frame

SDC_PACK_MAGIC = b"DAFPSDC1"
SDC_PACK_HEADER_SIZE = CIRCUIT_FRAME_HEADER_SIZE
SDC_PACK_FORMAT = "design-atlas.circuit-sdc"
SDC_PACK_FORMAT_VERSION = 1

SDC_ARTIFACT_TYPE_INDEX = 1
SDC_ARTIFACT_TYPE_PART = 2
MAX_SDC_PART_BYTES = 3_400_000


class SdcTargetRef(BaseModel):
    model_config = ConfigDict(extra="forbid")
    kind: Literal["pin", "port", "clock", "cell", "net", "all_inputs", "all_outputs", "all_clocks", "raw"] = "raw"
    pattern: str


class SdcClock(BaseModel):
    model_config = ConfigDict(extra="forbid")
    name: str
    period: float | None = None
    waveform: list[float] = Field(default_factory=list)
    targets: list[SdcTargetRef] = Field(default_factory=list)
    add: bool = False
    line_no: int = 0
    source_file: str = ""


class SdcGeneratedClock(BaseModel):
    model_config = ConfigDict(extra="forbid")
    name: str
    source_pins: list[SdcTargetRef] = Field(default_factory=list)
    master_clock: str = ""
    divide_by: int | None = None
    multiply_by: int | None = None
    invert: bool = False
    combinational: bool = False
    edges: list[int] = Field(default_factory=list)
    targets: list[SdcTargetRef] = Field(default_factory=list)
    add: bool = False
    line_no: int = 0
    source_file: str = ""


class SdcClockGroup(BaseModel):
    model_config = ConfigDict(extra="forbid")
    relation: Literal["asynchronous", "logically_exclusive", "physically_exclusive"] = "asynchronous"
    groups: list[list[str]] = Field(default_factory=list)
    name: str = ""
    line_no: int = 0
    source_file: str = ""


class SdcCaseAnalysis(BaseModel):
    model_config = ConfigDict(extra="forbid")
    value: Literal["0", "1", "rising", "falling"]
    targets: list[SdcTargetRef] = Field(default_factory=list)
    line_no: int = 0
    source_file: str = ""


class SdcDisableTiming(BaseModel):
    model_config = ConfigDict(extra="forbid")
    targets: list[SdcTargetRef] = Field(default_factory=list)
    from_pin: str = ""
    to_pin: str = ""
    line_no: int = 0
    source_file: str = ""


class SdcException(BaseModel):
    model_config = ConfigDict(extra="forbid")
    kind: Literal["false_path", "multicycle_path", "max_delay", "min_delay"]
    value: float | None = None
    setup: bool = False
    hold: bool = False
    start: bool = False
    end: bool = False
    from_targets: list[SdcTargetRef] = Field(default_factory=list)
    through_targets: list[SdcTargetRef] = Field(default_factory=list)
    to_targets: list[SdcTargetRef] = Field(default_factory=list)
    line_no: int = 0
    source_file: str = ""


class SdcIoDelay(BaseModel):
    model_config = ConfigDict(extra="forbid")
    direction: Literal["input", "output"]
    clock: str = ""
    value: float | None = None
    is_min: bool = False
    is_max: bool = False
    targets: list[SdcTargetRef] = Field(default_factory=list)
    line_no: int = 0
    source_file: str = ""


class SdcMiscConstraint(BaseModel):
    model_config = ConfigDict(extra="forbid")
    command: str
    summary: str
    targets: list[SdcTargetRef] = Field(default_factory=list)
    line_no: int = 0
    source_file: str = ""


class SdcData(BaseModel):
    model_config = ConfigDict(extra="forbid")
    clocks: list[SdcClock] = Field(default_factory=list)
    generated_clocks: list[SdcGeneratedClock] = Field(default_factory=list)
    clock_groups: list[SdcClockGroup] = Field(default_factory=list)
    case_analyses: list[SdcCaseAnalysis] = Field(default_factory=list)
    disable_timings: list[SdcDisableTiming] = Field(default_factory=list)
    exceptions: list[SdcException] = Field(default_factory=list)
    io_delays: list[SdcIoDelay] = Field(default_factory=list)
    misc: list[SdcMiscConstraint] = Field(default_factory=list)


class SdcPackSummary(BaseModel):
    model_config = ConfigDict(extra="forbid")
    mode_name: str = ""
    clock_count: int = 0
    generated_clock_count: int = 0
    clock_group_count: int = 0
    case_analysis_count: int = 0
    disable_timing_count: int = 0
    exception_count: int = 0
    io_delay_count: int = 0
    misc_count: int = 0
    clock_names: list[str] = Field(default_factory=list)


class SdcPackPartRef(BaseModel):
    model_config = ConfigDict(extra="forbid")
    part_no: int = Field(ge=0)
    sha256: str = Field(pattern=r"^[0-9a-f]{64}$")
    byte_length: int = Field(ge=1, le=3_670_016)
    raw_byte_length: int = Field(ge=1)


class SdcPackIndex(BaseModel):
    model_config = ConfigDict(extra="forbid")
    format: Literal["design-atlas.circuit-sdc"] = SDC_PACK_FORMAT
    format_version: Literal[1] = SDC_PACK_FORMAT_VERSION
    pack_id: str = Field(min_length=1, max_length=128)
    design_stage: str = ""
    source_label: str = ""
    summary: SdcPackSummary
    parts: list[SdcPackPartRef]


def pack_sdc_frame(artifact_type: int, body: bytes) -> bytes:
    return pack_circuit_frame(SDC_PACK_MAGIC, SDC_PACK_FORMAT_VERSION, artifact_type, body)


def unpack_sdc_frame(raw: bytes) -> tuple[int, int, bytes]:
    return unpack_circuit_frame(
        raw,
        expected_magic=SDC_PACK_MAGIC,
        expected_version=SDC_PACK_FORMAT_VERSION,
        label="SDC",
    )


def parse_sdc_text(
    text: str,
    *,
    source_file: str = "constraints.sdc",
    base_dir: Path | None = None,
) -> SdcData:
    rs_mod = require_rust_accel()
    raw_json = rs_mod.parse_sdc_text_rs(
        text,
        source_file,
        str(base_dir) if base_dir is not None else None,
    )
    return SdcData.model_validate_json(raw_json)


def parse_sdc_files(paths: list[str | Path]) -> SdcData:
    path_list = [Path(p) for p in paths]
    if not path_list:
        return SdcData()
    for p in path_list:
        if not p.is_file():
            raise FileNotFoundError(str(p))
    rs_mod = require_rust_accel()
    raw_json = rs_mod.parse_sdc_files_rs([str(p) for p in path_list])
    return SdcData.model_validate_json(raw_json)


def build_sdc_pack(
    sdc: SdcData,
    *,
    pack_id: str,
    design_stage: str = "",
    mode_name: str = "",
    source_label: str = "",
) -> tuple[bytes, list[bytes], SdcPackIndex]:
    raw_json = sdc.model_dump_json().encode("utf-8")
    part_refs: list[SdcPackPartRef] = []
    part_frames: list[bytes] = []

    comp = compress_zlib_deterministic(raw_json, 6)
    if len(comp) + SDC_PACK_HEADER_SIZE <= MAX_SDC_PART_BYTES:
        frame = pack_sdc_frame(SDC_ARTIFACT_TYPE_PART, comp)
        part_refs.append(
            SdcPackPartRef(
                part_no=0,
                sha256=sha256(frame).hexdigest(),
                byte_length=len(frame),
                raw_byte_length=len(raw_json),
            )
        )
        part_frames.append(frame)
    else:
        slice_size = 6_000_000
        off = 0
        pno = 0
        while off < len(raw_json):
            piece = raw_json[off : off + slice_size]
            c = compress_zlib_deterministic(piece, 6)
            frame = pack_sdc_frame(SDC_ARTIFACT_TYPE_PART, c)
            part_refs.append(
                SdcPackPartRef(
                    part_no=pno,
                    sha256=sha256(frame).hexdigest(),
                    byte_length=len(frame),
                    raw_byte_length=len(piece),
                )
            )
            part_frames.append(frame)
            off += len(piece)
            pno += 1

    clk_names = [c.name for c in sdc.clocks] + [gc.name for gc in sdc.generated_clocks]
    summary = SdcPackSummary(
        mode_name=mode_name,
        clock_count=len(sdc.clocks),
        generated_clock_count=len(sdc.generated_clocks),
        clock_group_count=len(sdc.clock_groups),
        case_analysis_count=len(sdc.case_analyses),
        disable_timing_count=len(sdc.disable_timings),
        exception_count=len(sdc.exceptions),
        io_delay_count=len(sdc.io_delays),
        misc_count=len(sdc.misc),
        clock_names=clk_names[:50],
    )
    index = SdcPackIndex(
        pack_id=pack_id,
        design_stage=design_stage,
        source_label=source_label,
        summary=summary,
        parts=part_refs,
    )
    index_frame = pack_sdc_frame(SDC_ARTIFACT_TYPE_INDEX, compress_zlib_deterministic(index.model_dump_json().encode("utf-8"), 6))
    return index_frame, part_frames, index


def decode_sdc_index(index_frame: bytes) -> SdcPackIndex:
    _, atype, body = unpack_sdc_frame(index_frame)
    if atype != SDC_ARTIFACT_TYPE_INDEX:
        raise ValueError("Expected DAFPSDC1 index artifact frame.")
    return SdcPackIndex.model_validate_json(zlib.decompress(body))


def decode_sdc_data(index_frame: bytes, load_part: Any) -> tuple[SdcPackIndex, SdcData]:
    index = decode_sdc_index(index_frame)
    pieces: list[bytes] = []
    for pref in sorted(index.parts, key=lambda p: p.part_no):
        frame = load_part(pref)
        if sha256(frame).hexdigest() != pref.sha256:
            raise ValueError(f"Checksum mismatch for SDC part {pref.part_no}.")
        _, atype, body = unpack_sdc_frame(frame)
        if atype != SDC_ARTIFACT_TYPE_PART:
            raise ValueError(f"SDC part {pref.part_no} is not a DAFPSDC1 part frame.")
        pieces.append(zlib.decompress(body))
    return index, SdcData.model_validate_json(b"".join(pieces))


@dataclass(frozen=True)
class MatchedSdcBadge:
    kind: Literal["clock", "generated_clock", "case_analysis", "disable_timing", "exception", "io_delay"]
    label: str
    detail: str
    value: str = ""
    line_ref: str = ""


class SdcIndex:
    """Fast query wrapper over `SdcData` backed by `RsSdcIndex` (`_floorplan_rs`)."""

    def __init__(self, data: SdcData) -> None:
        self.data = data
        self._clocks_by_name: dict[str, SdcClock] = {c.name: c for c in data.clocks}
        self._gen_clocks_by_name: dict[str, SdcGeneratedClock] = {g.name: g for g in data.generated_clocks}
        rs_mod = require_rust_accel()
        self._rs = rs_mod.RsSdcIndex(
            [(c.name, c.period, c.line_no, c.source_file, [t.pattern for t in c.targets]) for c in data.clocks],
            [
                (g.name, g.master_clock, g.divide_by, g.multiply_by, g.line_no, g.source_file, [t.pattern for t in g.targets])
                for g in data.generated_clocks
            ],
            [(ca.value, ca.line_no, ca.source_file, [t.pattern for t in ca.targets]) for ca in data.case_analyses],
            [(dt.from_pin, dt.to_pin, dt.line_no, dt.source_file, [t.pattern for t in dt.targets]) for dt in data.disable_timings],
            [(iod.direction, iod.clock, iod.value, iod.line_no, iod.source_file, [t.pattern for t in iod.targets]) for iod in data.io_delays],
            [
                (
                    ex.kind,
                    [(r.kind, r.pattern) for r in (ex.from_targets + ex.through_targets + ex.to_targets)],
                    [t.pattern for t in ex.from_targets],
                    [t.pattern for t in ex.to_targets],
                    ex.line_no,
                    ex.source_file,
                )
                for ex in data.exceptions
            ],
            [cg.groups for cg in data.clock_groups],
        )

    def case_value_for(self, target_name: str) -> tuple[int | None, SdcCaseAnalysis | None]:
        """Return `(0|1|None, SdcCaseAnalysis)` if `set_case_analysis` matches `target_name`."""
        idx = self._rs.case_index_for(target_name)
        if idx is None:
            return None, None
        ca = self.data.case_analyses[idx]
        if ca.value == "0":
            return 0, ca
        if ca.value == "1":
            return 1, ca
        return None, ca

    def clocks_defined_on(self, target_name: str) -> list[SdcClock]:
        return [self.data.clocks[i] for i in self._rs.clock_indices_for(target_name)]

    def generated_clocks_defined_on(self, target_name: str) -> list[SdcGeneratedClock]:
        return [self.data.generated_clocks[i] for i in self._rs.gen_clock_indices_for(target_name)]

    def disable_timings_on(self, inst_name: str, pin_name: str | None = None) -> list[SdcDisableTiming]:
        return [self.data.disable_timings[i] for i in self._rs.disable_indices_for(inst_name, pin_name)]

    def exceptions_touching(self, candidates: list[str], clock_names: list[str] | None = None) -> list[SdcException]:
        return [
            self.data.exceptions[i]
            for i in self._rs.exception_indices_touching(candidates, clock_names)
        ]

    def clock_groups_for(self, clock_names: set[str]) -> list[SdcClockGroup]:
        if not clock_names:
            return []
        return [
            self.data.clock_groups[i]
            for i in self._rs.clock_group_indices_for(list(clock_names))
        ]

    def badges_for_object(self, name: str, *, is_port: bool = False) -> list[MatchedSdcBadge]:
        badges: list[MatchedSdcBadge] = []
        for clk in self.clocks_defined_on(name):
            pstr = f"{clk.period:g}ns" if clk.period is not None else "?"
            badges.append(
                MatchedSdcBadge(
                    kind="clock",
                    label=f"CLK {clk.name} ({pstr})",
                    detail=f"create_clock -name {clk.name} -period {pstr}",
                    value=clk.name,
                    line_ref=f"{clk.source_file}:{clk.line_no}" if clk.line_no else "",
                )
            )
        for gclk in self.generated_clocks_defined_on(name):
            ratio = f"/{gclk.divide_by}" if gclk.divide_by else (f"*{gclk.multiply_by}" if gclk.multiply_by else "")
            badges.append(
                MatchedSdcBadge(
                    kind="generated_clock",
                    label=f"GEN {gclk.name}{ratio}",
                    detail=f"create_generated_clock -name {gclk.name} (master={gclk.master_clock or '?'}{ratio})",
                    value=gclk.name,
                    line_ref=f"{gclk.source_file}:{gclk.line_no}" if gclk.line_no else "",
                )
            )
        _, ca = self.case_value_for(name)
        if ca is not None:
            badges.append(
                MatchedSdcBadge(
                    kind="case_analysis",
                    label=f"CASE={ca.value}",
                    detail=f"set_case_analysis {ca.value} on {name}",
                    value=ca.value,
                    line_ref=f"{ca.source_file}:{ca.line_no}" if ca.line_no else "",
                )
            )
        for dt in self.disable_timings_on(name):
            arc = f"{dt.from_pin}->{dt.to_pin}" if dt.from_pin or dt.to_pin else "cell"
            badges.append(
                MatchedSdcBadge(
                    kind="disable_timing",
                    label=f"DISABLE ({arc})",
                    detail=f"set_disable_timing {arc} on {name}",
                    value=arc,
                    line_ref=f"{dt.source_file}:{dt.line_no}" if dt.line_no else "",
                )
            )
        if is_port:
            for i in self._rs.io_delay_indices_for(name):
                iod = self.data.io_delays[i]
                vstr = f"{iod.value:g}ns" if iod.value is not None else "?"
                badges.append(
                    MatchedSdcBadge(
                        kind="io_delay",
                        label=f"{iod.direction.upper()}_DLY {vstr} ({iod.clock or '?'})",
                        detail=f"set_{iod.direction}_delay {vstr} -clock {iod.clock or '?'}",
                        value=vstr,
                        line_ref=f"{iod.source_file}:{iod.line_no}" if iod.line_no else "",
                    )
                )
        return badges

    def search(self, query: str, *, limit: int = 30) -> list[dict[str, Any]]:
        return self._rs.search_rs(query, limit)
