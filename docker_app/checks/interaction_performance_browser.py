"""Compare two frontend script revisions on one isolated, real-template workload.

This is a browser-emulation laboratory test, not a claim about every device,
production network, or an overall speed multiplier. Baseline app.js and
progressive-images.js are supplied explicitly; other assets and inputs are shared.
Run: python docker_app/checks/interaction_performance_browser.py --baseline-static DIR
"""
from __future__ import annotations

import argparse
import hashlib
import json
import math
import statistics
import subprocess
import threading
import time
from http.server import ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlsplit

from playwright.sync_api import TimeoutError as BrowserTimeout, sync_playwright

from mobile_touch_browser import MobileTouchHandler, point, state, swipe, wait_surface
from ui_motion_fixture import APP, OUT as FIXTURE_OUT, ROOT, folder

OUT = ROOT / "temp" / "mobile-touch" / "performance"
OUT.mkdir(parents=True, exist_ok=True)
SAMPLE_COUNT = 360
DEADLINE_MS = 5000
REVISION_ASSETS = ("app.js", "progressive-images.js")

# No layout reads, layer traversal, fetches or console writes in measurement
# callbacks. The older motion fixture's frame recorder is deliberately disabled.
INSTRUMENT = r"""
(() => {
  const report = window.__interactionPerformance = {
    events: [], longTasks: [], frameGaps: [], errors: [], supported: [],
    slowEntries: [], slowEntriesTruncated: false
  };
  const keep = (list, item) => { if (list.length < 20000) list.push(item); };
  const keepSlow = entry => {
    if (report.slowEntries.length < 512) report.slowEntries.push(entry);
    else report.slowEntriesTruncated = true;
  };
  window.addEventListener('error', event => keep(report.errors, String(event.message)));
  window.addEventListener('unhandledrejection', event => keep(report.errors,
    String(event.reason?.stack || event.reason)));
  const observe = (type, callback, extra = {}) => {
    if (!PerformanceObserver.supportedEntryTypes.includes(type)) return;
    const observer = new PerformanceObserver(list => {
      for (const entry of list.getEntries()) callback(entry);
    });
    observer.observe({type, buffered: true, ...extra});
    report.supported.push(type);
  };
  observe('event', entry => {
    const event = {name: entry.name, duration: entry.duration,
      inputDelay: entry.processingStart - entry.startTime,
      handler: entry.processingEnd - entry.processingStart,
      interactionId: entry.interactionId};
    keep(report.events, event);
    if (entry.duration >= 100) keepSlow({type: 'event', start_ms: entry.startTime,
      end_ms: entry.startTime + entry.duration, ...event});
  }, {durationThreshold: 16});
  observe('longtask', entry => {
    keep(report.longTasks, entry.duration);
    keepSlow({type: 'longtask', start_ms: entry.startTime,
      end_ms: entry.startTime + entry.duration, duration: entry.duration});
  });
  let previous = null;
  const frame = now => {
    if (previous !== null && document.visibilityState === 'visible') {
      keep(report.frameGaps, now - previous);
      if (now - previous > 50) keepSlow({type: 'frame_gap', start_ms: previous,
        end_ms: now, duration: now - previous});
    }
    previous = now;
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
})();
"""


class PerformanceHandler(MobileTouchHandler):
    def do_GET(self):
        url = urlsplit(self.path)
        path, query = unquote(url.path), parse_qs(url.query)
        self.server.fixture_requests.append(path)
        if path == "/fixture.js":
            return self.send(INSTRUMENT.encode(), "text/javascript")
        if path.startswith("/static/") and path.removeprefix("/static/") in self.server.asset_sources:
            return self.send(self.server.asset_sources[path.removeprefix("/static/")], "text/javascript")
        if path == "/api/gallery/items":
            source = query.get("source_kind", ["all"])[0]
            # The first request can complete after the last request in a burst.
            time.sleep({"up": .65, "site": .35, "xhs": .09}.get(source, .04))
            if source == "site" and self.server.fail_site_once:
                self.server.fail_site_once = False
                return self.send({"detail": "Injected temporary fixture failure"}, status_code=503)
            size = max(1, min(100, int(query.get("page_size", [36])[0])))
            page = max(1, int(query.get("page", [1])[0]))
            category = query.get("category", ["all"])[0]
            items = [folder(index) for index in range(SAMPLE_COUNT)]
            if category == "video":
                items = [item for item in items if item["video_count"]]
            if category == "livephoto":
                items = [item for item in items if item["livephoto_count"]]
            if category == "favorites":
                items = [item for item in items if item["is_favorite"]]
            for item in items:
                # An explicit response marker makes stale payloads observable.
                item["fixture_source"] = source
            return self.send({"items": items[(page - 1) * size:page * size], "page": page,
                              "page_size": size, "total": len(items),
                              "total_pages": math.ceil(len(items) / size), "view_mode": "folder"})
        if path == "/api/gallery/recent-updates":
            source = query.get("source_kind", ["all"])[0]
            time.sleep(1.2 if source == "up" else .04)
            if source == "site" and self.server.fail_recent_once:
                self.server.fail_recent_once = False
                return self.send({"detail": "Injected recent updates fixture failure"}, status_code=503)
            items = [{**folder(index), "fixture_source": source} for index in range(12)]
            return self.send({"groups": [{"task_id": 1, "task_type": "pull",
                              "finished_at": "2026-11-20T12:00:00+08:00", "items": items}],
                              "total_groups": 1, "total_items": len(items)})
        if path == "/api/gallery/folders/sample-3":
            time.sleep(.9)
        return super().do_GET()


def distribution(values):
    values = sorted(float(value) for value in values)
    if not values:
        return {"count": 0, "p50_ms": None, "p95_ms": None, "max_ms": None}
    return {"count": len(values), "p50_ms": round(statistics.median(values), 3),
            "p95_ms": round(values[max(0, math.ceil(len(values) * .95) - 1)], 3),
            "max_ms": round(values[-1], 3)}


def wait_condition(page, expression, timeout=DEADLINE_MS):
    page.wait_for_function(f"() => {{const a=Alpine.$data(document.body);return ({expression});}}",
                           timeout=timeout)
    page.evaluate("() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))")


def assert_state(page, expression):
    if not state(page, expression):
        raise AssertionError(expression)


def close_detail(page):
    detail = page.get_by_test_id("detail-backdrop")
    compact_close = detail.get_by_role("button", name="关闭动态详情", exact=True)
    # The named compact-bar action is hidden at the top of the detail. Use the
    # visible header's real button; never force a tap onto the hidden toolbar.
    if compact_close.is_visible():
        compact_close.tap()
    else:
        detail.locator(".detail-close-button").tap()


def measure(page, results, label, action, condition=None, timeout=DEADLINE_MS):
    start = page.evaluate("performance.now()")
    result = {"operation": label, "deadline_ms": timeout, "passed": False, "start_ms": start}
    try:
        action()
        remaining = timeout - (page.evaluate("performance.now()") - start)
        if remaining <= 0:
            raise BrowserTimeout(f"Operation exceeded its {timeout}ms deadline during input")
        if condition:
            wait_condition(page, condition, max(1, round(remaining)))
        if page.evaluate("performance.now()") - start > timeout:
            raise BrowserTimeout(f"Operation exceeded its {timeout}ms deadline before the next paint")
        result["passed"] = True
    except Exception as error:
        result["failure"] = f"{type(error).__name__}: {error}"
        result["deadline_exceeded"] = isinstance(error, BrowserTimeout)
        raise
    finally:
        result["end_ms"] = page.evaluate("performance.now()")
        result["elapsed_ms"] = round(result["end_ms"] - start, 3)
        results.append(result)


def collect(page):
    raw = page.evaluate("window.__interactionPerformance") or {}
    events = [event for event in raw.get("events", []) if event["interactionId"]]
    long_tasks = raw.get("longTasks", [])
    frames = raw.get("frameGaps", [])
    return {
        "event_timing_supported": "event" in raw.get("supported", []),
        "long_tasks_supported": "longtask" in raw.get("supported", []),
        "event_duration": distribution([event["duration"] for event in events]),
        "event_input_delay": distribution([event["inputDelay"] for event in events]),
        "event_handler": distribution([event["handler"] for event in events]),
        "long_tasks": {**distribution(long_tasks), "total_ms": round(sum(long_tasks), 3)},
        "frame_gap": {**distribution(frames), "over_50ms": sum(value > 50 for value in frames),
                      "over_100ms": sum(value > 100 for value in frames)},
        "script_errors": raw.get("errors", []),
        "slow_timeline": raw.get("slowEntries", []),
        "slow_timeline_limit": 512,
        "slow_timeline_truncated": raw.get("slowEntriesTruncated", False),
        "dom": page.evaluate("({all:document.querySelectorAll('*').length,cards:document.querySelectorAll('.gallery-item-card').length})"),
    }


def run_sample(browser, base_url, server, arm, sample, sources):
    server.asset_sources = sources
    server.fail_site_once = False
    server.fail_recent_once = False
    server.fixture_requests = []
    context = browser.new_context(viewport={"width": 390, "height": 844}, device_scale_factor=2,
                                  has_touch=True, is_mobile=True)
    context.route("**/*", lambda route: route.continue_() if route.request.url.startswith(base_url + "/")
                  else route.abort())
    page = context.new_page()
    page.set_default_timeout(DEADLINE_MS)
    cdp = context.new_cdp_session(page)
    result = {"arm": arm, "sample": sample, "operations": [], "passed": False}
    operations = result["operations"]
    started = time.monotonic()
    try:
        load_start = time.monotonic()
        page.goto(base_url, wait_until="domcontentloaded")
        wait_condition(page, "a.gallery.items.length > 0 && !a.galleryFetching && !a.galleryBatchQueue.length")
        page.get_by_test_id("photo-card").first.wait_for(state="visible")
        result["first_usable_gallery_ms"] = round((time.monotonic() - load_start) * 1000, 3)

        def filters():
            page.get_by_test_id("source-kind-up").tap()
            page.wait_for_timeout(110)
            page.get_by_test_id("source-kind-xhs").tap()
            page.wait_for_timeout(80)
            page.get_by_test_id("source-kind-all").tap()
        measure(page, operations, "rapid_source_filters", filters,
                "a.sourceKind === 'all' && !a.galleryFetching && !a.galleryBatchQueue.length && a.gallery.items.length > 0 && a.gallery.items.every(item => item.fixture_source === 'all')")
        # Wait past the old slow response, then check that it did not overwrite.
        page.wait_for_timeout(700)
        assert_state(page, "a.gallery.items.every(item => item.fixture_source === 'all')")

        server.fail_site_once = True
        def failed_filter():
            with page.expect_response(lambda response: "/api/gallery/items?" in response.url
                                      and "source_kind=site" in response.url and response.status == 503):
                page.get_by_test_id("source-kind-site").tap()
        measure(page, operations, "failed_filter_releases_loading", failed_filter,
                "!a.galleryFetching && !a.galleryLoading")
        measure(page, operations, "filter_recovery", lambda: page.get_by_test_id("source-kind-all").tap(),
                "a.sourceKind === 'all' && !a.galleryFetching && a.gallery.items.length > 0 && a.gallery.items.every(item => item.fixture_source === 'all')")

        def navigation(destination):
            page.get_by_role("button", name="切换侧边导航", exact=True).tap()
            page.get_by_test_id(destination).tap()
        measure(page, operations, "open_recent_updates", lambda: navigation("nav-recent-updates"),
                "a.currentView === 'recent-updates' && !a.recentUpdatesLoading && a.recentUpdates.groups.length > 0")
        measure(page, operations, "recent_updates_slow_filter_start", lambda: page.get_by_test_id("source-kind-up").tap(),
                "a.sourceKind === 'up' && a.recentUpdatesLoading")
        page.wait_for_timeout(80)
        measure(page, operations, "recent_updates_latest_filter_ready", lambda: page.get_by_test_id("source-kind-xhs").tap(),
                "a.sourceKind === 'xhs' && !a.recentUpdatesLoading && a.recentUpdates.groups.length > 0 && a.recentUpdates.groups.every(group => group.items.every(item => item.fixture_source === 'xhs'))")
        page.wait_for_timeout(1250)
        assert_state(page, "a.recentUpdates.groups.every(group => group.items.every(item => item.fixture_source === 'xhs'))")
        server.fail_recent_once = True
        def failed_recent_filter():
            with page.expect_response(lambda response: "/api/gallery/recent-updates?" in response.url
                                      and "source_kind=site" in response.url and response.status == 503):
                page.get_by_test_id("source-kind-site").tap()
        measure(page, operations, "recent_updates_failure_releases_loading", failed_recent_filter,
                "a.sourceKind === 'site' && !a.recentUpdatesLoading")
        measure(page, operations, "recent_updates_reset_filter", lambda: page.get_by_test_id("source-kind-all").tap(),
                "a.sourceKind === 'all' && !a.recentUpdatesLoading")
        measure(page, operations, "return_to_gallery", lambda: navigation("nav-all"),
                "a.currentView === 'gallery' && !a.galleryFetching && a.gallery.items.length > 0")

        def scroll_gallery():
            for _ in range(3):
                swipe(page, cdp, 195, 680, dy=-360, duration=180)
                page.wait_for_timeout(70)
        measure(page, operations, "gallery_scroll_burst", scroll_gallery,
                "scrollY > 100 && !a.detail.open && !a.viewer.open && !a.mediaContextMenu.open")
        # Reset only the scroll position between workloads, without reinitializing
        # the app or suppressing its normal scroll observers and deferred work.
        page.evaluate("scrollTo({top:0,behavior:'instant'})")
        page.wait_for_function("scrollY === 0")

        slow_card = page.locator('.gallery-item-card[data-media-menu-folder="sample-3"] .card-open-button')
        measure(page, operations, "slow_detail_opens_shell", slow_card.tap,
                "a.detail.open && a.detailLoading && a.detail.folder.folder_name === 'sample-3'")
        measure(page, operations, "close_pending_detail", lambda: close_detail(page),
                "!a.detail.open && !a.detailClosing")
        measure(page, operations, "open_another_detail", lambda: page.locator('.gallery-item-card[data-media-menu-folder="sample-0"] .card-open-button').tap(),
                "a.detail.open && !a.detailLoading && a.detail.folder.folder_name === 'sample-0' && a.detail.pairs.length === 3")
        page.wait_for_timeout(950)
        assert_state(page, "a.detail.folder.folder_name === 'sample-0'")

        for cycle in range(3):
            measure(page, operations, f"viewer_open_{cycle + 1}", lambda: page.get_by_role("button", name="查看第 1 组图片", exact=True).tap(),
                    "a.viewer.open && a.viewerImageReady && a.viewerIndex === 0")
            wait_surface(page, ".viewer-media.stage")
            x, y = point(page, ".viewer-media.stage", fy=.6)
            measure(page, operations, f"viewer_next_{cycle + 1}", lambda: swipe(page, cdp, x, y, dy=-100, duration=120),
                    "a.viewerIndex === 1 && !a.viewerSwapPending && !a.viewerVerticalDragging")
            measure(page, operations, f"viewer_previous_{cycle + 1}", lambda: swipe(page, cdp, x, y, dy=100, duration=120),
                    "a.viewerIndex === 0 && !a.viewerSwapPending && !a.viewerVerticalDragging")
            measure(page, operations, f"viewer_close_{cycle + 1}", lambda: swipe(page, cdp, x - 30, y, dx=130, dy=4, duration=120),
                    "!a.viewer.open && !a.viewerClosing && a.detail.open")

        measure(page, operations, "detail_close_unlocks_page", lambda: close_detail(page),
                "!a.detail.open && !a.detailClosing && a.bodyLockTop === null")
        measure(page, operations, "gallery_after_round_trips", lambda: swipe(page, cdp, 195, 680, dy=-260, duration=180),
                "scrollY > 80 && !a.detail.open && !a.viewer.open && !a.mediaContextMenu.open")
        result["passed"] = True
    except Exception as error:
        result["failure"] = f"{type(error).__name__}: {error}"
        try:
            page.screenshot(path=str(OUT / f"{arm}-{sample}-failure.png"), timeout=5000)
            result["failure_state"] = state(page, "({view:a.currentView,source:a.sourceKind,galleryLoading:a.galleryLoading,galleryFetching:a.galleryFetching,detail:a.detail.open,detailClosing:a.detailClosing,viewer:a.viewer.open,viewerClosing:a.viewerClosing,bodyLockTop:a.bodyLockTop})")
        except Exception as evidence_error:
            result["evidence_error"] = str(evidence_error)
    finally:
        try:
            result["browser_metrics"] = collect(page)
            if result["browser_metrics"]["script_errors"]:
                result["passed"] = False
            result["api_requests"] = sum(path.startswith("/api/") for path in server.fixture_requests)
            result["media_requests"] = sum(path.startswith("/media/") for path in server.fixture_requests)
        except Exception as evidence_error:
            result["metrics_error"] = str(evidence_error)
            result["passed"] = False
        result["elapsed_seconds"] = round(time.monotonic() - started, 3)
        context.close()
    return result


def summarize(samples):
    summary = {}
    for arm in ("baseline", "current"):
        runs = [sample for sample in samples if sample["arm"] == arm]
        operations = [operation for sample in runs for operation in sample["operations"]]
        completed = [sample for sample in runs if sample["passed"]]
        summary[arm] = {
            "samples": len(runs), "samples_passed": len(completed),
            "operations_observed": len(operations),
            "operation_failures": sum(not item["passed"] for item in operations),
            "deadline_failures": sum(item.get("deadline_exceeded", False) for item in operations),
            "script_error_count": sum(len(sample.get("browser_metrics", {}).get("script_errors", [])) for sample in runs),
            "first_usable_gallery": distribution([sample["first_usable_gallery_ms"] for sample in runs if "first_usable_gallery_ms" in sample]),
            "operations": {label: distribution([item["elapsed_ms"] for item in operations
                                                if item["operation"] == label and item["passed"]])
                           for label in dict.fromkeys(item["operation"] for item in operations)},
        }
    comparisons = {}
    for label in summary["current"]["operations"]:
        before = summary["baseline"]["operations"].get(label, {}).get("p50_ms")
        after = summary["current"]["operations"][label]["p50_ms"]
        comparisons[label] = {"baseline_median_ms": before, "current_median_ms": after,
                              "baseline_over_current": round(before / after, 3) if before and after else None}
    return {"arms": summary, "operation_comparisons": comparisons}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--baseline-static", type=Path, required=True)
    parser.add_argument("--browser-executable")
    parser.add_argument("--samples", type=int, default=3)
    args = parser.parse_args()
    if not 1 <= args.samples <= 6:
        parser.error("--samples must be between 1 and 6")
    sources = {"baseline": {name: (args.baseline_static / name).read_bytes() for name in REVISION_ASSETS},
               "current": {name: (APP / "static" / name).read_bytes() for name in REVISION_ASSETS}}
    video = FIXTURE_OUT / "fixture-video.mp4"
    if not video.exists():
        subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i",
                        "testsrc2=size=240x320:rate=24:duration=2", "-c:v", "libx264", "-pix_fmt", "yuv420p",
                        "-movflags", "+faststart", str(video)], check=True, timeout=30)
    server = ThreadingHTTPServer(("127.0.0.1", 0), PerformanceHandler)
    server.asset_sources = sources["current"]
    server.fail_site_once = False
    server.fail_recent_once = False
    server.fixture_requests = []
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    report = {
        "method": "Same template/CSS/other scripts and seeded data; app.js and progressive-images.js use exact revision artifacts; fresh browser context for every sample",
        "scope": "Chromium mobile emulation, 390x844 CSS px, laboratory delayed/error responses, no production NAS or physical device",
        "measurement_notes": [
            "Operation durations include automation transport, fixture network delay, rendering and configured animations; they are not CPU-only benchmarks.",
            "Event Timing reports observed events at or above its 16ms threshold; these laboratory samples are not field INP.",
            "requestAnimationFrame gaps include idle and animation periods; a gap alone does not prove that an input was blocked.",
            "Slow-entry and operation timestamps share the page performance clock; overlaps identify phases, not JavaScript stacks or causality.",
            "Zero observed failed operations only describes this finite workload; no universal zero-blocking or 20x claim is inferred.",
            "An interrupted sample can have unattempted operations; samples_passed must be checked alongside operation_failures.",
        ],
        "revision_asset_sha256": {arm: {name: hashlib.sha256(source).hexdigest() for name, source in assets.items()}
                                  for arm, assets in sources.items()},
        "shared_assets": {str(path.relative_to(APP)): hashlib.sha256(path.read_bytes()).hexdigest()
                          for path in [APP / "templates" / "index.html", *sorted((APP / "static").rglob("*.js")),
                                       *sorted((APP / "static").rglob("*.css"))]
                          if path not in [APP / "static" / name for name in REVISION_ASSETS]},
        "fixture_items": SAMPLE_COUNT, "samples": [],
    }
    try:
        with sync_playwright() as playwright:
            launch = {"headless": True}
            if args.browser_executable:
                launch["executable_path"] = args.browser_executable
            browser = playwright.chromium.launch(**launch)
            report["browser"] = browser.version
            try:
                # Alternate arm order to avoid giving one revision all early runs.
                for sample in range(1, args.samples + 1):
                    for arm in (("baseline", "current") if sample % 2 else ("current", "baseline")):
                        result = run_sample(browser, f"http://127.0.0.1:{server.server_port}", server,
                                            arm, sample, sources[arm])
                        report["samples"].append(result)
                        print(json.dumps({"arm": arm, "sample": sample, "passed": result["passed"],
                                          "operations": len(result["operations"]), "failure": result.get("failure"),
                                          "script_errors": result.get("browser_metrics", {}).get("script_errors", [])[:3]}), flush=True)
            finally:
                browser.close()
    except Exception as error:
        report["environment_failure"] = f"{type(error).__name__}: {error}"
    finally:
        server.shutdown()
        server.server_close()
        report["summary"] = summarize(report["samples"])
        current = [sample for sample in report["samples"] if sample["arm"] == "current"]
        report["current_passed"] = len(current) == args.samples and all(sample["passed"] for sample in current)
        (OUT / "performance-results.json").write_text(json.dumps(report, indent=2, ensure_ascii=False))
        print(json.dumps({"current_passed": report["current_passed"], "summary": report["summary"],
                          "environment_failure": report.get("environment_failure")}, ensure_ascii=False), flush=True)
    raise SystemExit(0 if report["current_passed"] else 1)


if __name__ == "__main__":
    main()
