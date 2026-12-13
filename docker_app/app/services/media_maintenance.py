"""Maintain derived media only. Never infer that an absent remote owns a local original."""
from __future__ import annotations

from collections import Counter
import os
from pathlib import Path

from app.services.site_mirrors import _merge


def prune_empty(storage, roots, *, apply):
    count = 0
    def visit(path):
        nonlocal count
        storage._background_checkpoint()
        if path.is_symlink() or path.is_junction() or not path.is_dir():
            return False
        try:
            empty = True
            with os.scandir(path) as entries:
                for entry in entries:
                    if not entry.is_dir(follow_symlinks=False) or not visit(Path(entry.path)):
                        empty = False
            if not empty or path in (storage.config.images_dir, storage.config.livephoto_dir):
                return False
            if apply:
                path.rmdir()  # A concurrent new file always wins.
            count += 1
            return True
        except OSError:
            return False
    for root in roots:
        if storage._safe_cleanup_path(root) and root.is_relative_to(storage.config.data_dir):
            visit(root)
    return count


def prune_retired(storage, retired):
    """Only remove generated previews of a confirmed absent local original."""
    if not retired:
        return 0
    with storage.db.read_connect() as conn:
        pairs = {(name, pair, rel) for uid, name, pair, rel in conn.execute(
            'select remote,folder_name,pair_index,remote_path from main.immich_recycle where retired=1')
            if uid in retired}
    roots = set()
    candidates = {}
    for name in {row[0] for row in pairs}:
        for folder in (storage.image_folder(name), storage.livephoto_folder(name)):
            if folder.name == name:
                roots.add(folder)
        for asset in storage.db.list_assets_for_folder(name):
            rel = asset['rel_path']
            if (name, asset['pair_index'], rel) not in pairs:
                continue
            original = storage.config.storage_root / rel
            if original.parent not in roots or not storage._safe_cleanup_path(original) or os.path.lexists(original):
                continue
            preview = original.parent / '.thumbs' / 'small' / (original.stem + '.webp')
            cover = original.parent / '.covers' / (original.stem + '.jpg')
            for field in ('thumb_rel_path', 'small_thumb_rel_path', 'tiny_thumb_rel_path', 'cover_rel_path'):
                if not asset.get(field):
                    continue
                path = storage.config.storage_root / asset[field]
                if path != preview and not (path == cover and asset['media_type'] == 'livephoto'):
                    continue
                if not storage._safe_cleanup_path(path) or path.is_symlink():
                    continue
                with storage.db.connect() as conn:
                    conn.execute(f'update assets set {field}=null where id=? and rel_path=? and {field}=?',
                                 (asset['id'], rel, asset[field]))
                if path.is_file():
                    candidates[path] = original
    if candidates:
        with storage.reference_protection() as (protected, watch):
            for path, original in candidates.items():
                with storage.db._write_lock:
                    watch.check()
                    if (not os.path.lexists(original) and storage._safe_cleanup_path(path)
                            and not path.is_symlink() and path.resolve() not in protected):
                        path.unlink(missing_ok=True)
    return prune_empty(storage, roots, apply=True)


def maintenance(manager, *, apply):
    storage, db = manager.storage, manager.db
    live = storage.config.livephoto_dir
    counts = Counter(cover_duplicate_files=0, cover_duplicate_bytes=0,
                     derivative_files=0, derivative_bytes=0, stale_reverse_refs=0,
                     retained_mirror_files=0, retained_mirror_bytes=0)
    with db.read_connect() as conn:
        mirrors = conn.execute("""select distinct a.rel_path from main.immich_recycle r
            join assets a on a.folder_name=r.folder_name and a.pair_index=r.pair_index
            where r.retired=1 and r.remote_path like 'data/sites/%'
            and a.media_type='image' and a.rel_path like 'data/images/%'""").fetchall()
        rows = conn.execute("""select a.id,a.folder_name,a.rel_path,a.cover_rel_path,a.reverse_rel_path,a.media_type,
            (select b.rel_path from assets b where b.folder_name=a.folder_name
             and b.pair_index=a.pair_index and b.media_type='image' limit 1)
            from assets a where a.media_type in ('video','livephoto')""").fetchall()
    for (rel,) in mirrors:
        storage._background_checkpoint()
        path = storage.config.storage_root / rel
        if storage._safe_cleanup_path(path) and not path.is_symlink() and path.is_file():
            counts['retained_mirror_files'] += 1
            counts['retained_mirror_bytes'] += path.stat().st_size
    candidates = {}
    changed = set()
    for aid, name, rel, cover, reverse, kind, image in rows:
        storage._background_checkpoint()
        if not rel or not rel.startswith('data/livephoto/'):
            continue
        video = storage.config.storage_root / rel
        if ('..' in video.parts or video.parent.name != name or not video.is_relative_to(live)
                or not storage._safe_cleanup_path(video) or video.is_symlink()):
            continue
        old = video.parent / '.reverse' / video.name
        generated = video.parent / '.covers' / (video.stem + '.jpg')
        with db._write_lock:
            if reverse and reverse == storage.relative_to_storage(old) and not os.path.lexists(old):
                counts['stale_reverse_refs'] += 1
                if apply:
                    with db.connect() as conn:
                        conn.execute('update assets set reverse_rel_path=null where id=? and rel_path=? and reverse_rel_path=?',
                                     (aid, rel, reverse))
            if not video.is_file() or video.is_symlink() or not video.stat().st_size:
                continue
            if storage._safe_cleanup_path(old) and old.is_file() and not old.is_symlink() and video.suffix.lower()=='.mp4':
                if not reverse or reverse == storage.relative_to_storage(old):
                    candidates[old] = video
                    if apply and reverse:
                        with db.connect() as conn:
                            conn.execute('update assets set reverse_rel_path=null where id=? and rel_path=? and reverse_rel_path=?',
                                         (aid, rel, reverse))
            if kind != 'livephoto' or not image or not image.startswith('data/images/'):
                continue
            source = manager.indexer.live_source_cover(video)
            if not source:
                continue
            paired = storage.config.storage_root / image
            if ('..' not in paired.parts and paired.is_file() and storage._safe_cleanup_path(paired)
                    and not paired.is_symlink() and paired.parent.name == name):
                a, b = source.stat(), paired.stat()
                if a.st_size == b.st_size and not os.path.samestat(a, b):
                    try:
                        if apply:
                            saved = _merge(paired, source)
                        else:
                            with source.open('rb') as left, paired.open('rb') as right:
                                saved = a.st_size if a.st_nlink == 1 else 0
                                while chunk := left.read(262144):
                                    if chunk != right.read(len(chunk)):
                                        saved = None
                                        break
                        if saved is not None:
                            counts['cover_duplicate_files'] += 1
                            counts['cover_duplicate_bytes'] += saved
                    except OSError:
                        counts['skipped'] += 1
            if not storage._safe_cleanup_path(generated) or generated.is_symlink() or not generated.is_file():
                continue
            target = storage.relative_to_storage(source)
            if cover == storage.relative_to_storage(generated):
                if apply:
                    with db.connect() as conn:
                        conn.execute("""update assets set cover_rel_path=? where id=? and rel_path=?
                            and media_type='livephoto' and cover_rel_path=?""", (target, aid, rel, cover))
                    changed.add(name)
            elif cover != target:
                continue
            candidates[generated] = source
    for name in changed:
        storage._background_checkpoint()
        folder = db.get_folder(name)
        if folder:
            manager.indexer._replace_gallery_index(folder, db.list_assets_for_folder(name))
    if candidates:
        def process(path, original):
            if not original.is_file() or original.is_symlink() or not original.stat().st_size:
                return
            if not storage._safe_cleanup_path(path) or path.is_symlink() or not path.is_file():
                return
            stat = path.stat()
            if apply:
                path.unlink()
            counts['derivative_files'] += 1
            if stat.st_nlink == 1:
                counts['derivative_bytes'] += stat.st_size
        if apply:
            with storage.reference_protection() as (protected, watch):
                for path, original in candidates.items():
                    storage._background_checkpoint()
                    with db._write_lock:
                        watch.check()
                        if path.resolve() not in protected:
                            process(path, original)
        else:
            for path, original in candidates.items():
                process(path, original)
    counts['empty_dirs'] = prune_empty(storage, (live, storage.config.images_dir), apply=apply)
    return dict(counts)
