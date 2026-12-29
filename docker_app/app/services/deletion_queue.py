"""Persist confirmed gallery actions before acknowledging them to the browser."""
from __future__ import annotations

import json
import logging
import re
import sqlite3
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import nullcontext
from uuid import uuid4

import requests

from app.services.immich_settings import ImmichUnavailable
from app.services.utils import dumps_json, now_iso


log = logging.getLogger(__name__)
CARD_UNDO_MS = 10_000


def _now_ms():
    return time.time_ns() // 1_000_000


class DeletionQueue:
    """One writer per storage instance. Only SQLite, never the wake event, owns work."""

    def __init__(self, manager, xhs=None, maintenance=None):
        self.manager = manager
        self.storage = manager.storage
        self.db = manager.db
        self.cache = self.storage.immich_cache
        self.xhs = xhs
        self.maintenance = maintenance
        self.wake = threading.Event()
        self.stopping = threading.Event()
        self.worker = None
        self.unlikes = None
        self.network_retries = 0
        self.next_due_ms = None

    def start(self):
        if self.worker and self.worker.is_alive():
            return
        self.stopping.clear()
        self.worker = threading.Thread(target=self._run, daemon=True, name="gallery-delete")
        self.worker.start()

    def stop(self):
        self.stopping.set()
        self.wake.set()
        if self.worker:
            self.worker.join()
        self.drain_unlikes()

    def drain_unlikes(self):
        if self.unlikes:
            self.unlikes.shutdown(wait=True)
            self.unlikes = None

    def _mode(self, folder, conn=None):
        waiting = self.storage.waiting
        if waiting and conn is not None:
            row = conn.execute("select state from waiting_posts where folder_name=?", (folder,)).fetchone()
            state = row[0] if row else "archived"
        else:
            state = waiting.status(folder)["state"] if waiting else "archived"
        if state in ("archiving", "finishing"):
            raise RuntimeError("该条目正在归档，请稍后重试")
        if state != "archived":
            return "waiting"
        return "linked" if self.cache.sync.enabled else "local"

    @staticmethod
    def _snapshot(conn, folder, pair, *, include_recycled=False):
        row = conn.execute("""select top_dynamic_id,source_dynamic_id,created_at from folders
            where folder_name=?""", (folder,)).fetchone()
        if not row:
            return None
        assets = [list(a) for a in conn.execute("""select id,pair_index,media_type,rel_path from assets a
            where folder_name=? and (? is null or pair_index=?) and (? or not exists (
                select 1 from main.immich_recycle r where r.folder_name=a.folder_name
                    and r.pair_index=a.pair_index)) order by id""", (folder, pair, pair, include_recycled))]
        return {"post": list(row), "assets": assets}

    @staticmethod
    def _receipt(row):
        deadline = row["undo_until_ms"]
        return {"job_id": row["task_id"], "state": row["state"], "linked": row["mode"] == "linked",
                "undo_remaining_ms": max(0, deadline - _now_ms()) if deadline and row["state"] == "queued" else 0,
                "queued": row["finished_at"] is None, **json.loads(row["result"] or "{}")}

    @staticmethod
    def _validate_target(folder, token):
        if not isinstance(token, str) or not re.fullmatch(r"[a-zA-Z0-9_-]{16,80}", token):
            raise ValueError("删除请求编号无效")
        if not isinstance(folder, str) or not folder:
            raise ValueError("删除目标无效")

    def submit(self, folder, pair, payload):
        token = payload.get("request_id", uuid4().hex)
        self._validate_target(folder, token)
        undoable = pair is None and payload.get("undoable") is True
        if pair is not None and pair < 1:
            raise ValueError("删除目标无效")
        # The write lock also orders admission against Waiting -> archived transitions.
        # No network or thumbnail work is done until this transaction commits.
        with self.db.connect() as conn:
            existing = conn.execute("select * from main.gallery_deletions where request_id=?", (token,)).fetchone()
            if existing:
                if (existing["folder_name"], existing["pair_index"]) != (folder, pair):
                    raise RuntimeError("删除请求编号已用于其他目标")
                return self._receipt(existing)
            mode = self._mode(folder, conn)
            if "linked" in payload and payload["linked"] is not (mode == "linked"):
                raise RuntimeError("回收站联动状态已变化，请刷新后再确认")
            existing = conn.execute("""select * from main.gallery_deletions where finished_at is null
                and folder_name=? and (pair_index is null or pair_index is ?)""", (folder, pair)).fetchone()
            if existing:
                if existing["pair_index"] != pair or existing["mode"] != mode or undoable:
                    raise RuntimeError("整条动态已在删除队列中")
                return self._receipt(existing)
            snapshot = self._snapshot(conn, folder, pair)
            if not snapshot or not snapshot["assets"]:
                raise RuntimeError("内容已变化，请刷新后重试")
            # Refuse to enqueue a different post reusing the original directory.
            expected = payload.get("expected_post")
            if expected is not None and expected != [str(i) if i is not None else "" for i in snapshot["post"][:2]]:
                raise RuntimeError("删除目标已更换，请刷新后重新确认")
            snapshot["reason"] = str(payload.get("reason") or "不喜欢")[:160]
            if mode == "linked":
                snapshot["source"] = self.cache.source
            label = "整帖" if pair is None else f"第 {pair} 项"
            details = {"folder_name": folder, "pair_index": pair, "linked": mode == "linked"}
            now = now_iso()
            task_id = conn.execute("""insert into task_runs(task_type,status,message,details_json,created_at)
                values('gallery-delete','running',?,?,?)""",
                (f"排队删除{label} · {folder}", dumps_json(details), now)).lastrowid
            deadline = _now_ms() + CARD_UNDO_MS if undoable else None
            conn.execute("""insert into main.gallery_deletions
                (task_id,request_id,folder_name,pair_index,mode,state,snapshot,created_at,undo_until_ms)
                values(?,?,?,?,?,'queued',?,?,?)""", (task_id, token, folder, pair, mode, dumps_json(snapshot), now, deadline))
        self.wake.set()
        return {"queued": True, "job_id": task_id, "state": "queued", "linked": mode == "linked",
                "undo_remaining_ms": max(0, deadline - _now_ms()) if deadline else 0}

    def undo(self, folder, token):
        """Cancel this exact card request, including an in-flight first delivery."""
        self._validate_target(folder, token)
        with self.db.connect() as conn:
            row = conn.execute("select * from main.gallery_deletions where request_id=?", (token,)).fetchone()
            now = now_iso()
            message = "已撤销删除 · " + folder
            if row:
                if row["folder_name"] != folder or row["pair_index"] is not None:
                    raise RuntimeError("删除目标不匹配")
                if row["state"] == "cancelled":
                    return self._receipt(row)
                changed = conn.execute("""update main.gallery_deletions set state='cancelled',finished_at=?,
                    snapshot=null where request_id=? and state='queued' and finished_at is null and undo_until_ms>?""",
                    (now, token, _now_ms())).rowcount
                if not changed:
                    raise RuntimeError("删除已开始，无法撤销")
                task_id = row["task_id"]
                conn.execute("update task_runs set status='cancelled',message=?,finished_at=? where id=?",
                             (message, now, task_id))
            else:
                # The undo POST can beat the original POST (or a retry after
                # reload). Give the token a terminal receipt before acknowledging.
                task_id = conn.execute("""insert into task_runs
                    (task_type,status,message,details_json,created_at,finished_at)
                    values('gallery-delete','cancelled',?,?,?,?)""",
                    (message, dumps_json({"folder_name": folder}), now, now)).lastrowid
                conn.execute("""insert into main.gallery_deletions
                    (task_id,request_id,folder_name,mode,state,created_at,finished_at)
                    values(?,?,?,'local','cancelled',?,?)""", (task_id, token, folder, now, now))
        self.wake.set()
        return {"job_id": task_id, "state": "cancelled", "queued": False}

    def status(self, ids=()):
        with self.db.read_connect(primary_only=True) as conn:
            pending = [dict(row) for row in conn.execute("""select task_id,folder_name,pair_index,state
                from main.gallery_deletions where finished_at is null order by task_id""")]
            jobs = []
            if ids:
                marks = ",".join("?" for _ in ids)
                jobs = [self._receipt(row) for row in conn.execute(f"""select task_id,state,mode,
                    finished_at,result,undo_until_ms from main.gallery_deletions where task_id in ({marks})""", ids)]
        return {"pending": pending, "jobs": jobs}

    def _run(self):
        while not self.stopping.is_set():
            self.wake.clear()
            if self.maintenance and not self.maintenance.enter():
                self.stopping.wait(1)
                continue
            try:
                worked = self.run_one()
            except Exception:
                # SQLite busy / storage outage: retain the row, including its send journal.
                log.exception("Deletion queue could not checkpoint its progress")
                self.stopping.wait(2)
                continue
            finally:
                if self.maintenance:
                    self.maintenance.leave()
            if not worked and not self.stopping.is_set():
                timeout = None if self.next_due_ms is None else max(0, (self.next_due_ms - _now_ms()) / 1000)
                self.wake.wait(timeout)

    def run_one(self):
        with self.db.read_connect(primary_only=True) as conn:
            row = conn.execute("""select * from main.gallery_deletions where finished_at is null
                and (undo_until_ms is null or undo_until_ms<=?) order by task_id limit 1""", (_now_ms(),)).fetchone()
            if not row:
                self.next_due_ms = conn.execute("""select min(undo_until_ms) from main.gallery_deletions
                    where finished_at is null""").fetchone()[0]
        if not row:
            return False
        job = dict(row)
        with self.db.connect() as conn:
            claimed = conn.execute("""update main.gallery_deletions set state='running'
                where task_id=? and finished_at is null and (undo_until_ms is null or undo_until_ms<=?)""",
                (job["task_id"], _now_ms())).rowcount
            if not claimed:
                return True
            conn.execute("update task_runs set message=? where id=?",
                         ("正在删除 · " + job["folder_name"], job["task_id"]))
        try:
            result = self._execute(job)
        except sqlite3.Error:
            raise
        except Exception as exc:
            # A lost HTTP response is not evidence of a failed mutation. Re-read the exact
            # journaled UUIDs before deciding, including after an unclean shutdown.
            if job.get("sent_now"):
                return True
            if isinstance(exc, (ImmichUnavailable, requests.ConnectionError, requests.Timeout)):
                if self.network_retries < 3:
                    with self.db.connect() as conn:
                        conn.execute("update task_runs set message=? where id=?",
                            ("正在重试连接 Immich · " + job["folder_name"], job["task_id"]))
                    self.network_retries += 1
                    self.stopping.wait(2 ** (self.network_retries - 1))
                    return True
                reason = "连接 Immich 失败，请确认服务可用后核对回收站"
            elif isinstance(exc, requests.RequestException):
                reason = "Immich 请求失败，请核对回收站"
            elif isinstance(exc, (RuntimeError, ValueError)):
                reason = str(exc)
            else:
                log.exception("Gallery deletion task %s failed", job["task_id"])
                reason = "删除失败，请核对任务记录和存储状态"
            result = {"ok": False, "message": reason}
        self.network_retries = 0
        completed = {k: result[k] for k in ("ok", "message", "linked", "remove_empty_folder",
                     "trash_count", "trash_revision", "previous_trash_revision", "cleanup_queued") if k in result}
        state = "success" if result.get("ok") else "failed"
        now = now_iso()
        with self.db.connect() as conn:
            conn.execute("""update main.gallery_deletions set state=?,finished_at=?,result=?,
                snapshot=null,targets=null where task_id=?""", (state, now, dumps_json(completed), job["task_id"]))
            conn.execute("update task_runs set status=?,message=?,finished_at=? where id=?",
                         (state, result["message"] + " · " + job["folder_name"], now, job["task_id"]))
            # Keep small idempotency receipts even when a user clears the task log.
            conn.execute("""delete from main.gallery_deletions where finished_at is not null
                and task_id < ? and julianday(finished_at) < julianday('now','-7 days')""", (job["task_id"] - 512,))
        return True

    def _execute(self, job):
        folder, pair = job["folder_name"], job["pair_index"]
        saved = json.loads(job["snapshot"])
        waiting = self.storage.waiting
        guard = waiting.guard(folder) if waiting else nullcontext()
        # Order locks as in the archive pipeline. Never change a confirmed remote move
        # into a permanent local delete because a setting changed while it was queued.
        with guard, self.cache.lock:
            target = self.xhs.unlike_target(folder) if self.xhs and pair is None else None
            if job["state"] == "running" and job["mode"] != "linked":
                completed = self._local_receipt(job, saved)
            else:
                completed = None
            result = completed or self._move(job, saved)
        if target and result.get("ok"):
            task = self.db.create_task_run("xhs-unlike", "running", "已删除，正在取消原帖点赞",
                                           {"source_id": target[0], "note_id": target[1], "local_deleted": True})
            if self.unlikes is None:
                self.unlikes = ThreadPoolExecutor(max_workers=1, thread_name_prefix="gallery-unlike")
            self.unlikes.submit(self.xhs.unlike_note, *target, task)
        return result

    def _local_receipt(self, job, saved):
        # The process may have stopped after the local commit but before the receipt.
        # Only recognize a completed action with its matching, unrestored deletion mark.
        folder, pair = job["folder_name"], job["pair_index"]
        keys = (*saved["post"][:2], folder, job["created_at"])
        with self.db.read_connect() as conn:
            current = self._snapshot(conn, folder, pair)
            if current and (current["post"] != saved["post"] or current["assets"] or pair is None):
                return None
            if pair is None:
                marked = conn.execute("""select 1 from trash_items where top_dynamic_id=?
                    and source_dynamic_id=? and folder_name=? and deleted_at>=? and restored_at is null""", keys)
            else:
                marked = conn.execute("""select 1 from deleted_pair_marks where top_dynamic_id=?
                    and source_dynamic_id=? and folder_name=? and created_at>=? and pair_index=?""", (*keys, pair))
            if marked.fetchone():
                return {"ok": True, "message": "已核对本地删除记录", "remove_empty_folder": not current}
        return None

    def _move(self, job, saved):
        folder, pair = job["folder_name"], job["pair_index"]
        mode = self._mode(folder)
        if mode != job["mode"] or (mode == "linked" and self.cache.source != saved["source"]):
            raise RuntimeError("归档状态或 Immich 图库已变化，请重新确认删除")
        with self.db.read_connect() as conn:
            current = self._snapshot(conn, folder, pair, include_recycled=bool(job["targets"]))
        if not current or current["post"] != saved["post"] or not current["assets"]:
            raise RuntimeError("删除目标已变化，请刷新后核对")
        if job["targets"]:
            targets = json.loads(job["targets"])
            pairs = {row[2] for row in targets}
            if ([a for a in current["assets"] if a[1] in pairs]
                    != [a for a in saved["assets"] if a[1] in pairs]):
                raise RuntimeError("上次移入后原件发生变化，请核对回收站")
            return self.cache.sync.reconcile_move(targets)
        # Earlier queued single-pair deletions can shrink an entire-post request.
        allowed = {tuple(row) for row in saved["assets"]}
        if any(tuple(row) not in allowed for row in current["assets"]):
            raise RuntimeError("贴文包含新文件，已停止删除，请重新确认")
        if mode == "linked":
            def before_send(targets):
                with self.db.connect() as conn:
                    if self._snapshot(conn, folder, pair) != current:
                        raise RuntimeError("处理期间原件已变化，请重新确认")
                    conn.execute("update main.gallery_deletions set targets=? where task_id=?",
                                 (dumps_json(targets), job["task_id"]))
                job["sent_now"] = True

            return self.cache.sync.move(folder, None if pair is None else {pair}, before_send=before_send)
        if pair is None:
            return self.manager.move_to_trash(folder, reason=saved["reason"])
        return self.manager.delete_pair(folder, pair)
