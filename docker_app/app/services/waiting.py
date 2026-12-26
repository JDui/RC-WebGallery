"""New subscription posts stay outside the three Immich import roots until reviewed."""
import json
import logging
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from threading import Lock
from weakref import WeakValueDictionary

from app.services.utils import now_iso

log = logging.getLogger(__name__)
PREFIX = 'data/Waiting/'
PATH_FIELDS = {
    'assets': ('rel_path', 'thumb_rel_path', 'small_thumb_rel_path', 'tiny_thumb_rel_path',
               'cover_rel_path', 'reverse_rel_path', 'metadata_json'),
    'livephoto_pairs': ('image_path', 'video_path', 'transaction_json'),
    'folders': ('metadata_json',),
    'folder_index': ('preview_assets_json',),
    'pair_index': ('preview_url', 'thumb_url', 'image_json', 'livephoto_json'),
    'trash_items': ('folder_json', 'assets_json'),
}


class WaitingPool:
    def __init__(self, storage):
        self.storage = storage
        self.db = storage.db
        self.root = storage.config.data_dir / 'Waiting'
        self.executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix='archive')
        self.locks = WeakValueDictionary()
        self.lock_map = Lock()

    def guard(self, folder):
        with self.lock_map:
            return self.locks.setdefault(folder, Lock())

    def start(self):
        self.root.mkdir(exist_ok=True)
        if self.root.is_symlink():
            raise RuntimeError('待审目录不能是符号链接')
        with self.db.connect() as conn:
            conn.execute("""create table if not exists waiting_posts(
                folder_name text primary key, kind text not null, created_at text not null,
                site_dir text unique, state text not null default 'waiting',
                journal text, error text)""")
            conn.execute("""create table if not exists waiting_scan(
                id integer primary key check(id=1), source text not null)""")
            pending = conn.execute("select folder_name from waiting_posts where state in ('archiving','finishing')").fetchall()
        if not pending:
            self._flush_scan()
        for row in pending:
            self.executor.submit(self._run, row[0])

    @staticmethod
    def _busy(conn):
        return bool(conn.execute("select 1 from waiting_posts where state in ('archiving','finishing') limit 1").fetchone())

    def has_transfers(self):
        with self.db.read_connect() as conn:
            # A previously pending HTTP retry must also wait for the final handoff.
            return self._busy(conn) or bool(conn.execute("select 1 from waiting_scan limit 1").fetchone())

    def _flush_scan(self):
        # A successful transfer may precede a failed final item or a restart.
        # Hand off to Immich's persistent outbox only once the whole queue drains.
        with self.db.connect() as conn:
            if self._busy(conn):
                return
            row = conn.execute("select source from waiting_scan where id=1").fetchone()
            if not row:
                return
            cache = self.storage.immich_cache
            if self.storage.uses_immich and json.loads(row[0]) == getattr(cache, 'source', None):
                cache.sync.media_added()
            conn.execute('delete from waiting_scan where id=1')

    def reserve(self, folder, source, date, site=None):
        """Record normal destinations under Waiting before the downloader opens any file."""
        data = self.storage.config.data_dir
        kind = 'site' if site else ('xhs' if source.startswith('xhs-') else 'up')
        with self.db.connect() as conn:
            current = conn.execute('select site_dir from waiting_posts where folder_name=?', (folder,)).fetchone()
            if current:
                return self.root / current[0] if current[0] else None
            if conn.execute('select 1 from folders where folder_name=?', (folder,)).fetchone():
                return site
            nested = not site and conn.execute('select version from data_layout where id=1').fetchone()[0] >= 2
            targets = {}
            for media in ('images', 'livephoto'):
                target = self.storage.layout_folder(media, folder, source, date)
                if not nested:
                    target = data / media / folder
                if (data / media / folder).exists() or target.exists():
                    return site
                targets[media] = self.root / target.relative_to(data)
            if site and site.exists():
                return site
            conn.execute('insert into waiting_posts(folder_name,kind,created_at,site_dir) values(?,?,?,?)',
                         (folder, kind, now_iso(), site.relative_to(data).as_posix() if site else None))
            for media, target in targets.items():
                conn.execute('insert into folder_locations values(?,?,?) on conflict(folder_name,media_type) '
                             'do update set rel_dir=excluded.rel_dir',
                             (folder, media, self.storage.relative_to_storage(target)))
            return self.root / site.relative_to(data) if site else None

    def entries(self, kind='all'):
        with self.db.read_connect() as conn:
            rows = conn.execute("""select w.folder_name,w.created_at,w.error,case when w.state='finishing' then 'archiving' else w.state end as state,w.kind,f.top_dynamic_id,f.source_dynamic_id from waiting_posts w
                join folders f on f.folder_name=w.folder_name where (?='all' or w.kind=?)
                order by w.created_at desc""", (kind, kind))
            return {r['folder_name']: dict(r) for r in rows}

    def statuses(self, names):
        if not names:
            return {}
        with self.db.read_connect() as conn:
            marks = ",".join("?" for _ in names)
            return {r[0]: {"state": r[1], "error": r[2]} for r in conn.execute(
                f"select folder_name,case when state='finishing' then 'archiving' else state end,error from waiting_posts where folder_name in ({marks})", names)}

    def status(self, folder):
        with self.db.read_connect() as conn:
            row = conn.execute('select state,error from waiting_posts where folder_name=?', (folder,)).fetchone()
            return dict(row) if row else {'state': 'archived'}

    def submit_group(self, names):
        """Commit the group once, before any worker can start moving it."""
        folders = list(dict.fromkeys(names))
        queued = set()
        with self.db.connect() as conn:
            for offset in range(0, len(folders), 300):
                chunk = folders[offset:offset + 300]
                marks = ",".join("?" for _ in chunk)
                rows = conn.execute(f"""update waiting_posts set state='archiving',error=null
                    where state='waiting' and folder_name in ({marks})
                    and not exists(select 1 from main.gallery_deletions d
                        where d.folder_name=waiting_posts.folder_name and d.finished_at is null)
                    and exists(select 1 from folders f where f.folder_name=waiting_posts.folder_name)
                    returning folder_name""", chunk)
                queued.update(row[0] for row in rows)
        for folder in folders:
            if folder in queued:
                self.executor.submit(self._run, folder)
        return len(queued)

    def submit(self, folder):
        return {"state": "archiving"} if self.submit_group([folder]) else self.status(folder)

    def _paths(self, rel):
        if not rel.startswith(PREFIX) or len(Path(rel).parts) < 4 or '..' in Path(rel).parts or Path(rel).parts[2] not in ('images','livephoto','sites'):
            raise ValueError('非法待审路径')
        dest = 'data/' + rel[len(PREFIX):]
        old, new = (self.storage.config.storage_root / x for x in (rel, dest))
        if any(p.resolve() != p.absolute() for p in (old, new)):
            raise ValueError('归档路径存在符号链接')
        return old, new

    def _plan(self, folder):
        with self.db.connect() as conn:
            row = conn.execute('select * from waiting_posts where folder_name=?', (folder,)).fetchone()
            if row['journal']:
                return json.loads(row['journal'])
            dirs = dict(conn.execute('select media_type,rel_dir from folder_locations where folder_name=?', (folder,)))
            if row['site_dir']:
                dirs['sites'] = PREFIX + row['site_dir']
            if not conn.execute('select 1 from assets where folder_name=?', (folder,)).fetchone():
                raise ValueError('条目已移除')
            moves = {}
            for kind, rel in dirs.items():
                old, new = self._paths(rel)
                if new.exists():
                    raise ValueError('归档目标已存在，未覆盖文件')
                moves[kind] = [rel, old.is_dir()]
            for (path,) in conn.execute("select rel_path from assets where folder_name=? and status='ready'", (folder,)):
                if not path or not any(path.startswith(d+'/') and exists for d, exists in moves.values()) or not self.storage.resolve_storage_path(path).is_file():
                    raise ValueError('待审文件不完整')
            conn.execute('update waiting_posts set journal=? where folder_name=?', (json.dumps(moves), folder))
            return moves

    def _run(self, folder):
        with self.guard(folder):
            moved = []
            if self.status(folder)['state'] == 'finishing':
                moves = self._plan(folder)
                moved = [self._paths(rel) for rel, exists in moves.values() if exists]
                self._finish(folder, moved, self.storage.uses_immich)
                return
            try:
                moves = self._plan(folder)
                for rel, exists in moves.values():
                    if not exists:
                        continue
                    old, new = self._paths(rel)
                    if old.is_dir():
                        new.parent.mkdir(parents=True, exist_ok=True)
                        if new.exists():
                            raise ValueError('归档目标已存在')
                        old.rename(new)
                    if not new.is_dir():
                        raise ValueError('归档目录缺失')
                    moved.append((old, new))
                clean = self.storage.uses_immich
                with self.db.connect() as conn:
                    for kind, (rel, exists) in moves.items():
                        dest = 'data/' + rel[len(PREFIX):]
                        if kind != 'sites':
                            conn.execute('update folder_locations set rel_dir=? where folder_name=? and media_type=?',
                                         (dest, folder, kind))
                        if not exists:
                            continue
                        before, after = rel+'/', dest+'/'
                        for table, fields in PATH_FIELDS.items():
                            sets = ','.join(f'{f}=replace({f},?,?)' for f in fields)
                            conn.execute(f'update {table} set {sets} where folder_name=?',
                                         [before, after]*len(fields)+[folder])
                        conn.execute('update site_assets set rel_path=replace(rel_path,?,?) where rel_path>=? and rel_path<?',
                                     (before, after, before, rel+'0'))
                    if clean:
                        conn.execute('update assets set thumb_rel_path=null,small_thumb_rel_path=null,tiny_thumb_rel_path=null where folder_name=?', (folder,))
                    conn.execute('delete from gallery_page_cache where instr(payload_json,?)>0', (PREFIX,))
                    # The journal also covers termination between metadata commit and cleanup.
                    conn.execute("update waiting_posts set state='finishing' where folder_name=?", (folder,))
            except Exception as exc:
                log.exception('归档失败')
                keep_plan = False
                for old, new in reversed(moved):
                    try:
                        if new.is_dir() and not old.exists():
                            new.rename(old)
                        else:
                            keep_plan = True
                    except OSError:
                        keep_plan = True
                        log.exception('归档回滚等待重试')
                with self.db.connect() as conn:
                    conn.execute("update waiting_posts set state='waiting',journal=case when ? then journal else null end,error=? where folder_name=?",
                                 (keep_plan, str(exc) if isinstance(exc, ValueError) else '归档失败，请检查存储后重试', folder))
                self._flush_scan()
                return
            self._finish(folder, moved, clean)

    def _finish(self, folder, moved, clean):
        for old, new in moved:
            if clean:
                small = new / '.thumbs' / 'small'
                if not small.is_symlink() and not small.parent.is_symlink():
                    for file in small.glob('*.webp'):
                        try:
                            file.unlink(missing_ok=True)
                        except OSError:
                            log.warning("本地小图清理失败", exc_info=True)
                    for directory in (small, small.parent):
                        try:
                            directory.rmdir()
                        except OSError:
                            pass
            for parent in old.parents:
                if parent == self.root:
                    break
                try:
                    parent.rmdir()
                except OSError:
                    break
        with self.db.connect() as conn:
            if clean and moved:
                source = getattr(self.storage.immich_cache, 'source', None)
                conn.execute("insert or replace into waiting_scan(id,source) values(1,?)", (json.dumps(source),))
            conn.execute('delete from waiting_posts where folder_name=?', (folder,))
            drained = not self._busy(conn)
        if drained:
            self._flush_scan()
