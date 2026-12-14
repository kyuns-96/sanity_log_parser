#!/usr/bin/env python3
"""Production OA container entry: web server (uvicorn) + supervised mail worker.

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
If the company mail adapter is not yet configured (exit code 2), the mail worker stops without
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
    popen=None,
    poll_interval: float = 0.2,
    initial_backoff: float = MAIL_BACKOFF_INITIAL,
    max_backoff: float = MAIL_BACKOFF_MAX,
    reset_after: float = MAIL_BACKOFF_RESET_AFTER,
) -> int:
    spawn = subprocess.Popen if popen is None else popen
    primary_children: list[subprocess.Popen] = []
    mail_child: subprocess.Popen | None = None
    mail_started_at = 0.0
    mail_disabled = mail_command is None
    next_mail_restart: float | None = None
    backoff = initial_backoff

    def start_mail() -> subprocess.Popen | None:
        nonlocal mail_started_at, mail_disabled
        if mail_command is None or stop.is_set():
            return None
        try:
            proc = spawn(list(mail_command), start_new_session=True)
            mail_started_at = time.monotonic()
            return proc
        except OSError:
            print("code=OA_MAIL_WORKER_START_FAILED", file=sys.stderr, flush=True)
            mail_disabled = True
            return None

    try:
        for command in primary_commands:
            if stop.is_set():
                return 0
            primary_children.append(spawn(list(command), start_new_session=True))
        if not mail_disabled and not stop.is_set():
            mail_child = start_mail()
        while not stop.wait(poll_interval):
            if any(child.poll() is not None for child in primary_children):
                print("code=CONTAINER_PROCESS_EXITED", file=sys.stderr, flush=True)
                return 1
            if not mail_disabled:
                if mail_child is not None:
                    rc = mail_child.poll()
                    if rc is not None:
                        uptime = time.monotonic() - mail_started_at
                        mail_child = None
                        if rc == MAIL_WORKER_EXIT_NOT_CONFIGURED:
                            print(
                                "code=OA_MAIL_WORKER_DISABLED reason=not_configured",
                                file=sys.stderr,
                                flush=True,
                            )
                            mail_disabled = True
                        else:
                            if uptime >= reset_after:
                                backoff = initial_backoff
                            print(
                                f"code=OA_MAIL_WORKER_EXITED exit_code={rc} restart_in={backoff:.1f}s",
                                file=sys.stderr,
                                flush=True,
                            )
                            next_mail_restart = time.monotonic() + backoff
                            backoff = min(max_backoff, backoff * 2)
                elif next_mail_restart is not None and time.monotonic() >= next_mail_restart:
                    next_mail_restart = None
                    mail_child = start_mail()
        return 0
    except OSError:
        print("code=CONTAINER_START_FAILED", file=sys.stderr, flush=True)
        return 1
    finally:
        all_children = list(primary_children)
        if mail_child is not None:
            all_children.append(mail_child)
        stop_processes(all_children)


def main() -> int:
    workers = worker_count(os.environ.get("OA_WEB_WORKERS"))
    mail_cmd = mail_worker_command() if should_run_mail_worker(os.environ) else None
    stop = threading.Event()
    if threading.current_thread() is threading.main_thread():
        for sig in (signal.SIGTERM, signal.SIGINT):
            signal.signal(sig, lambda *_: stop.set())
    return run_supervised([web_command(workers)], stop, mail_command=mail_cmd)


if __name__ == "__main__":
    raise SystemExit(main())
