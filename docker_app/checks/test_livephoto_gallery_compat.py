"""Existing libraries stop exposing reverse media without a full rebuild."""
from types import SimpleNamespace

import pytest

from app.db import Database
from app.services.content_shards import split_content
from app.services.database_layout import split_modules
from app.services.gallery import GalleryService
from app.services.utils import dumps_json, loads_json


@pytest.fixture(params=["single", "modules", "shards"])
def legacy_gallery(tmp_path, request):
    db = Database(tmp_path / "app.db")
    db.init()
    db.upsert_folder({"folder_name": "live", "title": "Live", "pub_ts": 1,
                      "has_images": True, "has_livephoto": True})
    for media_type, extension in (("image", "jpg"), ("livephoto", "mp4")):
        db.replace_folder_assets("live", media_type, [{
            "pair_index": 1, "filename": f"001.{extension}",
            "rel_path": f"{media_type}/live/001.{extension}",
            "reverse_rel_path": "livephoto/live/.reverse/001.mp4" if media_type == "livephoto" else None,
            "width": 100, "height": 80,
        }])
    service = GalleryService(db, SimpleNamespace(storage_url=lambda path: f"/storage/{path}" if path else None))
    old_assets = {}
    for asset in db.list_assets_for_folder("live"):
        old_assets[asset["media_type"]] = {
            **service._asset_json(asset),
            "reverse_url": service.storage.storage_url(asset.get("reverse_rel_path")),
        }
    db.replace_gallery_index("live", {
        "title": "Live", "pub_ts": 1, "has_images": True, "has_livephoto": True,
        "image_count": 1, "livephoto_count": 1, "asset_count": 2,
        "preview_assets_json": dumps_json([
            old_assets["image"], old_assets["livephoto"],
            {**old_assets["livephoto"], "random_cover": True},
        ]),
    }, [{
        "item_key": "live:1", "pair_index": 1, "pub_ts": 1,
        "has_image": True, "has_livephoto": True,
        "image_json": dumps_json(old_assets["image"]),
        "livephoto_json": dumps_json(old_assets["livephoto"]),
        "preview_url": old_assets["image"]["url"], "preview_kind": "paired",
    }])
    db.mark_gallery_index_rebuilt()
    if request.param != "single":
        split_modules(db, lambda _: None)
    if request.param == "shards":
        db.exclusive_maintenance = True
        try:
            split_content(db)
        finally:
            db.exclusive_maintenance = False
    return service, old_assets


@pytest.mark.parametrize("view_mode", ["folder", "pair"])
def test_legacy_pages_drop_reverse_urls_without_reindexing(legacy_gallery, monkeypatch, view_mode):
    service, old_assets = legacy_gallery
    db = service.db
    assert db.gallery_index_ready()
    original_rows = db.list_assets_for_folder("live")
    old_key = dumps_json({
        "category": "all", "year": "", "month": "", "start_month": "", "end_month": "",
        "subscription_uids": [], "source_kind": "all", "source_filter_version": 2,
        "search_query": "", "page": 1, "page_size": 24, "view_mode": view_mode, "sort_order": "desc",
    })
    db.set_gallery_page_cache(old_key, db.gallery_page_cache_signature(), {
        "items": [{"title": "old page", "livephoto": old_assets["livephoto"]}],
    })

    def unexpected_rebuild(**kwargs):
        pytest.fail("valid existing indexes must not require a fallback rebuild")

    monkeypatch.setattr(service, "_fallback_gallery_items", unexpected_rebuild)
    for cache_hit in (False, True):
        page = service.get_gallery_items(view_mode=view_mode)
        assert page["cache_hit"] is cache_hit
        assert page["total"] == 1
        assert "reverse_url" not in dumps_json(page)
        item = page["items"][0]
        assert item["has_livephoto"] is True
        if view_mode == "pair":
            assert item["livephoto"]["url"] == old_assets["livephoto"]["url"]
            assert item["image"]["url"] == old_assets["image"]["url"]
        else:
            assert item["random_cover"]["url"] == old_assets["livephoto"]["url"]
            assert item["preview_tiles"][1]["url"] == old_assets["livephoto"]["url"]
    assert db.list_assets_for_folder("live") == original_rows
    stored_pair = db.query_pair_index()["items"][0]
    assert loads_json(stored_pair["livephoto_json"], {})["reverse_url"] == old_assets["livephoto"]["reverse_url"]


def test_legacy_detail_and_fallback_keep_forward_pairs(legacy_gallery, monkeypatch):
    service, old_assets = legacy_gallery
    detail = service.get_folder_detail("live")
    assert "reverse_url" not in dumps_json(detail)
    assert detail["pairs"][0]["complete"] is True
    assert detail["pairs"][0]["livephoto"]["url"] == old_assets["livephoto"]["url"]
    monkeypatch.setattr(service.db, "gallery_index_ready", lambda: False)
    for view_mode in ("folder", "pair"):
        page = service.get_gallery_items(view_mode=view_mode)
        assert page["total"] == 1
        assert page["items"][0]["has_livephoto"] is True
        assert "reverse_url" not in dumps_json(page)
