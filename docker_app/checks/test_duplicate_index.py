"""Exact-search oracle, bounded pages, incremental cache and scan lifecycle."""
from __future__ import annotations

import os
import random
import shutil
import subprocess
import threading
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import Mock

import pytest
from PIL import Image

from app.services.duplicate_index import CandidateSpool, native_hash_pairs
from app.services.duplicates import DuplicateService
from test_duplicates import add_folder, library, two_duplicate_groups


@pytest.fixture(scope="module")
def native_binary(tmp_path_factory):
    configured = os.environ.get("APP_DUPLICATE_INDEX_BIN")
    if configured and Path(configured).is_file():
        return configured
    compiler = shutil.which("g++") or shutil.which("clang++")
    if not compiler:
        pytest.skip("native index compiler is unavailable")
    target = tmp_path_factory.mktemp("native") / "duplicate-index-worker"
    source = Path(__file__).parents[1] / "native/duplicate_index.cpp"
    subprocess.run([compiler, "-O3", "-std=c++17", str(source), "-o", str(target)], check=True, timeout=60)
    return str(target)


@pytest.mark.parametrize("radius", [0, 1, 31, 32])
def test_native_search_matches_exhaustive_oracle(tmp_path, monkeypatch, native_binary, radius):
    monkeypatch.setenv("APP_DUPLICATE_INDEX_BIN", native_binary)
    rng = random.Random(913)
    hashes = [rng.getrandbits(256) for _ in range(180)]
    # Include band-boundary bits, equal hashes, low entropy, every distance near
    # the threshold, and the worst pigeonhole case: 16 bands differ twice.
    hashes += [0, 0, (1 << 256) - 1]
    for d in (0, 1, 2, 15, 16, 17, 31, 32, 33):
        hashes.append(hashes[0] ^ sum(1 << bit for bit in rng.sample(range(256), d)))
    hashes.append(hashes[0] ^ sum(3 << (band * 15) for band in range(16)))
    expected = {(left, right, (hashes[left] ^ hashes[right]).bit_count())
                for right in range(len(hashes)) for left in range(right)
                if (hashes[left] ^ hashes[right]).bit_count() <= radius}
    actual = list(native_hash_pairs(hashes, tmp_path, lambda: None, radius))
    assert len(actual) == len(set(actual))
    assert set(actual) == expected


def test_native_dense_bucket_collisions_are_exact(tmp_path, monkeypatch, native_binary):
    monkeypatch.setenv("APP_DUPLICATE_INDEX_BIN", native_binary)
    rng = random.Random(19)
    # Every hash shares most bands; no candidate cutoff may lose valid pairs.
    hashes = [rng.getrandbits(36) for _ in range(220)]
    expected = {(l, r, (hashes[l] ^ hashes[r]).bit_count()) for r in range(len(hashes)) for l in range(r)
                if (hashes[l] ^ hashes[r]).bit_count() <= 32}
    actual = set(native_hash_pairs(hashes, tmp_path, lambda: None))
    assert actual == expected


def test_disk_matching_recovers_non_greedy_cardinality(tmp_path):
    spool = CandidateSpool(tmp_path, lambda: None)
    try:
        for edge in ((0, 1, 10), (1, 1, 11), (1, 2, 10)):
            spool.add(("A", "B"), *edge)
        assert list(spool.select(2)) == [("A", "B")]
        matches = next(spool.links({"A", "B"}).values())
        assert {(left, right) for _, left, right in matches} == {(1, 11), (2, 10)}
        assert list(spool.links({"A", "B"}).neighbors(1)) == [11]
    finally:
        spool.close()


def test_rescan_reuses_unchanged_files_but_replaced_original_invalidates(library, monkeypatch):
    db, storage, service = library
    two_duplicate_groups(library)
    build = service._build_groups
    spy = Mock(wraps=build)
    monkeypatch.setattr(service, "_build_groups", spy)
    unchanged = service.list_groups(force=True)
    spy.assert_not_called()
    assert unchanged["scan_stats"]["reused"]
    # Replacement with unchanged DB counts and a thumbnail still in place.
    Image.new("RGB", (68, 64), "red").save(storage.root / "A-1.png")
    changed = service.list_groups(force=True)
    spy.assert_called_once()
    assert not changed["scan_stats"]["reused"]
    assert changed["total"] == 1


def test_missing_and_new_thumbnail_invalidate_file_manifest(library):
    db, storage, service = library
    for name in ("A", "B"):
        add_folder(library, name, [1])
    with db.connect() as conn:
        conn.execute("update assets set small_thumb_rel_path='future.png'")
    first = service.list_groups(force=True)
    Image.new("RGB", (68, 64), "red").save(storage.root / "future.png")
    second = service.list_groups(force=True)
    assert first["cache_generation"] != second["cache_generation"]
    assert not second["scan_stats"]["reused"]
    (storage.root / "future.png").unlink()
    third = service.list_groups(force=True)
    assert third["cache_generation"] != second["cache_generation"]


def test_pagination_is_bounded_and_survives_restart(library):
    db, storage, service = library
    two_duplicate_groups(library)
    first = service.list_groups(limit=1)
    second = DuplicateService(db, storage).list_groups(limit=1, offset=1)
    assert first["has_more"] and not second["has_more"]
    assert first["total"] == second["total"] == 2
    assert first["cache_generation"] == second["cache_generation"]
    assert first["items"][0]["signature"] != second["items"][0]["signature"]
    assert not hasattr(service, "_cached_groups")


def test_large_group_members_are_paged_without_hidden_cleanup_data(library):
    db, storage, service = library
    # Use a small real group and seed additional presentation rows in the
    # disposable index. No fake originals or deletion validation are needed.
    two_duplicate_groups(library)
    metadata = service.index.metadata()
    group = service.index.get_group(service.list_groups()["items"][0]["signature"])
    original_item = group["items"][0]
    group["items"] = [{**original_item, "folder_name": f"member-{i}"} for i in range(130)]
    group["post_count"] = 130
    service.index.write_group(metadata["generation"], group)
    page = next(g for g in service.list_groups()["items"] if g["signature"] == group["signature"])
    assert len(page["items"]) == 8 and page["post_count"] == 130
    assert page["group_items_truncated"] and page["group_items_total"] == 130
    assert "_cleanup_targets" not in page
    remaining = service.group_page(group["signature"], limit=64, offset=64)
    assert len(remaining["items"]) == 64 and remaining["has_more"]
    last = service.group_page(group["signature"], limit=64, offset=128)
    assert len(last["items"]) == 2 and not last["has_more"]


def test_foreground_reads_last_committed_generation_during_scan(library, monkeypatch):
    db, _, service = library
    first = two_duplicate_groups(library)
    with db.connect() as conn:
        conn.execute("update folders set title='changed' where folder_name='A'")
    started, release = threading.Event(), threading.Event()
    build = service._build_groups

    def waiting(*args):
        started.set()
        assert release.wait(5)
        yield from build(*args)

    monkeypatch.setattr(service, "_build_groups", waiting)
    with ThreadPoolExecutor(max_workers=1) as pool:
        future = pool.submit(service.list_groups, force=True)
        try:
            assert started.wait(2)
            page = service.list_groups(limit=1)
            assert page["scanning"] and page["total"] == len(first)
            assert page["cache_stale"]
        finally:
            release.set()
        assert not future.result(timeout=5)["cache_stale"]


def test_cancelled_scan_preserves_committed_results(library, monkeypatch):
    db, _, service = library
    two_duplicate_groups(library)
    before = service.list_groups()
    with db.connect() as conn:
        conn.execute("update folders set title='changed' where folder_name='A'")
    def cancelled():
        raise RuntimeError("cancelled")
    service.scan_checkpoint = cancelled
    with pytest.raises(RuntimeError, match="cancelled"):
        service.list_groups(force=True)
    after = service.list_groups()
    assert not after["scanning"]
    assert after["cache_generation"] == before["cache_generation"]
    assert after["items"] == before["items"]


def test_equivalent_album_clique_is_compressed_and_cleanup_stays_direct(library):
    db, _, service = library
    for index in range(70):
        add_folder(library, f"album-{index:03}", [51, 52], published=index)
    result = service.list_groups(force=True)
    assert result["total"] == 1
    assert result["scan_stats"]["candidate_engine"] == "compressed-equivalent-albums"
    group = result["items"][0]
    assert group["post_count"] == 70 and len(group["items"]) == 8
    assert group["matched_image_count"] == 70 * 69
    assert group["cleanup_candidate_count"] == 138
    with service.index.connect() as conn:
        assert conn.execute("select count(*) from links").fetchone()[0] == 0
        assert conn.execute("select count(*) from cohort_members").fetchone()[0] == 140
    plan = service.cleanup_plan(group["signature"])
    deleted = {target["asset_id"] for target in plan["targets"]}
    assert len(deleted) == 138
    assert all(target["keep_asset_id"] not in deleted for target in plan["targets"])
    service.validate_cleanup_targets(group["signature"], plan["targets"])
    assert len(service.resolve_plan(group["signature"], "album-000")) == 70


def test_single_hash_variable_album_lengths_preserves_match_counts(library):
    add_folder(library, "A", [1], published=1)
    add_folder(library, "B", [1, 1], published=2)
    add_folder(library, "C", [1, 1, 1], published=3)
    service = library[2]
    result = service.list_groups(force=True)
    group = result["items"][0]
    assert group["matched_image_count"] == 4
    by_name = {item["folder_name"]: item for item in group["items"]}
    assert {name: item["duplicate_match_count"] for name, item in by_name.items()} == {"A": 1, "B": 2, "C": 2}
    assert {name: item["can_keep_only"] for name, item in by_name.items()} == {"A": False, "B": False, "C": True}
    assert len(service.resolve_plan(group["signature"], "C")) == 3


def test_native_worker_is_reaped_on_cooperative_cancellation(tmp_path, monkeypatch, native_binary):
    monkeypatch.setenv("APP_DUPLICATE_INDEX_BIN", native_binary)
    import app.services.duplicate_index as module
    real_popen = subprocess.Popen
    processes = []
    def capture(*args, **kwargs):
        process = real_popen(*args, **kwargs)
        processes.append(process)
        return process
    monkeypatch.setattr(module.subprocess, "Popen", capture)
    calls = 0
    def checkpoint():
        nonlocal calls
        calls += 1
        if calls >= 3:
            raise RuntimeError("cancelled")
    with pytest.raises(RuntimeError, match="cancelled"):
        list(native_hash_pairs(list(range(2000)), tmp_path, checkpoint))
    assert len(processes) == 1 and processes[0].poll() is not None
    assert not (tmp_path / "hashes.bin").exists()


def test_empty_and_running_scan_page_reads_do_not_hash_authoritative_database(library, monkeypatch):
    _, _, service = library
    spy = Mock(side_effect=AssertionError("unexpected full digest"))
    monkeypatch.setattr(service, "_cache_key", spy)
    assert service.list_groups()["has_cache"] is False
    monkeypatch.undo()
    two_duplicate_groups(library)
    monkeypatch.setattr(service, "_cache_key", spy)
    with service._state_lock:
        service._scanning = True
    try:
        assert service.list_groups()["scanning"]
        with pytest.raises(RuntimeError, match="正在进行"):
            service.cleanup_plan(service.list_groups()["items"][0]["signature"])
    finally:
        with service._state_lock:
            service._scanning = False
    spy.assert_not_called()


def test_action_admission_reads_summary_without_decoding_or_loading_members(library, monkeypatch):
    _, _, service = library
    signature = two_duplicate_groups(library)[0]["signature"]
    monkeypatch.setattr(service, "_cache_key", Mock(side_effect=AssertionError("no full digest on admission")))
    monkeypatch.setattr(service.index, "get_group", Mock(side_effect=AssertionError("no full members on admission")))
    summary = service.action_summary(signature)
    assert summary["signature"] == signature
    assert summary["group_items_total"] == 2
    assert summary["cleanup_target_count"] == 1
    assert summary["cache_generation"]
    assert "items" not in summary and "targets" not in summary


def test_cached_get_never_hashes_dirty_library(library, monkeypatch):
    db, _, service = library
    groups = two_duplicate_groups(library)
    clean = service.list_groups()
    monkeypatch.setattr(db, "duplicate_content_signature", Mock(side_effect=AssertionError("foreground full digest")))
    assert not service.list_groups()["cache_stale"]
    with db.connect() as conn:
        conn.execute("update assets set width=width+1 where folder_name='A'")
    dirty = service.list_groups()
    assert dirty["cache_stale"]
    assert dirty["cache_generation"] == clean["cache_generation"]
    assert {group["signature"] for group in dirty["items"]} == {group["signature"] for group in groups}


def test_ignore_reads_names_without_loading_members_or_cleanup_targets(library, monkeypatch):
    db, _, service = library
    groups = two_duplicate_groups(library)
    signature = groups[0]["signature"]
    names = sorted(item["folder_name"] for item in groups[0]["items"])
    before = service.list_groups()["cache_generation"]
    monkeypatch.setattr(service.index, "get_group", Mock(side_effect=AssertionError("ignore loaded full group")))
    result = service.ignore_group(signature)
    assert result["remaining"] == 1
    assert result["duplicates"]["cache_generation"] != before
    with db.read_connect() as conn:
        import json
        assert json.loads(conn.execute("select folder_names_json from duplicate_ignores where signature=?", (signature,)).fetchone()[0]) == names


def test_ignore_does_not_wait_behind_active_scan_or_mutation(library):
    db, _, service = library
    signature = two_duplicate_groups(library)[0]["signature"]
    with service._state_lock:
        service._scanning = True
    try:
        with pytest.raises(RuntimeError, match="正在进行"):
            service.ignore_group(signature)
    finally:
        with service._state_lock:
            service._scanning = False
    with ThreadPoolExecutor(max_workers=1) as pool:
        with service._operation_lock:
            pending = pool.submit(service.ignore_group, signature)
            with pytest.raises(RuntimeError, match="正在进行"):
                pending.result(timeout=1)
    assert signature not in db.list_ignored_duplicate_signatures()
