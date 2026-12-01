"""Real-template mobile touch checks against an isolated in-memory HTTP fixture.

Requires Python Playwright, Jinja2, ffmpeg and an installed Chromium runtime.
Run: python docker_app/checks/mobile_touch_browser.py
Optional: --browser-executable /path/to/chromium
This checks browser-emulated touch, not physical iOS/Android devices. All media,
API responses and mutations come from ui_motion_fixture; no NAS is accessed.
"""
from __future__ import annotations

import argparse
import json
import subprocess
import sys
import threading
import time
from http.server import ThreadingHTTPServer
from pathlib import Path

from playwright.sync_api import sync_playwright

from ui_motion_fixture import Handler, OUT as FIXTURE_OUT

ROOT = Path(__file__).resolve().parents[2]
OUT = ROOT / "temp" / "mobile-touch"
OUT.mkdir(parents=True, exist_ok=True)
RESULTS = []


class MobileTouchHandler(Handler):
    def do_POST(self):
        if self.path.startswith('/api/gallery/folders/') and self.path.endswith('/favorite'):
            length = min(65536, int(self.headers.get('Content-Length', 0)))
            payload = json.loads(self.rfile.read(length))
            return self.send({'ok': True, 'favorite': bool(payload['favorite']), 'message': '隔离收藏状态已更新'})
        return super().do_POST()


def check(label, condition, evidence=None):
    RESULTS.append({"check": label, "passed": bool(condition), "evidence": evidence})
    if not condition:
        raise AssertionError(f"{label}: {evidence!r}")


def state(page, expression):
    return page.evaluate(f"(() => {{ const a = Alpine.$data(document.body); return ({expression}); }})()")


def wait_state(page, expression):
    page.wait_for_function(f"() => {{ const a = Alpine.$data(document.body); return ({expression}); }}", timeout=10000)


def touch(cdp, kind, points):
    cdp.send("Input.dispatchTouchEvent", {"type": kind, "touchPoints": [
        {"x": x, "y": y, "id": identifier, "radiusX": 4, "radiusY": 4, "force": 1}
        for identifier, x, y in points
    ]})


def swipe(page, cdp, x, y, dx=0, dy=-90, duration=120, *, cancel=False, pause=0):
    touch(cdp, "touchStart", [(1, x, y)])
    steps = max(4, round(duration / 16))
    for step in range(1, steps + 1):
        page.wait_for_timeout(duration / steps)
        touch(cdp, "touchMove", [(1, x + dx * step / steps, y + dy * step / steps)])
    if pause:
        page.wait_for_timeout(pause)
    touch(cdp, "touchCancel" if cancel else "touchEnd", [])


def quick_flick(page, cdp, x, y, label, threshold, *, axis="y", direction=-1):
    # Individual synchronous CDP sends add acknowledgement delays to each move.
    # Let Chromium generate this velocity-sensitive contact internally. Its
    # preventFling option must be false: true deliberately pauses before release.
    # Chromium also adds touch slop; validate the delivered, not requested, path.
    if axis not in ("x", "y") or direction not in (-1, 1):
        raise ValueError("A flick needs axis x/y and direction -1/1")
    page.evaluate("""() => {
      window.__mobileTouchTrace = [];
      window.__mobileQuickFlick = null;
      window.__mobileVideoInputTrace = [];
      if (window.__mobileTouchTraceInstalled) return;
      window.__mobileTouchTraceInstalled = true;
      const record = event => {
        if (event.pointerType !== 'touch') return;
        const trace = window.__mobileTouchTrace;
        trace.push({type:event.type,id:event.pointerId,x:event.clientX,y:event.clientY,
          wall_ms:Date.now(),event_ms:event.timeStamp,cancelable:event.cancelable,
          target:event.target?.tagName || null});
        if (trace.length > 128) trace.splice(0, trace.length - 128);
      };
      for (const type of ['pointerdown','pointermove','pointerup','pointercancel'])
        document.addEventListener(type, record, {capture:true,passive:true});
    }""")
    cdp.send("Input.synthesizeScrollGesture", {
        "x": x, "y": y, f"{axis}Distance": direction * 40, "speed": 1100,
        "gestureSourceType": "touch", "preventFling": False,
    })
    page.wait_for_function("() => window.__mobileTouchTrace.some(event => event.type === 'pointerup')")
    evidence = page.evaluate("""({threshold,axis,direction}) => {
      const trace = window.__mobileTouchTrace.slice();
      const down = trace.find(event => event.type === 'pointerdown');
      const contact = trace.filter(event => event.id === down?.id);
      const up = contact.find(event => event.type === 'pointerup');
      const recent = up ? contact.filter(event => event.wall_ms >= up.wall_ms - 100
        && event.wall_ms <= up.wall_ms) : [];
      const first = recent[0] || up;
      const dx = down && up ? up.x - down.x : null;
      const dy = down && up ? up.y - down.y : null;
      const velocity = first && up ? (up[axis] - first[axis]) / Math.max(8, up.wall_ms - first.wall_ms) : 0;
      const evidence = {axis,direction,requested_dx:axis === 'x' ? direction * 40 : 0,
        requested_dy:axis === 'y' ? direction * 40 : 0,requested_speed_px_s:1100,threshold_px:threshold,
        delivered_dx:dx,delivered_dy:dy,wall_duration_ms:down && up ? up.wall_ms - down.wall_ms : null,
        event_duration_ms:down && up ? up.event_ms - down.event_ms : null,
        recent_velocity_px_ms:velocity,cancelled:contact.some(event => event.type === 'pointercancel'),trace,
        video_input_trace:(window.__mobileVideoInputTrace || []).slice()};
      window.__mobileQuickFlick = evidence;
      return evidence;
    }""", {"threshold": threshold, "axis": axis, "direction": direction})
    displacement = evidence[f"delivered_d{axis}"]
    minimum_distance, minimum_velocity = (30, .5) if axis == "x" else (24, .45)
    heading = ("rightward" if direction > 0 else "leftward") if axis == "x" else ("downward" if direction > 0 else "upward")
    check(label + f" receives a velocity-qualified short {heading} contact",
          displacement is not None and minimum_distance <= direction * displacement < threshold
          and direction * evidence["recent_velocity_px_ms"] >= minimum_velocity and not evidence["cancelled"], evidence)
    return evidence


def install_video_input_diagnostics(page):
    # TouchEvents and PointerEvents can take different paths through native
    # video controls. Observe both delivery phases and the real app handlers;
    # the wrappers preserve their receiver, result, exceptions and promises.
    page.evaluate("""() => {
      if (window.__mobileVideoInputInstalled) return;
      window.__mobileVideoInputInstalled = true;
      window.__mobileVideoInputTrace = [];
      const a = Alpine.$data(document.body);
      const snapshot = () => ({open:a.videoNote.open,loading:a.videoNote.loading,
        active:a.videoFeed.active,index:a.videoFeed.index,busy:a.videoFeed.busy,
        dragY:a.videoFeedDragY,token:a.videoFeedToken,message:a.videoFeedMessage,
        error:a.videoNote.error,playerKey:a.videoNotePlayerKey(),
        pending:a.videoFeedPending ? {index:a.videoFeedPending.index,token:a.videoFeedPending.token} : null,
        gesture:a.videoFeedGesture ? {id:a.videoFeedGesture.id,x:a.videoFeedGesture.x,y:a.videoFeedGesture.y,
          locked:a.videoFeedGesture.locked,playerKey:a.videoFeedGesture.playerKey,
          context:a.videoFeedGesture.context,samples:(a.videoFeedGesture.samples || []).map(p => ({...p}))} : null,
        contact:a.videoFeedTouchContact ? {...a.videoFeedTouchContact} : null});
      const eventInfo = event => event?.type ? {type:event.type,cancelable:event.cancelable,
        defaultPrevented:event.defaultPrevented,event_ms:event.timeStamp,
        target:event.target?.tagName || null,videoKey:event.target?.closest?.('video')?.dataset?.videoKey || null,
        touches:Array.from(event.touches || [], p => ({id:p.identifier,x:p.clientX,y:p.clientY})),
        changedTouches:Array.from(event.changedTouches || [], p => ({id:p.identifier,x:p.clientX,y:p.clientY}))} : null;
      const record = (phase, event, detail = null) => {
        const trace = window.__mobileVideoInputTrace;
        trace.push({phase,wall_ms:Date.now(),event:eventInfo(event),detail,state:snapshot()});
        if (trace.length > 256) trace.splice(0, trace.length - 256);
      };
      const backdrop = document.querySelector('.xhs-video-backdrop');
      for (const type of ['touchstart','touchmove','touchend','touchcancel']) {
        for (const [surface,name] of [[document,'document'],[backdrop,'backdrop']]) {
          for (const capture of [true,false]) {
            surface.addEventListener(type, event => record(`${name}:${capture ? 'capture' : 'bubble'}`, event),
              {capture,passive:true});
          }
        }
      }
      for (const name of ['startVideoFeedGesture','moveVideoFeedGesture','endVideoFeedGesture',
        'cancelVideoFeedGesture','stepVideoFeed','failPendingVideo','videoNotePlayerReady']) {
        const original = a[name];
        a[name] = function(...args) {
          const event = args.find(arg => arg && typeof arg.type === 'string');
          const detail = name === 'stepVideoFeed' ? {direction:args[0]} : null;
          record(`${name}:before`, event, detail);
          try {
            const result = Reflect.apply(original, this, args);
            record(`${name}:after`, event, detail);
            return result;
          } catch (error) {
            record(`${name}:throw`, event, {error:String(error)});
            throw error;
          }
        };
      }
    }""")


def point(page, selector, fx=.5, fy=.5):
    box = page.locator(selector).bounding_box()
    if not box:
        raise AssertionError(f"Missing visible touch surface: {selector}")
    return box["x"] + box["width"] * fx, box["y"] + box["height"] * fy


def wait_surface(page, selector):
    # CDP injection has no locator actionability checks. Wait for the real
    # entrance/resize geometry to settle before choosing coordinates.
    page.locator(selector).tap(trial=True)


def save_failure(page, label):
    failure = sys.exc_info()[1]
    if failure is None:
        return
    evidence = {"failure": f"{type(failure).__name__}: {failure}"}
    try:
        page.screenshot(path=str(OUT / f"{label}-failure.png"), timeout=5000)
        evidence["state"] = state(page, """({width:innerWidth,height:innerHeight,scrollY,
          currentView:a.currentView,viewerOpen:a.viewer.open,viewerIndex:a.viewerIndex,
          viewerZoom:a.viewerZoom,viewerOffsetY:a.viewerOffsetY,viewerClosing:a.viewerClosing,
          viewerGesture:a.viewerGesture,videoOpen:a.videoNote.open,videoIndex:a.videoFeed.index,
          videoBusy:a.videoFeed.busy,videoGesture:a.videoFeedGesture,
          videoRetiringTouchHeld:a.videoFeedRetiringTouchHeld,
          videoFeedActive:a.videoFeed.active,videoFeedToken:a.videoFeedToken,
          videoFeedMessage:a.videoFeedMessage,videoNoteError:a.videoNote.error,videoNoteLoading:a.videoNote.loading,
          videoFeedPending:a.videoFeedPending ? {index:a.videoFeedPending.index,token:a.videoFeedPending.token,
            folder:a.videoFeedPending.payload?.folder?.folder_name} : null,
          videoPlayers:[...document.querySelectorAll('.xhs-video-shell video')].map(video => ({
            key:video.dataset.videoKey,current:video.classList.contains('is-current'),readyState:video.readyState,
            networkState:video.networkState,paused:video.paused,error:video.error?.code || null,
            touchAction:getComputedStyle(video).touchAction})),
          videoInputTrace:window.__mobileVideoInputTrace || [],
          inputTrace:window.__mobileTouchTrace || [],lastQuickFlick:window.__mobileQuickFlick || null})""")
    except Exception as capture_error:
        evidence["capture_error"] = f"{type(capture_error).__name__}: {capture_error}"
    (OUT / f"{label}-failure.json").write_text(json.dumps(evidence, indent=2, ensure_ascii=False))


def double_tap(page, x, y):
    page.touchscreen.tap(x, y)
    page.wait_for_timeout(45)
    page.touchscreen.tap(x, y)


def new_page(browser, base_url, width, height, *, reduced=False):
    context = browser.new_context(viewport={"width": width, "height": height},
                                  device_scale_factor=2, has_touch=True, is_mobile=True,
                                  reduced_motion="reduce" if reduced else "no-preference")
    # The fixture does not require external sites, accounts, credentials or services.
    context.route("**/*", lambda route: route.continue_() if route.request.url.startswith(base_url + "/")
                  else route.abort())
    page = context.new_page()
    page.set_default_timeout(10000)
    errors = []
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.goto(base_url, wait_until="networkidle")
    wait_state(page, "a.gallery.items.length > 0")
    return context, page, errors


def geometry_check(page, label):
    geometry = page.evaluate("""() => {
      const visible = e => e.getBoundingClientRect().width && e.getBoundingClientRect().height
        && getComputedStyle(e).visibility !== 'hidden';
      const selectors = '.topbar .mobile-nav-trigger,.topbar .source-kind-switch button,.topbar-actions button';
      return {width:innerWidth,height:innerHeight,scrollWidth:document.documentElement.scrollWidth,
        targets:[...document.querySelectorAll(selectors)].filter(visible).map(e => {
          const r=e.getBoundingClientRect();return {label:e.getAttribute('aria-label')||e.textContent.trim(),
            x:r.x,y:r.y,w:r.width,h:r.height};})};
    }""")
    check(label + " page has no horizontal overflow", geometry["scrollWidth"] <= geometry["width"] + 1, geometry)
    check(label + " topbar touch targets stay 44px", bool(geometry["targets"]) and all(
        target["w"] >= 43.5 and target["h"] >= 43.5 for target in geometry["targets"]), geometry)
    check(label + " topbar controls stay inside viewport", all(
        target["x"] >= -1 and target["x"] + target["w"] <= geometry["width"] + 1
        for target in geometry["targets"]), geometry)


def viewer_checks(browser, base_url, *, reduced=False):
    label = "reduced" if reduced else "normal"
    context, page, errors = new_page(browser, base_url, 390, 844, reduced=reduced)
    cdp = context.new_cdp_session(page)
    try:
        geometry_check(page, label)
        swipe(page, cdp, 195, 700, dy=-330, duration=300)
        page.wait_for_function("scrollY > 50")
        check(label + " gallery swipe scrolls without opening a card", not state(page, "a.detail.open || a.mediaContextMenu.open"))

        page.locator('.gallery-item-card[data-media-menu-folder="sample-0"] .card-open-button').tap()
        wait_state(page, "a.detail.open && a.detail.pairs.length === 3")
        page.get_by_role("button", name="查看第 1 组图片", exact=True).tap()
        wait_state(page, "a.viewer.open && a.viewerImageReady")
        wait_surface(page, ".viewer-media.stage")
        x, y = point(page, ".viewer-media.stage", fy=.6)

        threshold = state(page, "Math.min(80, Math.max(48, document.querySelector('.viewer-media.stage').getBoundingClientRect().height * .08))")
        quick_flick(page, cdp, x, y, label + " viewer flick", threshold)
        wait_state(page, "a.viewerIndex === 1 && !a.viewerSwapPending && !a.viewerVerticalDragging")
        check(label + " quick short flick advances exactly one photo", state(page, "a.viewer.pair.pair_index") == 2)
        swipe(page, cdp, x, y, dy=90, duration=160)
        wait_state(page, "a.viewerIndex === 0 && !a.viewerSwapPending && !a.viewerVerticalDragging")

        swipe(page, cdp, x, y, dy=-80, duration=160, cancel=True)
        wait_state(page, "!a.viewerGesture.active && Object.keys(a.viewerGesture.pointers).length === 0")
        check(label + " cancelled swipe keeps the photo", state(page, "a.viewerIndex") == 0)
        page.wait_for_timeout(250)
        check(label + " cancelled swipe returns to rest", abs(state(page, "a.viewerOffsetY")) < .1)

        swipe(page, cdp, x, y, dy=-22, duration=80, pause=180)
        page.wait_for_timeout(260)
        check(label + " stopped short drag does not become a flick", state(page, "a.viewerIndex") == 0)

        x, y = point(page, ".viewer-media.stage", fy=.5)
        touch(cdp, "touchStart", [(1, x - 45, y), (2, x + 45, y)])
        for step in range(1, 6):
            page.wait_for_timeout(20)
            touch(cdp, "touchMove", [(1, x - 45 - 10 * step, y), (2, x + 45 + 10 * step, y)])
        touch(cdp, "touchEnd", [])
        wait_state(page, "!a.viewerGesture.active")
        check(label + " pinch zooms the image without navigation", state(page, "a.viewerZoom > 1.5 && a.viewerIndex === 0"))
        swipe(page, cdp, x, y, dy=-90, duration=150)
        check(label + " zoomed drag pans instead of switching", state(page, "a.viewerIndex === 0 && a.viewerZoom > 1.5"))
        double_tap(page, x, y)
        wait_state(page, "a.viewerZoom === 1")
        check(label + " double tap resets pinch zoom", state(page, "a.viewer.open"))

        # The same live instance must keep its item and accept input after rotation.
        for width, height in [(844, 390), (390, 844)]:
            page.set_viewport_size({"width": width, "height": height})
            narrow = "true" if width <= 760 or (width <= 1100 and height >= width) else "false"
            wait_state(page, f"!a.viewerGesture.active && a.narrowViewport === {narrow}")
            wait_surface(page, ".viewer-media.stage")
            page.wait_for_function("""([width, height]) => {
              const box = document.querySelector('.viewer-media.stage').getBoundingClientRect();
              return innerWidth === width && innerHeight === height
                && Math.abs(box.width - width) < 1 && Math.abs(box.height - height) < 1;
            }""", arg=[width, height])
            check(label + f" rotation {width}x{height} preserves photo", state(page, "a.viewer.open && a.viewerIndex === 0"))
        x, y = point(page, ".viewer-media.stage", fy=.6)
        swipe(page, cdp, x, y, dy=-100, duration=160)
        wait_state(page, "a.viewerIndex === 1 && !a.viewerSwapPending && !a.viewerVerticalDragging")
        page.screenshot(path=str(OUT / f"{label}-viewer.png"))

        # Swipe back, then immediately tap a new photo: previous suppression must
        # consume the swipe's synthetic click, not this new physical contact.
        swipe(page, cdp, x - 30, y, dx=130, dy=4, duration=160)
        wait_state(page, "!a.viewer.open && !a.viewerClosing")
        check(label + " viewer returns to its detail", state(page, "a.detail.open"))
        page.get_by_role("button", name="查看第 3 组图片", exact=True).tap()
        wait_state(page, "a.viewer.open && a.viewer.pair.pair_index === 3")
        check(label + " new touch after back still opens selected photo", state(page, "a.viewerIndex") == 2)
        check(label + " no browser script errors", not errors, errors)
    finally:
        save_failure(page, f"{label}-viewer")
        context.close()


def video_checks(browser, base_url):
    context, page, errors = new_page(browser, base_url, 390, 844)
    cdp = context.new_cdp_session(page)
    try:
        page.locator('.gallery-item-card[data-media-menu-folder="sample-2"] .card-open-button').tap()
        wait_state(page, "a.videoNote.open && !!a.videoNote.video && !a.videoNote.loading")
        page.wait_for_function("document.querySelector('.xhs-video-shell video.is-current')?.readyState >= 2")
        wait_surface(page, ".xhs-video-shell video.is-current")
        install_video_input_diagnostics(page)
        x, y = point(page, ".xhs-video-shell video.is-current", fy=.45)
        old_key = state(page, "a.videoNote.folder.folder_name")
        threshold = state(page, "Math.max(48, Math.min(72, innerHeight * .09))")
        quick_flick(page, cdp, x, y, "video flick", threshold)
        wait_state(page, "a.videoFeed.index === 1 && !a.videoFeed.busy")
        check("video quick flick advances once", state(page, "a.videoNote.folder.folder_name") != old_key)
        x, y = point(page, ".xhs-video-shell video.is-current", fy=.45)
        swipe(page, cdp, x, y, dy=85, duration=160)
        wait_state(page, "a.videoFeed.index === 0 && !a.videoFeed.busy")
        swipe(page, cdp, x, y, dy=-100, duration=160, cancel=True)
        page.wait_for_timeout(280)
        check("video touchcancel neither navigates nor leaves a drag", state(page, "a.videoFeed.index === 0 && !a.videoFeedGesture && a.videoFeedDragY === 0"))
        player_box = page.locator(".xhs-video-shell video.is-current").bounding_box()
        swipe(page, cdp, player_box["x"] + player_box["width"] * .5,
              player_box["y"] + player_box["height"] - 36, dy=-100, duration=160)
        check("video native-control strip owns its contact without feed navigation", state(page,
              "a.videoNote.open && a.videoFeed.index === 0 && !a.videoFeed.busy && !a.videoFeedGesture && a.videoFeedDragY === 0"))
        # A header action belongs to its control, not the feed/back recognizers.
        favorite = bool(state(page, "a.videoNote.folder.is_favorite"))
        page.get_by_test_id("video-favorite").tap()
        wait_state(page, "!a.favoritePending[a.videoNote.folder.folder_name]")
        check("video header favorite tap performs its action", bool(state(page, "a.videoNote.folder.is_favorite")) != favorite)
        check("video header tap does not navigate", state(page, "a.videoNote.open && a.videoFeed.index === 0"))
        page.screenshot(path=str(OUT / "normal-video.png"))
        x, y = point(page, ".xhs-video-shell video.is-current", fy=.45)
        quick_flick(page, cdp, x, y, "video back flick", state(page, "a.touchBackThreshold()"),
                    axis="x", direction=1)
        wait_state(page, "!a.videoNote.open && !a.videoNoteClosing")
        check("video short right flick returns to its gallery once", state(page,
              "a.currentView === 'gallery' && !a.detail.open && !a.sidebarDrawerOpen"))
        page.locator('.gallery-item-card[data-media-menu-folder="sample-2"] .card-open-button').tap()
        wait_state(page, "a.videoNote.open && !!a.videoNote.video && !a.videoNote.loading")
        check("new touch reopens the same video after swipe back", state(page, "a.videoNote.folder.folder_name") == old_key)
        page.locator(".xhs-video-head-actions [data-modal-close]").tap()
        wait_state(page, "!a.videoNote.open && !a.videoNoteClosing")
        scroll_before = page.evaluate("scrollY")
        swipe(page, cdp, 195, 700, dy=-250, duration=240)
        page.wait_for_function("before => scrollY > before + 40", arg=scroll_before)
        check("gallery scroll unlocks after video close", page.evaluate("document.body.style.position !== 'fixed'"),
              {"before": scroll_before, "after": page.evaluate("scrollY")})
        check("video has no browser script errors", not errors, errors)
    finally:
        save_failure(page, "normal-video")
        context.close()


def video_retirement_checks(browser, base_url):
    context, page, errors = new_page(browser, base_url, 390, 844)
    cdp = context.new_cdp_session(page)
    try:
        page.locator('.gallery-item-card[data-media-menu-folder="sample-2"] .card-open-button').tap()
        wait_state(page, "a.videoNote.open && !!a.videoNote.video && !a.videoNote.loading")
        page.wait_for_function("document.querySelector('.xhs-video-shell video.is-current')?.readyState >= 2")
        wait_surface(page, ".xhs-video-shell video.is-current")
        install_video_input_diagnostics(page)
        held = []

        def hold_next(route):
            held.append(route)
            page.evaluate("window.fixtureNextVideoHeld = true")

        page.route("**/api/gallery/folders/sample-14", hold_next)
        x, y = point(page, ".xhs-video-shell video.is-current", fy=.45)
        swipe(page, cdp, x, y, dy=-100, duration=160)
        page.wait_for_function("window.fixtureNextVideoHeld === true")
        check("next video is loading before second contact", state(page, "a.videoFeed.busy && a.videoFeed.index === 0"))

        # Keep the next physical contact on the old player while its replacement
        # loads and finishes the animation. TouchEvents retain this start target.
        x, y = point(page, ".xhs-video-shell video.is-current", fy=.45)
        origin = state(page, "a.videoNotePlayerKey()")
        touch(cdp, "touchStart", [(7, x, y)])
        contact_started = time.monotonic()
        check("second contact belongs to old current player", state(page, "a.videoFeedTouchContact?.playerKey") == origin)
        held.pop().continue_()
        wait_state(page, "a.videoFeed.index === 1 && !a.videoFeed.busy")
        remaining = .38 - (time.monotonic() - contact_started)
        if remaining > 0:
            page.wait_for_timeout(remaining * 1000)
        check("old touch target survives completed video retirement", state(page,
              "!!a.videoFeedGesture && a.videoFeedRetiringTouchHeld && !!a.videoFeedRetiring"))
        check("retiring player stays mounted for active contact",
              page.locator('.xhs-video-shell video.is-retiring').get_attribute('data-video-key') == origin)
        touch(cdp, "touchMove", [(7, x, y - 100)])
        touch(cdp, "touchEnd", [])
        wait_state(page, "a.videoFeed.index === 2 && !a.videoFeed.busy")
        check("contact begun during loading still advances after retirement", state(page,
              "!a.videoFeedGesture && !a.videoFeedRetiringTouchHeld && !a.videoFeedRetiring"))
        check("retirement scenario has no browser script errors", not errors, errors)
        page.screenshot(path=str(OUT / "video-contact-retirement.png"))
    finally:
        save_failure(page, "video-contact-retirement")
        context.close()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--browser-executable")
    args = parser.parse_args()
    video = FIXTURE_OUT / "fixture-video.mp4"
    if not video.exists():
        subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i",
                        "testsrc2=size=240x320:rate=24:duration=2", "-c:v", "libx264", "-pix_fmt", "yuv420p",
                        "-movflags", "+faststart", str(video)], check=True, timeout=30)
    server = ThreadingHTTPServer(("127.0.0.1", 0), MobileTouchHandler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    base_url = f"http://127.0.0.1:{server.server_port}"
    started = time.monotonic()
    metadata = {"input": "Chromium CDP touch injection", "physical_devices": False}
    try:
        with sync_playwright() as p:
            launch = {"headless": True}
            if args.browser_executable:
                launch["executable_path"] = args.browser_executable
            browser = p.chromium.launch(**launch)
            metadata["browser"] = browser.version
            try:
                for width, height in [(320, 568), (360, 740), (390, 844), (430, 932), (844, 390), (768, 1024)]:
                    context, page, errors = new_page(browser, base_url, width, height)
                    try:
                        geometry_check(page, f"{width}x{height}")
                        page.screenshot(path=str(OUT / f"gallery-{width}x{height}.png"))
                        check(f"{width}x{height} no browser script errors", not errors, errors)
                    finally:
                        save_failure(page, f"gallery-{width}x{height}")
                        context.close()
                viewer_checks(browser, base_url)
                viewer_checks(browser, base_url, reduced=True)
                video_checks(browser, base_url)
                video_retirement_checks(browser, base_url)
            finally:
                browser.close()
    except Exception as error:
        metadata["failure"] = f"{type(error).__name__}: {error}"
        RESULTS.append({"check": "browser scenario completed", "passed": False, "evidence": metadata["failure"]})
        raise
    finally:
        server.shutdown()
        server.server_close()
        metadata["elapsed_seconds"] = round(time.monotonic() - started, 2)
        report = {"environment": metadata, "passed": sum(result["passed"] for result in RESULTS),
                  "total": len(RESULTS), "checks": RESULTS}
        (OUT / "browser-results.json").write_text(json.dumps(report, indent=2, ensure_ascii=False))
        print(json.dumps(report, ensure_ascii=False), flush=True)


if __name__ == "__main__":
    main()
