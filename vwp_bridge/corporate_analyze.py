#!/usr/bin/env python3
"""Company parser entry point; uses the existing VWP CLI and storage contracts."""
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from common.sanity_parsers import ParserError
from vwp_bridge.concurrency import CORPORATE_REGISTRY_FACTORY
from vwp_bridge.main import main


def corporate_main(argv=None):
    try:
        from vwp_bridge.integration.corporate_parsers import create_parser_registry
        registry = create_parser_registry()
    except ParserError as exc:
        print("code=" + exc.code, file=sys.stderr)
        return 2
    except Exception:
        print("code=PARSER_FAILED", file=sys.stderr)
        return 2
    return main(argv, parser_registry=registry, registry_factory=CORPORATE_REGISTRY_FACTORY)


if __name__ == "__main__":
    raise SystemExit(corporate_main())
