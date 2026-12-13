"""Native allocator policy for the gallery process and its download buffers."""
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


class _Sample(ctypes.Structure):
    _fields_ = [(key + "_kib", ctypes.c_uint64) for key in (
        "rss", "anonymous", "peak_rss", "container", "container_anon",
        "container_file", "container_inactive_file", "transfer_reserved", "transfer_budget",
    )]

    def as_dict(self):
        return {key: getattr(self, key) for key, _ in self._fields_
                if self.container_kib or not key.startswith("container")}


def _load_native():
    if sys.platform != "linux":
        return None
    try:
        lib = ctypes.CDLL("/opt/zzs/bin/libzzs_heap.so")
        u64, flag, byte = ctypes.c_uint64, ctypes.c_bool, ctypes.c_uint8
        for name, args, result in (
            ("zzs_init", (), None), ("zzs_sample", (), _Sample),
            ("zzs_plan", (u64, flag), byte), ("zzs_trim", (byte,), u64),
            ("zzs_reserve", (u64,), flag), ("zzs_release", (u64,), None),
        ):
            fn = getattr(lib, name)
            fn.argtypes, fn.restype = args, result
        # Older installed libraries still provide heap management.
        if hasattr(lib, "zzs_thumbnail_kind"):
            lib.zzs_thumbnail_kind.argtypes = (ctypes.c_char_p, ctypes.c_size_t)
            lib.zzs_thumbnail_kind.restype = byte
        return lib
    except (OSError, AttributeError):
        log.info("Native heap manager unavailable, using idle-only reclaim")
        return None


class IdleReclaimer:
    def __init__(self, native=None):
        self._native = native
        self._buffers = threading.Condition()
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

    @contextmanager
    def download_buffer(self, limit_bytes):
        # Only the owner of a coalesced request takes a permit. Release on
        # invalid upstream bytes, transport errors and cancellation as well.
        native = self._native
        if native is None:
            yield
            return
        kib = (limit_bytes + 1023) // 1024
        if not 0 < kib <= 16 * 1024:
            raise ValueError("Unexpected thumbnail buffer limit")
        with self._buffers:
            self._buffers.wait_for(lambda: native.zzs_reserve(kib))
        try:
            yield
        finally:
            with self._buffers:
                native.zzs_release(kib)
                self._buffers.notify_all()

    def thumbnail_mime(self, data):
        check = getattr(self._native, "zzs_thumbnail_kind", None)
        if not check:
            return None
        return {1: "image/jpeg", 2: "image/webp"}.get(check(data, len(data)))

    def snapshot(self):
        if self._native is not None:
            return {**self._native.zzs_sample().as_dict(), "backend": "rust",
                    "trim_supported": True, **self._last}
        return {**_usage(), "backend": "python", "trim_supported": self._trim is not None, **self._last}

    def _check_native(self, foreground_idle, now):
        with self._lock:
            quiet = not self._jobs and now - self._quiet_since >= 20
        before = self._native.zzs_sample().anonymous_kib
        mode = self._native.zzs_plan(before, quiet and foreground_idle(20))
        if not mode:
            return
        if mode == 2:
            gc.collect()
        after = self._native.zzs_trim(mode)
        self._last = {"last_trim_epoch": int(time.time()), "before_kib": before,
                      "after_kib": after, "last_mode": "idle" if mode == 2 else "active"}


    def check(self, foreground_idle):
        now = time.monotonic()
        if self._native is not None:
            return self._check_native(foreground_idle, now)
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
        if self._native is not None:
            self._native.zzs_init()
        elif self._trim is None:
            return lambda: None
        stop = threading.Event()

        def run():
            while not stop.wait(10 if self._native is not None else 15):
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


main_heap = IdleReclaimer(_load_native())
