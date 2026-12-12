"""Single-copy XHS archives. Only remove a legacy copy after committing its replacement."""
from __future__ import annotations

import hashlib
import logging
import os
from pathlib import Path
import re
from uuid import uuid4

from app.services.database_safety import atomic_json, sync_directory

log = logging.getLogger(__name__)


def _digest(path):
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def _regular(storage, relative):
    if not relative or '..' in Path(relative).parts or Path(relative).is_absolute():
        return None
    path = storage.config.storage_root.resolve() / relative
    if path.is_symlink() or path.resolve() != path or not path.is_file():
        return None
    return path


def _verified(storage, row):
    """A rewritten Live Photo must match the recorded post-pairing digest."""
    old, new = row['old_path'], row['new_path']
    if not re.fullmatch(r'data/sites/xhs-\d+/[^/]+/[\w-]+/\d{3}-(?:image|livephoto|video)\.\w+', old):
        return False
    if not new.startswith(('data/images/', 'data/livephoto/')) or not row['original'] or not row['archived']:
        return False
    source, target = _regular(storage, old), _regular(storage, new)
    return bool(source and target and _digest(target) == row['archived']
                and _digest(source) == row['original'])


def _pending(db, storage, *, just_verified=()):
    with db.connect() as conn:
        pending = list(conn.execute('select * from main.pending_xhs_cache_cleanup'))
        if not pending:
            return 0, 0
        refs = {r[0] for r in conn.execute("select rel_path from site_assets where rel_path like 'data/sites/xhs-%'")}
        refs.update(r[0] for r in conn.execute("select rel_path from assets where rel_path like 'data/sites/xhs-%'"))
        current = dict(conn.execute("select id,rel_path from site_assets where url like 'urn:xhs:%'"))
    finished, freed, parents = [], 0, set()
    for row in pending:
        old = row['old_path']
        try:
            if old in refs or current.get(row['asset_id']) != row['new_path']:
                continue
            path = storage.config.storage_root / old
            if not path.exists():
                finished.append((old,))
                continue
            if old not in just_verified and not _verified(storage, row):
                continue
            source, target = _regular(storage, old), _regular(storage, row['new_path'])
            if not source or not target or _stamp(source) != row['old_stamp'] or _stamp(target) != row['new_stamp']:
                continue
            size = source.stat().st_size if source.stat().st_nlink == 1 else 0
            source.unlink()
            freed += size
            parents.add(source.parent)
            finished.append((old,))
        except OSError:
            log.warning('小红书旧副本清理延后，媒体编号 %s', row['asset_id'])
    for parent in parents:
        for directory in (parent, parent.parent, parent.parent.parent):
            try:
                directory.rmdir()
            except OSError:
                break
    with db.connect() as conn:
        conn.executemany('delete from main.pending_xhs_cache_cleanup where old_path=?', finished)
    return len(finished), freed


def _stamp(path):
    stat = path.stat()
    return f'{stat.st_dev}:{stat.st_ino}:{stat.st_size}:{stat.st_mtime_ns}'


def _shared_file(first, other):
    """Independent filenames for different posts, one inode for identical ordinary media."""
    if first.samefile(other):
        return False
    link = other.with_name(f'.xhs-{uuid4().hex}.link')
    try:
        os.link(first, link)
        os.replace(link, other)
        sync_directory(other.parent)
        return True
    except OSError:
        return False  # No hard link support: leave both originals intact.
    finally:
        link.unlink(missing_ok=True)


def migrate_archive(db, storage):
    # Called under the application instance lock, before the scheduler and HTTP service.
    with db.connect() as conn:
        conn.execute('''create table if not exists main.pending_xhs_cache_cleanup(
            old_path text primary key, new_path text not null, asset_id integer not null,
            original text not null, archived text not null, old_stamp text not null, new_stamp text not null)''')
    resumed, recovered_bytes = _pending(db, storage)
    with db.connect() as conn:
        rows = list(conn.execute("""select s.id asset_id,s.rel_path old_path,s.filename,s.url,s.media_type,
            l.source_id,l.note_id,d.sha256 original,a.rel_path new_path,a.pair_index,
            case when lp.status='ready' and lp.image_path=a.rel_path then lp.image_checksum
                 when lp.status='ready' and lp.video_path=a.rel_path then lp.video_checksum
                 else d.sha256 end archived,lp.content_id,lp.transaction_json
            from xhs_like_state l join site_assets s on s.post_id=l.site_post_id
            join xhs_asset_details d on d.asset_id=s.id
            join assets a on a.folder_name='xhs_'||l.source_id||'_'||l.note_id
                and a.media_type=s.media_type and substr(a.filename,6)=s.filename
            left join livephoto_pairs lp on lp.folder_name=a.folder_name and lp.pair_index=a.pair_index
            where s.status='ready' and a.status='ready' and s.rel_path like 'data/sites/xhs-%'
            order by s.id"""))
    if not rows and not resumed:
        return
    ready, shared, first = [], 0, {}
    for row in rows:
        source, note, index = row['source_id'], row['note_id'], row['pair_index']
        old, new = Path(row['old_path']), Path(row['new_path'])
        if (row['transaction_json'] or not index or old.name != row['filename']
                or old.parent.name != note or old.parent.parent.parent.name != f'xhs-{source}'
                or new.parent.name != f'xhs_{source}_{note}' or new.name != f"{index:03d}__{old.name}"
                or row['url'] != f"urn:xhs:{source}:{note}:{index - 1}:{row['media_type']}"):
            continue
        try:
            original = _regular(storage, row['old_path'])
            archive = _regular(storage, row['new_path'])
            if not original or not archive:
                continue
            before = (_stamp(original), _stamp(archive))
            if not _verified(storage, row) or before != (_stamp(original), _stamp(archive)):
                continue
            if not ready:
                db.backups.create('before-xhs-single-copy', force=True)
            if not row['content_id'] and row['media_type'] != 'livephoto':
                key = (source, row['media_type'], row['archived'])
                if key in first:
                    shared += int(_shared_file(first[key], archive))
                else:
                    first[key] = archive
            ready.append((row['old_path'], row['new_path'], row['asset_id'], row['original'],
                          row['archived'], _stamp(original), _stamp(archive)))
        except OSError:
            log.warning('小红书旧副本暂未合并，媒体编号 %s', row['asset_id'])
    with db.connect() as conn:
        for plan in ready:
            old, new, identity = plan[:3]
            if conn.execute("update site_assets set rel_path=? where id=? and rel_path=? and status='ready'",
                            (new, identity, old)).rowcount == 1:
                conn.execute('insert into main.pending_xhs_cache_cleanup values(?,?,?,?,?,?,?)', plan)
    removed, freed = _pending(db, storage, just_verified={plan[0] for plan in ready})
    report = dict(matched=len(rows), migrated=len(ready), removed=removed + resumed,
                  released_bytes=freed + recovered_bytes, shared=shared, skipped=len(rows) - len(ready))
    atomic_json(storage.config.config_dir / 'xhs-single-copy.json', report)
    log.info('小红书单份归档 %s', report)
