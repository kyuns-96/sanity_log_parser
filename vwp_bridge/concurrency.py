"""Shared multiprocessing configuration and registry transport for VWP-bridge."""
from __future__ import annotations

import importlib
import multiprocessing
import os
import pickle

from common.sanity_common import ReviewError
from common.sanity_parsers import ParserRegistry

MAX_PARSE_WORKERS = 16
MAX_SUBMISSION_WORKERS = 8
MAX_AREA_POWER_WORKERS = 16

CORPORATE_REGISTRY_FACTORY = "vwp_bridge.integration.corporate_parsers:create_parser_registry"
_ALLOWED_FACTORY_PREFIXES = ("vwp_bridge.integration.",)


def resolve_worker_count(
    explicit: int | None,
    env_name: str,
    *,
    default_cap: int,
    maximum: int,
    divisor: int = 1,
) -> int:
    """Resolve a bounded worker count from CLI argument, environment variable, or CPU budget."""
    raw = explicit
    if raw is None:
        env_val = os.environ.get(env_name, "").strip()
        if env_val:
            try:
                raw = int(env_val)
            except ValueError as exc:
                raise ReviewError("INVALID_REQUEST", f"{env_name} must be an integer between 1 and {maximum}") from exc
        else:
            cpus = max(1, os.cpu_count() or 1)
            return max(1, min(default_cap, max(1, cpus // max(1, divisor))))
    if isinstance(raw, bool) or not isinstance(raw, int) or not 1 <= raw <= maximum:
        raise ReviewError("INVALID_REQUEST", f"Worker count must be between 1 and {maximum}")
    return raw


def load_registry_factory(spec: str) -> ParserRegistry:
    """Load an allowlisted parser registry factory (`module:callable`) inside a worker process."""
    if not isinstance(spec, str) or ":" not in spec:
        raise ReviewError("PARSER_REGISTRATION_ERROR", "Invalid parser registry factory specification")
    module_name, func_name = spec.split(":", 1)
    if (
        not any(module_name.startswith(prefix) for prefix in _ALLOWED_FACTORY_PREFIXES)
        or not all(part.isidentifier() for part in module_name.split("."))
        or not func_name.isidentifier()
    ):
        raise ReviewError("PARSER_REGISTRATION_ERROR", "Parser registry factory is outside allowed bridge scope")
    module = importlib.import_module(module_name)
    factory = getattr(module, func_name)
    registry = factory()
    if not isinstance(registry, ParserRegistry):
        raise ReviewError("PARSER_REGISTRATION_ERROR", "Parser registry factory returned invalid object")
    return registry


def prepare_registry_spec(
    registry: ParserRegistry | None,
    registry_factory: str | None = None,
) -> tuple[str, object] | None:
    """Prepare a spawn-safe registry transport spec, or None when in-process fallback is required."""
    if registry_factory is not None:
        return ("factory", registry_factory)
    if registry is None:
        return ("empty", None)
    if isinstance(registry, ParserRegistry) and not getattr(registry, "_parsers", None):
        return ("empty", None)
    try:
        return ("pickle", pickle.dumps(registry))
    except Exception:
        return None


def restore_registry(spec: tuple[str, object]) -> ParserRegistry:
    """Reconstruct a ParserRegistry inside a spawned worker process."""
    kind, payload = spec
    if kind == "empty":
        return ParserRegistry()
    if kind == "factory":
        return load_registry_factory(str(payload))
    if kind == "pickle":
        restored = pickle.loads(payload)
        if not isinstance(restored, ParserRegistry):
            raise ReviewError("PARSER_REGISTRATION_ERROR", "Restored parser registry is invalid")
        return restored
    raise ReviewError("PARSER_REGISTRATION_ERROR", "Unsupported parser registry transport")


def spawn_context():
    """Always use `spawn` so child workers never inherit parent DB sockets or thread locks."""
    return multiprocessing.get_context("spawn")
