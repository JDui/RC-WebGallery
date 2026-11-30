"""Reproducible exact-candidate and end-to-end duplicate benchmarks.

Run each engine in a fresh process for comparable peak RSS:
  PYTHONPATH=docker_app python docker_app/checks/benchmark_duplicates.py --engine baseline --size 20000
  PYTHONPATH=docker_app APP_DUPLICATE_INDEX_BIN=/tmp/duplicate-index-worker python docker_app/checks/benchmark_duplicates.py --engine native --size 20000
  PYTHONPATH=docker_app python docker_app/checks/benchmark_duplicates.py --workload full --engine baseline --size 128 --root /tmp/duplicate-benchmark
  PYTHONPATH=docker_app APP_DUPLICATE_INDEX_BIN=/tmp/duplicate-index-worker python docker_app/checks/benchmark_duplicates.py --workload full --engine native --size 128 --root /tmp/duplicate-benchmark

Synthetic input is not a claim about NAS wall-clock performance. The baseline
source is loaded from the named, committed revision, never copied from new code.
"""
from __future__ import annotations

import argparse
import importlib.util
import json
import os
import random
import resource
import shutil
import subprocess
import sys
import tempfile
import time
import types
from pathlib import Path

from PIL import Image

from app.db import Database
from app.services.duplicate_index import native_hash_pairs
from app.services.duplicates import DuplicateService


BASE = "764c56e35af21bb8b15e68c7b350c7357b0c658e"


def baseline_module():
    source = subprocess.run(["git", "show", f"{BASE}:docker_app/app/services/duplicates.py"], check=True, capture_output=True, text=True).stdout
    module = types.ModuleType("duplicate_baseline")
    sys.modules[module.__name__] = module
    exec(compile(source, f"{BASE}/duplicates.py", "exec"), module.__dict__)
    return module


def report(started, **data):
    own = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    child = resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss
    # Linux reports KiB; macOS reports bytes.
    factor = 1 / 1048576 if sys.platform == "darwin" else 1 / 1024
    print(json.dumps({**data, "seconds": round(time.perf_counter() - started, 6),
                      "parent_peak_rss_mib": round(own * factor, 2),
                      "child_peak_rss_mib": round(child * factor, 2)}, ensure_ascii=False))


def benchmark_index(args):
    rng = random.Random(args.seed)
    hashes = [rng.getrandbits(256) for _ in range(args.size)]
    for index in range(49, len(hashes), 50):
        hashes[index] = hashes[index - 1] ^ sum(1 << bit for bit in rng.sample(range(256), 32))
    baseline = baseline_module() if args.engine == "baseline" else None
    started = time.perf_counter()
    matches = checksum = 0
    if baseline:
        root = None
        for right, value in enumerate(hashes):
            found = []
            if root:
                root.query(value, 32, found)
            for left in found:
                matches += 1
                checksum += left * 1_000_003 + right
            if root is None:
                root = baseline.BKNode(value=value, indexes=[right])
            else:
                root.add(value, right)
    else:
        with tempfile.TemporaryDirectory() as directory:
            pairs = native_hash_pairs(hashes, Path(directory), lambda: None)
            if pairs is None:
                raise SystemExit("APP_DUPLICATE_INDEX_BIN must point to the compiled worker")
            for left, right, _ in pairs:
                matches += 1
                checksum += left * 1_000_003 + right
    report(started, workload="exact_candidate_search", engine=args.engine, size=args.size, seed=args.seed,
           matches=matches, checksum=checksum, baseline_commit=BASE)


class Storage:
    def __init__(self, root):
        self.root = root
    def resolve_storage_path(self, relative):
        return self.root / relative if relative else None
    def storage_url(self, relative):
        return f"/storage/{relative}" if relative else None


def prepare_library(root, count, seed):
    marker = root / "fixture.json"
    expected = {"size": count, "seed": seed, "width": 1280, "height": 960}
    if marker.exists():
        if json.loads(marker.read_text()) != expected:
            raise SystemExit("fixture parameters differ; choose a new --root")
        return
    root.mkdir(parents=True, exist_ok=True)
    db = Database(root / "app.db")
    db.init()
    db.save_settings({"duplicate_image_threshold": 1})
    rng = random.Random(seed)
    with db.connect() as conn:
        for index in range(count):
            name = f"post-{index:06}"
            image_path = root / f"{name}.jpg"
            if index % 10 == 9:
                shutil.copyfile(root / f"post-{index - 1:06}.jpg", image_path)
            else:
                with Image.frombytes("RGB", (1280, 960), rng.randbytes(1280 * 960 * 3)) as image:
                    image.save(image_path, quality=86)
            conn.execute("insert into folders(folder_name,pub_time,pub_ts,top_dynamic_id,source_dynamic_id,created_at,updated_at) values(?,?,?,?,?,?,?)", (name, "2026-01-01", index, name, name, "now", "now"))
            conn.execute("insert into assets(folder_name,media_type,pair_index,filename,rel_path,width,height,created_at,updated_at) values(?,'image',1,?,?,1280,960,'now','now')", (name, image_path.name, image_path.name))
    marker.write_text(json.dumps(expected))


def benchmark_full(args):
    root = Path(args.root).resolve()
    prepare_library(root, args.size, args.seed)
    storage = Storage(root)
    # Isolate each run's database/derived cache so "cold" always means a first
    # index build. Original JPEGs are the same; OS file cache is uncontrolled.
    with tempfile.TemporaryDirectory(prefix="benchmark-config-") as directory:
        db_path = Path(directory) / "app.db"
        shutil.copyfile(root / "app.db", db_path)
        db = Database(db_path)
        db.init()
        service = baseline_module().DuplicateService(db, storage) if args.engine == "baseline" else DuplicateService(db, storage)
        for run in ("cold", "unchanged"):
            started = time.perf_counter()
            result = service.list_groups(force=True)
            report(started, workload="full_scan", engine=args.engine, size=args.size, seed=args.seed,
                   run=run, groups=result["total"], scan_stats=result.get("scan_stats"), baseline_commit=BASE)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--engine", choices=("baseline", "native"), required=True)
    parser.add_argument("--workload", choices=("index", "full"), default="index")
    parser.add_argument("--size", type=int, default=20000)
    parser.add_argument("--seed", type=int, default=913)
    parser.add_argument("--root", default="/tmp/duplicate-benchmark")
    args = parser.parse_args()
    if args.size < 1:
        parser.error("--size must be positive")
    (benchmark_index if args.workload == "index" else benchmark_full)(args)


if __name__ == "__main__":
    main()
