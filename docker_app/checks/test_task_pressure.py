import asyncio
import json
import shutil
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from pathlib import Path
from unittest.mock import Mock

import pytest

from app.db import Database
from app.services.puller import PullManager, QueuedTask
from app.services.task_priority import (
    BACKGROUND, FOREGROUND, PriorityRLock, TaskPriorityCoordinator,
    TaskPriorityMiddleware, classify_request,
)


@pytest.fixture
def database(tmp_path):
    db = Database(tmp_path / "app.db")
    db.init()
    return db


@pytest.fixture
def manager(database):
    return PullManager(database, Mock(), Mock(), Mock(), Mock(), Mock(), priority=TaskPriorityCoordinator())


@pytest.mark.parametrize("path", ["/storage/video.mp4", "/static/app.js", "/api/pull/status", "/api/tasks/runs"])
def test_transfers_and_polling_do_not_pause_background(path):
    assert classify_request("GET", path) == BACKGROUND


def test_query_parser_and_mutation_priority():
    assert classify_request("GET", "/api/duplicates/items", b"force=1") == BACKGROUND
    assert classify_request("GET", "/api/duplicates/items", b"x=force=true") == FOREGROUND
    assert classify_request("POST", "/api/gallery/folders/A/favorite") == FOREGROUND


def test_foreground_cannot_wait_on_its_own_registration():
    coordinator = TaskPriorityCoordinator()
    with coordinator.foreground():
        assert coordinator.background_checkpoint() == 0
    assert coordinator.snapshot()["foreground_active"] == 0


def test_background_progress_under_sustained_foreground():
    coordinator = TaskPriorityCoordinator(max_yield_seconds=0.02)
    with coordinator.foreground(), ThreadPoolExecutor(max_workers=1) as pool:
        wait = pool.submit(coordinator.background_checkpoint).result(timeout=1)
        assert 0.01 <= wait < 0.5
        assert coordinator.snapshot()["bounded_yields"] == 1


def test_response_start_releases_priority_even_when_sent_from_child_task():
    coordinator = TaskPriorityCoordinator()
    observations = []

    async def app(scope, receive, send):
        assert coordinator.snapshot()["foreground_active"] == 1
        await asyncio.create_task(send({"type": "http.response.start", "status": 200, "headers": []}))
        observations.append(coordinator.snapshot()["foreground_active"])
        await send({"type": "http.response.body", "body": b"ok"})

    async def receive():
        return {"type": "http.request", "body": b""}

    async def send(message):
        pass

    asyncio.run(TaskPriorityMiddleware(app, coordinator)(
        {"type": "http", "method": "GET", "path": "/api/gallery/items"}, receive, send,
    ))
    assert observations == [0]
    assert coordinator.snapshot()["foreground_active"] == 0


def test_transaction_lock_reentrant_and_foreground_goes_first():
    lock = PriorityRLock(aging_seconds=1)
    coordinator = TaskPriorityCoordinator()
    order = []
    foreground_waiting = threading.Event()
    background_waiting = threading.Event()
    with lock:
        with lock:
            assert lock.acquire(blocking=False)
            lock.release()
        def background():
            background_waiting.set()
            with lock:
                order.append("background")
        def foreground():
            with coordinator.foreground():
                foreground_waiting.set()
                with lock:
                    order.append("foreground")
        pool = ThreadPoolExecutor(max_workers=2)
        bg = pool.submit(background)
        assert background_waiting.wait(1)
        fg = pool.submit(foreground)
        assert foreground_waiting.wait(1)
        deadline = time.monotonic() + 1
        while lock._foreground_waiters != 1 and time.monotonic() < deadline:
            time.sleep(0.001)
        assert lock._foreground_waiters == 1
    fg.result(timeout=1)
    bg.result(timeout=1)
    pool.shutdown()
    assert order == ["foreground", "background"]


def test_queue_coalesces_and_bounds_pending_work(manager, monkeypatch):
    launched = []
    monkeypatch.setattr(manager, "_start_worker", lambda target, args=(): launched.append((target, args)))
    target = Mock()
    assert not manager._queue_or_start("validate", "检查", target)
    for _ in range(100):
        assert manager._queue_or_start("validate", "检查", target)
    assert len(launched) == 1
    assert len(manager._queue) == 0
    for i in range(manager._max_queued_tasks):
        manager._queue_or_start("subscription-pull", "拉取", target, str(i))
    assert manager._queue_or_start("subscription-pull", "拉取", target, "0")
    with pytest.raises(RuntimeError, match="队列已满"):
        manager._queue_or_start("subscription-pull", "拉取", target, "overflow")
    assert len(manager._queue) == manager._max_queued_tasks
    manager._release()


def test_manual_cleanup_precedes_maintenance_and_aging_is_bounded(manager, monkeypatch):
    launched = []
    monkeypatch.setattr(manager, "_start_worker", lambda target, args=(): launched.append(target))
    manager._acquire("pull", "拉取")
    index, cleanup = Mock(), Mock()
    manager._queue_or_start("index", "索引", index)
    manager._queue_or_start("duplicate-cleanup", "清理", cleanup)
    manager._release()
    manager._run_next_queued_task()
    assert launched == [cleanup]
    manager._release()
    old = QueuedTask(100, "index", "索引", rank=90, queued_monotonic=time.monotonic() - 3600)
    new = QueuedTask(101, "duplicate-cleanup", "清理", rank=10)
    assert manager._queue_order(old) < manager._queue_order(new)


def test_completed_status_does_not_retain_result_arrays(manager):
    items = [{"title": "item", "id": i} for i in range(5000)]
    manager._status = {"running": False, "stats": {"added_items": items, "downloaded": len(items)}}
    manager._release()
    assert manager._status["stats"] == {"added_items_total": 5000, "downloaded": 5000}
    assert len(items) == 5000


def add_content(db, name="A"):
    with db.connect() as conn:
        conn.execute("insert into folders(folder_name,pub_time,pub_ts,top_dynamic_id,source_dynamic_id,created_at,updated_at) values(?,'2026-11-30',1,?,?,'now','now')", (name, name, name))
        conn.execute("insert into assets(folder_name,media_type,pair_index,filename,rel_path,width,height,created_at,updated_at) values(?,'image',1,'a.jpg',?,100,100,'now','now')", (name, f"images/{name}/a.jpg"))


def test_duplicate_digest_reuses_revision_and_detects_same_count_change(database, monkeypatch):
    add_content(database)
    statements = []
    connect = database.read_connect

    @contextmanager
    def traced():
        with connect() as conn:
            conn.set_trace_callback(statements.append)
            yield conn
    monkeypatch.setattr(database, "read_connect", traced)
    first = database.duplicate_content_signature()
    assert database.duplicate_content_signature() == first
    assert sum("select * from assets order by id" in sql for sql in statements) == 1
    with database.connect() as conn:
        conn.execute("update assets set width=101")
    assert database.duplicate_content_signature() != first


def test_exclusion_digest_equals_real_deletion(database):
    add_content(database)
    asset = next(database.iter_duplicate_assets())
    expected = database.duplicate_content_signature(exclude_asset_ids={asset["id"]})
    database.delete_asset(asset["id"])
    assert database.duplicate_content_signature() == expected
    expected = database.duplicate_content_signature(exclude_folder_names={"A"})
    database.delete_folder("A")
    assert database.duplicate_content_signature() == expected


def test_page_iterator_releases_transaction_before_yield(database):
    add_content(database)
    iterator = database.iter_folders(batch_size=1)
    assert next(iterator)["folder_name"] == "A"
    with ThreadPoolExecutor(max_workers=1) as pool:
        pool.submit(database.set_folder_favorite, "A", True).result(timeout=1)
    assert list(iterator) == []


def test_task_polling_projects_large_history_without_losing_detail(database):
    items = [{"folder_name": "A", "index": i} for i in range(5000)]
    task_id = database.create_task_run("pull", "running", "拉取")
    database.finish_task_run(task_id, "success", "完成", {"added_items": items, "events": list(range(120))})
    summary = database.latest_task_run(["pull", "index"], summary=True)
    assert summary["added_items_total"] == len(items)
    assert "added_items" not in json.loads(summary["details_json"])
    assert json.loads(database.get_task_run(task_id)["details_json"])["added_items"] == items
    assert len(database.list_task_runs(limit=100000, summary=True)) == 1


def test_sqlite_temp_and_total_page_cache_budget(database):
    with database.connect() as conn:
        assert conn.execute("pragma temp_store").fetchone()[0] == 1
        assert -12000 <= conn.execute("pragma cache_size").fetchone()[0] < 0


@pytest.mark.parametrize('layout', [0, 1, 3])
def test_read_snapshots_remain_available_during_reserved_backup(database, layout):
    import sqlite3
    from app.services.database_layout import split_modules
    from app.services.content_shards import split_content
    names = {'A', 'site_one', 'xhs_one'}
    for name in sorted(names):
        add_content(database, name)
        database.replace_gallery_index(name, {'title': name, 'pub_ts': 1, 'image_count': 1, 'asset_count': 1,
                                             'top_dynamic_id': name, 'source_dynamic_id': name}, [])
    if layout:
        split_modules(database, lambda _: None)
    if layout == 3:
        database.exclusive_maintenance = True
        split_content(database)
        database.exclusive_maintenance = False
    with database._write_lock, database._connect_locked() as guard, ThreadPoolExecutor(max_workers=1) as pool:
        guard.execute('begin immediate')
        # An old all-purpose connection waits on the application write lock.
        # A read-only connection may read the consistent pre-commit snapshot.
        for name in names:
            assert pool.submit(database.get_folder, name).result(timeout=2)['folder_name'] == name
        page = pool.submit(database._query_browse_page, 'folder_index', '1=1', [], 1, 24,
                           'pub_ts', 'desc', False).result(timeout=2)
        assert page['total'] == len(names) and {item['folder_name'] for item in page['items']} == names
        assert {item['folder_name'] for item in pool.submit(lambda: list(database.iter_duplicate_assets())).result(timeout=2)} == names
        counts = pool.submit(database.refresh_sidebar_count_cache, ['all', 'tasks']).result(timeout=2)
        assert counts['counts']['all'] == len(names)
        from app.services.creators import attach_creators
        cards = [{'folder_name': 'xhs_1_note', 'subscription_uid': 'site:1'},
                 {'folder_name': 'site_one', 'subscription_uid': 'site:2'}]
        pool.submit(attach_creators, database, cards).result(timeout=2)
        assert all('creator_name' in card for card in cards)
        guard.rollback()
    with database.read_connect() as conn:
        with pytest.raises(sqlite3.OperationalError):
            conn.execute("delete from folders")
    assert database.get_folder('A') is not None


def test_completed_task_visible_while_successor_is_running(database):
    done = database.create_task_run('clear', 'running', '清空')
    database.finish_task_run(done, 'success', '完成')
    running = database.create_task_run('index', 'running', '索引')
    assert database.latest_task_run(['clear', 'index'], summary=True)['id'] == running
    assert database.latest_task_run(['clear', 'index'], summary=True, completed_only=True)['id'] == done


def test_durable_cleanup_does_not_spawn_per_deletion_threads(manager, monkeypatch):
    started = []
    monkeypatch.setattr(manager, '_start_worker', lambda target, args=(): started.append(target))
    for index in range(100):
        manager._run_background_cleanup(manager._remove_folder_files, f'folder-{index}')
    assert len(started) == 1
    assert len(manager._queue) == 1
    assert len(list(manager._cleanup_jobs.root.glob('*.json'))) == 100
    from app.services.cleanup_jobs import CleanupJobs
    reopened = CleanupJobs(manager.db.db_path.parent)
    first = reopened.next_job()
    assert reopened.read(first)['kind'] == '_remove_folder_files'
    reopened.complete(first)
    assert len(list(reopened.root.glob('*.json'))) == 99
    manager._release()


def test_queue_binds_callback_at_submission(manager, monkeypatch):
    launched = []
    monkeypatch.setattr(manager, '_start_worker', lambda target, args=(): launched.append(target))
    manager._acquire('pull', '拉取')
    first, second = Mock(), Mock()
    manager._queue_or_start('custom', '第一项', first, 1)
    manager._queue_or_start('custom', '第二项', second, 2)
    manager._release()
    manager._run_next_queued_task()
    assert launched == [first]
    manager._release()


def test_duplicate_admission_does_not_decode_files_or_start_sync_scan(monkeypatch):
    import importlib
    main = importlib.import_module('app.main')
    duplicates = Mock()
    duplicates.action_summary.return_value = {'cache_generation': 'cache-b', 'action_revision': 'generation-a', 'cleanup_target_count': 10000}
    duplicates.group_member.return_value = {'can_keep_only': True}
    duplicates.resolve_plan.side_effect = AssertionError('admission must not decode originals')
    duplicates.cleanup_plan.side_effect = AssertionError('admission must not load all targets')
    manager = Mock()
    manager.start_duplicate_resolve.return_value = {'ok': True, 'queued': True}
    manager.start_duplicate_cleanup.return_value = {'ok': True, 'queued': True}
    monkeypatch.setattr(main, 'duplicates', duplicates)
    monkeypatch.setattr(main, 'pull_manager', manager)
    assert main.resolve_duplicate('sig', {'confirmed': True, 'keep_folder_name': 'A'})['queued']
    manager.start_duplicate_resolve.assert_called_once_with('sig', 'A', expected_generation='generation-a')
    assert main.cleanup_duplicate_images('sig', {'confirmed': True})['target_count'] == 10000
    manager.start_duplicate_cleanup.assert_called_once_with('sig', expected_generation='generation-a')


def test_random_feed_continuation_reads_during_backup(database):
    from app.services.random_browse import page_keys, RandomBrowseError
    for name in ('A', 'B', 'C'):
        add_content(database, name)
    query = ('select folder_name as item_key from folders', [])
    first = page_keys(database, 'folder_index', '1=1', [], 'stable-seed', 1, 1, fallback_query=query)
    second = page_keys(database, 'folder_index', '1=1', [], 'stable-seed', 2, 1)
    assert first['total'] == 3 and first['keys'] != second['keys']
    with database._write_lock, database._connect_locked() as guard, ThreadPoolExecutor(max_workers=1) as pool:
        guard.execute('begin immediate')
        result = pool.submit(page_keys, database, 'folder_index', '1=1', [], 'stable-seed', 2, 1).result(timeout=2)
        assert result == second
        with pytest.raises(RandomBrowseError, match='后台写入'):
            pool.submit(page_keys, database, 'folder_index', '1=1', [], 'new-seed', 1, 1).result(timeout=2)
        guard.rollback()


def test_fallback_gallery_metadata_uses_grouped_rows(database):
    from app.services.gallery import GalleryService
    add_content(database)
    with database.connect() as conn:
        conn.execute("update folders set has_images=1, is_favorite=1, subscription_uid='123', subscription_name='作者'")
    meta = GalleryService(database, Mock())._fallback_gallery_meta()
    assert meta['counts'] == {'all': 1, 'images': 1, 'video': 0, 'livephoto': 0, 'paired': 0, 'unpaired': 1, 'favorites': 1}
    assert meta['years'] == {'2026': ['2026-11']}
    assert meta['subscriptions'] == [{'uid': '123', 'name': '作者', 'count': 1}]


def test_clear_preserves_active_completion_record(database):
    old = database.create_task_run('pull', 'running', '拉取')
    database.finish_task_run(old, 'success', '完成')
    current = database.create_task_run('clear', 'running', '清空')
    add_content(database)
    database.clear_content_data()
    database.finish_task_run(current, 'success', '已清空')
    assert database.get_task_run(old) is None
    assert database.latest_task_run(['clear'], completed_only=True)['id'] == current
    assert database.folder_count() == 0


def test_review_admission_rolls_back_when_queue_is_full(manager, monkeypatch):
    manager.db.upsert_review_item('r', 'r', 'review', '', [], {}, 'pending')
    item = manager.db.list_review_items()[0]
    monkeypatch.setattr(manager, '_queue_or_start', Mock(side_effect=RuntimeError('队列已满')))
    with pytest.raises(RuntimeError, match='队列已满'):
        manager.start_review_approval(item['id'])
    assert manager.db.get_review_item(item['id'])['status'] == 'pending'


def test_review_admission_is_reentrant(manager, monkeypatch):
    manager.db.upsert_review_item('r', 'r', 'review', '', [], {}, 'pending')
    item = manager.db.list_review_items()[0]
    monkeypatch.setattr(manager, '_start_worker', Mock())
    completed = threading.Event()
    errors = []
    def submit():
        try:
            manager.start_review_approval(item['id'])
        except Exception as exc:
            errors.append(exc)
        finally:
            completed.set()
    thread = threading.Thread(target=submit, daemon=True)
    thread.start()
    assert completed.wait(2), 'review approval must not reacquire a non-reentrant queue lock'
    assert not errors
    manager._release()


def test_review_waiting_for_writer_cannot_block_task_status(manager):
    manager.db.upsert_review_item('r', 'r', 'review', '', [], {}, 'pending')
    item = manager.db.list_review_items()[0]
    with manager.db._write_lock, ThreadPoolExecutor(max_workers=1) as pool:
        with pytest.raises(RuntimeError, match='后台写入'):
            pool.submit(manager.start_review_approval, item['id']).result(timeout=2)
        assert pool.submit(manager.status).result(timeout=2)['queue'] == []
    assert manager.db.get_review_item(item['id'])['status'] == 'pending'


def test_restore_queue_full_keeps_metadata_and_failure_can_retry(manager, monkeypatch):
    add_content(manager.db)
    folder = manager.db.get_folder('A')
    manager.db.upsert_trash_item(folder, [])
    manager.db.add_blacklist_item('A', 'A', 'A', 'A', '手动删除')
    item = manager.db.list_trash_items()[0]
    admission = manager._queue_or_start
    monkeypatch.setattr(manager, '_queue_or_start', Mock(side_effect=RuntimeError('队列已满')))
    with pytest.raises(RuntimeError, match='队列已满'):
        manager.restore_from_trash(item['id'], repull_now=True)
    assert not manager.db.get_trash_item(item['id'])['restored_at']
    monkeypatch.setattr(manager, '_queue_or_start', admission)
    monkeypatch.setattr(manager, 'restore_dynamic_now', Mock(side_effect=RuntimeError('网络中断')))
    manager._acquire('restore', '恢复')
    manager._run_restore('A', 'A', '', item['id'])
    task = manager.db.latest_task_run(['restore'])
    assert task['status'] == 'failed'
    assert manager.db.get_trash_item(item['id'])['restored_at']
    assert json.loads(task['details_json'])['retry_action']['trash_item_id'] == item['id']
    launched = Mock()
    monkeypatch.setattr(manager, '_start_worker', launched)
    assert manager.retry_task_run(task['id'])['ok']
    assert launched.call_args.args[1] == ('A', 'A', '', item['id'])
    manager._release()


def test_backup_validation_does_not_hold_application_writer(database, monkeypatch):
    validate = database.backups.validate
    def validating(path):
        with ThreadPoolExecutor(max_workers=1) as pool:
            pool.submit(database.save_settings, {'app_title': '备份期间可写'}).result(timeout=2)
        return validate(path)
    monkeypatch.setattr(database.backups, 'validate', validating)
    result = database.backups.create(force=True)
    assert not result['skipped']
    assert validate(result['path'])['layout_version'] == database.layout_version


def _backup_dirs(database):
    return sorted((database.db_path.parent / 'backups').iterdir())


def test_database_backups_keep_only_two_complete_generations(database):
    """Scheduled, manual, and upgrade snapshots share one two-generation budget."""
    for reason in ('scheduled', 'manual', 'before-v3-upgrade'):
        database.backups.create(reason, force=True)

    backups = _backup_dirs(database)
    assert len(backups) == 2
    assert all((path / 'manifest.json').is_file() for path in backups)
    assert [database.backups.validate(path)['reason'] for path in backups] == [
        'manual', 'before-v3-upgrade']


def test_recent_backup_skip_also_prunes_older_generations(database, monkeypatch):
    rotate = database.backups._rotate
    monkeypatch.setattr(database.backups, '_rotate', lambda valid: None)
    first = database.backups.create('scheduled', force=True)
    database.backups.create('manual', force=True)
    database.backups.create('before-v3-upgrade', force=True)
    foreign = Path(first['path']).parent / 'backup-not-managed'
    shutil.copytree(Path(first['path']), foreign)
    monkeypatch.setattr(database.backups, '_rotate', rotate)
    result = database.backups.create('scheduled')

    assert result['skipped']
    assert len(database.backups._generations()) == 2
    assert first['path'] not in {str(path) for path in _backup_dirs(database)}
    assert (foreign / 'app.db').is_file()


def test_backup_failure_keeps_valid_generations_and_removes_pending(database, monkeypatch):
    database.backups.create('scheduled', force=True)
    database.backups.create('manual', force=True)
    original = database.backups.validate

    def fail_new(path):
        if str(path).startswith(str(database.db_path.parent / 'backups' / '.pending-')):
            raise RuntimeError('模拟校验失败')
        return original(path)

    monkeypatch.setattr(database.backups, 'validate', fail_new)
    with pytest.raises(RuntimeError, match='模拟校验失败'):
        database.backups.create('scheduled', force=True)

    backups = _backup_dirs(database)
    assert len(backups) == 2
    assert all(not path.name.startswith('.pending-') for path in backups)
    assert all(database.backups.validate(path)['version'] == 1 for path in backups)


def test_two_current_generations_remove_legacy_layout_snapshot(database):
    """The old upgrader snapshot is retired only after two current backups exist."""
    database.backups.create('scheduled', force=True)
    legacy = database.db_path.parent / 'before-data-layout-v2'
    legacy.mkdir()
    (legacy / 'snapshot.json').write_text(json.dumps({'modules': True}), encoding='utf8')
    for name in ('app.db', 'control.db', 'browse.db'):
        shutil.copy2(database.db_path.parent / name, legacy / name)

    assert legacy.is_dir()
    database.backups.create('manual', force=True)
    assert not legacy.exists()
