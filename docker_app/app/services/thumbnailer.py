from __future__ import annotations

import shutil
from pathlib import Path
import tempfile

from PIL import Image

from app.services.image_processing import save_webp_atomic, thumbnail_image
from app.services.media_process import reverse_video_to_file, run_media
from app.services.utils import ensure_parent

try:
    from imageio_ffmpeg import get_ffmpeg_exe as bundled_ffmpeg_exe
except ImportError:  # pragma: no cover - optional runtime fallback
    bundled_ffmpeg_exe = None


class ThumbnailService:
    def __init__(
        self,
        thumb_size: tuple[int, int] = (368, 368),
        small_thumb_size: tuple[int, int] = (368, 368),
        tiny_thumb_size: tuple[int, int] = (32, 32),
        thumb_quality: int = 50,
        small_thumb_quality: int = 50,
        tiny_thumb_quality: int = 28,
    ) -> None:
        self.thumb_size = thumb_size
        self.small_thumb_size = small_thumb_size
        self.tiny_thumb_size = tiny_thumb_size
        self.thumb_quality = thumb_quality
        self.small_thumb_quality = small_thumb_quality
        self.tiny_thumb_quality = tiny_thumb_quality
        self.cooperate = None

    def apply_settings(self, settings: dict) -> None:
        self.small_thumb_size = self._edge_size(settings.get("small_thumb_edge"), 368)
        self.small_thumb_quality = self._quality(settings.get("small_thumb_quality"), 50)
        self.thumb_size = self.small_thumb_size
        self.thumb_quality = self.small_thumb_quality

    def sidecar_options(self) -> dict[str, int]:
        return {
            "thumb_edge": min(self.thumb_size),
            "thumb_quality": self.thumb_quality,
            "small_edge": min(self.small_thumb_size),
            "small_quality": self.small_thumb_quality,
        }

    def _edge_size(self, value: object, fallback: int) -> tuple[int, int]:
        try:
            edge = int(value)
        except (TypeError, ValueError):
            edge = fallback
        edge = max(16, min(2048, edge))
        return (edge, edge)

    def _quality(self, value: object, fallback: int) -> int:
        try:
            quality = int(value)
        except (TypeError, ValueError):
            quality = fallback
        return max(1, min(100, quality))

    def _resolve_ffmpeg(self) -> str | None:
        ffmpeg = shutil.which("ffmpeg")
        if ffmpeg:
            return ffmpeg
        if bundled_ffmpeg_exe is None:
            return None
        try:
            return bundled_ffmpeg_exe()
        except RuntimeError:
            return None

    def ensure_image_thumbnail(
        self,
        source: Path,
        target: Path,
        size: tuple[int, int] | None = None,
        quality: int | None = None,
    ) -> bool:
        target_size = size or self.thumb_size
        if target.exists() and target.stat().st_mtime >= source.stat().st_mtime and self._thumbnail_matches(target, source, target_size):
            return False
        ensure_parent(target)
        with thumbnail_image(source, min(target_size)) as (normalized, _):
            save_webp_atomic(normalized, target, self._quality(quality, self.thumb_quality))
        return True

    def ensure_small_image_thumbnail(self, source: Path, target: Path) -> bool:
        return self.ensure_image_thumbnail(source, target, size=self.small_thumb_size, quality=self.small_thumb_quality)

    def ensure_tiny_image_thumbnail(self, source: Path, target: Path) -> bool:
        """仅用于订阅与站点头像背景，图库媒体不生成此级别。"""
        try:
            return self.ensure_image_thumbnail(source, target, size=self.tiny_thumb_size, quality=self.tiny_thumb_quality)
        except Exception:
            return False

    def _thumbnail_matches(self, target: Path, source: Path, size: tuple[int, int]) -> bool:
        try:
            with Image.open(target) as image:
                width, height = image.size
            with Image.open(source) as image:
                source_width, source_height = image.size
        except Exception:
            return False
        expected_short_edge = min(min(source_width, source_height), min(size))
        return min(width, height) == expected_short_edge

    def _resize_to_short_edge(self, image: Image.Image, short_edge: int) -> Image.Image:
        width, height = image.size
        current_short_edge = min(width, height)
        if current_short_edge <= 0 or current_short_edge <= short_edge:
            return image
        scale = short_edge / current_short_edge
        target_size = (max(1, round(width * scale)), max(1, round(height * scale)))
        return image.resize(target_size, Image.Resampling.LANCZOS)

    def ensure_video_cover(self, source: Path, cover_target: Path) -> bool:
        if cover_target.exists() and cover_target.stat().st_mtime >= source.stat().st_mtime:
            return False
        ensure_parent(cover_target)
        ffmpeg = self._resolve_ffmpeg()
        if not ffmpeg:
            return False
        with tempfile.NamedTemporaryFile(dir=cover_target.parent, prefix='.cover-',
                                         suffix=cover_target.suffix, delete=False) as handle:
            temporary = Path(handle.name)
        try:
            # Scale before the thumbnail filter's frame batch, and bound its
            # long side for portrait/ultrawide clips as well as landscape ones.
            run_media([ffmpeg, '-nostdin', '-hide_banner', '-loglevel', 'error', '-y',
                '-threads', '1', '-filter_threads', '1', '-i', str(source), '-an',
                '-vf', "scale='min(960,iw)':'min(960,ih)':force_original_aspect_ratio=decrease,thumbnail=30",
                '-frames:v', '1', '-threads', '1', str(temporary)], timeout=90, work_dir=cover_target.parent,
                cooperate=self.cooperate)
            if temporary.stat().st_size:
                temporary.replace(cover_target)
        finally:
            temporary.unlink(missing_ok=True)
        return cover_target.exists()

    def ensure_reverse_video(self, source: Path, reverse_target: Path) -> bool:
        if reverse_target.exists() and reverse_target.stat().st_mtime >= source.stat().st_mtime:
            return False
        ensure_parent(reverse_target)
        ffmpeg = self._resolve_ffmpeg()
        if not ffmpeg:
            return False
        with tempfile.NamedTemporaryFile(dir=reverse_target.parent, prefix='.reverse-output-',
                                         suffix=reverse_target.suffix, delete=False) as handle:
            temporary = Path(handle.name)
        try:
            reverse_video_to_file(ffmpeg, source, temporary, cooperate=self.cooperate)
            if temporary.stat().st_size:
                temporary.replace(reverse_target)
        finally:
            temporary.unlink(missing_ok=True)
        return reverse_target.exists()
