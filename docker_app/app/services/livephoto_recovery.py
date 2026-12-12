"""Recover original stills and record explicitly confirmed historical pairs."""
from pathlib import Path
import os
import shutil
from uuid import uuid4

from PIL import Image

from app.services.livephoto import IMAGES, VIDEOS, PREFIX, LivePhotoError
from app.services.database_safety import durable_replace
from app.services.utils import loads_json


class LivePhotoRecovery:
    def __init__(self, service, restore_source=None):
        self.service = service
        self.db, self.storage = service.db, service.storage
        self.restore_source = restore_source

    def repair_external_library(self, indexer, cooperate, progress, stats):
        """Explicit, bounded repair. Never infer a pair from proximity or visual similarity."""
        with self.db.connect() as conn:
            managed = list(conn.execute("""select p.* from livephoto_pairs p
                join assets i on i.folder_name=p.folder_name and i.pair_index=p.pair_index
                    and i.media_type='image' and i.rel_path=p.image_path
                join assets v on v.folder_name=p.folder_name and v.pair_index=p.pair_index
                    and v.media_type='livephoto' and v.rel_path=p.video_path
                where p.folder_name glob 'xhs_*' and p.status='ready' and p.transaction_json is null
                and p.image_checksum is not null and p.video_checksum is not null"""))
            ambiguous = list(conn.execute("""select i.folder_name,i.pair_index from assets i
                join assets v on i.folder_name=v.folder_name and v.pair_index=i.pair_index
                where i.media_type='image' and v.media_type='livephoto'
                and v.rel_path like 'data/livephoto/bilibili-%'
                group by i.folder_name,i.pair_index having count(distinct i.id)=2 and count(distinct v.id)=1"""))
        total = len(managed) + len(ambiguous)
        stats.update(checked=0, repaired=0, errors=0, issues=[], completed=False,
                     scan_scope='subset', identifiers_fixed=0, duplicate_covers=0)
        def failed(name, index, error):
            stats['errors'] += 1
            if len(stats['issues']) < 30:
                stats['issues'].append(dict(folder_name=name, pair_index=index, error=str(error)[:300]))

        for name, index in ambiguous:
            cooperate()
            progress(stats['checked'], total, name, stats)
            stats['checked'] += 1
            try:
                folder = self.db.get_folder(name)
                group = next((g for g in self.service.pairs(name) if g['index'] == index), None)
                if not folder or not group or not self.service.collapse_source_copy(name, group):
                    raise LivePhotoError('无法确认是原封面的相同副本，已保留')
                indexer.index_folder(name, folder['pub_ts'], folder['title'], folder['text_prefix'],
                    folder['top_dynamic_id'], folder['source_dynamic_id'],
                    subscription_uid=folder.get('subscription_uid') or '', subscription_name=folder.get('subscription_name'),
                    review_status=folder.get('review_status', 'approved'), review_reason=folder.get('review_reason'),
                    generate_derivatives=False, metadata=loads_json(folder.get('metadata_json'), {}))
                stats['duplicate_covers'] += 1
                stats['repaired'] += 1
            except Exception as exc:
                failed(name, index, exc)

        # Batch the read-only metadata pass. Only managed conflicts go through
        # the normal journaled writer, which re-reads and verifies the pair.
        for offset in range(0, len(managed), 32):
            cooperate()
            batch = managed[offset:offset+32]
            paths = [self.storage.resolve_storage_path(r['image_path']) for r in batch]
            available = [p for p in paths if p and p.is_file()]
            tags = {Path(t['SourceFile']): t for t in self.service.identifier_tags(available)} if available else {}
            for row, path in zip(batch, paths):
                cooperate()
                name, index, cid = row['folder_name'], row['pair_index'], row['content_id']
                progress(stats['checked'], total, f'{name} / {index}', stats)
                stats['checked'] += 1
                try:
                    image = self._path(name, row['image_path'], 'image')
                    video = self._path(name, row['video_path'], 'video')
                    tag = tags.get(path, {})
                    if tag.get('ContentIdentifier') != cid:
                        raise LivePhotoError('原图标识与归档记录不符，未修改')
                    if not tag.get('MediaGroupUUID') or tag['MediaGroupUUID'] == cid:
                        continue
                    if (self.service.checksum(image) != row['image_checksum']
                            or self.service.checksum(video) != row['video_checksum']):
                        raise LivePhotoError('实况文件内容与归档记录不符，未修改')
                    self.service.normalize_pair(name, dict(index=index, images=[image], videos=[video]))
                    stats['identifiers_fixed'] += 1
                    stats['repaired'] += 1
                except Exception as exc:
                    failed(name, index, exc)
        stats.update(completed=True, paired=stats['checked'] - stats['errors'], needs_repair=stats['errors'])
        progress(total, total, '完成', stats)

    def _root(self, folder_name, kind):
        root = self.storage.image_folder(folder_name) if kind == 'image' else self.storage.livephoto_folder(folder_name)
        base = self.storage.config.images_dir if kind == 'image' else self.storage.config.livephoto_dir
        if root.resolve() == base.resolve() or not root.resolve().is_relative_to(base.resolve()):
            raise LivePhotoError('媒体目录无效')
        # A mapped post may be below source/date; retain the original prohibition
        # on following directory links when choosing files for a repair.
        cursor = root
        while cursor != base:
            if cursor.is_symlink() or cursor.is_junction():
                raise LivePhotoError('媒体目录无效')
            if cursor == cursor.parent:
                raise LivePhotoError('媒体目录无效')
            cursor = cursor.parent
        return root

    def _path(self, folder_name, relative, kind):
        path = self.storage.resolve_storage_path(relative)
        root = self._root(folder_name, kind)
        raw = self.storage.config.storage_root / relative if relative else None
        if (not path or raw.is_symlink() or path.resolve().parent != root.resolve()
                or not path.is_file() or path.suffix.lower() not in (IMAGES if kind == 'image' else VIDEOS)):
            raise LivePhotoError('所选文件不存在或不属于此贴文，请重新检查')
        return path

    def _images(self, name):
        root = self._root(name, 'image')
        return sorted(p for p in root.iterdir() if p.is_file() and not p.is_symlink()
                      and not p.name.startswith('.') and p.suffix.lower() in IMAGES) if root.exists() else []

    def _available_images(self, name, group):
        protected = {image for other in self.service.pairs(name)
                     if not self.service.issue_code(other) and other != group for image in other['images']}
        return [p for p in self._images(name) if p not in protected]

    def options(self, targets):
        rows = []
        for name in sorted({t['folder_name'] for t in targets}):
            for group in self.service.pairs(name):
                if not self.service.issue_code(group) or not self._matches(name, group, targets):
                    continue
                def item(path):
                    relative = self.storage.relative_to_storage(path)
                    return {'path': relative, 'name': path.name, 'url': self.storage.storage_url(relative)}
                rows.append({**self.service.target(name, group), 'code': self.service.issue_code(group),
                             'images': [item(p) for p in self._available_images(name, group)],
                             'videos': [item(p) for p in group['videos']]})
        return rows

    @staticmethod
    def _matches(name, group, targets):
        return any(t['folder_name'] == name and t.get('pair_index') == group['index']
                   and (not t.get('video_files') or t['video_files'] == [p.name for p in group['videos']]) for t in targets)

    def validate_choices(self, choices, targets):
        if not isinstance(choices, list) or not 1 <= len(choices) <= 100:
            raise LivePhotoError('请选择 1–100 组配对')
        used = set()
        for choice in choices:
            if not isinstance(choice, dict) or set(choice) != {'folder_name', 'image_path', 'video_path'}:
                raise LivePhotoError('配对选择格式无效')
            name = choice['folder_name']
            image = self._path(name, choice['image_path'], 'image')
            video = self._path(name, choice['video_path'], 'video')
            group = next((g for g in self.service.pairs(name) if video in g['videos']), None)
            if (not group or not self._matches(name, group, targets) or not self.service.issue_code(group)
                    or image not in self._available_images(name, group)):
                raise LivePhotoError('所选配对已变化或图片已有确定配对，请刷新异常列表')
            if image in used or video in used:
                raise LivePhotoError('同一文件不能用于多组配对')
            used.update((image, video))

    def confirm(self, name, image, video):
        # A separate logical index preserves original filenames and other pairs.
        # Keep the assignment even if metadata writing fails so retry can recover.
        mapping = self.service.confirmed_indices(name)
        existing = mapping.get(self.storage.relative_to_storage(video))
        if existing is None:
            indices = [g['index'] or 0 for g in self.service.pairs(name)]
            with self.db.connect() as conn:
                largest = conn.execute('select max(pair_index) from livephoto_pairs where folder_name=?', (name,)).fetchone()[0]
            existing = max([largest or 0, *indices], default=0) + 1
        self.service._save(name, existing, confirmed_pair=1,
                           image_path=self.storage.relative_to_storage(image), video_path=self.storage.relative_to_storage(video))
        self.service.normalize_pair(name, {'index': existing, 'images': [image], 'videos': [video]})

    def manual(self, choices, targets, cooperate=None):
        self.validate_choices(choices, targets)
        changed = set()
        errors = []
        for choice in choices:
            if cooperate:
                cooperate()
            try:
                name = choice['folder_name']
                self.confirm(name, self._path(name, choice['image_path'], 'image'), self._path(name, choice['video_path'], 'video'))
                changed.add(name)
            except LivePhotoError as exc:
                errors.append({'folder_name': choice['folder_name'], 'error': str(exc)[:500]})
        return changed, errors

    def _original(self, name, group, video):
        covers = self._root(name, 'video') / '.source_covers'
        if covers.is_dir() and not covers.is_symlink():
            found = [p for p in covers.iterdir() if p.is_file() and not p.is_symlink()
                     and p.stem == video.stem and p.suffix.lower() in IMAGES]
            if len(found) == 1:
                return found[0]
        # Older interrupted XHS downloads may still have an untouched source.
        match = __import__('re').fullmatch(r'xhs_([0-9]+)_([A-Za-z0-9_-]+)', name)
        if match and group['index'] is not None:
            key = f'urn:xhs:{match[1]}:{match[2]}:{group["index"] - 1}:image'
            with self.db.connect() as conn:
                row = conn.execute("select a.rel_path from site_assets a join xhs_like_state l on l.site_post_id=a.post_id "
                                   "where l.source_id=? and l.note_id=? and a.url=? and a.status='ready'",
                                   (int(match[1]), match[2], key)).fetchone()
            if row and row[0]:
                path = self.storage.resolve_storage_path(row[0])
                cache = self.storage.config.data_dir / 'sites'
                if path.is_file() and not path.is_symlink() and path.resolve().is_relative_to(cache.resolve()):
                    return path
        return self.restore_source(name, video) if self.restore_source else None

    def _certain(self, video, images, original):
        same_name = [p for p in images if PREFIX.sub('', p.stem) == PREFIX.sub('', video.stem)]
        if len(same_name) == 1:
            return same_name[0]
        if original:
            with Image.open(original) as cover:
                pixels, size = cover.convert('RGB').tobytes(), cover.size
            exact = []
            for path in images:
                with Image.open(path) as image:
                    if image.size == size and image.convert('RGB').tobytes() == pixels:
                        exact.append(path)
            if len(exact) == 1:
                return exact[0]
        if images:
            ids = self.service.read_identifiers([video, *images])
            matches = [image for image, value in zip(images, ids[1:]) if ids[0] and value == ids[0]]
            if len(matches) == 1:
                return matches[0]
        return None

    def automatic(self, targets, cooperate=None, progress=None):
        changed, errors = set(), []
        count = 0
        for name in sorted({t['folder_name'] for t in targets}):
            for group in self.service.pairs(name):
                if not self._matches(name, group, targets) or not self.service.issue_code(group):
                    continue
                if cooperate:
                    cooperate()
                if progress:
                    progress(name, group['index'])
                try:
                    # Multiple videos sharing a number need explicit selection.
                    if len(group['videos']) != 1:
                        continue
                    video = self._path(name, self.storage.relative_to_storage(group['videos'][0]), 'video')
                    images = self._available_images(name, group)
                    original = self._original(name, group, video)
                    image = self._certain(video, images, original)
                    if image is None and not group['images'] and original:
                        with Image.open(original) as source:
                            source.verify()
                        root = self._root(name, 'image')
                        root.mkdir(parents=True, exist_ok=True)
                        image = root / f'{video.stem}-original{original.suffix.lower()}'
                        if image.exists():
                            raise LivePhotoError('原图恢复目标已存在，需人工确认')
                        staged = root / f'.livephoto-restore-{uuid4().hex}'
                        try:
                            shutil.copy2(original, staged)
                            durable_replace(staged, image)
                        finally:
                            staged.unlink(missing_ok=True)
                    if image is not None:
                        self.confirm(name, image, video)
                        changed.add(name)
                        count += 1
                except Exception as exc:
                    errors.append({**self.service.target(name, group), 'error': str(exc)[:500]})
        return changed, count, errors
