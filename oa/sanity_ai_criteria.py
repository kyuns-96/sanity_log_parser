"""Load operator-approved checking criteria from an explicitly configured private file.

The model and browser cannot register criteria. This catalog is versioned input,
not a learned decision, a historical case, or an automatic PASS rule. Workers pin
its selected contents and recheck them before publishing an AI suggestion.
"""
import json
import os
from pathlib import Path

from common.sanity_ai_contracts import validate_criteria
from common.sanity_clustering import check
from common.sanity_common import ReviewError
from common.sanity_config import load_environment

MAX_CATALOG_BYTES = 4 * 1024 * 1024
REQUIRED_SCOPE = frozenset(("project_id", "block_id", "item_id", "family", "parser", "rule_version", "layout"))
OPTIONAL_SCOPE = frozenset(("eco", "target_type", "rule_code"))
ALLOWED_SCOPE = REQUIRED_SCOPE | OPTIONAL_SCOPE
_CATALOG_CACHE: dict[tuple[str, int, int], list[dict]] = {}


def _object(pairs):
    result = {}
    for key, value in pairs:
        check(key not in result, "INVALID_AI_CRITERIA")
        result[key] = value
    return result


def _invalid_constant(value):
    raise ReviewError("INVALID_AI_CRITERIA", "Criteria must be strict JSON")


def _load_parsed_catalog(path: str) -> list[dict]:
    check(isinstance(path, str) and "\x00" not in path and Path(path).is_absolute(), "AI_CONFIG")
    try:
        st = os.stat(path)
        cache_key = (path, st.st_mtime_ns, st.st_size)
        cached = _CATALOG_CACHE.get(cache_key)
        if cached is not None:
            return cached
        with Path(path).open("rb") as stream:
            raw = stream.read(MAX_CATALOG_BYTES + 1)
        check(len(raw) <= MAX_CATALOG_BYTES, "INVALID_AI_CRITERIA")
        catalog = json.loads(raw.decode("utf-8"), object_pairs_hook=_object, parse_constant=_invalid_constant)
    except (OSError, UnicodeError, ValueError, RecursionError):
        raise ReviewError("INVALID_AI_CRITERIA", "Cannot read the configured criteria catalog") from None
    check(isinstance(catalog, dict) and set(catalog) == {"schema_version", "criteria"}
          and type(catalog["schema_version"]) is int and catalog["schema_version"] == 1
          and isinstance(catalog["criteria"], list) and len(catalog["criteria"]) <= 10000,
          "INVALID_AI_CRITERIA")
    identities = set()
    for criterion in catalog["criteria"]:
        check(isinstance(criterion, dict) and isinstance(criterion.get("scope"), dict), "INVALID_AI_CRITERIA")
        applies = criterion["scope"]
        keys = set(applies)
        # Support either exact 7-key legacy scope OR reusable global scope (family/item_id + optional rule_code/wildcards).
        has_anchor = bool(keys & {"family", "item_id"})
        check(has_anchor and keys <= ALLOWED_SCOPE, "INVALID_AI_CRITERIA")
        validate_criteria([criterion], applies)
        identity = (criterion["id"], tuple(sorted(applies.items())))
        check(identity not in identities, "INVALID_AI_CRITERIA", "Criteria revisions must not overlap")
        identities.add(identity)
    if len(_CATALOG_CACHE) > 8:
        _CATALOG_CACHE.clear()
    _CATALOG_CACHE[cache_key] = catalog["criteria"]
    return catalog["criteria"]


def _target_rule_codes(context: dict) -> set[str]:
    codes = set()
    report = context.get("report") or {}
    if isinstance(report.get("rule"), str) and report["rule"].strip():
        codes.add(report["rule"].strip())
    for rec in context.get("group_evidence") or report.get("records") or []:
        code = (rec.get("fields") or {}).get("code")
        if isinstance(code, str) and code.strip():
            codes.add(code.strip())
    return codes


def load_criteria(context, settings=None):
    """Return complete applicable criteria; no file means no authoritative criteria.

    Supports both exact 7-key scopes and reusable global scopes (`family`/`item_id`
    with optional `rule_code` or `*` wildcards), cached by file (mtime, size).
    """
    settings = load_environment() if settings is None else settings
    path = settings.get("SANITY_OA_AI_CRITERIA_FILE", "")
    if not path:
        return []
    entries = _load_parsed_catalog(path)
    scope = context.get("scope", {})
    check(isinstance(scope, dict), "INVALID_AI_INPUT")
    target_rules = _target_rule_codes(context)
    selected = []
    for criterion in entries:
        applies = criterion["scope"]
        matched = True
        for key, value in applies.items():
            if value == "*":
                continue
            if key == "rule_code":
                if value not in target_rules:
                    matched = False
                    break
            elif scope.get(key) != value:
                matched = False
                break
        if matched:
            selected.append(criterion)
    validate_criteria(selected, scope, rule_codes=target_rules)
    return selected
