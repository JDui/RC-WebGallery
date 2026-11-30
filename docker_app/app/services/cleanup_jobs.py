"""Durable deferred file cleanup, drained by the single background task queue."""
from __future__ import annotations

import json
import os
from pathlib import Path
import re
from uuid import uuid4

from app.services.database_safety import atomic_json, sync_directory


_JOB_NAME = re.compile(r'^[0-9a-f]{32}\.json$')


class CleanupJobs:
    def __init__(self, config_dir: Path):
        self.root = config_dir / 'pending-file-cleanup'

    def enqueue(self, kind: str, args: tuple) -> None:
        if self.root.is_symlink():
            raise RuntimeError('后台文件清理目录不能是符号链接')
        self.root.mkdir(parents=True, exist_ok=True)
        atomic_json(self.root / f'{uuid4().hex}.json', {'kind': kind, 'args': args})

    def next_job(self) -> Path | None:
        if not self.root.exists():
            return None
        if self.root.is_symlink():
            raise RuntimeError('后台文件清理目录不能是符号链接')
        # Do not materialize a directory listing when many deletions were queued.
        with os.scandir(self.root) as entries:
            for entry in entries:
                if _JOB_NAME.fullmatch(entry.name) and entry.is_file(follow_symlinks=False):
                    return Path(entry.path)
        return None

    @staticmethod
    def read(path: Path) -> dict:
        with path.open(encoding='utf-8') as stream:
            value = json.load(stream)
        if not isinstance(value, dict) or not isinstance(value.get('args'), list):
            raise RuntimeError('后台文件清理记录无效')
        return value

    def complete(self, path: Path) -> None:
        path.unlink()
        sync_directory(self.root)
