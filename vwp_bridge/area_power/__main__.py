"""Start the VWP upload API and its lifespan-owned DB processing together."""
from __future__ import annotations

import argparse

import uvicorn

from common.sanity_common import ReviewError
from vwp_bridge.concurrency import MAX_AREA_POWER_WORKERS, resolve_worker_count


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--host', default='127.0.0.1', help='Bind address (default: 127.0.0.1)')
    parser.add_argument('--port', type=int, default=8000, help='HTTP port (default: 8000)')
    parser.add_argument(
        '--workers',
        type=int,
        default=None,
        help='Parallel uvicorn worker processes for HTTP parsing and DB jobs (default: AREA_POWER_WORKERS or auto up to 4)',
    )
    args = parser.parse_args(argv)
    if not 1 <= args.port <= 65535:
        parser.error('--port must be between 1 and 65535')
    try:
        workers = resolve_worker_count(
            args.workers,
            'AREA_POWER_WORKERS',
            default_cap=4,
            maximum=MAX_AREA_POWER_WORKERS,
        )
    except ReviewError as exc:
        parser.error(str(exc))
    uvicorn.run(
        'vwp_bridge.area_power.app:create_app',
        factory=True,
        host=args.host,
        port=args.port,
        workers=workers,
    )


if __name__ == '__main__':
    main()
