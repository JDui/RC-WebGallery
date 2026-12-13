"""Small, disposable regression suite for the Waiting review/archive boundary."""
from types import SimpleNamespace
from concurrent.futures import ThreadPoolExecutor

import pytest
from PIL import Image
from unittest.mock import Mock

from app.db import Database
from app.services.gallery import GalleryService
from app.services.content_shards import split_content
from app.services.database_layout import split_modules
from app.services.media_indexer import MediaIndexer
from app.services.storage import StorageService
from app.services.thumbnailer import ThumbnailService
from app.services.waiting import WaitingPool


@pytest.fixture
def env(tmp_path):
    data = tmp_path / "data"
    config = SimpleNamespace(storage_root=tmp_path, data_dir=data,
                             images_dir=data / "images", livephoto_dir=data / "livephoto",
                             config_dir=tmp_path / "config")
    storage = StorageService(config)
    storage.ensure()
    # Database's shard guard requires the primary file to retain the app.db name.
    db = Database(tmp_path / "app.db")
    db.init()
    split_modules(db, lambda _: None)
    db.exclusive_maintenance = True
    try:
        split_content(db)
    finally:
        db.exclusive_maintenance = False
    storage.db = db
    pool = WaitingPool(storage)
    storage.waiting = pool
    pool.start()
    yield db, storage, pool
    pool.executor.shutdown(wait=True)


def _folder(db, name, source, top, dynamic):
    db.upsert_folder({"folder_name": name, "title": name, "top_dynamic_id": top,
                      "source_dynamic_id": dynamic, "subscription_uid": source,
                      "has_images": True})


def _waiting_asset(db, storage, name, path, *, thumb=None):
    db.replace_folder_assets(name, "image", [{"pair_index": 1, "filename": path.name,
        "rel_path": storage.relative_to_storage(path),
        "small_thumb_rel_path": storage.relative_to_storage(thumb) if thumb else None,
        "width": 10, "height": 10}])


def test_start_creates_schema_and_resumes_archiving(env, monkeypatch):
    db, storage, pool = env
    with db.connect() as conn:
        conn.execute("insert into waiting_posts(folder_name,kind,created_at,state) values(?,?,?,?)",
                     ("resume", "up", "2026-12-14T00:00:00+08:00", "archiving"))
    calls = []
    monkeypatch.setattr(pool, "_run", calls.append)
    pool.start()
    pool.executor.shutdown(wait=True)
    assert calls == ["resume"]
    pool.executor = __import__("concurrent.futures").futures.ThreadPoolExecutor(max_workers=1)


@pytest.mark.parametrize("source,kind", [("up-main", "up"), ("xhs-likes", "xhs")])
def test_reserve_classifies_upload_sources_and_allocates_waiting_paths(env, source, kind):
    db, storage, pool = env
    name = f"{kind}-post"
    pool.reserve(name, source, "2026-12-14")
    _folder(db, name, source, kind, name)
    row = pool.entries(kind)[name]
    assert row["kind"] == kind
    target = storage.image_folder(name)
    assert target == storage.config.data_dir / "Waiting" / "images" / source / "2026-12-14" / name


def test_site_source_is_waiting_and_archive_updates_site_asset_reference(env):
    db, storage, pool = env
    name = "site-post"
    waiting = pool.reserve(name, "site-source", "2026-12-14",
                           site=storage.config.data_dir / "sites" / "news" / name)
    _folder(db, name, "site:1", "site-top", "site-source")
    waiting.mkdir(parents=True)
    media = waiting / "photo.jpg"
    media.write_bytes(b"site-original")
    source = db.create_site_source({"name": "News", "slug": "news", "source_type": "html"})
    with db.connect() as conn:
        conn.execute("insert into site_posts(id,source_id,url,title,slug,status,pub_date,created_at,updated_at) values(1,?,'u','t','site-post','ready','2026-12-14','now','now')", (source["id"],))
        conn.execute("insert into site_assets(post_id,url,media_type,filename,status,rel_path,created_at,updated_at) values(1,'u','image','photo.jpg','ready',?,?,?)",
                     (storage.relative_to_storage(media), "now", "now"))
    _waiting_asset(db, storage, name, media)
    pool._run(name)
    archived = storage.config.data_dir / "sites" / "news" / name / "photo.jpg"
    assert archived.read_bytes() == b"site-original"
    with db.read_connect() as conn:
        assert conn.execute("select rel_path from site_assets where post_id=1").fetchone()[0] == storage.relative_to_storage(archived)
    assert pool.status(name)["state"] == "archived"


def test_immich_archive_clears_single_file_thumbnails_and_notifies_sync(env):
    db, storage, pool = env
    sync = SimpleNamespace(media_added=Mock())
    storage.immich_cache = SimpleNamespace(enabled=True, sync=sync)
    name = "immich-post"
    pool.reserve(name, "xhs-likes", "2026-12-14")
    _folder(db, name, "xhs-likes", "xhs-top", "xhs-source")
    source = storage.image_folder(name)
    source.mkdir(parents=True)
    image = source / "001.jpg"
    Image.new("RGB", (4, 4), "red").save(image, format="JPEG")
    thumb = source / ".thumbs" / "small" / "001.webp"
    thumb.parent.mkdir(parents=True)
    indexed = MediaIndexer(db, storage, ThumbnailService())._index_images(name, source)
    assert indexed and thumb.is_file()
    _waiting_asset(db, storage, name, image, thumb=thumb)
    assert pool.submit(name)["state"] == "archiving"
    pool.executor.shutdown(wait=True)
    archived = storage.config.data_dir / "images" / "xhs-likes" / "2026-12-14" / name / "001.jpg"
    assert archived.is_file() and archived.stat().st_size > 0
    assert not thumb.exists()
    assert not (archived.parent / ".thumbs" / "small" / thumb.name).exists()
    with db.read_connect() as conn:
        assert conn.execute("select small_thumb_rel_path from assets where folder_name=?", (name,)).fetchone()[0] is None
    sync.media_added.assert_called_once_with()


def test_recent_updates_exposes_pending_state_and_archive_conflict_is_safe(env):
    db, storage, pool = env
    name = "recent-post"
    pool.reserve(name, "up-main", "2026-12-14")
    _folder(db, name, "up-main", "top", "source")
    source = storage.image_folder(name)
    source.mkdir(parents=True)
    image = source / "001.jpg"
    image.write_bytes(b"x")
    _waiting_asset(db, storage, name, image)
    assert pool.entries("up")[name]["state"] == "waiting"
    recent = GalleryService(db, storage).get_recent_updates(source_kind="up")
    assert recent["groups"][0]["task_type"] == "waiting"
    assert recent["groups"][0]["items"][0]["archive_state"] == "waiting"
    destination = storage.config.data_dir / "images" / "up-main" / "2026-12-14" / name
    destination.mkdir(parents=True)
    pool._run(name)
    assert pool.status(name)["state"] == "waiting"
    assert "目标已存在" in pool.status(name)["error"]
    assert image.exists()


def test_submit_group_deduplicates_old_names_archives_peers_and_retries_failed_item(env):
    db, storage, pool = env

    def waiting_item(name, *, with_file=True):
        pool.reserve(name, "up-main", "2026-12-14")
        _folder(db, name, "up-main", name, name)
        root = storage.image_folder(name)
        root.mkdir(parents=True)
        image = root / "001.jpg"
        if with_file:
            image.write_bytes(name.encode())
            _waiting_asset(db, storage, name, image)
        return root, image

    first_root, first_image = waiting_item("group-first")
    second_root, second_image = waiting_item("group-second")
    broken_root, broken_image = waiting_item("group-broken", with_file=False)

    # The repeated name and an already archived/unknown old post are ignored;
    # all other waiting rows are committed together before workers start.
    assert pool.submit_group(["group-first", "group-first", "group-broken", "old-post", "group-second"]) == 3
    pool.executor.shutdown(wait=True)
    assert pool.status("group-first")["state"] == "archived"
    assert pool.status("group-second")["state"] == "archived"
    assert pool.status("group-broken")["state"] == "waiting"
    assert "条目已移除" in pool.status("group-broken")["error"]
    assert first_image.exists() is False and second_image.exists() is False

    # Repair only the failed item and retry it; the already archived peers are
    # not selected again, while the repaired item can complete independently.
    broken_image.write_bytes(b"repaired")
    _waiting_asset(db, storage, "group-broken", broken_image)
    pool.executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="archive-retry")
    assert pool.submit_group(["group-broken", "group-broken", "group-first"]) == 1
    pool.executor.shutdown(wait=True)
    assert pool.status("group-broken")["state"] == "archived"
    assert broken_image.exists() is False


def test_waiting_scan_notifies_once_only_after_group_drains_and_ignores_pure_failure(env):
    db, storage, pool = env
    source = ["https://immich.invalid/api", "library", "/zzs/"]
    sync = Mock()
    storage.immich_cache = SimpleNamespace(enabled=True, source=source,
                                           state={"source": source}, sync=sync)

    def item(name, valid=True):
        pool.reserve(name, "up-main", "2026-12-14")
        _folder(db, name, "up-main", name, name)
        root = storage.image_folder(name)
        root.mkdir(parents=True)
        image = root / "001.jpg"
        if valid:
            image.write_bytes(name.encode())
            _waiting_asset(db, storage, name, image)
        return image

    first = item("scan-first")
    second = item("scan-second")
    first_guard = pool.guard("scan-first")
    first_guard.acquire()
    assert pool.submit_group(["scan-first"]) == 1
    assert pool.submit_group(["scan-second"]) == 1
    sync.media_added.assert_not_called()
    first_guard.release()
    pool.executor.shutdown(wait=True)
    sync.media_added.assert_called_once_with()

    # A successful peer followed by a failed final item still flushes the one
    # durable outbox entry, while a group containing only failures emits none.
    sync.reset_mock()
    good = item("scan-good")
    bad = item("scan-bad", valid=False)
    pool.executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="archive-failure")
    good_guard = pool.guard("scan-good")
    good_guard.acquire()
    assert pool.submit_group(["scan-good"]) == 1
    assert pool.submit_group(["scan-bad"]) == 1
    sync.media_added.assert_not_called()
    good_guard.release()
    pool.executor.shutdown(wait=True)
    sync.media_added.assert_called_once_with()

    sync.reset_mock()
    pure_bad = item("scan-pure-bad", valid=False)
    pool.executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="archive-pure-failure")
    assert pool.submit_group(["scan-pure-bad"]) == 1
    pool.executor.shutdown(wait=True)
    sync.media_added.assert_not_called()
