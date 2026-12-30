"""Lossless CSV ingestion, with report-precision-aware validation.

Only UTF-8 (optionally BOM-prefixed) is accepted. Paths are literal: the caller
must supply the exporter's hierarchy separator. Original CSV bytes are retained.
"""
from __future__ import annotations

import csv
import gzip
import io
import re
import zlib
from dataclasses import dataclass
from decimal import Decimal, InvalidOperation, localcontext
from hashlib import sha256
from typing import Any

from common.area_power.binary_pack import decode_daap, encode_daap_standalone, is_daap_pack
from common.area_power.errors import DomainError
from common.area_power.jsonutil import digest
from common.area_power.models import UploadMetadata

CELL_GROUPS = ("total", "logic", "cts", "sram", "io", "others")
SPLIT_CELL_GROUPS = ("comb", "seq")
VTH_NAMES = tuple(f"vt_{v}{suffix}" for v in ("slvt", "lvt", "rvt", "hvt") for suffix in ("", "_llp"))
SUB1X_DRIVE_NAMES = ("drv_D0P5", "drv_D0P7")
LEGACY_DRIVE_NAMES = tuple(f"drv_{v}" for v in ("D1", "D2", "D3", "D4", "D5", "D6", "D7", "D8", "D10", "D12", "D14", "D16", "other"))
DRIVE_NAMES = SUB1X_DRIVE_NAMES + LEGACY_DRIVE_NAMES
POWER_GROUPS = ("all", "logic", "sram", "io", "others")
SPLIT_POWER_GROUPS = ("comb", "seq", "cts")
POWER_COMPONENTS = ("internal", "switching", "leakage", "total")
COUNT_FIELDS = tuple(f"{g}_cells" for g in CELL_GROUPS) + tuple(f"{g}_cnt" for g in VTH_NAMES + DRIVE_NAMES)
LEGACY_COUNT_FIELDS = tuple(f"{g}_cells" for g in CELL_GROUPS) + tuple(f"{g}_cnt" for g in VTH_NAMES + LEGACY_DRIVE_NAMES)
SPLIT_COUNT_FIELDS = tuple(f"{g}_cells" for g in SPLIT_CELL_GROUPS)
AREA_FIELDS = tuple(f"{g}_area" for g in CELL_GROUPS)
SPLIT_AREA_FIELDS = tuple(f"{g}_area" for g in SPLIT_CELL_GROUPS)
SPLIT_STRUCT_BASE_FIELDS = tuple(field for g in SPLIT_CELL_GROUPS for field in (f"{g}_cells", f"{g}_area"))
SPLIT_VTH_PCT_FIELDS = tuple(f"{k}_{v}_pct" for k in SPLIT_CELL_GROUPS for v in VTH_NAMES)
SPLIT_DRIVE_GROUP_NAMES = ("sub1x", "d1_d3", "d4_plus")
SPLIT_DRIVE_PCT_FIELDS = tuple(f"{k}_drv_{d}_pct" for k in SPLIT_CELL_GROUPS for d in SPLIT_DRIVE_GROUP_NAMES)
PCT_FIELDS = ("cts_area_pct",) + tuple(f"{g}_pct" for g in VTH_NAMES + DRIVE_NAMES)
LEGACY_PCT_FIELDS = ("cts_area_pct",) + tuple(f"{g}_pct" for g in VTH_NAMES + LEGACY_DRIVE_NAMES)
POWER_FIELDS = tuple(f"pwr_{g}_{c}_mw" for g in POWER_GROUPS for c in POWER_COMPONENTS)
SPLIT_POWER_FIELDS = tuple(f"pwr_{g}_{c}_mw" for g in SPLIT_POWER_GROUPS for c in POWER_COMPONENTS)
ALL_POWER_FIELDS = POWER_FIELDS + SPLIT_POWER_FIELDS
POWER_IDENTITIES = tuple(
    (f"pwr_{group}_total_mw", tuple(f"pwr_{group}_{component}_mw" for component in POWER_COMPONENTS[:-1]))
    for group in POWER_GROUPS
) + tuple(
    (f"pwr_all_{component}_mw", tuple(f"pwr_{group}_{component}_mw" for group in POWER_GROUPS[1:]))
    for component in POWER_COMPONENTS
)
SPLIT_POWER_IDENTITIES = tuple(
    (f"pwr_{group}_total_mw", tuple(f"pwr_{group}_{component}_mw" for component in POWER_COMPONENTS[:-1]))
    for group in SPLIT_POWER_GROUPS
) + tuple(
    (f"pwr_logic_{component}_mw", tuple(f"pwr_{group}_{component}_mw" for group in SPLIT_POWER_GROUPS))
    for component in POWER_COMPONENTS
)
STRUCTURE_FIELDS = ("hier_name", "level") + COUNT_FIELDS + AREA_FIELDS + PCT_FIELDS[1:]
LEGACY_STRUCTURE_FIELDS = ("hier_name", "level") + LEGACY_COUNT_FIELDS + AREA_FIELDS + LEGACY_PCT_FIELDS[1:]
CORNER_FIELDS = ("process_label", "voltage_v", "temp_c", "pex")
_AREA_COLUMNS = tuple(field for g in CELL_GROUPS for field in (f"{g}_cells", f"{g}_area"))
AREA_ONLY_HEADERS = ("hier_name", "level") + _AREA_COLUMNS + PCT_FIELDS + tuple(f"{g}_cnt" for g in VTH_NAMES + DRIVE_NAMES)
LEGACY_AREA_ONLY_HEADERS = ("hier_name", "level") + _AREA_COLUMNS + LEGACY_PCT_FIELDS + tuple(f"{g}_cnt" for g in VTH_NAMES + LEGACY_DRIVE_NAMES)
HEADERS = ("hier_name", "level") + CORNER_FIELDS + _AREA_COLUMNS + PCT_FIELDS + tuple(f"{g}_cnt" for g in VTH_NAMES + DRIVE_NAMES) + POWER_FIELDS
LEGACY_HEADERS = ("hier_name", "level") + CORNER_FIELDS + _AREA_COLUMNS + LEGACY_PCT_FIELDS + tuple(f"{g}_cnt" for g in VTH_NAMES + LEGACY_DRIVE_NAMES) + POWER_FIELDS
OPTIONAL_SPLIT_FIELDS = SPLIT_STRUCT_BASE_FIELDS + SPLIT_VTH_PCT_FIELDS + SPLIT_DRIVE_PCT_FIELDS + SPLIT_POWER_FIELDS
_OPTIONAL_SPLIT_SET = frozenset(OPTIONAL_SPLIT_FIELDS)
_SPLIT_VTH_SET = frozenset(SPLIT_VTH_PCT_FIELDS)
_SPLIT_DRV_SET = frozenset(SPLIT_DRIVE_PCT_FIELDS)
_NUMERIC = re.compile(r"[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?\Z")


@dataclass
class ParsedCSV:
    rows: dict[str, dict[str, Any]]
    root_path: str
    root_summary: dict[str, Any]
    gzip_bytes: bytes
    original_bytes: bytes
    structure_digest: bytes
    corner: dict[str, Any]
    conditions: dict[str, Any]
    condition_key: bytes
    conditions_complete: bool
    input_contract: dict[str, Any]
    validation_report: dict[str, Any]
    row_count: int
    has_power: bool = True


# Eagerly retained keys include `logic_area`, `sram_area`, `io_area` so triage `select_items`
# and Floorplan PPA summaries never force `_load()` of all 48+ extra columns across 100k+ rows.
EAGER_OBSERVED_KEYS = ("level", "total_area", "logic_area", "sram_area", "io_area", "pwr_all_total_mw")
_EAGER_OBSERVED_KEYS = EAGER_OBSERVED_KEYS
OBSERVED_EXTRA = (
    tuple(
        f"{g}_{kind}"
        for g in CELL_GROUPS
        for kind in ("cells", "area")
        if (g, kind) not in (("total", "area"), ("logic", "area"), ("sram", "area"), ("io", "area"))
    )
    + PCT_FIELDS[1:]
    + tuple(field for field in POWER_FIELDS if field != "pwr_all_total_mw")
    + OPTIONAL_SPLIT_FIELDS
)
_EXTRA_SEPARATOR = "\x1f"


class ObservedRow(dict):
    """Level, total area and total power, plus the other observed values on demand.

    Parsing matches read_observations: counts are integers, areas and power
    Decimals, and reported ratios are None when blank or when logic area is 0.
    """
    __slots__ = ("_extra",)

    def __init__(self, base, extra):
        super().__init__(base)
        self._extra = extra

    def _load(self):
        extra = self._extra
        if extra is None:
            return
        values = dict(zip(OBSERVED_EXTRA, extra.split(_EXTRA_SEPARATOR)))
        loaded: dict[str, Any] = {}
        for key, raw in values.items():
            if key in PCT_FIELDS or key in _SPLIT_VTH_SET or key in _SPLIT_DRV_SET:
                continue
            if not raw and (key in ALL_POWER_FIELDS or key in _OPTIONAL_SPLIT_SET):
                loaded[key] = None
                continue
            loaded[key] = int(Decimal(raw)) if key.endswith("_cells") else Decimal(raw)
        logic_area = self["logic_area"]
        for key in PCT_FIELDS[1:]:
            loaded[key] = Decimal(values[key]) if values[key] and logic_area else None
        comb_area = loaded.get("comb_area")
        seq_area = loaded.get("seq_area")
        for key in SPLIT_VTH_PCT_FIELDS + SPLIT_DRIVE_PCT_FIELDS:
            den = comb_area if key.startswith("comb_") else seq_area
            raw_v = values.get(key, "")
            loaded[key] = Decimal(raw_v) if raw_v and den else None
        # Populate before clearing `_extra` so concurrent readers on cached ObservationView
        # never observe `_extra is None` with missing lazy keys.
        self.update(loaded)
        self._extra = None

    def __missing__(self, key):
        if self._extra is None:
            raise KeyError(key)
        self._load()
        return self[key]

    def get(self, key, default=None):
        if self._extra is not None and not dict.__contains__(self, key):
            self._load()
        return dict.get(self, key, default)


@dataclass
class ObservedCSV:
    rows: dict[str, dict[str, Any]]
    conditions: dict[str, Any]
    condition_key: bytes
    conditions_complete: bool
    numeric_highest: int
    numeric_lowest: int
    root_path: str
    has_power: bool = True


def _invalid(message: str) -> None:
    raise DomainError(message, code="invalid_csv", status_code=422)


def _number(text: str, field: str, line: int, *, optional: bool = False) -> Decimal | None:
    text = text.strip()
    if optional and not text:
        return None
    if not _NUMERIC.fullmatch(text):
        _invalid(f"Row {line}: {field} must be a finite number.")
    try:
        value = Decimal(text)
    except InvalidOperation:
        _invalid(f"Row {line}: {field} must be a finite number.")
    if not value.is_finite():
        _invalid(f"Row {line}: {field} must be finite.")
    return value


def _half_unit(value: Decimal) -> Decimal:
    # Exact integer zero ("0") carries no decimal rounding slack; preserve precision for fractional/e-notation values.
    exp = value.as_tuple().exponent
    if value == 0 and isinstance(exp, int) and exp >= 0:
        return Decimal(0)
    return Decimal((0, (5,), exp - 1))


def structural_rows(parsed: ParsedCSV) -> dict[str, dict[str, Any]]:
    """Return all structure, including reported area percentages, without power or PVT."""
    return {
        path: {key: row[key] for key in STRUCTURE_FIELDS if key in row}
        for path, row in parsed.rows.items()
    }


def structural_metadata(metadata: UploadMetadata) -> dict[str, Any]:
    return {key: getattr(metadata, key) for key in (
        "design_stage", "hierarchy_separator", "area_unit", "area_basis", "library",
        "classification", "constraint_context",
    )}


UNKNOWN_METADATA_TOKENS = frozenset({"unknown", "unavailable", "unspecified", "n/a"})


def _known(value: Any) -> bool:
    if value is None:
        return False
    if isinstance(value, str):
        return bool(value.strip()) and value.strip().lower() not in UNKNOWN_METADATA_TOKENS
    if isinstance(value, dict):
        return bool(value) and all(_known(v) for v in value.values())
    if isinstance(value, (list, tuple)):
        return bool(value) and all(_known(v) for v in value)
    return True


def _conditions(corner: dict[str, Any], metadata: UploadMetadata) -> tuple[dict[str, Any], list[str]]:
    # CSV corner is authoritative, never guessed from a filename or overwritten.
    supplied = dict(metadata.analysis_conditions)
    for key in corner:
        if key in supplied and supplied[key] != corner[key]:
            raise DomainError("Analysis conditions conflict with the CSV corner.", code="condition_conflict")
    if "corner" in supplied and supplied["corner"] != corner:
        raise DomainError("Analysis conditions conflict with the CSV corner.", code="condition_conflict")
    supplied.pop("corner", None)
    for key in corner:
        supplied.pop(key, None)
    required = ("mode", "clocks", "activity", "rc", "tool", "voltage_domains")
    expected_types = {
        "mode": (str,), "clocks": (dict, list), "activity": (dict,),
        "rc": (str, dict), "tool": (dict,), "voltage_domains": (dict, list),
    }
    missing = [key for key, value in corner.items() if not _known(value)]
    missing += [key for key in required if not isinstance(supplied.get(key), expected_types[key]) or not _known(supplied.get(key))]
    tool = supplied.get("tool")
    if isinstance(tool, dict):
        missing += [f"tool.{key}" for key in ("name", "version", "method") if not _known(tool.get(key))]
    conditions = {"corner": corner, **{key: supplied.get(key) for key in required}}
    conditions.update(supplied)
    return conditions, missing


def _unpack(data: bytes, maximum: int, *, base_data: bytes | None = None) -> tuple[bytes, bytes]:
    if maximum <= 0:
        raise DomainError("Invalid decompression size limit.", code="configuration_error", status_code=503)
    if is_daap_pack(data):
        base_csv: bytes | None = None
        if base_data is not None:
            if is_daap_pack(base_data) or base_data.startswith(b"\x1f\x8b"):
                base_csv, _ = _unpack(base_data, maximum)
            else:
                base_csv = base_data
        return decode_daap(data, maximum, base_csv_bytes=base_csv), data
    if data.startswith(b"\x1f\x8b"):
        parts: list[bytes] = []
        total = 0
        try:
            with gzip.GzipFile(fileobj=io.BytesIO(data), mode="rb") as stream:
                while True:
                    chunk = stream.read(min(65536, maximum - total + 1))
                    if not chunk:
                        break
                    total += len(chunk)
                    if total > maximum:
                        raise DomainError("Uncompressed CSV exceeds the configured size limit.", code="file_too_large", status_code=413)
                    parts.append(chunk)
        except (OSError, EOFError, zlib.error) as exc:
            raise DomainError("Invalid gzip stream.", code="invalid_csv") from exc
        return b"".join(parts), data
    if len(data) > maximum:
        raise DomainError("CSV exceeds the configured uncompressed size limit.", code="file_too_large", status_code=413)
    return data, gzip.compress(data, compresslevel=6, mtime=0)


def _schema_fields(header: list[str]):
    header_set = set(header)
    is_full_drive = "drv_D0P5_cnt" in header_set
    has_corner_cols = "process_label" in header_set
    has_power_cols = "pwr_all_total_mw" in header_set
    has_split_area = "comb_area" in header_set
    has_split_vth = "comb_vt_lvt_pct" in header_set
    has_split_drive = "comb_drv_d4_plus_pct" in header_set
    has_split_power = "pwr_comb_total_mw" in header_set

    drive_names = DRIVE_NAMES if is_full_drive else LEGACY_DRIVE_NAMES
    count_fields = (COUNT_FIELDS if is_full_drive else LEGACY_COUNT_FIELDS) + (SPLIT_COUNT_FIELDS if has_split_area else ())
    area_fields = AREA_FIELDS + (SPLIT_AREA_FIELDS if has_split_area else ())
    pct_fields = (PCT_FIELDS if is_full_drive else LEGACY_PCT_FIELDS) + (
        (SPLIT_VTH_PCT_FIELDS if has_split_vth else ()) + (SPLIT_DRIVE_PCT_FIELDS if has_split_drive else ())
    )
    struct_fields = (STRUCTURE_FIELDS if is_full_drive else LEGACY_STRUCTURE_FIELDS) + (
        (SPLIT_STRUCT_BASE_FIELDS if has_split_area else ())
        + (SPLIT_VTH_PCT_FIELDS if has_split_vth else ())
        + (SPLIT_DRIVE_PCT_FIELDS if has_split_drive else ())
    )
    power_fields = POWER_FIELDS + (SPLIT_POWER_FIELDS if has_split_power else ())
    return (
        drive_names,
        count_fields,
        area_fields,
        pct_fields,
        struct_fields,
        power_fields,
        has_corner_cols,
        has_power_cols,
        has_split_power,
    )


def _valid_header_with_optional_splits(header_set: set[str], header_len: int) -> bool:
    if header_len != len(header_set):
        return False
    base_candidates = (HEADERS, LEGACY_HEADERS, AREA_ONLY_HEADERS, LEGACY_AREA_ONLY_HEADERS)
    for base in base_candidates:
        base_set = set(base)
        if not base_set.issubset(header_set):
            continue
        extra = header_set - base_set
        if not extra:
            return True
        has_power = "pwr_all_total_mw" in base_set
        allowed_groups = (
            set(SPLIT_STRUCT_BASE_FIELDS),
            set(SPLIT_VTH_PCT_FIELDS),
            set(SPLIT_DRIVE_PCT_FIELDS),
            *( (set(SPLIT_POWER_FIELDS),) if has_power else () ),
        )
        rem = set(extra)
        # Split Vth/Drive percentages require split comb_area/seq_area denominators.
        if (set(SPLIT_VTH_PCT_FIELDS).issubset(rem) or set(SPLIT_DRIVE_PCT_FIELDS).issubset(rem)) and not set(SPLIT_STRUCT_BASE_FIELDS).issubset(rem):
            continue
        for grp in allowed_groups:
            if grp.issubset(rem):
                rem -= grp
        if not rem:
            return True
    return False


def _csv_reader(original: bytes):
    try:
        text = original.decode("utf-8-sig")
    except UnicodeError as exc:
        raise DomainError("CSV must use UTF-8 encoding (a UTF-8 BOM is supported).", code="invalid_csv") from exc
    reader = csv.reader(io.StringIO(text, newline=""), strict=True)
    try:
        header = next(reader)
    except (StopIteration, csv.Error) as exc:
        raise DomainError("CSV is empty or its header is invalid.", code="invalid_csv") from exc
    if len(header) != len(set(header)):
        _invalid("CSV contains duplicate column names.")
    header_set = set(header)
    if not _valid_header_with_optional_splits(header_set, len(header)):
        _invalid(
            f"CSV must contain the {len(HEADERS)} documented Area/Power columns, "
            f"the {len(AREA_ONLY_HEADERS)}-column Area-only format (without corner/power columns), "
            f"the corresponding legacy format without drv_D0P5/drv_D0P7, "
            f"or those schemas with documented optional Combi/Seq/CTS split column groups."
        )
    return reader, header


def parse_hierarchy(
    data: bytes, metadata: UploadMetadata, max_uncompressed_bytes: int, *,
    original_sha256: bytes, original_byte_length: int, row_count: int,
    pre_unpacked_original: bytes | None = None,
) -> list[dict[str, Any]]:
    """Project a ready upload whose complete CSV was validated during ingestion."""
    original = pre_unpacked_original if pre_unpacked_original is not None else _unpack(data, max_uncompressed_bytes)[0]
    if len(original) != original_byte_length or sha256(original).digest() != bytes(original_sha256):
        raise DomainError("Stored upload no longer matches validated snapshot", code="stored_upload_mismatch")
    reader, header = _csv_reader(original)
    path_column, depth_column, area_column, logic_area_column = (
        header.index(key) for key in ("hier_name", "level", "total_area", "logic_area")
    )
    power_column = header.index("pwr_all_total_mw") if "pwr_all_total_mw" in header else None
    separator = metadata.hierarchy_separator
    paths: set[str] = set()
    root_paths: list[str] = []
    items: list[dict[str, Any]] = []
    try:
        for fields in reader:
            line = reader.line_num
            if len(fields) != len(header):
                _invalid(f"Row {line}: column count does not match the header.")
            path = fields[path_column]
            segments = path.split(separator)
            if not path or not path.strip() or any(not part for part in segments):
                _invalid(f"Row {line}: hierarchy path is empty or has an empty segment.")
            if path in paths:
                _invalid(f"Row {line}: duplicate hierarchy path.")
            depth = _number(fields[depth_column], "level", line)
            if depth < 0 or depth != depth.to_integral_value():
                _invalid(f"Row {line}: level must be a nonnegative integer.")
            depth = int(depth)
            if depth != len(segments) - 1:
                _invalid(f"Row {line}: level does not match the literal hierarchy path depth.")
            if depth == 0:
                root_paths.append(path)
            area = _number(fields[area_column], "total_area", line)
            if area < 0:
                _invalid(f"Row {line}: total_area must be nonnegative.")
            items.append({
                "path": path, "parent_path": path.rsplit(separator, 1)[0] if depth else None,
                "depth": depth, "area": area, "logic_area": _number(fields[logic_area_column], "logic_area", line),
                "power_mw": _number(fields[power_column], "pwr_all_total_mw", line, optional=True) if power_column is not None else None,
            })
            paths.add(path)
    except csv.Error as exc:
        raise DomainError("CSV quoting or record syntax is invalid.", code="invalid_csv") from exc
    if len(root_paths) != 1:
        _invalid("CSV must contain exactly one level=0 design root.")
    root_path = root_paths[0]
    if any(path != root_path and not path.startswith(root_path + separator) for path in paths):
        _invalid("Every hierarchy path must belong to the single design root.")
    if len(items) != row_count:
        raise DomainError("Stored upload no longer matches validated snapshot", code="stored_upload_mismatch")
    return items


def _row_precision(values, reported, metadata, count_fields=COUNT_FIELDS):
    decimals = [v for v in values.values() if isinstance(v, Decimal)] + [v for v in reported.values() if v is not None]
    decimals.extend(v for v in (metadata.pct_tolerance, metadata.power_tolerance_mw) if v is not None)
    highest = max((v.adjusted() for v in decimals), default=0)
    lowest = min((v.as_tuple().exponent for v in decimals), default=0)
    count_digits = max(len(str(values[key])) for key in count_fields)
    return highest, lowest, max(50, highest - lowest + count_digits + 50)


def read_observations(
    upload,
    metadata: UploadMetadata,
    maximum: int,
    *,
    pre_unpacked_original: bytes | None = None,
) -> ObservedCSV:
    """Read an immutable ready original without repeating ingestion validation.

    Retain the complete numeric precision envelope: even a non-displayed field
    can affect the established Decimal context used by comparison arithmetic.
    """
    original = pre_unpacked_original if pre_unpacked_original is not None else _unpack(bytes(upload['csv_gzip']), maximum)[0]
    if len(original) != upload['original_byte_length'] or sha256(original).digest() != bytes(upload['original_sha256']):
        raise DomainError('Stored upload no longer matches validated snapshot', code='stored_upload_mismatch')
    reader, header = _csv_reader(original)
    _, active_count_fields, active_area_fields, active_pct_fields, _, active_power_fields, has_corner_cols, has_power_cols, _ = _schema_fields(header)
    rows, roots = {}, []
    numeric_highest, numeric_lowest = 0, 0
    # Integers have exponent 0 and adjusted() = digits - 1, so only the largest
    # magnitude matters; it is folded into the envelope after the loop.
    largest_integer = 0
    separator = metadata.hierarchy_separator
    corner = None
    has_power = False
    try:
        for fields in reader:
            if len(fields) != len(header):
                _invalid(f'Row {reader.line_num}: column count does not match the header.')
            raw = dict(zip(header, fields))
            path = raw['hier_name']
            values: dict[str, Any] = {key: Decimal(raw[key].strip()) for key in active_count_fields + active_area_fields + ('level',)}
            for key in active_power_fields:
                cell = raw.get(key, '').strip() if has_power_cols else ''
                if cell:
                    values[key] = Decimal(cell)
                    has_power = True
                else:
                    values[key] = None
            for key in active_count_fields + ('level',):
                values[key] = int(values[key])
            if (not path or not path.strip() or any(not part for part in path.split(separator))
                    or path in rows or values['level'] != len(path.split(separator)) - 1):
                raise DomainError('Stored hierarchy no longer matches its input contract', code='stored_upload_mismatch')
            if values['level'] == 0:
                roots.append(path)
            reported = {key: Decimal(raw[key].strip()) if raw[key].strip() else None for key in active_pct_fields}
            if has_corner_cols:
                this_corner = {
                    'process_label': raw['process_label'] if raw['process_label'].strip() else None,
                    'voltage_v': Decimal(raw['voltage_v'].strip()) if raw['voltage_v'].strip() else None,
                    'temp_c': Decimal(raw['temp_c'].strip()) if raw['temp_c'].strip() else None,
                    'pex': raw['pex'] if raw['pex'].strip() else None,
                }
            else:
                this_corner = {'process_label': None, 'voltage_v': None, 'temp_c': None, 'pex': None}
            if corner is None:
                corner = this_corner
            row = {'hier_name': path, **values, **this_corner}
            for key in active_pct_fields:
                if key in _SPLIT_VTH_SET or key in _SPLIT_DRV_SET:
                    den = values.get('comb_area') if key.startswith('comb_') else values.get('seq_area')
                    row[key] = reported[key] if den else None
                else:
                    row[key] = reported[key] if values['logic_area'] else None
            if values['logic_area']:
                highest, lowest, precision = _row_precision(values, reported, metadata, active_count_fields)
                with localcontext() as context:
                    context.prec = precision
                    context.Emax = max(context.Emax, highest + precision)
                    context.Emin = min(context.Emin, lowest - precision)
                    row['cts_area_pct'] = Decimal(100) * values['cts_area'] / values['logic_area']
            for value in row.values():
                kind = type(value)
                if kind is Decimal:
                    adjusted = value.adjusted()
                    if adjusted > numeric_highest:
                        numeric_highest = adjusted
                    exponent = value.as_tuple().exponent
                    if exponent < numeric_lowest:
                        numeric_lowest = exponent
                elif kind is int and value:
                    magnitude = -value if value < 0 else value
                    if magnitude > largest_integer:
                        largest_integer = magnitude
            rows[path] = ObservedRow({key: row[key] for key in _EAGER_OBSERVED_KEYS},
                                     _EXTRA_SEPARATOR.join(raw.get(key, '').strip() for key in OBSERVED_EXTRA))
    except (csv.Error, InvalidOperation, ValueError, OverflowError) as exc:
        raise DomainError('Stored upload is not a validated CSV original', code='stored_upload_mismatch') from exc
    if largest_integer:
        numeric_highest = max(numeric_highest, len(str(largest_integer)) - 1)
    if (len(rows) != upload['row_count'] or len(roots) != 1
            or any(path != roots[0] and not path.startswith(roots[0] + separator) for path in rows)):
        raise DomainError('Stored upload no longer matches validated snapshot', code='stored_upload_mismatch')
    conditions, missing = _conditions(corner, metadata)
    key = digest(conditions)
    if key != bytes(upload['condition_key']):
        raise DomainError('Stored conditions no longer match validated snapshot', code='stored_upload_mismatch')
    return ObservedCSV(rows, conditions, key, has_power and not missing, numeric_highest, numeric_lowest, roots[0], has_power=has_power)


def parse_csv(data: bytes, filename: str, metadata: UploadMetadata, max_uncompressed_bytes: int) -> ParsedCSV:
    """Validate a complete export. Compression is detected by magic, not filename."""
    original, compressed = _unpack(data, max_uncompressed_bytes)
    reader, header = _csv_reader(original)
    (
        active_drive_names,
        active_count_fields,
        active_area_fields,
        active_pct_fields,
        active_structure_fields,
        active_power_fields,
        has_corner_cols,
        has_power_cols,
        has_split_power,
    ) = _schema_fields(header)
    rows: dict[str, dict[str, Any]] = {}
    root_paths: list[str] = []
    corner: dict[str, Any] | None = None
    has_power: bool | None = None
    quality_totals = {"vth_undercoverage_rows": 0, "drive_undercoverage_rows": 0, "unavailable_ratio_count": 0, "zero_logic_area_rows": 0}
    separator = metadata.hierarchy_separator
    try:
        for fields in reader:
            line = reader.line_num
            if len(fields) != len(header):
                _invalid(f"Row {line}: column count does not match the header.")
            raw = dict(zip(header, fields))
            path = raw["hier_name"]
            if not path or not path.strip() or any(not part for part in path.split(separator)):
                _invalid(f"Row {line}: hierarchy path is empty or has an empty segment.")
            if path in rows:
                _invalid(f"Row {line}: duplicate hierarchy path.")
            values: dict[str, Any] = {key: _number(raw[key], key, line) for key in active_count_fields + active_area_fields + ("level",)}
            if has_power_cols:
                power_vals = {key: _number(raw[key], key, line, optional=True) for key in active_power_fields}
                present_count = sum(v is not None for v in power_vals.values())
                if 0 < present_count < len(active_power_fields):
                    _invalid(f"Row {line}: power columns must be either all populated or all blank for an Area-only upload.")
                row_has_power = present_count == len(active_power_fields)
                values.update(power_vals)
            else:
                row_has_power = False
                for key in active_power_fields:
                    values[key] = None
            if has_power is None:
                has_power = row_has_power
            elif row_has_power != has_power:
                _invalid(f"Row {line}: cannot mix Area-only rows and Power rows in the same CSV.")
            reported = {key: _number(raw[key], key, line, optional=True) for key in active_pct_fields}
            for key in active_count_fields + ("level",):
                value = values[key]
                if value < 0 or value != value.to_integral_value():
                    _invalid(f"Row {line}: {key} must be a nonnegative integer.")
                values[key] = int(value)
            for key in active_area_fields:
                if values[key] < 0:
                    _invalid(f"Row {line}: {key} must be nonnegative.")
            if has_corner_cols:
                this_corner = {
                    "process_label": raw["process_label"] if raw["process_label"].strip() else None,
                    "voltage_v": _number(raw["voltage_v"], "voltage_v", line, optional=True),
                    "temp_c": _number(raw["temp_c"], "temp_c", line, optional=True),
                    "pex": raw["pex"] if raw["pex"].strip() else None,
                }
            else:
                this_corner = {"process_label": None, "voltage_v": None, "temp_c": None, "pex": None}
            if corner is None:
                corner = this_corner
            elif this_corner != corner:
                _invalid(f"Row {line}: every row must have the same corner, including missing values.")
            if values["level"] != len(path.split(separator)) - 1:
                _invalid(f"Row {line}: level does not match the literal hierarchy path depth.")
            if values["level"] == 0:
                root_paths.append(path)
            row = {"hier_name": path, **values, **this_corner}
            # Enough precision for exact finite input sums and tolerance products;
            # the extra digits also make recomputed repeating ratios useful.
            highest, lowest, precision = _row_precision(values, reported, metadata, active_count_fields)
            with localcontext() as context:
                context.prec = precision
                context.Emax = max(context.Emax, highest + context.prec)
                context.Emin = min(context.Emin, lowest - context.prec)
                logic = values["logic_cells"]
                vt_sum = sum(values[f"{key}_cnt"] for key in VTH_NAMES)
                drive_sum = sum(values[f"{key}_cnt"] for key in active_drive_names)
                if vt_sum > logic or drive_sum > logic:
                    _invalid(f"Row {line}: Vth or drive count sum exceeds logic_cells.")
                unavailable = []
                for key in active_pct_fields:
                    if key in _SPLIT_VTH_SET or key in _SPLIT_DRV_SET:
                        denominator = values["comb_area"] if key.startswith("comb_") else values["seq_area"]
                    else:
                        denominator = values["logic_area"]
                    pct = reported[key]
                    if pct is not None and not Decimal(0) <= pct <= Decimal(100):
                        _invalid(f"Row {line}: {key} must use the 0..100 scale.")
                    if denominator == 0:
                        if pct not in (None, Decimal(0)):
                            _invalid(f"Row {line}: {key} must be blank or zero with a zero denominator.")
                        row[key] = None
                        unavailable.append(key)
                    else:
                        if pct is None:
                            _invalid(f"Row {line}: {key} is required with a nonzero denominator.")
                        if key == "cts_area_pct":
                            tolerance = metadata.pct_tolerance if metadata.pct_tolerance is not None else _half_unit(pct)
                            if abs(pct * denominator - Decimal(100) * values["cts_area"]) > tolerance * denominator:
                                _invalid(f"Row {line}: {key} disagrees with its numerator and denominator beyond report precision.")
                            row[key] = Decimal(100) * values["cts_area"] / denominator
                        else:
                            row[key] = pct
                for names in (VTH_NAMES, active_drive_names):
                    percentages = [reported[f"{name}_pct"] for name in names]
                    tolerance = sum((metadata.pct_tolerance if metadata.pct_tolerance is not None else _half_unit(pct) for pct in percentages if pct is not None), Decimal(0))
                    if sum((pct for pct in percentages if pct is not None), Decimal(0)) > Decimal(100) + tolerance:
                        _invalid(f"Row {line}: classified area percentages exceed 100 beyond report precision.")
                if "comb_vt_lvt_pct" in reported:
                    for pref in SPLIT_CELL_GROUPS:
                        percentages = [reported[f"{pref}_{name}_pct"] for name in VTH_NAMES]
                        tolerance = sum((metadata.pct_tolerance if metadata.pct_tolerance is not None else _half_unit(pct) for pct in percentages if pct is not None), Decimal(0))
                        if sum((pct for pct in percentages if pct is not None), Decimal(0)) > Decimal(100) + tolerance:
                            _invalid(f"Row {line}: {pref} classified Vth percentages exceed 100 beyond report precision.")
                if "comb_drv_d4_plus_pct" in reported:
                    for pref in SPLIT_CELL_GROUPS:
                        percentages = [reported[f"{pref}_drv_{d}_pct"] for d in SPLIT_DRIVE_GROUP_NAMES]
                        tolerance = sum((metadata.pct_tolerance if metadata.pct_tolerance is not None else _half_unit(pct) for pct in percentages if pct is not None), Decimal(0))
                        if sum((pct for pct in percentages if pct is not None), Decimal(0)) > Decimal(100) + tolerance:
                            _invalid(f"Row {line}: {pref} classified drive percentages exceed 100 beyond report precision.")
                if row_has_power:
                    active_identities = POWER_IDENTITIES + (SPLIT_POWER_IDENTITIES if has_split_power else ())
                    power_half_units = {
                        key: _half_unit(values[key]) for key in active_power_fields
                    } if metadata.power_tolerance_mw is None else None
                    for lhs, rhs in active_identities:
                        tolerance = metadata.power_tolerance_mw
                        if tolerance is None:
                            tolerance = sum((power_half_units[key] for key in (lhs, *rhs)), Decimal(0))
                        if abs(values[lhs] - sum((values[key] for key in rhs), Decimal(0))) > tolerance:
                            _invalid(f"Row {line}: power identity for {lhs} exceeds report-rounding tolerance.")
                row["quality"] = {"vth_unclassified_cnt": logic - vt_sum, "drive_unclassified_cnt": logic - drive_sum, "unavailable_ratios": unavailable}
                row["reported_pct"] = reported
                quality_totals["vth_undercoverage_rows"] += int(vt_sum < logic)
                quality_totals["drive_undercoverage_rows"] += int(drive_sum < logic)
                quality_totals["unavailable_ratio_count"] += len(unavailable)
                quality_totals["zero_logic_area_rows"] += int(values["logic_area"] == 0)
            rows[path] = row
    except csv.Error as exc:
        raise DomainError("CSV quoting or record syntax is invalid.", code="invalid_csv") from exc
    if len(root_paths) != 1:
        _invalid("CSV must contain exactly one level=0 design root.")
    root_path = root_paths[0]
    if any(path != root_path and not path.startswith(root_path + separator) for path in rows):
        _invalid("Every hierarchy path must belong to the single design root.")
    has_power = bool(has_power)
    conditions, missing = _conditions(corner, metadata)
    root = rows[root_path]
    root_summary = {"hier_name": root_path, "level": 0, "metrics": {key: root[key] for key in active_count_fields + active_area_fields + active_pct_fields + active_power_fields}, "quality": root["quality"]}
    structure = {path: {key: row[key] for key in active_structure_fields} for path, row in rows.items()}
    contract = {
        "version": 1, "metadata": metadata.model_dump(mode="python"),
        "encoding": "utf-8-sig", "headers": header,
        "has_power": has_power, "data_mode": "area_power" if has_power else "area_only",
        "percentage_basis": "logic_area", "percentage_scale": 100, "percentage_rounding": "explicit_tolerance" if metadata.pct_tolerance is not None else "half_last_reported_digit",
        "power_rounding": "explicit_identity_tolerance_mw" if metadata.power_tolerance_mw is not None else "sum_of_half_last_reported_digits",
        "structural_metadata": structural_metadata(metadata),
        "required_analysis_conditions": ["mode", "clocks", "activity", "rc", "tool", "voltage_domains"],
    }
    # Store only bounded unclassified-cell samples in validation_report JSONB;
    # zero-logic-area rows deterministically imply unavailable ratios without repeating 26-col lists per row.
    _MAX_QUALITY_SAMPLES = 50
    quality_samples: dict[str, dict[str, Any]] = {}
    quality_truncated = False
    for path, row in rows.items():
        q = row["quality"]
        if q["vth_unclassified_cnt"] or q["drive_unclassified_cnt"]:
            if len(quality_samples) < _MAX_QUALITY_SAMPLES:
                quality_samples[path] = {
                    "vth_unclassified_cnt": q["vth_unclassified_cnt"],
                    "drive_unclassified_cnt": q["drive_unclassified_cnt"],
                }
            else:
                quality_truncated = True
    report = {
        "valid": True, "row_count": len(rows), "has_power": has_power,
        "data_mode": "area_power" if has_power else "area_only",
        **quality_totals, "missing_conditions": missing if has_power else [],
        "quality": quality_samples,
        **({"quality_truncated": True} if quality_truncated else {}),
    }
    stored_blob = data if is_daap_pack(data) else encode_daap_standalone(original, gzip_fallback=compressed)
    return ParsedCSV(rows, root_path, root_summary, stored_blob, original, digest(structure), corner, conditions, digest(conditions), has_power and not missing, contract, report, len(rows), has_power=has_power)
