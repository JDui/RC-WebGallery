"""Incremental Immich reads and reversible, library-scoped trash operations."""
from __future__ import annotations

from collections import defaultdict
from contextlib import closing, contextmanager
from datetime import datetime, timedelta, timezone
import re
import json
import threading
import sqlite3
import time
from uuid import UUID, uuid4

from app.services.immich_cache import ImmichError, _identity
from app.services.memory_reclaim import main_heap
from app.services.media_maintenance import prune_retired
from app.services.utils import now_iso


class ImmichSync:
    def __init__(self, cache):
        self.cache = cache
        self.error = ""
        self.last = None
        self.revision = ""
        self.next_check = 0
        self._scan_lock = threading.Lock()
        self._scan_due = 0
        self._followups = []
        self._scan_started = None
        self.scan_error = ""
        self.scan_sent = None
        self._scan_file = cache.path.with_name("immich-scan-pending.json")
        self._pending = self._scan_file.is_file()
        self._pending_prune = set()

    def media_added(self):
        """Coalesce completed archive batches, keeping a source-bound outbox across restarts."""
        cache = self.cache
        if not cache.enabled or cache.source != cache.state.get("source"):
            return
        with self._scan_lock:
            now = time.monotonic()
            if self._scan_started is None:
                self._scan_started = now
            self._scan_due = min(now + 4, self._scan_started + 60)
            if self._pending and getattr(self, "_scan_source", None) == cache.source:
                return
            self._scan_source = cache.source
            self._pending = True
            try:
                tmp = self._scan_file.with_suffix(".tmp")
                tmp.write_text(json.dumps(self._scan_source), encoding="utf8")
                tmp.replace(self._scan_file)
            except OSError:
                self.scan_error = "扫描任务暂存失败，将在本次运行内重试"

    def dispatch_scan(self):
        cache = self.cache
        if not self._pending or time.monotonic() < self._scan_due or not cache.enabled:
            return
        if getattr(getattr(cache.manager, "data_upgrade", None), "blocked", False):
            return
        if not cache.lock.acquire(blocking=False):
            return
        try:
            with self._scan_lock:
                if not self._pending or time.monotonic() < self._scan_due:
                    return
                source = getattr(self, "_scan_source", None)
                if not source:
                    source = json.loads(self._scan_file.read_text(encoding="utf8"))
                if source != cache.source or source != cache.state.get("source"):
                    self._scan_file.unlink(missing_ok=True)
                    self._pending = False
                    self._scan_started = None
                    return
                # A newer group can arrive during the debounce window or retry delay.
                # The queue state is durable, including work resumed after a restart.
                pool = getattr(cache.storage, "waiting", None)
                if pool is not None and pool.has_transfers():
                    return
                # A new archive during the HTTP call must schedule another scan.
                self._pending = False
                self._scan_started = None
            with cache._client() as client:
                with client.post(f"{cache.base}/libraries/{UUID(cache.library)}/scan",
                                 timeout=(3, 8), allow_redirects=False) as response:
                    if not 200 <= response.status_code < 300:
                        raise ImmichError(f"Immich 外部库扫描失败（HTTP {response.status_code}），请检查管理员密钥和 library.update 权限")
            with self._scan_lock:
                if not self._pending:
                    self._scan_file.unlink(missing_ok=True)
                self.scan_sent = now_iso()
                self.scan_error = ""
                self._followups = [(source, time.monotonic() + delay) for delay in (15, 60, 180)]
        except Exception as exc:
            with self._scan_lock:
                self._pending = True
                self._scan_due = time.monotonic() + 120
                self.scan_error = str(exc) if isinstance(exc, ImmichError) else "Immich 扫描请求未完成，将自动重试"
        finally:
            cache.lock.release()

    def scan_tick(self):
        if getattr(getattr(self.cache.manager, "data_upgrade", None), "blocked", False):
            return
        self.dispatch_scan()
        # Immich acknowledges the queue, not completion. Read just the delta
        # after import without repeatedly walking the entire recycle bin.
        if not self._followups or time.monotonic() < self._followups[0][1]:
            return
        cache = self.cache
        if not cache.lock.acquire(blocking=False):
            return
        try:
            source, _ = self._followups.pop(0)
            if not cache.enabled or source != cache.source or source != cache.state.get("source"):
                self._followups.clear()
                return
            started = datetime.now(timezone.utc)
            with closing(sqlite3.connect(cache.path)) as conn, cache._client() as client:
                self._delta(conn, client, started)
                cache._save(conn, {**cache.state, "cursor": started.isoformat()})
            self.scan_error = ""
        except Exception:
            self.scan_error = "扫描已提交，增量索引暂未同步，将继续自动同步"
        finally:
            cache.lock.release()

    @property
    def db(self):
        return self.cache.storage.db

    @property
    def enabled(self):
        return bool(self.cache.enabled and self.cache.state.get("linked"))

    @staticmethod
    def previewable(asset):
        return not (asset.get("isOffline") or asset.get("isTrashed") or asset.get("isEdited")
                    or asset.get("visibility") in ("locked", "hidden"))

    def status(self):
        return {"scan_pending": self._pending, "scan_error": self.scan_error, "scan_sent": self.scan_sent,
                "linked": self.enabled, "sync_error": self.error, "last_sync": self.last,
                "trash_revision": self.revision, "trash_count": getattr(self, "count", 0)}

    def submit(self, action, payload):
        if not self.cache.enabled:
            raise ImmichError("请先检测并启用 Immich 缓存")
        if action == "link" and payload.get("confirmed") is not True:
            raise ImmichError("请确认开启双向删除和恢复")
        labels = {"link": "启用 Immich 回收站", "unlink": "关闭回收站联动", "sync": "同步 Immich 变更"}
        return self.cache.manager.start_background_action("immich-" + action, labels[action],
                                                         lambda: self.refresh(action))

    def tick(self):
        if not self.cache.enabled or time.monotonic() < self.next_check:
            return
        upgrade = getattr(self.cache.manager, "data_upgrade", None)
        if upgrade and upgrade.blocked:
            return
        if not self.cache.lock.acquire(blocking=False):
            return
        try:
            self.refresh("sync")
        except Exception:
            # Never log headers, requested URLs, or upstream response bodies.
            self.next_check = time.monotonic() + 120
        finally:
            self.cache.lock.release()

    def _request(self, client, method, endpoint, *, data=None, allow_missing=False):
        with client.request(method, self.cache.base + endpoint, json=data, timeout=(4, 30),
                            allow_redirects=False) as response:
            if allow_missing and response.status_code in (400, 403, 404):
                return None
            if not 200 <= response.status_code < 300:
                raise ImmichError(f"Immich 请求失败（HTTP {response.status_code}），请检查服务和密钥权限")
            if method != "GET":
                return None
            try:
                result = response.json()
            except ValueError:
                raise ImmichError("Immich 响应无效") from None
            if not isinstance(result, dict):
                raise ImmichError("Immich 响应无效")
            return result

    def _policy(self, client):
        features = self._request(client, "GET", "/server/features")
        days = self._request(client, "GET", "/server/config").get("trashDays")
        if features.get("trash") is not True or type(days) is not int or days < 1:
            raise ImmichError("Immich 回收站未启用或保留期无效，已暂停联动")
        return days

    def _check_source(self):
        if not self.cache.enabled or self.cache.source != self.cache.state.get("source"):
            raise ImmichError("图库配置已改变，请核对原外部库后重新检测")

    # A short one-minute trash poll must not postpone idle reclamation forever.
    @main_heap.job(settle=False)
    def refresh(self, action):
        cache = self.cache
        with cache.lock, closing(sqlite3.connect(cache.path)) as conn:
            try:
                if action == "unlink":
                    if self.items():
                        raise ImmichError("请先恢复或在 Immich 中处理完回收站内的项目，再关闭联动")
                    cache._save(conn, {**cache.state, "linked": False, "days": None})
                    self.error = ""
                    return {"message": "已关闭回收站联动"}
                self._check_source()
                started = datetime.now(timezone.utc)
                linked = self.enabled or action == "link"
                days = None
                if linked:
                    with cache._client(recycle=True) as client:
                        days = self._policy(client)
                        if action == "link":
                            perms = set(self._request(client, "GET", "/api-keys/me").get("permissions", []))
                            if "all" not in perms and not {"asset.read", "asset.delete"} <= perms:
                                raise ImmichError("回收站密钥需要 asset.read 和 asset.delete 权限")
                        changes = self._pull_trash(client)
                with cache._client() as client:
                    self._delta(conn, client, started)
                cache._save(conn, {**cache.state, "linked": linked, "days": days, "cursor": started.isoformat()})
                if linked:
                    self._apply(*changes)
                    self._pending_prune.update(changes[2])
                    if self._pending_prune:
                        prune_retired(cache.storage, self._pending_prune)
                        self._pending_prune.clear()
                self.last = now_iso()
                self.error = ""
                self.next_check = time.monotonic() + (55 if linked else 290)
                return {"message": "已同步 Immich 变更"}
            except Exception as exc:
                self.error = str(exc) if isinstance(exc, ImmichError) else "同步中断，请检查 Immich 后重试"
                raise

    def _delta(self, conn, client, started):
        cursor = self.cache.state.get("cursor") or self.cache.state.get("checked")
        since = datetime.fromisoformat(cursor).astimezone(timezone.utc) - timedelta(minutes=2)
        filters = {"updatedAfter": since.isoformat(), "updatedBefore": started.isoformat(), "withDeleted": True}
        conn.execute("create table if not exists blur(remote text primary key,value text) without rowid")
        for rel, remote, asset in self.cache.search(client, filters):
            if asset.get("isTrashed") and self.enabled:
                # Recycled pairs are filtered before serving. Keep their links for instant restore.
                continue
            if not self.previewable(asset):
                conn.execute("delete from links where remote=? or path=?", (remote, rel))
                continue
            local = self.cache._regular(rel)
            if not local:
                continue
            self.cache.remember_hash(conn, "blur", remote, asset)
            identity = _identity(local.stat())
            paths = [rel]
            if rel.startswith("data/sites/"):
                paths += self._mirrors(rel, local)
            for path in paths:
                conn.execute("insert or replace into links values(?,?,?)", (path, remote, identity))

    def _mirrors(self, rel, source):
        # A generic hard link can be an unrelated post. Require the site/post identity as well.
        with self.db.read_connect() as db:
            rows = db.execute("""select p.source_id,p.id,s.filename from site_assets s join site_posts p
                on p.id=s.post_id where s.rel_path=? and s.status='ready'""", (rel,)).fetchall()
            result = set()
            for source_id, post, filename in rows:
                prefix = f"site_{source_id}_{post}_"
                for path, name in db.execute("""select rel_path,filename from assets where
                    substr(folder_name,1,?)=? and media_type='image'""", (len(prefix), prefix)):
                    if re.sub(r"^\d{3,}__", "", name) != filename:
                        continue
                    target = self.cache._regular(path)
                    if target and target.samefile(source):
                        result.add(path)
            return sorted(result)

    def _site_original(self, row, local):
        """Resolve only the published hard link for this specific post and filename."""
        post = re.match(r"^site_(\d+)_(\d+)_", row["folder_name"])
        if not post or row["media_type"] != "image":
            return None
        with self.db.read_connect() as db:
            rows = db.execute("""select distinct s.rel_path from site_assets s
                join site_posts p on p.id=s.post_id where p.source_id=? and p.id=?
                and s.status='ready' and s.media_type='image' and s.filename=?""",
                (*post.groups(), re.sub(r"^\d{3,}__", "", local.name))).fetchall()
        sources = [rel for (rel,) in rows if rel and rel.startswith("data/sites/")
                   and (source := self.cache._regular(rel)) and source.samefile(local)
                   and self._mirrors(rel, source) == [row["rel_path"]]]
        return sources[0] if len(sources) == 1 else None

    def _original_for_preview(self, client, row, local, *, missing_conn=None):
        """Resolve a missing link or a preview UUID that points at another file."""
        path = row["rel_path"]

        def lookup(rel):
            absolute = self.cache.prefix + rel.removeprefix("data/")
            ids = {uid for candidate, uid, _ in self.cache.search(client, {"originalPath": absolute})
                   if candidate == rel}
            if len(ids) > 1:
                raise ImmichError("Immich 同一路径存在多个资产，已取消删除，请检查外部库索引")
            if not ids:
                return None
            asset = self._asset(client, ids.pop())
            if self._relative(asset) != rel:
                raise ImmichError("Immich 原件路径已变化，请同步索引后重试")
            return asset

        # Incremental sync can index the published file before its gallery mirror
        # exists. Reuse that link only after checking both the inode and the UUID.
        source = self._site_original(row, local) if missing_conn is not None else None
        if source:
            cached = missing_conn.execute("select remote,identity from links where path=?", (source,)).fetchone()
            if cached:
                if cached[1] != _identity(local.stat()):
                    raise ImmichError("站点原文件已变化，已取消删除，请重新检测 Immich 索引")
                asset = self._asset(client, cached[0], missing=True)
                if asset and self._relative(asset) == source:
                    return asset
        exact = lookup(path)
        if exact:
            return exact
        if missing_conn is None:
            source = self._site_original(row, local)
        if source and (asset := lookup(source)):
            return asset
        if row["media_type"] == "livephoto":
            raise ImmichError("Immich 未确认实况视频配对，请扫描外部库并同步索引后重试")
        raise ImmichError(f"第 {row['pair_index']} 项未匹配到唯一原件，已取消删除，请检查 Immich 外部库索引")

    def _asset(self, client, remote, *, missing=False):
        asset = self._request(client, "GET", f"/assets/{UUID(remote)}", allow_missing=missing)
        if asset is None:
            return None
        return self._validate_asset(asset, remote)

    def _validate_asset(self, asset, remote):
        if (asset.get("id") != remote or asset.get("libraryId") != self.cache.library
                or not str(asset.get("originalPath") or "").startswith(self.cache.prefix)
                or asset.get("isOffline") or not isinstance(asset.get("isTrashed"), bool)):
            raise ImmichError("资产离线、已移动或不属于指定外部库，未继续操作")
        return asset

    def _relative(self, asset):
        return "data/" + asset["originalPath"][len(self.cache.prefix):]

    def _records(self, folder=None, pair=None):
        with self.db.read_connect() as db:
            if folder is None:
                rows = db.execute("select * from main.immich_recycle where retired=0")
            else:
                rows = db.execute("select * from main.immich_recycle where folder_name=? and pair_index=?",
                                  (folder, pair))
            return [dict(r) for r in rows]

    def items(self):
        with self.db.read_connect() as db:
            rows = db.execute("""select r.folder_name,r.pair_index,r.origin,r.noted,f.title,f.subscription_name
                from main.immich_recycle r left join folders f on f.folder_name=r.folder_name
                where r.retired=0 group by r.folder_name,r.pair_index order by r.noted desc""")
            return [dict(row) for row in rows]

    def _pull_trash(self, client):
        # Query only the trash, including items deleted while this instance was off.
        previous = defaultdict(list)
        for row in self._records():
            previous[row["remote"]].append(row)
        seen = set()
        additions, restored, retired = [], set(), set()
        for rel, remote, asset in self.cache.search(client, {"trashedAfter": "1970-01-01T00:00:00Z"}):
            if not asset.get("isTrashed"):
                continue
            seen.add(remote)
            if asset.get("isOffline") or remote in previous:
                continue
            local = self.cache._regular(rel)
            if not local:
                continue
            paths = [rel]
            if rel.startswith("data/sites/"):
                paths += self._mirrors(rel, local)
            with self.db.read_connect() as db:
                for path in paths:
                    rows = db.execute("""select folder_name,pair_index from assets where rel_path=?
                        and ((media_type='image' and ?='IMAGE') or (media_type in ('video','livephoto') and ?='VIDEO'))""",
                        (path, asset.get("type"), asset.get("type"))).fetchall()
                    for folder, pair in rows:
                        additions.append((remote, folder, pair, rel, now_iso(), "Immich"))
        for remote, rows in previous.items():
            if remote in seen:
                continue
            asset = self._asset(client, remote, missing=True)
            if asset is None:
                # Immich can reject access to a purged id. Confirm against the original path
                # before retiring the entry. No response ever authorizes a local unlink.
                path = self.cache.prefix + rows[0]["remote_path"].removeprefix("data/")
                check = self.cache.search(client, {"originalPath": path, "withDeleted": True})
                if not any(uid == remote for _, uid, _ in check):
                    retired.add(remote)
            elif (not asset["isTrashed"] and all(self._relative(asset) == r["remote_path"] for r in rows)
                  and self.cache._regular(self._relative(asset))):
                restored.add(remote)
        return additions, restored, retired

    def _apply(self, additions, restored=(), retired=()):
        if not (additions or restored or retired):
            with self.db.read_connect() as db:
                dirty = db.execute("select 1 from main.immich_recycle_dirty limit 1").fetchone()
            if dirty:
                self.repair_indexes()
                self.revision = uuid4().hex
            return
        with self.db._write_lock:
            with self.db.connect() as db:
                for remote, folder, pair, path, noted, origin in additions:
                    db.execute("""insert or replace into main.immich_recycle
                        (remote,folder_name,pair_index,remote_path,noted,origin) values(?,?,?,?,?,?)""",
                        (remote, folder, pair, path, noted, origin))
                    db.execute("insert or ignore into main.immich_recycle_dirty values(?)", (folder,))
                for remote in restored:
                    db.execute("""insert or ignore into main.immich_recycle_dirty
                        select folder_name from main.immich_recycle where remote=?""", (remote,))
                    db.execute("delete from main.immich_recycle where remote=?", (remote,))
                for remote in retired:
                    db.execute("update main.immich_recycle set retired=1 where remote=?", (remote,))
            self.repair_indexes()
            self.revision = uuid4().hex

    def repair_indexes(self):
        self.db.reload_recycled_pairs()
        with self.db.read_connect() as db:
            dirty = [r[0] for r in db.execute("select folder_name from main.immich_recycle_dirty")]
            self.count = db.execute("""select count(*) from (select 1 from main.immich_recycle
                where retired=0 group by folder_name,pair_index)""").fetchone()[0]
        for name in dirty:
            folder = self.db.get_folder(name)
            if folder:
                self.cache.manager.indexer._replace_gallery_index(folder, self.db.list_assets_for_folder(name))
            with self.db.connect() as db:
                db.execute("delete from main.immich_recycle_dirty where folder_name=?", (name,))
        if dirty:
            self.db.refresh_sidebar_count_cache(["all", "favorites", "livephoto", "video"])

    def _directory_assets(self, client, paths):
        """Fetch candidates, never deletion authority. A path prefix alone is not a match."""
        if len(paths) < 3:
            return {}
        parents = {path.rsplit("/", 1)[0] + "/" for path in paths}
        if len(parents) > 4 or any(parent.count("/") < 3 for parent in parents):
            return {}
        results = defaultdict(dict)
        for parent in parents:
            absolute = self.cache.prefix + parent.removeprefix("data/")
            for path, uid, asset in self.cache.search(client, {"originalPath": absolute, "withDeleted": True}):
                if path in paths:
                    results[path][uid] = asset
        return {path: next(iter(by_id.values())) for path, by_id in results.items() if len(by_id) == 1}

    def _site_paths(self, rows):
        """Resolve a post's site originals in two queries instead of scanning assets per image."""
        post = re.fullmatch(r"site_(\d+)_(\d+)_.*", rows[0]["folder_name"], re.S)
        if not post:
            return {}
        originals, mirrors = defaultdict(set), defaultdict(set)
        with self.db.read_connect() as db:
            for name, rel in db.execute("""select s.filename,s.rel_path from site_assets s
                    join site_posts p on p.id=s.post_id where p.source_id=? and p.id=?
                    and s.status='ready' and s.media_type='image'
                    and not exists (select 1 from site_assets other where other.rel_path=s.rel_path
                        and other.status='ready' and other.id<>s.id)""", post.groups()):
                if rel and rel.startswith("data/sites/"):
                    originals[name].add(rel)
            for name, rel in db.execute("""select filename,rel_path from assets
                    where folder_name glob ? and media_type='image'""", ("site_%s_%s_*" % post.groups(),)):
                mirrors[re.sub(r"^\d{3,}__", "", name)].add(rel)
        paths = {}
        for row in rows:
            name = re.sub(r"^\d{3,}__", "", row["filename"])
            if len(originals[name]) == 1 and mirrors[name] == {row["rel_path"]}:
                paths[row["rel_path"]] = next(iter(originals[name]))
        return paths

    def _prefetch_images(self, client, rows):
        # Mixed media and motion pairs keep the per-ID path and all pairing checks.
        if len(rows) < 3 or any(row["media_type"] != "image" for row in rows):
            return {}
        sites = self._site_paths(rows)
        rels = {row["rel_path"]: sites.get(row["rel_path"], row["rel_path"]) for row in rows}
        batch = self._directory_assets(client, set(rels.values()))
        if not batch:
            return {}
        identities = self.cache.regular_identities(set(rels) | set(rels.values()))
        result = {}
        for path, rel in rels.items():
            asset = batch.get(rel)
            if not asset or not all(k in asset for k in (
                    "isOffline", "isEdited", "isTrashed", "visibility", "livePhotoVideoId", "type")):
                continue
            identity = identities.get(path)
            if not identity or identity != identities.get(rel):
                continue
            result[path] = self._validate_asset(asset, asset["id"]), identity
        return result

    def _read_targets(self, client, targets):
        batch = self._directory_assets(client, {row[3] for row in targets})
        checked = {}
        for uid, _, _, path, *_ in targets:
            if uid not in checked:
                asset = batch.get(path)
                if (asset and asset.get("id") == uid and "isOffline" in asset
                        and isinstance(asset.get("isTrashed"), bool)):
                    checked[uid] = self._validate_asset(asset, uid)
                else:
                    checked[uid] = self._asset(client, uid)
            if self._relative(checked[uid]) != path:
                raise ImmichError("回收站原件路径已变化，请重新核对")
        return checked

    def _targets(self, client, conn, assets):
        batch = self._prefetch_images(client, assets)
        repairs = []
        new_links = {}
        groups = defaultdict(list)
        for row in assets:
            groups[row["pair_index"]].append(row)
        targets = []
        checked = {}
        for pair, rows in groups.items():
            linked_motion = None
            for row in sorted(rows, key=lambda r: r["media_type"] != "image"):
                path = row["rel_path"]
                prefetched, identity = batch.get(path, (None, None))
                local = self.cache._media_path(path) if prefetched else self.cache._regular(path)
                if not local:
                    raise ImmichError("原文件缺失，已取消整次操作")
                if local.parent.name == ".covers" and any(r["media_type"] == "video" for r in rows):
                    continue
                link = conn.execute("select remote,identity from links where path=?", (path,)).fetchone()
                if row["media_type"] == "livephoto" and linked_motion:
                    motion = self._asset(client, linked_motion)
                    if self._relative(motion) != path or motion.get("type") != "VIDEO":
                        raise ImmichError("实况配对与 Immich 不一致")
                    continue
                if not identity:
                    identity = _identity(local.stat())
                if link and link[1] != identity:
                    raise ImmichError(f"第 {pair} 项原文件已变化，已取消删除，请重新检测 Immich 索引")
                if prefetched and (not link or prefetched["id"] == link[0]):
                    asset = prefetched
                    remote, rel = asset["id"], self._relative(asset)
                    if not link:
                        source_link = conn.execute("select remote,identity from links where path=?", (rel,)).fetchone()
                        if source_link and source_link[1] != identity:
                            raise ImmichError("站点原文件已变化，已取消删除，请重新检测 Immich 索引")
                        new_links[path] = (remote, identity, rel)
                elif not link:
                    asset = self._original_for_preview(client, row, local, missing_conn=conn)
                    remote, rel = asset["id"], self._relative(asset)
                    new_links[path] = (remote, identity, rel)
                else:
                    remote = link[0]
                    if remote not in checked:
                        checked[remote] = self._asset(client, remote)
                    asset = checked[remote]
                    rel = self._relative(asset)
                if link and rel != path and asset is not prefetched:
                    source = self.cache._regular(rel)
                    if (row["media_type"] != "image" or not source or not rel.startswith("data/sites/")
                            or self._mirrors(rel, source) != [path]):
                        asset = self._original_for_preview(client, row, local)
                        remote, rel = asset["id"], self._relative(asset)
                        if _identity(local.stat()) != link[1]:
                            raise ImmichError("核对期间原文件已变化，请同步索引后重试")
                        repairs.append((remote, path, link[0], link[1]))
                if asset.get("type") != ("IMAGE" if row["media_type"] == "image" else "VIDEO"):
                    raise ImmichError("Immich 媒体类型不匹配")
                if asset.get("livePhotoVideoId"):
                    if not any(r["media_type"] == "livephoto" for r in rows):
                        raise ImmichError("Immich 含额外的实况视频，无法确认配对")
                    linked_motion = asset["livePhotoVideoId"]
                if asset["isTrashed"]:
                    raise ImmichError("Immich 中已有项目在回收站，请先同步")
                if not self.previewable(asset):
                    raise ImmichError("Immich 资产已编辑或不可见，请核对后再删除")
                targets.append((remote, row["folder_name"], pair, rel, now_iso(), "ZZS"))
        if repairs or new_links:
            identities = self.cache.regular_identities(set(new_links) | {v[2] for v in new_links.values()})
            for path, (_, identity, rel) in new_links.items():
                if identities.get(path) != identity or identities.get(rel) != identity:
                    raise ImmichError("核对期间原文件已变化，已取消删除")
            with conn:
                conn.executemany("update links set remote=? where path=? and remote=? and identity=?", repairs)
                conn.executemany("insert into links(path,remote,identity) values(?,?,?)",
                                 ((path, uid, identity) for path, (uid, identity, _) in new_links.items()))
        return targets

    @contextmanager
    def _mutation(self):
        if not self.cache.lock.acquire(timeout=30):
            raise ImmichError("正在处理 Immich 任务，请稍后重试")
        try:
            yield
        finally:
            self.cache.lock.release()

    def reconcile_move(self, targets):
        """After a lost response, check the original UUIDs. Never replay an ambiguous DELETE."""
        with self._mutation(), self.cache._client(recycle=True) as client:
            self._check_source()
            checked = self._read_targets(client, targets)
            confirmed = [row for row in targets if checked[row[0]]["isTrashed"]]
            self._apply(confirmed)
            if len(confirmed) != len(targets):
                raise ImmichError("上次移入请求中断，部分原件未确认进回收站，请核对后重试")
            return {"ok": True, "linked": True, "message": "已核对 Immich 回收站",
                    "trash_count": self.count, "trash_revision": self.revision,
                    "remove_empty_folder": not self.db.visible_assets(self.db.list_assets_for_folder(targets[0][1]))}

    def move(self, folder, pairs=None, *, before_send=None):
        with self._mutation():
            self._check_source()
            if not self.enabled:
                raise ImmichError("联动状态已改变，请刷新页面")
            visible = self.db.visible_assets(self.db.list_assets_for_folder(folder))
            assets = [a for a in visible if pairs is None or a["pair_index"] in pairs]
            if not assets or (pairs and {a["pair_index"] for a in assets} != pairs):
                raise ImmichError("内容已变化，请刷新后重试")
            with self.cache._client(recycle=True) as client, closing(sqlite3.connect(self.cache.path)) as conn:
                self._policy(client)
                targets = self._targets(client, conn, assets)
                ids = sorted({row[0] for row in targets})
                if not ids:
                    raise ImmichError("没有可联动的媒体")
                current = self.db.visible_assets(self.db.list_assets_for_folder(folder))
                if {(a["id"], a["rel_path"]) for a in current} != {(a["id"], a["rel_path"]) for a in visible}:
                    raise ImmichError("操作期间贴文已变化，请刷新后重新确认")
                if before_send:
                    before_send(targets)
                self._request(client, "DELETE", "/assets", data={"ids": ids, "force": False})
                # Never resubmit DELETE. Retry only the read of a not-yet-
                # confirmed asset when Immich is still reflecting the move.
                pending = targets
                for delay in (0, 0.12, 0.35):
                    if delay:
                        time.sleep(delay)
                    verified = self._read_targets(client, pending)
                    pending = [row for row in pending if not verified[row[0]]["isTrashed"]]
                    if not pending:
                        break
                if pending:
                    self.next_check = 0
                    raise ImmichError("Immich 尚未确认移入，请同步回收站后再核对")
                previous_revision = self.revision
                self._apply(targets)
            return {"ok": True, "message": "已移入 Immich 回收站", "linked": True,
                    "previous_trash_revision": previous_revision, "trash_revision": self.revision,
                    "trash_count": self.count,
                    "remove_empty_folder": len(visible) == len(assets),
                    "sidebar_counts": self.db.get_sidebar_count_cache()}

    def restore(self, folder, pair):
        with self._mutation():
            self._check_source()
            if not self.enabled:
                raise ImmichError("回收站联动未启用")
            rows = self._records(folder, pair)
            if not rows or any(r["retired"] for r in rows):
                raise ImmichError("项目已变化，请先同步回收站")
            ids = []
            with self.cache._client(recycle=True) as client:
                for row in rows:
                    asset = self._asset(client, row["remote"])
                    if self._relative(asset) != row["remote_path"] or not self.cache._regular(row["remote_path"]):
                        raise ImmichError("原文件缺失或路径已改变，无法恢复")
                    if asset["isTrashed"]:
                        ids.append(row["remote"])
                if ids:
                    self._request(client, "POST", "/trash/restore/assets", data={"ids": ids})
                    if any(self._asset(client, remote)["isTrashed"] for remote in ids):
                        raise ImmichError("Immich 尚未确认恢复，请同步后重试")
                self._apply([], [r["remote"] for r in rows])
            return {"ok": True, "message": "已从 Immich 回收站恢复"}

