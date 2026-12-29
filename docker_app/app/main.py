from __future__ import annotations

from contextlib import asynccontextmanager
import random
import re
import time
from pathlib import Path
from typing import Any
from urllib.parse import quote, urlparse

from fastapi import Body, FastAPI, HTTPException, Request
from fastapi.responses import HTMLResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles
from fastapi.templating import Jinja2Templates
from fastapi.concurrency import run_in_threadpool
import requests

from app.config import load_config
from app.db import Database
from app.theme import DEFAULT_THEME as UI_THEME_DEFAULTS
from app.theme import THEME_BOUNDS as UI_THEME_BOUNDS
from app.theme import css_renderer as css_theme_renderer
from app.theme import normalize as normalize_ui_theme
from app.theme import page_tint as ui_page_tint
from app.theme import revision as ui_theme_revision
from app.services.bilibili import BilibiliAuthService
from app.services.cleanup import CleanupService
from app.services.duplicates import DuplicateService
from app.services.waiting import WaitingPool
from app.services.deletion_queue import DeletionQueue
from app.services.gallery import GalleryService
from app.services.http_compression import GalleryCompressionMiddleware
from app.services.creators import attach_creators
from app.services.random_browse import RandomBrowseError, RandomFeedExpired
from app.services.legacy_import import LegacyImporter
from app.services.livephoto import LivePhotoError
from app.services.media_indexer import MediaIndexer
from app.services.puller import PullManager
from app.services.scheduler import SchedulerService
from app.services.site_syncer import SiteSyncManager
from app.services.xhs.routes import create_router as create_xhs_router
from app.services.xhs.sync import XhsSyncService
from app.services.xhs.manager import XhsManager
from app.services.xhs.archive import migrate_archive
from app.services.xhs.covers import migrate_video_covers
from app.services.site_mirrors import migrate_site_mirrors
from app.services.immich_stacks import start_immich_stacks
from app.services.immich_cache import ImmichCache
from app.services.memory_reclaim import main_heap
from app.services.xhs.embedded import EmbeddedWorker
from app.services.xhs.browser import BrowserGateway, create_browser_router
from app.services.xhs.sync import XhsConflict
from app.services.storage import StorageService
from app.services.data_upgrade import DataUpgrade, DataUpgradeMiddleware, storage_instance_lock
from app.services.thumbnailer import ThumbnailService
from app.services.task_priority import TaskPriorityCoordinator, TaskPriorityMiddleware
from app.services.utils import format_pub_time, loads_json
from app.services.intranet import (
    DEFAULT_CONFIG as INTRANET_DEFAULTS,
    HEALTH_HEADERS,
    HEALTH_GIF,
    browser_config,
    ensure_config,
    is_local_host,
    read_config as read_intranet_config,
    save_config as save_intranet_config,
)
from app.version import APP_NAME, APP_TITLE, APP_VERSION

config = load_config()
task_priority = TaskPriorityCoordinator()
storage = StorageService(config, priority=task_priority)
db = Database(config.database_path)
storage.db = db
immich_cache = ImmichCache(storage)
storage.immich_cache = immich_cache
thumbnailer = ThumbnailService()
indexer = MediaIndexer(db, storage, thumbnailer, priority=task_priority)
cleanup = CleanupService(db, storage, priority=task_priority)
auth = BilibiliAuthService(db)
gallery = GalleryService(db, storage)
duplicates = DuplicateService(db, storage, priority=task_priority)
legacy_importer = LegacyImporter(db, storage, indexer, config.repo_root)
pull_manager = PullManager(db, storage, indexer, cleanup, auth, legacy_importer, priority=task_priority)
site_syncer = SiteSyncManager(db, storage, indexer)
pull_manager.attach_site_syncer(site_syncer)
pull_manager.attach_duplicate_service(duplicates)
data_upgrade = DataUpgrade(db, storage, indexer, pull_manager)
site_syncer.bind_task_queue(pull_manager)
scheduler = SchedulerService(db, pull_manager, site_syncer)
xhs_manager = XhsManager(db, storage, indexer)
deletions = DeletionQueue(pull_manager, xhs_manager, data_upgrade)
embedded_xhs = EmbeddedWorker(config)
xhs_browser = BrowserGateway()
pull_manager.attach_xhs_manager(xhs_manager)
scheduler.xhs.run_sync = xhs_manager.scheduled_sync
scheduler.xhs.ready = xhs_manager.ready
templates = Jinja2Templates(directory=str(config.app_root / "templates"))
AVATAR_REFRESH_INITIAL_DELAY_RANGE = (2.0, 5.0)
AVATAR_REFRESH_BETWEEN_DELAY_RANGE = (6.0, 14.0)
AVATAR_REFRESH_LONG_PAUSE_EVERY = 8
AVATAR_REFRESH_LONG_PAUSE_RANGE = (35.0, 75.0)
AVATAR_REFRESH_RISK_BACKOFF_RANGE = (90.0, 180.0)
AVATAR_REFRESH_RISK_KEYWORDS = ("验证码", "风控", "安全", "captcha", "-352", "412")
AVATAR_CACHE_MAX_BYTES = 5 * 1024 * 1024
def _suspend_for_data_upgrade():
    deletions.drain_unlikes()
    xhs_browser.revoke()
    scheduler.suspend_for_maintenance()


def _start_workers():
    if storage.waiting is None:
        storage.waiting = WaitingPool(storage)
        storage.waiting.start()
    deletions.start()
    scheduler.start()


data_upgrade.before_run = _suspend_for_data_upgrade
data_upgrade.after_run = _start_workers


class CacheControlStaticFiles(StaticFiles):
    def __init__(self, *args: Any, cache_control: str, private_dir: Path | None = None, **kwargs: Any) -> None:
        super().__init__(*args, **kwargs)
        self.cache_control = cache_control
        self.private_dir = private_dir.resolve() if private_dir else None

    def lookup_path(self, path: str):
        full_path, stat_result = super().lookup_path(path)
        # A viewer opened before the move may still request the old original URL.
        if not stat_result and self.private_dir and path.startswith("data/Waiting/"):
            suffix = path.removeprefix("data/Waiting/")
            if suffix.startswith(("images/", "livephoto/", "sites/")) and ".." not in Path(suffix).parts:
                full_path, stat_result = super().lookup_path("data/" + suffix)
        if full_path and self.private_dir and Path(full_path).resolve().is_relative_to(self.private_dir):
            return '', None
        return full_path, stat_result

    async def get_response(self, path: str, scope: dict[str, Any]):
        response = await super().get_response(path, scope)
        if response.status_code in {200, 304}:
            response.headers.setdefault("Cache-Control", self.cache_control)
        return response


@asynccontextmanager
async def lifespan(app: FastAPI):
    storage.ensure()
    with storage_instance_lock(config.config_dir):
        ensure_config(config.config_dir)
        stop_stacks = None
        stop_reclaim = None
        try:
            db.init()
            immich_cache.load(pull_manager)
            db.keep_hot()
            with db.connect() as conn:
                data_upgrade.version = conn.execute('select version from data_layout where id=1').fetchone()[0]
            if not data_upgrade.blocked:
                await run_in_threadpool(migrate_archive, db, storage)
                await run_in_threadpool(migrate_video_covers, db, storage)
                await run_in_threadpool(migrate_site_mirrors, db, storage)
            if embedded_xhs.enabled:
                xhs_manager.worker = await run_in_threadpool(embedded_xhs.start)
            xhs_manager.recover()
            thumbnailer.apply_settings(db.get_settings())
            if not data_upgrade.blocked:
                _start_workers()
                pull_manager.start_startup_sync()
                stop_stacks = start_immich_stacks(
                    config, lambda: data_upgrade.blocked or pull_manager.status().get("running")
                    or site_syncer.status().get("running"))
                stop_reclaim = main_heap.start(task_priority.idle_for)
            yield
        finally:
            await run_in_threadpool(deletions.stop)
            if storage.waiting:
                storage.waiting.executor.shutdown(wait=True)
                storage.waiting = None
            if stop_reclaim:
                stop_reclaim()
            if stop_stacks:
                stop_stacks()
            try:
                scheduler.shutdown()
            finally:
                xhs_browser.revoke()
                if embedded_xhs.enabled:
                    await run_in_threadpool(embedded_xhs.stop)
                db.close()


app = FastAPI(title=APP_TITLE, lifespan=lifespan)
app.include_router(create_xhs_router(lambda: XhsSyncService(db), lambda: scheduler.reload_xhs(), lambda: xhs_manager,
                                   browser_gateway=xhs_browser))
app.include_router(create_browser_router(xhs_browser, lambda: xhs_manager.worker))
app.add_middleware(TaskPriorityMiddleware, coordinator=task_priority)
app.add_middleware(GalleryCompressionMiddleware)


app.add_middleware(DataUpgradeMiddleware, upgrade=data_upgrade, templates=templates, app_title=APP_NAME)
app.mount(
    "/static",
    CacheControlStaticFiles(
        directory=str(config.app_root / "static"),
        cache_control="public, max-age=31536000, immutable",
    ),
    name="static",
)
app.mount(
    "/storage",
    CacheControlStaticFiles(
        directory=str(config.storage_root),
        private_dir=config.config_dir,
        check_dir=False,
        cache_control="public, max-age=900",
    ),
    name="storage",
)

# 可换肤的样式表白名单：基准色板留在磁盘上（蓝紫），浏览器请求 /theme/<name> 时才派生。
THEMEABLE_STYLESHEETS = {
    name: (config.app_root / "static" / name)
    for name in ("app.css", "liquid-glass.css", "intranet.css")
}


def resolve_ui_theme(settings: dict[str, Any] | None = None) -> dict[str, float]:
    """当前生效的配色参数。非法输入一律退回默认值，保证样式表永远渲染得出来。"""
    if settings is None:
        settings = db.get_settings()
    try:
        return normalize_ui_theme(settings.get("ui_theme"))
    except ValueError:
        return dict(UI_THEME_DEFAULTS)


@app.get("/theme/{name}")
def themed_stylesheet(name: str) -> Response:
    path = THEMEABLE_STYLESHEETS.get(name)
    if path is None or not path.is_file():
        raise HTTPException(status_code=404, detail="样式表不存在")
    payload, _ = css_theme_renderer.render(path, resolve_ui_theme())
    # URL 上的 th= 已带配色指纹，参数一改 URL 就变，所以可以放心长缓存。
    return Response(
        content=payload,
        media_type="text/css; charset=utf-8",
        headers={"Cache-Control": "public, max-age=31536000, immutable", "Vary": "Accept-Encoding"},
    )


@app.get("/", response_class=HTMLResponse)
def index(request: Request) -> HTMLResponse:
    settings = db.get_settings()
    theme = resolve_ui_theme(settings)
    theme_rev = ui_theme_revision(theme)
    theme_color = ui_page_tint(theme)
    network = browser_config(config.config_dir, settings)
    origin = network["origin"]
    target = urlparse(origin or "")
    current_port = request.url.port or (443 if request.url.scheme == "https" else 80)
    target_port = target.port or (443 if target.scheme == "https" else 80)
    is_target = request.url.scheme == target.scheme and request.url.hostname == target.hostname and current_port == target_port
    needs_probe = (origin and network["auto"] and not is_target
                   and request.cookies.get("gallery_intranet_checked") != quote(origin, safe=""))
    needs_http = network["http_enabled"] and request.url.scheme == "https" and not is_target
    if (needs_probe or needs_http) and request.query_params.get("_gallery_skip_intranet") != "1":
        fallback = request.url.include_query_params(_gallery_skip_intranet="1")
        return templates.TemplateResponse(
            request=request,
            name="intranet_preflight.html",
            context={"intranet_origin": origin, "app_version": APP_VERSION,
                     "network_config": network,
                     "app_title": settings.get("app_title") or APP_NAME,
                     "theme_rev": theme_rev,
                     "theme_color": theme_color,
                     "fallback_url": f"{fallback.path}?{fallback.query}"},
            headers={"Cache-Control": "no-store"},
        )
    return templates.TemplateResponse(
        request=request,
        name="index.html",
        context={
            "app_title": settings.get("app_title") or APP_TITLE,
            "app_name": APP_NAME,
            "app_version": APP_VERSION,
            "theme_rev": theme_rev,
            "theme_color": theme_color,
            "network_config": network,
            "intranet_access": "local" if is_local_host(request.url.hostname or "") else "external",
            "initial_ui_settings": {
                "pending_deletions": deletions.status()["pending"],
                "deletion_scope": db._dataset_id or "",
                "immich_enabled": immich_cache.enabled,
                "immich_configured": immich_cache.configured,
                "immich_linked": immich_cache.sync.enabled,
                "app_title": settings.get("app_title") or APP_TITLE,
                "gallery_performance_mode": settings.get("gallery_performance_mode"),
                "livephoto_hover_preview": settings.get("livephoto_hover_preview"),
                "video_hover_preview": settings.get("video_hover_preview"),
                "video_default_volume": settings.get("video_default_volume", 0),
                "video_default_loop": settings.get("video_default_loop", True),
                "wide_single_cover": bool(settings.get("wide_single_cover", False)),
                "hover_multi_cover": bool(settings.get("hover_multi_cover", False)),
                "gallery_default_random": settings.get("gallery_default_random", False),
                "random_cover_enabled": bool(settings.get("random_cover_enabled", True)),
                "auto_load_enabled": bool(settings.get("auto_load_enabled", True)),
            },
        },
        headers={"Cache-Control": "no-store"},
    )


@app.get("/intranet/health")
def intranet_health() -> JSONResponse:
    return JSONResponse({"ok": True, "service": "biligalleryrc"}, headers=HEALTH_HEADERS)


@app.options("/intranet/health")
def intranet_health_options() -> Response:
    return Response(status_code=204, headers=HEALTH_HEADERS)


@app.get("/intranet/health.gif")
def intranet_health_gif() -> Response:
    return Response(HEALTH_GIF, media_type="image/gif", headers=HEALTH_HEADERS)


@app.options("/intranet/health.gif")
def intranet_health_gif_options() -> Response:
    return Response(status_code=204, headers=HEALTH_HEADERS)


@app.get("/api/health")
def health() -> dict[str, Any]:
    status = pull_manager.status()
    return {
        "ok": True,
        "app": app.title,
        "status": status,
        "immich_cache": immich_cache.status(),
        "pending_deletions": deletions.status()["pending"],
        "site_status": site_syncer.status(),
        "site_stats": db.site_stats(),
        "sidebar_counts": db.get_sidebar_count_cache(),
        "gallery_index": status['gallery_index'],
        "task_priority": task_priority.snapshot(),
        "main_memory": main_heap.snapshot(),
    }


@app.get("/api/sidebar-counts")
def sidebar_counts() -> dict[str, Any]:
    return db.get_sidebar_count_cache()


@app.post("/api/sidebar-counts/refresh")
def refresh_sidebar_counts(payload: dict[str, Any] = Body(default={})) -> dict[str, Any]:
    keys = payload.get("keys")
    if keys is not None and not isinstance(keys, list):
        raise HTTPException(status_code=400, detail="keys 必须是数组")
    normalized_keys = [str(key) for key in keys] if keys else None
    if not immich_cache.enabled and (normalized_keys is None or "duplicates" in normalized_keys):
        duplicates.list_groups()
    db_keys = [key for key in (normalized_keys or []) if key != "duplicates"]
    if normalized_keys is None or db_keys:
        db.refresh_sidebar_count_cache(db_keys if normalized_keys is not None else None)
    return db.get_sidebar_count_cache()


@app.get("/api/gallery/immich/{asset_id}")
def immich_thumbnail(asset_id: int, size: str = "thumbnail") -> Response:
    return immich_cache.thumbnail(asset_id, size)


@app.get("/api/gallery/items")
def get_gallery_items(
    category: str = "all",
    year: str | None = None,
    month: str | None = None,
    start_month: str | None = None,
    end_month: str | None = None,
    subscription_uids: str | None = None,
    source_kind: str = "all",
    search_query: str | None = None,
    search_mode: str = "hybrid",
    view_mode: str = "folder",
    sort_order: str | None = None,
    page: int = 1,
    page_size: int = 24,
    random_seed: str | None = None,
) -> dict[str, Any]:
    try:
        return immich_cache.with_placeholders(gallery.get_gallery_items(
            category=category,
            year=year,
            month=month,
            start_month=start_month,
            end_month=end_month,
            subscription_uids=[item for item in (subscription_uids or "").split(",") if item],
            source_kind=source_kind,
            search_query=search_query,
            search_mode=search_mode,
            page=page,
            page_size=page_size,
            view_mode=view_mode,
            sort_order=sort_order,
            random_seed=random_seed,
        ))
    except RandomBrowseError as exc:
        return JSONResponse({"detail": str(exc), "random_feed_expired": isinstance(exc, RandomFeedExpired)}, status_code=409)


@app.get("/api/gallery/meta")
def get_gallery_meta() -> dict[str, Any]:
    return gallery.get_gallery_meta()


@app.get("/api/gallery/recent-updates")
def get_recent_updates(limit: int = 50, source_kind: str = "all") -> dict[str, Any]:
    return immich_cache.with_placeholders(gallery.get_recent_updates(limit=max(1, min(50, int(limit))), source_kind=source_kind))


@app.get("/api/gallery/folders/{folder_name}")
def get_folder_detail(folder_name: str) -> dict[str, Any]:
    detail = gallery.get_folder_detail(folder_name)
    if detail is None:
        raise HTTPException(status_code=404, detail="动态不存在")
    return immich_cache.with_placeholders(detail)


@app.post("/api/gallery/archive")
def archive_post(payload: dict = Body(...)):
    if "folders" in payload:
        names = payload["folders"]
        if not isinstance(names, list) or not names or not all(isinstance(n, str) and n for n in names):
            raise HTTPException(400, "无效的归档组")
        if not storage.waiting:
            raise HTTPException(409, "待审区尚未就绪")
        return {"queued": storage.waiting.submit_group(names)}
    name = str(payload.get("folder_name") or "")
    if not storage.waiting or not db.get_folder(name):
        raise HTTPException(404, "条目不存在")
    return storage.waiting.submit(name)


@app.post("/api/gallery/archive/status")
def archive_status(payload: dict = Body(...)):
    names = payload.get("folders")
    if not isinstance(names, list) or len(names) > 100 or not all(isinstance(n, str) for n in names):
        raise HTTPException(400, "无效的归档查询")
    results = []
    states = storage.waiting.statuses(names)
    archived = [name for name in names if name not in states]
    assets = {}
    for asset in db.list_assets_for_folders(archived):
        assets.setdefault(asset["folder_name"], []).append(asset)
    for name in names:
        state = states.get(name, {"state": "archived"})
        if state["state"] == "archived":
            folder = db.get_folder(name)
            if folder:
                state["card"] = gallery._folder_card_from_folder(folder, assets.get(name, []))
        results.append({"folder_name": name, **state})
    return {"items": results}


def require_local_duplicates():
    if immich_cache.enabled:
        raise HTTPException(409, "已由 Immich 管理重复内容")


@app.get("/api/duplicates/items")
def duplicate_items(force: bool = False, limit: int = 50, offset: int = 0) -> dict[str, Any]:
    require_local_duplicates()
    if force:
        try:
            pull_manager.start_duplicate_scan()
        except RuntimeError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
    payload = duplicates.list_groups(limit=max(1, min(100, limit)), offset=max(0, offset))
    payload.update(pull_manager.duplicate_scan_state())
    attach_creators(db, [item for group in payload.get("items", []) for item in group.get("items", [])])
    return payload


@app.get("/api/duplicates/groups/{signature}")
def duplicate_group_page(signature: str, limit: int = 8, offset: int = 0) -> dict[str, Any]:
    require_local_duplicates()
    try:
        payload = duplicates.group_page(signature, limit=max(1, min(100, limit)), offset=max(0, offset))
    except RuntimeError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    if payload is None:
        raise HTTPException(status_code=404, detail="重复图片分组不存在")
    attach_creators(db, payload.get("items", []))
    return payload


@app.post("/api/duplicates/{signature}/ignore")
def ignore_duplicate(signature: str, payload: dict[str, Any] = Body(default={})) -> dict[str, Any]:
    require_local_duplicates()
    if payload.get("confirmed") is not True:
        raise HTTPException(status_code=400, detail="忽略重复项需要二次确认")
    try:
        return duplicates.ignore_group(signature)
    except RuntimeError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc


@app.post("/api/duplicates/{signature}/resolve")
def resolve_duplicate(signature: str, payload: dict[str, Any] = Body(...)) -> dict[str, Any]:
    require_local_duplicates()
    if payload.get("confirmed") is not True:
        raise HTTPException(status_code=400, detail="仅保留贴文并删除其余内容需要二次确认")
    keep_folder_name = str(payload.get("keep_folder_name") or "")
    try:
        summary = duplicates.action_summary(signature)
        member = duplicates.group_member(signature, keep_folder_name)
        if not member or not member.get("can_keep_only"):
            raise RuntimeError("所选贴文不能完整保留本组内容，请使用仅清理重复或逐条处理")
        return pull_manager.start_duplicate_resolve(signature, keep_folder_name, expected_generation=summary["action_revision"])
    except RuntimeError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


@app.post("/api/duplicates/{signature}/cleanup")
def cleanup_duplicate_images(signature: str, payload: dict[str, Any] = Body(...)) -> dict[str, Any]:
    require_local_duplicates()
    if payload.get("confirmed") is not True:
        raise HTTPException(status_code=400, detail="仅清理重复图片需要二次确认")
    try:
        summary = duplicates.action_summary(signature)
        if not summary["cleanup_target_count"]:
            raise HTTPException(status_code=400, detail="此分组没有可清理的重复图片")
        result = pull_manager.start_duplicate_cleanup(signature, expected_generation=summary["action_revision"])
        return {**result, "target_count": summary["cleanup_target_count"]}
    except RuntimeError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


@app.post("/api/duplicates/{signature}/folders/{folder_name}/trash")
def trash_duplicate_folder(signature: str, folder_name: str) -> dict[str, Any]:
    require_local_duplicates()
    if duplicates.group_member(signature, folder_name) is None:
        raise HTTPException(status_code=404, detail="重复贴文不存在或已经处理")
    return pull_manager.start_duplicate_trash(signature, folder_name)


@app.post("/api/gallery/folders/{folder_name}/favorite")
def toggle_favorite(folder_name: str, payload: dict[str, Any] = Body(default={})) -> dict[str, Any]:
    folder = db.get_folder(folder_name)
    if not folder:
        raise HTTPException(status_code=404, detail="动态不存在")
    favorite = bool(payload.get("favorite", not bool(folder.get("is_favorite"))))
    db.set_folder_favorite(folder_name, favorite)
    sidebar_counts = db.refresh_sidebar_count_cache(["all", "favorites", "livephoto"])
    return {"ok": True, "favorite": favorite, "message": "已加入收藏" if favorite else "已取消收藏", "sidebar_counts": sidebar_counts}


@app.get("/api/site-sources")
def list_site_sources() -> dict[str, Any]:
    stats_by_source = db.site_source_content_stats()
    return {
        "items": [
            {
                **source,
                **stats_by_source.get(int(source["id"]), {"post_count": 0, "asset_count": 0}),
            }
            for source in db.list_site_sources()
        ]
    }


@app.get("/api/site-sources/export")
def export_site_sources() -> JSONResponse:
    return JSONResponse(
        db.export_site_sources(),
        headers={"Content-Disposition": 'attachment; filename="site-sources.json"'},
    )


@app.post("/api/site-sources/import")
def import_site_sources(payload: dict[str, Any] = Body(...)) -> dict[str, Any]:
    try:
        result = db.import_site_sources(payload)
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return {"ok": True, **result}


@app.post("/api/site-sources/suggest")
def suggest_site_source(payload: dict[str, Any] = Body(...)) -> dict[str, Any]:
    if not payload.get("entry_url"):
        raise HTTPException(status_code=400, detail="请输入入口 URL")
    try:
        return {"ok": True, "suggestion": site_syncer.suggest_source(payload)}
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/site-sources")
def create_site_source(payload: dict[str, Any] = Body(...)) -> dict[str, Any]:
    if not payload.get("entry_url"):
        raise HTTPException(status_code=400, detail="请输入入口 URL")
    try:
        return {"ok": True, "message": "站点来源已保存", "item": db.create_site_source(payload)}
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.put("/api/site-sources/{source_id}")
def update_site_source(source_id: int, payload: dict[str, Any] = Body(...)) -> dict[str, Any]:
    try:
        item = db.update_site_source(source_id, payload)
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    if not item:
        raise HTTPException(status_code=404, detail="站点来源不存在")
    return {"ok": True, "message": "站点来源已更新", "item": item}


@app.delete("/api/site-sources/{source_id}")
def delete_site_source(source_id: int) -> dict[str, Any]:
    if not db.delete_site_source(source_id):
        raise HTTPException(status_code=404, detail="站点来源不存在")
    return {"ok": True, "message": "站点来源已删除"}


@app.post("/api/site-sources/{source_id}/clear-delete")
def clear_delete_site_source(source_id: int) -> dict[str, Any]:
    if immich_cache.sync.enabled:
        raise HTTPException(status_code=409, detail="清空站点会直接删除原文件，请先关闭 Immich 回收站联动")
    source = db.get_site_source(source_id)
    if not source:
        raise HTTPException(status_code=404, detail="站点来源不存在")
    folders = db.list_site_gallery_folders(source_id)
    result = db.clear_site_source_and_gallery(source_id)
    removed_files = 0
    for folder in folders:
        removed_files += storage.remove_folder_assets(folder["folder_name"])
    removed_files += storage.remove_site_source_assets(source.get("slug") or source.get("name") or str(source_id))
    storage_stats = pull_manager.refresh_storage_stats_cache()
    return {
        "ok": True,
        "message": f"已清空并删除站点，移除 {result['posts']} 条贴文和 {result['folders']} 个图库项目",
        "removed_files": removed_files,
        "storage_stats": storage_stats,
        **result,
    }


@app.post("/api/site-sources/{source_id}/sync")
def sync_site_source(source_id: int) -> dict[str, Any]:
    if not db.get_site_source(source_id):
        raise HTTPException(status_code=404, detail="站点来源不存在")
    if db.get_site_source(source_id).get("source_type") == "xhs_likes":
        raise HTTPException(status_code=409, detail="小红书当前支持手工清单导入，自动采集尚未启用")
    return site_syncer.start_sync(source_id)


@app.post("/api/site-sources/{source_id}/validate")
def validate_site_source(source_id: int, payload: dict[str, Any] = Body(default={})) -> dict[str, Any]:
    if not db.get_site_source(source_id):
        raise HTTPException(status_code=404, detail="站点来源不存在")
    if db.get_site_source(source_id).get("source_type") == "xhs_likes":
        raise HTTPException(status_code=409, detail="小红书来源不支持先删除内容的站点全量校验")
    max_pages = payload.get("max_pages")
    try:
        max_pages = max(1, int(max_pages)) if max_pages else None
    except (TypeError, ValueError):
        max_pages = None
    if max_pages:
        return site_syncer.start_full_validation(source_id, max_pages=max_pages)
    return site_syncer.start_full_validation(source_id)


@app.post("/api/site-sources/{source_id}/refresh-icon")
def refresh_site_source_icon(source_id: int) -> dict[str, Any]:
    task_priority.background_checkpoint()
    try:
        item = site_syncer.refresh_site_icon(source_id)
    except RuntimeError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc
    message = "站点图标已刷新" if item.get("icon_url") else "未能获取站点图标，已回退默认样式"
    return {"ok": True, "message": message, "item": item}


@app.post("/api/site-sources/test")
def test_site_source(payload: dict[str, Any] = Body(...)) -> dict[str, Any]:
    try:
        return {"ok": True, "items": site_syncer.test_source(payload)}
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/site-sync")
def sync_all_site_sources() -> dict[str, Any]:
    return site_syncer.start_sync()


@app.get("/api/site-posts")
def list_site_posts(category: str = "all", source_id: int | None = None, q: str = "") -> dict[str, Any]:
    return {"items": db.list_site_posts(category=category, source_id=source_id, q=q)}


@app.get("/api/site-posts/{post_id}")
def get_site_post(post_id: int) -> dict[str, Any]:
    item = db.get_site_post(post_id)
    if not item:
        raise HTTPException(status_code=404, detail="站点贴文不存在")
    assets = db.list_site_assets(post_id)
    for asset in assets:
        asset["url_local"] = f"/storage/{asset['rel_path']}" if asset.get("rel_path") else None
    return {"item": item, "assets": assets}


@app.post("/api/site-posts/{post_id}/favorite")
def toggle_site_post_favorite(post_id: int, payload: dict[str, Any] = Body(default={})) -> dict[str, Any]:
    current = db.get_site_post(post_id)
    if not current:
        raise HTTPException(status_code=404, detail="站点贴文不存在")
    value = bool(payload.get("favorite", not current.get("is_favorite")))
    return {"ok": True, "item": db.set_site_post_flag(post_id, "is_favorite", value)}


@app.post("/api/site-posts/{post_id}/block")
def toggle_site_post_block(post_id: int, payload: dict[str, Any] = Body(default={})) -> dict[str, Any]:
    current = db.get_site_post(post_id)
    if not current:
        raise HTTPException(status_code=404, detail="站点贴文不存在")
    value = bool(payload.get("blocked", not current.get("is_blocked")))
    if value and immich_cache.sync.enabled:
        raise HTTPException(status_code=409, detail="屏蔽会直接清理图库文件，请在图库中将贴文移入 Immich 回收站")
    db.set_site_post_flag(post_id, "is_blocked", value)
    db.set_site_post_status(post_id, "blocked" if value else "ready", "手动屏蔽" if value else None)
    if value:
        for folder_name in db.delete_site_gallery_post(current["source_id"], post_id):
            storage.remove_folder_assets(folder_name)
        pull_manager.refresh_storage_stats_cache()
    return {"ok": True, "item": db.get_site_post(post_id)}


@app.get("/api/site-rules")
def get_site_rules() -> dict[str, Any]:
    return db.get_site_rules()


@app.put("/api/site-rules")
def save_site_rules(payload: dict[str, Any] = Body(...)) -> dict[str, Any]:
    return db.save_site_rules(payload)


@app.get("/api/site-filter/logs")
def site_filter_logs(limit: int = 200) -> dict[str, Any]:
    return {"items": db.list_site_filter_logs(limit=limit)}


@app.post("/api/site-filter/logs/clear")
def clear_site_filter_logs() -> dict[str, Any]:
    removed = db.clear_site_filter_logs()
    return {"ok": True, "message": f"已清理 {removed} 条站点过滤日志", "removed": removed}


def _safe_int(value: Any) -> int:
    try:
        return int(value or 0)
    except (TypeError, ValueError):
        return 0


def _latest_subscription_pull_at() -> str | None:
    latest_at: str | None = None
    for task_type in ("pull", "site-sync"):
        task = db.last_task_run(task_type)
        if not task:
            continue
        candidate = str(task.get("finished_at") or task.get("created_at") or "")
        if candidate and (latest_at is None or candidate > latest_at):
            latest_at = candidate
    return latest_at


def _latest_content_fields(*stats: dict[str, Any]) -> dict[str, Any]:
    latest_ts = 0
    latest_at = ""
    for stat in stats:
        if not stat:
            continue
        candidate_ts = _safe_int(stat.get("latest_content_ts"))
        candidate_at = str(stat.get("latest_content_at") or "")
        if candidate_ts > latest_ts:
            latest_ts = candidate_ts
            latest_at = candidate_at or format_pub_time(candidate_ts)
            continue
        if not latest_ts and candidate_at and candidate_at > latest_at:
            latest_at = candidate_at
    return {
        "latest_content_at": latest_at or None,
        "latest_content_ts": latest_ts,
    }


def _subscription_stats() -> list[dict[str, Any]]:
    if db.gallery_index_ready():
        stats_by_uid = {
            str(item["uid"]): {
                "uid": str(item["uid"]),
                "uname": item.get("uname") or f"UID {item['uid']}",
                "folder_count": int(item.get("folder_count") or 0),
                "image_count": int(item.get("image_count") or 0),
                "livephoto_count": int(item.get("livephoto_count") or 0),
                "asset_count": int(item.get("asset_count") or 0),
                "latest_content_ts": int(item.get("latest_content_ts") or 0),
                "latest_content_at": item.get("latest_content_at"),
            }
            for item in db.subscription_stats_from_index()
        }
    else:
        stats_by_uid = {str(item["uid"]): item for item in db.subscription_stats_from_content()}
    site_stats_by_uid = {
        db.site_subscription_uid(source_id): stat
        for source_id, stat in db.site_source_content_stats().items()
    }
    output = []
    for item in db.list_subscriptions(include_paused=True):
        stat = stats_by_uid.get(str(item["uid"]), {})
        site_stat = site_stats_by_uid.get(str(item["uid"]), {})
        image_total = int(stat.get("image_count") or 0)
        latest_content = _latest_content_fields(stat, site_stat)
        output.append(
            {
                **item,
                "uname": item.get("uname") or stat.get("uname") or f"UID {item['uid']}",
                "icon_url": item.get("avatar_url"),
                "icon_tiny_url": item.get("avatar_tiny_url"),
                "folder_count": stat.get("folder_count", 0),
                "image_count": stat.get("image_count", 0),
                "image_total": image_total,
                "livephoto_count": stat.get("livephoto_count", 0),
                "asset_count": stat.get("asset_count", 0),
                **latest_content,
                "is_site": str(item["uid"]).startswith("site:"),
            }
        )
    existing_uids = {str(item["uid"]) for item in output}
    for source in db.list_site_sources():
        uid = db.site_subscription_uid(source["id"])
        if uid in existing_uids:
            continue
        stat = stats_by_uid.get(uid, {})
        site_stat = site_stats_by_uid.get(uid, {})
        image_total = int(stat.get("image_count") or 0) or int(site_stat.get("asset_count") or 0)
        latest_content = _latest_content_fields(stat, site_stat)
        output.append(
            {
                "uid": uid,
                "uname": source.get("name") or stat.get("uname") or stat.get("name") or uid,
                "status": "active",
                "pull_images": 1,
                "image_min_count": 1,
                "pull_livephoto": 0,
                "include_forwarded": 0,
                "created_at": source.get("created_at"),
                "updated_at": source.get("updated_at"),
                "icon_url": source.get("icon_url"),
                "icon_tiny_url": source.get("icon_tiny_url"),
                "source_id": source.get("id"),
                "source_type": source.get("source_type"),
                "entry_url": source.get("entry_url"),
                "folder_count": stat.get("folder_count", 0) or site_stat.get("post_count", 0),
                "post_count": site_stat.get("post_count", 0),
                "image_count": stat.get("image_count", 0),
                "image_total": image_total,
                "livephoto_count": stat.get("livephoto_count", 0),
                "asset_count": stat.get("asset_count", 0) or site_stat.get("asset_count", 0),
                **latest_content,
                "is_site": True,
            }
        )
        existing_uids.add(uid)
    for uid, stat in sorted(stats_by_uid.items(), key=lambda item: str(item[1].get("uname") or item[0]).lower()):
        if not uid.startswith("site:") or uid in existing_uids:
            continue
        site_stat = site_stats_by_uid.get(uid, {})
        image_total = int(stat.get("image_count") or 0) or int(site_stat.get("asset_count") or 0)
        latest_content = _latest_content_fields(stat, site_stat)
        output.append(
            {
                "uid": uid,
                "uname": stat.get("uname") or stat.get("name") or uid,
                "status": "active",
                "pull_images": 1,
                "image_min_count": 1,
                "pull_livephoto": 0,
                "include_forwarded": 0,
                "icon_url": None,
                "icon_tiny_url": None,
                "folder_count": stat.get("folder_count", 0) or site_stat.get("post_count", 0),
                "post_count": site_stat.get("post_count", 0),
                "image_count": stat.get("image_count", 0),
                "image_total": image_total,
                "livephoto_count": stat.get("livephoto_count", 0),
                "asset_count": stat.get("asset_count", 0) or site_stat.get("asset_count", 0),
                **latest_content,
                "is_site": True,
            }
        )
    return output


def _refresh_subscription_icon_item(current: dict[str, Any], cookie: str | None) -> tuple[dict[str, Any], bool, str | None]:
    task_priority.background_checkpoint()
    uid = str(current["uid"])
    try:
        profile = auth.fetch_up_profile(uid, cookie)
    except RuntimeError as exc:
        item = db.set_subscription_icon(uid, None) or current
        return item, False, str(exc)

    avatar_url = profile.get("face") or None
    if avatar_url:
        avatar_url, avatar_tiny_url = _cache_subscription_avatar(uid, avatar_url, cookie)
        item = db.set_subscription_icon(
            uid, avatar_url, avatar_tiny_url, uname=profile.get("uname") or current.get("uname") or f"UID {uid}",
        )
        if not item:
            return current, False, "订阅不存在"
        return item, True, None

    item = db.set_subscription_icon(uid, None, uname=profile.get("uname") or None) or current
    return item, False, "未能获取 UP 主头像"


def _cache_subscription_avatar(uid: str, avatar_url: str | None, cookie: str | None = None) -> tuple[str | None, str | None]:
    if not avatar_url or not _looks_like_bilibili_avatar_url(avatar_url):
        return avatar_url, None
    parsed = urlparse(avatar_url)
    extension = _avatar_extension(parsed.path)
    target_dir = storage.config.data_dir / "avatars" / "up"
    target_dir.mkdir(parents=True, exist_ok=True)
    target = target_dir / f"{uid}{extension}"
    tiny_target = target_dir / "tiny" / f"{uid}.webp"
    tmp_target = target.with_suffix(f"{target.suffix}.tmp")
    headers = {
        "User-Agent": (
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
            "AppleWebKit/537.36 (KHTML, like Gecko) "
            "Chrome/136.0.0.0 Safari/537.36"
        ),
        "Accept": "image/avif,image/webp,image/png,image/jpeg,image/*,*/*;q=0.8",
        "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
        "Referer": f"https://space.bilibili.com/{uid}/",
        "Connection": "close",
    }
    if cookie:
        headers["Cookie"] = cookie
    response = None
    try:
        response = requests.get(avatar_url, headers=headers, timeout=(8, 30), stream=True)
        response.raise_for_status()
        content_type = response.headers.get("content-type", "").split(";", 1)[0].strip().lower()
        if content_type and not content_type.startswith("image/"):
            return avatar_url, None
        total = 0
        with tmp_target.open("wb") as file:
            for chunk in response.iter_content(chunk_size=64 * 1024):
                task_priority.background_checkpoint()
                if not chunk:
                    continue
                total += len(chunk)
                if total > AVATAR_CACHE_MAX_BYTES:
                    tmp_target.unlink(missing_ok=True)
                    return avatar_url, None
                file.write(chunk)
        if total <= 0:
            tmp_target.unlink(missing_ok=True)
            return avatar_url, None
        tmp_target.replace(target)
        avatar_tiny_url = _ensure_tiny_storage_image(target, tiny_target)
        return storage.storage_url(storage.relative_to_storage(target)), avatar_tiny_url
    except Exception:
        tmp_target.unlink(missing_ok=True)
        return avatar_url, None
    finally:
        if response is not None:
            response.close()


def _ensure_tiny_storage_image(source: Path, target: Path) -> str | None:
    if not source.exists():
        return None
    try:
        thumbnailer.ensure_tiny_image_thumbnail(source, target)
    except Exception:
        return None
    if not target.exists():
        return None
    return storage.storage_url(storage.relative_to_storage(target))


def _looks_like_bilibili_avatar_url(url: str) -> bool:
    parsed = urlparse(str(url or ""))
    host = parsed.netloc.lower()
    path = parsed.path.lower()
    if not parsed.scheme.startswith("http"):
        return str(url).startswith("/storage/")
    if not host.endswith(("hdslb.com", "bilivideo.com", "bilibili.com")):
        return False
    if path.endswith((".ico", ".svg")):
        return False
    if any(marker in path for marker in ("favicon", "logo", "webicon", "apple-touch-icon")):
        return False
    return any(
        marker in path
        for marker in (
            "/bfs/face/",
            "/images/member/noface",
            "/bfs/garb/item/",
            "/bfs/baselabs/",
            "/bfs/activity-plat/static/",
        )
    )


def _avatar_extension(path: str) -> str:
    clean_path = str(path or "").split("@", 1)[0].lower()
    match = re.search(r"\.(jpg|jpeg|png|webp|gif|avif)$", clean_path)
    if not match:
        return ".jpg"
    ext = match.group(1)
    return ".jpg" if ext == "jpeg" else f".{ext}"


def _sleep_before_avatar_refresh(index: int, previous_error: str | None = None) -> float:
    delay_range = AVATAR_REFRESH_INITIAL_DELAY_RANGE if index <= 0 else AVATAR_REFRESH_BETWEEN_DELAY_RANGE
    delay = random.uniform(*delay_range)
    if index > 0 and index % AVATAR_REFRESH_LONG_PAUSE_EVERY == 0:
        delay += random.uniform(*AVATAR_REFRESH_LONG_PAUSE_RANGE)
    if previous_error and _looks_like_avatar_refresh_risk(previous_error):
        delay += random.uniform(*AVATAR_REFRESH_RISK_BACKOFF_RANGE)
    deadline = time.monotonic() + delay
    while time.monotonic() < deadline:
        pull_manager._cooperate()
        time.sleep(min(0.25, max(0.0, deadline - time.monotonic())))
    return delay


def _looks_like_avatar_refresh_risk(message: str | None) -> bool:
    text = str(message or "").lower()
    return any(keyword.lower() in text for keyword in AVATAR_REFRESH_RISK_KEYWORDS)


@app.get("/api/subscriptions")
def get_subscriptions() -> dict[str, Any]:
    # The list combines subscription settings, the browse index and site content.
    signature = db.content_cache_signature()
    cached = db.get_gallery_page_cache('subscription-stats-v1', signature)
    if cached:
        items = loads_json(cached['payload_json'], {}).get('items', [])
    else:
        items = _subscription_stats()
        db.set_gallery_page_cache('subscription-stats-v1', signature, {'items': items})
    return {"items": items, "latest_pull_at": _latest_subscription_pull_at()}


@app.post("/api/subscriptions")
def add_subscription(payload: dict[str, Any] = Body(...)) -> dict[str, Any]:
    uid = str(payload.get("uid") or "").strip()
    if not uid.isdigit():
        raise HTTPException(status_code=400, detail="请输入有效的 UID")
    cookie = auth.get_cookie_state().cookie
    try:
        profile = auth.fetch_up_profile(uid, cookie)
    except RuntimeError:
        profile = {"uid": uid, "uname": f"UID {uid}"}
    current = db.get_settings()
    avatar_url, avatar_tiny_url = _cache_subscription_avatar(uid, profile.get("face"), cookie)
    db.upsert_subscription(
        uid,
        profile.get("uname"),
        avatar_url=avatar_url,
        avatar_tiny_url=avatar_tiny_url,
        status="active",
        pull_images=bool(current.get("pull_images", True)),
        image_min_count=int(current.get("image_min_count", 1) or 1),
        pull_livephoto=bool(current.get("pull_livephoto", True)),
        include_forwarded=bool(current.get("include_forwarded", True)),
    )
    if not current.get("host_mid"):
        db.save_settings({"host_mid": int(uid)})
    return {"ok": True, "message": "订阅已添加", "item": db.get_subscription(uid)}


@app.put("/api/subscriptions/{uid}")
def update_subscription(uid: str, payload: dict[str, Any] = Body(...)) -> dict[str, Any]:
    item = db.update_subscription_settings(
        uid,
        {
            "pull_images": payload.get("pull_images"),
            "image_min_count": payload.get("image_min_count"),
            "pull_livephoto": payload.get("pull_livephoto"),
            "include_forwarded": payload.get("include_forwarded"),
        },
    )
    if not item:
        raise HTTPException(status_code=404, detail="订阅不存在")
    return {"ok": True, "message": "订阅抓取策略已更新", "item": item}


@app.post("/api/subscriptions/{uid}/refresh-profile")
def refresh_subscription_profile(uid: str) -> dict[str, Any]:
    task_priority.background_checkpoint()
    current = db.get_subscription(uid)
    if not current:
        raise HTTPException(status_code=404, detail="订阅不存在")
    cookie = auth.get_cookie_state().cookie
    try:
        profile = auth.fetch_up_profile(uid, cookie)
    except RuntimeError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc
    avatar_url, avatar_tiny_url = _cache_subscription_avatar(uid, profile.get("face"), cookie)
    item = db.set_subscription_icon(
        uid, avatar_url or current.get("avatar_url"), avatar_tiny_url or current.get("avatar_tiny_url"),
        uname=profile.get("uname") or current.get("uname") or f"UID {uid}",
    )
    if not item:
        raise HTTPException(status_code=404, detail="订阅不存在")
    return {"ok": True, "message": "昵称已刷新", "item": item}


@app.post("/api/subscriptions/{uid}/refresh-icon")
def refresh_subscription_icon(uid: str) -> dict[str, Any]:
    current = db.get_subscription(uid)
    if not current:
        raise HTTPException(status_code=404, detail="订阅不存在")
    cookie = auth.get_cookie_state().cookie
    item, found, _error = _refresh_subscription_icon_item(current, cookie)
    message = "头像已刷新" if found else "未能获取 UP 主头像，已回退默认样式"
    return {"ok": True, "message": message, "item": item}


@app.post("/api/subscriptions/{uid}/toggle")
def toggle_subscription(uid: str) -> dict[str, Any]:
    try:
        return pull_manager.toggle_subscription(uid)
    except RuntimeError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc


@app.post("/api/subscriptions/{uid}/reload")
def reload_subscription(uid: str) -> dict[str, Any]:
    try:
        return pull_manager.start_subscription_reload(uid)
    except RuntimeError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc


@app.post("/api/subscriptions/{uid}/pull")
def pull_subscription(uid: str) -> dict[str, Any]:
    try:
        if uid.startswith("site:"):
            source_id = int(uid.split(":", 1)[1])
            if not db.get_site_source(source_id):
                raise RuntimeError("站点来源不存在")
            if db.get_site_source(source_id).get("source_type") == "xhs_likes":
                try:
                    return xhs_manager.start_sync(source_id)
                except XhsConflict as exc:
                    raise HTTPException(status_code=409, detail=str(exc)) from None
            return site_syncer.start_sync(source_id)
        return pull_manager.start_subscription_pull(uid)
    except (RuntimeError, ValueError) as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc


@app.post("/api/subscriptions/{uid}/unsubscribe")
def unsubscribe_subscription(uid: str) -> None:
    # A cached 12.39 client confirmed keeping the files. Never reinterpret that as deletion.
    raise HTTPException(status_code=409, detail="退订将同时删除相关内容，请刷新页面后重新确认")


@app.delete("/api/subscriptions/{uid}")
def delete_subscription(uid: str, linked: bool = False) -> dict[str, Any]:
    if not uid.isdigit():
        raise HTTPException(status_code=400, detail="请输入有效的 UID")
    try:
        return pull_manager.unsubscribe_and_delete(uid, linked)
    except RuntimeError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


@app.post("/api/pull/run")
def run_pull() -> dict[str, Any]:
    try:
        return pull_manager.start_pull()
    except RuntimeError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


@app.post("/api/pull/reload-all")
def run_reload_all() -> dict[str, Any]:
    try:
        return pull_manager.start_reload_all()
    except RuntimeError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


@app.get("/api/pull/status")
def pull_status() -> dict[str, Any]:
    return pull_manager.status()


@app.get("/api/tasks/runs")
def task_runs(limit: int = 50) -> dict[str, Any]:
    items = []
    for item in db.list_task_runs(limit=limit, summary=True):
        details = loads_json(item.pop("details_json", None), {})
        details["added_items_total"] = int(item.get("added_items_total") or 0)
        items.append(
            {
                **item,
                "details": details,
            }
        )
    current = pull_manager.status()
    return {"items": items, "current": current, "queue": current.get("queue", [])}


@app.get("/api/tasks/{task_id}")
def task_run_detail(task_id: int) -> dict[str, Any]:
    item = db.get_task_run(task_id)
    if not item:
        raise HTTPException(status_code=404, detail="任务不存在")
    details = loads_json(item.pop("details_json", None), {})
    return {
        "item": {
            **item,
            "details": details,
        }
    }


@app.post("/api/tasks/pause")
def pause_task() -> dict[str, Any]:
    try:
        return pull_manager.pause_current()
    except RuntimeError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


@app.post("/api/tasks/resume")
def resume_task() -> dict[str, Any]:
    try:
        return pull_manager.resume_current()
    except RuntimeError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


@app.post("/api/tasks/cancel")
def cancel_task() -> dict[str, Any]:
    try:
        return pull_manager.cancel_current()
    except RuntimeError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


@app.post("/api/tasks/queue/{queue_id}/cancel")
def cancel_queued_task(queue_id: int) -> dict[str, Any]:
    try:
        return pull_manager.cancel_queued(queue_id)
    except RuntimeError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc


@app.post("/api/tasks/{task_id}/retry")
def retry_task(task_id: int) -> dict[str, Any]:
    try:
        return pull_manager.retry_task_run(task_id)
    except RuntimeError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


@app.post("/api/tasks/clear-finished")
def clear_finished_tasks() -> dict[str, Any]:
    removed = db.clear_finished_task_runs()
    return {"ok": True, "message": f"已清理 {removed} 条已结束任务日志", "removed": removed}


@app.get("/api/review/items")
def review_items(status: str = "pending") -> dict[str, Any]:
    items = []
    for item in db.list_review_items(status=status):
        items.append(
            {
                **item,
                "reasons": loads_json(item["reasons_json"], []),
                "payload": loads_json(item["payload_json"], {}),
            }
        )
    return {"items": items}


@app.post("/api/review/{item_id}/approve")
def approve_review(item_id: int) -> dict[str, Any]:
    if not db.get_review_item(item_id):
        raise HTTPException(status_code=404, detail="待审核项不存在")
    try:
        return pull_manager.start_review_approval(item_id)
    except RuntimeError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


@app.post("/api/review/{item_id}/reject")
def reject_review(item_id: int) -> dict[str, Any]:
    if not db.get_review_item(item_id):
        raise HTTPException(status_code=404, detail="待审核项不存在")
    try:
        return pull_manager.reject_review_item(item_id)
    except RuntimeError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.get("/api/filter/logs")
def filter_logs(limit: int = 200) -> dict[str, Any]:
    items = []
    for item in db.list_filter_logs(limit=limit):
        items.append(
            {
                **item,
                "reasons": loads_json(item["reasons_json"], []),
            }
        )
    return {"items": items}


@app.post("/api/filter/logs/clear")
def clear_filter_logs() -> dict[str, Any]:
    removed = db.clear_filter_logs()
    return {"ok": True, "message": f"已清理 {removed} 条过滤日志", "removed": removed}


@app.get("/api/trash/items")
def trash_items() -> dict[str, Any]:
    items = []
    for item in db.list_trash_items():
        folder = loads_json(item["folder_json"], {})
        if not folder.get("original_url"):
            metadata = loads_json(folder.get("metadata_json"), {})
            folder["original_url"] = metadata.get("site_post_url") or db.site_post_url_from_dynamic_id(folder.get("source_dynamic_id"))
        subscription_uid = str(folder.get("subscription_uid") or "")
        subscription_name = str(folder.get("subscription_name") or "").strip()
        if subscription_uid and not subscription_name:
            subscription = db.get_subscription(subscription_uid)
            if subscription:
                subscription_name = str(subscription.get("uname") or "").strip()
        items.append(
            {
                **item,
                "folder": folder,
                "subscription_uid": subscription_uid,
                "subscription_name": subscription_name,
            }
        )
    return {"items": items}


@app.get("/api/immich-trash")
def immich_trash_items() -> dict[str, Any]:
    return {"items": immich_cache.sync.items(), "status": immich_cache.status()}


@app.post("/api/immich-trash/restore")
def immich_trash_restore(payload: dict[str, Any] = Body(...)) -> dict[str, Any]:
    try:
        return immich_cache.sync.restore(str(payload.get("folder_name") or ""), int(payload.get("pair_index")))
    except (ValueError, TypeError, RuntimeError) as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


@app.post("/api/gallery/deletions/status")
def deletion_status(payload: dict = Body(...)) -> dict[str, Any]:
    ids = payload.get("ids", [])
    if not isinstance(ids, list) or len(ids) > 200 or any(
            type(i) is not int or not 0 < i < 2**63 for i in ids):
        raise HTTPException(400, "删除任务编号无效")
    return deletions.status(ids)


def enqueue_deletion(folder_name: str, pair_index: int | None, payload: dict) -> dict[str, Any]:
    try:
        return deletions.submit(folder_name, pair_index, payload)
    except ValueError as exc:
        raise HTTPException(400, detail=str(exc)) from exc
    except RuntimeError as exc:
        raise HTTPException(409, detail=str(exc)) from exc


@app.post("/api/gallery/deletions/undo")
def undo_deletion(payload: dict = Body(...)) -> dict[str, Any]:
    try:
        return deletions.undo(payload.get("folder_name"), payload.get("request_id"))
    except ValueError as exc:
        raise HTTPException(400, detail=str(exc)) from exc
    except RuntimeError as exc:
        raise HTTPException(409, detail=str(exc)) from exc


@app.post("/api/gallery/folders/{folder_name}/trash", status_code=202)
def trash_folder(folder_name: str, payload: dict[str, Any] = Body(default={})) -> dict[str, Any]:
    return enqueue_deletion(folder_name, None, payload)


@app.post("/api/gallery/folders/{folder_name}/pairs/{pair_index}/delete", status_code=202)
def delete_folder_pair(folder_name: str, pair_index: int, payload: dict[str, Any] = Body(default={})) -> dict[str, Any]:
    return enqueue_deletion(folder_name, pair_index, payload)


@app.post("/api/trash/{item_id}/restore")
def restore_trash(item_id: int, payload: dict[str, Any] = Body(default={})) -> dict[str, Any]:
    repull_now = bool(payload.get("repull_now"))
    try:
        return pull_manager.restore_from_trash(item_id, repull_now=repull_now)
    except RuntimeError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.get("/api/settings")
def get_settings() -> dict[str, Any]:
    settings = db.get_settings()
    try:
        settings.update(read_intranet_config(config.config_dir))
    except ValueError as exc:
        settings.update(INTRANET_DEFAULTS)
        settings["intranet_config_error"] = str(exc)
    state = db.get_auth_state()
    user = loads_json(state.get('user_json'), {})
    settings['auth'] = {'ok': None if state.get('cookie') else False,
                        'message': '已保存登录信息，点击检查 Cookie 可验证' if state.get('cookie') else '未登录',
                        'user': user or None, 'cached': True}
    return settings


@app.put("/api/settings")
def update_settings(payload: dict[str, Any] = Body(...)) -> dict[str, Any]:
    payload = {key: value for key, value in payload.items() if key not in {"auth", "intranet_config_error"}}
    # Older pages may round-trip unset fields before the first migration.
    for key in ("gallery_performance_mode", "livephoto_hover_preview", "video_hover_preview"):
        if payload.get(key) is None:
            payload.pop(key, None)
    if "gallery_default_random" in payload and not isinstance(payload["gallery_default_random"], bool):
        raise HTTPException(status_code=400, detail="默认随机必须为布尔值")
    if "gallery_performance_mode" in payload and payload["gallery_performance_mode"] not in ("auto", "full", "low"):
        raise HTTPException(status_code=400, detail="显示性能模式无效")
    for key in ("livephoto_hover_preview", "video_hover_preview", "wide_single_cover", "hover_multi_cover",
                "random_cover_enabled", "video_default_loop"):
        if key in payload and not isinstance(payload[key], bool):
            raise HTTPException(status_code=400, detail="界面开关必须为布尔值")
    if "ui_theme" in payload:
        try:
            payload["ui_theme"] = normalize_ui_theme(payload["ui_theme"])
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
    intranet_payload = {key: payload.pop(key) for key in INTRANET_DEFAULTS if key in payload}
    try:
        intranet = (save_intranet_config(config.config_dir, intranet_payload, {**db.get_settings(), **payload})
                    if intranet_payload else read_intranet_config(config.config_dir))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    settings = db.save_settings(payload)
    thumbnailer.apply_settings(settings)
    scheduler.reload()
    return {**settings, **intranet}


@app.get("/api/settings/theme")
def get_ui_theme() -> dict[str, Any]:
    current = resolve_ui_theme()
    return {
        "ok": True,
        "theme": current,
        "revision": ui_theme_revision(current),
        "defaults": dict(UI_THEME_DEFAULTS),
        "bounds": {key: list(span) for key, span in UI_THEME_BOUNDS.items()},
    }


@app.post("/api/settings/theme")
def update_ui_theme(payload: dict[str, Any] = Body(...)) -> dict[str, Any]:
    try:
        current = normalize_ui_theme(payload)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    db.save_settings({"ui_theme": current})
    return {"ok": True, "theme": current, "revision": ui_theme_revision(current)}


@app.post("/api/settings/theme/reset")
def reset_ui_theme() -> dict[str, Any]:
    db.save_settings({"ui_theme": dict(UI_THEME_DEFAULTS)})
    return {"ok": True, "theme": dict(UI_THEME_DEFAULTS),
            "revision": ui_theme_revision(dict(UI_THEME_DEFAULTS))}


@app.get('/api/settings/data-upgrade')
def data_upgrade_status():
    return data_upgrade.status()


@app.post('/api/settings/data-upgrade/start')
def start_data_upgrade(payload: dict[str, Any] = Body(default={})):
    if pull_manager._cleanup_jobs.next_job() is not None:
        raise HTTPException(status_code=409, detail="请先在任务队列中重试并完成文件清理，再开始数据维护")
    try:
        action = payload.get('action', data_upgrade.state.get('action', 'upgrade') if data_upgrade.blocked else 'upgrade')
        if action not in ('check', 'upgrade', 'repair', 'backup'):
            raise HTTPException(status_code=400, detail='无效的数据维护操作')
        if data_upgrade.blocked and action != data_upgrade.state.get('action', 'upgrade'):
            raise HTTPException(status_code=409, detail='请先继续上一次数据维护')
        return data_upgrade.start(action)
    except RuntimeError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


@app.get('/api/settings/data-upgrade/report')
def data_upgrade_report():
    return JSONResponse(data_upgrade.media_repair.load(), headers={'Cache-Control': 'no-store'})


@app.get("/api/settings/storage-stats")
def get_storage_stats() -> dict[str, Any]:
    return {"ok": True, "stats": pull_manager.storage_stats()}


@app.post("/api/settings/storage-stats/refresh")
def refresh_storage_stats() -> dict[str, Any]:
    try:
        return pull_manager.refresh_storage_stats_cache()
    except RuntimeError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


@app.post("/api/settings/storage-cleanup")
def cleanup_storage_trash() -> dict[str, Any]:
    try:
        return pull_manager.start_storage_cleanup()
    except RuntimeError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


@app.post("/api/settings/clear-data")
def clear_data() -> dict[str, Any]:
    try:
        if deletions.status()["pending"]:
            raise RuntimeError("请等待后台删除完成后再清空数据")
        return pull_manager.clear_all_content()
    except RuntimeError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


@app.post("/api/settings/validate-content")
def validate_content() -> dict[str, Any]:
    try:
        return pull_manager.start_validation()
    except RuntimeError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


@app.post("/api/settings/rebuild-gallery-index")
def rebuild_gallery_index() -> dict[str, Any]:
    try:
        return pull_manager.start_gallery_index_rebuild()
    except RuntimeError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


@app.post('/api/settings/xhs/authors/check')
def check_xhs_authors() -> dict[str, Any]:
    try:
        return pull_manager.start_xhs_author_check()
    except RuntimeError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


@app.post('/api/settings/livephoto/{action}')
def maintain_livephoto(action: str) -> dict[str, Any]:
    if action == 'repair-external':
        return pull_manager.start_livephoto_maintenance(repair=True, external=True)
    if action not in {'check', 'repair'}:
        raise HTTPException(status_code=400, detail='Live Photo 操作无效')
    return pull_manager.start_livephoto_maintenance(repair=action == 'repair')


@app.post('/api/settings/livephoto/{source_task_id}/followup/{action}')
def livephoto_followup(source_task_id: int, action: str) -> dict[str, Any]:
    if action not in {'repair', 'repair-errors'}:
        raise HTTPException(status_code=400, detail='Live Photo 修复操作无效')
    try:
        return pull_manager.start_livephoto_followup(source_task_id, action)
    except LivePhotoError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


@app.get("/api/settings/immich-cache/config")
def immich_connection() -> Response:
    return JSONResponse(immich_cache.connection.public(), headers={"Cache-Control": "no-store"})


@app.post("/api/settings/immich-cache/config")
async def configure_immich(request: Request) -> Response:
    # No form posts or cross-origin simple requests. Avoid returning validation inputs containing keys.
    if request.headers.get("x-zzs-settings") != "immich" or request.headers.get("sec-fetch-site") == "cross-site":
        raise HTTPException(status_code=403, detail="请从 ZZS 设置页面提交配置")
    try:
        payload = await request.json()
        if not isinstance(payload, dict):
            raise ValueError
    except (ValueError, UnicodeError):
        raise HTTPException(status_code=400, detail="Immich 配置格式无效") from None
    try:
        result = await run_in_threadpool(immich_cache.configure, payload.get("action"), payload)
        return JSONResponse(result, headers={"Cache-Control": "no-store"})
    except RuntimeError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from None


@app.post("/api/settings/immich-cache/{action}")
def update_immich_cache(action: str, payload: dict[str, Any] = Body(...)) -> dict[str, Any]:
    try:
        return immich_cache.submit(action, payload)
    except RuntimeError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


@app.post("/api/settings/rebuild-thumbnails/{level}")
def rebuild_thumbnails(level: str) -> dict[str, Any]:
    try:
        return pull_manager.start_thumbnail_rebuild(level)
    except RuntimeError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


def _execute_reset_subscription_icons(cookie: str | None) -> dict[str, Any]:
    summary = {"total": 0, "updated": 0, "fallback": 0, "failed": 0}
    errors = []
    previous_avatar_error: str | None = None
    for index, subscription in enumerate(db.list_subscriptions(include_paused=True)):
        pull_manager._cooperate()
        summary["total"] += 1
        waited = _sleep_before_avatar_refresh(index, previous_avatar_error)
        summary["wait_seconds"] = round(float(summary.get("wait_seconds", 0)) + waited, 2)
        item, found, error = _refresh_subscription_icon_item(subscription, cookie)
        previous_avatar_error = error
        if found and item.get("avatar_url"):
            summary["updated"] += 1
        else:
            summary["fallback"] += 1
        if error and error != "未能获取 UP 主头像":
            summary["failed"] += 1
            errors.append({"kind": "subscription", "uid": subscription.get("uid"), "message": error})
    db.refresh_sidebar_count_cache(["subscriptions"])
    message = f"动态订阅图标重置完成：{summary['updated']}/{summary['total']}。"
    if summary["fallback"]:
        message += " 无法获取头像的项目已回退默认样式。"
    if summary["failed"]:
        message += " 部分项目请求失败，详情已记录。"
    return {"message": message, "result": {"subscriptions": summary, "errors": errors}}


def _execute_reset_site_icons() -> dict[str, Any]:
    summary = {"total": 0, "updated": 0, "fallback": 0, "failed": 0}
    errors = []
    for source in db.list_site_sources():
        pull_manager._cooperate()
        summary["total"] += 1
        try:
            item = site_syncer.refresh_site_icon(int(source["id"]))
        except RuntimeError as exc:
            summary["failed"] += 1
            errors.append({"kind": "site", "id": source.get("id"), "message": str(exc)})
            continue
        if item.get("icon_url"):
            summary["updated"] += 1
        else:
            summary["fallback"] += 1
    db.refresh_sidebar_count_cache(["sites"])
    message = f"站点订阅图标重置完成：{summary['updated']}/{summary['total']}。"
    if summary["fallback"]:
        message += " 无法获取图标的项目已回退默认样式。"
    if summary["failed"]:
        message += " 部分项目请求失败，详情已记录。"
    return {"message": message, "result": {"sites": summary, "errors": errors}}


def _execute_reset_xhs_icons() -> dict[str, Any]:
    summary = {"total": 0, "updated": 0, "fallback": 0, "failed": 0}
    errors = []
    sources = [source for source in db.list_site_sources() if source.get("source_type") == "xhs_likes"]
    summary["total"] = len(sources)
    owner_key: str | None = None
    try:
        worker_status = xhs_manager.refresh_auth()
        owner_key = worker_status.get("owner_key")
    except Exception as exc:
        summary["failed"] = summary["total"]
        errors.append({"kind": "xhs", "message": str(exc)})
    else:
        for source in sources:
            pull_manager._cooperate()
            refreshed = db.get_site_source(int(source["id"])) or {}
            if refreshed.get("icon_url"):
                summary["updated"] += 1
            else:
                summary["fallback"] += 1
    db.refresh_sidebar_count_cache(["sites"])
    message = f"小红书订阅图标重置完成：{summary['updated']}/{summary['total']}。"
    if summary["failed"]:
        message += " 无法连接小红书 worker 检查登录状态，请确认已登录小红书账号后重试。"
    elif owner_key and summary["updated"] < summary["total"]:
        message += " 未更新的项目属于其他小红书账号，需在对应账号登录后刷新。"
    elif not owner_key:
        message += " 当前 worker 未检测到已登录的小红书账号，请先完成登录后重试。"
    elif summary["fallback"]:
        message += " 无法获取头像的项目已回退默认样式。"
    return {"message": message, "result": {"xhs": summary, "errors": errors, "owner_key": owner_key}}


def _execute_reset_all_icons(cookie: str | None) -> dict[str, Any]:
    subscription_details = _execute_reset_subscription_icons(cookie)
    site_details = _execute_reset_site_icons()
    subscriptions = subscription_details["result"]["subscriptions"]
    sites = site_details["result"]["sites"]
    summary = {
        "subscriptions": subscriptions,
        "sites": sites,
        "errors": [
            *subscription_details["result"]["errors"],
            *site_details["result"]["errors"],
        ],
    }
    message = f"图标重置完成：UP {subscriptions['updated']}/{subscriptions['total']}，站点 {sites['updated']}/{sites['total']}。"
    return {"message": message, "result": summary}


def _queue_icon_reset(kind: str, label: str, callback) -> dict[str, Any]:
    try:
        return pull_manager.start_background_action(kind, label, callback)
    except RuntimeError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


@app.post("/api/settings/reset-icons")
def reset_all_icons() -> dict[str, Any]:
    return _queue_icon_reset("icons", "重置所有图标", lambda: _execute_reset_all_icons(auth.get_cookie_state().cookie))


@app.post("/api/settings/reset-icons/subscriptions")
def reset_subscription_icons() -> dict[str, Any]:
    return _queue_icon_reset("subscription-icons", "重置动态订阅图标", lambda: _execute_reset_subscription_icons(auth.get_cookie_state().cookie))


@app.post("/api/settings/reset-icons/sites")
def reset_site_icons() -> dict[str, Any]:
    return _queue_icon_reset("site-icons", "重置站点订阅图标", _execute_reset_site_icons)


@app.post("/api/settings/reset-icons/xhs")
def reset_xhs_icons() -> dict[str, Any]:
    return _queue_icon_reset("xhs-icons", "重置小红书订阅图标", _execute_reset_xhs_icons)


@app.post("/api/auth/qr/start")
def start_qr() -> dict[str, Any]:
    try:
        return auth.start_qr_login()
    except RuntimeError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc


@app.get("/api/auth/qr/status")
def poll_qr() -> dict[str, Any]:
    try:
        return auth.poll_qr_login()
    except RuntimeError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc


@app.get("/api/auth/check")
def check_auth() -> dict[str, Any]:
    return auth.check_cookie()


@app.post("/api/auth/logout")
def logout() -> dict[str, Any]:
    auth.logout()
    return {"ok": True, "message": "已退出登录"}
