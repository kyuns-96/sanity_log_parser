"""Structured SDC Parser, Compact Binary Pack (`DAFPSDC1` v1), and Constraint Query Index.

Supports flat (`write_sdc -nosplit`) and common Tcl-based SDC files:
- Line continuations (`\\`), `#` comments, basic `set` variable substitution, bounded `foreach`
  unrolling, and optional safe `source` inclusion within the SDC root directory.
- Parses clocks, generated clocks, clock groups, case analysis, disable timing, timing
  exceptions (`false_path`, `multicycle_path`, `max_delay`, `min_delay`), I/O delays,
  clock uncertainty, and DRC limits while preserving exact source line citations.
- Stores compressed binary frames (`DAFPSDC1`, <= 3.5 MiB per artifact) for Zero-DDL
  persistence in `di_design_artifact` (`artifact_kind='other'`).
"""
from __future__ import annotations

from dataclasses import dataclass
import fnmatch
import gzip
from hashlib import sha256
from pathlib import Path
import re
from typing import Any, Literal
import zlib

from pydantic import BaseModel, ConfigDict, Field

from common.floorplan._pack_common import compress_zlib_deterministic
from common.floorplan._rust_accel import get_rust_accel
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


def _tokenize_tcl_command(cmd: str) -> list[str]:
    """Tokenize a single Tcl/SDC command preserving `{...}`, `[...]`, and `"..."` groups."""
    tokens: list[str] = []
    buf: list[str] = []
    i = 0
    n = len(cmd)
    while i < n:
        ch = cmd[i]
        if ch.isspace():
            if buf:
                tokens.append("".join(buf))
                buf = []
            i += 1
            continue
        if ch == "{":
            depth = 1
            start = i + 1
            i += 1
            while i < n and depth > 0:
                if cmd[i] == "\\" and i + 1 < n:
                    i += 2
                    continue
                if cmd[i] == "{":
                    depth += 1
                elif cmd[i] == "}":
                    depth -= 1
                i += 1
            tokens.append("{" + cmd[start : i - 1] + "}")
            continue
        if ch == "[":
            depth = 1
            start = i
            i += 1
            while i < n and depth > 0:
                if cmd[i] == "\\" and i + 1 < n:
                    i += 2
                    continue
                if cmd[i] == "[":
                    depth += 1
                elif cmd[i] == "]":
                    depth -= 1
                i += 1
            buf.append(cmd[start:i])
            continue
        if ch == '"':
            i += 1
            start = i
            while i < n and cmd[i] != '"':
                if cmd[i] == "\\" and i + 1 < n:
                    i += 2
                    continue
                i += 1
            buf.append(cmd[start:i])
            i += 1
            continue
        if ch == "\\" and i + 1 < n:
            buf.append(cmd[i + 1])
            i += 2
            continue
        buf.append(ch)
        i += 1
    if buf:
        tokens.append("".join(buf))
    return tokens


def _strip_braces(tok: str) -> str:
    s = tok.strip()
    if len(s) >= 2 and s[0] == "{" and s[-1] == "}":
        return s[1:-1].strip()
    return s


def _substitute_vars(text: str, env: dict[str, str]) -> str:
    if "$" not in text or not env:
        return text

    def repl(match: re.Match[str]) -> str:
        name = match.group(1) or match.group(2)
        return env.get(name, match.group(0))

    return re.sub(r"\$\{([A-Za-z0-9_]+)\}|\$([A-Za-z0-9_]+)", repl, text)


_QUERY_CMD_MAP: dict[str, Literal["pin", "port", "clock", "cell", "net", "all_inputs", "all_outputs", "all_clocks"]] = {
    "get_pins": "pin",
    "get_pin": "pin",
    "get_ports": "port",
    "get_port": "port",
    "get_clocks": "clock",
    "get_clock": "clock",
    "get_cells": "cell",
    "get_cell": "cell",
    "get_nets": "net",
    "get_net": "net",
    "all_inputs": "all_inputs",
    "all_outputs": "all_outputs",
    "all_clocks": "all_clocks",
}


def _parse_targets(token: str) -> list[SdcTargetRef]:
    raw = _strip_braces(token).strip()
    if not raw:
        return []
    # Handle multiple bracketed expressions like "[get_pins a] [get_pins b]" or list "{a b}"
    if "[" in raw:
        refs: list[SdcTargetRef] = []
        pos = 0
        n = len(raw)
        while pos < n:
            lb = raw.find("[", pos)
            if lb == -1:
                break
            depth = 1
            cur = lb + 1
            while cur < n and depth > 0:
                if raw[cur] == "[":
                    depth += 1
                elif raw[cur] == "]":
                    depth -= 1
                cur += 1
            inner = raw[lb + 1 : cur - 1].strip()
            pos = cur
            sub_toks = _tokenize_tcl_command(inner)
            if not sub_toks:
                continue
            qcmd = sub_toks[0].lower()
            if qcmd in ("list", "add_to_collection", "append_to_collection", "remove_from_collection"):
                for arg in sub_toks[1:]:
                    refs.extend(_parse_targets(arg))
                continue
            kind = _QUERY_CMD_MAP.get(qcmd)
            if kind in ("all_inputs", "all_outputs", "all_clocks"):
                refs.append(SdcTargetRef(kind=kind, pattern=f"[{qcmd}]"))
                continue
            if kind is not None:
                # Extract non-flag positional arguments (skipping -hier, -quiet, -filter <expr>, etc.)
                i = 1
                pats: list[str] = []
                while i < len(sub_toks):
                    t = sub_toks[i]
                    if t in ("-filter", "-of_objects", "-of", "-regexp"):
                        i += 2 if t != "-regexp" else 1
                        continue
                    if t.startswith("-"):
                        i += 1
                        continue
                    unwrapped = _strip_braces(t)
                    for item in unwrapped.split():
                        if item:
                            pats.append(item)
                    i += 1
                if pats:
                    for p in pats:
                        refs.append(SdcTargetRef(kind=kind, pattern=p))
                else:
                    refs.append(SdcTargetRef(kind=kind, pattern="*"))
            else:
                refs.append(SdcTargetRef(kind="raw", pattern=inner))
        if refs:
            return refs
    # Plain whitespace-separated target names
    out: list[SdcTargetRef] = []
    for item in raw.split():
        cleaned = item.strip("'\"")
        if cleaned:
            out.append(SdcTargetRef(kind="raw", pattern=cleaned))
    return out


def _safe_float(val: str) -> float | None:
    try:
        return float(_strip_braces(val))
    except ValueError:
        return None


def _safe_int(val: str) -> int | None:
    try:
        return int(float(_strip_braces(val)))
    except ValueError:
        return None


def _collect_logical_commands(text: str) -> list[tuple[int, str]]:
    """Join `\\` continuations and split statements while preserving start line numbers."""
    lines = text.splitlines()
    logical: list[tuple[int, str]] = []
    buf: list[str] = []
    start_line = 0
    brace_depth = 0
    bracket_depth = 0

    for lineno, raw_line in enumerate(lines, start=1):
        stripped = raw_line.strip()
        if not buf:
            if not stripped or stripped.startswith("#"):
                continue
            start_line = lineno
        if raw_line.rstrip().endswith("\\"):
            part = raw_line.rstrip()[:-1]
            buf.append(part)
            continue
        buf.append(raw_line)
        joined = " ".join(p.strip() for p in buf)
        # Check open braces/brackets (for foreach blocks)
        brace_depth = joined.count("{") - joined.count("}")
        bracket_depth = joined.count("[") - joined.count("]")
        if brace_depth > 0 or bracket_depth > 0:
            continue
        # Split top-level semicolons
        cur: list[str] = []
        bd = 0
        kd = 0
        for ch in joined:
            if ch == "{":
                bd += 1
            elif ch == "}":
                bd = max(0, bd - 1)
            elif ch == "[":
                kd += 1
            elif ch == "]":
                kd = max(0, kd - 1)
            elif ch == ";" and bd == 0 and kd == 0:
                piece = "".join(cur).strip()
                if piece and not piece.startswith("#"):
                    logical.append((start_line, piece))
                cur = []
                continue
            cur.append(ch)
        tail = "".join(cur).strip()
        if tail and not tail.startswith("#"):
            logical.append((start_line, tail))
        buf = []
    if buf:
        tail = " ".join(p.strip() for p in buf).strip()
        if tail and not tail.startswith("#"):
            logical.append((start_line, tail))
    return logical


def parse_sdc_text(
    text: str,
    *,
    source_file: str = "constraints.sdc",
    base_dir: Path | None = None,
    _env: dict[str, str] | None = None,
    _depth: int = 0,
) -> SdcData:
    if _env is None and _depth == 0:
        rs_mod = get_rust_accel()
        if rs_mod is not None and hasattr(rs_mod, "parse_sdc_text_rs"):
            raw_json = rs_mod.parse_sdc_text_rs(
                text,
                source_file,
                str(base_dir) if base_dir is not None else None,
            )
            return SdcData.model_validate_json(raw_json)
    data = SdcData()
    env = dict(_env or {})
    if _depth > 8:
        return data

    def process_commands(cmds: list[tuple[int, str]], cur_file: str, cur_env: dict[str, str]) -> None:
        for line_no, raw_cmd in cmds:
            tokens = _tokenize_tcl_command(raw_cmd)
            if not tokens:
                continue
            cmd = tokens[0]
            if cmd == "set" and len(tokens) >= 3:
                var_name = _strip_braces(tokens[1])
                var_val = _substitute_vars(_strip_braces(tokens[2]), cur_env)
                cur_env[var_name] = var_val
                continue
            if cmd == "foreach" and len(tokens) >= 4:
                var_name = _strip_braces(tokens[1])
                items = _strip_braces(_substitute_vars(tokens[2], cur_env)).split()
                body = _strip_braces(tokens[3])
                sub_cmds = _collect_logical_commands(body)
                for item in items[:256]:
                    loop_env = dict(cur_env)
                    loop_env[var_name] = item
                    process_commands(sub_cmds, cur_file, loop_env)
                continue
            if cmd == "source" and base_dir is not None and len(tokens) >= 2:
                rel = _strip_braces(_substitute_vars(tokens[-1], cur_env))
                cand = (base_dir / rel).resolve()
                try:
                    cand.relative_to(base_dir.resolve())
                except ValueError:
                    continue
                if cand.is_file():
                    sub_txt = cand.read_text(encoding="utf-8", errors="replace")
                    sub = parse_sdc_text(sub_txt, source_file=cand.name, base_dir=base_dir, _env=cur_env, _depth=_depth + 1)
                    data.clocks.extend(sub.clocks)
                    data.generated_clocks.extend(sub.generated_clocks)
                    data.clock_groups.extend(sub.clock_groups)
                    data.case_analyses.extend(sub.case_analyses)
                    data.disable_timings.extend(sub.disable_timings)
                    data.exceptions.extend(sub.exceptions)
                    data.io_delays.extend(sub.io_delays)
                    data.misc.extend(sub.misc)
                continue

            sub_cmd = _substitute_vars(raw_cmd, cur_env)
            toks = _tokenize_tcl_command(sub_cmd)
            if not toks:
                continue
            name = toks[0]

            if name == "create_clock":
                clk_name = ""
                period: float | None = None
                waveform: list[float] = []
                add = False
                targets: list[SdcTargetRef] = []
                i = 1
                while i < len(toks):
                    t = toks[i]
                    if t == "-name" and i + 1 < len(toks):
                        clk_name = _strip_braces(toks[i + 1])
                        i += 2
                    elif t == "-period" and i + 1 < len(toks):
                        period = _safe_float(toks[i + 1])
                        i += 2
                    elif t == "-waveform" and i + 1 < len(toks):
                        waveform = [v for v in (_safe_float(x) for x in _strip_braces(toks[i + 1]).split()) if v is not None]
                        i += 2
                    elif t == "-add":
                        add = True
                        i += 1
                    elif t.startswith("-"):
                        i += 1
                    else:
                        targets.extend(_parse_targets(t))
                        i += 1
                if not clk_name and targets:
                    clk_name = targets[0].pattern
                if clk_name:
                    data.clocks.append(
                        SdcClock(
                            name=clk_name,
                            period=period,
                            waveform=waveform,
                            targets=targets,
                            add=add,
                            line_no=line_no,
                            source_file=cur_file,
                        )
                    )

            elif name == "create_generated_clock":
                clk_name = ""
                master_clock = ""
                source_pins: list[SdcTargetRef] = []
                divide_by: int | None = None
                multiply_by: int | None = None
                invert = False
                combinational = False
                add = False
                edges: list[int] = []
                targets: list[SdcTargetRef] = []
                i = 1
                while i < len(toks):
                    t = toks[i]
                    if t == "-name" and i + 1 < len(toks):
                        clk_name = _strip_braces(toks[i + 1])
                        i += 2
                    elif t == "-source" and i + 1 < len(toks):
                        source_pins.extend(_parse_targets(toks[i + 1]))
                        i += 2
                    elif t == "-master_clock" and i + 1 < len(toks):
                        mrefs = _parse_targets(toks[i + 1])
                        master_clock = mrefs[0].pattern if mrefs else _strip_braces(toks[i + 1])
                        i += 2
                    elif t == "-divide_by" and i + 1 < len(toks):
                        divide_by = _safe_int(toks[i + 1])
                        i += 2
                    elif t == "-multiply_by" and i + 1 < len(toks):
                        multiply_by = _safe_int(toks[i + 1])
                        i += 2
                    elif t == "-edges" and i + 1 < len(toks):
                        edges = [v for v in (_safe_int(x) for x in _strip_braces(toks[i + 1]).split()) if v is not None]
                        i += 2
                    elif t == "-invert":
                        invert = True
                        i += 1
                    elif t == "-combinational":
                        combinational = True
                        i += 1
                    elif t == "-add":
                        add = True
                        i += 1
                    elif t in ("-edge_shift", "-duty_cycle"):
                        i += 2
                    elif t.startswith("-"):
                        i += 1
                    else:
                        targets.extend(_parse_targets(t))
                        i += 1
                if not clk_name and targets:
                    clk_name = targets[0].pattern
                if clk_name:
                    data.generated_clocks.append(
                        SdcGeneratedClock(
                            name=clk_name,
                            source_pins=source_pins,
                            master_clock=master_clock,
                            divide_by=divide_by,
                            multiply_by=multiply_by,
                            invert=invert,
                            combinational=combinational,
                            edges=edges,
                            targets=targets,
                            add=add,
                            line_no=line_no,
                            source_file=cur_file,
                        )
                    )

            elif name == "set_clock_groups":
                relation: Literal["asynchronous", "logically_exclusive", "physically_exclusive"] = "asynchronous"
                groups: list[list[str]] = []
                grp_name = ""
                i = 1
                while i < len(toks):
                    t = toks[i]
                    if t == "-asynchronous":
                        relation = "asynchronous"
                        i += 1
                    elif t == "-logically_exclusive":
                        relation = "logically_exclusive"
                        i += 1
                    elif t == "-physically_exclusive":
                        relation = "physically_exclusive"
                        i += 1
                    elif t == "-name" and i + 1 < len(toks):
                        grp_name = _strip_braces(toks[i + 1])
                        i += 2
                    elif t == "-group" and i + 1 < len(toks):
                        refs = _parse_targets(toks[i + 1])
                        groups.append([r.pattern for r in refs])
                        i += 2
                    else:
                        i += 1
                if groups:
                    data.clock_groups.append(
                        SdcClockGroup(relation=relation, groups=groups, name=grp_name, line_no=line_no, source_file=cur_file)
                    )

            elif name == "set_case_analysis" and len(toks) >= 3:
                raw_val = _strip_braces(toks[1]).lower()
                val_map: dict[str, Literal["0", "1", "rising", "falling"]] = {
                    "0": "0",
                    "zero": "0",
                    "1": "1",
                    "one": "1",
                    "rising": "rising",
                    "falling": "falling",
                }
                norm_val = val_map.get(raw_val)
                if norm_val is not None:
                    targets: list[SdcTargetRef] = []
                    for arg in toks[2:]:
                        if not arg.startswith("-"):
                            targets.extend(_parse_targets(arg))
                    if targets:
                        data.case_analyses.append(
                            SdcCaseAnalysis(value=norm_val, targets=targets, line_no=line_no, source_file=cur_file)
                        )

            elif name == "set_disable_timing":
                from_pin = ""
                to_pin = ""
                targets = []
                i = 1
                while i < len(toks):
                    t = toks[i]
                    if t == "-from" and i + 1 < len(toks):
                        from_pin = _strip_braces(toks[i + 1])
                        i += 2
                    elif t == "-to" and i + 1 < len(toks):
                        to_pin = _strip_braces(toks[i + 1])
                        i += 2
                    elif t.startswith("-"):
                        i += 1
                    else:
                        targets.extend(_parse_targets(t))
                        i += 1
                if targets:
                    data.disable_timings.append(
                        SdcDisableTiming(
                            targets=targets, from_pin=from_pin, to_pin=to_pin, line_no=line_no, source_file=cur_file
                        )
                    )

            elif name in ("set_false_path", "set_multicycle_path", "set_max_delay", "set_min_delay"):
                kind_map: dict[str, Literal["false_path", "multicycle_path", "max_delay", "min_delay"]] = {
                    "set_false_path": "false_path",
                    "set_multicycle_path": "multicycle_path",
                    "set_max_delay": "max_delay",
                    "set_min_delay": "min_delay",
                }
                from_t: list[SdcTargetRef] = []
                through_t: list[SdcTargetRef] = []
                to_t: list[SdcTargetRef] = []
                val: float | None = None
                setup = hold = start = end = False
                i = 1
                while i < len(toks):
                    t = toks[i]
                    if t in ("-from", "-rise_from", "-fall_from") and i + 1 < len(toks):
                        from_t.extend(_parse_targets(toks[i + 1]))
                        i += 2
                    elif t in ("-through", "-rise_through", "-fall_through") and i + 1 < len(toks):
                        through_t.extend(_parse_targets(toks[i + 1]))
                        i += 2
                    elif t in ("-to", "-rise_to", "-fall_to") and i + 1 < len(toks):
                        to_t.extend(_parse_targets(toks[i + 1]))
                        i += 2
                    elif t == "-setup":
                        setup = True
                        i += 1
                    elif t == "-hold":
                        hold = True
                        i += 1
                    elif t == "-start":
                        start = True
                        i += 1
                    elif t == "-end":
                        end = True
                        i += 1
                    elif t.startswith("-"):
                        i += 1
                    else:
                        maybe = _safe_float(t)
                        if maybe is not None and val is None:
                            val = maybe
                        i += 1
                data.exceptions.append(
                    SdcException(
                        kind=kind_map[name],
                        value=val,
                        setup=setup,
                        hold=hold,
                        start=start,
                        end=end,
                        from_targets=from_t,
                        through_targets=through_t,
                        to_targets=to_t,
                        line_no=line_no,
                        source_file=cur_file,
                    )
                )

            elif name in ("set_input_delay", "set_output_delay"):
                direction: Literal["input", "output"] = "input" if name == "set_input_delay" else "output"
                clk = ""
                val = None
                is_min = is_max = False
                targets = []
                i = 1
                while i < len(toks):
                    t = toks[i]
                    if t == "-clock" and i + 1 < len(toks):
                        crefs = _parse_targets(toks[i + 1])
                        clk = crefs[0].pattern if crefs else _strip_braces(toks[i + 1])
                        i += 2
                    elif t == "-min":
                        is_min = True
                        i += 1
                    elif t == "-max":
                        is_max = True
                        i += 1
                    elif t.startswith("-"):
                        i += 1
                    else:
                        if val is None and _safe_float(t) is not None:
                            val = _safe_float(t)
                        else:
                            targets.extend(_parse_targets(t))
                        i += 1
                data.io_delays.append(
                    SdcIoDelay(
                        direction=direction,
                        clock=clk,
                        value=val,
                        is_min=is_min,
                        is_max=is_max,
                        targets=targets,
                        line_no=line_no,
                        source_file=cur_file,
                    )
                )

            elif name in (
                "set_clock_uncertainty",
                "set_clock_sense",
                "set_clock_latency",
                "set_max_transition",
                "set_max_capacitance",
                "set_max_fanout",
                "set_dont_touch",
            ):
                targets = []
                for arg in toks[1:]:
                    if "[" in arg:
                        targets.extend(_parse_targets(arg))
                data.misc.append(
                    SdcMiscConstraint(
                        command=name,
                        summary=sub_cmd[:220],
                        targets=targets,
                        line_no=line_no,
                        source_file=cur_file,
                    )
                )

    process_commands(_collect_logical_commands(text), source_file, env)
    return data


def parse_sdc_files(paths: list[str | Path]) -> SdcData:
    path_list = [Path(p) for p in paths]
    rs_mod = get_rust_accel()
    if rs_mod is not None and hasattr(rs_mod, "parse_sdc_files_rs") and path_list and all(p.is_file() for p in path_list):
        raw_json = rs_mod.parse_sdc_files_rs([str(p) for p in path_list])
        return SdcData.model_validate_json(raw_json)
    merged = SdcData()
    for raw_path in paths:
        path = Path(raw_path)
        if path.suffix.lower() == ".gz":
            with gzip.open(path, "rt", encoding="utf-8", errors="replace") as fh:
                text = fh.read()
        else:
            text = path.read_text(encoding="utf-8", errors="replace")
        sub = parse_sdc_text(text, source_file=path.name, base_dir=path.parent)
        merged.clocks.extend(sub.clocks)
        merged.generated_clocks.extend(sub.generated_clocks)
        merged.clock_groups.extend(sub.clock_groups)
        merged.case_analyses.extend(sub.case_analyses)
        merged.disable_timings.extend(sub.disable_timings)
        merged.exceptions.extend(sub.exceptions)
        merged.io_delays.extend(sub.io_delays)
        merged.misc.extend(sub.misc)
    return merged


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


def decode_sdc_data(index_frame: bytes, load_part) -> tuple[SdcPackIndex, SdcData]:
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


def _match_sdc_pattern(pattern: str, candidate: str) -> bool:
    p = pattern.strip().lstrip("/")
    c = candidate.strip().lstrip("/")
    if not p or not c:
        return False
    if p == c:
        return True
    if any(ch in p for ch in ("*", "?", "[")):
        return fnmatch.fnmatchcase(c, p)
    return False


@dataclass(frozen=True)
class MatchedSdcBadge:
    kind: Literal["clock", "generated_clock", "case_analysis", "disable_timing", "exception", "io_delay"]
    label: str
    detail: str
    value: str = ""
    line_ref: str = ""


def _build_target_lookup(
    items: list[Any],
    get_targets: Any,
) -> tuple[dict[str, list[tuple[int, Any]]], list[tuple[int, re.Pattern[str], Any]]]:
    """Build O(1) literal lookup (matching exact `p == c` including `[0]` bus indices) + wildcard regex list."""
    exact: dict[str, list[tuple[int, Any]]] = {}
    wild: list[tuple[int, re.Pattern[str], Any]] = []
    for idx, item in enumerate(items):
        for ref in get_targets(item):
            p = ref.pattern.strip().lstrip("/")
            if not p:
                continue
            # Always register literal match first (matches `_match_sdc_pattern`'s `if p == c: return True`
            # so bus/vector targets like `clk_bus[0]` work even though `[` is a glob char in fnmatch).
            exact.setdefault(p, []).append((idx, item))
            if "*" in p or "?" in p or "[" in p:
                wild.append((idx, re.compile(fnmatch.translate(p)), item))
    return exact, wild


class SdcIndex:
    """Fast query wrapper over `SdcData` for cone annotation and AI inspection (Rust-accelerated when available)."""

    def __init__(self, data: SdcData) -> None:
        self.data = data
        self._clocks_by_name: dict[str, SdcClock] = {c.name: c for c in data.clocks}
        self._gen_clocks_by_name: dict[str, SdcGeneratedClock] = {g.name: g for g in data.generated_clocks}
        self._rs: Any = None
        rs_mod = get_rust_accel()
        if rs_mod is not None and hasattr(rs_mod, "RsSdcIndex"):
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
            self._ca_exact, self._ca_wild = {}, []
            self._clk_exact, self._clk_wild = {}, []
            self._gclk_exact, self._gclk_wild = {}, []
            self._dt_exact, self._dt_wild = {}, []
            self._io_exact, self._io_wild = {}, []
        else:
            self._ca_exact, self._ca_wild = _build_target_lookup(data.case_analyses, lambda x: x.targets)
            self._clk_exact, self._clk_wild = _build_target_lookup(data.clocks, lambda x: x.targets)
            self._gclk_exact, self._gclk_wild = _build_target_lookup(data.generated_clocks, lambda x: x.targets)
            self._dt_exact, self._dt_wild = _build_target_lookup(data.disable_timings, lambda x: x.targets)
            self._io_exact, self._io_wild = _build_target_lookup(data.io_delays, lambda x: x.targets)

    @staticmethod
    def _query_lookup(
        target_name: str,
        exact: dict[str, list[tuple[int, Any]]],
        wild: list[tuple[int, re.Pattern[str], Any]],
    ) -> list[Any]:
        c = target_name.strip().lstrip("/")
        if not c:
            return []
        hits: dict[int, Any] = {}
        for idx, item in exact.get(c, ()):
            if idx not in hits:
                hits[idx] = item
        for idx, rx, item in wild:
            if idx not in hits and rx.match(c) is not None:
                hits[idx] = item
        if not hits:
            return []
        return [hits[k] for k in sorted(hits)]

    def case_value_for(self, target_name: str) -> tuple[int | None, SdcCaseAnalysis | None]:
        """Return `(0|1|None, SdcCaseAnalysis)` if `set_case_analysis` matches `target_name`."""
        if self._rs is not None:
            idx = self._rs.case_index_for(target_name)
            if idx is None:
                return None, None
            ca = self.data.case_analyses[idx]
        else:
            matches = self._query_lookup(target_name, self._ca_exact, self._ca_wild)
            if not matches:
                return None, None
            ca = matches[0]
        if ca.value == "0":
            return 0, ca
        if ca.value == "1":
            return 1, ca
        return None, ca

    def clocks_defined_on(self, target_name: str) -> list[SdcClock]:
        if self._rs is not None:
            return [self.data.clocks[i] for i in self._rs.clock_indices_for(target_name)]
        return self._query_lookup(target_name, self._clk_exact, self._clk_wild)

    def generated_clocks_defined_on(self, target_name: str) -> list[SdcGeneratedClock]:
        if self._rs is not None:
            return [self.data.generated_clocks[i] for i in self._rs.gen_clock_indices_for(target_name)]
        return self._query_lookup(target_name, self._gclk_exact, self._gclk_wild)

    def disable_timings_on(self, inst_name: str, pin_name: str | None = None) -> list[SdcDisableTiming]:
        if self._rs is not None:
            return [self.data.disable_timings[i] for i in self._rs.disable_indices_for(inst_name, pin_name)]
        c1 = inst_name.strip().lstrip("/")
        c2 = f"{inst_name}/{pin_name}".strip().lstrip("/") if pin_name else ""
        if not c1 and not c2:
            return []
        hits: dict[int, SdcDisableTiming] = {}
        for cand in (c1, c2):
            if not cand:
                continue
            for idx, dt in self._dt_exact.get(cand, ()):
                if idx not in hits:
                    hits[idx] = dt
        for idx, rx, dt in self._dt_wild:
            if idx in hits:
                continue
            if (c1 and rx.match(c1) is not None) or (c2 and rx.match(c2) is not None):
                hits[idx] = dt
        return [hits[k] for k in sorted(hits)]

    def exceptions_touching(self, candidates: list[str], clock_names: list[str] | None = None) -> list[SdcException]:
        if self._rs is not None:
            return [
                self.data.exceptions[i]
                for i in self._rs.exception_indices_touching(candidates, clock_names)
            ]
        cands = [c for c in candidates if c]
        clks = set(clock_names or [])
        out: list[SdcException] = []
        for ex in self.data.exceptions:
            all_refs = ex.from_targets + ex.through_targets + ex.to_targets
            hit = False
            for ref in all_refs:
                if ref.kind == "clock" and any(_match_sdc_pattern(ref.pattern, cn) for cn in clks):
                    hit = True
                    break
                if any(_match_sdc_pattern(ref.pattern, c) for c in cands):
                    hit = True
                    break
            if hit:
                out.append(ex)
        return out

    def clock_groups_for(self, clock_names: set[str]) -> list[SdcClockGroup]:
        if not clock_names:
            return []
        if self._rs is not None:
            return [
                self.data.clock_groups[i]
                for i in self._rs.clock_group_indices_for(list(clock_names))
            ]
        out: list[SdcClockGroup] = []
        for cg in self.data.clock_groups:
            if any(any(_match_sdc_pattern(pat, cn) for pat in grp for cn in clock_names) for grp in cg.groups):
                out.append(cg)
        return out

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
        val, ca = self.case_value_for(name)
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
            io_hits = (
                [self.data.io_delays[i] for i in self._rs.io_delay_indices_for(name)]
                if self._rs is not None
                else self._query_lookup(name, self._io_exact, self._io_wild)
            )
            for iod in io_hits:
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
        if self._rs is not None:
            return self._rs.search_rs(query, limit)
        q = query.strip().lower()
        if not q:
            return []
        out: list[dict[str, Any]] = []
        for c in self.data.clocks:
            if q in c.name.lower() or any(q in t.pattern.lower() for t in c.targets):
                out.append({
                    "kind": "sdc_clock",
                    "name": c.name,
                    "detail": f"period={c.period}ns targets={[t.pattern for t in c.targets]}",
                    "line_ref": f"{c.source_file}:{c.line_no}",
                })
        for g in self.data.generated_clocks:
            if q in g.name.lower() or any(q in t.pattern.lower() for t in g.targets):
                out.append({
                    "kind": "sdc_generated_clock",
                    "name": g.name,
                    "detail": f"master={g.master_clock} div={g.divide_by} targets={[t.pattern for t in g.targets]}",
                    "line_ref": f"{g.source_file}:{g.line_no}",
                })
        for ca in self.data.case_analyses:
            if any(q in t.pattern.lower() for t in ca.targets) or q in f"case={ca.value}":
                out.append({
                    "kind": "sdc_case_analysis",
                    "name": f"CASE={ca.value}",
                    "detail": f"targets={[t.pattern for t in ca.targets]}",
                    "line_ref": f"{ca.source_file}:{ca.line_no}",
                })
        for ex in self.data.exceptions:
            all_p = [t.pattern for t in (ex.from_targets + ex.through_targets + ex.to_targets)]
            if q in ex.kind.lower() or any(q in p.lower() for p in all_p):
                out.append({
                    "kind": f"sdc_{ex.kind}",
                    "name": ex.kind,
                    "detail": f"from={[t.pattern for t in ex.from_targets]} to={[t.pattern for t in ex.to_targets]}",
                    "line_ref": f"{ex.source_file}:{ex.line_no}",
                })
        return out[:limit]
