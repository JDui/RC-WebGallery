"""Project Immich Smart Search results onto the gallery's own visible media."""
from __future__ import annotations

from collections import defaultdict
from pathlib import PurePosixPath
import re
import threading
from time import monotonic

from app.services.immich_settings import ImmichError, session
from app.services.utils import dumps_json


class ImmichSmartSearch:
    # Vector search has a long tail. Use a bounded ranked set before local
    # grouping, filtering and pagination, never walk the whole external library.
    LIMIT = 500
    TTL = 90

    def __init__(self, cache):
        self.cache = cache
        self._results = {}
        self._lock = threading.Lock()
        self._slots = threading.BoundedSemaphore(3)

    def clear(self):
        with self._lock:
            self._results.clear()

    def lookup(self, query):
        cache = self.cache
        db = cache.storage.db
        profile = cache.connection.current
        key = cache.connection.read_key()
        if profile is not cache.connection.current:
            raise ImmichError("Immich 连接已变更，请重试")
        # Invalidate on credential rotation, local reindex or recycle changes.
        token = (profile["api"], profile["library"], profile["root"], key, query,
                 db.duplicate_content_revision())
        with self._lock:
            cached = self._results.get(token)
            if cached and cached[0] > monotonic():
                return cached[1]

        if not self._slots.acquire(timeout=0.25):
            raise ImmichError("Immich 智能搜索繁忙")
        try:
            paths, limited = self._request(profile, key, query)
            hits = self._local_pairs(paths)
        finally:
            self._slots.release()
        with self._lock:
            if profile is not cache.connection.current:
                raise ImmichError("Immich 连接已变更，请重试")
            now = monotonic()
            self._results = {k: v for k, v in self._results.items() if v[0] > now}
            if len(self._results) >= 16:
                self._results.pop(next(iter(self._results)))
            self._results[token] = (now + self.TTL, (hits, limited))
        return hits, limited

    def _request(self, profile, key, query):
        body = {"query": query, "libraryId": profile["library"], "page": 1,
                "size": self.LIMIT, "withExif": False}
        # NLLB uses the language hint when encoding the query.
        if re.search(r"[\u3040-\u30ff]", query):
            body["language"] = "ja"
        elif re.search(r"[\u3400-\u9fff]", query):
            body["language"] = "zh-CN"
        elif query.isascii():
            body["language"] = "en"
        with session(key) as client, client.post(
            profile["api"] + "/search/smart", json=body, timeout=(3, 15), allow_redirects=False,
        ) as response:
            if response.status_code in (401, 403):
                raise ImmichError("请检查 Immich 密钥和 asset.read 权限")
            if response.status_code == 400:
                raise ImmichError("请检查 Immich 智能搜索设置和外部库")
            if response.status_code != 200:
                raise ImmichError(f"Immich 智能搜索不可用（HTTP {response.status_code}）")
            try:
                assets = response.json()["assets"]
                items = assets["items"]
                if not isinstance(items, list) or not all(isinstance(a, dict) for a in items):
                    raise ValueError
            except (KeyError, TypeError, ValueError):
                raise ImmichError("Immich 智能搜索响应无效") from None

        prefix = profile["root"].rstrip("/") + "/"
        paths = {}
        for rank, asset in enumerate(items[:self.LIMIT]):
            path, kind = asset.get("originalPath"), asset.get("type")
            if (asset.get("libraryId") != profile["library"] or not isinstance(path, str)
                    or not path.startswith(prefix) or kind not in ("IMAGE", "VIDEO")
                    or not self.cache.sync.previewable(asset)):
                continue
            rel = "data/" + path[len(prefix):]
            if self.cache._media_path(rel):
                paths.setdefault((rel, kind), rank)
        return paths, bool(assets.get("nextPage") or assets.get("nextCursor") or len(items) > self.LIMIT)

    def _local_pairs(self, paths):
        if not paths:
            return ()
        # Resolve original paths in bulk. The thumbnail link index is optional
        # and can point at a different member of a Live Photo or video pair.
        matches = {}
        with self.cache.storage.db.read_connect() as conn:
            conn.execute("begin")
            sources = [rel for rel, _ in paths if rel.startswith("data/sites/")]
            mirrors = self._site_candidates(conn, sources) if sources else {}
            # assets has an index on folder_name, not rel_path. Restrict the
            # lookup to candidate directories, then require exact path/type.
            directories = {PurePosixPath(rel).parent for rel, _ in paths}
            directories = {d.parent if d.name == ".covers" else d for d in directories}
            folders = set(mirrors) | {d.name for d in directories}
            folders.update(row[0] for row in conn.execute(
                "select folder_name from folder_locations where rel_dir in (select value from json_each(?))",
                (dumps_json([str(d) for d in directories]),)))
            rows = conn.execute("""
                select folder_name,pair_index,media_type,rel_path,filename from assets a
                where folder_name in (select value from json_each(?))
                  and media_type in ('image','video','livephoto')
                  and not exists (select 1 from main.immich_recycle r
                                  where r.folder_name=a.folder_name and r.pair_index=a.pair_index)
                """, (dumps_json(list(folders)),))
            candidates = []
            for folder, pair, media, rel, filename in rows:
                kind = "IMAGE" if media == "image" else "VIDEO"
                rank = paths.get((rel, kind))
                if rank is not None:
                    # Site videos are numbered independently from photos.
                    # Their matching photo number can be unrelated.
                    if media == "video" and rel.startswith("data/sites/"):
                        pair = None
                    matches[folder, pair] = min(rank, matches.get((folder, pair), rank))
                if folder in mirrors and media == "image" and rel.startswith("data/images/"):
                    name = re.sub(r"^\d{3,}__", "", filename)
                    for original in mirrors[folder].get(name, ()):
                        if (original, "IMAGE") in paths:
                            candidates.append((folder, pair, rel, original))

        # A site's published image and its gallery entry are hard links.
        # Check both the post identity and the file, outside the DB snapshot.
        if candidates:
            identities = self.cache.regular_identities({p for _, _, rel, src in candidates for p in (rel, src)})
            for folder, pair, rel, original in candidates:
                if rel in identities and identities[rel] == identities.get(original):
                    rank = paths[original, "IMAGE"]
                    matches[folder, pair] = min(rank, matches.get((folder, pair), rank))
        return tuple(sorted(matches, key=lambda pair: (matches[pair], pair)))

    @staticmethod
    def _site_candidates(conn, sources):
        posts = defaultdict(lambda: defaultdict(list))
        for source, post, name, rel, kind in conn.execute("""
            select p.source_id,p.id,s.filename,s.rel_path,s.media_type from site_assets s
            join site_posts p on p.id=s.post_id
            where s.status='ready' and s.rel_path in (select value from json_each(?))""", (dumps_json(sources),)):
            # Videos point directly at the published file. Only images can
            # also have a numbered hard link in the gallery folder.
            names = posts[f"site_{source}_{post}"]
            if kind == "image":
                names[name].append(rel)
        result = {}
        if not posts:
            return result
        for (folder,) in conn.execute("select folder_name from folders where folder_name glob 'site_*'"):
            prefix = folder.split("_", 3)
            if len(prefix) == 4 and (names := posts.get("_".join(prefix[:3]))) is not None:
                result[folder] = names
        return result
