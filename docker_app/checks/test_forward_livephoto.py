"""Forward-only LivePhoto indexing never depends on a reverse derivative."""
from __future__ import annotations

import hashlib
from pathlib import Path
import shutil
import subprocess
from types import SimpleNamespace
from unittest.mock import Mock

from PIL import Image
import pytest

from app.services import thumbnailer as thumbnailer_module
from app.services.media_indexer import MediaIndexer
from app.services.storage import StorageService
from app.services.thumbnailer import ThumbnailService


def make_indexer(tmp_path):
    data = tmp_path / 'data'
    config = SimpleNamespace(storage_root=tmp_path, data_dir=data,
                             images_dir=data / 'images', livephoto_dir=data / 'livephoto')
    storage = StorageService(config)
    db = Mock()
    indexer = MediaIndexer(db, storage, ThumbnailService())
    indexer.livephotos.confirmed_indices = Mock(return_value={})
    indexer.sidecar.derive_image = Mock(return_value=None)
    indexer.sidecar.probe_image = Mock(return_value=None)
    indexer.refresh_gallery_index = Mock()
    return indexer, storage, db


@pytest.mark.skipif(not shutil.which('ffmpeg'), reason='FFmpeg integration tool unavailable')
@pytest.mark.parametrize('legacy_reverse', [False, True])
@pytest.mark.parametrize('generate_derivatives', [False, True])
def test_livephoto_publication_only_needs_original_and_cover(tmp_path, monkeypatch, legacy_reverse, generate_derivatives):
    indexer, storage, db = make_indexer(tmp_path)
    image_folder, video_folder = storage.image_folder('live'), storage.livephoto_folder('live')
    image_folder.mkdir(parents=True)
    video_folder.mkdir(parents=True)
    original_image, original_video = image_folder / '001__still.jpg', video_folder / '001__motion.mp4'
    with Image.new('RGB', (64, 48), 'red') as image:
        image.save(original_image)
    subprocess.run(['ffmpeg', '-v', 'error', '-f', 'lavfi', '-i',
                    'testsrc2=size=64x48:rate=12:duration=1', '-c:v', 'libx264', '-threads', '1',
                    str(original_video)], check=True)
    original_digests = {path: hashlib.sha256(path.read_bytes()).digest() for path in (original_image, original_video)}
    old_reverse = video_folder / '.reverse' / original_video.name
    if legacy_reverse:
        old_reverse.parent.mkdir()
        old_reverse.write_bytes(b'old derived file is not an original')
    calls = []
    real_run_media = thumbnailer_module.run_media

    def run_media(command, **kwargs):
        calls.append(command)
        return real_run_media(command, **kwargs)

    monkeypatch.setattr(thumbnailer_module, 'run_media', run_media)
    indexer.index_folder('live', 0, 'Live', '', 'top', 'source', generate_derivatives=generate_derivatives)
    folder = db.upsert_folder.call_args.args[0]
    assets = next(call.args[2] for call in db.replace_folder_assets.call_args_list if call.args[1] == 'livephoto')
    assert folder['has_livephoto'] is True
    assert len(assets) == 1 and assets[0]['rel_path'] == storage.relative_to_storage(original_video)
    assert assets[0]['pair_index'] == 1
    assert not assets[0].get('reverse_rel_path')
    assert 'reverse_url' not in indexer._asset_json({**assets[0], 'reverse_rel_path': 'old/ignored.mp4'})
    assert len(calls) == int(generate_derivatives)
    for command in calls:
        assert 'thumbnail=30' in command[command.index('-vf') + 1]
        assert 'reverse' not in command[command.index('-vf') + 1]
    if generate_derivatives:
        with Image.open(storage.resolve_storage_path(assets[0]['cover_rel_path'])) as image:
            assert image.size == (64, 48)
        assert storage.resolve_storage_path(assets[0]['small_thumb_rel_path']).is_file()
    else:
        assert assets[0]['cover_rel_path'] is None
    assert {path: hashlib.sha256(path.read_bytes()).digest() for path in original_digests} == original_digests
    if legacy_reverse:
        assert old_reverse.read_bytes() == b'old derived file is not an original'
    else:
        assert not old_reverse.parent.exists()
    # A repeat index uses cached covers, regardless of any legacy reverse file.
    indexer.index_folder('live', 0, 'Live', '', 'top', 'source', generate_derivatives=generate_derivatives)
    assert len(calls) == int(generate_derivatives)


def test_standalone_video_keeps_its_supplied_poster(tmp_path):
    indexer, storage, db = make_indexer(tmp_path)
    image_folder, video_folder = storage.image_folder('standalone'), storage.livephoto_folder('standalone')
    image_folder.mkdir(parents=True)
    video_folder.mkdir(parents=True)
    poster, video = image_folder / '001__poster.jpg', video_folder / '001__video.mp4'
    with Image.new('RGB', (64, 48), 'blue') as image:
        image.save(poster)
    video.write_bytes(b'original video; supplied poster requires no video decode')
    indexer.thumbnailer.ensure_video_cover = Mock(side_effect=AssertionError('must preserve supplied poster'))
    indexer.index_folder('standalone', 0, 'Video', '', 'top', 'source', metadata={'standalone_video': True})
    assert db.upsert_folder.call_args.args[0]['has_livephoto'] is False
    writes = {call.args[1]: call.args[2] for call in db.replace_folder_assets.call_args_list}
    assert writes['livephoto'] == []
    assert writes['video'][0]['cover_rel_path'] == storage.relative_to_storage(poster)
    assert storage.resolve_storage_path(writes['video'][0]['small_thumb_rel_path']).is_file()
    assert video.read_bytes() == b'original video; supplied poster requires no video decode'
