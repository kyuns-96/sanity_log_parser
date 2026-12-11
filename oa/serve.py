#!/usr/bin/env python3
"""Production web entry: the company SSO app with an explicit uvicorn worker count.

`OA_WEB_WORKERS` (process environment) selects how many worker processes serve requests:
  unset / "1"  one process (previous behavior)
  "auto"       min(4, CPU count)
  "2".."8"     exactly that many
Each worker is a separate spawned process that imports the whole app, so memory grows roughly
linearly with the count; size it from the measured RSS of one worker. Workers share nothing in
process memory, so the company SSO session/state storage must be shared across processes
(see docker/README.md) before the count is raised above 1.
"""
import os

MAX_WORKERS = 8
AUTO_CAP = 4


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


def main():
    import uvicorn
    # Import string (not the app object) is required for workers > 1.
    uvicorn.run("oa.sso_app:app", host="0.0.0.0", port=8080,
                workers=worker_count(os.environ.get("OA_WEB_WORKERS")),
                access_log=False, proxy_headers=False, log_level="critical")


if __name__ == "__main__":
    main()
