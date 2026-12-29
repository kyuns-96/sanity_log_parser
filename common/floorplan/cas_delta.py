"""Universal block-aware raw-space binary delta (`DAFPDLT1` v1) facade.

Eagerly exports pure-codec symbols from `cas_delta_codec` (zero `psycopg` imports) and lazily loads
DB reader/writer symbols from `cas_delta_reader` and `cas_delta_writer` on demand so even importing
`common.floorplan.cas_delta` in `psycopg`-free VWP environments succeeds cleanly.
"""
from __future__ import annotations

from typing import Any

from .cas_delta_codec import (
    CAS_DELTA_LEAF_REANCHOR_RATIO,
    CAS_DELTA_MAGIC,
    CAS_DELTA_MAX_DEPTH,
    CAS_DELTA_MAX_HOPS,
    CAS_DELTA_MAX_RATIO,
    CAS_DELTA_MIN_PART_BYTES,
    CAS_DELTA_PACK_FAMILIES,
    CAS_REVERSE_DELTA_DEFAULT_STRIDE,
    _build_sketch_inverted_index,
    _match_best_l0_target,
    compute_cas_part_sketch,
    compute_cas_part_sketches_batch,
    encode_cas_delta,
    encode_cas_delta_batch,
    inspect_cas_delta_header,
    is_bridge_server_delta_enabled,
    is_cas_delta_bytes,
    is_cas_delta_enabled,
    is_cas_delta_metadata,
    reconstruct_cas_delta_chain,
    reconstruct_cas_delta_chains_batch,
    sketch_overlap_score,
)

_READER_EXPORTS = frozenset(
    {
        "_fetch_artifact_row_for_delta",
        "_fetch_artifact_rows_batch_for_delta",
        "cas_delta_cache_stats",
        "clear_cas_delta_cache",
        "expand_transitive_delta_references",
        "resolve_cas_artifact_bytes",
        "resolve_cas_artifacts_batch",
    }
)

_WRITER_EXPORTS = frozenset(
    {
        "apply_reverse_deltas_batch",
        "load_delta_candidates",
        "load_l0_reverse_targets",
        "plan_index_reverse_delta",
        "plan_reverse_deltas",
        "try_delta_compress_for_storage",
    }
)


def __getattr__(name: str) -> Any:
    if name in _READER_EXPORTS:
        from . import cas_delta_reader as _reader

        val = getattr(_reader, name)
        globals()[name] = val
        return val
    if name in _WRITER_EXPORTS:
        from . import cas_delta_writer as _writer

        val = getattr(_writer, name)
        globals()[name] = val
        return val
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")


__all__ = [
    "CAS_DELTA_LEAF_REANCHOR_RATIO",
    "CAS_DELTA_MAGIC",
    "CAS_DELTA_MAX_DEPTH",
    "CAS_DELTA_MAX_HOPS",
    "CAS_DELTA_MAX_RATIO",
    "CAS_DELTA_MIN_PART_BYTES",
    "CAS_DELTA_PACK_FAMILIES",
    "CAS_REVERSE_DELTA_DEFAULT_STRIDE",
    "apply_reverse_deltas_batch",
    "cas_delta_cache_stats",
    "clear_cas_delta_cache",
    "compute_cas_part_sketch",
    "compute_cas_part_sketches_batch",
    "encode_cas_delta",
    "encode_cas_delta_batch",
    "expand_transitive_delta_references",
    "inspect_cas_delta_header",
    "is_bridge_server_delta_enabled",
    "is_cas_delta_bytes",
    "is_cas_delta_enabled",
    "is_cas_delta_metadata",
    "load_delta_candidates",
    "load_l0_reverse_targets",
    "plan_index_reverse_delta",
    "plan_reverse_deltas",
    "reconstruct_cas_delta_chain",
    "reconstruct_cas_delta_chains_batch",
    "resolve_cas_artifact_bytes",
    "resolve_cas_artifacts_batch",
    "sketch_overlap_score",
    "try_delta_compress_for_storage",
]
