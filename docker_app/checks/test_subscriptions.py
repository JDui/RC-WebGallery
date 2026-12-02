from fastapi.testclient import TestClient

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
