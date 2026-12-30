"""Stateless, cached multi-version hierarchy observation engine for one block."""
from __future__ import annotations

from collections import OrderedDict
from dataclasses import dataclass
from decimal import Decimal, localcontext
from hashlib import sha256
import os
import threading
from typing import Any
from uuid import UUID

from common.area_power.csv_input import ObservedCSV
from common.area_power.errors import DomainError
from common.area_power.layered_csv import load_base_upload
from common.design_steps import design_stages_match
from .groups import (
    D,
    POWER,
    STD_UTIL_METRICS,
    parse_upload,
)
from .metrics import known_metadata, metric_value
from .observations import (
    DEFAULT_OBSERVED,
    MAX_OBSERVED,
    OBSERVABLE,
    validate_frozen_upload,
)

MAX_MULTI_UPLOADS = 12
MIN_MULTI_UPLOADS = 2


def _sha_hex(val: Any) -> str:
    if isinstance(val, (bytes, bytearray, memoryview)):
        return bytes(val).hex()
    return str(val or "")


def multi_node_id(path: str) -> str:
    return sha256(path.encode("utf-8")).hexdigest()


@dataclass
class MultiVersionView:
    """Cached union hierarchy across a set of ready uploads in the same block."""

    # Ordered canonically by upload_id string for order-independent cache hits.
    upload_ids: tuple[str, ...]
    uploads: tuple[dict[str, Any], ...]
    parsed: tuple[Any, ...]
    metas: tuple[Any, ...]
    separator: str
    paths: list[str]
    node_ids: list[str]
    parents: list[str | None]
    depths: list[int]
    sizes: list[Decimal | None]
    order: list[int]
    children: dict[str | None, list[int]]
    id_to_index: dict[str, int]


_MULTI_VIEW_CACHE: OrderedDict[tuple[str, tuple[tuple[str, ...], ...]], MultiVersionView] = OrderedDict()
_MULTI_VIEW_LOCK = threading.Lock()
_MULTI_VIEW_BUILDING: dict[tuple[str, tuple[tuple[str, ...], ...]], threading.Lock] = {}
MULTI_VIEW_CACHE_SIZE = max(1, min(8, int(os.environ.get("AREA_POWER_MULTI_VIEW_CACHE_SIZE", "4"))))


def _multi_precision(parsed_list: list[Any]) -> int:
    highest, lowest, max_rows = 0, 0, 0
    for parsed in parsed_list:
        if not parsed:
            continue
        max_rows = max(max_rows, len(parsed.rows))
        if isinstance(parsed, ObservedCSV):
            highest = max(highest, parsed.numeric_highest)
            lowest = min(lowest, parsed.numeric_lowest)
            continue
        for row in parsed.rows.values():
            for value in row.values():
                if isinstance(value, (D, int)):
                    decimal = D(value)
                    highest = max(highest, decimal.adjusted())
                    lowest = min(lowest, decimal.as_tuple().exponent)
    return max(80, highest - lowest + len(str(max_rows)) + 40)


def _upload_meta_summary(upload: dict[str, Any], parsed: Any, meta: Any, *, floorplan_source: str | None = None) -> dict[str, Any]:
    return {
        "id": upload["id"],
        "project_id": upload["project_id"],
        "block_id": upload["block_id"],
        "version_id": upload["version_id"],
        "snapshot_id": upload.get("snapshot_id"),
        "has_power": bool(getattr(parsed, "has_power", True)),
        "conditions_complete": bool(getattr(parsed, "conditions_complete", False)),
        "condition_key": _sha_hex(getattr(parsed, "condition_key", upload.get("condition_key"))),
        "hierarchy_separator": meta.hierarchy_separator,
        "design_stage": meta.design_stage if known_metadata(meta.design_stage) else None,
        "area_unit": meta.area_unit if known_metadata(meta.area_unit) else None,
        "area_basis": meta.area_basis if known_metadata(meta.area_basis) else None,
        "library": meta.library if known_metadata(meta.library) else None,
        "classification": meta.classification if known_metadata(meta.classification) else None,
        "constraint_context": meta.constraint_context if known_metadata(meta.constraint_context) else None,
        "floorplan_source": floorplan_source,
    }


def _build_multi_view(
    db: Any,
    settings: Any,
    canonical_refs: list[tuple[dict[str, Any], dict[str, Any] | None]],
) -> MultiVersionView:
    upload_ids: list[str] = []
    uploads_meta: list[dict[str, Any]] = []
    parsed_list: list[Any] = []
    metas: list[Any] = []

    with db.connect() as conn:
        raw_pairs: list[tuple[dict[str, Any], dict[str, Any] | None]] = []
        for ref, base_ref in canonical_refs:
            uid = UUID(str(ref["id"]))
            upload = db.upload(conn, uid, include_blob=True)
            validate_frozen_upload(ref, upload)
            base_upload = load_base_upload(db, conn, upload)
            if base_ref is not None or base_upload is not None:
                validate_frozen_upload(base_ref, base_upload)
            raw_pairs.append((upload, base_upload))

    for upload, base_upload in raw_pairs:
        parsed, meta = parse_upload(upload, settings, observations=True, base_upload=base_upload)
        upload_ids.append(str(upload["id"]))
        uploads_meta.append({k: v for k, v in upload.items() if k != "csv_gzip"})
        parsed_list.append(parsed)
        metas.append(meta)

    separators = {meta.hierarchy_separator for meta in metas}
    if len(separators) != 1:
        raise DomainError(
            "Selected versions use different hierarchy separators and cannot be combined directly.",
            code="hierarchy_separator_mismatch",
            status_code=422,
        )
    separator = next(iter(separators))

    # Union of all literal hierarchy paths across the selected versions.
    path_set: set[str] = set()
    for parsed in parsed_list:
        path_set.update(parsed.rows.keys())

    paths = sorted(path_set)
    node_ids = [multi_node_id(path) for path in paths]
    path_to_idx = {path: idx for idx, path in enumerate(paths)}
    id_to_index = {nid: idx for idx, nid in enumerate(node_ids)}

    parents: list[str | None] = [None] * len(paths)
    parent_idx: list[int | None] = [None] * len(paths)
    for idx, path in enumerate(paths):
        cur = path
        while separator in cur:
            cur = cur.rsplit(separator, 1)[0]
            p_idx = path_to_idx.get(cur)
            if p_idx is not None:
                parents[idx] = node_ids[p_idx]
                parent_idx[idx] = p_idx
                break

    depths: list[int] = [-1] * len(paths)
    for idx in range(len(paths)):
        if depths[idx] >= 0:
            continue
        trail: list[int] = []
        node: int | None = idx
        while node is not None and depths[node] < 0:
            trail.append(node)
            node = parent_idx[node]
        base_depth = depths[node] + 1 if node is not None else 0
        for step, item in enumerate(reversed(trail)):
            depths[item] = base_depth + step

    sizes: list[Decimal | None] = [None] * len(paths)
    for idx, path in enumerate(paths):
        max_area: Decimal | None = None
        for parsed in parsed_list:
            row = parsed.rows.get(path)
            if row is None:
                continue
            val = row.get("total_area")
            if val is not None:
                dec = D(val)
                if max_area is None or dec > max_area:
                    max_area = dec
        sizes[idx] = max_area

    order = sorted(
        range(len(paths)),
        key=lambda idx: (sizes[idx] is None, -(sizes[idx] or D(0)), paths[idx]),
    )
    children: dict[str | None, list[int]] = {}
    for idx in order:
        children.setdefault(parents[idx], []).append(idx)

    return MultiVersionView(
        upload_ids=tuple(upload_ids),
        uploads=tuple(uploads_meta),
        parsed=tuple(parsed_list),
        metas=tuple(metas),
        separator=separator,
        paths=paths,
        node_ids=node_ids,
        parents=parents,
        depths=depths,
        sizes=sizes,
        order=order,
        children=children,
        id_to_index=id_to_index,
    )


def multi_version_view(
    db: Any,
    settings: Any,
    upload_refs: list[tuple[dict[str, Any], dict[str, Any] | None]],
) -> MultiVersionView:
    """Parse and index a set of uploads once per process (order-independent key)."""
    canonical = sorted(upload_refs, key=lambda pair: str(pair[0]["id"]))
    schema = str(getattr(settings, "db_schema", "") or "")
    key = (
        schema,
        tuple(
            (
                str(ref["id"]),
                _sha_hex(ref.get("original_sha256")),
                _sha_hex(ref.get("condition_key")),
                _sha_hex(ref.get("structure_digest")),
                str(ref.get("input_contract_sha256") or ""),
                str(base_ref["id"]) if base_ref is not None else "",
                _sha_hex(base_ref.get("original_sha256")) if base_ref is not None else "",
                _sha_hex(base_ref.get("condition_key")) if base_ref is not None else "",
                _sha_hex(base_ref.get("structure_digest")) if base_ref is not None else "",
                str(base_ref.get("input_contract_sha256") or "") if base_ref is not None else "",
            )
            for ref, base_ref in canonical
        ),
    )
    with _MULTI_VIEW_LOCK:
        cached = _MULTI_VIEW_CACHE.get(key)
        if cached is not None:
            _MULTI_VIEW_CACHE.move_to_end(key)
            return cached
        building = _MULTI_VIEW_BUILDING.setdefault(key, threading.Lock())
    try:
        with building:
            with _MULTI_VIEW_LOCK:
                cached = _MULTI_VIEW_CACHE.get(key)
                if cached is not None:
                    return cached
            view = _build_multi_view(db, settings, canonical)
            with _MULTI_VIEW_LOCK:
                _MULTI_VIEW_CACHE[key] = view
                while len(_MULTI_VIEW_CACHE) > MULTI_VIEW_CACHE_SIZE:
                    _MULTI_VIEW_CACHE.popitem(last=False)
            return view
    finally:
        with _MULTI_VIEW_LOCK:
            if _MULTI_VIEW_BUILDING.get(key) is building:
                _MULTI_VIEW_BUILDING.pop(key, None)


def _metadata_warnings(metas: list[Any], parsed_list: list[Any], std_utils: list[Any]) -> dict[str, Any]:
    has_power_flags = [bool(getattr(p, "has_power", True)) for p in parsed_list]
    power_available = all(has_power_flags)
    some_area_only = any(not flag for flag in has_power_flags)
    power_conditions_complete = all(
        bool(getattr(p, "conditions_complete", False))
        for p, hp in zip(parsed_list, has_power_flags)
        if hp
    )
    power_cond_keys = {
        _sha_hex(getattr(p, "condition_key", b""))
        for p, hp in zip(parsed_list, has_power_flags)
        if hp
    }
    power_conditions_differ = len(power_cond_keys) > 1

    # Structural comparability checks mirroring common/area_power/analysis/metrics.py
    def _stage_differs() -> bool:
        stages = [m.design_stage for m in metas]
        if any(not known_metadata(s) for s in stages):
            return True
        first = stages[0]
        return any(not design_stages_match(first, s) for s in stages[1:])

    def _field_differs(field: str) -> bool:
        vals = [getattr(m, field) for m in metas]
        if any(not known_metadata(v) for v in vals):
            return True
        first = vals[0]
        return any(v != first for v in vals[1:])

    library_or_class_differs = _field_differs("library") or _field_differs("classification")
    structural_differs = (
        _stage_differs()
        or _field_differs("constraint_context")
        or library_or_class_differs
        or _field_differs("area_unit")
        or _field_differs("area_basis")
    )
    fp_sources = [u.source for u in std_utils if u is not None]
    floorplan_source_differs = len(set(fp_sources)) > 1
    return {
        "power_available": power_available,
        "some_area_only": some_area_only,
        "power_conditions_complete": power_conditions_complete,
        "power_conditions_differ": power_conditions_differ,
        "library_or_classification_differs": library_or_class_differs,
        "structural_metadata_differs": structural_differs,
        "floorplan_source_differs": floorplan_source_differs,
    }


def multi_version_observations(
    db: Any,
    settings: Any,
    ordered_upload_ids: list[UUID],
    upload_refs: list[tuple[dict[str, Any], dict[str, Any] | None]],
    *,
    offset: int = 0,
    limit: int = 200,
    search: str = "",
    parent: str | None = None,
    metrics: list[str] | None = None,
    min_area: Decimal | None = None,
) -> dict[str, Any]:
    """Return a paginated hierarchy slice across N versions of the same block."""
    if len(ordered_upload_ids) < MIN_MULTI_UPLOADS or len(ordered_upload_ids) > MAX_MULTI_UPLOADS:
        raise DomainError(
            f"Multi-version comparison requires between {MIN_MULTI_UPLOADS} and {MAX_MULTI_UPLOADS} uploads.",
            code="invalid_upload_count",
        )
    if not isinstance(offset, int) or not isinstance(limit, int) or offset < 0 or limit < 1 or limit > 500:
        raise DomainError("Observation pagination requires offset >= 0 and limit 1..500.", code="invalid_pagination")
    metric_tuple = tuple(dict.fromkeys(metrics or DEFAULT_OBSERVED))
    unknown = [m for m in metric_tuple if m not in OBSERVABLE]
    if unknown or len(metric_tuple) > MAX_OBSERVED:
        raise DomainError(
            f"Observation metrics must be at most {MAX_OBSERVED} of: " + ", ".join(OBSERVABLE),
            code="invalid_observation_metrics",
        )
    if min_area is not None and (not isinstance(min_area, Decimal) or not min_area.is_finite() or min_area < 0):
        raise DomainError("Area threshold must be a finite number >= 0.", code="invalid_area_threshold")

    view = multi_version_view(db, settings, upload_refs)
    pos_by_id = {uid: i for i, uid in enumerate(view.upload_ids)}
    perm = [pos_by_id[str(uid)] for uid in ordered_upload_ids]

    ordered_uploads = [view.uploads[i] for i in perm]
    ordered_parsed = [view.parsed[i] for i in perm]
    ordered_metas = [view.metas[i] for i in perm]

    shown = (
        (lambda idx: True)
        if not min_area
        else (lambda idx: view.sizes[idx] is None or view.sizes[idx] >= min_area)
    )
    needle = search.strip().casefold()
    tree_mode = False
    if needle:
        candidates = [idx for idx in view.order if needle in view.paths[idx].casefold()]
    elif parent is not None:
        if parent and parent not in view.id_to_index:
            raise DomainError(
                "The requested hierarchy node is not part of this comparison.",
                code="unknown_hierarchy_node",
                status_code=404,
            )
        candidates = view.children.get(parent or None, [])
        tree_mode = True
    else:
        candidates = view.order

    selected = candidates if tree_mode and not parent else [idx for idx in candidates if shown(idx)]
    page_indices = selected[offset:offset + limit]
    total_count = len(selected)

    std_utils: list[Any] = [None] * len(ordered_uploads)
    if any(m in STD_UTIL_METRICS for m in metric_tuple):
        from common.floorplan.std_utilization import load_floorplan_std_util_context

        for slot, (u, parsed, meta) in enumerate(zip(ordered_uploads, ordered_parsed, ordered_metas)):
            ctx = load_floorplan_std_util_context(db, u)
            std_utils[slot] = ctx
            if ctx is not None:
                batch_targets = [
                    ([view.paths[idx]], parsed.root_path, meta.hierarchy_separator)
                    for idx in page_indices
                    if view.paths[idx] in parsed.rows
                ]
                if batch_targets:
                    ctx.evaluate_paths_batch(batch_targets)

    precision = _multi_precision(ordered_parsed)
    items: list[dict[str, Any]] = []
    with localcontext() as ctx:
        ctx.prec = precision
        for idx in page_indices:
            path = view.paths[idx]
            nid = view.node_ids[idx]
            present = [path in parsed.rows for parsed in ordered_parsed]
            values: dict[str, list[Any]] = {}
            for metric in metric_tuple:
                series: list[Any] = []
                if metric in STD_UTIL_METRICS:
                    for slot, (parsed, meta, is_present) in enumerate(zip(ordered_parsed, ordered_metas, present)):
                        util_ctx = std_utils[slot]
                        if not is_present or util_ctx is None:
                            series.append(None)
                            continue
                        meas = util_ctx.get([path], parsed.root_path, meta.hierarchy_separator)
                        if meas is None:
                            series.append(None)
                        elif metric == "std_util_pct":
                            series.append(meas.total_util_pct)
                        elif metric == "std_self_util_pct":
                            series.append(meas.self_util_pct)
                        elif metric == "fp_comb_util_pct":
                            series.append(meas.comb_util_pct)
                        elif metric == "fp_ff_util_pct":
                            series.append(meas.ff_util_pct)
                        elif metric == "fp_comb_area":
                            series.append(meas.comb_area_um2)
                        elif metric == "fp_ff_area":
                            series.append(meas.ff_area_um2)
                        elif metric == "fp_ff_area_pct":
                            series.append(meas.ff_area_share_pct)
                        else:
                            series.append(None)
                elif metric in POWER:
                    for parsed, is_present in zip(ordered_parsed, present):
                        if not is_present or not getattr(parsed, "has_power", True):
                            series.append(None)
                        else:
                            val, _, _ = metric_value(parsed.rows, [path], metric)
                            series.append(val)
                else:
                    for parsed, is_present in zip(ordered_parsed, present):
                        if not is_present:
                            series.append(None)
                        else:
                            val, _, _ = metric_value(parsed.rows, [path], metric)
                            series.append(val)
                values[metric] = series

            child_indices = view.children.get(nid, [])
            visible_children = sum(1 for c_idx in child_indices if shown(c_idx))
            hidden_children = len(child_indices) - visible_children
            items.append({
                "node_id": nid,
                "path": path,
                "parent_id": view.parents[idx],
                "depth": view.depths[idx],
                "child_count": visible_children,
                "hidden_child_count": hidden_children,
                "present": present,
                "values": values,
            })

    upload_summaries = [
        _upload_meta_summary(
            u, parsed, meta,
            floorplan_source=(std_utils[slot].source if std_utils[slot] is not None else None),
        )
        for slot, (u, parsed, meta) in enumerate(zip(ordered_uploads, ordered_parsed, ordered_metas))
    ]
    return {
        "uploads": upload_summaries,
        "warnings": _metadata_warnings(ordered_metas, ordered_parsed, std_utils),
        "hierarchy_separator": view.separator,
        "metrics": list(metric_tuple),
        "min_area": min_area,
        "parent": parent if tree_mode else None,
        "search": search,
        "offset": offset,
        "limit": limit,
        "total_paths": total_count,
        "hidden_paths": len(candidates) - total_count,
        "items": items,
    }
