"""Small derived images without retaining full-resolution conversion copies."""
from __future__ import annotations

from contextlib import contextmanager
from pathlib import Path
import tempfile

from PIL import Image, ImageOps


@contextmanager
def thumbnail_image(source: Path, short_edge: int):
    """Yield an oriented RGB thumbnail and the original oriented dimensions.

    JPEG draft decoding reduces pixels before EXIF transpose and RGB copies.
    Other formats still decode their source, but conversions use the resized
    buffer. The existing short-edge policy and aspect ratio are preserved.
    """
    with Image.open(source) as image:
        width, height = image.size
        orientation = image.getexif().get(274, 1)
        dimensions = (height, width) if orientation in (5, 6, 7, 8) else (width, height)
        edge = min(width, height)
        scale = min(1.0, max(1, short_edge) / max(1, edge))
        target = (max(1, round(width * scale)), max(1, round(height * scale)))
        image.draft('RGB', target)
        prepared = image
        resized = None
        normalized = None
        rgb = None
        try:
            if image.mode in {'1', 'P'}:
                prepared = image.convert('RGB')
            resized = prepared.resize(target, Image.Resampling.LANCZOS, reducing_gap=3.0)
            # The orientation is still carried in resized.info / EXIF.
            normalized = ImageOps.exif_transpose(resized)
            rgb = normalized.convert('RGB')
            yield rgb, dimensions
        finally:
            for buffer in (rgb, normalized, resized):
                if buffer is not None:
                    buffer.close()
            if prepared is not image:
                prepared.close()


def save_webp_atomic(image: Image.Image, target: Path, quality: int) -> None:
    target.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=target.parent, prefix=f'.{target.stem}-', suffix='.webp', delete=False) as handle:
        temporary = Path(handle.name)
    try:
        image.save(temporary, format='WEBP', quality=quality, method=6)
        temporary.replace(target)
    finally:
        temporary.unlink(missing_ok=True)
