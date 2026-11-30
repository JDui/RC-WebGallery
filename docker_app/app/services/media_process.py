"""Bounded subprocess output and disk-backed media derivation."""
from __future__ import annotations

from collections import deque
import csv
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import tempfile
import threading
import time
from typing import Callable


class MediaProcessError(RuntimeError):
    pass


REVERSE_FRAME_BUDGET = 64 * 1024 * 1024


def run_media(command: list[str], *, timeout: float, work_dir: Path | None = None,
              cooperate: Callable[[], None] | None = None, stdout=None) -> None:
    """Drain stderr into a small ring; kill and reap the whole job on failure."""
    if cooperate is not None:
        cooperate()
    tail = deque(maxlen=8)
    process = subprocess.Popen(command, stdin=subprocess.DEVNULL,
                               stdout=subprocess.DEVNULL if stdout is None else stdout,
                               stderr=subprocess.PIPE, start_new_session=os.name == 'posix')

    def drain():
        assert process.stderr is not None
        try:
            while chunk := process.stderr.read(1024):
                tail.append(chunk)
        finally:
            process.stderr.close()

    reader = threading.Thread(target=drain, name='media-stderr', daemon=True)
    reader_started = False
    deadline = time.monotonic() + timeout
    try:
        reader.start()
        reader_started = True
        while process.poll() is None:
            if cooperate is not None:
                cooperate()
            if time.monotonic() >= deadline:
                raise MediaProcessError('媒体处理超时，原始文件未更改')
            if work_dir is not None and shutil.disk_usage(work_dir).free < 256 * 1024 * 1024:
                raise MediaProcessError('媒体处理临时空间不足，原始文件未更改')
            try:
                process.wait(timeout=0.2)
            except subprocess.TimeoutExpired:
                pass
        if process.returncode:
            reader.join(timeout=1)
            detail = b''.join(tail).decode('utf-8', errors='replace')[-2048:].strip()
            raise MediaProcessError(f'媒体处理失败（{process.returncode}）：{detail}')
        if cooperate is not None:
            cooperate()
    finally:
        if process.poll() is None:
            if os.name == 'posix':
                try:
                    os.killpg(process.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
            else:
                process.kill()
            process.wait()
        if reader_started:
            reader.join(timeout=2)
        elif process.stderr is not None:
            process.stderr.close()


def _probe_json(source: Path, entries: str, *options: str,
                cooperate: Callable[[], None] | None = None, timeout: float = 30.0) -> dict:
    ffprobe = shutil.which('ffprobe')
    if not ffprobe:
        raise MediaProcessError('缺少 ffprobe，无法安全生成倒放媒体')
    # This selects a fixed set of fields; frame/packet payloads are never read.
    with tempfile.TemporaryFile() as output:
        run_media([ffprobe, '-v', 'error', '-show_entries',
            entries, *options, '-of', 'json', str(source)], stdout=output,
            timeout=min(30.0, timeout), cooperate=cooperate)
        if output.tell() > 64 * 1024:
            raise MediaProcessError('媒体流元数据超过限制')
        output.seek(0)
        return json.load(output)


def probe_media(source: Path, *, cooperate: Callable[[], None] | None = None,
                timeout: float = 30.0) -> dict:
    return _probe_json(source,
        'stream=codec_type,width,height,channels,sample_rate,channel_layout:format=duration',
        cooperate=cooperate, timeout=timeout)


def _reverse_timestamps(segment: Path, duration: float, maximum_frames: int, *,
                        cooperate: Callable[[], None] | None = None, timeout: float = 30.0):
    payload = _probe_json(segment, 'frame=best_effort_timestamp_time', '-select_streams', 'v:0',
                          cooperate=cooperate, timeout=timeout)
    frames = [float(frame['best_effort_timestamp_time']) for frame in payload.get('frames', [])]
    if not frames or len(frames) > maximum_frames:
        raise MediaProcessError('倒放视频分段超出帧预算')
    origin = frames[0]
    frames = [value - origin for value in frames]
    durations = [right - left for left, right in zip(frames, frames[1:])] + [duration - frames[-1]]
    if any(value <= 0 for value in durations):
        raise MediaProcessError('视频帧时间戳无效')
    reversed_times = [0.0]
    for value in reversed(durations[1:]):
        reversed_times.append(reversed_times[-1] + value)
    # At most 64 entries: the filter expression never grows with clip length.
    expression = f'{reversed_times[-1]:.9f}'
    for index in range(len(reversed_times) - 2, -1, -1):
        expression = f'if(eq(N,{index}),{reversed_times[index]:.9f},{expression})'
    return f"reverse,setpts='{expression}/TB'", durations[0], len(frames)


def _reverse_pcm(source: Path, target: Path, channels: int, *, deadline: float | None = None,
                 cooperate: Callable[[], None] | None = None) -> None:
    frame_bytes = channels * 4  # pcm_s32le; channels in a sample stay together.
    block_bytes = max(frame_bytes, (1024 * 1024 // frame_bytes) * frame_bytes)
    remaining = source.stat().st_size
    if remaining % frame_bytes:
        raise MediaProcessError('音频样本不完整')
    with source.open('rb') as reader, target.open('wb') as writer:
        while remaining:
            if cooperate is not None:
                cooperate()
            if deadline is not None and time.monotonic() >= deadline:
                raise MediaProcessError('音频倒放处理超时，原始文件未更改')
            if shutil.disk_usage(target.parent).free < 256 * 1024 * 1024:
                raise MediaProcessError('音频倒放临时空间不足，原始文件未更改')
            count = min(block_bytes, remaining)
            remaining -= count
            reader.seek(remaining)
            block = reader.read(count)
            if len(block) != count:
                raise MediaProcessError('音频样本读取失败')
            reversed_block = bytearray(count)
            for offset in range(0, count, frame_bytes):
                reversed_block[offset:offset + frame_bytes] = block[count - offset - frame_bytes:count - offset]
            writer.write(reversed_block)


def reverse_video_to_file(ffmpeg: str, source: Path, target: Path, *, timeout: float = 900.0,
                           cooperate: Callable[[], None] | None = None) -> None:
    """Reverse all frames without keeping a full decoded clip in memory.

    FFV1 preserves source pixels between steps. GOP-based segmentation limits
    frames in each reverse filter even for high or variable frame rates. PCM
    sample frames are reversed on disk independently of video segment timing.
    Only the final output uses the container's normal lossy encoder.
    """
    started = time.monotonic()

    def remaining_seconds():
        remaining = timeout - (time.monotonic() - started)
        if remaining <= 0:
            raise MediaProcessError('倒放媒体处理超时，原始文件未更改')
        return remaining

    metadata = probe_media(source, cooperate=cooperate, timeout=remaining_seconds())
    video = next((stream for stream in metadata.get('streams', []) if stream.get('codec_type') == 'video'), None)
    audio = next((stream for stream in metadata.get('streams', []) if stream.get('codec_type') == 'audio'), None)
    if not video or not video.get('width') or not video.get('height'):
        raise MediaProcessError('视频流尺寸无效')
    frame_bytes = int(video['width']) * int(video['height']) * 8
    frames_per_segment = max(1, min(64, REVERSE_FRAME_BUDGET // frame_bytes))
    base = [ffmpeg, '-nostdin', '-hide_banner', '-loglevel', 'error', '-y', '-threads', '1',
            '-filter_threads', '1', '-filter_complex_threads', '1']
    with tempfile.TemporaryDirectory(dir=target.parent, prefix='.reverse-') as directory:
        work = Path(directory)

        def run(args):
            run_media(base + args, timeout=remaining_seconds(), work_dir=work, cooperate=cooperate)

        raw_audio = work / 'audio.raw'
        split_args = ['-i', str(source), '-map', '0:v:0', '-an', '-c:v', 'ffv1',
            '-threads', '1', '-g', str(frames_per_segment), '-fps_mode', 'passthrough',
            '-f', 'segment', '-segment_time', '0.000001', '-reset_timestamps', '1',
            '-segment_list_type', 'csv', '-segment_list', str(work / 'segments.csv'),
            str(work / 'forward-%08d.mkv')]
        if audio:
            split_args += ['-map', '0:a:0', '-vn', '-c:a', 'pcm_s32le', '-f', 's32le', str(raw_audio)]
        run(split_args)
        segments = sorted(work.glob('forward-*.mkv'))
        if not segments:
            raise MediaProcessError('视频没有可倒放的帧')
        with (work / 'segments.csv').open(newline='') as listing:
            boundaries = [(Path(name).name, float(start), float(end)) for name, start, end in csv.reader(listing)]
        # The gap before the following frame belongs to the current segment.
        # Using end-start loses those gaps for variable-frame-rate sources.
        durations = {name: (boundaries[index + 1][1] if index + 1 < len(boundaries) else end) - start
                     for index, (name, start, end) in enumerate(boundaries)}
        total_duration = sum(durations.values())
        last_frame_duration = 0.0
        manifest = work / 'reverse.ffconcat'
        with manifest.open('w', encoding='utf-8') as listing:
            listing.write('ffconcat version 1.0\n')
            for index, segment in enumerate(reversed(segments)):
                reversed_segment = work / f'reversed-{index:08d}.mkv'
                filters, last_frame_duration, frame_count = _reverse_timestamps(
                    segment, durations[segment.name], frames_per_segment,
                    cooperate=cooperate, timeout=remaining_seconds())
                run(['-i', str(segment), '-an', '-vf', filters, '-enc_time_base', '1:1000',
                     '-c:v', 'ffv1', '-threads', '1', '-g', '1', '-fps_mode', 'passthrough',
                     '-bsf:v', f"setts=pts=PTS:dts=DTS:duration='if(eq(N,{frame_count - 1}),{last_frame_duration:.9f}/TB,DURATION)'",
                     str(reversed_segment)])
                segment.unlink()
                listing.write(f"file '{reversed_segment.name}'\n")
                # A short FFV1/MKV segment can omit its final frame duration.
                # Use the split boundary, otherwise concat overlaps timestamps
                # and a later encoder may drop the boundary frames.
                listing.write(f"duration {durations[segment.name]:.9f}\n")
        output_args = ['-f', 'concat', '-safe', '0', '-i', str(manifest)]
        if audio:
            reversed_audio = work / 'audio-reversed.raw'
            channels = int(audio['channels'])
            _reverse_pcm(raw_audio, reversed_audio, channels, deadline=started + timeout, cooperate=cooperate)
            raw_audio.unlink()
            output_args += ['-f', 's32le', '-ar', str(audio['sample_rate']), '-ac', str(channels)]
            if audio.get('channel_layout'):
                output_args += ['-channel_layout', audio['channel_layout']]
            output_args += ['-i', str(reversed_audio)]
        output_args += ['-map', '0:v:0']
        if audio:
            output_args += ['-map', '1:a:0']
        if target.suffix.lower() in {'.mp4', '.mov', '.m4v'}:
            # Preserve the normal x264 CRF and source dimensions while avoiding
            # its default 40-frame rate-control lookahead on the NAS.
            output_args += ['-c:v', 'libx264', '-crf', '23', '-x264-params',
                            'rc-lookahead=8:sync-lookahead=0']
        last_pts = total_duration - last_frame_duration
        output_args += ['-threads', '1', '-enc_time_base', '1:1000', '-fps_mode', 'passthrough',
                        '-bsf:v', f"setts=pts=PTS:dts=DTS:duration='if(gte(PTS*TB,{last_pts - 0.0005:.9f}),{last_frame_duration:.9f}/TB,DURATION)'",
                        str(target)]
        run(output_args)
