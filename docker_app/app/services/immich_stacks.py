"""Optional exact matching within one Immich external library. Never trash an asset."""
from __future__ import annotations

from collections import Counter, defaultdict
from contextlib import closing
import sqlite3
import logging
import os
from pathlib import Path
import re
import threading

import requests

from app.services.database_safety import atomic_json, sync_directory
from app.services.site_mirrors import _merge
from app.services.immich_stream import group_stream
from app.services.memory_reclaim import main_heap
from app.services.utils import now_iso

log = logging.getLogger(__name__)


def _candidate(root, library, asset):
    if (asset.get("libraryId") != library or asset.get("visibility") != "timeline"
            or any(asset.get(k) for k in ("isTrashed", "isOffline", "isEdited", "isArchived",
                                          "livePhotoVideoId"))):
        return None
    remote = asset.get("originalPath") or ""
    if not remote.startswith("/zzs/"):
        return None
    rel = Path(remote[5:])
    if rel.is_absolute() or any(part.startswith(".") for part in rel.parts) or len(rel.parts) < 3:
        return None
    folder, source = rel.parts[:2]
    if folder == "sites" and not source.startswith("xhs-") and asset["type"] == "IMAGE":
        family = "sites"
    elif folder == "images" and re.fullmatch(r"(bilibili|xhs)-[0-9]+", source) and asset["type"] == "IMAGE":
        family = source.split("-")[0]
    elif folder == "livephoto" and source.startswith("xhs-") and asset["type"] == "VIDEO":
        # Paired motion components are hidden by Immich. Only ordinary videos qualify.
        if not rel.name.endswith("-video.mp4"):
            return None
        family = "xhs-video"
    else:
        return None
    path = root / rel
    if path.resolve() != path or not path.is_file():
        return None
    return family, path


def _index_aliases(root, index):
    index.execute("create table aliases (inode text, path text)")
    index.execute("create index by_inode on aliases(inode)")
    for pattern in ("site_*", "bilibili-site-*/*/site_*", "bilibili-unknown/*/site_*"):
        for folder in (root / "images").glob(pattern):
            if not folder.is_dir() or folder.resolve() != folder:
                continue
            for path in folder.iterdir():
                if re.match(r"^\d{3,}__", path.name) and not path.is_symlink() and path.is_file():
                    stat = path.stat()
                    index.execute("insert into aliases values(?,?)",
                                  (f"{stat.st_dev}:{stat.st_ino}", str(path)))


def _equal(a, b):
    with a.open("rb") as left, b.open("rb") as right:
        while True:
            part = left.read(256 * 1024)
            if part != right.read(256 * 1024):
                return False
            if not part:
                return True


def reconcile(data_dir, library_id, groups, stacks, create):
    # Private temporary database. The ID set and optional site mirror lookup can
    # cover the whole library, so keep both out of the Python heap.
    with closing(sqlite3.connect("")) as index:
        index.execute("pragma cache_size=-1024")
        index.execute("create table used (id text primary key) without rowid")
        return _reconcile(data_dir.resolve(), library_id, groups, stacks, create, index)


def _reconcile(root, library_id, groups, stacks, create, index):
    aliases_ready = False
    totals = Counter()
    changed = set()
    for existing, batches in ((True, stacks), (False, groups)):
        for batch in batches:
            buckets = defaultdict(list)
            for asset in batch["assets"]:
                if existing:
                    index.execute("insert or ignore into used values(?)", (asset["id"],))
                elif index.execute("select 1 from used where id=?", (asset["id"],)).fetchone():
                    continue
                try:
                    candidate = _candidate(root, library_id, asset)
                    if candidate:
                        family, path = candidate
                        stat = path.stat()
                        if stat.st_size:
                            buckets[family, stat.st_size].append((asset, path, stat.st_nlink))
                except OSError:
                    totals["errors"] += 1
            for (family, _), items in buckets.items():
                if len(items) < 2:
                    continue
                items.sort(key=lambda item: (not item[0].get("isFavorite"), -item[2], item[0]["id"]))
                matches = []
                for asset, path, _ in items:
                    try:
                        for first, ids in matches:
                            if not first.samefile(path):
                                if not _equal(first, path):
                                    continue
                                old = path.stat()
                                if family == "sites" and old.st_nlink > 1:
                                    if not aliases_ready:
                                        _index_aliases(root, index)
                                        aliases_ready = True
                                    # Rebind gallery entries first so a retry can find the old original.
                                    for (name,) in index.execute("select path from aliases where inode=?",
                                                                 (f"{old.st_dev}:{old.st_ino}",)):
                                        link = Path(name)
                                        if link.samefile(path) and _merge(first, link) is not None:
                                            changed.add(link.parent)
                                saved = _merge(first, path)
                                if saved is None:
                                    continue
                                changed.add(path.parent)
                                totals["merged"] += 1
                                totals["saved_bytes"] += saved
                            ids.append(asset["id"])
                            break
                        else:
                            matches.append((path, [asset["id"]]))
                    except OSError:
                        totals["errors"] += 1
                if not existing:
                    for _, ids in matches:
                        if len(ids) > 1:
                            create(ids)
                            totals["stacked"] += 1
                            index.executemany("insert or ignore into used values(?)", ((uid,) for uid in ids))
    for parent in changed:
        sync_directory(parent)
    return dict(totals)


@main_heap.job()
def _check_stacks(config, base, library, key, busy, stop):
    # Keep all per-run locals out of the thread's six-hour sleep frame.
    with requests.Session() as client:
        client.trust_env = False
        client.headers["x-api-key"] = key.read_text(encoding="utf-8").strip()

        def create(ids):
            with client.post(base + "/stacks", json={"assetIds": ids}, stream=True,
                             timeout=(5, 60), allow_redirects=False) as response:
                if not 200 <= response.status_code < 300:
                    raise RuntimeError(f"Immich /stacks HTTP {response.status_code}")

        with group_stream(client, base + "/duplicates", stop) as groups, \
                group_stream(client, base + "/stacks", stop) as stacks:
            if busy() or stop.is_set():
                return False
            result = reconcile(config.data_dir, library, groups, stacks, create)
    atomic_json(config.config_dir / "immich-stacks.json", {"time": now_iso(), **result})
    return True


def start_immich_stacks(config, busy):
    """Opt in through deployment settings and a dedicated, narrowly scoped key."""
    base = os.getenv("ZZS_IMMICH_API", "").rstrip("/")
    library = os.getenv("ZZS_IMMICH_LIBRARY", "")
    key = config.config_dir / "immich-stacks.key"
    if not base or not library or not key.is_file() or key.is_symlink():
        return lambda: None
    stop = threading.Event()

    def run():
        delay = 10
        while not stop.wait(delay):
            delay = 300
            try:
                if busy():
                    continue
                if key.is_symlink() or not key.is_file():
                    return
                if os.name == "posix" and key.stat().st_mode & 0o077:
                    key.chmod(0o600)
                if _check_stacks(config, base, library, key, busy, stop):
                    delay = 6 * 60 * 60
            except Exception as exc:
                log.warning("Immich stack check failed (%s), retrying in five minutes", type(exc).__name__)

    thread = threading.Thread(target=run, name="immich-stacks", daemon=True)
    thread.start()

    def shutdown():
        stop.set()
        thread.join(timeout=5)

    return shutdown
