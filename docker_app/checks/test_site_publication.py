"""Offline regression coverage for site publication dates and scheduling."""

import json
import sqlite3
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone

from app.services.scheduler import SchedulerService
from app.services.site_parser import SourceParser
from app.services.site_syncer import SiteSyncManager


class _MappingFetcher:
    def __init__(self, pages):
        self.pages = pages

    def get_text(self, url):
        return self.pages[url]


def _source():
    return {
        "source_type": "html",
        "entry_url": "https://hotgirlpix.example/",
        "max_pages": 1,
        "list_item_selector": "article",
        "detail_link_selector": "a",
        "title_selector": "h1",
        "date_selector": "article p",
        "media_selector": "article img",
    }


def test_hotgirlpix_date_precedes_old_image_path_for_preview_and_discover():
    entry = "https://hotgirlpix.example/"
    detail = "https://hotgirlpix.example/posts/one"
    pages = {
        entry: (
            '<article><a href="/posts/one">One</a>'
            "<p>Date: 2026-12-10</p>"
            '<img src="/files/2025/02/04/one.jpg"></article>'
        ),
        detail: (
            "<article><h1>One</h1>"
            '<img src="/files/2025/02/04/one.jpg"></article>'
        ),
    }
    parser = SourceParser(_MappingFetcher(pages))

    preview = parser.preview(_source())
    discovered = parser.discover(_source())

    assert [post.pub_date for post in preview] == ["2026-12-10"]
    assert discovered[0].pub_date == "2026-12-10"
    assert [asset.url for asset in discovered[0].assets] == [
        "https://hotgirlpix.example/files/2025/02/04/one.jpg"
    ]


def test_hotgirlpix_detail_jsonld_date_published_precedes_visible_date():
    entry = "https://hotgirlpix.example/"
    detail = "https://hotgirlpix.example/posts/two"
    pages = {
        entry: '<article><a href="/posts/two">Two</a><p>Date: 2026-12-10</p></article>',
        detail: (
            "<article><h1>Two</h1><p>Date: 2026-12-10</p>"
            '<script type="application/ld+json">'
            '{"@type":"Article","datePublished":"2026-12-11T08:00:00+08:00"}'
            "</script></article>"
        ),
    }
    post = SourceParser(_MappingFetcher(pages)).discover(_source())[0]
    assert post.pub_date == "2026-12-11"


class _TaskRunDb:
    def __init__(self, rows):
        self.connection = sqlite3.connect(":memory:")
        self.connection.execute(
            "create table task_runs (id integer primary key, created_at text, task_type text, details_json text)"
        )
        self.connection.executemany(
            "insert into task_runs (created_at, task_type, details_json) values (?, ?, ?)", rows
        )
        self.connection.commit()

    @contextmanager
    def read_connect(self):
        yield self.connection


def _next_site_run(rows, interval=33):
    scheduler = SchedulerService.__new__(SchedulerService)
    scheduler.db = _TaskRunDb(rows)
    return scheduler._next_site_run(interval)


def test_site_scheduler_restarts_due_33h_run_and_ignores_single_source_retry():
    now = datetime.now(timezone.utc)
    full_run = (now - timedelta(hours=34)).isoformat()
    single_source = (now - timedelta(hours=2)).isoformat()
    rows = [
        (full_run, "site-sync", "{}"),
        (single_source, "site-sync", json.dumps({"retry_action": {"source_id": 7}})),
    ]

    next_run = _next_site_run(rows)

    assert now + timedelta(seconds=29) <= next_run <= now + timedelta(seconds=32)


def test_single_source_retry_does_not_postpone_next_full_site_run():
    now = datetime.now(timezone.utc)
    single_source = (now - timedelta(hours=2)).isoformat()
    next_run = _next_site_run(
        [(single_source, "site-sync", json.dumps({"retry_action": {"source_id": 7}}))]
    )

    assert now + timedelta(hours=32, seconds=20) <= next_run <= now + timedelta(hours=33, seconds=5)


def test_site_sync_outcome_distinguishes_success_partial_and_failed():
    assert SiteSyncManager.sync_outcome({"discovered": 2, "errors": 0})[0] == "success"
    assert SiteSyncManager.sync_outcome({"discovered": 2, "errors": 1})[0] == "partial"
    assert SiteSyncManager.sync_outcome({"discovered": 0, "errors": 1})[0] == "failed"
