"""Bounded-memory derived duplicate index, fingerprint cache and exact candidates.

Everything here is disposable. The authoritative gallery database and originals
remain the source of truth, and original files are revalidated before deletion.
"""
from __future__ import annotations

import hashlib
import json
import os
import selectors
import shutil
import sqlite3
import struct
import subprocess
import tempfile
import threading
import time
import uuid
from collections import deque
from contextlib import closing, contextmanager
from pathlib import Path
from typing import Any, Callable, Iterable, Iterator

from app.services.image_similarity import FINGERPRINT_VERSION, image_fingerprint
from app.services.utils import now_iso


MAX_GROUP_ITEMS = 64
GROUP_PREVIEW_SIZE = 8
MAX_PAGE_SIZE = 100


def file_identity(path: Path | None) -> tuple[Any, ...]:
    if path is None:
        return (None,)
    try:
        stat = path.stat()
        return (str(path), stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns)
    except OSError:
        return (str(path), None)


class DuplicateIndex:
    """One connection per operation; no process-lifetime group or image cache."""

    def __init__(self, db_path: Path) -> None:
        self.root = db_path.parent / "derived-cache" / "duplicates"
        self.path = self.root / "index.sqlite3"
        self._ready = False
        self._init_lock = threading.Lock()

    def _prepare(self) -> None:
        if self._ready:
            return
        with self._init_lock:
            if not self._ready:
                self._initialize()

    def _initialize(self) -> None:
        self.root.mkdir(parents=True, exist_ok=True)
        with closing(sqlite3.connect(self.path, timeout=30)) as conn:
            conn.executescript("""
                pragma journal_mode=wal;
                create table if not exists state (
                    id integer primary key check(id=1), generation text not null,
                    cache_key text not null, input_signature text not null,
                    updated_at text not null, revision text not null, stats_json text not null);
                create table if not exists groups (
                    generation text not null, signature text not null, pub_ts integer not null,
                    similarity integer not null, payload_json text not null,
                    primary key(generation,signature));
                create index if not exists groups_sort on groups(generation,pub_ts desc,similarity desc,signature);
                create table if not exists group_items (
                    generation text not null, signature text not null, position integer not null,
                    folder_name text not null, payload_json text not null,
                    primary key(generation,signature,position));
                create index if not exists group_items_folder on group_items(generation,folder_name);
                create table if not exists cleanup_targets (
                    generation text not null, signature text not null, position integer not null,
                    payload_json text not null, primary key(generation,signature,position));
                create table if not exists links (
                    generation text not null, signature text not null,
                    left_folder text not null, right_folder text not null,
                    left_id integer not null, right_id integer not null,
                    primary key(generation,signature,left_id,right_id));
                create index if not exists links_keeper_left on links(generation,signature,left_folder);
                create index if not exists links_keeper_right on links(generation,signature,right_folder);
                create table if not exists cohort_members (
                    generation text not null, signature text not null, rank integer not null,
                    folder_name text not null, asset_id integer not null,
                    primary key(generation,signature,rank,folder_name));
                create index if not exists cohort_keeper on cohort_members(generation,signature,folder_name);
                create table if not exists fingerprints (
                    path text primary key, identity text not null, fingerprint text not null,
                    last_seen text not null);
            """)
        self._ready = True

    @contextmanager
    def connect(self) -> Iterator[sqlite3.Connection]:
        self._prepare()
        conn = sqlite3.connect(self.path, timeout=30)
        conn.row_factory = sqlite3.Row
        try:
            conn.execute("pragma cache_size=-2048")
            conn.execute("pragma temp_store=file")
            with conn:
                yield conn
        finally:
            conn.close()

    @staticmethod
    def _metadata(row: sqlite3.Row | None) -> dict[str, Any] | None:
        if row is None:
            return None
        value = dict(row)
        value["stats"] = json.loads(value.pop("stats_json"))
        return value

    def metadata(self) -> dict[str, Any] | None:
        with self.connect() as conn:
            return self._metadata(conn.execute("select * from state where id=1").fetchone())

    def invalidate(self) -> None:
        with self.connect() as conn:
            conn.execute("delete from state")
            conn.execute("delete from groups")
            conn.execute("delete from links")
            conn.execute("delete from group_items")
            conn.execute("delete from cleanup_targets")
            conn.execute("delete from cohort_members")

    def start_generation(self) -> str:
        generation = uuid.uuid4().hex
        with self.connect() as conn:
            # Remove abandoned staging work after failure/restart, never live data.
            row = conn.execute("select generation from state where id=1").fetchone()
            current = row[0] if row else ""
            conn.execute("delete from groups where generation != ?", (current,))
            conn.execute("delete from links where generation != ?", (current,))
            conn.execute("delete from group_items where generation != ?", (current,))
            conn.execute("delete from cleanup_targets where generation != ?", (current,))
            conn.execute("delete from cohort_members where generation != ?", (current,))
        return generation

    def write_group(self, generation: str, group: dict[str, Any]) -> None:
        payload = dict(group)
        payload["action_revision"] = uuid.uuid4().hex
        edges = payload.pop("_image_links", ())
        items = payload.pop("items", ())
        targets = payload.pop("_cleanup_targets", ())
        cohorts = payload.pop("_cohort_links", ())
        with self.connect() as conn:
            conn.execute(
                "insert or replace into groups values(?,?,?,?,?)",
                (generation, payload["signature"], payload["latest_pub_ts"], payload["similarity"],
                 json.dumps(payload, ensure_ascii=False, separators=(",", ":"))),
            )
            for table in ("links", "group_items", "cleanup_targets", "cohort_members"):
                conn.execute(f"delete from {table} where generation=? and signature=?", (generation, payload["signature"]))
            conn.executemany("insert into group_items values(?,?,?,?,?)", (
                (generation, payload["signature"], position, item["folder_name"], json.dumps(item, ensure_ascii=False, separators=(",", ":")))
                for position, item in enumerate(items)))
            conn.executemany("insert into cleanup_targets values(?,?,?,?)", (
                (generation, payload["signature"], position, json.dumps(target, ensure_ascii=False, separators=(",", ":")))
                for position, target in enumerate(targets)))
            conn.executemany("insert into cohort_members values(?,?,?,?,?)",
                             ((generation, payload["signature"], *entry) for entry in cohorts))
            conn.executemany(
                "insert or ignore into links values(?,?,?,?,?,?)",
                ((generation, payload["signature"], *edge) for edge in edges),
            )
            conn.execute("update state set revision=?,updated_at=? where id=1 and generation=?",
                         (uuid.uuid4().hex, now_iso(), generation))

    def publish(self, generation: str, cache_key: str, input_signature: str, stats: dict[str, Any]) -> None:
        with self.connect() as conn:
            conn.execute(
                "insert or replace into state values(1,?,?,?,?,?,?)",
                (generation, cache_key, input_signature, now_iso(), uuid.uuid4().hex, json.dumps(stats)),
            )
            conn.execute("delete from groups where generation != ?", (generation,))
            conn.execute("delete from links where generation != ?", (generation,))
            conn.execute("delete from group_items where generation != ?", (generation,))
            conn.execute("delete from cleanup_targets where generation != ?", (generation,))
            conn.execute("delete from cohort_members where generation != ?", (generation,))

    def touch(self) -> None:
        with self.connect() as conn:
            conn.execute("update state set revision=?,updated_at=? where id=1", (uuid.uuid4().hex, now_iso()))

    def update_state(self, *, cache_key: str | None = None, stats: dict[str, Any] | None = None) -> None:
        with self.connect() as conn:
            if cache_key is not None:
                conn.execute(
                    "update state set cache_key=?,input_signature='',updated_at=?,revision=? where id=1",
                    (cache_key, now_iso(), uuid.uuid4().hex),
                )
            if stats is not None:
                conn.execute("update state set stats_json=? where id=1", (json.dumps(stats),))

    def page(self, ignored: set[str], include_ignored: bool, limit: int, offset: int) -> tuple[dict | None, list[dict], int, int]:
        with self.connect() as conn:
            conn.execute("begin")
            metadata = self._metadata(conn.execute("select * from state where id=1").fetchone())
            if metadata is None:
                return None, [], 0, 0
            generation = metadata["generation"]
            conn.execute("create temp table ignored(signature text primary key)")
            conn.executemany("insert into ignored values(?)", ((signature,) for signature in ignored))
            active = int(conn.execute(
                "select count(*) from groups g where generation=? and not exists(select 1 from ignored i where i.signature=g.signature)",
                (generation,),
            ).fetchone()[0])
            total = int(conn.execute("select count(*) from groups where generation=?", (generation,)).fetchone()[0]) if include_ignored else active
            condition = "" if include_ignored else "and not exists(select 1 from ignored i where i.signature=g.signature)"
            rows = conn.execute(
                f"select payload_json from groups g where generation=? {condition} order by pub_ts desc,similarity desc,signature limit ? offset ?",
                (generation, limit, offset),
            )
            groups = []
            for row in rows:
                group = json.loads(row[0])
                group["items"] = self._items(conn, generation, group["signature"], limit=GROUP_PREVIEW_SIZE)
                groups.append(group)
            return metadata, groups, total, active

    @staticmethod
    def _items(conn: sqlite3.Connection, generation: str, signature: str, *, limit: int = -1, offset: int = 0) -> list[dict[str, Any]]:
        return [json.loads(row[0]) for row in conn.execute(
            "select payload_json from group_items where generation=? and signature=? order by position limit ? offset ?",
            (generation, signature, limit, offset))]

    def action_summary(self, signature: str) -> dict[str, Any] | None:
        with self.connect() as conn:
            conn.execute("begin")
            metadata = self._metadata(conn.execute("select * from state where id=1").fetchone())
            if metadata is None:
                return None
            row = conn.execute("select payload_json from groups where generation=? and signature=?", (metadata["generation"], signature)).fetchone()
            if row is None:
                return None
            group = json.loads(row[0])
            return {"signature": signature, "cache_generation": metadata["revision"],
                    "action_revision": group.get("action_revision", metadata["generation"]),
                    "group_items_total": int(group["post_count"]), "post_count": int(group["post_count"]),
                    "cleanup_target_count": int(group.get("cleanup_candidate_count", 0)),
                    "cleanup_candidate_count": int(group.get("cleanup_candidate_count", 0)),
                    "cache_key": metadata["cache_key"]}

    def get_group(self, signature: str) -> dict[str, Any] | None:
        with self.connect() as conn:
            conn.execute("begin")
            row = conn.execute(
                "select generation,payload_json from groups where generation=(select generation from state where id=1) and signature=?",
                (signature,),
            ).fetchone()
            if not row:
                return None
            group = json.loads(row[1])
            group["items"] = self._items(conn, row[0], signature)
            group["_cleanup_targets"] = [json.loads(target[0]) for target in conn.execute(
                "select payload_json from cleanup_targets where generation=? and signature=? order by position", (row[0], signature))]
            return group

    def item_page(self, signature: str, limit: int, offset: int) -> dict[str, Any] | None:
        with self.connect() as conn:
            conn.execute("begin")
            metadata = self._metadata(conn.execute("select * from state where id=1").fetchone())
            if metadata is None:
                return None
            row = conn.execute("select payload_json from groups where generation=? and signature=?", (metadata["generation"], signature)).fetchone()
            if row is None:
                return None
            total = int(json.loads(row[0])["post_count"])
            return {"signature": signature,
                    "items": self._items(conn, metadata["generation"], signature, limit=limit, offset=offset),
                    "total": total, "group_items_total": total, "offset": offset, "limit": limit,
                    "has_more": offset + limit < total, "cache_generation": metadata["revision"]}

    def member(self, signature: str, folder_name: str) -> dict[str, Any] | None:
        with self.connect() as conn:
            row = conn.execute(
                "select payload_json from group_items where generation=(select generation from state where id=1) and signature=? and folder_name=?",
                (signature, folder_name)).fetchone()
            return json.loads(row[0]) if row else None

    def member_names(self, signature: str) -> list[str] | None:
        """Ignore bookkeeping needs names, never every preview or cleanup target."""
        with self.connect() as conn:
            conn.execute("begin")
            row = conn.execute(
                "select generation from groups where generation=(select generation from state where id=1) and signature=?",
                (signature,)).fetchone()
            if row is None:
                return None
            return [str(item[0]) for item in conn.execute(
                "select folder_name from group_items where generation=? and signature=? order by position",
                (row[0], signature))]

    def affected_groups(self, folder_names: set[str]) -> list[str]:
        with self.connect() as conn:
            result = set()
            for name in folder_names:
                result.update(row[0] for row in conn.execute(
                    "select signature from group_items where generation=(select generation from state where id=1) and folder_name=?", (name,)))
            return sorted(result)

    def remove_groups(self, signatures: Iterable[str]) -> None:
        with self.connect() as conn:
            row = conn.execute("select generation from state where id=1").fetchone()
            if not row:
                return
            for signature in signatures:
                conn.execute("delete from groups where generation=? and signature=?", (row[0], signature))
                conn.execute("delete from links where generation=? and signature=?", (row[0], signature))
                conn.execute("delete from group_items where generation=? and signature=?", (row[0], signature))
                conn.execute("delete from cleanup_targets where generation=? and signature=?", (row[0], signature))
                conn.execute("delete from cohort_members where generation=? and signature=?", (row[0], signature))
            conn.execute("update state set revision=?,updated_at=? where id=1", (uuid.uuid4().hex, now_iso()))

    def keeper_links(self, signature: str, folder: str) -> Iterator[tuple[int, int]]:
        with self.connect() as conn:
            for row in conn.execute(
                "select left_id,right_id from links where generation=(select generation from state where id=1) and signature=? and (left_folder=? or right_folder=?)",
                (signature, folder, folder),
            ):
                yield int(row[0]), int(row[1])
            for row in conn.execute(
                "select keeper.asset_id,other.asset_id from cohort_members keeper "
                "join cohort_members other on other.generation=keeper.generation and other.signature=keeper.signature and other.rank=keeper.rank "
                "where keeper.generation=(select generation from state where id=1) and keeper.signature=? and keeper.folder_name=? and other.folder_name!=?",
                (signature, folder, folder),
            ):
                yield int(row[0]), int(row[1])

    @contextmanager
    def fingerprints(self, *, prune: bool = True) -> Iterator["FingerprintCache"]:
        with self.connect() as conn:
            cache = FingerprintCache(conn)
            yield cache
            if prune:
                cache.prune()


class FingerprintCache:
    def __init__(self, conn: sqlite3.Connection) -> None:
        self.conn = conn
        self.scan = uuid.uuid4().hex
        self.hits = 0
        self.misses = 0

    def get(self, path: Path | None) -> str | None:
        if path is None:
            return None
        identity = file_identity(path)
        if len(identity) < 3:
            return None
        key = json.dumps((FINGERPRINT_VERSION, *identity), separators=(",", ":"))
        row = self.conn.execute("select identity,fingerprint from fingerprints where path=?", (str(path),)).fetchone()
        if row and row[0] == key:
            self.hits += 1
            self.conn.execute("update fingerprints set last_seen=? where path=?", (self.scan, str(path)))
            return str(row[1])
        self.misses += 1
        fingerprint = image_fingerprint(path)
        # A file replaced while being read must not become a trusted cached value.
        if fingerprint and file_identity(path) == identity:
            self.conn.execute("insert or replace into fingerprints values(?,?,?,?)", (str(path), key, fingerprint, self.scan))
        return fingerprint

    def prune(self) -> None:
        self.conn.execute("delete from fingerprints where last_seen != ?", (self.scan,))


class CandidateSpool:
    """All candidate and selected edges live on disk, including dense collisions."""

    def __init__(self, root: Path, checkpoint: Callable[[], None]) -> None:
        self.directory = tempfile.TemporaryDirectory(prefix="scan-", dir=root)
        self.conn = sqlite3.connect(Path(self.directory.name) / "candidates.sqlite3")
        self.conn.executescript("""
            pragma journal_mode=off;
            pragma synchronous=off;
            pragma cache_size=-4096;
            pragma temp_store=file;
            create table candidate (lf text,rf text,d integer,l integer,r integer,primary key(lf,rf,l,r));
            create index candidate_neighbor on candidate(lf,rf,l,d,r);
            create table selected (lf text,rf text,d integer,l integer,r integer,primary key(lf,rf,l,r));
            create index selected_left on selected(l);
            create index selected_right on selected(r);
        """)
        self.checkpoint = checkpoint
        self.buffer: list[tuple[str, str, int, int, int]] = []
        self.candidate_count = 0
        self.match_count = 0

    def close(self) -> None:
        self.conn.close()
        self.directory.cleanup()

    def add(self, pair: tuple[str, str], distance: int, left: int, right: int) -> None:
        self.buffer.append((*pair, distance, left, right))
        self.candidate_count += 1
        if len(self.buffer) >= 512:
            self.flush()

    def flush(self) -> None:
        if self.buffer:
            self.conn.executemany("insert or ignore into candidate values(?,?,?,?,?)", self.buffer)
            self.buffer.clear()

    def select(self, threshold: int) -> Iterator[tuple[str, str]]:
        self.flush()
        for lf, rf in self.conn.execute("select distinct lf,rf from candidate order by lf,rf"):
            self.checkpoint()
            lefts = [int(row[0]) for row in self.conn.execute("select distinct l from candidate where lf=? and rf=? order by l", (lf, rf))]
            if len(lefts) < threshold:
                continue
            # Iterative augmenting paths, with adjacency streamed from its index.
            left_match: dict[int, int] = {}
            right_match: dict[int, int] = {}
            for start in lefts:
                self.checkpoint()
                queue = deque([start])
                seen_left = {start}
                previous: dict[int, int] = {}
                free_right = None
                while queue and free_right is None:
                    left = queue.popleft()
                    for (right,) in self.conn.execute("select r from candidate where lf=? and rf=? and l=? order by d,r", (lf, rf, left)):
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
            if len(left_match) < threshold:
                continue
            self.conn.executemany(
                "insert into selected select lf,rf,d,l,r from candidate where lf=? and rf=? and l=? and r=?",
                ((lf, rf, left, right) for left, right in left_match.items()),
            )
            self.match_count += len(left_match)
            yield lf, rf
        self.conn.execute("drop table candidate")
        self.conn.commit()

    def links(self, members: set[str]) -> "SelectedLinks":
        return SelectedLinks(self.conn, members)


class SelectedLinks:
    def __init__(self, conn: sqlite3.Connection, members: set[str]) -> None:
        self.conn = conn
        self.members = members

    def items(self) -> Iterator[tuple[tuple[str, str], list[tuple[int, int, int]]]]:
        for lf, rf in self.conn.execute("select distinct lf,rf from selected order by lf,rf"):
            if lf not in self.members or rf not in self.members:
                continue
            yield (lf, rf), [tuple(row) for row in self.conn.execute("select d,l,r from selected where lf=? and rf=? order by d,l,r", (lf, rf))]

    def values(self) -> Iterator[list[tuple[int, int, int]]]:
        for _, values in self.items():
            yield values

    def asset_indexes(self) -> Iterator[int]:
        for index, folder in self.conn.execute("select l,lf from selected union select r,rf from selected"):
            if folder in self.members:
                yield int(index)

    def neighbors(self, index: int) -> Iterator[int]:
        for (neighbor,) in self.conn.execute("select r from selected where l=? union select l from selected where r=? order by 1", (index, index)):
            yield int(neighbor)


class EquivalentAlbumLinks:
    """A complete family of equivalent albums encoded in O(number of images).

    One rank is an exactly matching image slot across albums. Keeping the slot
    membership preserves direct keeper evidence without storing every pair.
    """
    def __init__(self, by_folder: dict[str, list[int]]) -> None:
        self.by_folder = by_folder
        self.ranks: dict[int, list[int]] = {}
        self.rank_of: dict[int, int] = {}
        for indexes in by_folder.values():
            for rank, index in enumerate(indexes):
                self.ranks.setdefault(rank, []).append(index)
                self.rank_of[index] = rank

    def asset_indexes(self) -> Iterator[int]:
        for indexes in self.ranks.values():
            if len(indexes) > 1:
                yield from indexes

    def neighbors(self, index: int) -> Iterator[int]:
        for neighbor in self.ranks[self.rank_of[index]]:
            if neighbor != index:
                yield neighbor

    def possible_neighbors(self, index: int, possible: set[int]) -> Iterator[int]:
        members = self.ranks[self.rank_of[index]]
        if len(members) <= len(possible):
            yield from (neighbor for neighbor in members if neighbor != index)
        else:
            # Snapshot the much smaller target set because successful cleanup
            # removes elements while this generator is consumed.
            yield from (neighbor for neighbor in sorted(possible) if self.rank_of[neighbor] == self.rank_of[index])

    def cohort_rows(self, assets) -> Iterator[tuple[int, str, int]]:
        for rank, indexes in self.ranks.items():
            if len(indexes) > 1:
                for index in indexes:
                    yield rank, assets[index].folder_name, assets[index].id

    def first_matches(self, limit: int = 64) -> Iterator[tuple[int, int, int]]:
        import itertools
        emitted = 0
        for left, right in itertools.combinations(sorted(self.by_folder), 2):
            for lindex, rindex in zip(self.by_folder[left], self.by_folder[right]):
                yield 0, lindex, rindex
                emitted += 1
                if emitted >= limit:
                    return


def native_hash_pairs(hashes: list[int], directory: Path, checkpoint: Callable[[], None], radius: int = 32) -> Iterator[tuple[int, int, int]] | None:
    configured = os.environ.get("APP_DUPLICATE_INDEX_BIN", "")
    binary = configured or shutil.which("duplicate-index-worker")
    if not binary or not Path(binary).is_file():
        return None

    def generate() -> Iterator[tuple[int, int, int]]:
        input_path = directory / "hashes.bin"
        with input_path.open("wb") as stream:
            for value in hashes:
                stream.write(value.to_bytes(32, "little"))
        timeout = max(30.0, min(21600.0, float(os.environ.get("APP_DUPLICATE_INDEX_TIMEOUT", "7200"))))
        started = time.monotonic()
        process = subprocess.Popen([binary, str(input_path), str(radius)], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        try:
            try:
                os.setpriority(os.PRIO_PROCESS, process.pid, 10)
            except (AttributeError, PermissionError, ProcessLookupError):
                pass
            assert process.stdout is not None
            selector = selectors.DefaultSelector()
            selector.register(process.stdout, selectors.EVENT_READ)
            pending = b""
            try:
                while True:
                    checkpoint()
                    if time.monotonic() - started > timeout:
                        raise RuntimeError("重复检测候选索引超时，已停止本次检测")
                    if not selector.select(timeout=0.2):
                        if process.poll() is not None:
                            break
                        continue
                    chunk = os.read(process.stdout.fileno(), 65520)
                    if not chunk:
                        break
                    pending += chunk
                    complete = len(pending) // 12 * 12
                    for left, right, distance in struct.iter_unpack("<III", pending[:complete]):
                        if left >= len(hashes) or right >= len(hashes) or distance > radius:
                            raise RuntimeError("重复检测候选索引返回无效记录")
                        yield left, right, distance
                    pending = pending[complete:]
            finally:
                selector.close()
            code = process.wait(timeout=5)
            if code or pending:
                raise RuntimeError("重复检测候选索引异常退出，旧检测结果已保留")
        finally:
            if process.poll() is None:
                process.terminate()
                try:
                    process.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait(timeout=3)
            if process.stdout:
                process.stdout.close()
            input_path.unlink(missing_ok=True)
    return generate()
