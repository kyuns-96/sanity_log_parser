"""Run persisted OA AI jobs for the assigned worker site (oa or vwp); no additional HTTP server."""
from __future__ import annotations

import argparse
import signal
import sys
import time
import threading
from uuid import uuid4

from common.sanity_common import ReviewError
from common.sanity_config import load_environment
from common.sanity_db import Database
from oa.sanity_access import AccessStore, administrator_id
from oa.sanity_ai_jobs import run_once
from oa.sanity_ai_model import OAAdvisor, OASettings
from oa.sanity_production_workspace import ProductionWorkspaceStore


_CONFIG_ERROR_CODES = frozenset((
    "AUTHORIZATION_NOT_IMPLEMENTED",
    "AUTHORIZATION_CONFIG",
    "AI_WORKER_SITE",
))


def main(argv=None):
    parser = argparse.ArgumentParser(description="Run persisted OA AI jobs with complete bounded inputs")
    parser.add_argument("--once", action="store_true", help="Process at most one preparation/call/batch step and exit")
    parser.add_argument("--interval", type=int, default=2, help="Idle polling seconds (1..300, default 2)")
    parser.add_argument("--site", choices=("oa", "vwp"), default="vwp", help="Actual worker placement (oa or vwp)")
    args = parser.parse_args(argv)
    if not 1 <= args.interval <= 300:
        parser.error("--interval must be between 1 and 300")
    try:
        settings = load_environment()
        admin = administrator_id(settings)
        if admin is None:
            raise ReviewError("AUTHORIZATION_NOT_IMPLEMENTED", "Production authorization is required")
        legacy = OASettings.from_env(settings)
        advisor = OAAdvisor(legacy) if legacy.enabled else None

        def workspace(db):
            return ProductionWorkspaceStore(db, AccessStore(db, admin))

        from common.sanity_ai_execution import executing_on
        from oa.sanity_ai_monitor import heartbeat
        from oa.sanity_ai_scheduler import Scheduler,executing_job,work_loop
        factory=lambda:Database('oa')
        scheduler=Scheduler(factory,str(uuid4()),args.site)
        stop=threading.Event()
        if threading.current_thread() is threading.main_thread():
            for sig in (signal.SIGTERM, signal.SIGINT):
                signal.signal(sig, lambda *_: stop.set())
        def health_loop():
            with executing_on(args.site):
                while not stop.wait(30):
                    try:
                        heartbeat();scheduler.renew()
                    except Exception:pass
        published = None
        with executing_on(args.site):
            heartbeat()
            if not args.once:threading.Thread(target=health_loop,daemon=True,name="ai-worker-heartbeat").start()
            def tick():
                nonlocal published
                if args.site == "vwp" and (published is None or time.monotonic() - published >= 300):
                    try:
                        from oa.sanity_vwp_inference import publish_catalog
                        publish_catalog()
                        published = time.monotonic()
                    except Exception as exc:
                        code = exc.code if isinstance(exc, ReviewError) else type(exc).__name__
                        print("code=VWP_CATALOG_" + code, file=sys.stderr, flush=True)
                try:
                    from common.area_power.config import Settings as AreaSettings
                    from common.area_power.db import Database as AreaDatabase
                    from oa.floorplan.auto_placement_worker import process_one_queued_placement_job
                    ap_settings = AreaSettings.from_env()
                    ap_db = AreaDatabase(ap_settings)
                    fp_res = process_one_queued_placement_job(
                        ap_db,
                        ap_settings.db_schema,
                        scheduler.owner,
                        advisor=advisor,
                    )
                    if fp_res:
                        print("status=" + fp_res["status"] + (" code=" + fp_res["error"] if fp_res.get("error") else ""), flush=True)
                except Exception:
                    pass
            def process(identity):
                with executing_on(args.site),executing_job(identity,scheduler.owner):
                    return run_once(factory,workspace,advisor,job_id=identity)
            def report(result):
                if result:
                    # IDs, input text, credentials and driver/model exceptions are
                    # not printed. Full provenance remains in the authorized DB.
                    print("status=" + result["status"] + (" code=" + result["error"] if result.get("error") else ""), flush=True)
            work_loop(scheduler,process,stop,args.interval,once=args.once,on_tick=tick,on_result=report,
                      on_error=lambda code:print('code='+code,file=sys.stderr,flush=True))
            return 0
    except ReviewError as error:
        print("code=" + error.code, file=sys.stderr, flush=True)
        return 2 if error.code in _CONFIG_ERROR_CODES else 1
    except KeyboardInterrupt:
        return 130
    except Exception:
        print("code=AI_WORKER_FAILED", file=sys.stderr, flush=True)
        return 1
    finally:
        if "stop" in locals():stop.set()


if __name__ == "__main__":
    raise SystemExit(main())
