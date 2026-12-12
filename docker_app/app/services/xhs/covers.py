"""Keep XHS video posters usable by the gallery, outside external photo scans."""
from __future__ import annotations

import os
from pathlib import Path
import re

from app.services.database_safety import atomic_json, sync_directory
from app.services.xhs.archive import _regular

POSTER = re.compile(r'^(\d{3})__(?:\d{3}-image\.(?:webp|jpg|jpeg|gif|avif|png)|video-cover\.jpg)$', re.I)


def cover_folder(video_folder):
    directory = video_folder / '.covers'
    if directory.is_symlink() or directory.resolve() != directory.absolute():
        raise ValueError('视频封面目录不能是链接')
    return directory


def poster_files(video_folder):
    directory = cover_folder(video_folder)
    if not directory.is_dir():
        return []
    # A generated .covers/<video stem>.jpg is a derivative, never a gallery image.
    indices = {p.name[:3] for p in video_folder.iterdir()
               if re.fullmatch(r'\d{3}__\d{3}-video\.mp4', p.name) and p.is_file() and not p.is_symlink()}
    return [p for p in directory.iterdir() if POSTER.fullmatch(p.name)
            and p.name[:3] in indices and p.is_file() and not p.is_symlink()]


def _finish_moves(db, storage):
    with db.connect() as conn:
        pending = list(conn.execute('select old_path,new_path from main.pending_video_posters'))
        if not pending:
            return 0
        referenced = {r[0] for r in conn.execute('''select rel_path from assets
            union select cover_rel_path from assets where cover_rel_path is not null
            union select rel_path from site_assets union select image_path from livephoto_pairs''')}
    finished = []
    for old, new in pending:
        if (old in referenced or new not in referenced or not old.startswith('data/images/')
                or not new.startswith('data/livephoto/') or Path(new).parent.name != '.covers'
                or Path(old).name != Path(new).name or not POSTER.fullmatch(Path(old).name)):
            continue
        target = _regular(storage, new)
        if not target:
            continue
        original = storage.config.storage_root / old
        if original.exists():
            source = _regular(storage, old)
            if not source or not source.samefile(target):
                continue
            source.unlink()
            sync_directory(source.parent)
        finished.append((old,))
    with db.connect() as conn:
        conn.executemany('delete from main.pending_video_posters where old_path=?', finished)
    return len(finished)


def migrate_video_covers(db, storage):
    """Run under the instance lock. A crash on either side of commit is replayable."""
    with db.connect() as conn:
        conn.execute('''create table if not exists main.pending_video_posters(
            old_path text primary key, new_path text not null unique)''')
        candidates = list(conn.execute("""
            select i.folder_name,i.pair_index,i.rel_path old_path,v.rel_path video_path,l.site_post_id
            from xhs_like_state l join assets v on v.folder_name='xhs_'||l.source_id||'_'||l.note_id
            join assets i on i.folder_name=v.folder_name and i.pair_index=v.pair_index and i.rel_path=v.cover_rel_path
            where l.note_type='video' and v.media_type='video' and i.media_type='image'
            and v.status='ready' and i.status='ready' and i.rel_path like 'data/images/%'
            and not exists (select 1 from livephoto_pairs p where p.folder_name=i.folder_name
                            and p.pair_index=i.pair_index and p.image_path=i.rel_path)
            and not exists (select 1 from assets m where m.folder_name=i.folder_name
                            and m.pair_index=i.pair_index and m.media_type='livephoto')"""))
    resumed = _finish_moves(db, storage)
    if not candidates and not resumed:
        return
    moves = []
    for row in candidates:
        source = _regular(storage, row['old_path'])
        video = _regular(storage, row['video_path'])
        folder, index = row['folder_name'], row['pair_index']
        if (not source or not video or not row['video_path'].startswith('data/livephoto/')
                or source.parent.name != folder or video.parent.name != folder
                or not POSTER.fullmatch(source.name) or not source.name.startswith(f'{index:03d}__')
                or video.name != f'{index:03d}__{index-1:03d}-video.mp4'):
            continue
        try:
            directory = cover_folder(video.parent)
        except ValueError:
            continue
        target = directory / source.name
        if target.is_symlink() or (target.exists() and not target.samefile(source)):
            continue
        if not moves:
            db.backups.create('before-xhs-video-covers', force=True)
        try:
            directory.mkdir(exist_ok=True)
            if not target.exists():
                os.link(source, target)
                sync_directory(directory)
                sync_directory(video.parent)
        except OSError:
            # No hard link support or read-only storage: never unlink the only file.
            continue
        moves.append((row, target.relative_to(storage.config.storage_root.resolve()).as_posix()))
    with db.connect() as conn:
        for row, new in moves:
            old, folder = row['old_path'], row['folder_name']
            for field in ('rel_path', 'cover_rel_path'):
                result = conn.execute(f'update assets set {field}=? where folder_name=? and {field}=?',
                                      (new, folder, old))
                if result.rowcount != 1:
                    raise RuntimeError('视频封面引用不唯一，已保留原文件')
            conn.execute('update site_assets set rel_path=? where post_id=? and rel_path=?',
                         (new, row['site_post_id'], old))
            conn.execute('''update folder_index set preview_assets_json=replace(preview_assets_json,?,?)
                            where folder_name=?''', (old, new, folder))
            conn.execute('''update pair_index set image_json=replace(image_json,?,?),
                            preview_url=replace(preview_url,?,?),thumb_url=replace(thumb_url,?,?)
                            where folder_name=?''', (old, new, old, new, old, new, folder))
            conn.execute('insert into main.pending_video_posters values(?,?)', (old, new))
        if moves:
            conn.execute('delete from gallery_page_cache')
    finished = _finish_moves(db, storage)
    atomic_json(storage.config.config_dir / 'xhs-video-covers.json',
                dict(candidates=len(candidates), migrated=len(moves), skipped=len(candidates)-len(moves),
                     completed=finished+resumed))
