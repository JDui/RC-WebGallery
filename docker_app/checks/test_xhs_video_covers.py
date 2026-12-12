"""Offline regression checks for XHS short-video covers."""
import os
from contextlib import nullcontext
from hashlib import sha256
from io import BytesIO
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest import TestCase, skipIf
from unittest.mock import Mock

from PIL import Image

from app.db import Database
from app.services.content_shards import split_content
from app.services.database_layout import split_modules
from app.services.media_indexer import MediaIndexer
from app.services.storage import StorageService
from app.services.xhs.covers import migrate_video_covers


class VideoCoverTests(TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = self.root = Path(temp.name).resolve()
        config = root / 'config'
        config.mkdir()
        self.db = Database(config / 'app.db')
        self.addCleanup(self.db.close)
        self.db.init()
        self.storage = StorageService(SimpleNamespace(storage_root=root, config_dir=config, data_dir=root / 'data'))
        self.storage.db = self.db
        with self.db.connect() as conn:
            conn.execute("""insert into site_sources(id,name,slug,source_type,entry_url,created_at,updated_at)
                            values(1,'test','test','xhs_likes','test','now','now')""")
            conn.execute("insert into xhs_source_accounts(source_id,owner_key) values(1,'test')")
        output = BytesIO()
        Image.new('RGB', (2, 2), 'blue').save(output, 'WEBP')
        self.payload = output.getvalue()

    def note(self, post=1, motion='video', extra=False, pending=False):
        note = f'n{post}'
        folder = f'xhs_1_{note}'
        dynamic = f'site:1:{post}'
        self.storage.prepare_folder(folder, 'xhs-1', '2026-01-01')
        images = self.storage.image_folder(folder)
        videos = self.storage.livephoto_folder(folder)
        cover = images / '001__000-image.webp'
        hidden = videos / '.covers' / cover.name
        paths = [('image', cover), (motion, videos / f'001__000-{motion}.mp4')]
        if extra:
            paths.append(('image', images / '002__001-image.webp'))
        with self.db.connect() as conn:
            conn.execute("""insert into site_posts(id,source_id,url,title,slug,created_at,updated_at)
                            values(?,1,?,?,?,'now','now')""", (post, note, note, note))
            conn.execute("""insert into xhs_like_state(source_id,note_id,site_post_id,author_id,note_type,
                            first_seen_at,last_seen_at) values(1,?,?,'user',?,'now','now')""",
                         (note, post, 'video' if motion == 'video' else 'image'))
            if not pending:
                conn.execute("""insert into folders(folder_name,pub_time,top_dynamic_id,source_dynamic_id,
                                has_images,created_at,updated_at) values(?,'now',?,?,1,'now','now')""",
                             (folder, dynamic, dynamic))
            for kind, path in paths:
                pair = int(path.name[:3])
                rel = self.storage.relative_to_storage(path)
                url = f'urn:xhs:1:{note}:{pair - 1}:{kind}'
                conn.execute("""insert into site_assets(post_id,url,media_type,filename,rel_path,status,created_at,updated_at)
                                values(?,?,?,?,?,?,'now','now')""",
                             (post, url, kind, path.name.split('__')[1], None if pending else rel,
                              'pending' if pending else 'ready'))
                if pending:
                    continue
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(self.payload if kind == 'image' else b'movie')
                conn.execute("""insert into assets(folder_name,media_type,pair_index,filename,rel_path,
                                cover_rel_path,created_at,updated_at) values(?,?,?,?,?,?,'now','now')""",
                             (folder, kind, pair, path.name, rel,
                              self.storage.relative_to_storage(cover) if kind != 'image' else None))
        return cover, hidden

    def assert_cover(self, path, extra=False):
        assets = self.db.list_assets_for_folder('xhs_1_n1')
        images = [a for a in assets if a['media_type'] == 'image']
        self.assertEqual(sorted(a['pair_index'] for a in images), [1, 2] if extra else [1])
        self.assertEqual([a['rel_path'] for a in images if a['pair_index'] == 1],
                         [self.storage.relative_to_storage(path)])
        self.assertEqual([a['cover_rel_path'] for a in assets if a['media_type'] == 'video'],
                         [self.storage.relative_to_storage(path)])
        self.assertEqual(path.read_bytes(), self.payload)
        refs = [a['rel_path'] for a in self.db.list_site_assets(1) if a['url'].endswith(':0:image')]
        self.assertEqual(refs, [self.storage.relative_to_storage(path)])

    def test_split_repeat_and_reindex(self):
        old, hidden = self.note(extra=True)
        live, live_hidden = self.note(2, 'livephoto')
        self.db.exclusive_maintenance = True
        try:
            split_modules(self.db, lambda _: None)
            split_content(self.db)
        finally:
            self.db.exclusive_maintenance = False
        for _ in range(2):
            migrate_video_covers(self.db, self.storage)
            self.assertFalse(old.exists())
            self.assert_cover(hidden, extra=True)
            self.assertEqual((old.parent / '002__001-image.webp').read_bytes(), self.payload)
            self.assertEqual(live.read_bytes(), self.payload)
            self.assertFalse(live_hidden.exists())
        MediaIndexer(self.db, self.storage, Mock()).index_folder(
            'xhs_1_n1', 0, 'test', '', 'site:1:1', 'site:1:1', generate_derivatives=False,
            metadata={'source': 'xhs', 'standalone_video': True, 'site_post_id': 1})
        self.assert_cover(hidden, extra=True)

    def test_conflict_keeps_original_and_destination(self):
        old, hidden = self.note()
        hidden.parent.mkdir(parents=True, exist_ok=True)
        hidden.write_bytes(b'other')
        migrate_video_covers(self.db, self.storage)
        self.assertEqual(hidden.read_bytes(), b'other')
        self.assertEqual(old.read_bytes(), self.payload)
        self.assertIn(self.storage.relative_to_storage(old), [a['rel_path'] for a in self.db.list_site_assets(1)])

    @skipIf(os.name == 'nt', 'XhsManager requires fcntl')
    def test_download_and_archive(self):
        from app.services.xhs.manager import XhsManager

        old, hidden = self.note(pending=True)
        worker = Mock()
        indexer = MediaIndexer(self.db, self.storage, Mock())
        indexer.livephotos.normalize_download = Mock()
        manager = XhsManager(self.db, self.storage, indexer, worker)
        post = dict(id=1, note_id='n1', note_type='video', title='test', url='test', pub_date='2026-01-01')
        source = dict(source_id=1, name='test')
        for row in self.db.list_site_assets(1):
            kind = row['media_type']
            mime, payload = ('image/webp', self.payload) if kind == 'image' else ('video/mp4', b'movie')
            worker.response.return_value = nullcontext(SimpleNamespace(
                headers={'Content-Type': mime, 'X-Asset-Sha256': sha256(payload).hexdigest()},
                iter_content=lambda size: [payload]))
            manager._download_asset('session', post, row, SimpleNamespace(ordinal=0, kind=kind),
                                    source, len(payload), None)
        manager._archive(source, post)
        self.assertEqual(manager.validate_archive(1), {'checked': 2, 'failed': 0, 'source_id': 1})
        self.assertFalse(old.exists())
        self.assert_cover(hidden)
