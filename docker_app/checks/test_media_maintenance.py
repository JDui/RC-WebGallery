"""Offline regression coverage for derived LivePhoto media maintenance."""
from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import Mock

from PIL import Image

from app.db import Database
from app.services.media_indexer import MediaIndexer
from app.services.media_maintenance import maintenance, prune_retired
from app.services.storage import StorageService


def _manager(tmp_path):
    data = tmp_path / "data"
    config = SimpleNamespace(
        storage_root=tmp_path,
        data_dir=data,
        images_dir=data / "images",
        livephoto_dir=data / "livephoto",
        config_dir=tmp_path / "config",
    )
    storage = StorageService(config)
    db = Database(tmp_path / "app.db")
    db.init()
    storage.db = db
    indexer = Mock()
    indexer.live_source_cover = MediaIndexer.live_source_cover
    manager = SimpleNamespace(storage=storage, db=db, indexer=indexer)
    for index, (name, has_images, has_livephoto) in enumerate((
        ("motion", True, True), ("stale", False, True), ("standalone", True, False)
    ), start=1):
        db.upsert_folder({"folder_name": name, "title": name, "has_images": has_images,
                          "has_livephoto": has_livephoto, "top_dynamic_id": str(index),
                          "source_dynamic_id": str(index)})
    return manager


def _asset(db, **values):
    defaults = {
        "pair_index": 1,
        "width": 32,
        "height": 32,
    }
    defaults.update(values)
    db.replace_folder_assets(values["folder_name"], values["media_type"], [defaults])


def test_maintenance_preview_and_apply_reclaim_only_derived_media(tmp_path):
    manager = _manager(tmp_path)
    storage, db = manager.storage, manager.db

    live = storage.livephoto_folder("motion")
    images = storage.image_folder("motion")
    live.mkdir(parents=True)
    images.mkdir(parents=True)
    video = live / "001.mp4"
    source_cover = live / ".source_covers" / "001.jpg"
    generated = live / ".covers" / "001.jpg"
    paired = images / "001.jpg"
    video.write_bytes(b"original-motion-video")
    paired.parent.mkdir(parents=True, exist_ok=True)
    paired.write_bytes(b"original-cover")
    source_cover.parent.mkdir(parents=True)
    with Image.new("RGB", (2, 2), "red") as image:
        image.save(source_cover, format="JPEG")
    paired.write_bytes(source_cover.read_bytes())
    generated.parent.mkdir(parents=True)
    generated.write_bytes(b"generated-cover")
    old_reverse = live / ".reverse" / "001.mp4"
    old_reverse.parent.mkdir(parents=True)
    old_reverse.write_bytes(b"legacy-reverse")
    _asset(db, folder_name="motion", media_type="image", filename=paired.name,
           rel_path=storage.relative_to_storage(paired))
    _asset(db, folder_name="motion", media_type="livephoto", filename=video.name,
           rel_path=storage.relative_to_storage(video),
           cover_rel_path=storage.relative_to_storage(generated),
           reverse_rel_path=storage.relative_to_storage(old_reverse))

    stale_video = storage.livephoto_folder("stale") / "001.mp4"
    stale_video.parent.mkdir(parents=True)
    stale_video.write_bytes(b"stale-original")
    stale_ref = storage.livephoto_folder("stale") / ".reverse" / "001.mp4"
    _asset(db, folder_name="stale", media_type="livephoto", filename=stale_video.name,
           rel_path=storage.relative_to_storage(stale_video),
           reverse_rel_path=storage.relative_to_storage(stale_ref))

    poster = storage.image_folder("standalone") / "poster.jpg"
    standalone_video = storage.livephoto_folder("standalone") / "001.mp4"
    poster.parent.mkdir(parents=True)
    standalone_video.parent.mkdir(parents=True)
    poster.write_bytes(b"independent-poster")
    standalone_video.write_bytes(b"standalone-original")
    _asset(db, folder_name="standalone", media_type="video", filename=standalone_video.name,
           rel_path=storage.relative_to_storage(standalone_video),
           cover_rel_path=storage.relative_to_storage(poster))

    for root in (storage.config.livephoto_dir, storage.config.images_dir):
        (root / "empty" / "nested").mkdir(parents=True)

    preview = maintenance(manager, apply=False)
    assert preview["cover_duplicate_files"] == 1
    assert preview["derivative_files"] == 2
    assert preview["stale_reverse_refs"] == 1
    assert preview["empty_dirs"] == 4
    assert old_reverse.is_file() and generated.is_file()
    assert video.is_file() and paired.is_file() and source_cover.is_file()
    assert not source_cover.samefile(paired)

    result = maintenance(manager, apply=True)
    assert result["cover_duplicate_files"] == 1
    assert result["derivative_files"] == 2
    assert result["stale_reverse_refs"] == 1
    assert result["empty_dirs"] == 6
    assert not old_reverse.exists() and not generated.exists()
    assert video.read_bytes() == b"original-motion-video"
    assert paired.is_file() and source_cover.samefile(paired)
    assert poster.read_bytes() == b"independent-poster"
    assert standalone_video.read_bytes() == b"standalone-original"
    with db.read_connect() as conn:
        rows = {row["folder_name"]: row for row in conn.execute(
            "select folder_name,cover_rel_path,reverse_rel_path from assets "
            "where media_type in ('livephoto','video')")}
    assert rows["motion"]["cover_rel_path"] == storage.relative_to_storage(source_cover)
    assert rows["motion"]["reverse_rel_path"] is None
    assert rows["stale"]["reverse_rel_path"] is None


def test_prune_retired_removes_only_derivatives_of_missing_originals(tmp_path):
    manager = _manager(tmp_path)
    storage, db = manager.storage, manager.db
    db.upsert_folder({"folder_name": "retired", "title": "retired",
                      "top_dynamic_id": "10", "source_dynamic_id": "10"})
    image_root = storage.image_folder("retired")
    live_root = storage.livephoto_folder("retired")
    image_root.mkdir(parents=True)
    live_root.mkdir(parents=True)

    missing = image_root / "missing.jpg"
    missing_preview = image_root / ".thumbs" / "small" / "missing.webp"
    missing_preview.parent.mkdir(parents=True)
    missing_preview.write_bytes(b"derived-preview")
    keep = image_root / "keep.jpg"
    poster = image_root / "poster.jpg"
    keep.write_bytes(b"still-original")
    poster.write_bytes(b"supplied-poster")
    db.replace_folder_assets("retired", "image", [
        {"pair_index": 1, "filename": missing.name,
         "rel_path": storage.relative_to_storage(missing),
         "small_thumb_rel_path": storage.relative_to_storage(missing_preview)},
        {"pair_index": 2, "filename": keep.name,
         "rel_path": storage.relative_to_storage(keep),
         "cover_rel_path": storage.relative_to_storage(poster)},
    ])

    missing_video = live_root / "motion.mp4"
    generated_cover = live_root / ".covers" / "motion.jpg"
    generated_cover.parent.mkdir(parents=True)
    generated_cover.write_bytes(b"derived-video-cover")
    _asset(db, folder_name="retired", media_type="livephoto", pair_index=3, filename=missing_video.name,
           rel_path=storage.relative_to_storage(missing_video),
           cover_rel_path=storage.relative_to_storage(generated_cover))

    for root in (image_root, live_root):
        (root / "empty" / "nested").mkdir(parents=True)
    with db.connect() as conn:
        conn.executemany(
            "insert into immich_recycle(remote,folder_name,pair_index,remote_path,noted,origin,retired) "
            "values(?,?,?,?,?,?,1)",
            [("remote", "retired", 1, storage.relative_to_storage(missing), "now", "test"),
             ("remote", "retired", 2, storage.relative_to_storage(keep), "now", "test"),
             ("remote", "retired", 3, storage.relative_to_storage(missing_video), "now", "test")],
        )

    removed_dirs = prune_retired(storage, {"remote"})
    assert removed_dirs > 0
    assert not missing_preview.exists()
    assert not generated_cover.exists()
    assert keep.read_bytes() == b"still-original"
    assert poster.read_bytes() == b"supplied-poster"
    assert not (image_root / "empty").exists()
    assert not (live_root / "empty").exists()
    with db.read_connect() as conn:
        refs = {row["filename"]: row for row in conn.execute(
            "select filename,small_thumb_rel_path,cover_rel_path from assets "
            "where folder_name='retired'")}
    assert refs["missing.jpg"]["small_thumb_rel_path"] is None
    assert refs["motion.mp4"]["cover_rel_path"] is None
    assert refs["keep.jpg"]["cover_rel_path"] == storage.relative_to_storage(poster)
