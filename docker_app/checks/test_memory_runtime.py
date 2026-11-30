"""Resource-lifetime and memory-budget regressions, using local fixtures only."""
from __future__ import annotations

import asyncio
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import shutil
import struct
import subprocess
import sys
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock
import time

from PIL import Image
import pytest

from app.services import media_indexer, media_process, site_parser, xhs
from app.services.image_processing import thumbnail_image
from app.services.media_indexer import MediaIndexer
from app.services.media_process import MediaProcessError, _reverse_pcm, run_media
from app.services.site_parser import PageFetcher, ParsedAsset, ParsedPost, PostSpool, SiteFetchInterrupted, SitePageTooLarge, SourceParser
from app.services.thumbnailer import ThumbnailService
from app.services.xhs.worker_client import MAX_WORKER_JSON_BYTES, WorkerError, _read_json_response
from xhs_worker.runtime import BrowserRuntime, CAPTURE_TASK_LIMIT


def test_browser_close_drains_capture_and_releases_every_session_collection(tmp_path):
    async def scenario():
        runtime = BrowserRuntime(tmp_path, 'x' * 32)
        runtime.context = Mock(close=AsyncMock())
        runtime.playwright = Mock(stop=AsyncMock())
        for name in ('assets', 'asset_candidates', 'note_links', 'detail_payload'):
            getattr(runtime, name)['large'] = bytearray(1024)
        runtime.seen.add('note')
        runtime.cursors.add(b'cursor')
        runtime.queue.append(([], False, True))
        cleaned = asyncio.Event()

        async def reading():
            try:
                await asyncio.Event().wait()
            finally:
                cleaned.set()

        task = asyncio.create_task(reading())
        runtime.capture_tasks.add(task)
        await asyncio.sleep(0)
        await runtime._close()
        assert task.done() and cleaned.is_set()
        assert runtime.context is None and runtime.playwright is None
        assert all(not getattr(runtime, name) for name in (
            'assets', 'asset_candidates', 'note_links', 'detail_payload',
            'seen', 'cursors', 'queue', 'capture_tasks'))
        runtime._on_response(SimpleNamespace(url='https://www.xiaohongshu.com/note/like/page'))
        assert not runtime.capture_tasks
    asyncio.run(scenario())


def test_browser_filters_before_task_creation_and_keeps_only_requested_detail(tmp_path):
    async def scenario():
        runtime = BrowserRuntime(tmp_path, 'x' * 32)
        for _ in range(1000):
            runtime._on_response(SimpleNamespace(url='https://www.xiaohongshu.com/avatar.jpg'))
            runtime._on_response(SimpleNamespace(url='https://www.xiaohongshu.com/api/sns/web/v1/feed'))
        assert not runtime.capture_tasks
        runtime._detail_note_id = 'wanted'
        response = SimpleNamespace(
            url='https://www.xiaohongshu.com/api/sns/web/v1/feed', status=200,
            all_headers=AsyncMock(return_value={}),
            body=AsyncMock(return_value=json.dumps({'data': {'items': [
                {'id': f'note-{i}', 'value': 'payload'} for i in range(99)
            ] + [{'id': 'wanted', 'value': 'needed'}]}}).encode()))
        await runtime._capture(response)
        assert runtime.detail_payload == {'wanted': {'id': 'wanted', 'value': 'needed'}}
        runtime.capture_tasks = {object() for _ in range(CAPTURE_TASK_LIMIT)}
        runtime._on_response(response)
        assert runtime.state == 'STRUCTURE_CHANGED'
        assert len(runtime.capture_tasks) == CAPTURE_TASK_LIMIT
    asyncio.run(scenario())


def test_rpc_budget_limits_decompressed_chunks_without_eager_content():
    class Response:
        headers = {}
        @property
        def content(self):
            raise AssertionError('must not materialize response.content')
        def iter_content(self, chunk_size):
            for _ in range(MAX_WORKER_JSON_BYTES // chunk_size + 1):
                yield b'x' * chunk_size
    with pytest.raises(WorkerError, match='STRUCTURE_CHANGED'):
        _read_json_response(Response())
    response = SimpleNamespace(headers={}, iter_content=lambda **_: iter((b'{"ok":', b'true}')))
    assert _read_json_response(response) == {'ok': True}


def test_index_rebuild_reads_assets_one_folder_at_a_time():
    calls = []
    db = SimpleNamespace(
        gallery_index_totals=lambda: {'folders': 2, 'assets': 3},
        clear_gallery_indexes=lambda: calls.append('clear'),
        iter_folders=lambda: iter(({'folder_name': 'a'}, {'folder_name': 'b'})),
        list_assets_for_folder=lambda name: calls.append(('read', name)) or [{'filename': name}],
        mark_gallery_index_rebuilt=lambda: calls.append('finished'))
    indexer = MediaIndexer.__new__(MediaIndexer)
    indexer.db = db
    indexer._backfill_thumbnails = lambda assets, **_: assets
    indexer._replace_gallery_index = lambda folder, assets: calls.append(('write', folder['folder_name']))
    indexer.rebuild_gallery_indexes()
    assert calls == ['clear', ('read', 'a'), ('write', 'a'), ('read', 'b'), ('write', 'b'), 'finished']


def test_thumbnail_executor_has_bounded_pending_work_and_preserves_order(monkeypatch):
    counts = {'submitted': 0, 'reported': 0}
    class Executor(ThreadPoolExecutor):
        def submit(self, *args, **kwargs):
            counts['submitted'] += 1
            assert counts['submitted'] - counts['reported'] <= 4
            return super().submit(*args, **kwargs)
    monkeypatch.setattr(media_indexer, 'ThreadPoolExecutor', Executor)
    indexer = MediaIndexer.__new__(MediaIndexer)
    indexer.db = Mock()
    def derive(asset):
        time.sleep(0.002)
        return (None, None)
    indexer._ensure_asset_thumbnails = derive
    assets = [{'id': n, 'filename': str(n)} for n in range(32)]
    def progress(_):
        counts['reported'] += 1
    result = indexer._backfill_thumbnails(assets, thumbnail_workers=2, progress=progress)
    assert [asset['id'] for asset in result] == list(range(32))
    assert counts['reported'] == len(assets)


def test_thumbnail_preserves_oriented_original_dimensions_and_short_edge(tmp_path):
    source = tmp_path / 'rotated.jpg'
    exif = Image.Exif()
    exif[274] = 6
    with Image.new('RGB', (1200, 800), (200, 50, 10)) as image:
        image.save(source, exif=exif)
    with thumbnail_image(source, 200) as (image, dimensions):
        assert dimensions == (800, 1200)
        assert image.size == (200, 300)
        assert image.mode == 'RGB'
    target = tmp_path / 'small.webp'
    assert ThumbnailService(small_thumb_size=(200, 200)).ensure_small_image_thumbnail(source, target)
    with Image.open(target) as image:
        assert image.size == (200, 300)
    assert not list(tmp_path.glob('.small-*'))


def test_pcm_reversal_keeps_stereo_channels_together(tmp_path):
    source, target = tmp_path / 'input.raw', tmp_path / 'output.raw'
    frames = [(i, -i) for i in range(140000)]
    with source.open('wb') as handle:
        for frame in frames:
            handle.write(struct.pack('<ii', *frame))
    _reverse_pcm(source, target, 2)
    with target.open('rb') as handle:
        assert list(struct.iter_unpack('<ii', handle.read())) == list(reversed(frames))


def test_process_timeout_and_stderr_are_bounded():
    started = time.monotonic()
    with pytest.raises(MediaProcessError, match='超时'):
        run_media([sys.executable, '-c', 'import time; time.sleep(30)'], timeout=0.2)
    assert time.monotonic() - started < 3
    with pytest.raises(MediaProcessError) as failure:
        run_media([sys.executable, '-c', 'import sys; sys.stderr.write("x" * 1000000); sys.exit(2)'], timeout=3)
    assert len(str(failure.value)) < 2200


@pytest.mark.parametrize('operation', ['process', 'probe', 'cover', 'reverse'])
def test_media_cancel_reaps_running_process_and_preserves_existing_output(tmp_path, monkeypatch, operation):
    processes = []
    original_popen = subprocess.Popen

    def launch(command, **kwargs):
        process = original_popen([sys.executable, '-c', 'import time; time.sleep(30)'], **kwargs)
        processes.append(process)
        return process

    monkeypatch.setattr(media_process.subprocess, 'Popen', launch)
    monkeypatch.setattr(media_process.shutil, 'which', lambda _: sys.executable)
    calls = 0

    def cancel():
        nonlocal calls
        calls += 1
        if calls >= 3:
            raise RuntimeError('test task cancelled')

    source, target = tmp_path / 'source.mp4', tmp_path / 'existing.mp4'
    source.write_bytes(b'original')
    target.write_bytes(b'existing complete derivative')
    os.utime(target, (0, 0))
    thumbnailer = ThumbnailService()
    thumbnailer.cooperate = cancel
    started = time.monotonic()
    with pytest.raises(RuntimeError, match='test task cancelled'):
        if operation == 'process':
            run_media([sys.executable], timeout=30, cooperate=cancel)
        elif operation == 'probe':
            media_process.probe_media(source, cooperate=cancel)
        elif operation == 'cover':
            thumbnailer.ensure_video_cover(source, target)
        else:
            thumbnailer.ensure_reverse_video(source, target)
    assert time.monotonic() - started < 3
    assert len(processes) == 1 and processes[0].poll() is not None
    assert source.read_bytes() == b'original'
    assert target.read_bytes() == b'existing complete derivative'
    assert sorted(path.name for path in tmp_path.iterdir()) == ['existing.mp4', 'source.mp4']


def test_pcm_cancel_stops_between_bounded_blocks(tmp_path):
    source, target = tmp_path / 'audio.raw', tmp_path / 'reversed.raw'
    source.write_bytes(b'\x01\x00\x00\x00' * 16)
    with pytest.raises(RuntimeError, match='cancelled'):
        _reverse_pcm(source, target, 1, cooperate=Mock(side_effect=RuntimeError('cancelled')))
    assert source.stat().st_size == 64
    assert target.stat().st_size == 0


@pytest.mark.skipif(not (shutil.which('ffmpeg') and shutil.which('ffprobe')), reason='FFmpeg integration tools unavailable')
@pytest.mark.parametrize('timing', ['null', 'setpts=PTS+floor(N/3)*0.1/TB'])
def test_segmented_reverse_keeps_every_frame_and_cleans_temporary_files(tmp_path, monkeypatch, timing):
    monkeypatch.setattr(media_process, 'REVERSE_FRAME_BUDGET', 64 * 48 * 8 * 3)
    source, target = tmp_path / 'input.mkv', tmp_path / 'reversed.mkv'
    subprocess.run(['ffmpeg', '-v', 'error', '-f', 'lavfi', '-i',
        'nullsrc=size=64x48:rate=12:duration=1,geq=lum=16+N*16:cb=128:cr=128',
        '-vf', timing, '-fps_mode', 'passthrough', '-c:v', 'ffv1', '-threads', '1', str(source)], check=True)
    assert ThumbnailService().ensure_reverse_video(source, target)
    decoded = subprocess.run(['ffmpeg', '-v', 'error', '-i', str(target), '-f', 'rawvideo',
        '-pix_fmt', 'gray', '-fps_mode', 'passthrough', 'pipe:1'], check=True, capture_output=True).stdout
    size = 64 * 48
    levels = [sum(decoded[offset:offset + size]) / size for offset in range(0, len(decoded), size)]
    assert len(levels) == 12
    assert all(a > b + 10 for a, b in zip(levels, levels[1:]))
    assert sorted(path.name for path in tmp_path.iterdir()) == ['input.mkv', 'reversed.mkv']


def test_post_spool_retains_full_results_and_closes_on_failure(tmp_path):
    def posts():
        for n in range(20):
            yield ParsedPost(f'https://example.test/{n}', str(n), None, assets=[ParsedAsset(f'asset-{n}', 'image')])
    with PostSpool(posts(), tmp_path) as spool:
        assert len(spool) == 20
        assert [post.title for post in spool] == [str(n) for n in range(20)]
        assert next(iter(spool)).assets[0].url == 'asset-0'
        file = spool._file
    assert file.closed
    def broken():
        yield next(posts())
        raise RuntimeError('broken feed')
    with pytest.raises(RuntimeError, match='broken feed'):
        PostSpool(broken(), tmp_path)
    assert not list(tmp_path.iterdir())


def test_page_limit_and_cancellation_never_turn_into_successful_partial_discovery(tmp_path, monkeypatch):
    monkeypatch.setattr(site_parser, 'MAX_PAGE_BYTES', 10)
    oversized = tmp_path / 'page.html'
    oversized.write_bytes(b'x' * 11)
    with PageFetcher() as fetcher:
        with pytest.raises(SitePageTooLarge):
            fetcher.get_text(oversized.as_uri())
        fetcher.cooperate = Mock(side_effect=RuntimeError('cancelled'))
        parser = SourceParser(fetcher)
        with pytest.raises(SiteFetchInterrupted, match='cancelled'):
            list(parser.iter_discover({'entry_url': oversized.as_uri()}))


def test_html_discovery_yields_before_fetching_next_detail():
    fetcher = SimpleNamespace(get_text=Mock(return_value='<article><a href="/post/first">One</a></article><article><a href="/post/second">Two</a></article>'))
    parser = SourceParser(fetcher)
    parser.parse_detail = Mock(side_effect=lambda url, *a, **k: ParsedPost(url, url, None))
    posts = parser.iter_discover({'entry_url': 'https://example.test/', 'list_item_selector': 'article'})
    first = next(posts)
    assert first.url.endswith('/post/first')
    assert parser.parse_detail.call_count == 1
    assert [post.url for post in posts] == ['https://example.test/post/second']


@pytest.mark.skipif(not (shutil.which('ffmpeg') and shutil.which('ffprobe')), reason='FFmpeg integration tools unavailable')
@pytest.mark.parametrize('frames,filters', [(1, 'null'), (2, 'null'), (12, 'setpts=PTS+floor(N/3)*0.1/TB')])
def test_reverse_preserves_short_clip_and_variable_timing(tmp_path, monkeypatch, frames, filters):
    monkeypatch.setattr(media_process, 'REVERSE_FRAME_BUDGET', 64 * 48 * 8 * 3)
    source, target = tmp_path / 'source.mp4', tmp_path / 'target.mp4'
    subprocess.run(['ffmpeg', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=64x48:rate=12',
        '-vf', filters, '-frames:v', str(frames), '-fps_mode', 'passthrough', '-c:v', 'libx264',
        '-threads', '1', str(source)], check=True)
    ThumbnailService().ensure_reverse_video(source, target)
    def probe(path):
        return json.loads(subprocess.run(['ffprobe', '-v', 'error', '-count_frames', '-show_entries',
            'stream=nb_read_frames:format=duration', '-of', 'json', str(path)], check=True, capture_output=True).stdout)
    original, reversed_result = probe(source), probe(target)
    assert int(reversed_result['streams'][0]['nb_read_frames']) == frames
    assert abs(float(original['format']['duration']) - float(reversed_result['format']['duration'])) < 0.01


def test_livephoto_rgb_equality_compares_every_pixel_without_full_bytes():
    from app.services.livephoto import _same_rgb_pixels
    with Image.new('RGB', (100, 800), 'red') as left, Image.new('RGB', (100, 800), 'red') as right:
        assert _same_rgb_pixels(left, right)
        right.putpixel((99, 799), (255, 0, 1))
        assert not _same_rgb_pixels(left, right)


def test_storage_usage_streams_paths_and_cleanup_protects_live_references(tmp_path):
    from app.db import Database
    from app.services.storage import StorageService
    data = tmp_path / 'data'
    images, livephotos = data / 'images', data / 'livephoto'
    images.mkdir(parents=True)
    livephotos.mkdir()
    config = SimpleNamespace(storage_root=tmp_path, data_dir=data, images_dir=images, livephoto_dir=livephotos)
    storage = StorageService(config)
    config_dir = tmp_path / 'config'
    config_dir.mkdir()
    db = Database(config_dir / 'app.db')
    db.init()
    storage.db = db
    original, junk = images / 'keep.jpg', images / 'delete.jpg'
    original.write_bytes(b'123')
    junk.write_bytes(b'12345')
    with db.connect() as conn:
        conn.execute("insert into folders(folder_name,pub_time,top_dynamic_id,source_dynamic_id,created_at,updated_at) values('folder','now','folder','folder','now','now')")
        conn.execute("insert into assets(folder_name,media_type,pair_index,filename,rel_path,created_at,updated_at) values('folder','image',1,'keep.jpg','data/images/keep.jpg','now','now')")
    trash = [{'assets_json': json.dumps([{'rel_path': 'data/images/keep.jpg'}, {'rel_path': 'data/images/delete.jpg'}])}]
    assert iter(storage._files_under(images, False)) is not None
    assert storage.storage_usage_stats(trash) == {'image_bytes': 3, 'thumbnail_bytes': 0, 'trash_bytes': 5,
                                                'image_files': 1, 'thumbnail_files': 0, 'trash_files': 1}
    assert storage.cleanup_trash_asset_files(trash) == {'removed_files': 1, 'removed_bytes': 5}
    assert original.exists() and not junk.exists()
    assert not list(data.glob('.storage-scan-*'))


def test_storage_cleanup_aborts_when_references_change_after_scan(tmp_path):
    from app.db import Database
    from app.services.storage import StorageService
    data = tmp_path / 'data'
    images, videos = data / 'images', data / 'livephoto'
    images.mkdir(parents=True)
    videos.mkdir()
    config_dir = tmp_path / 'config'
    config_dir.mkdir()
    db = Database(config_dir / 'app.db')
    db.init()
    storage = StorageService(SimpleNamespace(storage_root=tmp_path, data_dir=data, images_dir=images, livephoto_dir=videos))
    storage.db = db
    candidate = images / 'candidate.jpg'
    candidate.write_bytes(b'keep')
    trash = [{'assets_json': json.dumps([{'rel_path': 'data/images/candidate.jpg'}])}]
    original_iterator = storage._iter_trash_candidates
    def race(*args):
        for path in original_iterator(*args):
            with db.connect() as conn:
                conn.execute("insert into folders(folder_name,pub_time,top_dynamic_id,source_dynamic_id,created_at,updated_at) values('new','now','new','new','now','now')")
                conn.execute("insert into assets(folder_name,media_type,pair_index,filename,rel_path,created_at,updated_at) values('new','image',1,'candidate.jpg','data/images/candidate.jpg','now','now')")
            yield path
    storage._iter_trash_candidates = race
    with pytest.raises(RuntimeError, match='图库引用已更新'):
        storage.cleanup_trash_asset_files(trash)
    assert candidate.read_bytes() == b'keep'
    assert not list(data.glob('.storage-scan-*'))


@pytest.mark.parametrize('protected_field', ['rel_path', 'thumb_rel_path', 'tiny_thumb_rel_path'])
def test_delayed_folder_cleanup_preserves_cross_folder_references(tmp_path, protected_field):
    from app.db import Database
    from app.services.storage import StorageService
    data = tmp_path / 'data'
    images, videos = data / 'images', data / 'livephoto'
    retired = images / 'retired'
    retired.mkdir(parents=True)
    videos.mkdir()
    config_dir = tmp_path / 'config'
    config_dir.mkdir()
    db = Database(config_dir / 'app.db')
    db.init()
    storage = StorageService(SimpleNamespace(storage_root=tmp_path, data_dir=data, images_dir=images, livephoto_dir=videos))
    storage.db = db
    protected, garbage = retired / 'shared.jpg', retired / 'junk.jpg'
    protected.write_bytes(b'shared')
    garbage.write_bytes(b'junk')
    with db.connect() as conn:
        conn.execute("insert into folders(folder_name,pub_time,top_dynamic_id,source_dynamic_id,created_at,updated_at) values('live','now','live','live','now','now')")
        conn.execute("insert into assets(folder_name,media_type,pair_index,filename,rel_path,created_at,updated_at) values('live','image',1,'shared.jpg','data/images/retired/shared.jpg','now','now')")
        if protected_field != 'rel_path':
            conn.execute('update assets set ' + protected_field + "=rel_path, rel_path='data/images/live/original.jpg'")
    with storage.reference_protection() as protection:
        assert storage.remove_unreferenced_asset_files({'folder_name': 'retired', 'rel_path': 'data/images/retired/shared.jpg'}, protection) == 0
        assert storage.remove_unreferenced_folder_files('retired', protection) == 1
    assert protected.read_bytes() == b'shared'
    assert not garbage.exists()
    assert retired.exists()
    assert not list(data.glob('.storage-scan-*'))


def test_xhs_list_scan_keeps_motion_bits_without_accumulating_signed_urls(tmp_path):
    runtime = BrowserRuntime(tmp_path, 'x' * 32)
    candidates = [(0, 'image', 'https://example.test/long-signed-url'), (0, 'livephoto', 'https://example.test/motion')]
    card = {'image_list': [{}]}
    for index in range(1000):
        runtime._remember_motion(str(index), card, candidates)
    assert len(runtime.observed_motion) == 1000
    assert all(mask == 1 for mask in runtime.observed_motion.values())
    assert not runtime.assets and not runtime.asset_candidates
    runtime._register_assets('old', card, candidates)
    runtime._register_assets('current', card, candidates)
    assert {key[0] for key in runtime.assets} == {'current'}
