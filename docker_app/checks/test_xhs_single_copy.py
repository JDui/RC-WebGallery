"""Exercise the XHS migration on disposable, real application databases."""
from hashlib import sha256
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest import TestCase

from app.db import Database
from app.services.content_shards import split_content
from app.services.database_layout import split_modules
from app.services.xhs.archive import migrate_archive


class SingleCopyTests(TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        config = self.root / 'config'
        config.mkdir()
        self.storage = SimpleNamespace(config=SimpleNamespace(storage_root=self.root, config_dir=config))
        self.db = Database(config / 'app.db')
        self.addCleanup(self.db.close)
        self.db.init()
        with self.db.connect() as conn:
            conn.execute("""insert into site_sources(id,name,slug,source_type,entry_url,created_at,updated_at)
                            values(1,'test','test','xhs_likes','test','now','now')""")
            conn.execute("insert into xhs_source_accounts(source_id,owner_key) values(1,'test')")

    def media(self, post, kind='image', paired=False):
        note = f'n{post}'
        folder = f'xhs_1_{note}'
        name = f"000-{kind}." + ('jpg' if kind == 'image' else 'mov')
        old = self.root / 'data/sites/xhs-1/user' / note / name
        new = self.root / ('data/images' if kind == 'image' else 'data/livephoto') / folder / f'001__{name}'
        for path in (old, new):
            path.parent.mkdir(parents=True, exist_ok=True)
        old.write_bytes(b'original')
        new.write_bytes(b'paired' if paired else b'original')
        with self.db.connect() as conn:
            conn.execute("""insert into site_posts(id,source_id,url,title,slug,created_at,updated_at)
                            values(?,1,?,?,?,'now','now')""", (post, note, note, note))
            conn.execute("""insert into xhs_like_state(source_id,note_id,site_post_id,author_id,note_type,
                            first_seen_at,last_seen_at) values(1,?,?,'user','normal','now','now')""", (note, post))
            conn.execute("""insert into site_assets(id,post_id,url,media_type,filename,rel_path,status,created_at,updated_at)
                            values(?,?,?,?,?,?,'ready','now','now')""",
                         (post, post, f'urn:xhs:1:{note}:0:{kind}', kind, name, old.relative_to(self.root).as_posix()))
            conn.execute("""insert into xhs_asset_details(asset_id,sha256,bytes,variant) values(?,?,8,'test')""",
                         (post, sha256(old.read_bytes()).hexdigest()))
            conn.execute("""insert into folders(folder_name,pub_time,top_dynamic_id,source_dynamic_id,created_at,updated_at)
                            values(?,'now',?,?,'now','now')""", (folder, folder, folder))
            rel = new.relative_to(self.root).as_posix()
            conn.execute("""insert into assets(folder_name,media_type,pair_index,filename,rel_path,created_at,updated_at)
                            values(?,?,1,?,?,'now','now')""", (folder, kind, new.name, rel))
            if paired:
                conn.execute("""insert into livephoto_pairs(folder_name,pair_index,content_id,video_path,
                                video_checksum,status,updated_at) values(?,1,?,?,?,'ready','now')""",
                             (folder, note, rel, sha256(new.read_bytes()).hexdigest()))
        return old, new

    def reference(self, post):
        with self.db.connect() as conn:
            return self.root / conn.execute('select rel_path from site_assets where id=?', (post,)).fetchone()[0]

    def test_sharded_images_and_repeat(self):
        images = [self.media(i) for i in (1, 2)]
        self.db.exclusive_maintenance = True
        split_modules(self.db, lambda _: None)
        split_content(self.db)
        self.db.exclusive_maintenance = False
        for _ in range(2):
            migrate_archive(self.db, self.storage)
            for post, (old, new) in enumerate(images, 1):
                self.assertEqual(self.reference(post), new)
                self.assertFalse(old.exists())
                self.assertEqual(new.read_bytes(), b'original')
            self.assertTrue(images[0][1].samefile(images[1][1]))

        self.db.delete_asset(self.db.list_assets_for_folder('xhs_1_n1')[0]['id'])
        with self.db.connect() as conn:
            row = conn.execute('select status,rel_path from site_assets where id=1').fetchone()
            self.assertEqual(tuple(row), ('excluded', None))
        images[0][1].unlink()
        self.assertEqual(self.reference(2), images[1][1])
        self.assertEqual(self.reference(2).read_bytes(), b'original')

    def test_only_verified_rewrites_replace_originals(self):
        old, new = self.media(1, 'livephoto', paired=True)
        unpaired, rewritten = self.media(2, 'livephoto')
        rewritten.write_bytes(b'paired')
        damaged, corrupt = self.media(3, 'livephoto', paired=True)
        corrupt.write_bytes(b'broken')
        migrate_archive(self.db, self.storage)
        self.assertEqual(self.reference(1), new)
        self.assertFalse(old.exists())
        self.assertEqual(new.read_bytes(), b'paired')
        for post, path in ((2, unpaired), (3, damaged)):
            self.assertEqual(self.reference(post), path)
            self.assertEqual(path.read_bytes(), b'original')

    def test_archive_symlink_cannot_authorize_deletion(self):
        old, new = self.media(1)
        new.unlink()
        try:
            new.symlink_to(old)
        except OSError as exc:
            self.skipTest(f'Cannot create symlinks on this host: {exc}')
        migrate_archive(self.db, self.storage)
        self.assertEqual(self.reference(1), old)
        self.assertEqual(old.read_bytes(), b'original')
        self.assertTrue(new.is_symlink())

    def test_download_identical_stills_in_one_note(self):
        from contextlib import nullcontext
        from io import BytesIO
        from unittest.mock import Mock
        import os

        if os.name == 'nt':
            self.skipTest('XhsManager requires fcntl')
        from PIL import Image
        from app.services.storage import StorageService
        from app.services.xhs.manager import XhsManager

        data = self.root / 'data'
        storage = StorageService(SimpleNamespace(storage_root=self.root, data_dir=data))
        storage.db = self.db
        post = dict(id=1, note_id='n1', note_type='image', title='test', url='test', pub_date='2026-01-01')
        source = dict(source_id=1, name='test')
        with self.db.connect() as conn:
            conn.execute("""insert into site_posts(id,source_id,url,title,slug,created_at,updated_at)
                            values(1,1,'test','test','n1','now','now')""")
            conn.execute("""insert into xhs_like_state(source_id,note_id,site_post_id,author_id,note_type,
                            first_seen_at,last_seen_at) values(1,'n1',1,'user','image','now','now')""")
            conn.executemany("""insert into site_assets(id,post_id,url,media_type,filename,created_at,updated_at)
                                values(?,1,?,'image','pending','now','now')""",
                             [(i + 1, f'urn:xhs:1:n1:{i}:image') for i in range(2)])
        output = BytesIO()
        Image.new('RGB', (2, 2)).save(output, 'PNG')
        payload = output.getvalue()
        response = SimpleNamespace(headers={'Content-Type': 'image/png', 'X-Asset-Sha256': sha256(payload).hexdigest()},
                                   iter_content=lambda size: [payload])
        worker, indexer = Mock(), Mock()
        worker.response.return_value = nullcontext(response)
        indexer.livephotos.archive_checksum.return_value = None
        manager = XhsManager(self.db, storage, indexer, worker)
        for i in range(2):
            asset = SimpleNamespace(ordinal=i, kind='image')
            manager._download_asset('session', post, {'id': i + 1}, asset, source, len(payload), None)
        folder = manager._archive(source, post)
        self.assertEqual(manager.validate_archive(1), {'checked': 1, 'failed': 0, 'source_id': 1})
        target = storage.image_folder(folder) / '001__000-image.png'
        self.assertEqual(target.read_bytes(), payload)
        self.assertEqual(list(target.parent.iterdir()), [target])
        self.assertEqual(self.reference(1), target)
        with self.db.connect() as conn:
            row = conn.execute('select status,rel_path from site_assets where id=2').fetchone()
            self.assertEqual(tuple(row), ('duplicate', None))
        self.assertFalse(any((data / 'temp' / 'xhs').iterdir()))
        self.assertFalse((data / 'sites').exists())
