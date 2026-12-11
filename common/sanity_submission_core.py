"""Leaf submission validation and identity primitives. Pure stdlib; no DB or company SDK."""
from __future__ import annotations

from pathlib import PurePosixPath
import re
import uuid

from common.sanity_common import ReviewError, digest

COLLECTION_KEYS = {
    "source_namespace", "project_key", "block_key", "net_ver", "submission_revision",
    "layout", "target_eco", "pre_revision", "stage", "profile_id", "profile_version",
}
SOURCE_KEYS = {
    "net_ver", "revision", "layout", "eco", "mode", "execution_ref", "execution_order",
    "source_stage", "tool", "tool_version",
}
HEX = re.compile(r"[0-9a-f]{64}\Z")
ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,99}\Z")
CANONICAL_PROJECT_ID = re.compile(r"project-[0-9a-f]{64}\Z")
CANONICAL_BLOCK_ID = re.compile(r"block-[0-9a-f]{64}\Z")


def catalog_name_id(kind, name, project_id=None):
    """Exact normalized names, unambiguous UTF-8 canonical JSON, native-safe IDs."""
    if kind == "WS_PROJECT":
        return "project-" + digest(["atlas-project-v1", name])
    if kind == "WS_BLOCK" and project_id is not None:
        return "block-" + digest(["atlas-block-v1", project_id, name])
    raise ReviewError("INVALID_REQUEST", "Invalid catalog identity scope")


def is_canonical_project_id(value):
    return isinstance(value, str) and bool(CANONICAL_PROJECT_ID.fullmatch(value))


def is_canonical_block_id(value):
    return isinstance(value, str) and bool(CANONICAL_BLOCK_ID.fullmatch(value))


def canonical_catalog_scope(project_key, block_key):
    """Derive canonical OA WS_PROJECT/WS_BLOCK IDs from names while preserving canonical IDs."""
    raw_project = project_key.strip()
    raw_block = block_key.strip()
    pid = raw_project if is_canonical_project_id(raw_project) else catalog_name_id("WS_PROJECT", raw_project)
    bid = raw_block if is_canonical_block_id(raw_block) else catalog_name_id("WS_BLOCK", raw_block, pid)
    return pid, bid


def check(value, code="INVALID_SUBMISSION", message="Invalid submission contract"):
    if not value:
        raise ReviewError(code, message)


def text(value, maximum=1000):
    return (isinstance(value, str) and 1 <= len(value) <= maximum and bool(value.strip())
            and re.search(r"[\x00-\x1f\x7f]", value) is None)


def identifier(value):
    check(isinstance(value, str) and ID.fullmatch(value))
    return value


def submission_uuid(value):
    try:
        result = str(uuid.UUID(str(value)))
    except (ValueError, TypeError, AttributeError) as exc:
        raise ReviewError("INVALID_SUBMISSION", "A submission UUID is required") from exc
    check(str(value) == result)
    return result


def relative_report(value):
    check(text(value) and value.startswith("reports/") and "\\" not in value)
    path = PurePosixPath(value)
    check(not path.is_absolute() and len(path.parts) >= 2 and str(path) == value
          and not any(p in (".", "..") for p in path.parts))
    return value


def source_version(collection, source):
    eco = source.get("eco_num") if "eco_num" in source else source.get("eco")
    parts = [
        collection["source_namespace"], collection["project_key"], collection["block_key"],
        source["net_ver"], source["revision"], source["layout"],
    ]
    if eco is not None:
        parts.append(eco)
    return "sv-" + digest(parts)


def source_unit(collection, unit):
    source = unit["source"]
    return "su-" + digest([source_version(collection, source), source["eco"], unit["item_id"], source["mode"]])


def source_execution(collection, unit, submission_id=None):
    identity = [source_unit(collection, unit), unit["source"]["execution_ref"]]
    if submission_id is not None:
        identity.append(submission_uuid(submission_id))
    return "sx-" + digest(identity)
