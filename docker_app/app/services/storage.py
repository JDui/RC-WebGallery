from __future__ import annotations

import os
import shutil
import sqlite3
import tempfile
from contextlib import ExitStack, contextmanager, nullcontext
from pathlib import Path
from typing import Iterable, Iterator

from app.config import AppConfig
from app.services.utils import date_key, loads_json, safe_slug
from app.services.task_priority import TaskPriorityCoordinator


class _DiskPaths:
    """An exact path set with a small SQLite cache instead of Python Path objects."""
    def __init__(self, directory: Path):
        self.directory = tempfile.TemporaryDirectory(dir=directory, prefix='.storage-scan-')
        self.connection = sqlite3.connect(Path(self.directory.name) / 'paths.db')
        self.connection.execute('pragma journal_mode=off')
        self.connection.execute('pragma cache_size=-1024')
        self.connection.execute('pragma temp_store=file')
        self.connection.execute('create table paths(path text primary key) without rowid')

    def add(self, path: Path) -> bool:
        return bool(self.connection.execute('insert or ignore into paths values(?)', (str(path),)).rowcount)

    def __contains__(self, path: Path) -> bool:
        return self.connection.execute('select 1 from paths where path=?', (str(path),)).fetchone() is not None

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.connection.close()
        self.directory.cleanup()


# Physical tables may live in the main database or in a content partition.
_REFERENCE_FIELDS = {
    'assets': ('rel_path', 'small_thumb_rel_path', 'cover_rel_path', 'reverse_rel_path',
               'thumb_rel_path', 'tiny_thumb_rel_path'),
    'livephoto_pairs': ('image_path', 'video_path'),
    'site_assets': ('rel_path',),
    'subscriptions': ('avatar_url', 'avatar_tiny_url'),
    'site_sources': ('icon_url', 'icon_tiny_url'),
    'folder_locations': ('folder_name', 'media_type', 'rel_dir'),
}


def _watch_reference_tables(connection):
    """Install transactional change counters on the physical tables used by cleanup."""
    tables = {row[0] for row in connection.execute("select name from sqlite_master where type='table'")}
    watched = tables.intersection(_REFERENCE_FIELDS)
    if not watched:
        return False
    with connection:
        connection.execute('begin immediate')
        connection.execute('create table if not exists cleanup_reference_epoch '
                           '(id integer primary key check(id=1), revision integer not null)')
        connection.execute('insert or ignore into cleanup_reference_epoch values(1,0)')
        for table in sorted(watched):
            fields = _REFERENCE_FIELDS[table]
            changed = ' or '.join(f'new.{field} is not old.{field}' for field in fields)
            for operation, event in [('insert', 'after insert'), ('delete', 'after delete'),
                                     ('update', 'after update of ' + ','.join(fields))]:
                condition = ' when ' + changed if operation == 'update' else ''
                connection.execute(f'create trigger if not exists cleanup_ref_{table}_{operation} '
                                   f'{event} on {table}{condition} begin '
                                   'update cleanup_reference_epoch set revision=revision+1 where id=1; end')
    return True


class ReferenceSnapshotChanged(RuntimeError):
    """A cleanup must rescan before deciding whether to unlink another file."""


class _ReferenceWatch:
    """Detect changed references, schema changes and database file replacement."""
    def __init__(self, db):
        self.db = db
        self.stack = ExitStack()
        self.names = tuple(db.database_names())
        self.entries = []
        try:
            for name in self.names:
                path = db.db_path if name == 'app' else db.db_path.with_name(f'{name}.db')
                stat = path.stat()
                connection = sqlite3.connect(path.resolve().as_uri() + '?mode=rw', uri=True)
                self.stack.callback(connection.close)
                connection.execute('pragma cache_size=-256')
                tracked = _watch_reference_tables(connection)
                connection.execute('pragma query_only=on')
                query = ('select schema_version, revision from pragma_schema_version, cleanup_reference_epoch where id=1'
                         if tracked else 'pragma schema_version')
                revision = connection.execute(query).fetchone()
                self.entries.append((path, stat.st_dev, stat.st_ino, connection, query, revision))
        except BaseException:
            self.stack.close()
            raise

    def check(self):
        if tuple(self.db.database_names()) != self.names:
            raise RuntimeError('数据库布局已更新，请重新执行清理')
        for path, device, inode, connection, query, revision in self.entries:
            stat = path.stat()
            if (stat.st_dev, stat.st_ino) != (device, inode):
                raise RuntimeError('数据库文件已替换，请重新执行清理')
            current = connection.execute(query).fetchone()
            if not current or current[0] != revision[0]:
                raise RuntimeError('数据库结构已更新，请重新执行清理')
            if current != revision:
                raise ReferenceSnapshotChanged('图库引用已更新，清理已安全停止，请重新执行清理')

    def close(self):
        self.stack.close()


class StorageService:
    def __init__(self, config: AppConfig, priority: TaskPriorityCoordinator | None = None) -> None:
        self.config = config
        self.priority = priority
        self.db = None
        self.immich_cache = None
        self.waiting = None

    def download_guard(self, folder):
        from contextlib import nullcontext
        return self.waiting.guard(folder) if self.waiting else nullcontext()

    def is_waiting(self, folder):
        return bool(self.waiting and self.waiting.status(folder)['state'] != 'archived')

    def prepare_download(self, folder, source, date):
        if self.waiting:
            self.waiting.reserve(folder, source, date)
        self.prepare_folder(folder, source, date)

    @property
    def uses_immich(self) -> bool:
        return bool(self.immich_cache and self.immich_cache.enabled)

    def preview_asset(self, asset):
        if asset and self.uses_immich and asset.get("id") and not str(asset.get("url")).startswith("/storage/data/Waiting/"):
            url = f"/api/gallery/immich/{asset['id']}"
            return {**asset, "small_thumb_url": url, "thumb_url": url, "cover_url": url}
        return asset

    def prepare_folder(self, folder_name: str, source: str, pub_date: str | None) -> None:
        """Allocate once; existing legacy paths stay valid until explicit migration."""
        if self.db is None:
            return
        with self.db.connect() as conn:
            enabled = conn.execute('select version from data_layout where id=1').fetchone()[0] >= 2
            if not enabled:
                return
            for media_type in ('images', 'livephoto'):
                legacy = self.config.data_dir / media_type / folder_name
                target = legacy if legacy.exists() else self.layout_folder(media_type, folder_name, source, pub_date)
                conn.execute('insert or ignore into folder_locations values(?,?,?)',
                             (folder_name, media_type, self.relative_to_storage(target)))

    def layout_folder(self, media_type: str, folder_name: str, source: str, pub_date: str | None) -> Path:
        if Path(folder_name).name != folder_name or folder_name in ('.', '..'):
            raise ValueError('非法内容目录')
        return self.config.data_dir / media_type / safe_slug(source, 'unknown') / date_key(pub_date) / folder_name

    def _media_folder(self, media_type: str, folder_name: str) -> Path:
        if Path(folder_name).name != folder_name or folder_name in ('.', '..'):
            raise ValueError('非法内容目录')
        if self.db is not None:
            with self.db.connect() as conn:
                row = conn.execute('select rel_dir from folder_locations where folder_name=? and media_type=?',
                                   (folder_name, media_type)).fetchone()
            if row:
                self.resolve_storage_path(row[0])  # validate containment before use
                return self.config.storage_root / row[0]
        return self.config.data_dir / media_type / folder_name

    def media_folder_names(self) -> set[str]:
        names = set()
        mapped_sources = {'images': set(), 'livephoto': set()}
        if self.db is not None:
            with self.db.connect() as conn:
                for row in conn.execute('select * from folder_locations'):
                    path = self.resolve_storage_path(row['rel_dir'])
                    if path.is_dir():
                        names.add(row['folder_name'])
                    parts = Path(row['rel_dir']).parts
                    if len(parts) > 3:
                        mapped_sources[row['media_type']].add(parts[2])
        for media_type in mapped_sources:
            root = self.config.data_dir / media_type
            if root.exists():
                names.update(p.name for p in root.iterdir() if p.is_dir() and p.name not in mapped_sources[media_type] and not p.name.startswith(('bilibili-', 'xhs-')))
        return names

    def ensure(self) -> None:
        self.config.config_dir.mkdir(parents=True, exist_ok=True)
        self.config.images_dir.mkdir(parents=True, exist_ok=True)
        self.config.livephoto_dir.mkdir(parents=True, exist_ok=True)

    def image_folder(self, folder_name: str) -> Path:
        return self._media_folder('images', folder_name)

    def livephoto_folder(self, folder_name: str) -> Path:
        return self._media_folder('livephoto', folder_name)

    def site_post_folder(self, source_slug: str, pub_date: str | None, post_slug: str, *, name=None) -> Path:
        folder = (
            self.config.data_dir
            / "sites"
            / safe_slug(source_slug, "source")
            / date_key(pub_date)
            / safe_slug(post_slug, "post")
        )
        if name and self.waiting:
            folder = self.waiting.reserve(name, source_slug, pub_date, site=folder)
        folder.mkdir(parents=True, exist_ok=True)
        return folder

    def remove_site_source_assets(self, source_slug: str) -> int:
        self._background_checkpoint()
        folder = self.config.data_dir / "sites" / safe_slug(source_slug, "source")
        if not folder.exists():
            return 0
        removed = sum(1 for item in folder.rglob("*") if item.is_file())
        shutil.rmtree(folder)
        return removed

    def remove_folder_assets(self, folder_name: str) -> int:
        removed = 0
        for folder in (self.image_folder(folder_name), self.livephoto_folder(folder_name)):
            self._background_checkpoint()
            if folder.exists():
                shutil.rmtree(folder)
                removed += 1
        return removed

    def clear_folder_thumbnail_derivatives(self, folder_name: str) -> int:
        removed = 0
        for folder in (self.image_folder(folder_name), self.livephoto_folder(folder_name)):
            self._background_checkpoint()
            thumbs = folder / ".thumbs"
            if not thumbs.exists():
                continue
            for target in thumbs.rglob("*.webp"):
                if target.is_file():
                    target.unlink(missing_ok=True)
                    removed += 1
        return removed

    def clear_thumbnail_level(self, level: str) -> int:
        targets = {
            "thumb": lambda thumbs: [item for item in thumbs.glob("*.webp") if item.is_file()],
            "small": lambda thumbs: [item for item in (thumbs / "small").glob("*.webp") if item.is_file()],
        }
        if level not in targets:
            raise ValueError("unsupported thumbnail level")
        removed = 0
        for root in (self.config.images_dir, self.config.livephoto_dir, self.config.data_dir / "sites"):
            if not root.exists():
                continue
            for thumbs in root.rglob(".thumbs"):
                self._background_checkpoint()
                if not thumbs.is_dir():
                    continue
                for target in targets[level](thumbs):
                    self._background_checkpoint()
                    target.unlink(missing_ok=True)
                    removed += 1
        return removed

    def resolve_storage_path(self, rel_path: str | None) -> Path | None:
        if not rel_path:
            return None
        root = self.config.storage_root.resolve()
        path = (root / rel_path).resolve()
        if not path.is_relative_to(root):
            raise ValueError('媒体路径超出 storage 目录')
        return path

    def remove_asset_files(self, asset: dict) -> int:
        removed = 0
        for key in ("rel_path", "thumb_rel_path", "small_thumb_rel_path", "tiny_thumb_rel_path", "cover_rel_path", "reverse_rel_path"):
            self._background_checkpoint()
            path = self.resolve_storage_path(asset.get(key))
            if path and path.exists():
                path.unlink(missing_ok=True)
                removed += 1
        if asset.get("media_type") == "livephoto":
            live_folder = self.livephoto_folder(asset["folder_name"])
            source_cover = live_folder / ".source_covers" / f"{Path(asset['filename']).stem}.jpg"
            if source_cover.exists():
                source_cover.unlink(missing_ok=True)
                removed += 1
        return removed

    @contextmanager
    def reference_protection(self, *, exclude_media_thumbs=False):
        """Reuse one exact, disk-backed protection snapshot for a cleanup batch.

        Callers must let a changed-reference error stop/retry the batch; a
        snapshot is never silently refreshed after deletion has begun.
        """
        with ExitStack() as stack:
            watch = None
            if self.db is not None:
                with self.db._write_lock:
                    watch = _ReferenceWatch(self.db)
                stack.callback(watch.close)
            protected = stack.enter_context(_DiskPaths(self.config.data_dir))
            for path in self._reference_paths(exclude_media_thumbs=exclude_media_thumbs):
                protected.add(path)
            if watch is not None:
                watch.check()
            yield protected, watch

    def _asset_file_candidates(self, asset):
        root = self.config.storage_root.resolve()
        for key in ('rel_path', 'thumb_rel_path', 'small_thumb_rel_path', 'tiny_thumb_rel_path',
                    'cover_rel_path', 'reverse_rel_path'):
            if asset.get(key):
                yield root / asset[key]
        if asset.get('media_type') == 'livephoto':
            yield self.livephoto_folder(asset['folder_name']) / '.source_covers' / (Path(asset['filename']).stem + '.jpg')

    def _safe_cleanup_path(self, path):
        root = self.config.storage_root.resolve()
        path = Path(os.path.abspath(path))
        for parent in path.parents:
            if parent == root:
                break
            if parent.is_symlink() or parent.is_junction():
                return None
        if not (path.parent.resolve() / path.name).is_relative_to(root):
            return None
        return path

    def protected_asset_paths(self, asset, protection=None) -> set[Path]:
        with self.reference_protection() if protection is None else nullcontext(protection) as (protected, watch):
            with self.db._write_lock if self.db is not None else nullcontext():
                if watch is not None:
                    watch.check()
                return {path.resolve() for path in self._asset_file_candidates(asset)
                        if self._safe_cleanup_path(path) is not None and path.resolve() in protected}

    def remove_unreferenced_asset_files(self, asset, protection=None) -> int:
        removed = 0
        with self.reference_protection() if protection is None else nullcontext(protection) as (protected, watch):
            for candidate in self._asset_file_candidates(asset):
                self._background_checkpoint()
                with self.db._write_lock if self.db is not None else nullcontext():
                    if watch is not None:
                        watch.check()
                    path = self._safe_cleanup_path(candidate)
                    if path is not None and (path.is_file() or path.is_symlink()) and path.resolve() not in protected:
                        path.unlink(missing_ok=True)
                        removed += 1
        return removed

    def remove_unreferenced_folder_files(self, folder_name, protection=None) -> int:
        removed = 0

        def postorder(root):
            # scandir keeps only the current directory iterator, not the entire
            # subtree; final symlinks are yielded for unlink, never traversed.
            with os.scandir(root) as entries:
                for entry in entries:
                    path = Path(entry.path)
                    if entry.is_dir(follow_symlinks=False) and not path.is_junction():
                        yield from postorder(path)
                    yield path

        with self.reference_protection() if protection is None else nullcontext(protection) as (protected, watch):
            for root in (self.image_folder(folder_name), self.livephoto_folder(folder_name)):
                if not root.is_dir() or root.is_symlink() or root.is_junction():
                    continue
                for candidate in postorder(root):
                    self._background_checkpoint()
                    with self.db._write_lock if self.db is not None else nullcontext():
                        if watch is not None:
                            watch.check()
                        if self.db is not None and self.db.get_folder(folder_name) is not None:
                            return removed
                        path = self._safe_cleanup_path(candidate)
                        if path is None:
                            continue
                        if path.is_dir() and not path.is_symlink() and not path.is_junction():
                            try:
                                path.rmdir()
                            except OSError:
                                pass
                        elif (path.is_file() or path.is_symlink()) and path.resolve() not in protected:
                            path.unlink(missing_ok=True)
                            removed += 1
                with self.db._write_lock if self.db is not None else nullcontext():
                    if watch is not None:
                        watch.check()
                    if self.db is None or self.db.get_folder(folder_name) is None:
                        try:
                            root.rmdir()
                        except OSError:
                            pass
        return removed

    def clear_library_data(self) -> dict[str, int]:
        removed = {"images": 0, "livephoto": 0}
        for key, folder in (("images", self.config.images_dir), ("livephoto", self.config.livephoto_dir)):
            self._background_checkpoint()
            if folder.exists():
                children = list(folder.iterdir())
                removed[key] = len(children)
                shutil.rmtree(folder)
            folder.mkdir(parents=True, exist_ok=True)
        return removed

    def relative_to_storage(self, path: Path) -> str:
        return path.resolve().relative_to(self.config.storage_root.resolve()).as_posix()

    def storage_url(self, path: str | None) -> str | None:
        if not path:
            return None
        return f"/storage/{path}"

    def storage_usage_stats(self, trash_items: list[dict] | None = None) -> dict[str, int]:
        totals = {key: 0 for key in ('image_bytes', 'thumbnail_bytes', 'trash_bytes',
                                     'image_files', 'thumbnail_files', 'trash_files')}
        with _DiskPaths(self.config.data_dir) as garbage:
            for path in self.trash_asset_files(trash_items or []):
                garbage.add(path)
                totals['trash_files'] += 1
                totals['trash_bytes'] += self._sum_file_sizes((path,))
            for root in (self.config.images_dir, self.config.livephoto_dir, self.config.data_dir / 'sites'):
                for path in self._files_under(root, include_thumbnails=None):
                    if path in garbage:
                        continue
                    is_thumb = any(part in ('.thumbs', '.covers', '.reverse') for part in path.parts)
                    prefix = 'thumbnail' if is_thumb else 'image'
                    totals[prefix + '_files'] += 1
                    totals[prefix + '_bytes'] += self._sum_file_sizes((path,))
        return totals

    def cleanup_trash_asset_files(self, trash_items: list[dict]) -> dict[str, int]:
        removed_bytes = removed_files = 0
        with self._trash_candidates(trash_items, require_stable=True) as (files, watch):
            for path in files:
                self._background_checkpoint()
                # Reference validation and unlink share the application's write
                # lock, closing the foreground mutation race for each file.
                with self.db._write_lock if self.db is not None else ExitStack():
                    if watch is not None:
                        watch.check()
                    if path.exists() and path.is_file():
                        removed_bytes += path.stat().st_size
                        path.unlink(missing_ok=True)
                        removed_files += 1
        if self.db is not None:
            with self.db.connect() as conn:
                conn.execute('update assets set tiny_thumb_rel_path=null where tiny_thumb_rel_path is not null')
                conn.execute("update assets set thumb_rel_path=small_thumb_rel_path where thumb_rel_path like '%/.thumbs/%.webp'")
        return {"removed_files": removed_files, "removed_bytes": removed_bytes}

    def trash_asset_files(self, trash_items: list[dict]) -> Iterator[Path]:
        with self._trash_candidates(trash_items) as (files, _):
            yield from files

    def _reference_paths(self, *, include_legacy_thumbnails: bool = True, exclude_media_thumbs=False) -> Iterator[Path]:
        if self.db is None:
            return
        asset_fields = _REFERENCE_FIELDS['assets']
        if exclude_media_thumbs:
            asset_fields = tuple(field for field in asset_fields if field not in (
                'thumb_rel_path', 'small_thumb_rel_path', 'tiny_thumb_rel_path'))
        if not include_legacy_thumbnails:
            asset_fields = tuple(field for field in asset_fields if field not in ('thumb_rel_path', 'tiny_thumb_rel_path'))
        tables = (
            ('assets', ('id',), asset_fields, False),
            ('livephoto_pairs', ('folder_name', 'pair_index'), ('image_path', 'video_path'), False),
            ('site_assets', ('id',), ('rel_path',), False),
            ('subscriptions', ('uid',), ('avatar_url', 'avatar_tiny_url'), True),
            ('site_sources', ('id',), ('icon_url', 'icon_tiny_url'), True),
        )
        for table, keys, fields, urls in tables:
            after = None
            while True:
                where, params = '', ()
                if after is not None:
                    where = ' where (' + ','.join(keys) + ') > (' + ','.join('?' for _ in keys) + ')'
                    params = after
                with self.db.connect() as conn:
                    page = list(conn.execute('select ' + ','.join((*keys, *fields)) + ' from ' + table
                        + where + ' order by ' + ','.join(keys) + ' limit 256', params))
                if not page:
                    break
                after = tuple(page[-1][key] for key in keys)
                for row in page:
                    self._background_checkpoint()
                    for field in fields:
                        value = row[field]
                        if not value:
                            continue
                        if urls:
                            if not value.startswith('/storage/'):
                                continue
                            value = value[len('/storage/'):].split('?')[0]
                        yield self.resolve_storage_path(value)

    @contextmanager
    def _trash_candidates(self, trash_items, *, require_stable=False):
        with ExitStack() as stack:
            watch = None
            if require_stable and self.db is not None:
                with self.db._write_lock:
                    watch = _ReferenceWatch(self.db)
                stack.callback(watch.close)
            protected = stack.enter_context(_DiskPaths(self.config.data_dir))
            seen = stack.enter_context(_DiskPaths(self.config.data_dir))
            # This explicit cleanup also retires the old thumb/tiny levels and
            # clears their database columns after deletion. Generic deferred
            # deletion uses reference_protection(), which protects every field.
            for path in self._reference_paths(include_legacy_thumbnails=False):
                protected.add(path)
            if watch is not None:
                watch.check()
            yield self._iter_trash_candidates(trash_items, protected, seen), watch

    def _iter_trash_candidates(self, trash_items, protected, seen):
        def collect(path):
            # Preserve the final symlink as a link (unlinking it is harmless),
            # and never traverse a directory link to enumerate/delete targets.
            root = self.config.storage_root.resolve()
            path = Path(os.path.abspath(root / path))
            for parent in path.parents:
                if parent == root:
                    break
                if parent.is_symlink() or parent.is_junction():
                    return
            # Expand Windows 8.3 parent aliases without resolving the final
            # symlink, which must remain the link we would unlink.
            canonical = path.parent.resolve() / path.name
            if not canonical.is_relative_to(root):
                return
            if (path.is_file() or path.is_symlink()) and path.resolve() not in protected and path not in seen:
                seen.add(path)
                return path
            return None

        for item in trash_items:
            self._background_checkpoint()
            for asset in loads_json(item.get("assets_json"), []):
                self._background_checkpoint()
                for key in ("rel_path", "thumb_rel_path", "small_thumb_rel_path", "tiny_thumb_rel_path", "cover_rel_path", "reverse_rel_path"):
                    if asset.get(key):
                        candidate = collect(asset[key])
                        if candidate is not None:
                            yield candidate
        # Only media derivatives: avatar/icon tiny files live outside .thumbs and
        # remain protected even if a legacy installation stored one here.
        for root in (self.config.images_dir, self.config.livephoto_dir, self.config.data_dir / 'sites'):
            if not root.exists():
                continue
            for thumbs in root.rglob('.thumbs'):
                if thumbs.is_dir() and not thumbs.is_symlink() and not thumbs.is_junction():
                    for path in thumbs.glob('*.webp'):
                        self._background_checkpoint()
                        candidate = collect(path)
                        if candidate is not None:
                            yield candidate
            for tiny in root.rglob('tiny'):
                if tiny.is_dir() and not tiny.is_symlink() and not tiny.is_junction() and tiny.parent.name == '.thumbs':
                    for path in tiny.rglob('*'):
                        self._background_checkpoint()
                        candidate = collect(path)
                        if candidate is not None:
                            yield candidate

    def _files_under(self, root: Path, include_thumbnails: bool | None) -> Iterator[Path]:
        if not root.exists():
            return
        for path in root.rglob("*"):
            self._background_checkpoint()
            if not path.is_file():
                continue
            parts = set(path.parts)
            is_thumb = ".thumbs" in parts or ".source_covers" in parts
            if include_thumbnails is not None and include_thumbnails != is_thumb:
                continue
            yield path

    def _thumbnail_files_under(self, root: Path) -> Iterator[Path]:
        return self._files_under(root, include_thumbnails=True)

    def _sum_file_sizes(self, files: Iterable[Path]) -> int:
        total = 0
        for path in files:
            self._background_checkpoint()
            try:
                total += path.stat().st_size
            except FileNotFoundError:
                continue
        return total

    def _background_checkpoint(self) -> None:
        if self.priority is not None:
            self.priority.background_checkpoint()
