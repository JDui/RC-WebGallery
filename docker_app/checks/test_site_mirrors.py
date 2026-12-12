"""Exercise site image publication and migration on a disposable filesystem."""
import errno
import sqlite3
from types import SimpleNamespace
from unittest.mock import patch

import pytest

from app.services.site_mirrors import migrate_site_mirrors, publish_site_image
from app.services.storage import StorageService


@pytest.fixture
def site(tmp_path):
    data = tmp_path / 'data'
    config = SimpleNamespace(storage_root=tmp_path, data_dir=data,
                             images_dir=data / 'images', config_dir=tmp_path / 'config')
    config.config_dir.mkdir()
    source = data / 'sites/news/42/photo.jpg'
    source.parent.mkdir(parents=True)
    source.write_bytes(b'original')
    conn = sqlite3.connect(':memory:')
    conn.row_factory = sqlite3.Row
    try:
        with conn:
            conn.executescript("""
                create table site_posts(id integer primary key, source_id integer);
                create table site_assets(post_id integer, filename text, rel_path text,
                                         status text, media_type text, url text);
                insert into site_posts values(42, 7);
                insert into site_assets values(42, 'photo.jpg', 'data/sites/news/42/photo.jpg',
                                               'ready', 'image', 'https://example.org/photo.jpg');
            """)
        yield SimpleNamespace(connect=lambda: conn), StorageService(config), source
    finally:
        conn.close()


@pytest.mark.parametrize('prefix', ['', 'bilibili-site-7/2026-12-12'])
def test_migration_links_identical_images_and_is_repeatable(site, prefix):
    db, storage, source = site
    target = storage.config.images_dir / prefix / 'site_7_42_news/001__photo.jpg'
    target.parent.mkdir(parents=True)
    target.write_bytes(source.read_bytes())
    assert not target.samefile(source)
    migrate_site_mirrors(db, storage)
    assert target.samefile(source)
    migrate_site_mirrors(db, storage)
    assert target.samefile(source)
    assert source.read_bytes() == b'original'


def test_migration_preserves_same_size_different_content(site):
    db, storage, source = site
    target = storage.config.images_dir / 'site_7_42_news/001__photo.jpg'
    target.parent.mkdir(parents=True)
    target.write_bytes(b'Original')
    migrate_site_mirrors(db, storage)
    assert target.read_bytes() == b'Original'
    assert source.read_bytes() == b'original'


def test_interrupted_migration_keeps_original_and_can_retry(site):
    db, storage, source = site
    target = storage.config.images_dir / 'site_7_42_news/001__photo.jpg'
    target.parent.mkdir(parents=True)
    target.write_bytes(source.read_bytes())
    with patch('os.link', side_effect=OSError(errno.EXDEV, 'cross-device link')):
        migrate_site_mirrors(db, storage)
    assert target.read_bytes() == source.read_bytes()
    assert not target.samefile(source)
    migrate_site_mirrors(db, storage)
    assert target.samefile(source)


def test_migration_preserves_symlink(site):
    db, storage, source = site
    target = storage.config.images_dir / 'site_7_42_news/001__photo.jpg'
    target.parent.mkdir(parents=True)
    other = source.with_name('other.jpg')
    other.write_bytes(source.read_bytes())
    try:
        target.symlink_to(other)
    except OSError as exc:
        pytest.skip(f'Symlink creation unavailable: {exc}')
    migrate_site_mirrors(db, storage)
    assert target.is_symlink() and target.samefile(other)
    assert not source.samefile(other)


def test_publish_links_or_copies_across_devices(tmp_path):
    source = tmp_path / 'photo.jpg'
    source.write_bytes(b'original')
    linked = tmp_path / 'linked.jpg'
    publish_site_image(source, linked)
    assert linked.samefile(source)
    copied = tmp_path / 'copied.jpg'
    with patch('os.link', side_effect=OSError(errno.EXDEV, 'cross-device link')):
        publish_site_image(source, copied)
    assert not copied.samefile(source)
    assert copied.read_bytes() == source.read_bytes()
