from __future__ import annotations

import threading
import time
from contextlib import contextmanager
from contextvars import ContextVar
from typing import Iterator
from urllib.parse import parse_qs


FOREGROUND = "foreground"
BACKGROUND = "background"
_request_priority: ContextVar[str] = ContextVar("request_priority", default=BACKGROUND)
_POLLING_PATHS = frozenset({"/api/health", "/api/pull/status", "/api/tasks/runs", "/api/sidebar-counts",
                            "/api/gallery/deletions/status"})


def classify_request(method: str, path: str, query_string: bytes = b"") -> str:
    """Give short interactive API work priority, not file transfers or polling."""
    if not path.startswith("/api/") or path in _POLLING_PATHS:
        return BACKGROUND
    if path == "/api/duplicates/items":
        query = parse_qs(query_string.decode("ascii", errors="ignore"))
        if str(query.get("force", [""])[0]).lower() in {"true", "1", "yes", "on"}:
            return BACKGROUND
    return FOREGROUND


class PriorityRLock:
    """A reentrant transaction lock with interactive priority and bounded aging.

    Transactions are never interrupted. Waiting interactive requests are admitted
    before new background transactions; an aging background waiter still makes
    progress during sustained browsing. No database consistency rules change.
    """

    def __init__(self, *, aging_seconds: float = 0.25) -> None:
        self._condition = threading.Condition()
        self._owner: int | None = None
        self._depth = 0
        self._foreground_waiters = 0
        self._aging_seconds = max(0.01, float(aging_seconds))

    def acquire(self, blocking: bool = True, timeout: float = -1) -> bool:
        owner = threading.get_ident()
        foreground = _request_priority.get() == FOREGROUND
        started = time.monotonic()
        with self._condition:
            if self._owner == owner:
                self._depth += 1
                return True
            if foreground:
                self._foreground_waiters += 1
            try:
                while True:
                    elapsed = time.monotonic() - started
                    can_enter = self._owner is None and (
                        foreground or not self._foreground_waiters or elapsed >= self._aging_seconds
                    )
                    if can_enter:
                        self._owner, self._depth = owner, 1
                        return True
                    if not blocking or (timeout >= 0 and elapsed >= timeout):
                        return False
                    remaining = 0.05 if timeout < 0 else min(0.05, max(0.0, timeout - elapsed))
                    self._condition.wait(remaining)
            finally:
                if foreground:
                    self._foreground_waiters -= 1

    def release(self) -> None:
        with self._condition:
            if self._owner != threading.get_ident():
                raise RuntimeError("cannot release un-acquired database lock")
            self._depth -= 1
            if not self._depth:
                self._owner = None
                self._condition.notify_all()

    def __enter__(self):
        self.acquire()
        return self

    def __exit__(self, exc_type, exc_value, traceback) -> None:
        self.release()


class TaskPriorityCoordinator:
    """Cooperative short yields; foreground work cannot starve the queue."""

    def __init__(self, *, max_yield_seconds: float = 0.05) -> None:
        self._condition = threading.Condition()
        self._active_foreground = 0
        self._last_foreground = time.monotonic()
        self._waiting_background = 0
        self._background_wait_count = 0
        self._background_wait_seconds = 0.0
        self._bounded_yields = 0
        self._max_yield_seconds = max(0.0, float(max_yield_seconds))
        self._local = threading.local()

    @contextmanager
    def foreground(self) -> Iterator[None]:
        token = _request_priority.set(FOREGROUND)
        self._enter_foreground()
        try:
            yield
        finally:
            self._leave_foreground()
            _request_priority.reset(token)

    def _enter_foreground(self) -> None:
        with self._condition:
            self._active_foreground += 1
            self._condition.notify_all()

    def _leave_foreground(self) -> None:
        with self._condition:
            self._active_foreground = max(0, self._active_foreground - 1)
            self._last_foreground = time.monotonic()
            self._condition.notify_all()

    def idle_for(self, seconds: float) -> bool:
        with self._condition:
            return not self._active_foreground and time.monotonic() - self._last_foreground >= seconds

    def background_checkpoint(self) -> float:
        # Interactive handlers occasionally use helpers shared with background
        # workers. They must never wait on their own foreground registration.
        if _request_priority.get() == FOREGROUND:
            return 0.0
        started_at = time.monotonic()
        # A tight image/match loop may checkpoint thousands of times per second.
        # Leave a work slice after each yield instead of sleeping on every item.
        if started_at < getattr(self._local, "next_yield", 0.0):
            return 0.0
        with self._condition:
            if not self._active_foreground:
                return 0.0
            self._waiting_background += 1
            try:
                deadline = started_at + self._max_yield_seconds
                while self._active_foreground:
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        self._bounded_yields += 1
                        break
                    self._condition.wait(timeout=remaining)
            finally:
                self._waiting_background -= 1
            elapsed = time.monotonic() - started_at
            self._background_wait_count += 1
            self._background_wait_seconds += elapsed
            self._local.next_yield = time.monotonic() + 0.05
            return elapsed

    def snapshot(self) -> dict[str, int | float | bool]:
        with self._condition:
            return {
                "foreground_active": self._active_foreground,
                "background_waiting": self._waiting_background,
                "foreground_has_priority": True,
                "background_wait_count": self._background_wait_count,
                "background_wait_seconds": round(self._background_wait_seconds, 3),
                "bounded_yields": self._bounded_yields,
                "max_yield_ms": round(self._max_yield_seconds * 1000),
            }


class TaskPriorityMiddleware:
    def __init__(self, app, coordinator: TaskPriorityCoordinator) -> None:
        self.app = app
        self.coordinator = coordinator

    async def __call__(self, scope, receive, send) -> None:
        if scope.get("type") != "http":
            await self.app(scope, receive, send)
            return
        priority = classify_request(
            str(scope.get("method") or "GET"), str(scope.get("path") or ""),
            bytes(scope.get("query_string") or b""),
        )
        token = _request_priority.set(priority)
        held = priority == FOREGROUND
        if held:
            self.coordinator._enter_foreground()

        def release() -> None:
            nonlocal held
            if held:
                held = False
                self.coordinator._leave_foreground()

        async def send_with_priority(message) -> None:
            if message.get("type") == "http.response.start":
                # Response transfer speed is unrelated to server-side work.
                # Release before a slow client or large media body drains.
                release()
                headers = list(message.get("headers") or [])
                headers.append((b"x-task-priority", priority.encode("ascii")))
                message = {**message, "headers": headers}
            await send(message)

        try:
            await self.app(scope, receive, send_with_priority)
        finally:
            release()
            _request_priority.reset(token)
