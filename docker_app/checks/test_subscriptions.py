from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from app.config import load_config
from app.db import Database
from app.services.content_shards import split_content
from app.services.database_layout import split_modules
from app.services.storage import StorageService
from app.services.waiting import WaitingPool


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


@pytest.fixture
def unsubscribe_setup(tmp_path, monkeypatch):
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
    storage = StorageService(load_config())
    storage.db = db
    sync = SimpleNamespace(enabled=True)
    storage.immich_cache = SimpleNamespace(sync=sync)
    manager = main.pull_manager
    monkeypatch.setattr(manager, "db", db)
    monkeypatch.setattr(manager, "storage", storage)
    cleanup = []
    monkeypatch.setattr(manager, "_run_background_cleanup", lambda target, *args: cleanup.append((target, args)))
    storage.ensure()
    storage.waiting = WaitingPool(storage)
    storage.waiting.start()

    def add_folder(name, *, waiting=False):
        if waiting:
            storage.waiting.reserve(name, uid, None)
        original = storage.image_folder(name) / "original.jpg"
        original.parent.mkdir(parents=True)
        original.write_bytes(b"saved image")
        db.upsert_folder({
            "folder_name": name, "subscription_uid": uid, "has_images": True,
            "top_dynamic_id": name, "source_dynamic_id": name,
        })
        db.replace_folder_assets(name, "image", [{
            "filename": original.name, "rel_path": storage.relative_to_storage(original),
        }])
        return original

    try:
        yield main, manager, db, uid, sync, add_folder, cleanup
    finally:
        storage.waiting.executor.shutdown(wait=True)


@pytest.mark.parametrize("linked", [True, False])
def test_unsubscribe_requires_content_deletion(monkeypatch, unsubscribe_setup, linked):
    main, manager, db, uid, sync, add_folder, _ = unsubscribe_setup
    sync.enabled = linked
    original = add_folder("saved-post")
    accepted = []

    def queue(mode, label, worker, *args, **kwargs):
        accepted.append((mode, worker, args))
        return True

    monkeypatch.setattr(manager, "_queue_or_start", queue)
    client = TestClient(main.app)
    route = f"/api/subscriptions/{uid}"
    rejected = client.post(f"{route}/unsubscribe")
    assert rejected.status_code == 409
    assert not accepted
    assert db.get_subscription(uid) is not None
    assert db.get_folder("saved-post") is not None
    assert original.read_bytes() == b"saved image"

    wrong_mode = client.delete(route, params={"linked": str(not linked).lower()})
    assert wrong_mode.status_code == 409
    assert not accepted
    response = client.delete(route, params={"linked": str(linked).lower()})
    response.raise_for_status()
    assert response.json()["queued"] is True
    assert accepted == [("unsubscribe", manager._run_unsubscribe, (uid, linked))]
    assert db.get_subscription(uid) is not None


def test_linked_unsubscribe_moves_archived_content_and_removes_waiting_content(unsubscribe_setup):
    _, manager, db, uid, sync, add_folder, cleanup = unsubscribe_setup
    archived = add_folder("archived")
    recycled = add_folder("already-recycled")
    waiting = add_folder("waiting", waiting=True)
    with db.connect() as conn:
        conn.execute("""
            insert into livephoto_pairs(folder_name, pair_index, content_id, image_path, updated_at)
            values ('waiting', 1, 'waiting-content', ?, '2026-12-14T00:00:00+08:00')
        """, (manager.storage.relative_to_storage(waiting),))
    db.recycled_pairs = frozenset((asset["folder_name"], asset["pair_index"])
                                  for asset in db.list_assets_for_folder("already-recycled"))
    moved = []

    def move(folder):
        moved.append(folder)
        return {"ok": True, "linked": True}

    sync.move = move
    manager._run_unsubscribe(uid, True)

    assert db.list_task_runs(1)[0]["status"] == "success"
    assert db.get_subscription(uid) is None
    assert moved == ["archived"]
    assert archived.is_file() and recycled.is_file()
    [(remove, args)] = cleanup
    remove(*args)
    assert db.get_folder("waiting") is None and not waiting.exists()
    with db.read_connect() as conn:
        assert conn.execute("select 1 from livephoto_pairs where folder_name='waiting'").fetchone() is None


def test_unsubscribe_failure_and_mode_change_preserve_subscription_for_retry(unsubscribe_setup):
    _, manager, db, uid, sync, add_folder, cleanup = unsubscribe_setup
    original = add_folder("archived")

    def fail_to_move(folder):
        raise RuntimeError("模拟 Immich 联动失败")

    sync.move = fail_to_move
    manager._run_unsubscribe(uid, True)
    assert db.list_task_runs(1)[0]["status"] == "failed"
    assert db.get_subscription(uid) is not None
    assert original.is_file()

    sync.enabled = False
    manager._run_unsubscribe(uid, True)
    assert db.list_task_runs(1)[0]["status"] in {"failed", "cancelled"}
    assert db.get_subscription(uid) is not None
    assert original.is_file()

    manager._run_unsubscribe(uid, False)
    assert db.list_task_runs(1)[0]["status"] == "success"
    assert db.get_subscription(uid) is None
    [(remove, args)] = cleanup
    remove(*args)
    assert db.get_folder("archived") is None and not original.exists()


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
