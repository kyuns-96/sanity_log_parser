"""Common Timing / STA contracts, parsers, QoR aggregation, and `DATIM1` v1 binary pack."""
from common.timing.binary_pack import (
    DATIM_CODEC_GZIP,
    DATIM_KIND_BUNDLE,
    DATIM_KIND_ENDPOINTS,
    DATIM_KIND_TRACES,
    DATIM_MAGIC,
    encode_timing_pack,
    is_datim_pack,
    unpack_timing_pack_header,
)
from common.timing.models import (
    ALLOWED_CHECK_TYPES,
    SLACK_HISTOGRAM_LABELS,
    TimingDrvSummary,
    TimingEndpointRow,
    TimingPathGroupQor,
    TimingPathStage,
    TimingPathTrace,
    TimingSpecInput,
)
from common.timing.parsers import (
    build_qor_from_endpoints,
    parse_endpoints_csv,
    parse_native_report_qor,
    parse_native_report_timing,
    parse_paths_jsonl,
    parse_qor_csv,
)
from common.timing.summary import (
    aggregate_timing_kpis,
    bucket_slack_ps,
    evaluate_timing_spec,
)

__all__ = [
    "ALLOWED_CHECK_TYPES",
    "DATIM_CODEC_GZIP",
    "DATIM_KIND_BUNDLE",
    "DATIM_KIND_ENDPOINTS",
    "DATIM_KIND_TRACES",
    "DATIM_MAGIC",
    "SLACK_HISTOGRAM_LABELS",
    "TimingDrvSummary",
    "TimingEndpointRow",
    "TimingPathGroupQor",
    "TimingPathStage",
    "TimingPathTrace",
    "TimingSpecInput",
    "aggregate_timing_kpis",
    "bucket_slack_ps",
    "build_qor_from_endpoints",
    "encode_timing_pack",
    "evaluate_timing_spec",
    "is_datim_pack",
    "parse_endpoints_csv",
    "parse_native_report_qor",
    "parse_native_report_timing",
    "parse_paths_jsonl",
    "parse_qor_csv",
    "unpack_timing_pack_header",
]
