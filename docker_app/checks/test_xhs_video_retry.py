"""Offline regressions for XHS binary video validation and download retries."""
import subprocess
from datetime import datetime, timedelta
from io import BytesIO
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase
from unittest.mock import Mock, patch

from app.db import Database
from app.services.utils import TIMEZONE
from app.services.xhs.manager import XhsManager
from xhs_worker import media


class BinaryVideoTests(TestCase):
    @classmethod
    def setUpClass(cls):
        temp = TemporaryDirectory()
        cls.addClassCleanup(temp.cleanup)
        root = Path(temp.name)
        inputs = {
            'video': ['-i', 'color=blue:size=32x24:rate=10', '-t', '0.3', '-c:v', 'mpeg4'],
            'audio': ['-i', 'anullsrc', '-t', '0.3', '-c:a', 'aac'],
        }
        for name, args in inputs.items():
            path = root / f'{name}.mp4'
            subprocess.run(['ffmpeg', '-nostdin', '-v', 'error', '-f', 'lavfi', *args, str(path)],
                           check=True, capture_output=True, timeout=15)
            setattr(cls, name, path.read_bytes())

    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.target = self.root / 'download.mp4'

    def download(self, payload, content_type, kind):
        body = BytesIO(payload)
        headers = {'Content-Length': str(len(payload)), 'Content-Type': content_type}
        response = Mock(status=200, read=body.read, getheader=headers.get, close=body.close)
        connection = Mock()
        connection.getresponse.return_value = response
        with patch.object(media, 'public_target', return_value=('example.xhscdn.com', ['192.0.2.1'])), \
                patch.object(media, 'PinnedConnection', return_value=connection):
            return media.download_public_media('https://example.xhscdn.com/file', self.target,
                                               expected_kind=kind)

    def test_binary_video_and_live_photo(self):
        for content_type in ('application/octet-stream', 'binary/octet-stream'):
            for kind in ('video', 'livephoto'):
                with self.subTest(content_type=content_type, kind=kind):
                    result = self.download(self.video, content_type, kind)
                    self.assertEqual(result['mime'], 'video/mp4')
                    self.assertEqual((result['width'], result['height']), (32, 24))
                    self.assertEqual(self.target.read_bytes(), self.video)
                    self.assertEqual(list(self.root.iterdir()), [self.target])
                    self.target.unlink()

    def test_rejects_other_content_and_cleans_staging_files(self):
        mdat = self.video.index(b'mdat')
        box_end = mdat - 4 + int.from_bytes(self.video[mdat - 4:mdat], 'big')
        # Leave the container and stream metadata intact but destroy the encoded frames.
        damaged = self.video[:mdat + 4] + bytes(box_end - mdat - 4) + self.video[box_end:]
        for name, kind, payload in (
            ('html', 'video', b'<html>ftyp fake player</html>'),
            ('first_box_is_not_ftyp', 'video', b'\x00\x00\x00\x08free' + self.video),
            ('audio_without_video', 'video', self.audio),
            ('undecodable_video', 'video', damaged),
            ('image_request', 'image', self.video),
        ):
            with self.subTest(name=name):
                with self.assertRaises(media.MediaRejected):
                    self.download(payload, 'application/octet-stream', kind)
                self.assertEqual(list(self.root.iterdir()), [])


class PendingPostTests(TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        db = Database(Path(temp.name) / 'app.db')
        self.addCleanup(db.close)
        db.init()
        self.manager = XhsManager(db, None, None, worker=Mock())
        now = datetime.now(TIMEZONE)
        with db.connect() as conn:
            for source_id in (1, 2):
                name = f'source-{source_id}'
                conn.execute('''insert into site_sources(id,name,slug,source_type,entry_url,created_at,updated_at)
                                values(?,?,?,'xhs_likes',?,'now','now')''', (source_id, name, name, name))
                conn.execute('insert into xhs_source_accounts(source_id,owner_key) values(?,?)', (source_id, name))
            for post_id, source_id, status, scan_id, age_hours in (
                (1, 1, 'pending', 'current', 0),
                (2, 1, 'pending', 'previous', 48),
                (3, 1, 'failed', 'current', 23),
                (4, 1, 'failed', 'current', 25),
                (5, 1, 'partial', 'current', 23),
                (6, 1, 'partial', 'current', 25),
                (7, 1, 'failed', 'previous', 25),
                (8, 1, 'ready', 'current', 25),
                (9, 1, 'blocked', 'current', 25),
                (10, 1, 'approved', 'current', 0),
                (11, 2, 'pending', 'current', 0),
                (12, 1, 'pending', 'current', 0),
            ):
                note = f'note-{post_id}'
                updated = (now - timedelta(hours=age_hours)).isoformat(timespec='seconds')
                conn.execute('''insert into site_posts(id,source_id,url,title,slug,created_at,updated_at)
                                values(?,?,?,?,?,'now','now')''', (post_id, source_id, note, note, note))
                conn.execute('''insert into xhs_like_state(source_id,note_id,site_post_id,author_id,note_type,
                                first_seen_at,last_seen_at) values(?,?,?,'author','video','now','now')''',
                             (source_id, note, post_id))
                conn.execute('''insert into xhs_note_downloads(post_id,status,last_scan_id,updated_at)
                                values(?,?,?,?)''', (post_id, status, scan_id, updated))

    def post_ids(self, scan_id):
        return [row['id'] for row in self.manager._pending_posts(1, 11, scan_id=scan_id, batch_size=2)]

    def test_scan_limits_retries_to_seen_and_cooled_down_posts(self):
        self.assertEqual(self.post_ids('current'), [1, 4, 6, 10])

    def test_manual_retry_skips_blocked_and_ready_posts(self):
        self.assertEqual(self.post_ids(None), [1, 2, 3, 4, 5, 6, 7, 10])
