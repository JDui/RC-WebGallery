"""Exercise Immich reads and cleanup with an isolated gallery and no network."""
from contextlib import closing, nullcontext
from io import BytesIO
import sqlite3
from types import SimpleNamespace
from unittest.mock import Mock
from uuid import uuid4

from fastapi import HTTPException
from PIL import Image
import pytest
import requests

from app.services.immich_cache import ImmichCache, ImmichError, _identity


@pytest.fixture
def gallery(tmp_path, monkeypatch):
    library = str(uuid4())
    monkeypatch.setenv("ZZS_IMMICH_API", "https://immich.invalid/api")
    monkeypatch.setenv("ZZS_IMMICH_LIBRARY", library)
    monkeypatch.setenv("ZZS_IMMICH_ROOT", "/zzs")
    album = tmp_path / "data/images/demo"
    thumbs = album / ".thumbs"
    thumbs.mkdir(parents=True)
    buf = BytesIO()
    Image.new("RGB", (2, 2)).save(buf, "PNG")
    image = buf.getvalue()
    items, bodies = [], {}
    with closing(sqlite3.connect(":memory:")) as db:
        db.row_factory = sqlite3.Row
        db.execute("""create table assets(id integer primary key, folder_name, pair_index,
                   media_type, rel_path, thumb_rel_path, small_thumb_rel_path, tiny_thumb_rel_path,
                   cover_rel_path)""")
        for i, name in enumerate(("ok", "broken", "changed", "unmatched"), 1):
            rel = f"images/demo/{name}.png"
            (album / f"{name}.png").write_bytes(image)
            thumb = thumbs / f"{name}.webp"
            thumb.write_bytes(b"local")
            db.execute("insert into assets values(?, 'demo', ?, 'image', ?, ?, null, null, null)",
                       (i, i, "data/" + rel, thumb.relative_to(tmp_path).as_posix()))
            remote = str(uuid4())
            items.append(dict(id=remote, originalPath="/zzs/" + rel, type="IMAGE",
                              libraryId=library if name != "unmatched" else str(uuid4())))
            bodies[remote] = image if name != "broken" else b"invalid"

        def get(url, **kwargs):
            body = bodies[url.split("/")[-2]]
            return nullcontext(Mock(status_code=200, iter_content=lambda size: [body]))

        client = Mock()
        client.headers = {}
        client.get.side_effect = get
        client.post.return_value = nullcontext(Mock(status_code=200, json=lambda: {"assets": {"items": items}}))
        monkeypatch.setattr(requests, "Session", lambda: nullcontext(client))
        storage = SimpleNamespace(
            config=SimpleNamespace(storage_root=tmp_path, config_dir=tmp_path),
            db=SimpleNamespace(read_connect=lambda: db, _write_lock=nullcontext()),
            reference_protection=lambda **kw: nullcontext((set(), Mock())),
            _safe_cleanup_path=lambda path: path.parent == thumbs,
        )
        cache = ImmichCache(storage)
        cache.key.write_text("test-key")
        cache.load(Mock(start_background_action=lambda name, label, run: run()))
        yield cache, thumbs, client, image


def test_thumbnail_sizes_and_invalid_request(gallery):
    cache, _, client, image = gallery
    cache.submit("enable", {"confirmed": True})
    client.get.reset_mock()
    assert cache.thumbnail(1).body == image
    assert cache.thumbnail(1, size="preview").body == image
    with pytest.raises(HTTPException) as error:
        cache.thumbnail(1, size="original")
    assert error.value.status_code == 400
    assert [call.kwargs["params"]["size"] for call in client.get.call_args_list] == [
        "thumbnail", "preview"]


def test_preview_fallback_and_per_asset_cooldown(gallery):
    cache, _, client, image = gallery
    cache.submit("enable", {"confirmed": True})
    client.get.reset_mock()
    get = client.get.side_effect
    client.get.side_effect = lambda url, **kw: (
        nullcontext(Mock(status_code=404)) if kw["params"]["size"] == "preview" else get(url, **kw))
    for _ in range(2):
        response = cache.thumbnail(1, size="preview")
        assert response.body == image
        assert response.headers["cache-control"] == "private, max-age=20"
        assert response.headers["server-timing"] == "zzs-preview-fallback"
    for _ in range(2):
        assert cache.thumbnail(2, size="preview").headers["location"] == "/storage/data/images/demo/broken.png"
    assert [call.kwargs["params"]["size"] for call in client.get.call_args_list] == [
        "preview", "thumbnail", "thumbnail", "preview", "thumbnail"]


def test_placeholders_for_matching_immich_assets(gallery):
    cache, _, client, _ = gallery
    with client.post.return_value as response:
        items = response.json()["assets"]["items"]
    items[0]["thumbhash"] = "AQIDBAUGBwgJCgsMDQ4PEA=="
    items[1]["thumbhash"] = "invalid!"
    cache.submit("enable", {"confirmed": True})
    client.get.reset_mock()
    ok = dict(url="/storage/data/images/demo/ok.png", small_thumb_url="/api/gallery/immich/1")
    local = dict(ok, small_thumb_url="/storage/data/images/demo/.thumbs/ok.webp")
    broken = dict(url="/storage/data/images/demo/broken.png", small_thumb_url="/api/gallery/immich/2")
    result = cache.with_placeholders({"cover": ok.copy(), "items": [ok, local, broken]})
    assert result["cover"]["thumbhash"] == result["items"][0]["thumbhash"] == items[0]["thumbhash"]
    assert "thumbhash" not in local and "thumbhash" not in broken
    client.get.assert_not_called()


def test_confirmation_and_cleanup_revalidation(gallery):
    cache, thumbs, client, image = gallery
    with pytest.raises(ImmichError):
        cache.submit("enable", {})
    client.post.assert_not_called()
    cache.submit("enable", {"confirmed": True})
    status = cache.status()
    assert (status["matched"], status["total"], status["files"]) == (3, 4, 3)
    assert cache.thumbnail(1).body == image
    assert cache.thumbnail(2).headers["location"] == "/storage/data/images/demo/broken.png"
    plan = status["plan"]
    for payload in ({"plan": plan}, {"confirmed": True, "plan": "expired"}):
        with pytest.raises(ImmichError):
            cache.submit("cleanup", payload)
    (thumbs / "changed.webp").write_bytes(b"regenerated")
    cache.submit("cleanup", {"confirmed": True, "plan": plan})
    assert {p.stem for p in thumbs.iterdir()} == {"broken", "changed", "unmatched"}
    assert (thumbs.parent / "ok.png").read_bytes() == image
    assert not cache.status()["can_clean"]


def test_network_failure_preserves_local_cache(gallery):
    cache, thumbs, client, _ = gallery
    cache.submit("enable", {"confirmed": True})
    client.get.side_effect = requests.Timeout()
    assert cache.thumbnail(1).headers["location"] == "/storage/data/images/demo/ok.png"
    with pytest.raises(ImmichError):
        cache.submit("cleanup", {"confirmed": True, "plan": cache.status()["plan"]})
    assert len(list(thumbs.iterdir())) == 4
    assert not cache.status()["can_clean"]


@pytest.fixture
def library_gallery(gallery, monkeypatch, tmp_path):
    from app.config import load_config
    from app.db import Database
    from app.services.gallery import GalleryService
    from app.services.media_indexer import MediaIndexer
    from app.services.storage import StorageService
    from app.services.thumbnailer import ThumbnailService

    _, _, _, image = gallery
    monkeypatch.setenv("APP_STORAGE_ROOT", str(tmp_path / "library"))
    config = load_config()
    config.config_dir.mkdir(parents=True)
    db = Database(config.database_path)
    db.init()
    storage = StorageService(config)
    storage.db = db
    cache = storage.immich_cache = ImmichCache(storage)
    cache.key.write_text("test-key")
    indexer = MediaIndexer(db, storage, ThumbnailService())
    cache.load(Mock(indexer=indexer, start_background_action=lambda name, label, run: run()))
    service = GalleryService(db, storage)

    def add_image(folder, name, *other_names):
        album = config.images_dir / folder
        album.mkdir(parents=True)
        for filename in (name, *other_names):
            (album / f"{filename}.png").write_bytes(image)
        indexer.index_folder(folder, 1, folder, "", folder, folder)
        return album / ".thumbs"

    return cache, service, add_image


def test_gallery_switch_and_restore(library_gallery, gallery):
    cache, service, add_image = library_gallery
    db = service.db
    image = gallery[3]
    existing = add_image("demo", "ok")
    db.mark_gallery_index_rebuilt()
    assert list(existing.rglob("ok.webp"))
    assert "/storage/" in service.get_gallery_items(view_mode="pair")["items"][0]["image"]["thumb_url"]
    cache.submit("enable", {"confirmed": True})
    asset = service.get_gallery_items(view_mode="pair")["items"][0]["image"]
    assert asset["thumb_url"] == f"/api/gallery/immich/{asset['id']}"
    assert cache.thumbnail(asset["id"]).body == image
    new = add_image("new", "later")
    assert not list(new.rglob("later.webp"))
    cache.submit("cleanup", {"confirmed": True, "plan": cache.status()["plan"]})
    assert not list(existing.rglob("ok.webp"))
    cache.submit("disable", {})
    assert not cache.enabled
    assert list(existing.rglob("ok.webp")) and list(new.rglob("later.webp"))
    for item in service.get_gallery_items(view_mode="pair")["items"]:
        assert item["image"]["thumb_url"].startswith("/storage/")


@pytest.fixture
def smart_gallery(library_gallery, gallery):
    cache, service, add_image = library_gallery
    client = gallery[2]
    query = "海边的蓝色汽车"

    def add(folder, *other_names, **remote_fields):
        add_image(folder, "photo", *other_names)
        return dict({"id": str(uuid4()), "libraryId": cache.library, "type": "IMAGE",
                     "originalPath": f"/zzs/images/{folder}/photo.png", "visibility": "timeline"},
                    **remote_fields)

    remote = [
        add("off-library", libraryId=str(uuid4())),
        add("off-root", originalPath="/zzs-backup/images/off-root/photo.png"),
        add("recycled", isTrashed=True),
        add("offline", isOffline=True),
        add("hidden", visibility="hidden"),
        add("z-ranked-first", "a1", "a2", "a3", "a4"),
        add(query),
        add("a-ranked-last"),
    ]
    service.db.mark_gallery_index_rebuilt()

    def search(url, *, json, **kwargs):
        assert url == cache.base + "/search/smart"
        assert json["query"] == query and json["libraryId"] == cache.library
        assert json["language"] == "zh-CN"
        assert kwargs["allow_redirects"] is False
        return nullcontext(Mock(status_code=200, json=lambda: {"assets": {"items": remote}}))

    client.post.side_effect = search
    return cache, service, client, query, remote


@pytest.mark.parametrize("view_mode, index_ready", [("pair", True), ("folder", False)])
def test_smart_search_ranks_and_paginates_local_hits(smart_gallery, view_mode, index_ready):
    cache, service, client, query, _ = smart_gallery
    assert not cache.enabled
    if not index_ready:
        service.db.clear_gallery_indexes()
    assert service.db.gallery_index_ready() == index_ready
    options = dict(search_query=query, sort_order="relevance", category="images", view_mode=view_mode)

    smart = service.get_gallery_items(**options, search_mode="smart")
    assert smart["smart_search"]["status"] == "ok"
    assert smart["total"] == 3
    assert [item["folder_name"] for item in smart["items"]] == ["z-ranked-first", query, "a-ranked-last"]
    if view_mode == "folder":
        card = smart["items"][0]
        assert card["preview_tiles"][0]["url"].endswith("/z-ranked-first/photo.png")
        assert card["random_cover"]["url"] == card["preview_tiles"][0]["url"]

    first = service.get_gallery_items(**options, search_mode="hybrid", page=1, page_size=2)
    request_count = client.post.call_count
    second = service.get_gallery_items(**options, search_mode="hybrid", page=2, page_size=2)
    assert client.post.call_count == request_count
    assert (first["total"], second["total"], second["total_pages"]) == (3, 3, 2)
    assert [item["folder_name"] for item in first["items"]] == [query, "z-ranked-first"]
    assert [item["folder_name"] for item in second["items"]] == ["a-ranked-last"]
    filtered = service.get_gallery_items(**dict(options, category="livephoto"), search_mode="smart")
    assert filtered["total"] == 0 and filtered["items"] == []
    client.get.assert_not_called()


def test_smart_search_refreshes_cached_hits_and_recovers_from_timeout(smart_gallery, monkeypatch):
    from app.services import immich_search

    _, service, client, query, remote = smart_gallery
    options = dict(search_query=query, search_mode="smart", sort_order="relevance", view_mode="pair")
    now = 0
    monkeypatch.setattr(immich_search, "monotonic", lambda: now)

    assert service.get_gallery_items(**options)["total"] == 3
    remote.clear()
    now += 120
    empty = service.get_gallery_items(**options)
    assert empty["smart_search"]["status"] == "ok"
    assert empty["total"] == 0 and empty["items"] == []

    client.post.side_effect = requests.Timeout("internal-connection-details")
    now += 120
    fallback = service.get_gallery_items(**options)
    assert fallback["smart_search"]["status"] == "fallback"
    assert "internal-connection-details" not in str(fallback)
    assert [item["folder_name"] for item in fallback["items"]] == [query]
    assert client.post.call_count == 3


def test_text_and_unconfigured_search_use_only_local_text(smart_gallery):
    cache, service, client, query, _ = smart_gallery
    options = dict(search_query=query, sort_order="relevance", view_mode="pair")

    text = service.get_gallery_items(**options, search_mode="text")
    assert [item["folder_name"] for item in text["items"]] == [query]
    cache.key.unlink()
    disconnected = service.get_gallery_items(**options, search_mode="hybrid")
    assert [item["folder_name"] for item in disconnected["items"]] == [query]
    client.post.assert_not_called()


def test_smart_search_requires_a_current_same_post_site_hardlink(library_gallery, gallery, monkeypatch):
    from app.services import immich_search

    cache, service, _ = library_gallery
    _, _, client, image = gallery
    db = service.db
    source = db.create_site_source({"name": "Mirror test", "slug": "mirror-test",
                                    "source_type": "html", "entry_url": "https://example.invalid"})
    post = db.upsert_site_post(source["id"], {"url": "https://example.invalid/post/1",
                                              "title": "Mirror post", "slug": "mirror-post"})
    folder = f"site_{source['id']}_{post['id']}_mirror-post"
    source_rel = "data/sites/mirror-test/item.png"
    original = cache.config.storage_root / source_rel
    original.parent.mkdir(parents=True)
    original.write_bytes(image)
    mirror = cache.config.images_dir / folder / "001__item.png"
    mirror.parent.mkdir(parents=True)
    mirror.hardlink_to(original)
    site_asset = db.upsert_site_asset(post["id"], {"url": "https://example.invalid/item.png",
                                                   "media_type": "image", "filename": "item.png"})
    db.set_site_asset_result(site_asset["id"], "ready", source_rel)
    cache.manager.indexer.index_folder(folder, 1, "Mirror post", "", "site-1", "post-1",
                                      generate_derivatives=False)
    db.mark_gallery_index_rebuilt()

    remote = dict(id=str(uuid4()), libraryId=cache.library, type="IMAGE", visibility="timeline",
                  originalPath="/zzs/sites/mirror-test/item.png")
    client.post.return_value = nullcontext(Mock(status_code=200, json=lambda: {"assets": {"items": [remote]}}))
    now = 0
    monkeypatch.setattr(immich_search, "monotonic", lambda: now)
    options = dict(search_query="海边的蓝色汽车", search_mode="smart", sort_order="relevance", view_mode="pair")

    matching = service.get_gallery_items(**options)
    assert matching["smart_search"]["status"] == "ok"
    assert [item["folder_name"] for item in matching["items"]] == [folder]

    mirror.unlink()
    mirror.write_bytes(image)
    now += 120
    replaced = service.get_gallery_items(**options)
    assert replaced["smart_search"]["status"] == "ok"
    assert replaced["total"] == 0 and replaced["items"] == []
    assert client.post.call_count == 2


@pytest.fixture
def sync_gallery(library_gallery, gallery):
    cache, service, add_image = library_gallery
    _, _, client, image = gallery
    album = add_image("demo", "ok").parent
    (album / "later.png").write_bytes(image)
    cache.manager.indexer.index_folder("demo", 1, "demo", "", "demo", "demo")
    service.db.mark_gallery_index_rebuilt()
    assets = {a["filename"]: a for a in service.db.list_assets_for_folder("demo")}
    remote = dict(id=str(uuid4()), originalPath="/zzs/images/demo/ok.png", type="IMAGE",
                  libraryId=cache.library, isTrashed=False)
    api = SimpleNamespace(days=17, permissions=["asset.read", "asset.delete"], changes=[], purged=False,
                          writes=[], searches=[], asset=remote, assets=assets, album=album)

    def search(url, *, json, **kwargs):
        assert json["libraryId"] == cache.library
        api.searches.append(json)
        if api.purged:
            rows = []
        elif "trashedAfter" in json:
            rows = [remote] if remote["isTrashed"] else []
        elif "updatedAfter" in json:
            rows = api.changes
        else:
            rows = [remote]
        return nullcontext(Mock(status_code=200, json=lambda: {"assets": {"items": rows}}))

    def request(method, url, *, json, **kwargs):
        endpoint = url.removeprefix(cache.base)
        if method == "GET":
            if api.purged and endpoint == "/assets/" + remote["id"]:
                return nullcontext(Mock(status_code=404))
            result = {"/server/features": {"trash": True}, "/server/config": {"trashDays": api.days},
                      "/api-keys/me": {"permissions": api.permissions},
                      "/assets/" + remote["id"]: remote}[endpoint]
            return nullcontext(Mock(status_code=200, json=lambda: result))
        api.writes.append((method, endpoint, json))
        remote["isTrashed"] = method == "DELETE"
        return nullcontext(Mock(status_code=204))

    client.post.side_effect = search
    client.request.side_effect = request
    client.get.side_effect = lambda *a, **kw: nullcontext(Mock(status_code=200, iter_content=lambda size: [image]))
    cache.submit("enable", {"confirmed": True})
    return cache, service, api


def test_link_requires_confirmation_permissions_and_trash_policy(sync_gallery):
    cache, service, api = sync_gallery
    assert not cache.status()["linked"]
    with pytest.raises(ImmichError):
        cache.submit("link", {})
    api.permissions = ["asset.read"]
    with pytest.raises(ImmichError, match="asset.delete"):
        cache.submit("link", {"confirmed": True})
    assert not cache.sync.enabled
    api.permissions.append("asset.delete")
    cache.submit("link", {"confirmed": True})
    assert cache.status()["days"] == 17
    with pytest.raises(ImmichError, match="未匹配"):
        cache.sync.move("demo")
    api.days = 0
    with pytest.raises(ImmichError, match="保留期"):
        cache.sync.move("demo", {api.assets["ok.png"]["pair_index"]})
    assert api.writes == []
    assert service.get_gallery_items(view_mode="pair")["total"] == 2


def test_linked_pair_round_trip(sync_gallery):
    cache, service, api = sync_gallery
    cache.submit("link", {"confirmed": True})
    pair = api.assets["ok.png"]["pair_index"]
    ids = [api.asset["id"]]
    before = cache.sync.status()["trash_revision"]
    result = cache.sync.move("demo", {pair})
    assert result["previous_trash_revision"] == before
    assert result["trash_revision"] == cache.sync.status()["trash_revision"] != before
    assert result["trash_count"] == 1
    assert api.writes == [("DELETE", "/assets", {"ids": ids, "force": False})]
    assert cache.sync.items()[0]["origin"] == "ZZS"
    assert (api.album / "ok.png").is_file()
    assert service.get_gallery_items(view_mode="pair")["total"] == 1
    cache.sync.restore("demo", pair)
    assert api.writes[-1] == ("POST", "/trash/restore/assets", {"ids": ids})
    assert not cache.sync.items()
    assert service.get_gallery_items(view_mode="pair")["total"] == 2


def test_whole_post_uses_two_directory_reads_and_one_reversible_move(sync_gallery, gallery):
    cache, service, api = sync_gallery
    _, _, client, image = gallery
    cache.submit("link", {"confirmed": True})
    (api.album / "third.png").write_bytes(image)
    cache.manager.indexer.index_folder("demo", 1, "demo", "", "demo", "demo")
    rows = [dict(api.asset, id=api.asset["id"] if name == "ok.png" else str(uuid4()),
                 originalPath=f"/zzs/images/demo/{name}", isOffline=False, isEdited=False,
                 visibility="timeline", livePhotoVideoId=None) for name in ("ok.png", "later.png", "third.png")]
    ids = sorted(row["id"] for row in rows)
    policy = client.request.side_effect
    calls = []

    def search(url, *, json, **kwargs):
        assert json["libraryId"] == cache.library and json["withDeleted"]
        assert json["originalPath"] == "/zzs/images/demo/"
        calls.append("search")
        return nullcontext(Mock(status_code=200, json=lambda: {"assets": {"items": rows}}))

    def request(method, url, *, json, **kwargs):
        if method == "GET":
            assert "/assets/" not in url
            return policy(method, url, json=json, **kwargs)
        assert method == "DELETE" and json == {"ids": ids, "force": False}
        calls.append("move")
        for row in rows:
            row["isTrashed"] = True
        return nullcontext(Mock(status_code=204))

    client.post.side_effect = search
    client.request.side_effect = request
    rows[-1]["isEdited"] = True
    with pytest.raises(ImmichError, match="已编辑"):
        cache.sync.move("demo")
    assert calls == ["search"]
    calls.clear()
    rows[-1]["isEdited"] = False
    assert cache.sync.move("demo")["trash_count"] == 3
    assert calls == ["search", "move", "search"]
    assert service.get_gallery_items(view_mode="pair")["total"] == 0


def test_durable_delete_survives_restart_and_lost_response(sync_gallery, monkeypatch):
    from app.services.deletion_queue import DeletionQueue

    cache, service, api = sync_gallery
    cache.submit("link", {"confirmed": True})
    manager = SimpleNamespace(db=service.db, storage=cache.storage)
    queue = DeletionQueue(manager)
    pair = api.assets["ok.png"]["pair_index"]
    payload = {"linked": True, "request_id": uuid4().hex}
    ack = queue.submit("demo", pair, payload)
    assert ack["queued"] and not api.writes
    assert queue.submit("demo", pair, payload)["job_id"] == ack["job_id"]
    with pytest.raises(RuntimeError):
        queue.submit("demo", pair + 1, payload)
    queue.stop()
    worker = DeletionQueue(manager)
    assert len(worker.status()["pending"]) == 1
    original = cache.sync._request

    def lost_response(client, method, path, **options):
        result = original(client, method, path, **options)
        if method == "DELETE":
            raise requests.ConnectionError("response lost")
        return result

    monkeypatch.setattr(cache.sync, "_request", lost_response)
    assert worker.run_one()
    assert len(api.writes) == 1 and api.asset["isTrashed"]
    assert worker.status()["pending"][0]["state"] == "running"
    worker.stop()
    resumed = DeletionQueue(manager)
    assert resumed.run_one() and not resumed.run_one()
    final = resumed.submit("demo", pair, payload)
    assert not final["queued"] and final["state"] == "success"
    assert len(api.writes) == 1 and len(cache.sync.items()) == 1
    assert service.db.get_task_run(ack["job_id"])["status"] == "success"
    resumed.stop()


def test_card_grace_survives_restart_and_undo_is_terminal(sync_gallery, monkeypatch):
    from app.services import deletion_queue

    cache, service, api = sync_gallery
    clock = 1_800_000_000_000
    monkeypatch.setattr(deletion_queue, "_now_ms", lambda: clock)
    manager = SimpleNamespace(db=service.db, storage=cache.storage, move_to_trash=Mock())
    queue = deletion_queue.DeletionQueue(manager)
    payload = {"request_id": uuid4().hex, "linked": False, "undoable": True}
    first = queue.submit("demo", None, payload)
    assert first["undo_remaining_ms"] == 10_000
    assert not queue.run_one() and queue.next_due_ms == clock + 10_000
    queue.stop()
    queue = deletion_queue.DeletionQueue(manager)
    clock += 9999
    assert not queue.run_one()
    assert queue.submit("demo", None, payload)["undo_remaining_ms"] == 1
    assert queue.undo("demo", payload["request_id"])["state"] == "cancelled"
    assert queue.undo("demo", payload["request_id"])["job_id"] == first["job_id"]
    clock += 100
    assert not queue.run_one() and not queue.status()["pending"]
    assert queue.submit("demo", None, payload)["state"] == "cancelled"
    # An early undo may arrive before the first submission on a slow link.
    payload["request_id"] = uuid4().hex
    queue.undo("demo", payload["request_id"])
    assert queue.submit("demo", None, payload)["state"] == "cancelled"
    assert not api.writes
    manager.move_to_trash.assert_not_called()

    payload["request_id"] = uuid4().hex
    job = queue.submit("demo", None, payload)
    manager.move_to_trash.return_value = {"ok": True, "message": "成功"}
    clock += 10_000
    with pytest.raises(RuntimeError, match="无法撤销"):
        queue.undo("demo", payload["request_id"])
    assert queue.run_one() and not queue.run_one()
    manager.move_to_trash.assert_called_once()
    assert queue.status([job["job_id"]])["jobs"][0]["state"] == "success"
    queue.stop()


def test_detail_card_undo_uses_five_seconds_and_the_exact_pair(sync_gallery, monkeypatch):
    from app.services import deletion_queue

    cache, service, api = sync_gallery
    clock = 1_800_000_000_000
    monkeypatch.setattr(deletion_queue, "_now_ms", lambda: clock)
    manager = SimpleNamespace(db=service.db, storage=cache.storage, delete_pair=Mock())
    queue = deletion_queue.DeletionQueue(manager)
    pair = api.assets["ok.png"]["pair_index"]
    payload = {"request_id": uuid4().hex, "linked": False, "undoable": True}
    assert queue.submit("demo", pair, payload)["undo_remaining_ms"] == 5000
    clock += 4999
    assert not queue.run_one()
    with pytest.raises(RuntimeError, match="目标不匹配"):
        queue.undo("demo", payload["request_id"], pair + 1)
    assert queue.undo("demo", payload["request_id"], pair)["state"] == "cancelled"
    payload["request_id"] = uuid4().hex
    queue.undo("demo", payload["request_id"], pair)
    assert queue.submit("demo", pair, payload)["state"] == "cancelled"
    payload["request_id"] = uuid4().hex
    queue.submit("demo", pair, payload)
    queue = deletion_queue.DeletionQueue(manager)
    clock += 5000
    with pytest.raises(RuntimeError, match="无法撤销"):
        queue.undo("demo", payload["request_id"], pair)
    manager.delete_pair.return_value = {"ok": True, "message": "成功"}
    assert queue.run_one() and not queue.run_one()
    manager.delete_pair.assert_called_once_with("demo", pair)
    assert not api.writes


def test_queued_delete_never_falls_back_or_deletes_new_files(sync_gallery):
    from app.services.deletion_queue import DeletionQueue

    cache, service, api = sync_gallery
    cache.submit("link", {"confirmed": True})
    manager = SimpleNamespace(db=service.db, storage=cache.storage, move_to_trash=Mock())
    queue = DeletionQueue(manager)
    with pytest.raises(RuntimeError, match="删除目标已更换"):
        queue.submit("demo", None, {"linked": True, "expected_post": ["old-post", "old-source"]})
    assert not queue.status()["pending"]
    first = queue.submit("demo", None, {"linked": True})
    cache.state["linked"] = False
    assert queue.run_one()
    assert queue.status([first["job_id"]])["jobs"][0]["state"] == "failed"
    manager.move_to_trash.assert_not_called()
    cache.state["linked"] = True
    second = queue.submit("demo", None, {"linked": True})
    (api.album / "new.png").write_bytes((api.album / "ok.png").read_bytes())
    cache.manager.indexer.index_folder("demo", 1, "demo", "", "demo", "demo")
    assert queue.run_one()
    failed = queue.status([second["job_id"]])["jobs"][0]
    assert failed["state"] == "failed" and "新文件" in failed["message"]
    assert not api.writes and not queue.status()["pending"]
    queue.stop()


def test_local_delete_resumes_after_commit_without_deleting_again(sync_gallery):
    from app.services.deletion_queue import DeletionQueue

    cache, service, api = sync_gallery
    manager = SimpleNamespace(db=service.db, storage=cache.storage, move_to_trash=Mock())
    queue = DeletionQueue(manager)
    job = queue.submit("demo", None, {"linked": False})["job_id"]
    with service.db.connect() as db:
        db.execute("update gallery_deletions set state='running' where task_id=?", (job,))
    service.db.upsert_trash_item(service.db.get_folder("demo"), service.db.list_assets_for_folder("demo"))
    service.db.delete_folder("demo")
    assert queue.run_one()
    assert queue.status([job])["jobs"][0]["state"] == "success"
    manager.move_to_trash.assert_not_called()
    assert not api.writes
    queue.stop()


def test_missing_local_link_is_repaired_from_unique_immich_path(sync_gallery):
    """A stale cache row must not make a valid, uniquely indexed asset undeletable."""
    cache, _, api = sync_gallery
    cache.submit("link", {"confirmed": True})
    row = api.assets["ok.png"]
    path = row["rel_path"]
    with closing(sqlite3.connect(cache.path)) as conn:
        conn.execute("delete from links where path=?", (path,))
        conn.commit()

    cache.sync.move("demo", {row["pair_index"]})

    assert api.writes == [("DELETE", "/assets", {"ids": [api.asset["id"]], "force": False})]
    with closing(sqlite3.connect(cache.path)) as conn:
        assert conn.execute("select remote from links where path=?", (path,)).fetchone()[0] == api.asset["id"]


@pytest.mark.parametrize("matches", [0, 2])
def test_missing_local_link_stays_safe_when_immich_path_is_not_unique(sync_gallery, monkeypatch, matches):
    """Repair is conservative when the path is absent or maps to several assets."""
    cache, _, api = sync_gallery
    cache.submit("link", {"confirmed": True})
    row = api.assets["ok.png"]
    path = row["rel_path"]
    with closing(sqlite3.connect(cache.path)) as conn:
        conn.execute("delete from links where path=?", (path,))
        conn.commit()
    original_search = cache.search

    def no_unique(client, filters, **kwargs):
        if "originalPath" in filters:
            for _ in range(matches):
                remote = str(uuid4())
                yield path, remote, dict(api.asset, id=remote)
            return
        yield from original_search(client, filters, **kwargs)

    monkeypatch.setattr(cache, "search", no_unique)
    with pytest.raises(ImmichError, match="Immich"):
        cache.sync.move("demo", {row["pair_index"]})
    assert api.writes == []
    with closing(sqlite3.connect(cache.path)) as conn:
        assert conn.execute("select 1 from links where path=?", (path,)).fetchone() is None


def test_missing_gallery_link_reuses_same_post_site_hardlink(sync_gallery, tmp_path):
    """A site mirror may borrow the link of its same-post published hard link."""
    cache, service, api = sync_gallery
    db = service.db
    source = db.create_site_source({"name": "Mirror test", "slug": "mirror-test",
                                    "source_type": "html", "entry_url": "https://example.invalid"})
    post = db.upsert_site_post(source["id"], {"url": "https://example.invalid/post/1",
                                              "title": "Mirror post", "slug": "mirror-post"})
    folder = f"site_{source['id']}_{post['id']}_mirror-post"
    source_rel = "data/sites/mirror-test/item.png"
    source_file = cache.config.storage_root / source_rel
    source_file.parent.mkdir(parents=True)
    source_file.write_bytes(api.album.joinpath("ok.png").read_bytes())
    mirror = cache.config.images_dir / folder / "001__item.png"
    mirror.parent.mkdir(parents=True)
    mirror.hardlink_to(source_file)
    indexer = cache.manager.indexer
    indexer.index_folder(folder, 1, "Mirror post", "", "site-1", "post-1", generate_derivatives=False)
    site_asset = db.upsert_site_asset(post["id"], {"url": "https://example.invalid/item.png",
                                                    "media_type": "image", "filename": "item.png"})
    db.set_site_asset_result(site_asset["id"], "ready", source_rel)
    db.mark_gallery_index_rebuilt()
    row = db.list_assets_for_folder(folder)[0]
    api.asset["originalPath"] = "/zzs/sites/mirror-test/item.png"
    cache.submit("link", {"confirmed": True})
    with closing(sqlite3.connect(cache.path)) as conn:
        conn.execute("delete from links where path in (?,?)", (row["rel_path"], source_rel))
        conn.execute("insert into links(path,remote,identity) values(?,?,?)",
                     (source_rel, api.asset["id"], _identity(source_file.stat())))
        conn.commit()
    search_count = len(api.searches)

    cache.sync.move(folder, {row["pair_index"]})

    assert api.writes == [("DELETE", "/assets", {"ids": [api.asset["id"]], "force": False})]
    assert all("originalPath" not in query for query in api.searches[search_count:])
    with closing(sqlite3.connect(cache.path)) as conn:
        assert conn.execute("select remote from links where path=?", (row["rel_path"],)).fetchone()[0] == api.asset["id"]


def test_existing_link_rejects_changed_local_identity(sync_gallery):
    cache, _, api = sync_gallery
    cache.submit("link", {"confirmed": True})
    row = api.assets["ok.png"]
    original = cache._regular(row["rel_path"])
    original.write_bytes(original.read_bytes() + b"changed")

    with pytest.raises(ImmichError, match="原文件已变化"):
        cache.sync.move("demo", {row["pair_index"]})
    assert api.writes == []


@pytest.mark.parametrize("matches", [0, 1, 2])
def test_preview_link_requires_unique_original(sync_gallery, monkeypatch, matches):
    cache, _, api = sync_gallery
    cache.submit("link", {"confirmed": True})
    row = api.assets["ok.png"]
    path = row["rel_path"]
    preview = dict(api.asset, id=str(uuid4()), originalPath="/zzs/images/other/ok.png")
    with closing(sqlite3.connect(cache.path)) as conn:
        conn.execute("update links set remote=? where path=?", (preview["id"], path))
        conn.commit()
    get_asset = cache.sync._asset
    monkeypatch.setattr(cache.sync, "_asset", lambda client, uid, **kw:
                        preview if uid == preview["id"] else get_asset(client, uid, **kw))
    search = cache.search

    def candidates(client, filters, **kwargs):
        if "originalPath" not in filters:
            yield from search(client, filters, **kwargs)
            return
        assert filters["originalPath"] == api.asset["originalPath"]
        yield "data/images/other/ok.png", preview["id"], preview
        for i in range(matches):
            uid = str(uuid4()) if i else api.asset["id"]
            yield path, uid, dict(api.asset, id=uid)

    monkeypatch.setattr(cache, "search", candidates)
    if matches != 1:
        with pytest.raises(ImmichError, match="取消删除"):
            cache.sync.move("demo", {row["pair_index"]})
        assert not api.writes
        assert not cache.sync.items()
    else:
        cache.sync.move("demo", {row["pair_index"]})
        assert api.writes == [("DELETE", "/assets", {"ids": [api.asset["id"]], "force": False})]
    with closing(sqlite3.connect(cache.path)) as conn:
        expected = api.asset if matches == 1 else preview
        assert conn.execute("select remote from links where path=?", (path,)).fetchone()[0] == expected["id"]


def test_failed_first_link_stays_off_after_restart(sync_gallery, gallery):
    cache, service, api = sync_gallery
    api.asset["isTrashed"] = True
    client = gallery[2]
    search = client.post.side_effect

    def fail_delta(*args, **kwargs):
        if "updatedAfter" in kwargs["json"]:
            raise requests.Timeout()
        return search(*args, **kwargs)

    client.post.side_effect = fail_delta
    with pytest.raises(ImmichError):
        cache.submit("link", {"confirmed": True})
    assert not cache.sync.enabled
    reopened = ImmichCache(service.storage)
    reopened.load(cache.manager)
    assert not reopened.sync.enabled and not reopened.sync.items()
    assert service.get_gallery_items(view_mode="pair")["total"] == 2


def test_remote_purge_keeps_local_original(sync_gallery):
    cache, service, api = sync_gallery
    cache.submit("link", {"confirmed": True})
    original = api.album / "ok.png"
    content = original.read_bytes()
    api.asset["isTrashed"] = True
    cache.submit("sync", {})
    assert cache.sync.items()
    api.purged = True
    cache.submit("sync", {})
    assert not cache.sync.items()
    assert original.read_bytes() == content
    assert service.get_gallery_items(view_mode="pair")["total"] == 1
    assert not api.writes


def test_incremental_discovery_and_immich_trash_round_trip(sync_gallery):
    cache, service, api = sync_gallery
    later = api.assets["later.png"]["id"]
    assert cache.thumbnail(later).status_code == 307
    api.changes = [dict(api.asset, id=str(uuid4()), originalPath="/zzs/images/demo/later.png")]
    cache.submit("sync", {})
    assert api.searches[-1]["updatedAfter"] < api.searches[-1]["updatedBefore"]
    assert cache.thumbnail(later).status_code == 200
    cache.submit("link", {"confirmed": True})
    api.changes = [api.asset]
    api.asset["isTrashed"] = True
    cache.submit("sync", {})
    assert cache.sync.items()[0]["origin"] == "Immich"
    assert service.get_gallery_items(view_mode="pair")["total"] == 1
    api.asset["isTrashed"] = False
    cache.submit("sync", {})
    assert not cache.sync.items()
    assert service.get_gallery_items(view_mode="pair")["total"] == 2
    assert not api.writes


def test_saved_connection_keeps_blank_keys_private_and_resets_to_defaults(gallery):
    cache, _, _, _ = gallery
    defaults = cache.connection.public()
    payload = dict(api="https://photos.invalid/", library=str(uuid4()), root="/photos/",
                   key="preview-secret", separate=True, trash_key="trash-secret")
    response = cache.configure("save", payload)
    public = response["connection"]
    assert public["api"] == "https://photos.invalid/api" and public["root"] == "/photos"
    assert public["saved"] and public["has_key"] and public["has_trash_key"]
    assert "preview-secret" not in str(response) and "trash-secret" not in str(response)
    reopened = ImmichCache(cache.storage)
    assert reopened.connection.public() == public
    reopened.configure("save", dict(payload, key="", trash_key=""))
    assert reopened.connection.read_key() == "preview-secret"
    assert reopened.connection.read_key(True) == "trash-secret"
    with pytest.raises(ImmichError):
        reopened.configure("reset", {})
    assert reopened.configure("reset", {"confirmed": True})["connection"] == defaults
    assert ImmichCache(cache.storage).connection.public() == defaults


def test_library_lookup_and_destination_change_require_fresh_keys(gallery):
    cache, _, client, _ = gallery
    payload = dict(api="https://immich.invalid", library=cache.library, root="/zzs",
                   key="preview-secret", separate=True, trash_key="trash-secret")
    cache.configure("save", payload)
    changed = dict(payload, api="https://other.invalid", key="", trash_key="")
    with pytest.raises(ImmichError):
        cache.configure("libraries", changed)
    client.get.assert_not_called()
    with pytest.raises(ImmichError):
        cache.configure("save", dict(changed, key="new-preview"))
    assert cache.base == "https://immich.invalid/api"
    rows = [{"id": cache.library, "name": "图库", "importPaths": ["/zzs"], "ownerId": "ignored"}]
    client.get.side_effect = None
    client.get.return_value = nullcontext(Mock(status_code=200, json=lambda: rows))
    result = cache.configure("libraries", {"api": cache.base, "key": ""})
    assert client.get.call_args.args[0] == cache.base + "/libraries"
    assert client.get.call_args.kwargs["allow_redirects"] is False
    assert client.headers["x-api-key"] == "preview-secret"
    assert result == {"libraries": [{"id": cache.library, "name": "图库", "paths": ["/zzs"]}]}


def test_active_connection_rejects_library_change_and_reset(gallery):
    cache, _, _, _ = gallery
    payload = dict(api=cache.base, library=cache.library, root="/zzs", key="preview-secret")
    cache.configure("save", payload)
    cache.submit("enable", {"confirmed": True})
    with pytest.raises(ImmichError):
        cache.configure("save", dict(payload, library=str(uuid4())))
    with pytest.raises(ImmichError):
        cache.configure("reset", {"confirmed": True})
    assert cache.connection.public()["library"] == payload["library"]
    assert cache.enabled


@pytest.mark.parametrize("locations", [0, 1, 2], ids=["no-match", "unique", "ambiguous"])
def test_discover_connection_by_original_path(gallery, locations):
    cache, _, client, image = gallery
    cache.configure("save", dict(api=cache.base, library=cache.library, root="/zzs", key="prior-key"))
    previous = cache.connection.public()
    candidates = [(str(uuid4()), "/mnt/external/photos"), (str(uuid4()), "/other/photos")][:locations]

    def asset(library, path, size=len(image)):
        return dict(id=str(uuid4()), libraryId=library, originalPath=path, type="IMAGE",
                    exifInfo={"fileSizeInByte": size})

    suffix = "/images/demo/ok.png"
    rows = [asset(str(uuid4()), "/wrong/images/another/ok.png"),
            asset(str(uuid4()), "/backup" + suffix + ".bak"),
            asset(str(uuid4()), "/resized" + suffix, size=len(image) + 1)]
    rows.extend(asset(library, root + suffix) for library, root in candidates)

    def search(url, *, json, **kwargs):
        assert url == "https://discovery.invalid/api/search/metadata"
        assert "libraryId" not in json and json["withExif"]
        assert json["originalPath"].startswith("/images/demo/")
        matches = [row for row in rows if json["originalPath"] in row["originalPath"]]
        return nullcontext(Mock(status_code=200, json=lambda: {"assets": {"items": matches}}))

    client.post.side_effect = search
    result = cache.configure("save", {"api": "https://discovery.invalid", "key": "new-key"})
    client.post.assert_called()
    assert "new-key" not in str(result)
    reopened = ImmichCache(cache.storage)
    if locations == 1:
        library, root = candidates[0]
        assert result["connection"]["library"] == library
        assert reopened.source == ["https://discovery.invalid/api", library, root + "/"]
        assert reopened.connection.read_key() == "new-key"
    else:
        assert result["error"]
        assert {(m["library"], m["root"]) for m in result["matches"]} == set(candidates)
        assert cache.connection.public() == reopened.connection.public() == previous
        assert reopened.connection.read_key() == "prior-key"


def test_browse_avoids_jpeg_decode_but_cleanup_requires_pixels(monkeypatch):
    from PIL import JpegImagePlugin
    from app.services.immich_cache import _thumbnail

    encoded = BytesIO()
    Image.new("RGB", (2048, 1536), "red").save(encoded, "JPEG")
    data = encoded.getvalue()
    client = Mock()
    client.get.side_effect = lambda *a, **kw: nullcontext(
        Mock(status_code=200, iter_content=lambda size: (data,)))
    load = Mock(side_effect=OSError("pixel decode failed"))
    monkeypatch.setattr(JpegImagePlugin.JpegImageFile, "load", load)
    args = client, "https://immich.invalid", str(uuid4())
    assert _thumbnail(*args, verify_pixels=False) == (data, "image/jpeg")
    load.assert_not_called()
    assert _thumbnail(*args) is None
    load.assert_called_once()
    data = data[:-8]
    assert _thumbnail(*args, verify_pixels=False) is None


def test_streaming_groups_validate_final_page_before_use(monkeypatch, tmp_path):
    import json
    import threading
    from app.services import immich_stream

    monkeypatch.setattr(immich_stream, "_WORKER", tmp_path / "no-worker")
    asset = {"id": "a", "originalPath": "/zzs/图库/a.jpg", "isOffline": True,
             "livePhotoVideoId": "motion"}
    data = json.dumps([{"assets": [{**asset, "exifInfo": {"ignored": 1}}]},
                       {"assets": []}], ensure_ascii=False).encode()
    client = Mock()
    client.get.side_effect = lambda *a, **kw: nullcontext(Mock(
        status_code=200, iter_content=lambda size: (body[i:i+1] for i in range(len(body)))))
    body = data
    with immich_stream.group_stream(client, "https://immich.invalid/stacks", threading.Event()) as rows:
        assert list(rows) == [{"assets": [asset]}, {"assets": []}]
    for body in (data[:-1], data + b"{}", b"[{},]", b'[{"assets":[]},]', b'[{"assets":[{}]}]'):
        with pytest.raises(ValueError):
            with immich_stream.group_stream(client, "https://immich.invalid/stacks", threading.Event()):
                pytest.fail("invalid stream was exposed to reconciliation")


def test_idle_release_only_after_growth_and_quiet_window(monkeypatch):
    from app.services import memory_reclaim as mem

    now = [0]
    heap_kib = [150 * 1024]
    monkeypatch.setattr(mem.time, "monotonic", lambda: now[0])
    monkeypatch.setattr(mem, "_usage", lambda: {"anonymous_kib": heap_kib[0]})
    collect = Mock()
    monkeypatch.setattr(mem.gc, "collect", collect)
    heap = mem.IdleReclaimer()
    heap._trim = Mock(side_effect=lambda _: heap_kib.__setitem__(0, 110 * 1024))
    with heap.job():
        now[0] = 90
        heap.check(lambda seconds: True)
    now[0] = 149
    heap.check(lambda seconds: True)
    now[0] = 150
    heap.check(lambda seconds: False)
    collect.assert_not_called()
    heap.check(lambda seconds: True)
    heap._trim.assert_called_once_with(0)
    assert heap.snapshot()["after_kib"] == 110 * 1024
    now[0] = 360
    heap.check(lambda seconds: True)
    heap._trim.assert_called_once()
    heap_kib[0] += 14 * 1024
    heap.check(lambda seconds: True)
    assert heap._trim.call_count == 2


def test_native_buffer_released_on_transport_failure(monkeypatch):
    from app.services import immich_cache, memory_reclaim

    native = Mock()
    native.zzs_reserve.return_value = True
    monkeypatch.setattr(immich_cache, "main_heap", memory_reclaim.IdleReclaimer(native))
    client = Mock()
    client.get.side_effect = requests.Timeout()
    with pytest.raises(requests.Timeout):
        immich_cache._thumbnail(client, "https://immich.invalid/api", str(uuid4()), "preview")
    native.zzs_reserve.assert_called_once_with(16 * 1024)
    native.zzs_release.assert_called_once_with(16 * 1024)


def test_active_trim_does_not_collect_python_objects(monkeypatch):
    from app.services import memory_reclaim

    collect = Mock()
    monkeypatch.setattr(memory_reclaim.gc, "collect", collect)
    native = Mock()
    native.zzs_sample.return_value.anonymous_kib = 180 * 1024
    native.zzs_plan.return_value = 1
    heap = memory_reclaim.IdleReclaimer(native)
    with heap.job():
        heap.check(lambda seconds: False)
    native.zzs_plan.assert_called_once_with(180 * 1024, False)
    native.zzs_trim.assert_called_once_with(1)
    collect.assert_not_called()


def test_scan_coalesces_restarts_and_follows_up_only_for_the_bound_library(gallery, monkeypatch):
    from app.services.immich_sync import ImmichSync

    cache, _, client, _ = gallery
    cache.manager.data_upgrade = None
    cache.sync.media_added()
    assert not cache.sync.status()["scan_pending"]
    cache.submit("enable", {"confirmed": True})
    client.post.reset_mock()
    cache.sync.media_added()
    cache.sync.media_added()
    cache.sync.scan_tick()
    client.post.assert_not_called()
    cache.sync = ImmichSync(cache)
    cache.sync.scan_tick()
    assert not cache.sync.status()["scan_pending"]
    client.post.assert_called_once_with(f"{cache.base}/libraries/{cache.library}/scan",
                                        timeout=(3, 8), allow_redirects=False)
    delta = Mock()
    monkeypatch.setattr(cache.sync, "_delta", delta)
    cache.sync._followups[0] = (cache.source, 0)
    cache.sync.scan_tick()
    delta.assert_called_once()
    client.post.assert_called_once()


def test_scan_pending_waits_for_waiting_transfers_then_dispatches_once(gallery):
    """An expired pending scan must remain queued until Waiting fully drains."""
    cache, _, client, _ = gallery
    cache.manager.data_upgrade = None
    cache.submit("enable", {"confirmed": True})
    client.post.reset_mock()
    cache.storage.waiting = SimpleNamespace(has_transfers=lambda: True)
    cache.sync.media_added()
    cache.sync._scan_due = 0
    cache.sync.scan_tick()
    client.post.assert_not_called()
    assert cache.sync.status()["scan_pending"]

    cache.storage.waiting.has_transfers = lambda: False
    cache.sync.scan_tick()
    client.post.assert_called_once_with(
        f"{cache.base}/libraries/{cache.library}/scan",
        timeout=(3, 8), allow_redirects=False,
    )
    assert not cache.sync.status()["scan_pending"]
    cache.sync.scan_tick()
    client.post.assert_called_once()


def test_scan_failure_is_pending_and_changed_library_is_never_scanned(gallery):
    cache, _, client, _ = gallery
    cache.manager.data_upgrade = None
    cache.submit("enable", {"confirmed": True})
    client.post.reset_mock()
    client.post.return_value = nullcontext(Mock(status_code=403))
    cache.sync.media_added()
    cache.sync._scan_due = 0
    cache.sync.scan_tick()
    assert cache.sync.status()["scan_pending"]
    assert "403" in cache.sync.scan_error
    cache.sync.scan_tick()
    client.post.assert_called_once()
    cache.state["source"] = []
    cache.sync._scan_due = 0
    cache.sync.scan_tick()
    client.post.assert_called_once()
    assert not cache.sync.status()["scan_pending"]
