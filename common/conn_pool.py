"""Process-local thread-safe LIFO database connection pool (pure stdlib)."""

import atexit
import os
import select
import socket
import threading
import time


def socket_looks_dead(conn) -> bool:
    try:
        fd = conn.fileno()
        if fd < 0:
            return True
        readable, _, _ = select.select([fd], [], [], 0)
        if not readable:
            return False
        # Distinguish peer FIN/EOF from benign TLS 1.3 NewSessionTicket records sitting in the recv buffer.
        dup_fd = os.dup(fd)
        try:
            sock = socket.socket(fileno=dup_fd)
        except Exception:
            os.close(dup_fd)
            return True
        try:
            peek = sock.recv(1, socket.MSG_PEEK | socket.MSG_DONTWAIT)
            return len(peek) == 0
        except BlockingIOError:
            return False
        finally:
            sock.close()
    except Exception:
        return True


def _safe_close(conn) -> None:
    try:
        conn.close()
    except Exception:
        pass


class LifoConnectionPool:
    def __init__(self, max_idle: int = 8, max_age_sec: float = 60.0, max_keys: int = 16) -> None:
        self.max_idle = max_idle
        self.max_age_sec = max_age_sec
        self.max_keys = max_keys
        self._lock = threading.Lock()
        self._buckets: dict[object, list[tuple[object, float]]] = {}
        atexit.register(self.close_all)

    def checkout(self, key, *, enabled: bool, is_idle):
        if not enabled:
            return None
        now = time.monotonic()
        stale: list[object] = []
        chosen = None
        with self._lock:
            bucket = self._buckets.get(key)
            if bucket:
                while bucket:
                    conn, returned_at = bucket.pop()
                    if (now - returned_at) <= self.max_age_sec and is_idle(conn):
                        chosen = conn
                        break
                    stale.append(conn)
                if not bucket:
                    self._buckets.pop(key, None)
        for conn in stale:
            _safe_close(conn)
        return chosen

    def checkin(self, key, conn, *, enabled: bool, is_idle) -> None:
        if conn is None or conn.closed:
            return
        if not enabled or not is_idle(conn):
            _safe_close(conn)
            return
        now = time.monotonic()
        to_close: list[object] = []
        with self._lock:
            if len(self._buckets) > self.max_keys and key not in self._buckets:
                old_key = next(iter(self._buckets))
                to_close.extend(oc for oc, _ in self._buckets.pop(old_key, []))
            bucket = self._buckets.setdefault(key, [])
            if len(bucket) >= self.max_idle:
                to_close.append(bucket.pop(0)[0])
            bucket.append((conn, now))
        for old_conn in to_close:
            _safe_close(old_conn)

    def close_all(self) -> None:
        with self._lock:
            buckets = list(self._buckets.values())
            self._buckets.clear()
        for bucket in buckets:
            for conn, _ in bucket:
                _safe_close(conn)
