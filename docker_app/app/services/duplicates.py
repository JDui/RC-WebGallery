from __future__ import annotations

import hashlib
import heapq
import itertools
import time
import json
import math
import threading
from collections import OrderedDict, defaultdict, deque
from contextlib import contextmanager
from dataclasses import dataclass, field, replace
from functools import cmp_to_key
from pathlib import Path
from typing import Any, Callable, Iterator

from app.db import Database
from app.services.duplicate_index import (CandidateSpool, DuplicateIndex, EquivalentAlbumLinks, GROUP_PREVIEW_SIZE, MAX_GROUP_ITEMS, MAX_PAGE_SIZE, file_identity, native_hash_pairs)
from app.services.image_similarity import color_distance, hamming_distance, image_fingerprint, parse_fingerprint
from app.services.storage import StorageService
from app.services.task_priority import TaskPriorityCoordinator
from app.services.utils import loads_json, now_iso


MAX_HASH_DISTANCE = 32
MAX_ASPECT_LOG_DISTANCE = 0.24
LOW_CONTRAST_LIMIT = 12
LOW_CONTRAST_COLOR_DISTANCE = 36
DUPLICATE_CACHE_VERSION = 9


@dataclass
class DuplicateDeletion:
    cache_key: str
    threshold: int
    expected_signature: str


@dataclass(slots=True)
class DuplicateAsset:
    id: int
    folder_name: str
    pair_index: int
    fingerprint: str
    hash_bits: int
    color: tuple[int, int, int]
    contrast: int
    width: int
    height: int
    file_size_bytes: int
    preview_url: str | None
    tile: dict[str, Any] | None = None

    @property
    def aspect_ratio(self) -> float:
        return max(1.0 / 20.0, min(20.0, self.width / max(self.height, 1)))


@dataclass
class BKNode:
    value: int
    indexes: list[int] = field(default_factory=list)
    children: dict[int, "BKNode"] = field(default_factory=dict)

    def add(self, value: int, index: int) -> None:
        node = self
        while True:
            distance = hamming_distance(node.value, value)
            if distance == 0:
                node.indexes.append(index)
                return
            child = node.children.get(distance)
            if child is None:
                node.children[distance] = BKNode(value=value, indexes=[index])
                return
            node = child

    def query(self, value: int, limit: int, output: list[int]) -> None:
        pending = [self]
        while pending:
            node = pending.pop()
            distance = hamming_distance(node.value, value)
            if distance <= limit:
                output.extend(node.indexes)
            minimum, maximum = max(1, distance - limit), distance + limit
            pending.extend(child for edge, child in node.children.items() if minimum <= edge <= maximum)


class DuplicateActionObsolete(RuntimeError):
    """The confirmed duplicate group no longer exists or has changed."""


class DuplicateService:
    def __init__(
        self,
        db: Database,
        storage: StorageService,
        priority: TaskPriorityCoordinator | None = None,
    ) -> None:
        self.db = db
        self.storage = storage
        self.priority = priority
        self.index = DuplicateIndex(db.db_path)
        self._signature_aliases: OrderedDict[str, str] = OrderedDict()
        self._cache_lock = threading.RLock()
        self._operation_lock = threading.RLock()
        self._state_lock = threading.Lock()
        self._scanning = False
        self._scan_stats: dict[str, Any] = {}
        self._fingerprints = None
        self.scan_checkpoint: Callable[[], None] | None = None

    def invalidate_cache(self) -> None:
        """Drop derived URLs after a storage-layout change; keep ignore choices."""
        with self._operation_lock:
            self.index.invalidate()
            self._signature_aliases.clear()

    @property
    def scanning(self) -> bool:
        with self._state_lock:
            return self._scanning

    def _input_signature(self, threshold: int, source_signature: str) -> str:
        digest = hashlib.sha256(f"{DUPLICATE_CACHE_VERSION}:{threshold}:{source_signature}".encode())
        for row in self.db.iter_duplicate_assets():
            self._background_checkpoint()
            digest.update(str(row["id"]).encode())
            for relative in self._fingerprint_sources(row):
                path = self.storage.resolve_storage_path(relative) if relative else None
                digest.update(json.dumps(file_identity(path), ensure_ascii=False, separators=(",", ":")).encode())
        return digest.hexdigest()

    def _rebuild(self, threshold: int) -> None:
        with self._operation_lock:
            with self._state_lock:
                self._scanning = True
            started = time.perf_counter()
            try:
                source_signature = self.db.duplicate_content_signature(include_fingerprints=False)
                input_signature = self._input_signature(threshold, source_signature)
                previous = self.index.metadata()
                cache_key = self._cache_key(threshold)
                if previous and previous["input_signature"] == input_signature and previous["cache_key"] == cache_key:
                    self.index.update_state(stats={**previous["stats"], "reused": True, "candidate_engine": "unchanged-input",
                                                  "candidates": 0, "fingerprint_decodes": 0, "fingerprint_cache_hits": 0,
                                                  "seconds": round(time.perf_counter() - started, 4)})
                    return
                generation = self.index.start_generation()
                self._scan_stats = {"reused": False}
                for group in self._build_groups(threshold):
                    self.index.write_group(generation, group)
                rebuilt_key = self._cache_key(threshold)
                after_source = self.db.duplicate_content_signature(include_fingerprints=False)
                # A scan never certifies changes made concurrently by another task.
                if source_signature != after_source or input_signature != self._input_signature(threshold, after_source):
                    rebuilt_key += ":stale"
                self._scan_stats["seconds"] = round(time.perf_counter() - started, 4)
                self.index.publish(generation, rebuilt_key, input_signature, self._scan_stats)
                self._signature_aliases.clear()
            finally:
                with self._state_lock:
                    self._scanning = False

    def list_groups(self, include_ignored: bool = False, force: bool = False, *, limit: int = 50, offset: int = 0) -> dict[str, Any]:
        threshold = self._image_threshold()
        if force:
            self._rebuild(threshold)
        limit = max(1, min(MAX_PAGE_SIZE, int(limit)))
        offset = max(0, int(offset))
        # Only metadata/page reads enter this lock. A background scan builds a
        # different generation and never holds it while waiting or doing I/O.
        with self._cache_lock:
            ignored = self.db.list_ignored_duplicate_signatures()
            metadata, groups, total, active = self.index.page(ignored, include_ignored, limit, offset)
        scanning = self.scanning
        # A foreground cache read never hashes the library. A changed revision
        # leaves the committed result visible but conservatively stale until a
        # background scan or destructive worker verifies the full digest.
        signature = self.db.cached_duplicate_content_signature() if metadata is not None and not scanning else None
        cache_key = f"v{DUPLICATE_CACHE_VERSION}:{threshold}:{signature}" if signature is not None else None
        self.db.set_sidebar_count("duplicates", active, "重复内容")
        return {
            "items": [self._public_group(group, group["signature"] in ignored) for group in groups],
            "total": total, "active_total": active, "offset": offset, "limit": limit,
            "has_more": offset + len(groups) < total,
            "image_threshold": threshold, "has_cache": metadata is not None,
            "cache_stale": metadata is None or scanning or metadata["cache_key"] != cache_key,
            "cache_updated_at": metadata["updated_at"] if metadata else None,
            "cache_generation": metadata["revision"] if metadata else None,
            "scanning": scanning,
            "scan_stats": metadata["stats"] if metadata else {},
        }

    def _internal_group(self, signature: str) -> dict[str, Any] | None:
        return self.index.get_group(self._resolve_signature(signature))

    def get_group(self, signature: str, include_ignored: bool = False) -> dict[str, Any] | None:
        group = self._internal_group(signature)
        if not group:
            return None
        ignored = group["signature"] in self.db.list_ignored_duplicate_signatures()
        if ignored and not include_ignored:
            return None
        return self._public_group(group, ignored, full=True)

    def action_summary(self, signature: str) -> dict[str, Any]:
        if self.scanning:
            raise RuntimeError("重复检测正在进行，请检测完成后再处理")
        summary = self.index.action_summary(self._resolve_signature(signature))
        if summary is None:
            raise DuplicateActionObsolete("重复内容项不存在或已经处理")
        # The worker owns the full current-content digest and original-file
        # validation. Request admission must not decode or load an entire group.
        if not summary["cache_key"].startswith(f"v{DUPLICATE_CACHE_VERSION}:{self._image_threshold()}:"):
            raise RuntimeError("检测设置已变化，请重新检测重复内容后再处理")
        summary.pop("cache_key", None)
        return summary

    def group_member(self, signature: str, folder_name: str) -> dict[str, Any] | None:
        return self.index.member(self._resolve_signature(signature), folder_name)

    def group_page(self, signature: str, *, limit: int = GROUP_PREVIEW_SIZE, offset: int = 0) -> dict[str, Any] | None:
        page = self.index.item_page(self._resolve_signature(signature), max(1, min(MAX_GROUP_ITEMS, int(limit))), max(0, int(offset)))
        if page:
            self._project_previews(page)
        return page

    def ignore_group(self, signature: str) -> dict[str, Any]:
        # The scan's fingerprint transaction can hold the derived SQLite writer
        # for a long time. Do not let an interactive ignore wait for that writer,
        # including a scan that starts between the state check and this action.
        if self.scanning or not self._operation_lock.acquire(blocking=False):
            raise RuntimeError("重复检测或清理正在进行，请任务完成后再处理")
        try:
            resolved = self._resolve_signature(signature)
            names = self.index.member_names(resolved)
            if names is None or resolved in self.db.list_ignored_duplicate_signatures():
                raise RuntimeError("重复内容项不存在或已经处理")
            self.db.ignore_duplicate_group(resolved, names)
            self.index.touch()
            payload = self.list_groups()
            return {"ok": True, "message": "已忽略重复项", "signature": signature,
                    "duplicates": payload, "sidebar_counts": self.db.get_sidebar_count_cache(),
                    "remaining": payload["active_total"]}
        finally:
            self._operation_lock.release()

    def _alias(self, previous: str, current: str) -> None:
        self._signature_aliases[previous] = current
        while len(self._signature_aliases) > 256:
            self._signature_aliases.popitem(last=False)

    def remove_folders(self, folder_names: list[str], change: DuplicateDeletion | None = None) -> dict[str, Any]:
        removed = {str(name) for name in folder_names if str(name)}
        if not removed:
            return self.list_groups()
        with self._operation_lock:
            metadata = self.index.metadata()
            if metadata is None:
                return self.list_groups()
            affected = self.index.affected_groups(removed)
            for signature in affected:
                group = self.index.get_group(signature)
                remaining = {str(item["folder_name"]) for item in group["items"]} - removed
                self.index.remove_groups([signature])
                rebuilt_signatures = []
                if len(remaining) >= 2:
                    for rebuilt in self._build_groups(self._image_threshold(), remaining):
                        self.index.write_group(metadata["generation"], rebuilt)
                        rebuilt_signatures.append(rebuilt["signature"])
                self._alias(signature, rebuilt_signatures[0] if len(rebuilt_signatures) == 1 else "")
            self._persist_incremental_cache(change)
            return self.list_groups()

    def cleanup_plan(self, signature: str) -> dict[str, Any]:
        self._require_fresh_cache()
        group = self._internal_group(signature)
        if not group:
            raise RuntimeError("重复内容项不存在或已经处理")
        return {"folder_names": [str(item["folder_name"]) for item in group.get("items", [])],
                "targets": [dict(target) for target in group.get("_cleanup_targets", [])]}

    def _require_fresh_cache(self) -> None:
        if self.scanning:
            raise RuntimeError("重复检测正在进行，请检测完成后再处理")
        metadata = self.index.metadata()
        if metadata is None or metadata["cache_key"] != self._cache_key(self._image_threshold()):
            raise RuntimeError("图库或检测设置已变化，请重新检测重复内容后再处理")

    def resolve_plan(self, signature: str, keep_folder_name: str) -> list[str]:
        self._require_fresh_cache()
        group = self.get_group(signature)
        if not group:
            raise RuntimeError("重复内容项不存在或已经处理")
        keep = next((item for item in group["items"] if item["folder_name"] == keep_folder_name), None)
        if not keep or not keep.get("can_keep_only"):
            raise RuntimeError("所选贴文未覆盖其余贴文的全部图片，或其余贴文含实况、视频；请使用仅清理重复或逐条处理")
        links = self.index.keeper_links(group["signature"], keep_folder_name)
        rows = self.db.list_assets_for_folders([str(item["folder_name"]) for item in group["items"]])
        by_id = {int(row["id"]): row for row in rows}
        if not any(row["folder_name"] == keep_folder_name for row in rows):
            raise RuntimeError("所选保留贴文的图片已缺失，请重新检测后再处理")
        fingerprints = {}
        covered = set()
        for left_id, right_id in links:
            left, right = by_id.get(left_id), by_id.get(right_id)
            if not left or not right:
                continue
            if left["folder_name"] != keep_folder_name and right["folder_name"] != keep_folder_name:
                continue
            for row in (left, right):
                if row["id"] not in fingerprints:
                    path = self.storage.resolve_storage_path(row.get("rel_path"))
                    fingerprints[row["id"]] = parse_fingerprint(image_fingerprint(path) if path else None)
            left_fp, right_fp = fingerprints[left_id], fingerprints[right_id]
            if left_fp is None or right_fp is None:
                continue
            if hamming_distance(left_fp[0], right_fp[0]) > MAX_HASH_DISTANCE:
                continue
            if max(left_fp[2], right_fp[2]) <= LOW_CONTRAST_LIMIT and color_distance(left_fp[1], right_fp[1]) > LOW_CONTRAST_COLOR_DISTANCE:
                continue
            covered.add(right_id if left["folder_name"] == keep_folder_name else left_id)
        if any(row["id"] not in covered for row in rows if row["folder_name"] != keep_folder_name):
            raise RuntimeError("原图复核未能覆盖其余贴文的全部图片，请重新检测或使用仅清理重复")
        self._require_fresh_cache()
        return [str(item["folder_name"]) for item in group["items"]]

    def validate_cleanup_targets(self, signature: str, targets: list[dict[str, Any]]) -> None:
        plan = self.cleanup_plan(signature)
        if targets != plan["targets"]:
            raise RuntimeError("重复图片清理计划已变化，请重新检测后再处理")
        # 后台排队期间文件可能被替换；清理前直接回读文件，不能只信任数据库指纹。
        rows = self.db.list_assets_for_folders(plan["folder_names"])
        images = {int(row["id"]): row for row in rows if row.get("media_type") == "image"}
        checked: set[int] = set()
        for target in targets:
            for key in ("asset_id", "keep_asset_id"):
                asset_id = int(target[key])
                if asset_id in checked:
                    continue
                row = images.get(asset_id)
                path = self.storage.resolve_storage_path(row.get("rel_path")) if row else None
                if not path or not path.is_file():
                    raise RuntimeError("待清理图片或对应保留图片已缺失，请重新检测后再处理")
                # 计划生成时已验证两张原图相似，此处确认原图仍与计划一致即可。
                # 缩略图是可重建的派生文件，不能与旧索引指纹逐字比较来判断原图是否变化。
                source_key = "source_fingerprint" if key == "asset_id" else "keep_source_fingerprint"
                if image_fingerprint(path) != target[source_key]:
                    raise RuntimeError("待清理原图或对应保留原图已变化，请重新检测后再处理")
                checked.add(asset_id)
        self._require_fresh_cache()

    def complete_cleanup(self, signature: str, change: DuplicateDeletion | None = None) -> dict[str, Any]:
        with self._operation_lock:
            resolved = self._resolve_signature(signature)
            self.index.remove_groups([resolved])
            self._alias(str(signature), "")
            if resolved and resolved != str(signature):
                self._alias(resolved, "")
            self._persist_incremental_cache(change)
            return self.list_groups()

    @contextmanager
    def track_deletions(
        self, *, asset_ids: list[int] | None = None, folder_names: list[str] | None = None,
    ) -> Iterator[DuplicateDeletion | None]:
        with self._operation_lock:
            threshold = self._image_threshold()
            key = self._cache_key(threshold)
            metadata = self.index.metadata()
            change = None
            if metadata and key == metadata["cache_key"]:
                expected = self.db.duplicate_content_signature(
                    exclude_asset_ids=asset_ids or (), exclude_folder_names=folder_names or (),
                )
                change = DuplicateDeletion(key, threshold, expected)
            yield change

    def _persist_incremental_cache(self, change: DuplicateDeletion | None = None) -> None:
        metadata = self.index.metadata()
        if metadata is None:
            return
        key = metadata["cache_key"]
        if change and change.cache_key == key and change.threshold == self._image_threshold():
            if self.db.duplicate_content_signature() == change.expected_signature:
                key = self._cache_key(change.threshold)
        self.index.update_state(cache_key=key)

    def _resolve_signature(self, signature: str) -> str:
        current = str(signature)
        visited = set()
        while current and current not in visited and current in self._signature_aliases:
            visited.add(current)
            current = self._signature_aliases[current]
        return current

    def _build_groups(self, threshold: int, folder_names: set[str] | None = None) -> Iterator[dict[str, Any]]:
        self._background_checkpoint()
        folder_fields = ("folder_name", "title", "text_prefix", "pub_time", "pub_ts", "subscription_uid", "subscription_name", "has_livephoto", "is_favorite")
        folders = {str(item["folder_name"]): {key: item.get(key) for key in folder_fields}
                   for item in self.db.iter_folders()
                   if folder_names is None or str(item["folder_name"]) in folder_names}
        self.index._prepare()
        with self.index.fingerprints(prune=folder_names is None) as fingerprints:
            self._fingerprints = fingerprints
            spool = CandidateSpool(self.index.root, self._background_checkpoint)
            try:
                assets = self._duplicate_assets(folders)
                fingerprints.conn.commit()
                self._scan_stats["assets"] = len(assets)
                if len(assets) < 2:
                    return
                counts: dict[str, int] = defaultdict(int)
                for asset in assets:
                    counts[asset.folder_name] += 1
                # A folder with fewer than threshold images cannot participate in
                # any accepted maximum matching, regardless of candidate recall.
                assets = [asset for asset in assets if counts[asset.folder_name] >= threshold]
                if len(assets) < 2:
                    return
                assets_by_folder: dict[str, list[DuplicateAsset]] = defaultdict(list)
                indices_by_folder: dict[str, list[int]] = defaultdict(list)
                for index, asset in enumerate(assets):
                    assets_by_folder[asset.folder_name].append(asset)
                    indices_by_folder[asset.folder_name].append(index)
                equivalent = self._equivalent_albums(assets, indices_by_folder)
                if equivalent is not None:
                    member_names = set(indices_by_folder)
                    group = self._group_payload(member_names, equivalent, folders, assets, assets_by_folder)
                    fingerprints.conn.commit()
                    self._scan_stats.update(candidate_engine="compressed-equivalent-albums", candidates=0,
                                            selected_matches=group["matched_image_count"],
                                            unique_hashes=len({asset.hash_bits for asset in assets}),
                                            fingerprint_cache_hits=fingerprints.hits, fingerprint_decodes=fingerprints.misses)
                    yield group
                    return
                # Hash equality is indexed once; repeated images no longer add
                # repeated BK nodes or native search records.
                buckets: dict[int, list[int]] = defaultdict(list)
                for index, asset in enumerate(assets):
                    buckets[asset.hash_bits].append(index)
                hashes = list(buckets)
                indexes = list(buckets.values())
                del buckets

                def add_pair(left_index: int, right_index: int, distance: int) -> None:
                    left, right = assets[left_index], assets[right_index]
                    if left.folder_name == right.folder_name or not self._assets_similar(left, right):
                        return
                    if left.folder_name > right.folder_name:
                        left, right = right, left
                        left_index, right_index = right_index, left_index
                    spool.add((left.folder_name, right.folder_name), distance, left_index, right_index)

                for bucket in indexes:
                    for left, right in itertools.combinations(bucket, 2):
                        self._background_checkpoint()
                        add_pair(left, right, 0)
                pairs = native_hash_pairs(hashes, Path(spool.directory.name), self._background_checkpoint)
                self._scan_stats["candidate_engine"] = "native-multi-index" if pairs is not None else "python-bk-tree"
                if pairs is None:
                    def fallback() -> Iterator[tuple[int, int, int]]:
                        root = None
                        for right, value in enumerate(hashes):
                            self._background_checkpoint()
                            matches: list[int] = []
                            if root is not None:
                                root.query(value, MAX_HASH_DISTANCE, matches)
                            for left in matches:
                                yield left, right, hamming_distance(hashes[left], value)
                            if root is None:
                                root = BKNode(value=value, indexes=[right])
                            else:
                                root.add(value, right)
                    pairs = fallback()
                try:
                    for left_hash, right_hash, distance in pairs:
                        self._background_checkpoint()
                        for pair_number, (left, right) in enumerate(itertools.product(indexes[left_hash], indexes[right_hash])):
                            if pair_number % 256 == 0:
                                self._background_checkpoint()
                            add_pair(left, right, distance)
                finally:
                    if hasattr(pairs, "close"):
                        pairs.close()
                parent: dict[str, str] = {}

                def find(name: str) -> str:
                    parent.setdefault(name, name)
                    while parent[name] != name:
                        parent[name] = parent[parent[name]]
                        name = parent[name]
                    return name

                for left, right in spool.select(threshold):
                    lroot, rroot = find(left), find(right)
                    if lroot != rroot:
                        parent[rroot] = lroot
                self._scan_stats.update(candidates=spool.candidate_count, selected_matches=spool.match_count, unique_hashes=len(hashes))
                components: dict[str, set[str]] = defaultdict(set)
                for name in parent:
                    components[find(name)].add(name)
                assets_by_folder: dict[str, list[DuplicateAsset]] = defaultdict(list)
                for asset in assets:
                    assets_by_folder[asset.folder_name].append(asset)
                for member_names in components.values():
                    self._background_checkpoint()
                    if len(member_names) < 2:
                        continue
                    group = self._group_payload(member_names, spool.links(member_names), folders, assets, assets_by_folder)
                    fingerprints.conn.commit()
                    yield group
                self._scan_stats.update(fingerprint_cache_hits=fingerprints.hits, fingerprint_decodes=fingerprints.misses)
            finally:
                self._fingerprints = None
                spool.close()

    @staticmethod
    def _equivalent_albums(assets: list[DuplicateAsset], by_folder: dict[str, list[int]]) -> EquivalentAlbumLinks | None:
        if len(by_folder) < 2:
            return None
        ordered = {name: sorted(indexes, key=lambda index: (assets[index].fingerprint, assets[index].aspect_ratio, assets[index].id))
                   for name, indexes in by_folder.items()}
        signatures = {tuple((assets[index].fingerprint, assets[index].aspect_ratio) for index in indexes)
                      for indexes in ordered.values()}
        if len(signatures) == 1:
            return EquivalentAlbumLinks(ordered)
        # Different album lengths also form rank cliques if every image has the
        # same hash and all cross-folder aspect/color checks are guaranteed true.
        if len({asset.hash_bits for asset in assets}) != 1:
            return None
        aspects = [asset.aspect_ratio for asset in assets]
        if abs(math.log(max(aspects) / min(aspects))) > MAX_ASPECT_LOG_DISTANCE:
            return None
        low = [asset.color for asset in assets if asset.contrast <= LOW_CONTRAST_LIMIT]
        if low:
            box_diagonal_squared = sum((max(color[c] for color in low) - min(color[c] for color in low)) ** 2 for c in range(3))
            if box_diagonal_squared > LOW_CONTRAST_COLOR_DISTANCE ** 2:
                return None
        return EquivalentAlbumLinks({name: sorted(indexes) for name, indexes in by_folder.items()})

    def _image_threshold(self) -> int:
        value = self.db.get_settings().get("duplicate_image_threshold", 2)
        try:
            return max(1, min(100, int(value)))
        except (TypeError, ValueError):
            return 2

    def _cache_key(self, threshold: int, *, snapshot: dict[str, list[dict[str, Any]]] | None = None) -> str:
        return f"v{DUPLICATE_CACHE_VERSION}:{threshold}:{self.db.duplicate_content_signature(snapshot=snapshot)}"

    def _fingerprint_sources(self, row):
        if getattr(self.storage, "uses_immich", False):
            return [row.get("rel_path")]
        return dict.fromkeys((row.get("small_thumb_rel_path"), row.get("thumb_rel_path"), row.get("rel_path")))

    def _duplicate_assets(self, folders: dict[str, dict[str, Any]]) -> list[DuplicateAsset]:
        output = []
        fingerprint_updates: dict[int, str] = {}
        rows = self.db.iter_duplicate_assets(sorted(folders))
        for row in rows:
            self._background_checkpoint()
            if row.get("media_type") != "image" or row.get("folder_name") not in folders:
                continue
            # 主动检测核对当前文件身份；尺寸、纳秒时间戳或 inode 变化都会重新解码。
            # 从最小派生图开始尝试，路径失效或解码失败时回退。
            fingerprint = None
            candidates = self._fingerprint_sources(row)
            for relative in candidates:
                path = self.storage.resolve_storage_path(relative) if relative else None
                fingerprint = self._fingerprints.get(path) if self._fingerprints else (image_fingerprint(path) if path else None)
                if fingerprint:
                    break
            parsed = parse_fingerprint(fingerprint)
            if not fingerprint or parsed is None:
                continue
            if fingerprint != row.get("duplicate_fingerprint") and row.get("id"):
                fingerprint_updates[int(row["id"])] = fingerprint
                if len(fingerprint_updates) >= 512:
                    self.db.set_asset_duplicate_fingerprints(fingerprint_updates)
                    fingerprint_updates.clear()
            hash_bits, color, contrast = parsed
            preview_url = self.storage.storage_url(row.get("small_thumb_rel_path")) or self.storage.storage_url(row.get("rel_path")) or ""
            source_path = self.storage.resolve_storage_path(row.get("rel_path"))
            file_size_bytes = 0
            if source_path:
                try:
                    file_size_bytes = max(0, int(source_path.stat().st_size))
                except (FileNotFoundError, OSError):
                    file_size_bytes = 0
            output.append(
                DuplicateAsset(
                    id=int(row.get("id") or 0),
                    folder_name=folders[str(row["folder_name"])]["folder_name"],
                    pair_index=int(row.get("pair_index") or 0),
                    fingerprint=fingerprint,
                    hash_bits=hash_bits,
                    color=color,
                    contrast=contrast,
                    width=max(1, int(row.get("width") or 1)),
                    height=max(1, int(row.get("height") or 1)),
                    file_size_bytes=file_size_bytes,
                    preview_url=preview_url,
                )
            )
        self.db.set_asset_duplicate_fingerprints(fingerprint_updates)
        return output

    def _assets_similar(self, left: DuplicateAsset, right: DuplicateAsset) -> bool:
        if abs(math.log(left.aspect_ratio / right.aspect_ratio)) > MAX_ASPECT_LOG_DISTANCE:
            return False
        distance = hamming_distance(left.hash_bits, right.hash_bits)
        if distance > MAX_HASH_DISTANCE:
            return False
        if max(left.contrast, right.contrast) <= LOW_CONTRAST_LIMIT:
            return color_distance(left.color, right.color) <= LOW_CONTRAST_COLOR_DISTANCE
        return True

    def _background_checkpoint(self) -> None:
        if self.scan_checkpoint is not None and self.scanning:
            self.scan_checkpoint()
        elif self.priority is not None:
            self.priority.background_checkpoint()

    def _maximum_matches(self, matches: list[tuple[int, int, int]]) -> list[tuple[int, int, int]]:
        adjacency: dict[int, list[int]] = defaultdict(list)
        distances = {}
        for distance, left, right in sorted(set(matches)):
            adjacency[left].append(right)
            distances[left, right] = distance
        left_match: dict[int, int] = {}
        right_match: dict[int, int] = {}
        # 用增广路径求最大数量一对一匹配，近距离优先遍历；不依赖递归深度。
        for start in sorted(adjacency):
            self._background_checkpoint()
            queue = deque([start])
            seen_left = {start}
            previous: dict[int, int] = {}
            free_right = None
            while queue and free_right is None:
                left = queue.popleft()
                for right in adjacency[left]:
                    if right in previous:
                        continue
                    previous[right] = left
                    if right not in right_match:
                        free_right = right
                        break
                    next_left = right_match[right]
                    if next_left not in seen_left:
                        seen_left.add(next_left)
                        queue.append(next_left)
            while free_right is not None:
                left = previous[free_right]
                old_right = left_match.get(left)
                left_match[left] = free_right
                right_match[free_right] = left
                free_right = old_right
        return sorted((distances[left, right], left, right) for left, right in left_match.items())

    def _group_payload(
        self,
        member_names: set[str],
        links: dict[tuple[str, str], list[tuple[int, int, int]]],
        folders: dict[str, dict[str, Any]],
        assets: list[DuplicateAsset],
        assets_by_folder: dict[str, list[DuplicateAsset]],
    ) -> dict[str, Any]:
        signature_source = [
            (name, sorted(asset.fingerprint for asset in assets_by_folder[name]))
            for name in sorted(member_names)
        ]
        signature = hashlib.sha256(
            json.dumps(signature_source, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        ).hexdigest()
        matched_by_folder: dict[str, set[int]] = defaultdict(set)
        media_by_folder: dict[str, list[dict[str, Any]]] = defaultdict(list)
        for row in self.db.list_assets_for_folders(sorted(member_names)):
            media_by_folder[str(row["folder_name"])].append(row)
        match_rows = []
        match_serial = 0
        covered_by_folder: dict[str, int] = defaultdict(int)
        total_distance = 0
        total_matches = 0
        if isinstance(links, EquivalentAlbumLinks):
            lengths = sorted(len(indexes) for indexes in links.by_folder.values())
            total_matches = sum(length * (len(lengths) - position - 1) for position, length in enumerate(lengths))
            eligible_sizes = sorted(len(media_by_folder[name]) for name in member_names
                                    if len(media_by_folder[name]) == len(links.by_folder[name])
                                    and all(row.get("media_type") == "image" for row in media_by_folder[name]))
            import bisect
            for name, indexes in links.by_folder.items():
                other_max = lengths[-2] if len(indexes) == lengths[-1] else lengths[-1]
                matched_by_folder[name].update(assets[index].id for index in indexes[:other_max])
                own_is_eligible = (len(media_by_folder[name]) == len(indexes)
                                   and all(row.get("media_type") == "image" for row in media_by_folder[name]))
                covered_by_folder[name] = bisect.bisect_right(eligible_sizes, len(indexes)) - int(own_is_eligible)
            for _, left_index, right_index in links.first_matches():
                left, right = assets[left_index], assets[right_index]
                match_rows.append((100, -match_serial, {
                    "left_folder_name": left.folder_name, "right_folder_name": right.folder_name,
                    "left_pair_index": left.pair_index, "right_pair_index": right.pair_index,
                    "left_url": left.preview_url, "right_url": right.preview_url, "similarity": 100,
                }))
                match_serial += 1
        else:
            for pair, pair_matches in links.items():
                for distance, left_index, right_index in pair_matches:
                    left = assets[left_index]
                    right = assets[right_index]
                    matched_by_folder[left.folder_name].add(left.id)
                    matched_by_folder[right.folder_name].add(right.id)
                    total_distance += distance
                    total_matches += 1
                    similarity = round((1 - distance / 256) * 100)
                    match = {
                        "left_folder_name": left.folder_name, "right_folder_name": right.folder_name,
                        "left_pair_index": left.pair_index, "right_pair_index": right.pair_index,
                        "left_url": left.preview_url, "right_url": right.preview_url, "similarity": similarity,
                    }
                    entry = (similarity, -match_serial, match)
                    match_serial += 1
                    if len(match_rows) < 64:
                        heapq.heappush(match_rows, entry)
                    elif entry[:2] > match_rows[0][:2]:
                        heapq.heapreplace(match_rows, entry)
                for keeper, other in (pair, tuple(reversed(pair))):
                    media = media_by_folder[other]
                    if len(pair_matches) == len(media) and all(row.get("media_type") == "image" for row in media):
                        covered_by_folder[keeper] += 1
        cleanup_targets = self._safe_cleanup_targets(links, assets, folders, media_by_folder)
        items = []
        for name in sorted(member_names, key=lambda item: int(folders[item].get("pub_ts") or 0), reverse=True):
            folder = folders[name]
            folder_assets = sorted(assets_by_folder[name], key=lambda item: (item.pair_index, item.id))
            preview_ids = {asset.id for asset in folder_assets[:4]}
            previews = {int(row["id"]): self._asset_tile(row) for row in media_by_folder[name] if int(row["id"]) in preview_ids}
            items.append(
                {
                    "folder_name": name,
                    "title": folder.get("title") or name,
                    "text_prefix": folder.get("text_prefix") or "",
                    "pub_time": folder.get("pub_time") or "",
                    "pub_ts": int(folder.get("pub_ts") or 0),
                    "subscription_uid": str(folder.get("subscription_uid") or ""),
                    "subscription_name": folder.get("subscription_name") or "",
                    "has_images": True,
                    "has_livephoto": bool(folder.get("has_livephoto")),
                    "is_favorite": bool(folder.get("is_favorite")),
                    "preview_tiles": [previews[asset.id] for asset in folder_assets[:4] if asset.id in previews],
                    "image_count": len(folder_assets),
                    "asset_count": len(folder_assets),
                    "can_keep_only": covered_by_folder[name] == len(member_names) - 1,
                    "max_resolution_pixels": max(
                        (asset.width * asset.height for asset in folder_assets),
                        default=0,
                    ),
                    "duplicate_match_count": len(matched_by_folder[name]),
                    "duplicate_ratio": round(
                        len(matched_by_folder[name]) / max(len(folder_assets), 1) * 100
                    ),
                }
            )
        self._apply_feature_tags(items)
        similarity = round((1 - total_distance / max(total_matches * 256, 1)) * 100)
        best_matches = [entry[2] for entry in sorted(match_rows, key=lambda entry: entry[:2], reverse=True)]
        return {
            "signature": signature,
            "group_key": signature,
            "_image_links": (() if isinstance(links, EquivalentAlbumLinks) else
                             ((assets[left].folder_name, assets[right].folder_name, assets[left].id, assets[right].id)
                              for matches in links.values() for _, left, right in matches)),
            "_cohort_links": links.cohort_rows(assets) if isinstance(links, EquivalentAlbumLinks) else (),
            "_cleanup_targets": sorted(
                cleanup_targets,
                key=lambda item: (item["folder_name"], item["pair_index"]),
            ),
            "cleanup_candidate_count": len(cleanup_targets),
            "items": items,
            "post_count": len(items),
            "matched_image_count": total_matches,
            "similarity": similarity,
            "latest_pub_ts": max((int(item["pub_ts"]) for item in items), default=0),
            "matches": best_matches,
        }

    def _safe_cleanup_targets(
        self,
        links: dict[tuple[str, str], list[tuple[int, int, int]]],
        assets: list[DuplicateAsset],
        folders: dict[str, dict[str, Any]],
        media_by_folder: dict[str, list[dict[str, Any]]],
    ) -> list[dict[str, Any]]:
        # SelectedLinks queries adjacency from disk. Never materialize the
        # complete image graph in a Python dictionary of sets.
        protected = {
            (name, int(row.get("pair_index") or 0))
            for name, rows in media_by_folder.items()
            for row in rows if row.get("media_type") != "image"
        }
        pair_counts: dict[tuple[str, int], int] = defaultdict(int)
        for name, rows in media_by_folder.items():
            for row in rows:
                pair_counts[name, int(row.get("pair_index") or 0)] += 1
        protected.update(pair for pair, count in pair_counts.items() if count != 1)

        def compare(left: int, right: int) -> int:
            discarded, _ = self._cleanup_asset(assets[left], assets[right], folders)
            return 1 if discarded is assets[left] else -1

        removed: set[int] = set()
        retained: set[int] = set()
        targets = []
        rows_by_id = {int(row["id"]): row for rows in media_by_folder.values() for row in rows}
        source_fingerprints: dict[int, str | None] = {}

        def original(asset: DuplicateAsset) -> DuplicateAsset | None:
            if asset.id not in source_fingerprints:
                row = rows_by_id.get(asset.id, {})
                path = self.storage.resolve_storage_path(row.get("rel_path"))
                source_fingerprints[asset.id] = self._fingerprints.get(path) if self._fingerprints else (image_fingerprint(path) if path else None)
            fingerprint = source_fingerprints[asset.id]
            parsed = parse_fingerprint(fingerprint)
            if parsed is None:
                return None
            bits, color, contrast = parsed
            return replace(asset, fingerprint=fingerprint, hash_bits=bits, color=color, contrast=contrast)

        ordered = sorted(links.asset_indexes(), key=cmp_to_key(compare))
        possible_targets = {index for index in ordered if (assets[index].folder_name, assets[index].pair_index) not in protected}
        for keep_index in ordered:
            self._background_checkpoint()
            if not possible_targets:
                break
            if keep_index in removed:
                continue
            retained.add(keep_index)
            possible_targets.discard(keep_index)
            keep = assets[keep_index]
            neighbors = links.possible_neighbors(keep_index, possible_targets) if isinstance(links, EquivalentAlbumLinks) else links.neighbors(keep_index)
            for index in neighbors:
                asset = assets[index]
                if index not in possible_targets:
                    continue
                discarded, reason = self._cleanup_asset(asset, keep, folders)
                if discarded is not asset:
                    continue
                original_asset, original_keep = original(asset), original(keep)
                if not original_asset or not original_keep or not self._assets_similar(original_asset, original_keep):
                    continue
                removed.add(index)
                possible_targets.discard(index)
                targets.append({
                    "folder_name": asset.folder_name,
                    "pair_index": asset.pair_index,
                    "asset_id": asset.id,
                    "fingerprint": asset.fingerprint,
                    "keep_asset_id": keep.id,
                    "keep_folder_name": keep.folder_name,
                    "keep_pair_index": keep.pair_index,
                    "keep_fingerprint": keep.fingerprint,
                    "source_fingerprint": original_asset.fingerprint,
                    "keep_source_fingerprint": original_keep.fingerprint,
                    "width": asset.width,
                    "height": asset.height,
                    "pixels": asset.width * asset.height,
                    "file_size_bytes": asset.file_size_bytes,
                    "reason": reason,
                })
        return targets

    def _cleanup_asset(
        self,
        left: DuplicateAsset,
        right: DuplicateAsset,
        folders: dict[str, dict[str, Any]],
    ) -> tuple[DuplicateAsset, str]:
        left_pixels = left.width * left.height
        right_pixels = right.width * right.height
        if left_pixels != right_pixels:
            return (left if left_pixels < right_pixels else right), "lower_resolution"

        left_time = int(folders[left.folder_name].get("pub_ts") or 0)
        right_time = int(folders[right.folder_name].get("pub_ts") or 0)
        if left_time != right_time:
            return (left if left_time > right_time else right), "later_published"

        if left.file_size_bytes > 0 and right.file_size_bytes > 0 and left.file_size_bytes != right.file_size_bytes:
            return (left if left.file_size_bytes > right.file_size_bytes else right), "larger_file"

        left_key = (left.folder_name, left.pair_index, left.id)
        right_key = (right.folder_name, right.pair_index, right.id)
        return (left if left_key > right_key else right), "stable_tiebreak"

    def _apply_feature_tags(self, items: list[dict[str, Any]]) -> None:
        if not items:
            return
        resolution_values = [int(item.get("max_resolution_pixels") or 0) for item in items]
        image_counts = [int(item.get("image_count") or 0) for item in items]
        publication_times = [int(item.get("pub_ts") or 0) for item in items]
        best_resolution = max(resolution_values, default=0)
        most_images = max(image_counts, default=0)
        earliest_publication = min(publication_times, default=0)
        resolution_distinct = len(set(resolution_values)) > 1
        image_count_distinct = len(set(image_counts)) > 1
        publication_distinct = len(set(publication_times)) > 1
        for item in items:
            tags = []
            if resolution_distinct and int(item.get("max_resolution_pixels") or 0) == best_resolution:
                tags.append("更高分辨率")
            if image_count_distinct and int(item.get("image_count") or 0) == most_images:
                tags.append("更多图片")
            if publication_distinct and int(item.get("pub_ts") or 0) == earliest_publication:
                tags.append("更早发布")
            item["feature_tags"] = tags

    def _project_previews(self, group):
        if not getattr(self.storage, "uses_immich", False):
            return
        # Existing duplicate snapshots predate the switch and contain local URLs.
        for item in group.get("items", []):
            item["preview_tiles"] = [self.storage.preview_asset(tile) for tile in item.get("preview_tiles", [])]
        matches = group.get("matches", [])
        if matches:
            with self.db.read_connect() as conn:
                for match in matches:
                    for side in ("left", "right"):
                        row = conn.execute("""select id from assets where folder_name=? and pair_index=?
                            and media_type='image' limit 1""",
                            (match[side + "_folder_name"], match[side + "_pair_index"])).fetchone()
                        match[side + "_url"] = f"/api/gallery/immich/{row[0]}" if row else ""

    def _public_group(self, group: dict[str, Any], ignored: bool, *, full: bool = False) -> dict[str, Any]:
        payload = {key: (value[:12] if key == "matches" else value)
                   for key, value in group.items() if not key.startswith("_")}
        items = payload.get("items", [])
        payload["group_items_total"] = int(group.get("post_count", len(items)))
        payload["group_items_truncated"] = not full and payload["group_items_total"] > len(items)
        if not full:
            payload["items"] = items[:GROUP_PREVIEW_SIZE]
            payload["group_items_limit"] = GROUP_PREVIEW_SIZE
            payload["group_items_offset"] = 0
        payload["ignored"] = ignored
        self._project_previews(payload)
        return payload

    def _asset_tile(self, asset: dict[str, Any]) -> dict[str, Any]:
        return {
            "id": int(asset.get("id") or 0),
            "media_type": asset.get("media_type"),
            "pair_index": int(asset.get("pair_index") or 0),
            "filename": asset.get("filename"),
            "url": self.storage.storage_url(asset.get("rel_path")),
            "thumb_url": self.storage.storage_url(asset.get("thumb_rel_path")),
            "small_thumb_url": self.storage.storage_url(asset.get("small_thumb_rel_path")),
            "width": asset.get("width"),
            "height": asset.get("height"),
            "metadata": loads_json(asset.get("metadata_json"), {}),
        }
