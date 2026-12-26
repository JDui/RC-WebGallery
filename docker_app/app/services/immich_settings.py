"""Private Immich connection settings for previews and trash. Never return saved keys."""
from contextlib import contextmanager
import json
import os
from pathlib import PurePosixPath
import tempfile
from urllib.parse import urlsplit
from uuid import UUID

import requests

from app.services.database_safety import durable_replace


class ImmichError(RuntimeError):
    pass


class ImmichUnavailable(ImmichError):
    """A transient failure. Only reads may be retried automatically."""


def _address(value):
    try:
        value = value.strip().rstrip("/")
        url = urlsplit(value)
        if (url.scheme in ("http", "https") and url.hostname and url.username is None
                and not any(c in value for c in "\\?#") and not any(ord(c) <= 32 for c in value)
                and ".." not in url.path.split("/") and url.port != 0):
            return value if value.endswith("/api") else value + "/api"
    except (ValueError, AttributeError):
        pass
    raise ImmichError("请填写有效的 Immich HTTP 或 HTTPS 地址，地址中不能包含账号、密钥或查询参数")


def _key(value):
    if not value or len(value) > 1024 or not value.isascii() or not value.isprintable() or " " in value:
        raise ImmichError("请填写有效的 Immich API 密钥")
    return value


@contextmanager
def session(key):
    with requests.Session() as client:
        client.trust_env = False
        client.headers["x-api-key"] = _key(key)
        try:
            yield client
        except (requests.ConnectionError, requests.Timeout):
            raise ImmichUnavailable("连接 Immich 失败，请检查地址和网络") from None
        except requests.RequestException:
            raise ImmichError("连接 Immich 失败，请检查地址和网络") from None


class ImmichSettings:
    def __init__(self, folder):
        self.file = folder / "immich-connection.json"
        self.key = folder / "immich-cache.key"
        self.trash_key = folder / "immich-trash.key"
        self.error = ""
        self.saved = None
        self.defaults = {
            "api": os.getenv("ZZS_IMMICH_API", "").strip().rstrip("/"),
            "library": os.getenv("ZZS_IMMICH_LIBRARY", "").strip(),
            "root": os.getenv("ZZS_IMMICH_ROOT", "/zzs").strip().rstrip("/") or "/",
        }
        try:
            if self.file.is_symlink():
                raise ValueError
            if self.file.is_file():
                data = json.loads(self.file.read_text(encoding="utf-8"))
                if not isinstance(data, dict) or not all(isinstance(data.get(k), str)
                        for k in ("api", "library", "root", "key", "trash_key")):
                    raise ValueError
                self.saved = data
        except (OSError, ValueError):
            self.error = "无法读取已保存的 Immich 配置，请重新填写并保存"

    @property
    def current(self):
        return self.saved or self.defaults

    def public(self):
        data = self.current
        return {"api": data["api"], "library": data["library"], "root": data["root"],
                "saved": self.saved is not None, "error": self.error,
                "has_key": self.has_key(), "has_trash_key": self.has_key(True)}

    def has_key(self, recycle=False):
        if self.error:
            return False
        if self.saved:
            return bool(self.saved["trash_key" if recycle else "key"])
        path = self.trash_key if recycle else self.key
        return path.is_file() and not path.is_symlink()

    def read_key(self, recycle=False):
        if self.error:
            raise ImmichError(self.error)
        saved = self.saved
        if saved:
            return _key((saved["trash_key"] if recycle else "") or saved["key"])
        path = self.trash_key if recycle and self.trash_key.exists() else self.key
        try:
            if path.is_symlink() or not path.is_file():
                raise ImmichError("请先填写 Immich API 密钥")
            return _key(path.read_text(encoding="utf-8-sig").strip())
        except (OSError, UnicodeError):
            raise ImmichError("无法读取 Immich 密钥") from None

    def _credentials(self, payload, recycle=False):
        value = payload.get("trash_key" if recycle else "key", "")
        if not isinstance(value, str):
            raise ImmichError("密钥格式无效")
        if value.strip():
            return _key(value.strip())
        # An edited destination must never receive a previously stored credential.
        if _address(payload.get("api")) != self.current["api"] or not self.has_key(recycle):
            raise ImmichError("请为当前地址填写新的回收站密钥" if recycle else "请为当前地址填写新的 API 密钥")
        return self.read_key(recycle)

    def probe(self, payload):
        return _address(payload.get("api")), session(self._credentials(payload))

    def libraries(self, payload):
        base, connection = self.probe(payload)
        with connection as client:
            with client.get(base + "/libraries", timeout=(4, 12), allow_redirects=False) as response:
                if response.status_code == 403:
                    raise ImmichError("列出外部库需要管理员的 library.read 权限，也可直接填写外部库 UUID")
                if response.status_code != 200:
                    raise ImmichError(f"读取外部库失败（HTTP {response.status_code}），请检查地址和密钥")
                try:
                    rows = response.json()
                    if not isinstance(rows, list):
                        raise ValueError
                    return [{"id": str(UUID(row["id"])), "name": str(row["name"])[:150],
                             "paths": [p for p in row.get("importPaths", []) if isinstance(p, str)]}
                            for row in rows]
                except (ValueError, TypeError, KeyError, AttributeError):
                    raise ImmichError("外部库响应无效，请核对 Immich 地址") from None

    def save(self, payload, active_source):
        api = _address(payload.get("api"))
        try:
            library = str(UUID(payload.get("library", "").strip()))
        except (ValueError, TypeError, AttributeError):
            raise ImmichError("请选择外部库或填写有效的 UUID") from None
        root = payload.get("root")
        if (not isinstance(root, str) or not root.startswith("/") or "\\" in root
                or not root.isprintable() or ".." in PurePosixPath(root).parts):
            raise ImmichError("请填写 Immich 容器中的绝对路径，例如 /zzs")
        root = "/" + str(PurePosixPath(root)).lstrip("/")
        if active_source and [api, library, root.rstrip("/") + "/"] != active_source:
            raise ImmichError("更换服务器、外部库或挂载路径前，请先关闭回收站联动和缓存引用")
        data = {"api": api, "library": library, "root": root, "key": self._credentials(payload),
                "trash_key": self._credentials(payload, True) if payload.get("separate") is True else ""}
        try:
            # mkstemp creates an owner-only file before any credential is written.
            fd, name = tempfile.mkstemp(dir=self.file.parent, prefix=self.file.name + ".", suffix=".tmp")
            try:
                with os.fdopen(fd, "w", encoding="utf-8") as stream:
                    json.dump(data, stream, ensure_ascii=False)
                durable_replace(name, self.file)
            finally:
                self.file.with_name(os.path.basename(name)).unlink(missing_ok=True)
        except OSError:
            raise ImmichError("保存失败，请检查 ZZS 配置目录的写入权限") from None
        self.saved = data
        self.error = ""

    def reset(self):
        try:
            self.file.unlink(missing_ok=True)
        except OSError:
            raise ImmichError("无法移除已保存的 Immich 配置") from None
        self.saved = None
        self.error = ""
