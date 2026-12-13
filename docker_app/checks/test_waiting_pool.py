"""Small, disposable regression suite for the Waiting review/archive boundary."""
from types import SimpleNamespace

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
