#!/usr/bin/env python3
"""Production OA container entry: web server (uvicorn) + supervised mail/AI workers.

`OA_WEB_WORKERS` (process environment) selects how many uvicorn worker processes serve requests:
  unset / "1"  one process (previous behavior)
  "auto"       min(4, CPU count)
  "2".."8"     exactly that many
Each worker is a separate spawned process that imports the whole app, so memory grows roughly
linearly with the count; size it from the measured RSS of one worker. Workers share nothing in
process memory, so the company SSO session/state storage must be shared across processes
(see docker/README.md) before the count is raised above 1.

`OA_MAIL_WORKER` (process environment) controls the single co-located `oa.mail_app` process:
  unset / "auto"  run when AREA_POWER_ENABLED=true and Area DB DSN/schema are set (default)
  "true" / "1"    always run `python -m oa.mail_app` alongside the web server
  "false" / "0"   do not run the mail worker in this container (e.g. separate worker deployment)

`OA_AI_WORKER` (process environment) controls the single co-located `oa.ai_worker --site oa` process:
  unset / "auto"  run when SANITY_ADMIN_USER_ID and OA DB settings are set (default)
  "true" / "1"    always run `python -m oa.ai_worker --site oa` alongside the web server
  "false" / "0"   do not run the OA AI worker in this container (e.g. separate worker deployment)
`OA_AI_WORKER_INTERVAL` (process environment, optional): idle polling seconds (1..300, default 2).

If a sidecar worker is not yet configured (exit code 2), only that worker stops without
restarting while the web server keeps serving. Transient failures restart with exponential backoff.
"""
from __future__ import annotations

from collections.abc import Mapping, Sequence
import os
import signal
import subprocess
import sys
import threading
import time

MAX_WORKERS = 8
AUTO_CAP = 4

MAIL_WORKER_EXIT_NOT_CONFIGURED = 2
MAIL_BACKOFF_INITIAL = 5.0
MAIL_BACKOFF_MAX = 60.0
MAIL_BACKOFF_RESET_AFTER = 60.0

_TRUTHY = {"true", "1", "on", "enabled", "yes"}
_FALSY = {"false", "0", "off", "disabled", "no"}


def worker_count(raw, cpus=None):
    value = (raw or "").strip().lower()
    if not value:
        return 1
    if value == "auto":
        return max(1, min(AUTO_CAP, cpus or os.cpu_count() or 1))
    try:
        count = int(value)
    except ValueError:
        raise SystemExit("code=OA_WEB_WORKERS_INVALID") from None
    if not 1 <= count <= MAX_WORKERS:
        raise SystemExit("code=OA_WEB_WORKERS_INVALID")
    return count


def should_run_mail_worker(env: Mapping[str, str] | None = None) -> bool:
    source = os.environ if env is None else env
    raw = (source.get("OA_MAIL_WORKER") or "").strip().lower()
    if raw in ("", "auto"):
        area_enabled = (source.get("AREA_POWER_ENABLED") or "").strip().lower() == "true"
        dsn = (source.get("AREA_POWER_DB_DSN") or "").strip()
        schema = (source.get("AREA_POWER_DB_SCHEMA") or "").strip()
        return area_enabled and bool(dsn) and bool(schema) and schema != "<schema>"
    if raw in _TRUTHY:
        return True
    if raw in _FALSY:
        return False
    raise SystemExit("code=OA_MAIL_WORKER_INVALID")


def should_run_ai_worker(env: Mapping[str, str] | None = None) -> bool:
    source = os.environ if env is None else env
    raw = (source.get("OA_AI_WORKER") or "").strip().lower()
    if raw in ("", "auto"):
        admin = (source.get("SANITY_ADMIN_USER_ID") or "").strip()
        if not admin:
            return False
        dsn = (source.get("SANITY_OA_DSN") or "").strip()
        host = (source.get("SANITY_DB_HOST") or "").strip()
        dbname = (source.get("SANITY_DB_NAME") or "").strip()
        access = (source.get("SANITY_DB_ACCESS") or "").strip().lower()
        return bool(dsn) or (bool(host) and bool(dbname)) or access == "dbaas_http"
    if raw in _TRUTHY:
        return True
    if raw in _FALSY:
        return False
    raise SystemExit("code=OA_AI_WORKER_INVALID")


def ai_worker_interval(raw) -> int:
    value = (raw or "").strip()
    if not value:
        return 2
    try:
        seconds = int(value)
    except ValueError:
        raise SystemExit("code=OA_AI_WORKER_INTERVAL_INVALID") from None
    if not 1 <= seconds <= 300:
        raise SystemExit("code=OA_AI_WORKER_INTERVAL_INVALID")
    return seconds


def web_command(workers: int) -> list[str]:
    return [
        sys.executable,
        "-m",
        "uvicorn",
        "oa.sso_app:app",
        "--host",
        "0.0.0.0",
        "--port",
        "8080",
        "--workers",
        str(workers),
        "--no-access-log",
        "--no-proxy-headers",
        "--log-level",
        "critical",
    ]


def mail_worker_command() -> list[str]:
    return [sys.executable, "-m", "oa.mail_app"]


def ai_worker_command(env: Mapping[str, str] | None = None) -> list[str]:
    source = os.environ if env is None else env
    interval = ai_worker_interval(source.get("OA_AI_WORKER_INTERVAL"))
    return [sys.executable, "-m", "oa.ai_worker", "--site", "oa", "--interval", str(interval)]


def stop_processes(children: Sequence[subprocess.Popen], *, timeout: float = 10.0) -> None:
    alive = [child for child in children if child is not None and child.poll() is None]
    for child in alive:
        try:
            os.killpg(child.pid, signal.SIGTERM)
        except ProcessLookupError:
            pass
    deadline = time.monotonic() + timeout
    for child in children:
        if child is None:
            continue
        try:
            child.wait(timeout=max(0.0, deadline - time.monotonic()))
        except subprocess.TimeoutExpired:
            try:
                os.killpg(child.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            child.wait()


def run_supervised(
    primary_commands: Sequence[Sequence[str]],
    stop: threading.Event,
    *,
    mail_command: Sequence[str] | None = None,
    ai_command: Sequence[str] | None = None,
    popen=None,
    poll_interval: float = 0.2,
    initial_backoff: float = MAIL_BACKOFF_INITIAL,
    max_backoff: float = MAIL_BACKOFF_MAX,
    reset_after: float = MAIL_BACKOFF_RESET_AFTER,
) -> int:
    spawn = subprocess.Popen if popen is None else popen
    primary_children: list[subprocess.Popen] = []
    sidecars: list[dict] = []
    for label, command in (("OA_MAIL_WORKER", mail_command), ("OA_AI_WORKER", ai_command)):
        if command is not None:
            sidecars.append({
                "label": label,
                "command": list(command),
                "child": None,
                "started_at": 0.0,
                "disabled": False,
                "next_restart": None,
                "backoff": initial_backoff,
            })

    def start_sidecar(sidecar: dict) -> None:
        if sidecar["disabled"] or stop.is_set():
            return
        try:
            sidecar["child"] = spawn(list(sidecar["command"]), start_new_session=True)
            sidecar["started_at"] = time.monotonic()
        except OSError:
            print(f"code={sidecar['label']}_START_FAILED", file=sys.stderr, flush=True)
            sidecar["disabled"] = True
            sidecar["child"] = None

    try:
        for command in primary_commands:
            if stop.is_set():
                return 0
            primary_children.append(spawn(list(command), start_new_session=True))
        for sidecar in sidecars:
            start_sidecar(sidecar)
        while not stop.wait(poll_interval):
            if any(child.poll() is not None for child in primary_children):
                print("code=CONTAINER_PROCESS_EXITED", file=sys.stderr, flush=True)
                return 1
            for sidecar in sidecars:
                if sidecar["disabled"]:
                    continue
                child = sidecar["child"]
                if child is not None:
                    rc = child.poll()
                    if rc is not None:
                        uptime = time.monotonic() - sidecar["started_at"]
                        sidecar["child"] = None
                        if rc == MAIL_WORKER_EXIT_NOT_CONFIGURED:
                            print(
                                f"code={sidecar['label']}_DISABLED reason=not_configured",
                                file=sys.stderr,
                                flush=True,
                            )
                            sidecar["disabled"] = True
                        else:
                            if uptime >= reset_after:
                                sidecar["backoff"] = initial_backoff
                            backoff = sidecar["backoff"]
                            print(
                                f"code={sidecar['label']}_EXITED exit_code={rc} restart_in={backoff:.1f}s",
                                file=sys.stderr,
                                flush=True,
                            )
                            sidecar["next_restart"] = time.monotonic() + backoff
                            sidecar["backoff"] = min(max_backoff, backoff * 2)
                elif sidecar["next_restart"] is not None and time.monotonic() >= sidecar["next_restart"]:
                    sidecar["next_restart"] = None
                    start_sidecar(sidecar)
        return 0
    except OSError:
        print("code=CONTAINER_START_FAILED", file=sys.stderr, flush=True)
        return 1
    finally:
        all_children = list(primary_children)
        for sidecar in sidecars:
            if sidecar["child"] is not None:
                all_children.append(sidecar["child"])
        stop_processes(all_children)


def main() -> int:
    workers = worker_count(os.environ.get("OA_WEB_WORKERS"))
    mail_cmd = mail_worker_command() if should_run_mail_worker(os.environ) else None
    ai_cmd = ai_worker_command(os.environ) if should_run_ai_worker(os.environ) else None
    stop = threading.Event()
    if threading.current_thread() is threading.main_thread():
        for sig in (signal.SIGTERM, signal.SIGINT):
            signal.signal(sig, lambda *_: stop.set())
    return run_supervised([web_command(workers)], stop, mail_command=mail_cmd, ai_command=ai_cmd)


if __name__ == "__main__":
    raise SystemExit(main())
