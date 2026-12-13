"""Durable files and consistent, verified database backup generations."""
from __future__ import annotations

import json
import os
import re
import shutil
import sqlite3
import threading
from contextlib import closing, contextmanager
from datetime import datetime, timezone
from pathlib import Path
from uuid import uuid4


def sync_directory(path):
    if os.name != 'nt':
        descriptor = os.open(path, os.O_RDONLY)
        try:
            os.fsync(descriptor)
        finally:
            os.close(descriptor)


def sync_file(path):
    with Path(path).open('r+b') as stream:
        os.fsync(stream.fileno())


def durable_replace(source, target):
    source, target = Path(source), Path(target)
    sync_file(source)
    os.replace(source, target)
    sync_directory(target.parent)
    if source.parent != target.parent:
        sync_directory(source.parent)


def atomic_json(path, value):
    path = Path(path)
    temp = path.with_name(path.name + f'.{uuid4().hex}.tmp')
    try:
        with temp.open('x', encoding='utf-8') as stream:
            json.dump(value, stream, ensure_ascii=False)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temp, path)
        sync_directory(path.parent)
    finally:
        temp.unlink(missing_ok=True)


def _linked(path):
    return path.is_symlink() or (hasattr(path, 'is_junction') and path.is_junction())


@contextmanager
def _staging(stage):
    stage.mkdir()
    try:
        sync_directory(stage.parent)
        yield
    finally:
        # A successful publication renamed this directory. On failure clean up
        # only the private staging directory created by this call.
        if stage.exists() and not _linked(stage):
            shutil.rmtree(stage)
            sync_directory(stage.parent)


class DatabaseBackups:
    LIMIT = 2

    def __init__(self, db):
        self.db = db
        self.lock = threading.Lock()
        self.last_result = None

    def create(self, reason='scheduled', *, force=False):
        try:
            result = self._create(reason, force=force)
            self.last_result = {**result, 'ok': True, 'checked_at': datetime.now(timezone.utc).isoformat()}
            return result
        except Exception as exc:
            self.last_result = {'ok': False, 'error': str(exc), 'checked_at': datetime.now(timezone.utc).isoformat()}
            raise

    @staticmethod
    def validate(directory):
        """Read back a complete generation without altering its files."""
        from app.services.content_shards import SHARDS, check_database, check_catalog, checked_path, verify_identity
        directory = Path(directory)
        if _linked(directory) or _linked(directory / 'manifest.json'):
            raise RuntimeError('备份不能是符号链接')
        manifest = json.loads((directory / 'manifest.json').read_text(encoding='utf-8'))
        layout = manifest.get('layout_version')
        if manifest.get('version') != 1 or type(layout) is not int or layout not in (0, 1, 2, 3):
            raise RuntimeError('无效的备份清单')
        created = datetime.fromisoformat(str(manifest.get('created_at', '')))
        if created.tzinfo is None:
            raise RuntimeError('备份时间缺少时区')
        names = ('app', *(('control', 'browse') if layout >= 1 else ()), *(SHARDS if layout >= 3 else ()))
        if manifest.get('databases') != [f'{name}.db' for name in names]:
            raise RuntimeError('备份模块清单不完整')
        with closing(sqlite3.connect(checked_path(directory, 'app').resolve().as_uri() + '?mode=ro', uri=True)) as conn:
            for name in names[1:]:
                conn.execute(f'attach database ? as {name}', (checked_path(directory, name).resolve().as_uri() + '?mode=ro',))
            if layout >= 3:
                for name in names:
                    verify_identity(conn, 'main' if name == 'app' else name, manifest.get('dataset_id'), name)
                check_catalog(conn)
            row = conn.execute('select version from main.data_layout where id=1').fetchone()
            if not row or row[0] != layout:
                raise RuntimeError('备份版本与清单不一致')
            check_database(conn, ('main', *names[1:]))
        return manifest

    def _generations(self):
        parent = self.db.db_path.parent / 'backups'
        if _linked(parent) or not parent.is_dir():
            return []
        # Names start with the UTC creation timestamp. Never rotate unrelated
        # folders, even if they contain a copied manifest.
        return sorted((p for p in parent.iterdir()
                       if re.fullmatch(r'[0-9]{8}T[0-9]{12}Z-[0-9a-f]{8}', p.name)
                       and not _linked(p) and p.is_dir() and not _linked(p / 'manifest.json')
                       and (p / 'manifest.json').is_file()), reverse=True)

    def rotation_due(self):
        try:
            return len(self._generations()) > self.LIMIT
        except OSError:
            # Let the normal backup job report filesystem errors.
            return False

    @staticmethod
    def _remove_snapshot(path, names, manifest):
        if _linked(path):
            return
        entries = list(path.iterdir())
        if any(_linked(p) or not p.is_file() for p in entries):
            return
        if {p.name for p in entries} != set(names):
            return
        if json.loads((path / manifest[0]).read_text(encoding='utf-8')) != manifest[1]:
            return
        for item in entries:
            item.unlink()
        path.rmdir()
        sync_directory(path.parent)

    def _rotate(self, valid):
        # All entries have passed read-back validation, newest first. Scheduled,
        # manual and upgrade backups share one limit.
        for path, manifest in valid[self.LIMIT:]:
            self._remove_snapshot(path, [*manifest['databases'], 'manifest.json'],
                                  ('manifest.json', manifest))
        legacy = self.db.db_path.parent / 'before-data-layout-v2'
        if len(valid) < self.LIMIT or _linked(legacy) or not legacy.is_dir():
            return
        # The old upgrader needs its separate restart snapshot until migration
        # has succeeded and two full backups of this dataset exist.
        if self.db.layout_version != 3 or any(
                m['layout_version'] != 3 or m.get('dataset_id') != self.db._dataset_id
                for _, m in valid[:self.LIMIT]):
            return
        marker = legacy / 'snapshot.json'
        if _linked(marker) or not marker.is_file():
            return
        try:
            meta = json.loads(marker.read_text(encoding='utf-8'))
        except ValueError:
            return
        if not isinstance(meta, dict) or set(meta) != {'modules'} or type(meta['modules']) is not bool:
            return
        files = ['snapshot.json', 'app.db']
        if meta['modules']:
            files.extend(['control.db', 'browse.db'])
        for name in files[1:]:
            for suffix in ('-wal', '-shm'):
                sidecar = legacy / (name + suffix)
                if sidecar.exists():
                    if suffix == '-wal' and sidecar.stat().st_size:
                        return
                    files.append(sidecar.name)
        self._remove_snapshot(legacy, files, ('snapshot.json', meta))

    def status(self):
        latest = None
        for path in self._generations():
            try:
                manifest = json.loads((path / 'manifest.json').read_text(encoding='utf-8'))
                if manifest.get('version') == 1:
                    latest = {'path': str(path), 'created_at': manifest.get('created_at'), 'reason': manifest.get('reason')}
                    break
            except (OSError, ValueError, AttributeError):
                continue
        return {'last_attempt': self.last_result, 'latest': latest, 'interval_hours': 24,
                'retention': self.LIMIT, 'media_included': False}

    def _create(self, reason='scheduled', *, force=False):
        """Keep complete generations; a failed attempt never prunes good ones.

        BEGIN IMMEDIATE reserves every attached database against other writers.
        Separate read connections run the SQLite backup API while those locks
        are held, so all files represent the same application write boundary.
        """
        from app.services.content_shards import attach, check_database, check_catalog, checked_path, verify_identity
        root = self.db.db_path.parent
        parent = root / 'backups'
        with self.lock:
            if _linked(parent):
                raise RuntimeError('备份目录不能是符号链接')
            parent.mkdir(exist_ok=True)
            complete = self._generations()
            valid = []
            recent = None
            for path in complete:
                try:
                    manifest = self.validate(path)
                except (OSError, ValueError, sqlite3.Error, RuntimeError, AttributeError):
                    # An invalid backup is not a substitute for either good copy.
                    continue
                valid.append((path, manifest))
                age = (datetime.now(timezone.utc) - datetime.fromisoformat(manifest['created_at'])).total_seconds()
                if (not force and recent is None and 0 <= age < 86400
                        and manifest['layout_version'] == self.db.layout_version
                        and manifest.get('dataset_id') == self.db._dataset_id):
                    recent = path
            if recent is not None:
                self._rotate(valid)
                return {'skipped': True, 'path': str(recent)}
            name = datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%S%fZ') + '-' + uuid4().hex[:8]
            stage, target = parent / ('.pending-' + name), parent / name
            with _staging(stage):
                with self.db._write_lock:
                    names = self.db.database_names()
                    # Never open a missing source using sqlite's create-if-missing mode.
                    with closing(sqlite3.connect(checked_path(root, 'app').resolve().as_uri() + '?mode=rw', uri=True, timeout=60)) as guard:
                        if self.db.shards_enabled:
                            verify_identity(guard, 'main', self.db._dataset_id, 'app')
                        guard.execute('pragma journal_mode=delete')
                        guard.execute('pragma synchronous=extra')
                        for module in names[1:]:
                            attach(guard, root, module, dataset_id=self.db._dataset_id)
                        guard.execute('begin immediate')
                        try:
                            check_database(guard, ('main', *names[1:]))
                            if self.db.shards_enabled:
                                check_catalog(guard)
                            for module in names:
                                source = checked_path(root, module)
                                destination = stage / source.name
                                with closing(sqlite3.connect(source.resolve().as_uri() + '?mode=ro', uri=True)) as src, closing(sqlite3.connect(destination)) as dst:
                                    src.backup(dst)
                                    if [r[0] for r in dst.execute('pragma quick_check')] != ['ok']:
                                        raise RuntimeError(f'备份校验失败：{source.name}')
                                sync_file(destination)
                            atomic_json(stage / 'manifest.json', {
                                'version': 1, 'layout_version': self.db.layout_version,
                                'dataset_id': self.db._dataset_id, 'reason': reason,
                                'created_at': datetime.now(timezone.utc).isoformat(),
                                'databases': [f'{module}.db' for module in names],
                                'media_included': False,
                            })
                        finally:
                            guard.rollback()
                # All copied files are now independent of the live databases.
                # Validation, publication and retention need only the backup lock.
                published = self.validate(stage)
                sync_directory(stage)
                stage.rename(target)
                sync_directory(parent)
            self._rotate([(target, published), *valid])
            return {'skipped': False, 'path': str(target), 'databases': len(names)}
