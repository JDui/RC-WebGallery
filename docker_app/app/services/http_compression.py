"""Keep media transfers off the event loop's gzip path."""

from starlette.middleware.gzip import GZipMiddleware
from starlette.types import ASGIApp, Receive, Scope, Send


class GalleryCompressionMiddleware:
    def __init__(self, app: ASGIApp) -> None:
        self.app = app
        self.compressed = GZipMiddleware(app, minimum_size=1024, compresslevel=5)

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        # Images and video already have their own codecs. Also preserve the
        # byte offsets and content length of range responses during seeks.
        path = scope.get("path", "").removeprefix(scope.get("root_path", "").rstrip("/"))
        if path.startswith(("/storage/", "/api/gallery/immich/")):
            await self.app(scope, receive, send)
        else:
            await self.compressed(scope, receive, send)
