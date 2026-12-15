"""Run nginx:8080, the unchanged loopback SSO app, and optional mail/AI workers."""
from __future__ import annotations

import os
from pathlib import Path
import signal
import subprocess
import sys
import threading

ROOT = Path(__file__).resolve().parent
if str(ROOT.parents[1]) not in sys.path:
    sys.path.insert(0, str(ROOT.parents[1]))

from oa.sanity_hosts import DEFAULT_HOSTS, HOST_LABEL, allowed_hosts
from oa.serve import (
    ai_worker_command,
    mail_worker_command,
    run_supervised,
    should_run_ai_worker,
    should_run_mail_worker,
    stop_processes,
)

RUNTIME = Path("/tmp/sanity-nginx")


def server_names(value: str) -> str:
    """Accept exact DNS names/IPs, never nginx patterns or config fragments."""
    if not isinstance(value, str) or not value:
        raise ValueError("CONTAINER_HOST_CONFIG")
    # Health checks must work even when only a company hostname is configured.
    return " ".join(allowed_hosts(value))


def render_config(hosts: str, *, runtime: Path = RUNTIME) -> None:
    names = server_names(hosts)
    template = (ROOT / "nginx.conf").read_text(encoding="utf-8")
    runtime.mkdir(mode=0o700, parents=True, exist_ok=True)
    (runtime / "server.conf").write_text(template.replace("__OA_SERVER_NAMES__", names), encoding="utf-8")


def stop_services(children, *, timeout: float = 10) -> None:
    stop_processes(children, timeout=timeout)


def run_services(commands, stop: threading.Event, *, mail_command=None, ai_command=None) -> int:
    return run_supervised(commands, stop, mail_command=mail_command, ai_command=ai_command, popen=subprocess.Popen)


def main() -> int:
    stop = threading.Event()
    for sig in (signal.SIGTERM, signal.SIGINT):
        signal.signal(sig, lambda *_: stop.set())
    try:
        mail_cmd = mail_worker_command() if should_run_mail_worker(os.environ) else None
        ai_cmd = ai_worker_command(os.environ) if should_run_ai_worker(os.environ) else None
        render_config(os.environ.get("OA_ALLOWED_HOSTS", DEFAULT_HOSTS))
        checked = subprocess.run(
            ["nginx", "-e", "stderr", "-t", "-q", "-c", str(ROOT / "nginx-main.conf")],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False, timeout=10,
        )
        if checked.returncode:
            print("code=CONTAINER_NGINX_CONFIG", file=sys.stderr)
            return 2
    except (OSError, ValueError, subprocess.TimeoutExpired):
        print("code=CONTAINER_CONFIG", file=sys.stderr)
        return 2
    except SystemExit as exc:
        print(str(exc) or "code=CONTAINER_CONFIG", file=sys.stderr)
        return 2
    return run_services(
        [
            [sys.executable, "-m", "oa.sso_app"],
            ["nginx", "-e", "stderr", "-c", str(ROOT / "nginx-main.conf"), "-g", "daemon off;"],
        ],
        stop,
        mail_command=mail_cmd,
        ai_command=ai_cmd,
    )


if __name__ == "__main__":
    raise SystemExit(main())
