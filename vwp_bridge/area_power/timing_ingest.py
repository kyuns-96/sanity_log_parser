"""Compatibility re-export of shared Timing / STA ingestion helpers."""
from __future__ import annotations

from common.timing.ingest import (
    TimingPackIngestInput,
    TimingSummaryIngestInput,
    _timing_version_dedupe_key,
    _upsert_timing_summary,
    ingest_timing_pack,
    ingest_timing_summary,
)

__all__ = [
    "TimingPackIngestInput",
    "TimingSummaryIngestInput",
    "_timing_version_dedupe_key",
    "_upsert_timing_summary",
    "ingest_timing_pack",
    "ingest_timing_summary",
]
