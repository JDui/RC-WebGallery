from fastapi.testclient import TestClient

from app.config import load_config
from app.db import Database
from app.services.content_shards import split_content
from app.services.database_layout import split_modules


def test_new_subscription_visible_before_first_pull(tmp_path, monkeypatch):
    monkeypatch.setenv("APP_STORAGE_ROOT", str(tmp_path))
    from app import main

    db = Database(tmp_path / "app.db")
    db.init()
    split_modules(db, lambda _: None)
    db.exclusive_maintenance = True
    split_content(db)
    db.exclusive_maintenance = False
    monkeypatch.setattr(main, "db", db)
    monkeypatch.setattr(main.auth, "db", db)
    monkeypatch.setattr(main.auth, "fetch_up_profile", lambda uid, cookie: {"uname": "测试 UP"})
    client = TestClient(main.app)
    uid = "123456789"

    def subscriptions():
        response = client.get("/api/subscriptions")
        response.raise_for_status()
        return {item["uid"]: item for item in response.json()["items"]}

    assert uid not in subscriptions()  # Warm the list cache before adding the UP.
    created = client.post("/api/subscriptions", json={"uid": uid})
    created.raise_for_status()
    assert created.json()["item"]["uid"] == uid
    item = subscriptions()[uid]
    assert item["uname"] == "测试 UP" and item["folder_count"] == 0
    assert subscriptions()[uid] == item


def test_unsubscribe_default_up_keeps_content_when_immich_trash_is_enabled(tmp_path, monkeypatch):
    monkeypatch.setenv("APP_STORAGE_ROOT", str(tmp_path))
    from app import main

    db = Database(tmp_path / "app.db")
    db.init()
    uid = str(db.get_settings()["host_mid"])
    assert db.get_subscription(uid) is not None
    split_modules(db, lambda _: None)
    db.exclusive_maintenance = True
    split_content(db)
    db.exclusive_maintenance = False
    monkeypatch.setattr(main, "db", db)
    monkeypatch.setattr(main.pull_manager, "db", db)
    config = load_config()
    monkeypatch.setattr(main.storage, "config", config)
    monkeypatch.setattr(main.immich_cache, "state", {"enabled": True, "linked": True})

    folder_name = "saved-post"
    db.upsert_folder({"folder_name": folder_name, "subscription_uid": uid, "has_images": True})
    original = config.images_dir / folder_name / "original.jpg"
    original.parent.mkdir(parents=True)
    original.write_bytes(b"saved image")
    rel_path = original.relative_to(config.data_dir).as_posix()
    db.replace_folder_assets(folder_name, "image", [{"filename": original.name, "rel_path": rel_path}])

    client = TestClient(main.app)
    route = f"/api/subscriptions/{uid}"
    assert [item["uid"] for item in client.get("/api/subscriptions").json()["items"]] == [uid]
    blocked = client.delete(route)
    assert "Immich 回收站联动" in blocked.json()["detail"]
    assert db.get_subscription(uid) is not None

    client.post(f"{route}/unsubscribe").raise_for_status()
    assert client.get("/api/subscriptions").json()["items"] == []

    reopened = Database(db.db_path)
    reopened.init()
    monkeypatch.setattr(main.pull_manager, "db", reopened)
    assert reopened.list_subscriptions() == []
    assert main.pull_manager._active_subscriptions() == []
    assert reopened.list_subscriptions() == []
    assert reopened.get_folder(folder_name)["subscription_uid"] == uid
    assert [asset["rel_path"] for asset in reopened.list_assets_for_folder(folder_name)] == [rel_path]
    assert original.read_bytes() == b"saved image"


def test_unsharded_init_and_late_profile_update_do_not_restore_default_up(tmp_path):
    db = Database(tmp_path / "app.db")
    db.init()
    uid = str(db.get_settings()["host_mid"])
    assert db.get_subscription(uid) is not None
    assert db.delete_subscription(uid)

    reopened = Database(db.db_path)
    reopened.init()
    assert reopened.set_subscription_icon(uid, None, uname="旧资料") is None
    assert reopened.update_subscription_settings(uid, {"pull_images": True}) is None
    assert reopened.list_subscriptions() == []
