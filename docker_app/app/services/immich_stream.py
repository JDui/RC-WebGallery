"""Bounded lifetime for the two unpaged Immich group endpoints."""
from __future__ import annotations

import codecs
from contextlib import contextmanager
import json
import os
from pathlib import Path
import subprocess
import tempfile


_WORKER = Path("/opt/zzs/bin/immich-stream")
_FIELDS = ("id", "libraryId", "visibility", "originalPath", "type", "isTrashed",
           "isOffline", "isEdited", "isArchived", "livePhotoVideoId", "isFavorite")
_MAX_RESPONSE = 1024 * 1024 * 1024
_MAX_GROUP = 16 * 1024 * 1024


def _chunks(response, stop):
    size = 0
    for chunk in response.iter_content(65536):
        if stop.is_set():
            raise InterruptedError("stopping")
        size += len(chunk)
        if size > _MAX_RESPONSE:
            raise ValueError("Immich group response exceeds byte budget")
        if chunk:
            yield chunk


def _native(worker, chunks, output):
    # Only the response body crosses stdin. No credentials in the child environment.
    with subprocess.Popen([str(worker)], stdin=subprocess.PIPE, stdout=output,
                          stderr=subprocess.DEVNULL, env={k: os.environ[k] for k in
                          ("SystemRoot", "WINDIR") if k in os.environ}) as child:
        try:
            with child.stdin:
                for chunk in chunks:
                    child.stdin.write(chunk)
            if child.wait(timeout=30):
                raise ValueError("invalid Immich group stream")
        finally:
            if child.poll() is None:
                child.kill()


def _python(chunks, output):
    """For source installs without the Rust worker. Decode one complete object at a time."""
    decoder = json.JSONDecoder()
    utf8 = codecs.getincrementaldecoder("utf-8")()
    state = "start"
    buf = ""
    for chunk in chunks:
        buf += utf8.decode(chunk)
        while buf:
            buf = buf.lstrip(" \r\n\t")
            if not buf:
                break
            token = buf[0]
            if state == "start" and token == "[":
                state = "first"
            elif state in ("first", "after") and token == "]":
                state = "done"
            elif state == "after" and token == ",":
                state = "next"
            elif state in ("first", "next") and token == "{":
                try:
                    group, end = decoder.raw_decode(buf)
                except json.JSONDecodeError:
                    if len(buf) > _MAX_GROUP:
                        raise ValueError("Immich group exceeds byte budget") from None
                    break
                if end > _MAX_GROUP or not isinstance(group.get("assets"), list):
                    raise ValueError("invalid Immich group")
                assets = group["assets"]
                for i, asset in enumerate(assets):
                    if not isinstance(asset.get("id"), str) or not asset["id"]:
                        raise ValueError("invalid Immich asset id")
                    assets[i] = {k: asset[k] for k in _FIELDS if k in asset}
                output.write(json.dumps({"assets": assets}, ensure_ascii=False).encode() + b"\n")
                state = "after"
                buf = buf[end:]
                continue
            else:
                raise ValueError("invalid Immich group stream")
            buf = buf[1:]
    utf8.decode(b"", final=True)
    if state != "done":
        raise ValueError("incomplete Immich group stream")


@contextmanager
def group_stream(client, url, stop):
    # Validate the entire response before any reconciliation. The private, unlinked
    # file avoids holding either library-sized list (or the HTTP body) on the heap.
    with tempfile.TemporaryFile() as compact:
        with client.get(url, stream=True, timeout=(5, 60), allow_redirects=False) as response:
            if response.status_code != 200:
                raise RuntimeError(f"Immich groups HTTP {response.status_code}")
            chunks = _chunks(response, stop)
            if _WORKER.is_file():
                _native(_WORKER, chunks, compact)
            else:
                _python(chunks, compact)
        compact.seek(0)
        yield (json.loads(line) for line in compact)

