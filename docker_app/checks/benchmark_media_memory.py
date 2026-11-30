"""Reproducible process RSS comparison against the v12.14 media code paths.

Run with PYTHONPATH=docker_app python docker_app/checks/benchmark_media_memory.py
Add --video to compare a three-second 1080p reverse as well. Fixtures are synthetic;
these results do not measure Chromium, the Docker cgroup, or a production NAS.
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path
import resource
import subprocess
import sys
import tempfile
import time

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))


def child(mode, source, target):
    from PIL import Image, ImageOps
    from app.services.thumbnailer import ThumbnailService
    started = time.perf_counter()
    if mode == 'image-old':
        with Image.open(source) as image:
            normalized = ImageOps.exif_transpose(image).convert('RGB')
            width, height = normalized.size
            scale = 368 / min(width, height)
            normalized = normalized.resize((round(width * scale), round(height * scale)), Image.Resampling.LANCZOS)
            normalized.save(target, format='WEBP', quality=50, method=6)
    elif mode == 'image-new':
        ThumbnailService().ensure_image_thumbnail(source, target)
    elif mode == 'video-old':
        subprocess.run(['ffmpeg', '-v', 'error', '-y', '-i', str(source), '-vf', 'reverse', '-af', 'areverse',
                        str(target)], check=True, capture_output=True, timeout=180)
    else:
        ThumbnailService().ensure_reverse_video(source, target)
    print(json.dumps({'mode': mode, 'seconds': round(time.perf_counter() - started, 4),
                      'python_peak_mib': round(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1024, 2),
                      'native_child_peak_mib': round(resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss / 1024, 2)}))


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--video', action='store_true')
    parser.add_argument('--child', choices=('image-old', 'image-new', 'video-old', 'video-new'))
    parser.add_argument('--source', type=Path)
    parser.add_argument('--target', type=Path)
    args = parser.parse_args()
    if args.child:
        child(args.child, args.source, args.target)
        return
    with tempfile.TemporaryDirectory(prefix='rc-media-benchmark-') as directory:
        root = Path(directory)
        source = root / 'source.jpg'
        # Fixture allocation must not become the inherited RSS high-water mark
        # of the benchmark child on Linux fork/exec.
        subprocess.run([sys.executable, '-c',
            "from PIL import Image; import sys; image=Image.new('RGB',(6000,4000),(180,90,60)); image.save(sys.argv[1],quality=95); image.close()",
            str(source)], check=True)
        cases = [('image-old', source, root / 'old.webp'), ('image-new', source, root / 'new.webp')]
        if args.video:
            clip = root / 'source.mp4'
            subprocess.run(['ffmpeg', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=1920x1080:rate=30:duration=3',
                '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=3', '-c:v', 'libx264',
                '-threads', '1', '-c:a', 'aac', str(clip)], check=True)
            cases.extend([('video-old', clip, root / 'old.mp4'), ('video-new', clip, root / 'new.mp4')])
        for mode, input_path, output_path in cases:
            result = subprocess.run([sys.executable, str(Path(__file__).resolve()), '--child', mode,
                '--source', str(input_path), '--target', str(output_path)], check=True, capture_output=True, text=True)
            print(result.stdout.strip(), flush=True)


if __name__ == '__main__':
    main()
