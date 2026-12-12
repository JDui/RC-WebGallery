"""Keep gallery paths stable while sharing ordinary site originals on disk."""
from __future__ import annotations

from collections import Counter, defaultdict
import errno
import os
from pathlib import Path
import re
import shutil
from uuid import uuid4

from app.services.database_safety import atomic_json, sync_directory


def publish_site_image(source: Path, target: Path) -> None:
    """Publish without ever truncating an inode used by a previous gallery entry."""
    if source.is_symlink() or not source.is_file() or target.is_symlink():
        raise ValueError("Invalid site image path")
    if target.exists() and source.samefile(target):
        return
    temp = target.with_name(f".site-{uuid4().hex}.tmp")
    try:
        try:
            os.link(source, temp)
        except OSError as exc:
            if exc.errno not in {errno.EXDEV, errno.EPERM, errno.EOPNOTSUPP, errno.ENOSYS, errno.EMLINK}:
                raise
            # Independent mounts and some network filesystems cannot share inodes.
            shutil.copy2(source, temp)
        os.replace(temp, target)
    finally:
        temp.unlink(missing_ok=True)


def _identity(stat):
    return stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns


def _merge(source, target):
    """Return bytes saved, zero for an existing link, or None for a mismatch."""
    if source.resolve() != source or not source.is_file():
        return None
    before, original = target.stat(), source.stat()
    if before.st_size != original.st_size or not original.st_size:
        return None
    if os.path.samestat(before, original):
        return 0
    temp = target.with_name(f".site-{uuid4().hex}.tmp")
    try:
        # Pin the source before comparing. A failed check never unlinks the old file.
        os.link(source, temp)
        with temp.open("rb") as a, target.open("rb") as b:
            while True:
                block = a.read(256 * 1024)
                if block != b.read(256 * 1024):
                    return None
                if not block:
                    break
        if (_identity(target.lstat()) != _identity(before)
                or _identity(temp.lstat()) != _identity(original)
                or _identity(source.lstat()) != _identity(original)):
            return None
        os.replace(temp, target)
        return before.st_size if before.st_nlink == 1 else 0
    finally:
        temp.unlink(missing_ok=True)


def migrate_site_mirrors(db, storage):
    """Run under the instance lock, before sync. A partial run can safely resume."""
    config = storage.config
    report = config.config_dir / "site-mirrors-v1.json"
    if report.exists():
        return
    root = config.storage_root.resolve()
    images = root / "data/images"
    ready = defaultdict(list)
    by_source = defaultdict(list)
    with db.connect() as conn:
        for source_id, post_id, filename, rel in conn.execute("""
            select p.source_id,p.id,s.filename,s.rel_path
            from site_posts p join site_assets s on s.post_id=p.id
            where s.status='ready' and s.media_type='image' and s.rel_path like 'data/sites/%'
            and s.rel_path not like 'data/sites/xhs-%/%'
        """):
            path = root / rel
            # A renamed post can keep an older on-disk filename in rel_path.
            if '..' in Path(rel).parts or not path.is_relative_to(root / 'data/sites'):
                continue
            ready[source_id, post_id, filename].append(path)
            by_source[source_id].append(path)
    totals = Counter()
    sizes = {}
    for pattern in ("site_*", "bilibili-site-*/*/site_*", "bilibili-unknown/*/site_*"):
        for folder in images.glob(pattern):
            match = re.fullmatch(r"site_(\d+)_(\d+)_.+", folder.name)
            if not match or folder.resolve() != folder or not folder.is_dir():
                continue
            source_id, post_id = map(int, match.groups())
            changed = False
            for target in folder.iterdir():
                pair = re.fullmatch(r"\d{3,}__(.+)", target.name)
                if not pair or target.is_symlink() or not target.is_file():
                    continue
                totals["checked"] += 1
                candidates = ready.get((source_id, post_id, pair[1]), ())
                try:
                    if not candidates and folder.parent.parent.name == "bilibili-unknown":
                        # Early unindexed folders may predate a post rename/reimport.
                        # Limit the search to the same source and still compare every byte.
                        if source_id not in sizes:
                            sizes[source_id] = defaultdict(list)
                            for path in by_source[source_id]:
                                if path.is_file() and path.resolve() == path:
                                    sizes[source_id][path.stat().st_size].append(path)
                        candidates = sizes[source_id][target.stat().st_size]
                    for source in candidates:
                        saved = _merge(source, target)
                        if saved is not None:
                            totals["merged" if saved else "shared"] += 1
                            totals["saved_bytes"] += saved
                            changed = True
                            break
                    else:
                        totals["skipped"] += 1
                except OSError:
                    totals["errors"] += 1
            if changed:
                sync_directory(folder)
    atomic_json(report if not totals["errors"] else report.with_suffix(".retry.json"), dict(totals))
