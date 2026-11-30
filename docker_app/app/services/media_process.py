"""Bounded output, timeout and cancellation for media subprocesses."""
from __future__ import annotations

from collections import deque
import os
from pathlib import Path
import shutil
import signal
import subprocess
import threading
import time
from typing import Callable


class MediaProcessError(RuntimeError):
    pass


def run_media(command: list[str], *, timeout: float, work_dir: Path | None = None,
              cooperate: Callable[[], None] | None = None) -> None:
    """Drain stderr into a small ring; kill and reap the whole job on failure."""
    if cooperate is not None:
        cooperate()
    tail = deque(maxlen=8)
    process = subprocess.Popen(command, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                               stderr=subprocess.PIPE, start_new_session=os.name == 'posix')

    def drain():
        assert process.stderr is not None
        try:
            while chunk := process.stderr.read(1024):
                tail.append(chunk)
        finally:
            process.stderr.close()

    reader = threading.Thread(target=drain, name='media-stderr', daemon=True)
    reader_started = False
    deadline = time.monotonic() + timeout
    try:
        reader.start()
        reader_started = True
        while process.poll() is None:
            if cooperate is not None:
                cooperate()
            if time.monotonic() >= deadline:
                raise MediaProcessError('媒体处理超时，原始文件未更改')
            if work_dir is not None and shutil.disk_usage(work_dir).free < 256 * 1024 * 1024:
                raise MediaProcessError('媒体处理临时空间不足，原始文件未更改')
            try:
                process.wait(timeout=0.2)
            except subprocess.TimeoutExpired:
                pass
        if process.returncode:
            reader.join(timeout=1)
            detail = b''.join(tail).decode('utf-8', errors='replace')[-2048:].strip()
            raise MediaProcessError(f'媒体处理失败（{process.returncode}）：{detail}')
        if cooperate is not None:
            cooperate()
    finally:
        if process.poll() is None:
            if os.name == 'posix':
                try:
                    os.killpg(process.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
            else:
                process.kill()
            process.wait()
        if reader_started:
            reader.join(timeout=2)
        elif process.stderr is not None:
            process.stderr.close()
