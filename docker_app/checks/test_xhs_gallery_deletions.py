"""Offline coverage for gallery deletions in the rolling XHS likes feed."""
from unittest.mock import Mock

import pytest

from app.db import Database
from app.services.utils import now_iso
from app.services.xhs.manager import XhsManager
from app.services.xhs.models import XhsAsset, XhsNote
from app.services.xhs.sync import ScanPage, XhsSyncService, gallery_exclusions


@pytest.fixture
def likes(tmp_path):
    db = Database(tmp_path / "app.db")
    db.init()
    sync = XhsSyncService(db)
    source = sync.create_source({"name": "test", "owner_key": "account_1", "anchor_count": 1})
    try:
        yield db, sync, source["source_id"]
    finally:
        db.close()


def scan(sync, source_id, *ids, full=True, reliable=True, force=False):
    notes = tuple(XhsNote(key, f"https://www.xiaohongshu.com/explore/{key}", key, "author",
                         "image", None, now_iso(), (XhsAsset(0, "image"), XhsAsset(1, "image"))) for key in ids)
    page = ScanPage(notes, end_of_feed=full, integrity_ok=reliable)
    return sync.scan_pages(source_id, "account_1", [page], ignore_anchors=force)


def test_deleted_note_can_stop_a_scan_without_reimporting_it(likes):
    db, sync, source_id = likes
    scan(sync, source_id, "old")
    folder = f"xhs_{source_id}_old"
    with db.connect() as conn:
        post = conn.execute("select site_post_id from xhs_like_state where note_id='old'").fetchone()[0]
        conn.execute("update site_assets set status='excluded',rel_path=null where post_id=?", (post,))
    dynamic = f"site:{source_id}:{post}"
    db.upsert_trash_item({"folder_name": folder, "top_dynamic_id": dynamic, "source_dynamic_id": dynamic}, [])
    db.add_blacklist_item(dynamic, dynamic, folder, "old", "不喜欢")
    scan(sync, source_id, "old", reliable=False)
    assert sync.status()["items"][0]["anchors"] == ["old"]
    assert len(db.list_site_assets(post)) == 2
    result = scan(sync, source_id, "new", "old", full=False)
    assert result["stop_reason"] == "anchor_hit" and result["anchor_hit_note_id"] == "old"
    assert not db.list_site_assets(post)
    scan(sync, source_id, "new", "old", force=True)
    manager = XhsManager(db, None, None, worker=Mock())
    assert [item["note_id"] for item in manager._pending_posts(source_id, 100)] == ["new"]
    assert not db.list_site_assets(post)
    assert sync.status()["items"][0]["pending_notes"] == 1
    with db.connect() as conn:
        assert [r[0] for r in conn.execute("select note_id from xhs_anchor_candidates")] == ["new"]
        assert conn.execute("select is_currently_liked from xhs_like_state where note_id='old'").fetchone()[0]
    db.restore_trash_metadata(db.list_trash_items()[0]["id"])
    scan(sync, source_id, "new", "old", force=True)
    assert len(db.list_site_assets(post)) == 2


def test_recycled_pairs_are_excluded_until_restored_and_scoped_to_source(likes):
    db, sync, source_id = likes
    scan(sync, source_id, "album")
    folder = f"xhs_{source_id}_album"
    db.upsert_folder({"folder_name": folder})
    db.replace_folder_assets(folder, "image", [
        {"pair_index": i, "filename": f"{i}.jpg", "rel_path": f"data/{i}.jpg"} for i in (1, 2)])
    with db.connect() as conn:
        post = conn.execute("select site_post_id from xhs_like_state where note_id='album'").fetchone()[0]
        conn.execute("delete from site_assets where post_id=?", (post,))
        conn.execute("insert into main.immich_recycle values('a',?,1,'path1','now','gallery',1)", (folder,))
        assert gallery_exclusions(conn, source_id, "album") == {"album": {1}}
        assert not gallery_exclusions(conn, source_id + 1)
    scan(sync, source_id, "album", force=True)
    assert [a["url"] for a in db.list_site_assets(post)] == [f"urn:xhs:{source_id}:album:1:image"]
    manager = XhsManager(db, None, None, worker=Mock())
    with db.connect() as conn:
        conn.execute("insert into main.immich_recycle values('b',?,2,'path2','now','gallery',0)", (folder,))
        assert gallery_exclusions(conn, source_id) == {"album": None}
    assert not list(manager._pending_posts(source_id, 100))
    with db.connect() as conn:
        conn.execute("delete from main.immich_recycle where remote='b'")
    assert len(list(manager._pending_posts(source_id, 100))) == 1
