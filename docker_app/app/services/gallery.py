from __future__ import annotations

import random
from math import ceil

from app.db import Database
from app.services.storage import StorageService
from app.services.creators import attach_creators
from app.services.immich_settings import ImmichError
from app.services.random_browse import normalize_seed, page_keys
from app.services.thumb_chain import INDEX_THUMB_LEVELS, SMALL_LEVELS, pick_thumb_url
from app.services.utils import dumps_json, loads_json


class GalleryService:
    # 最近更新按任务类型区分来源，与图库/搜索的来源页签（source_kind）一一对应：
    # B站拉取→UP订阅、站点同步→站点订阅、小红书同步→小红书。
    RECENT_UPDATES_ALL_TASK_TYPES = {"pull", "site-sync", "xhs-sync"}
    RECENT_UPDATES_TASK_TYPES_BY_SOURCE_KIND = {
        "up": {"pull"},
        "site": {"site-sync"},
        "xhs": {"xhs-sync"},
    }

    def __init__(self, db: Database, storage: StorageService) -> None:
        self.db = db
        self.storage = storage

    def get_gallery_items(
        self,
        category: str = "all",
        year: str | None = None,
        month: str | None = None,
        start_month: str | None = None,
        end_month: str | None = None,
        subscription_uids: list[str] | None = None,
        source_kind: str = "all",
        search_query: str | None = None,
        page: int = 1,
        page_size: int = 24,
        view_mode: str = "folder",
        sort_order: str | None = None,
        random_seed: str | None = None,
        search_mode: str = "hybrid",
    ) -> dict:
        if sort_order == "random":
            random_seed = normalize_seed(random_seed, page)
        if category == "video":
            view_mode = "folder"
        source_kind = self._normalize_source_kind(source_kind)
        search_query = (search_query or "").strip()
        immich = getattr(self.storage, "immich_cache", None)
        smart_status = smart_keys = None
        covers = {}
        if search_query and search_mode in ("hybrid", "smart") and immich and immich.configured:
            try:
                pairs, limited = immich.smart_search.lookup(search_query)
                for folder, pair in pairs:
                    covers.setdefault(folder, pair)
                smart_keys = ([f"{folder}::{pair}" for folder, pair in pairs if pair is not None]
                              if view_mode == "pair" else list(covers))
                if search_mode == "smart":
                    search_query = ""
                message = f"画面匹配取 Immich 前 {immich.smart_search.LIMIT} 项" if limited else ""
                smart_status = {"status": "ok", "message": message}
            except ImmichError as exc:
                smart_status = {"status": "fallback", "message": f"{exc}，仅显示文字匹配"}
        if not sort_order or (sort_order == "relevance" and smart_keys is None):
            sort_order = "relevance" if smart_keys is not None else "desc"
        cacheable = smart_status is None and sort_order != "random" and not getattr(self.storage, "uses_immich", False)
        cache_signature = self.db.gallery_page_cache_signature() if cacheable else ""
        cache_key = self._gallery_cache_key(
            category=category,
            year=year,
            month=month,
            start_month=start_month,
            end_month=end_month,
            subscription_uids=subscription_uids,
            source_kind=source_kind,
            search_query=search_query,
            page=page,
            page_size=page_size,
            view_mode=view_mode,
            sort_order=sort_order,
        )
        if cacheable:
            cached = self.db.get_gallery_page_cache(cache_key, cache_signature)
            if cached:
                payload = loads_json(cached.get("payload_json"), {})
                if payload.get("items") is not None:
                    payload["cache_hit"] = True
                    payload["cache_updated_at"] = cached.get("updated_at")
                    if not self.db.shards_enabled:
                        attach_creators(self.db, payload.get("items", []))
                    return payload
        options = dict(category=category, year=year, month=month, start_month=start_month, end_month=end_month,
                       subscription_uids=subscription_uids, source_kind=source_kind, search_query=search_query,
                       page=page, page_size=page_size, sort_order=sort_order, random_seed=random_seed,
                       smart_keys=smart_keys)
        if not self.db.gallery_index_ready():
            payload = self._fallback_gallery_items(**options, view_mode=view_mode)
        else:
            if view_mode == "pair":
                result = self.db.query_pair_index(**options)
                items = [self._pair_card(item) for item in result["items"]]
            else:
                result = self.db.query_folder_index(**options)
                items = [self._folder_card_from_index(item) for item in result["items"]]
            total = int(result["total"])
            payload = {
                "items": items,
                "page": page,
                "page_size": page_size,
                "total": total,
                "total_pages": ceil(total / page_size) if total else 1,
                "view_mode": view_mode,
                "sort_order": sort_order,
                "random_seed": random_seed,
            }
        if smart_status:
            payload["smart_search"] = smart_status
            if covers and view_mode != "pair":
                self._show_matched_covers(payload["items"], covers)
        return self._cache_gallery_payload(cacheable, cache_key, cache_signature, payload)

    def _show_matched_covers(self, items, covers):
        # The browse index usually stores only the first four pictures. Load
        # just this page's missing covers, without changing the post itself.
        cards = {item["folder_name"]: item for item in items if covers.get(item["folder_name"]) is not None}
        missing = {}
        for name, card in cards.items():
            tiles = card["preview_tiles"]
            hit = next((tile for tile in tiles if tile.get("pair_index") == covers[name]), None)
            if hit:
                tiles.remove(hit)
                tiles.insert(0, hit)
                card["random_cover"] = hit
            else:
                missing[name] = covers[name]
        if not missing:
            return
        with self.db.read_connect() as conn:
            rows = conn.execute("""
                select * from assets a where media_type='image'
                  and (folder_name,pair_index) in (select key,value from json_each(?))
                  and not exists (select 1 from main.immich_recycle r
                                  where r.folder_name=a.folder_name and r.pair_index=a.pair_index)
                """, (dumps_json(missing),))
            for row in rows:
                card = cards[row["folder_name"]]
                hit = self._asset_json(dict(row))
                card["preview_tiles"] = [hit, *card["preview_tiles"][:3]]
                card["random_cover"] = hit

    def _gallery_cache_key(
        self,
        *,
        category: str,
        year: str | None,
        month: str | None,
        start_month: str | None,
        end_month: str | None,
        subscription_uids: list[str] | None,
        source_kind: str,
        search_query: str | None,
        page: int,
        page_size: int,
        view_mode: str,
        sort_order: str,
    ) -> str:
        return dumps_json(
            {
                "category": category or "all",
                "year": year or "",
                "month": month or "",
                "start_month": start_month or "",
                "end_month": end_month or "",
                "subscription_uids": sorted(str(uid) for uid in (subscription_uids or []) if str(uid).strip()),
                "source_kind": source_kind,
                "source_filter_version": 2,
                "playback_policy": "forward-only-v1",
                "search_query": str(search_query or "").strip(),
                "page": int(page),
                "page_size": int(page_size),
                "view_mode": view_mode,
                "sort_order": sort_order,
            }
        )

    def _cache_gallery_payload(
        self,
        cacheable: bool,
        cache_key: str,
        cache_signature: str,
        payload: dict,
    ) -> dict:
        if not self.db.shards_enabled or any('creator_name' not in item for item in payload.get('items', [])):
            attach_creators(self.db, payload.get("items", []))
        payload = {
            **payload,
            "cache_hit": False,
            "cache_signature": cache_signature,
        }
        if cacheable:
            self.db.set_gallery_page_cache(cache_key, cache_signature, payload)
        return payload

    def get_gallery_meta(self) -> dict:
        if not self.db.gallery_index_ready():
            return self._fallback_gallery_meta()
        signature = self.db.gallery_page_cache_signature()
        cached = self.db.get_gallery_page_cache('gallery-meta-v1', signature)
        if cached:
            return loads_json(cached['payload_json'], {})
        result = self.db.gallery_meta_from_index()
        self.db.set_gallery_page_cache('gallery-meta-v1', signature, result)
        return result

    def get_recent_updates(self, limit: int = 50, source_kind: str = "all") -> dict:
        normalized_limit = max(1, min(50, int(limit or 50)))
        # 来源页签（全部项目/UP订阅/站点订阅/小红书）过滤任务类型；未知取值回退为全部来源。
        allowed_task_types = self.RECENT_UPDATES_TASK_TYPES_BY_SOURCE_KIND.get(
            self._normalize_source_kind(source_kind),
            self.RECENT_UPDATES_ALL_TASK_TYPES,
        )
        scan_limit = max(200, normalized_limit * 5)
        task_runs = self.db.list_task_runs(limit=scan_limit, updates_only=True)
        task_runs.sort(
            key=lambda task: (
                str(task.get("finished_at") or task.get("created_at") or ""),
                int(task.get("id") or 0),
            ),
            reverse=True,
        )
        candidates: list[tuple[dict, list[dict]]] = []
        dynamic_pairs: list[tuple[str, str]] = []
        for task in task_runs:
            if task.get("task_type") not in allowed_task_types or task.get("status") not in {"success", "partial"}:
                continue
            details = loads_json(task.get("details_json"), {})
            added_items = details.get("added_items") if isinstance(details, dict) else None
            if not isinstance(added_items, list) or not added_items:
                continue
            entries = []
            seen_pairs: set[tuple[str, str]] = set()
            for item in added_items:
                if not isinstance(item, dict):
                    continue
                pair = (str(item.get("top_dynamic_id") or "").strip(), str(item.get("source_dynamic_id") or "").strip())
                if not all(pair) or pair in seen_pairs:
                    continue
                seen_pairs.add(pair)
                entries.append(item)
                dynamic_pairs.append(pair)
            if entries:
                candidates.append((task, entries))

        pool = getattr(self.storage, "waiting", None)
        pending = pool.entries(self._normalize_source_kind(source_kind)) if pool else {}
        if pending:
            dynamic_pairs.extend((row["top_dynamic_id"], row["source_dynamic_id"]) for row in pending.values())
        if not dynamic_pairs:
            return {"groups": [], "total_groups": 0, "total_items": 0}

        folders_by_pair = {
            (str(folder.get("top_dynamic_id") or ""), str(folder.get("source_dynamic_id") or "")): folder
            for folder in self.db.list_folders_by_dynamic_pairs(dynamic_pairs)
        }
        folder_names = [folder.get("folder_name") for folder in folders_by_pair.values() if folder.get("folder_name")]
        assets_by_folder: dict[str, list[dict]] = {}
        for asset in self.db.list_assets_for_folders(folder_names):
            assets_by_folder.setdefault(str(asset.get("folder_name") or ""), []).append(asset)

        groups = []
        remaining = dict(pending)
        for task, entries in candidates:
            items = []
            seen_folders: set[str] = set()
            for entry in entries:
                pair = (str(entry.get("top_dynamic_id") or "").strip(), str(entry.get("source_dynamic_id") or "").strip())
                folder = folders_by_pair.get(pair)
                if not folder:
                    continue
                folder_name = str(folder.get("folder_name") or "")
                if not folder_name or folder_name in seen_folders:
                    continue
                seen_folders.add(folder_name)
                card = self._folder_card_from_folder(folder, assets_by_folder.get(folder_name, []))
                if card:
                    row = pending.get(folder_name, {})
                    card.update(archive_state=row.get("state", "archived"), archive_error=row.get("error"))
                    remaining.pop(folder_name, None)
                    items.append(card)
            if not items:
                continue
            updated_at = task.get("finished_at") or task.get("created_at") or ""
            groups.append(
                {
                    "task_id": int(task.get("id") or 0),
                    "task_type": str(task.get("task_type") or ""),
                    "status": "success",
                    "message": task.get("message") or ("站点同步完成" if task.get("task_type") == "site-sync" else "拉取完成"),
                    "created_at": task.get("created_at") or "",
                    "finished_at": task.get("finished_at") or "",
                    "updated_at": updated_at,
                    "items": items,
                }
            )
            if len(groups) >= normalized_limit:
                break
        if remaining:
            extra = []
            for name, row in remaining.items():
                folder = folders_by_pair.get((row["top_dynamic_id"], row["source_dynamic_id"]))
                if folder:
                    card = self._folder_card_from_folder(folder, assets_by_folder.get(name, []))
                    if card:
                        extra.append(dict(card, archive_state=row["state"], archive_error=row["error"]))
            if extra:
                groups.insert(0, {"task_id": -1, "task_type": "waiting", "message": "待归档",
                                  "updated_at": next(iter(remaining.values()))["created_at"], "items": extra})
        attach_creators(self.db, [item for group in groups for item in group["items"]])
        return {
            "groups": groups,
            "total_groups": len(groups),
            "total_items": sum(len(group["items"]) for group in groups),
        }

    def get_folder_detail(self, folder_name: str, *, folder=None, assets=None, enrich=True) -> dict | None:
        folder = self.db.get_folder(folder_name) if folder is None else folder
        if not folder:
            return None
        assets = self.db.list_assets_for_folder(folder_name) if assets is None else assets
        if self.db.recycled_pairs:
            assets = self.db.visible_assets(assets)
            if not assets:
                return None
        images = [self._asset_json(asset) for asset in assets if asset["media_type"] == "image"]
        livephotos = [self._asset_json(asset) for asset in assets if asset["media_type"] == "livephoto"]
        videos = [self._asset_json(asset) for asset in assets if asset["media_type"] == "video"]
        pair_map: dict[int, dict] = {}
        for image in images:
            pair_map.setdefault(image["pair_index"], {})["image"] = image
        for livephoto in livephotos:
            pair_map.setdefault(livephoto["pair_index"], {})["livephoto"] = livephoto
        pairs = []
        for pair_index in sorted(pair_map):
            entry = pair_map[pair_index]
            image = entry.get("image")
            livephoto = entry.get("livephoto")
            preview_asset = image or livephoto or {}
            pairs.append(
                {
                    "pair_index": pair_index,
                    "image": image,
                    "livephoto": livephoto,
                    "preview_url": pick_thumb_url([image, livephoto]),
                    "preview_kind": "paired" if image and livephoto else ("livephoto" if livephoto and not image else "image"),
                    "complete": bool(image and livephoto),
                    "display_ratio": self._display_ratio(preview_asset),
                }
            )
        folder_card = self._folder_card_from_folder(folder, assets)
        if enrich:
            attach_creators(self.db, [folder_card])
        return {
            "folder": folder_card,
            "pairs": pairs,
            "images": images,
            "livephotos": livephotos,
            "videos": videos,
        }

    def _folder_card_from_index(self, item: dict) -> dict:
        image_count = int(item.get("image_count") or 0)
        livephoto_count = int(item.get("livephoto_count") or 0)
        video_count = max(0, int(item.get('asset_count') or 0) - image_count - livephoto_count)
        previews = [self._forward_asset(asset) for asset in loads_json(item.get("preview_assets_json"), [])]
        return {
            **{key: item.get(key, '') for key in ('author_id', 'author_name', 'creator_name', 'creator_url', 'source_kind')},
            "folder_name": item["folder_name"],
            "waiting": any(str(a.get("url")).startswith("/storage/data/Waiting/") for a in previews if a),
            "title": item.get("title") or item["folder_name"],
            "text_prefix": item.get("text_prefix") or "",
            "pub_time": item.get("pub_time"),
            "pub_ts": int(item.get("pub_ts") or 0),
            "top_dynamic_id": item.get("top_dynamic_id"),
            "source_dynamic_id": item.get("source_dynamic_id"),
            "original_url": self._original_url(item),
            "subscription_uid": str(item.get("subscription_uid") or ""),
            "subscription_name": item.get("subscription_name") or "",
            "year_key": item.get("year_key") or "",
            "month_key": item.get("month_key") or "",
            "has_images": bool(item.get("has_images")),
            "has_livephoto": bool(item.get("has_livephoto")),
            "is_favorite": bool(item.get("is_favorite")),
            "review_status": item.get("review_status"),
            "review_reason": item.get("review_reason"),
            "preview_tiles": [tile for tile in previews if not tile.get("random_cover")],
            "random_cover": next((tile for tile in previews if tile.get("random_cover")), None),
            "image_count": image_count,
            "video_count": video_count,
            "livephoto_count": livephoto_count,
            "asset_count": image_count,
        }

    def _folder_card_from_folder(self, folder: dict, assets: list[dict] | None = None) -> dict:
        assets = self.db.list_assets_for_folder(folder["folder_name"]) if assets is None else assets
        if self.db.recycled_pairs:
            assets = self.db.visible_assets(assets)
            folder = {**folder, "has_images": any(a["media_type"] == "image" for a in assets),
                      "has_livephoto": any(a["media_type"] == "livephoto" for a in assets)}
        if not assets:
            return {}
        image_assets = [asset for asset in assets if asset["media_type"] == "image"]
        preview_assets = image_assets or assets
        image_count = len(image_assets)
        metadata = loads_json(folder.get("metadata_json"), {})
        livephoto_count = sum(1 for asset in assets if asset["media_type"] == "livephoto")
        return {
            "folder_name": folder["folder_name"],
            "waiting": any(str(a.get("rel_path")).startswith("data/Waiting/") for a in assets),
            "title": folder.get("title") or folder["folder_name"],
            "text_prefix": folder.get("text_prefix") or "",
            "imported_at": folder.get("created_at"),
            "pub_time": folder.get("pub_time"),
            "pub_ts": int(folder.get("pub_ts") or 0),
            "top_dynamic_id": folder.get("top_dynamic_id"),
            "source_dynamic_id": folder.get("source_dynamic_id"),
            "original_url": self._original_url(folder),
            "subscription_uid": str(folder.get("subscription_uid") or ""),
            "subscription_name": folder.get("subscription_name") or "",
            "author_name": metadata.get("author_name") or "",
            "author_id": metadata.get("author_id") or "",
            "year_key": (folder.get("pub_time") or "")[:4],
            "month_key": (folder.get("pub_time") or "")[:7],
            "has_images": bool(folder["has_images"]),
            "has_livephoto": bool(folder["has_livephoto"]),
            "is_favorite": bool(folder.get("is_favorite")),
            "review_status": folder.get("review_status"),
            "review_reason": folder.get("review_reason"),
            "preview_tiles": [self._asset_json(asset) for asset in preview_assets[:4]],
            "random_cover": self._asset_json(random.choice(preview_assets)) if preview_assets else None,
            "image_count": image_count,
            "video_count": sum(1 for asset in assets if asset['media_type'] == 'video'),
            "livephoto_count": livephoto_count,
            "asset_count": image_count,
        }

    def _pair_card(self, item: dict) -> dict:
        image = self._forward_asset(loads_json(item.get("image_json"), None))
        livephoto = self._forward_asset(loads_json(item.get("livephoto_json"), None))
        if getattr(self.storage, "uses_immich", False):
            url = pick_thumb_url([image, livephoto])
            item = {**item, "preview_url": url, "thumb_url": url}
        return {
            **{key: item.get(key, '') for key in ('author_id', 'author_name', 'creator_name', 'creator_url', 'source_kind')},
            "item_key": item["item_key"],
            "waiting": str((image or livephoto or {}).get("url")).startswith("/storage/data/Waiting/"),
            "folder_name": item["folder_name"],
            "pair_index": int(item.get("pair_index") or 0),
            "title": item.get("title") or item["folder_name"],
            "pub_time": item.get("pub_time"),
            "pub_ts": int(item.get("pub_ts") or 0),
            "subscription_uid": str(item.get("subscription_uid") or ""),
            "subscription_name": item.get("subscription_name") or "",
            "original_url": self._original_url(item),
            "is_favorite": bool(item.get("is_favorite")),
            "year_key": item.get("year_key") or "",
            "month_key": item.get("month_key") or "",
            "has_images": bool(item.get("has_image")),
            "has_livephoto": bool(item.get("has_livephoto")),
            "preview_url": item.get("preview_url"),
            "preview_kind": item.get("preview_kind"),
            "thumb_url": item.get("thumb_url"),
            "small_thumb_url": pick_thumb_url([image, livephoto], levels=SMALL_LEVELS),
            "image": image,
            "livephoto": livephoto,
            "display_ratio": item.get("display_ratio"),
            "width": (image or livephoto or {}).get("width"),
            "height": (image or livephoto or {}).get("height"),
        }

    def _forward_asset(self, asset: dict | None) -> dict | None:
        # Old browse indexes can remain valid without a whole-library rebuild.
        # Retired playback URLs must not escape through their stored JSON.
        if asset is None:
            return None
        asset = {key: value for key, value in asset.items() if key != "reverse_url"}
        return self.storage.preview_asset(asset) if getattr(self.storage, "uses_immich", False) else asset

    def _asset_json(self, asset: dict | None) -> dict | None:
        if not asset:
            return None
        metadata = loads_json(asset.get("metadata_json"), {})
        return self._forward_asset({
            "id": asset["id"],
            "media_type": asset["media_type"],
            "pair_index": asset["pair_index"],
            "filename": asset["filename"],
            "url": self.storage.storage_url(asset["rel_path"]),
            "thumb_url": self.storage.storage_url(asset.get("thumb_rel_path")),
            "small_thumb_url": self.storage.storage_url(asset.get("small_thumb_rel_path")),
            "cover_url": self.storage.storage_url(asset.get("cover_rel_path")),
            "width": asset.get("width"),
            "height": asset.get("height"),
            "metadata": metadata,
        })

    def _display_ratio(self, asset: dict) -> str:
        width = float(asset.get("width") or 1)
        height = float(asset.get("height") or 1)
        if width <= 0 or height <= 0:
            return "1 / 1"
        ratio = max(1 / 3, min(3, width / height))
        return f"{ratio:.4f} / 1"

    def _original_url(self, item: dict) -> str:
        if 'original_url' in item and (getattr(self.db, 'shards_enabled', False) or item.get('original_url')):
            return item.get('original_url') or ''
        metadata = loads_json(item.get("metadata_json"), {})
        url = str(metadata.get("site_post_url") or metadata.get("original_url") or "").strip()
        if url:
            return url
        return self.db.site_post_url_from_dynamic_id(item.get("source_dynamic_id"))

    def _fallback_gallery_items(
        self,
        category: str,
        year: str | None,
        month: str | None,
        start_month: str | None,
        end_month: str | None,
        subscription_uids: list[str] | None,
        source_kind: str,
        search_query: str | None,
        page: int,
        page_size: int,
        view_mode: str,
        sort_order: str,
        random_seed: str | None = None,
        smart_keys: list[str] | None = None,
    ) -> dict:
        # Paginate rows in SQL before loading any media. A missing index row
        # must never turn a 24-card request into thousands of folder queries.
        pair_mode = view_mode == 'pair'
        where_sql, params = self.db._gallery_index_where(
            category=category, year=year, month=month, start_month=start_month, end_month=end_month,
            subscription_uids=subscription_uids, source_kind=source_kind, search_query=search_query,
            table_alias='folders', pair_mode=pair_mode, smart_keys=smart_keys)
        where_sql = where_sql.replace('folders.year_key', 'substr(folders.pub_time,1,4)').replace('folders.month_key', 'substr(folders.pub_time,1,7)')
        where_sql = where_sql.replace('folders.source_kind', "(select case shard when 'xiaohongshu' then 'xhs' when 'sites' then 'site' else 'up' end from content_catalog where folder_name=folders.folder_name)")
        where_sql = where_sql.replace('folders.video_count', "(select count(*) from assets a where a.folder_name=folders.folder_name and a.media_type='video')")
        source = 'folders'
        key = 'folders.folder_name'
        if pair_mode:
            source += " join (select folder_name,pair_index,max(media_type='image') as has_image,max(media_type='livephoto') as has_livephoto from assets where media_type in ('image','livephoto') group by folder_name,pair_index) p on p.folder_name=folders.folder_name"
            where_sql = where_sql.replace('folders.has_image ', 'p.has_image ').replace('folders.has_livephoto', 'p.has_livephoto')
            key = "folders.folder_name || '::' || p.pair_index"
        else:
            where_sql += ' and exists(select 1 from assets a where a.folder_name=folders.folder_name)'
        if self.db.recycled_pairs:
            if pair_mode:
                where_sql += ' and not exists(select 1 from main.immich_recycle r where r.folder_name=folders.folder_name and r.pair_index=p.pair_index)'
            else:
                where_sql += """ and exists(select 1 from assets a where a.folder_name=folders.folder_name
                    and not exists(select 1 from main.immich_recycle r where r.folder_name=a.folder_name and r.pair_index=a.pair_index))"""
        direction = 'asc' if sort_order == 'asc' else 'desc'
        column = 'created_at' if sort_order == 'imported' else 'pub_ts'
        order = f'folders.{column} {direction},folders.folder_name {direction}' + (',p.pair_index asc' if pair_mode else '')
        select = 'folders.*' + (',p.pair_index as selected_pair' if pair_mode else '')
        if sort_order == 'random':
            table = 'pair_index' if pair_mode else 'folder_index'
            canonical_where, canonical_params = self.db._gallery_index_where(
                category=category, year=year, month=month, start_month=start_month, end_month=end_month,
                subscription_uids=subscription_uids, source_kind=source_kind, search_query=search_query,
                table_alias=table, pair_mode=pair_mode, smart_keys=smart_keys)
            snapshot = page_keys(self.db, table, canonical_where, canonical_params,
                                 random_seed, page, page_size,
                                 fallback_query=(f'select {key} as item_key from {source} where {where_sql}', params))
            total, keys = snapshot['total'], snapshot['keys']
            if keys:
                with self.db.read_connect() as conn:
                    rows = [dict(r) for r in conn.execute(f"select {select} from {source} where ({where_sql}) and ({key}) in ({','.join('?' for _ in keys)})", [*params, *keys])]
                positions = {k: i for i, k in enumerate(keys)}
                rows.sort(key=lambda r: positions[f"{r['folder_name']}::{r['selected_pair']}" if pair_mode else r['folder_name']])
            else:
                rows = []
        else:
            with self.db.read_connect() as conn:
                result = self.db._filtered_page(conn, source, select, where_sql, params, page, page_size, order,
                                                "folders", pair_mode, smart_keys,
                                                search_query if sort_order == "relevance" else None)
                total, rows = result["total"], result["items"]
        assets_by_folder = {}
        for asset in self.db.list_assets_for_folders(list(dict.fromkeys(r['folder_name'] for r in rows))):
            assets_by_folder.setdefault(asset['folder_name'], []).append(asset)
        page_items = []
        for folder in rows:
            if pair_mode:
                candidates = self._fallback_pair_items([folder], category, assets_by_folder=assets_by_folder)
                page_items.extend(item for item in candidates if item['pair_index'] == folder['selected_pair'])
            else:
                item = self._folder_card_from_folder(folder, assets_by_folder.get(folder['folder_name'], []))
                if item:
                    page_items.append(item)
        return {
            "items": page_items,
            "page": page,
            "page_size": page_size,
            "total": total,
            "total_pages": ceil(total / page_size) if total else 1,
            "view_mode": view_mode,
            "sort_order": sort_order,
            "random_seed": random_seed,
        }

    def _fallback_gallery_meta(self) -> dict:
        # A stale browsing index must not materialize every folder or video ID
        # just to return a few counters, months and subscription names.
        with self.db.read_connect() as conn:
            conn.execute("begin")
            row = conn.execute("""
                select count(*) as all_count,
                    sum(has_images != 0) as images,
                    sum(exists(select 1 from assets a where a.folder_name = folders.folder_name and a.media_type = 'video')) as video,
                    sum(has_livephoto != 0) as livephoto,
                    sum(has_images != 0 and has_livephoto != 0) as paired,
                    sum(has_images = 0 or has_livephoto = 0) as unpaired,
                    sum(is_favorite != 0) as favorites
                from folders
            """).fetchone()
            counts = {key: int(row['all_count' if key == 'all' else key] or 0)
                      for key in ('all', 'images', 'video', 'livephoto', 'paired', 'unpaired', 'favorites')}
            years: dict[str, list[str]] = {}
            for item in conn.execute("""
                select coalesce(nullif(substr(pub_time, 1, 4), ''), '未知') as year,
                       coalesce(nullif(substr(pub_time, 1, 7), ''), '未知') as month
                from folders group by year, month order by year desc, month desc
            """):
                years.setdefault(item['year'], []).append(item['month'])
            subscriptions = [dict(item) for item in conn.execute("""
                select subscription_uid as uid,
                       coalesce(nullif(max(subscription_name), ''), 'UID ' || subscription_uid) as name,
                       count(*) as count
                from folders where coalesce(subscription_uid, '') != ''
                group by subscription_uid order by name
            """)]
        return {"counts": counts, "years": years, "subscriptions": subscriptions}

    def _fallback_pair_items(self, folders: list[dict], category: str, sort_order: str = "desc", assets_by_folder=None) -> list[dict]:
        output: list[dict] = []
        reverse = sort_order != "asc"
        sorted_folders = sorted(
            folders,
            key=lambda folder: (str(folder.get("created_at") or "") if sort_order == "imported" else int(folder.get("pub_ts") or 0), str(folder.get("folder_name") or "")),
            reverse=reverse,
        )
        for folder in sorted_folders:
            detail = self.get_folder_detail(folder['folder_name'], folder=folder,
                                           assets=None if assets_by_folder is None else assets_by_folder.get(folder['folder_name'], []), enrich=False)
            if not detail:
                continue
            for pair in detail["pairs"]:
                if not self._match_pair(pair, category):
                    continue
                preview = pair.get("image") or pair.get("livephoto") or {}
                output.append(
                    {
                        "item_key": f"{folder['folder_name']}::{pair['pair_index']}",
                        "folder_name": folder["folder_name"],
                        "pair_index": pair["pair_index"],
                        "title": folder.get("title") or folder["folder_name"],
                        "imported_at": folder.get("created_at"),
                        "pub_time": folder.get("pub_time"),
                        "pub_ts": int(folder.get("pub_ts") or 0),
                        "subscription_uid": str(folder.get("subscription_uid") or ""),
                        "subscription_name": folder.get("subscription_name") or "",
                        "is_favorite": bool(folder.get("is_favorite")),
                        "year_key": (folder.get("pub_time") or "")[:4],
                        "month_key": (folder.get("pub_time") or "")[:7],
                        "has_images": bool(pair.get("image")),
                        "has_livephoto": bool(pair.get("livephoto")),
                        "preview_url": pair.get("preview_url"),
                        "preview_kind": pair.get("preview_kind"),
                        "thumb_url": pick_thumb_url([preview], levels=INDEX_THUMB_LEVELS, original_last=True),
                        "small_thumb_url": preview.get("small_thumb_url"),
                        "image": pair.get("image"),
                        "livephoto": pair.get("livephoto"),
                        "display_ratio": pair.get("display_ratio"),
                        "width": preview.get("width"),
                        "height": preview.get("height"),
                    }
                )
        return output

    def _match(
        self,
        folder: dict,
        category: str,
        year: str | None,
        month: str | None,
        start_month: str | None,
        end_month: str | None,
        subscription_uids: list[str] | None,
        source_kind: str,
        xhs_uids: set[str] | None = None,
    ) -> bool:
        pub_time = folder.get("pub_time", "")
        month_key = pub_time[:7] if pub_time else ""
        if subscription_uids:
            if str(folder.get("subscription_uid") or "") not in {str(uid) for uid in subscription_uids}:
                return False
        elif not self._match_source_kind(folder.get("subscription_uid"), source_kind, xhs_uids):
            return False
        if year and pub_time[:4] != year:
            return False
        if month and pub_time[:7] != month:
            return False
        if start_month or end_month:
            if not month_key:
                return False
            range_start = min(filter(None, [start_month, end_month]))
            range_end = max(filter(None, [start_month, end_month]))
            if month_key < range_start or month_key > range_end:
                return False
        if category == "all":
            return True
        if category == "video":
            return any(asset["media_type"] == "video" for asset in self.db.list_assets_for_folder(folder["folder_name"]))
        if category == "images":
            return bool(folder["has_images"])
        if category == "livephoto":
            return bool(folder["has_livephoto"])
        if category == "paired":
            return bool(folder["has_images"] and folder["has_livephoto"])
        if category == "unpaired":
            return not (folder["has_images"] and folder["has_livephoto"])
        if category == "favorites":
            return bool(folder.get("is_favorite"))
        if category == "recent":
            return True
        return True

    def _normalize_source_kind(self, source_kind: str | None) -> str:
        if source_kind in {"up", "site", "xhs"}:
            return str(source_kind)
        return "all"

    def _match_source_kind(self, subscription_uid: object, source_kind: str, xhs_uids: set[str] | None = None) -> bool:
        uid = str(subscription_uid or "")
        if source_kind in {"site", "xhs"} and xhs_uids is None:
            xhs_uids = self.db.xhs_subscription_uids()
        if source_kind == "xhs":
            return uid in xhs_uids
        if source_kind == "site":
            return uid.startswith("site:") and uid not in xhs_uids
        if source_kind == "up":
            return not uid.startswith("site:")
        return True

    def _match_pair(self, pair: dict, category: str) -> bool:
        has_image = bool(pair.get("image"))
        has_livephoto = bool(pair.get("livephoto"))
        if category == "all":
            return True
        if category == "images":
            return has_image
        if category == "livephoto":
            return has_livephoto
        if category == "paired":
            return has_image and has_livephoto
        if category == "unpaired":
            return not (has_image and has_livephoto)
        return True
