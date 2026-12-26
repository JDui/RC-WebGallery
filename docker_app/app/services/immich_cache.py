"""Read-only Immich thumbnails. Keep only the path index and cleanup plan on disk."""
from __future__ import annotations

from collections import defaultdict
from concurrent.futures import Future
from contextlib import closing, nullcontext
import os
import re
from io import BytesIO
import json
from pathlib import PurePosixPath
import sqlite3
import stat
import threading
import time
from datetime import datetime, timezone
from urllib.parse import quote, urlsplit
from uuid import UUID, uuid4

from fastapi import HTTPException
from fastapi.responses import RedirectResponse, Response
from PIL import Image

from app.services.immich_settings import ImmichError, ImmichSettings, session
from app.services.immich_search import ImmichSmartSearch
from app.services.memory_reclaim import main_heap
from app.services.utils import now_iso


def _identity(stat):
    return f"{stat.st_dev}:{stat.st_ino}:{stat.st_size}:{stat.st_mtime_ns}"


def _thumbnail(client, base, remote, size="thumbnail", *, verify_pixels=True):
    limit = (16 if size == "preview" else 8) * 1024 * 1024
    with main_heap.download_buffer(limit):
        return _read_thumbnail(client, base, remote, size, verify_pixels, limit)


def _read_thumbnail(client, base, remote, size, verify_pixels, limit):
    # Never forward the key through a redirect, or relay arbitrary upstream content.
    with client.get(f"{base}/assets/{UUID(remote)}/thumbnail", params={"size": size},
                    stream=True, allow_redirects=False, timeout=(3, 10)) as response:
        if response.status_code in (401, 403):
            raise ImmichError("Immich 拒绝读取缩略图，请检查密钥和 asset.view 权限")
        if response.status_code != 200:
            return None
        with BytesIO() as buffer:
            for chunk in response.iter_content(65536):
                if buffer.tell() + len(chunk) > limit:
                    return None
                buffer.write(chunk)
            # getvalue shares the backing allocation in CPython. Keep the encoded
            # bytes for the response, never a second copy of the full pixel plane.
            data = buffer.getvalue()
            if not verify_pixels:
                mime = main_heap.thumbnail_mime(data)
                if mime:
                    return data, mime
            try:
                with Image.open(buffer, formats=("JPEG", "PNG", "WEBP", "AVIF")) as image:
                    if image.width * image.height > 16000000:
                        return None
                    mime = Image.MIME[image.format]
                    if verify_pixels:
                        # Activation and every destructive cleanup require a real decode.
                        image.load()
                    elif image.format == "JPEG" and not data.endswith(b"\xff\xd9"):
                        return None
                    elif image.format == "WEBP" and int.from_bytes(data[4:8], "little") + 8 != len(data):
                        return None
                    elif image.format == "PNG":
                        image.verify()
                    return data, mime
            except (OSError, SyntaxError, ValueError, KeyError, Image.DecompressionBombError):
                return None


class ImmichCache:
    def __init__(self, storage):
        self.storage = storage
        self.config = storage.config
        self.path = self.config.config_dir / "immich-cache.sqlite3"
        self.connection = ImmichSettings(self.config.config_dir)
        self.key = self.connection.key
        self.state = {}
        self.error = ""
        self.manager = None
        self.lock = threading.RLock()
        self._transfers = {}
        self._failed = {}
        self._transfer_lock = threading.Lock()
        self._slots = threading.BoundedSemaphore(6)
        self._preview_slots = threading.BoundedSemaphore(2)
        from app.services.immich_sync import ImmichSync
        self.sync = ImmichSync(self)
        self.smart_search = ImmichSmartSearch(self)

    def load(self, manager):
        self.manager = manager
        if self.path.is_file():
            try:
                with closing(sqlite3.connect(self.path)) as conn:
                    if conn.execute("select 1 from sqlite_master where name='state'").fetchone():
                        self.state = json.loads(conn.execute("select payload from state").fetchone()[0])
            except (sqlite3.Error, ValueError, TypeError):
                self.error = "Immich 索引不可用，请重新检测"
        if self.enabled and hasattr(self.storage.db, "recycled_pairs"):
            self.sync.repair_indexes()

    @property
    def enabled(self):
        return bool(self.state.get("enabled"))

    @property
    def configured(self):
        return not self._config_error()

    @property
    def base(self):
        return self.connection.current["api"]

    @property
    def library(self):
        return self.connection.current["library"]

    @property
    def prefix(self):
        return self.connection.current["root"].rstrip("/") + "/"

    def configure(self, action, payload):
        if not self.lock.acquire(timeout=2):
            raise ImmichError("正在处理 Immich 任务，请稍后重试")
        try:
            if action == "libraries":
                return {"libraries": self.connection.libraries(payload)}
            if action == "save":
                if not payload.get("library") and not payload.get("root"):
                    if self.enabled:
                        payload = {**payload, "library": self.library, "root": self.prefix}
                    else:
                        matches = self._discover(payload)
                        if len(matches) != 1:
                            message = ("匹配到多个图库位置，请选择对应位置" if matches else
                                       "没有找到匹配的原文件，请确认 Immich 已完成外部库扫描，或手动指定图库")
                            return {"matches": matches, "error": message}
                        payload = {**payload, **matches[0]}
                self.connection.save(payload, self.state.get("source") if self.enabled else None)
            elif action == "reset" and payload.get("confirmed") is True:
                if self.enabled:
                    raise ImmichError("请先关闭缓存引用，再移除已保存的连接配置")
                self.connection.reset()
            else:
                raise ImmichError("请确认 Immich 配置操作")
            self.error = ""
            self.sync.error = ""
            self.sync.next_check = 0
            self.smart_search.clear()
            return {"connection": self.connection.public(), "status": self.status()}
        finally:
            self.lock.release()

    @property
    def source(self):
        return [self.base, self.library, self.prefix]

    def _config_error(self):
        if self.connection.error:
            return self.connection.error
        try:
            url = urlsplit(self.base)
            if url.scheme not in ("http", "https") or not url.hostname or url.username is not None or url.query or url.fragment:
                return "请填写 Immich 服务器地址"
            UUID(self.library)
        except ValueError:
            return "请检查 Immich 地址和外部库 UUID"
        if not self.prefix.startswith("/") or ".." in PurePosixPath(self.prefix).parts:
            return "请检查 Immich 挂载路径"
        if not self.connection.has_key():
            return "请填写 Immich API 密钥"
        return ""

    def status(self):
        result = {k: v for k, v in self.state.items() if k != "source"}
        config_error = self._config_error()
        error = config_error or self.error
        if not error and self.enabled and self.state.get("source") != self.source:
            error = "Immich 配置已变更，请重新检测"
        return {**result, "enabled": self.enabled, "configured": not config_error, "error": error,
                **self.sync.status(),
                "can_clean": bool(self.enabled and not error and result.get("files") and result.get("plan"))}

    def _client(self, *, recycle=False):
        error = self._config_error()
        if error:
            raise ImmichError(error)
        return session(self.connection.read_key(recycle))

    def _fetch_tier(self, client, base, remote, size):
        # Only coalesce in-flight work. Decoded media never becomes a second disk cache.
        token = (base, remote, size)
        with self._transfer_lock:
            if self._failed.get(token, 0) > time.monotonic():
                return None
            job = self._transfers.get(token)
            owner = job is None
            if owner:
                job = self._transfers[token] = Future()
        if not owner:
            return job.result()
        try:
            # Acquire the stricter limit first so large previews cannot starve tiles.
            large = self._preview_slots if size == "preview" else nullcontext()
            with large, self._slots:
                data = _thumbnail(client, base, remote, size, verify_pixels=False)
            if not data:
                with self._transfer_lock:
                    if len(self._failed) >= 512:
                        self._failed.pop(next(iter(self._failed)))
                    self._failed[token] = time.monotonic() + 20
            job.set_result(data)
            return data
        except Exception as exc:
            job.set_exception(exc)
            raise
        finally:
            with self._transfer_lock:
                self._transfers.pop(token, None)

    @staticmethod
    def remember_hash(conn, table, remote, asset):
        value = asset.get("thumbhash")
        if isinstance(value, str) and re.fullmatch(r"[A-Za-z0-9+/]{6,96}={0,2}", value):
            conn.execute(f"insert or replace into {table} values(?,?)", (remote, value))

    def with_placeholders(self, payload):
        if not self.enabled or self.source != self.state.get("source"):
            return payload
        targets = {}
        # Avoid a recursive closure retaining the response graph until cyclic GC.
        pending = [payload]
        while pending:
            node = pending.pop()
            if isinstance(node, list):
                pending.extend(node)
            elif isinstance(node, dict):
                url = node.get("url")
                if (isinstance(url, str) and url.startswith("/storage/data/") and
                        str(node.get("small_thumb_url", "")).startswith("/api/gallery/immich/")):
                    targets.setdefault(url.removeprefix("/storage/"), []).append(node)
                else:
                    pending.extend(value for value in node.values() if isinstance(value, (list, dict)))
        if not targets:
            return payload
        try:
            with closing(sqlite3.connect(self.path.as_uri() + "?mode=ro", uri=True, timeout=0.1)) as conn:
                paths = list(targets)
                for start in range(0, len(paths), 400):
                    batch = paths[start:start+400]
                    sql = "select path,value from links join blur using(remote) where path in (" + ",".join("?" * len(batch)) + ")"
                    for path, value in conn.execute(sql, batch):
                        for node in targets[path]:
                            node["thumbhash"] = value
        except sqlite3.Error:
            pass  # Old indexes acquire the optional table on the next sync.
        return payload

    def thumbnail(self, asset_id, size="thumbnail"):
        if size not in ("thumbnail", "preview"):
            raise HTTPException(400, "不支持的预览尺寸")
        # The browser can select a ZZS asset only, never an Immich UUID or filesystem path.
        if not self.enabled or not 0 < asset_id < 2**63:
            raise HTTPException(404)
        with self.storage.db.read_connect() as conn:
            row = conn.execute("select folder_name,pair_index,rel_path,media_type,cover_rel_path from assets where id=?", (asset_id,)).fetchone()
        if not row or (row["folder_name"], row["pair_index"]) in getattr(self.storage.db, "recycled_pairs", ()):
            raise HTTPException(404)
        rel = row["rel_path"]
        source = self._regular(rel)
        if not source:
            raise HTTPException(404)
        if self.state.get("source") == self.source:
            try:
                with closing(sqlite3.connect(self.path.as_uri() + "?mode=ro", uri=True)) as conn:
                    link = conn.execute("select remote,identity from links where path=?", (rel,)).fetchone()
                if link and link[1] == _identity(source.stat()):
                    # Bind the credential and destination to one immutable configuration.
                    profile = self.connection.current
                    key = self.connection.read_key()
                    if profile is not self.connection.current or self.source != self.state.get("source"):
                        raise ImmichError("连接已变化")
                    with session(key) as client:
                        result = self._fetch_tier(client, profile["api"], link[0], size)
                        alternate = not result
                        if alternate:
                            other = "preview" if size == "thumbnail" else "thumbnail"
                            result = self._fetch_tier(client, profile["api"], link[0], other)
                    if result:
                        return Response(result[0], media_type=result[1], headers={
                            "Cache-Control": "private, max-age=20" if alternate else "private, max-age=300",
                            **({"Server-Timing": "zzs-preview-fallback"} if alternate and size == "preview" else {}),
                            "X-Content-Type-Options": "nosniff"})
            except (ImmichError, sqlite3.Error, OSError, ValueError):
                pass
        fallback = rel if row["media_type"] == "image" else row["cover_rel_path"]
        if not self._regular(fallback):
            raise HTTPException(404)
        return RedirectResponse("/storage/" + quote(fallback), headers={"Cache-Control": "no-store"})

    def _media_path(self, rel):
        if not rel or not rel.startswith(("data/images/", "data/livephoto/", "data/sites/")):
            return None
        if "\\" in rel or ".." in PurePosixPath(rel).parts or ".thumbs" in PurePosixPath(rel).parts:
            return None
        return self.config.storage_root / rel

    def _regular(self, rel):
        path = self._media_path(rel)
        if not path:
            return None
        try:
            if path.resolve() == path and path.is_file():
                return path
        except (OSError, RuntimeError):
            pass
        return None

    def regular_identities(self, paths):
        """Check one directory at a time. Never follow a symlink or cache across requests."""
        identities, groups = {}, defaultdict(list)
        for rel in paths:
            path = self._media_path(rel)
            if path:
                groups[path.parent].append((rel, path.name))
        for parent, files in groups.items():
            if os.stat not in os.supports_dir_fd or not hasattr(os, "O_NOFOLLOW"):
                for rel, _ in files:
                    local = self._regular(rel)
                    if local:
                        identities[rel] = _identity(local.stat())
                continue
            try:
                if parent.resolve(strict=True) != parent:
                    continue
                fd = os.open(parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
                try:
                    for rel, name in files:
                        info = os.stat(name, dir_fd=fd, follow_symlinks=False)
                        if stat.S_ISREG(info.st_mode):
                            identities[rel] = _identity(info)
                finally:
                    os.close(fd)
            except (OSError, RuntimeError):
                # A missing identity cannot authorize a move. The caller will recheck or stop.
                continue
        return identities

    def submit(self, action, payload):
        labels = {"enable": "检测并启用 Immich 缓存", "refresh": "检测 Immich 索引",
                  "cleanup": "卸载 ZZS 缩略图", "disable": "恢复 ZZS 缩略图"}
        if action in ("link", "unlink", "sync"):
            return self.sync.submit(action, payload)
        if action not in labels:
            raise ImmichError("不支持的操作")
        if action == "enable" and payload.get("confirmed") is not True:
            raise ImmichError("请先确认项目图库已接入 Immich")
        if action != "disable" and self._config_error():
            raise ImmichError(self._config_error())
        plan = payload.get("plan")
        if action == "cleanup" and (payload.get("confirmed") is not True or not self.status()["can_clean"]
                                    or not plan or plan != self.state.get("plan")):
            raise ImmichError("请重新检测索引并确认清理范围")
        if (self.enabled and action == "enable") or (not self.enabled and action != "enable"):
            raise ImmichError("缓存状态已变化，请刷新后重试")
        return self.manager.start_background_action("immich-" + action, labels[action],
                                                     lambda: self._run(action, plan))

    def _save(self, conn, state):
        conn.execute("create table if not exists state(payload text)")
        conn.execute("delete from state")
        conn.execute("insert into state values(?)", (json.dumps(state, ensure_ascii=False),))
        conn.commit()
        self.state = state
        self.error = ""

    def _run(self, action, plan):
        with self.lock:
            return self._run_locked(action, plan)

    def _run_locked(self, action, plan):
        if self.sync.enabled and (action == "disable" or self.source != self.state.get("source")):
            raise ImmichError("请先关闭回收站联动再切换图库或关闭缓存")
        if (self.enabled and action == "enable") or (not self.enabled and action != "enable"):
            raise ImmichError("缓存状态已变化，任务已跳过")
        try:
            with closing(sqlite3.connect(self.path)) as conn:
                if action == "disable":
                    # Keep serving Immich until the local index is ready, including after a cancelled rebuild.
                    self.storage.db.set_gallery_index_rebuilding(True)
                    try:
                        self.manager.indexer.rebuild_gallery_indexes(
                            restore_local=True, cooperate=self.manager._cooperate,
                            progress=lambda p: self.manager._set_indexer_progress(p, target="恢复 ZZS 缩略图"))
                    finally:
                        self.storage.db.set_gallery_index_rebuilding(False)
                    conn.execute("begin")
                    conn.execute("drop table if exists links")
                    conn.execute("drop table if exists plan")
                    conn.execute("drop table if exists blur")
                    self._save(conn, {})
                    self.manager.refresh_storage_stats_cache()
                    return {"message": "已补建本地缩略图并关闭 Immich 缓存"}
                with self._client() as client:
                    if action == "cleanup":
                        if not self.status()["can_clean"] or plan != self.state.get("plan"):
                            raise ImmichError("检测结果已更新，请重新确认")
                        return self._cleanup(conn, client)
                    return self._scan(conn, client)
        except Exception as exc:
            self.error = str(exc) if isinstance(exc, ImmichError) else "任务已中断，请重新检测 Immich 索引"
            raise

    def _progress(self, message, done=0, total=0):
        self.manager._cooperate()
        self.manager._set_progress("immich-cache", message, processed=done, total=total)

    def _samples(self):
        # Sample both ends of the index, including original site paths when mirrors are excluded.
        batches = []
        with self.storage.db.read_connect() as db:
            tables = ["assets"]
            if db.execute("pragma table_info(site_assets)").fetchone():
                tables.append("site_assets")
            for table in tables:
                condition = "where rel_path not like 'data/Waiting/%'"
                if table == "site_assets":
                    condition += " and status='ready'"
                for order in ("asc", "desc"):
                    batches.append(db.execute(f"""select rel_path,media_type from {table} {condition}
                        order by id {order} limit 96""").fetchall())
        selected = {}
        for rows in batches:
            chosen = set()
            for rel, kind in rows:
                if rel in selected or kind not in ("image", "video", "livephoto"):
                    continue
                local = self._regular(rel)
                if not local or any(part.startswith(".") for part in PurePosixPath(rel).parts):
                    continue
                if local.parent in chosen:
                    continue
                chosen.add(local.parent)
                selected[rel] = ("IMAGE" if kind == "image" else "VIDEO", local.stat().st_size)
                if len(chosen) == 2:
                    break
        return selected

    def _discover(self, payload):
        base, connection = self.connection.probe(payload)
        samples = self._samples()
        if not samples:
            raise ImmichError("ZZS 暂无可用于识别的原文件，请先导入内容或手动指定图库")
        matches = {}
        deadline = time.monotonic() + 35
        with connection as client:
            for rel, (kind, size) in samples.items():
                # The API does substring matching. Validate the complete case-sensitive suffix locally.
                suffix = rel.removeprefix("data")
                for asset in self._search_assets(client, base, {"originalPath": suffix, "withExif": True},
                                                 deadline=deadline):
                    path = asset.get("originalPath")
                    if (not isinstance(path, str) or not path.startswith("/") or not path.endswith(suffix)
                            or not self.sync.previewable(asset) or asset.get("type") != kind
                            or not asset.get("libraryId") or not asset.get("id")):
                        continue
                    exif = asset.get("exifInfo") or {}
                    if isinstance(exif, dict) and exif.get("fileSizeInByte") not in (None, size):
                        continue
                    root = path[:-len(suffix)] or "/"
                    if (".." in PurePosixPath(root).parts or "\\" in root or not root.isprintable()
                            or root.rstrip("/") + suffix != path):
                        continue
                    try:
                        library = str(UUID(asset["libraryId"]))
                        UUID(asset["id"])
                    except (ValueError, AttributeError, TypeError):
                        continue
                    matches.setdefault((library, root), set()).add(rel)
        return [{"library": library, "root": root, "count": len(paths)}
                for (library, root), paths in sorted(matches.items(), key=lambda item: -len(item[1]))]

    def search(self, client, filters, *, progress=False):
        for asset in self._search_assets(client, self.base, {"libraryId": self.library, **filters}, progress=progress):
            path = asset.get("originalPath") or ""
            if asset.get("libraryId") != self.library or not isinstance(path, str) or not path.startswith(self.prefix):
                continue
            try:
                yield "data/" + path[len(self.prefix):], str(UUID(asset["id"])), asset
            except (ValueError, KeyError, AttributeError, TypeError):
                raise ImmichError("Immich 返回了无效的资产编号") from None

    def _search_assets(self, client, base, filters, *, progress=False, deadline=None):
        page = 1
        while True:
            if progress:
                self._progress(f"正在读取 Immich 索引，第 {page} 页")
            # Explicit withStacked=false would exclude assets in existing stacks.
            if deadline and (page > 3 or time.monotonic() >= deadline):
                raise ImmichError("自动识别耗时过长或匹配过多，请重试或手动指定图库")
            with client.post(base + "/search/metadata", json={
                "page": page, "size": 500, "withExif": False, **filters,
            }, timeout=(4, 12) if deadline else (5, 60), allow_redirects=False) as response:
                if response.status_code != 200:
                    raise ImmichError(f"Immich 索引请求失败（HTTP {response.status_code}），请检查外部库和 asset.read 权限")
                try:
                    assets = response.json()["assets"]
                    items = assets["items"]
                    if not isinstance(items, list):
                        raise ValueError
                    for asset in items:
                        if not isinstance(asset, dict):
                            raise ValueError
                        yield asset
                    if assets.get("nextPage") is None:
                        return
                    if not items or int(assets["nextPage"]) != page + 1:
                        raise ValueError
                    page += 1
                    del assets, items
                except (TypeError, ValueError, KeyError, AttributeError):
                    raise ImmichError("Immich 返回了无效的索引或分页信息") from None

    def _remote_index(self, conn, client):
        conn.execute("create temp table remote(path text primary key, uuid text, kind text) without rowid")
        conn.execute("create temp table mirrors(identity text primary key, uuid text) without rowid")
        conn.execute("create temp table hashes(remote text primary key,value text) without rowid")
        for rel, remote, asset in self.search(client, {}, progress=True):
            if not self.sync.previewable(asset):
                continue
            kind = asset["type"]
            self.remember_hash(conn, "hashes", remote, asset)
            conn.execute("insert or ignore into remote values(?,?,?)", (rel, remote, kind))
            if kind == "IMAGE" and rel.startswith("data/sites/"):
                local = self._regular(rel)
                if local and (stat := local.stat()).st_nlink > 1 and stat.st_ino:
                    conn.execute("insert or ignore into mirrors values(?,?)", (_identity(stat), remote))

    def _snapshot(self, conn, client, *, probe):
        conn.execute("pragma temp_store=file")
        self._remote_index(conn, client)
        # Take a short local snapshot before reading files or waiting on the network.
        conn.execute("""create temp table local(id integer primary key, folder text, pair integer, kind text,
                      path text, thumb text, small text, tiny text)""")
        with self.storage.db.read_connect() as db:
            conn.executemany("insert into local values(?,?,?,?,?,?,?,?)", db.execute(
                """select id,folder_name,pair_index,media_type,rel_path,thumb_rel_path,
                   small_thumb_rel_path,tiny_thumb_rel_path from assets where rel_path not like 'data/Waiting/%'"""))
        conn.execute("create index local_pairs on local(folder,pair,kind)")
        total = conn.execute("select count(*) from local").fetchone()[0]
        if not total:
            raise ImmichError("项目图库为空，无法检测索引")
        conn.execute("create temp table matched(path text primary key, remote text, identity text) without rowid")
        conn.execute("create temp table candidates(thumb text primary key, path text, identity text, bytes integer) without rowid")
        tested = False
        matched = 0
        for index, row in enumerate(conn.execute("select * from local"), 1):
            if index == 1 or index % 128 == 0:
                self._progress(f"正在匹配图库 {index}/{total}", index, total)
            _, folder, pair, kind, rel, *thumbs = row
            local = self._regular(rel)
            if not local:
                continue
            stat = local.stat()
            identity = _identity(stat)
            remote = conn.execute("select uuid from remote where path=? and kind=?",
                                  (rel, "IMAGE" if kind == "image" else "VIDEO")).fetchone()
            if not remote and kind == "image" and stat.st_nlink > 1 and stat.st_ino:
                remote = conn.execute("select uuid from mirrors where identity=?", (identity,)).fetchone()
            # Immich hides the motion component of a Live Photo and excludes XHS posters.
            if not remote and (kind == "livephoto" or (kind == "image" and local.parent.name == ".covers")):
                other = "image" if kind == "livephoto" else "video"
                remote = conn.execute("""select r.uuid from local l join remote r on l.path=r.path
                    where l.folder=? and l.pair=? and l.kind=? and r.kind=?""",
                    (folder, pair, other, "IMAGE" if other == "image" else "VIDEO")).fetchone()
            if not remote:
                continue
            if probe and not tested and _thumbnail(client, self.base, remote[0]):
                tested = True
            matched += 1
            conn.execute("insert or replace into matched values(?,?,?)", (rel, remote[0], identity))
            for thumb in set(filter(None, thumbs)):
                path = self._derivative(thumb, local, folder)
                if path:
                    info = path.stat()
                    conn.execute("insert or ignore into candidates values(?,?,?,?)",
                                 (thumb, rel, _identity(info), info.st_size if info.st_nlink == 1 else 0))
        if not matched:
            raise ImmichError("未匹配到图库文件，请检查外部库、挂载路径及 Immich 扫描进度")
        if probe and not tested:
            raise ImmichError("未读到有效的 Immich 缩略图，请检查缩略图生成进度和权限")
        # Never remove a shared derivative if another asset still needs it.
        conn.execute("""delete from candidates where thumb in (
            select thumb from local where thumb is not null and path not in (select path from matched)
            union all select small from local where small is not null and path not in (select path from matched)
            union all select tiny from local where tiny is not null and path not in (select path from matched))""")
        return matched, total

    def _scan(self, conn, client):
        started = datetime.now(timezone.utc).isoformat()
        matched, total = self._snapshot(conn, client, probe=True)
        self._progress("正在保存 Immich 索引", total, total)
        files, size = conn.execute("select count(*),coalesce(sum(bytes),0) from candidates").fetchone()
        # Publish both tables and the confirmation token in one transaction.
        conn.execute("drop table if exists links")
        conn.execute("drop table if exists plan")
        conn.execute("create table links(path text primary key, remote text, identity text) without rowid")
        conn.execute("insert into links select * from matched")
        conn.execute("create index by_remote on links(remote)")
        conn.execute("drop table if exists blur")
        conn.execute("create table blur(remote text primary key,value text) without rowid")
        conn.execute("insert into blur select * from hashes where remote in (select remote from links)")
        conn.execute("create table plan as select * from candidates")
        state = {"enabled": True, "source": self.source, "matched": matched, "total": total,
                 "cursor": started, "linked": self.sync.enabled, "days": self.state.get("days"),
                 "files": files, "bytes": size, "checked": now_iso(), "plan": uuid4().hex}
        self._save(conn, state)
        return {"message": f"Immich 已匹配 {matched}/{total} 项，可检查清理 {files} 个本地缩略图"}

    def _derivative(self, rel, source, folder):
        path = self.config.storage_root / rel
        parts = PurePosixPath(rel).parts
        if (not rel.startswith(("data/images/", "data/livephoto/", "data/sites/"))
                or ".." in parts or "\\" in rel or path.name != source.stem + ".webp"):
            return None
        root = path.parent.parent if path.parent.name in ("small", "tiny") else path.parent
        if root.name != ".thumbs":
            return None
        if root.parent != source.parent and not (
            source.parent.name == ".covers" and root.parent.name == folder and parts[1] == "images"
        ):
            return None
        if self.storage._safe_cleanup_path(path) and not path.is_symlink() and path.is_file():
            return path
        return None

    def _cleanup(self, conn, client):
        files = self.state["files"]
        # Consume the confirmation even if the process stops midway. The next
        # cleanup must be based on a new estimate and a fresh user decision.
        self._save(conn, {**self.state, "plan": None})
        counts = {"removed": 0, "released": 0, "skipped": files}
        try:
            self._remove_verified(conn, client, counts)
        finally:
            conn.execute("delete from plan")
            self._save(conn, {**self.state, **counts, "files": 0, "bytes": 0})
            if counts["removed"]:
                self.manager.refresh_storage_stats_cache()
        return {**counts, "message": f"已删除 {counts['removed']} 个本地缩略图，保留 {counts['skipped']} 个"}

    def _remove_verified(self, conn, client, counts):
        files = self.state["files"]
        self._progress("正在核对原图和受保护的文件", 0, files)
        with self.storage.reference_protection(exclude_media_thumbs=True) as (protected, watch):
            # Only the intersection of the confirmed plan and a fresh two-sided scan is eligible.
            self._snapshot(conn, client, probe=False)
            rows = conn.execute("""select p.thumb,p.path,p.identity,p.bytes,l.remote,l.identity
                from plan p join links l on p.path=l.path
                join candidates c on c.thumb=p.thumb and c.path=p.path and c.identity=p.identity
                join matched m on m.path=l.path and m.remote=l.remote and m.identity=l.identity""")
            for i, (thumb, rel, identity, size, remote, original) in enumerate(rows, 1):
                self._progress(f"正在复核缩略图 {i}/{files}，已删除 {counts['removed']} 个", i, files)
                if not _thumbnail(client, self.base, remote):
                    continue
                with self.storage.db._write_lock:
                    watch.check()
                    source = self._regular(rel)
                    path = self.config.storage_root / thumb
                    if (not source or _identity(source.stat()) != original or path in protected
                            or not self.storage._safe_cleanup_path(path) or path.is_symlink() or not path.is_file()):
                        continue
                    info = path.stat()
                    if _identity(info) != identity:
                        continue
                    path.unlink()
                    counts["removed"] += 1
                    counts["skipped"] -= 1
                    counts["released"] += size if info.st_nlink == 1 else 0

