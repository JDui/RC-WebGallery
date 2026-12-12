"""Release free main-process heap pages after a burst, outside media requests."""
from __future__ import annotations

from contextlib import contextmanager
import ctypes
import gc
import logging
import sys
import threading
import time

log = logging.getLogger(__name__)


def _usage():
    # Anonymous RSS excludes file mappings. VmHWM is a lifetime peak, not live use.
    fields = {"VmRSS": "rss_kib", "RssAnon": "anonymous_kib", "VmHWM": "peak_rss_kib"}
    result = {}
    try:
        with open("/proc/self/status", encoding="ascii", errors="replace") as status:
            for line in status:
                name, _, value = line.partition(":")
                key = fields.get(name.strip())
                if key:
                    result[key] = int(value.split()[0])
    except (OSError, ValueError, IndexError):
        return {}
    return result


def _libc_trim():
    if sys.platform != "linux":
        return None
    try:
        trim = ctypes.CDLL(None).malloc_trim
        trim.argtypes = (ctypes.c_size_t,)
        trim.restype = ctypes.c_int
        return trim
    except (OSError, AttributeError):
        return None


class IdleReclaimer:
    def __init__(self):
        self._lock = threading.Lock()
        self._jobs = 0
        self._quiet_since = time.monotonic()
        self._baseline = None
        self._last_attempt = None
        self._last = {}
        self._trim = _libc_trim()

    @contextmanager
    def job(self, *, settle=True):
        with self._lock:
            self._jobs += 1
        try:
            yield
        finally:
            with self._lock:
                self._jobs -= 1
                if settle:
                    self._quiet_since = time.monotonic()

    def snapshot(self):
        return {**_usage(), "trim_supported": self._trim is not None, **self._last}

    def check(self, foreground_idle):
        now = time.monotonic()
        if self._trim is None or (self._last_attempt is not None and now - self._last_attempt < 120):
            return
        with self._lock:
            if self._jobs or now - self._quiet_since < 60:
                return
        if not foreground_idle(60):
            return
        before = _usage().get("anonymous_kib")
        if before is None:
            return
        if self._baseline is not None:
            self._baseline = min(self._baseline, before)
            if before - self._baseline < 12 * 1024:
                return
        if before < 96 * 1024:
            return
        self._last_attempt = now
        gc.collect()
        # Never change allocator settings for Chromium, XHS or any other process.
        self._trim(0)
        after = _usage().get("anonymous_kib")
        self._baseline = after if after is not None else before
        self._last = {"last_trim_epoch": int(time.time()), "before_kib": before, "after_kib": after}

    def start(self, foreground_idle):
        if self._trim is None:
            return lambda: None
        stop = threading.Event()

        def run():
            while not stop.wait(15):
                try:
                    self.check(foreground_idle)
                except Exception:
                    log.exception("Idle memory check failed")

        thread = threading.Thread(target=run, name="idle-heap", daemon=True)
        thread.start()

        def shutdown():
            stop.set()
            thread.join(timeout=3)

        return shutdown


main_heap = IdleReclaimer()
