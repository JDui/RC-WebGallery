import asyncio
import gzip

import pytest
from starlette.responses import Response

from app.services.http_compression import GalleryCompressionMiddleware


@pytest.mark.parametrize("path", ["/storage/image/cover.webp", "/api/gallery/immich/42",
                                  "/storage/video/1.mp4", "/api/gallery/items"])
def test_gallery_compression(path):
    data = b"x" * 4096
    partial = path.endswith(".mp4")
    headers = {"Content-Range": "bytes 4096-8191/16384"} if partial else {}
    app = GalleryCompressionMiddleware(Response(data, 206 if partial else 200, headers))
    messages = []

    async def send(message):
        messages.append(message)

    scope = {"type": "http", "path": "/gallery" + path, "root_path": "/gallery",
             "headers": [(b"accept-encoding", b"gzip")]}
    asyncio.run(app(scope, None, send))
    start, body = messages
    result = dict(start["headers"])
    if path == "/api/gallery/items":
        assert result[b"content-encoding"] == b"gzip"
        assert gzip.decompress(body["body"]) == data
    else:
        assert b"content-encoding" not in result
        assert int(result[b"content-length"]) == len(data)
        assert body["body"] == data
    if partial:
        assert start["status"] == 206
        assert result[b"content-range"] == b"bytes 4096-8191/16384"
