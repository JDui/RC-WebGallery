const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');

function fixture() {
  let now = 1000, nextTimer = 0, reads = 0;
  const timers = new Map(), released = [];
  const rect = { left: 0, top: 0, width: 400, height: 800, right: 400, bottom: 800 };
  const stage = { getBoundingClientRect() { reads++; return rect; }, setPointerCapture() {},
    releasePointerCapture(id) { released.push(id); } };
  const media = { tagName: 'IMG', naturalWidth: 800, naturalHeight: 1600,
    getBoundingClientRect: () => rect };
  const document = { hidden: false,
    querySelector: selector => selector === '.viewer-media.stage' ? stage
      : selector === '.viewer-stage-image:not(.hidden)' ? media : null,
    querySelectorAll: () => [] };
  const window = { innerWidth: 400, innerHeight: 800,
    setTimeout(fn) { const id = ++nextTimer; timers.set(id, fn); return id; },
    clearTimeout: id => timers.delete(id), requestAnimationFrame: fn => fn(),
    matchMedia: () => ({ matches: false }) };
  class Clock extends Date { static now() { return now; } }
  const context = vm.createContext({ Date: Clock, window, document, Intl, URLSearchParams, console,
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    XMLHttpRequest: class { open() {} send() {} abort() {} } });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../app/static/app.js'), 'utf8'), context);
  const state = context.galleryApp();
  state.$nextTick = callback => callback();
  for (const name of ['pauseCurrentViewerMedia', 'cancelDeleteViewerPair', 'setInteracting', 'syncBodyLock', 'scheduleIdleWork']) {
    state[name] = () => {};
  }
  state.viewerSequence = [1, 2, 3, 4].map(index => ({ folder: { folder_name: 'post' },
    pair: { pair_index: index, image: { url: `original-${index}`, small_thumb_url: `thumb-${index}` } } }));
  state.openViewerEntry(state.viewerSequence[0]);
  function pointer(id, x, y, type = 'pointermove') {
    return { pointerId: id, pointerType: 'touch', clientX: x, clientY: y, type, currentTarget: stage };
  }
  return { state, window, document, media, stage, timers, released, pointer,
    advance: milliseconds => { now += milliseconds; }, reads: () => reads };
}

test('pinch zoom anchors the content under the midpoint and two fingers can translate together', () => {
  const { state: app, pointer, reads } = fixture();
  app.viewerPointerDown(pointer(1, 100, 300, 'pointerdown'));
  app.viewerPointerDown(pointer(2, 200, 300, 'pointerdown'));
  const beforeMoves = reads();
  app.viewerPointerMove(pointer(1, 50, 300));
  app.viewerPointerMove(pointer(2, 250, 300));
  assert.equal(app.viewerZoom, 2);
  assert.equal(app.viewerOffsetX, 50);
  assert.equal(app.viewerOffsetY, 100);
  app.viewerPointerMove(pointer(1, 80, 320));
  app.viewerPointerMove(pointer(2, 280, 320));
  assert.equal(app.viewerZoom, 2);
  assert.equal(app.viewerOffsetX, 80);
  assert.equal(app.viewerOffsetY, 120);
  assert.equal(reads(), beforeMoves, 'pointer moves reuse gesture geometry instead of forcing layout');
});

test('lifting one pinch finger rebases the remaining pan without a jump or navigation', () => {
  const { state: app, pointer } = fixture();
  app.viewerPointerDown(pointer(1, 100, 300, 'pointerdown'));
  app.viewerPointerDown(pointer(2, 200, 300, 'pointerdown'));
  app.viewerPointerMove(pointer(1, 50, 300));
  app.viewerPointerMove(pointer(2, 250, 300));
  app.viewerPointerUp(pointer(2, 250, 300, 'pointerup'));
  assert.equal(app.viewerGesture.isPinch, true);
  app.viewerPointerMove(pointer(1, 60, 315));
  assert.equal(app.viewerOffsetX, 60);
  assert.equal(app.viewerOffsetY, 115);
  app.viewerPointerUp(pointer(1, 60, 315, 'pointerup'));
  assert.equal(app.viewerIndex, 0);
  assert.equal(app.viewerZoom, 2);
  assert.equal(app.viewerGesture.active, false);
});

test('a third finger does not corrupt pinch ownership or leave pointers stuck', () => {
  const { state: app, pointer } = fixture();
  app.viewerPointerDown(pointer(1, 100, 300, 'pointerdown'));
  app.viewerPointerDown(pointer(2, 200, 300, 'pointerdown'));
  app.viewerPointerDown(pointer(3, 300, 300, 'pointerdown'));
  app.viewerPointerMove(pointer(1, 50, 300));
  app.viewerPointerUp(pointer(1, 50, 300, 'pointerup'));
  const zoom = app.viewerZoom;
  app.viewerPointerMove(pointer(2, 200, 300));
  assert.equal(app.viewerZoom, zoom);
  app.viewerPointerUp(pointer(2, 200, 300, 'pointerup'));
  app.viewerPointerUp(pointer(3, 300, 300, 'pointerup'));
  assert.equal(Object.keys(app.viewerGesture.pointers).length, 0);
  assert.equal(app.viewerGesture.active, false);
  assert.equal(app.viewerIndex, 0);
});

test('pinch and pan clamp at real image bounds without exposing extra gutters', () => {
  const { state: app, pointer } = fixture();
  app.viewerZoom = 2;
  app.viewerPointerDown(pointer(1, 200, 400, 'pointerdown'));
  app.viewerPointerMove(pointer(1, 2000, 2400));
  assert.equal(app.viewerOffsetX, 200);
  assert.equal(app.viewerOffsetY, 400);
  app.viewerPointerUp(pointer(1, 2000, 2400, 'pointerup'));
  assert.equal(app.viewerIndex, 0);
});

test('hold then flick uses recent motion; hold after a short drag does not navigate', () => {
  const { state: app, pointer, advance } = fixture();
  app.viewerPointerDown(pointer(1, 200, 400, 'pointerdown'));
  advance(800);
  app.viewerPointerMove(pointer(1, 200, 399));
  advance(35);
  app.viewerPointerMove(pointer(1, 201, 366));
  advance(10);
  app.viewerPointerUp(pointer(1, 201, 360, 'pointerup'));
  assert.equal(app.viewerIndex, 1, 'long initial hold must not dilute the release velocity');
  app.viewerPointerDown(pointer(1, 200, 400, 'pointerdown'));
  advance(30);
  app.viewerPointerMove(pointer(1, 200, 360));
  advance(250);
  app.viewerPointerUp(pointer(1, 200, 360, 'pointerup'));
  assert.equal(app.viewerIndex, 1, 'a stopped short drag must return instead of acting like a flick');
});

test('reversing a long drag before release cancels it and a diagonal finish keeps the locked axis', () => {
  const { state: app, pointer, advance } = fixture();
  app.viewerPointerDown(pointer(1, 200, 400, 'pointerdown'));
  advance(80); app.viewerPointerMove(pointer(1, 200, 240));
  advance(45); app.viewerPointerMove(pointer(1, 200, 300));
  advance(10); app.viewerPointerUp(pointer(1, 200, 312, 'pointerup'));
  assert.equal(app.viewerIndex, 0, 'reverse intent wins over the accumulated forward distance');
  app.viewerPointerDown(pointer(1, 200, 400, 'pointerdown'));
  advance(40); app.viewerPointerMove(pointer(1, 200, 370));
  advance(250); app.viewerPointerMove(pointer(1, 300, 310));
  advance(20); app.viewerPointerUp(pointer(1, 300, 310, 'pointerup'));
  assert.equal(app.viewerIndex, 1, 'locked vertical navigation survives a lateral release wobble');
});

test('short horizontal flicks return or reveal tools, and release-only motion can still navigate', () => {
  const { state: app, pointer, advance } = fixture();
  let closed = 0;
  app.closeViewer = () => { closed++; };
  app.viewerPointerDown(pointer(1, 200, 400, 'pointerdown'));
  advance(40); app.viewerPointerMove(pointer(1, 235, 400));
  advance(10); app.viewerPointerUp(pointer(1, 240, 400, 'pointerup'));
  assert.equal(closed, 1);
  app.viewerPointerDown(pointer(1, 200, 400, 'pointerdown'));
  advance(40); app.viewerPointerMove(pointer(1, 165, 400));
  advance(10); app.viewerPointerUp(pointer(1, 160, 400, 'pointerup'));
  assert.equal(app.viewerToolbarOpen, true); assert.equal(closed, 1);
  app.viewerPointerDown(pointer(1, 200, 400, 'pointerdown'));
  advance(90); app.viewerPointerUp(pointer(1, 200, 300, 'pointerup'));
  assert.equal(app.viewerIndex, 1);
});

test('subthreshold dragging settles both axes and cancellation cannot navigate or leave capture', () => {
  const { state: app, pointer, advance, stage, released } = fixture();
  let springs = 0;
  const spring = app.springViewerEdge.bind(app);
  app.springViewerEdge = () => { springs++; spring(); };
  stage.releasePointerCapture = id => { released.push(id); app.viewerPointerCancel(pointer(id, 200, 400, 'lostpointercapture')); };
  app.viewerPointerDown(pointer(1, 200, 400, 'pointerdown'));
  advance(500); app.viewerPointerMove(pointer(1, 225, 401));
  app.viewerPointerUp(pointer(1, 225, 401, 'pointerup'));
  assert.equal(app.viewerOffsetX, 0); assert.equal(app.viewerOffsetY, 0); assert.equal(springs, 1);
  app.viewerPointerDown(pointer(1, 200, 400, 'pointerdown'));
  app.viewerPointerDown(pointer(2, 300, 400, 'pointerdown'));
  app.viewerPointerCancel(pointer(2, 300, 400, 'pointercancel'));
  assert.equal(Object.keys(app.viewerGesture.pointers).length, 0);
  assert.equal(app.viewerIndex, 0); assert.equal(app.viewerGesture.active, false);
  assert.equal(released.filter(id => id === 1).length, 2);
  app.viewerPointerMove(pointer(1, 200, 200));
  app.viewerPointerUp(pointer(1, 200, 200, 'pointerup'));
  assert.equal(app.viewerIndex, 0);
});

test('touch double-tap zooms and resets without triggering the single tap or synthetic dblclick', () => {
  const { state: app, pointer, advance, timers } = fixture();
  let singles = 0; app.handleViewerTap = () => singles++;
  const tap = () => {
    app.viewerPointerDown(pointer(1, 180, 380, 'pointerdown'));
    advance(20); app.viewerPointerUp(pointer(1, 180, 380, 'pointerup'));
  };
  tap(); const firstTimer = app.viewerClickTimer;
  assert.equal(firstTimer, null, 'static image taps need no delayed no-op timer');
  advance(100); tap();
  assert.equal(app.viewerZoom, 2); assert.equal(singles, 0); assert.equal(timers.has(firstTimer), false);
  app.viewerDoubleClick({ preventDefault() {}, stopPropagation() {} });
  assert.equal(app.viewerZoom, 2, 'synthetic mouse dblclick cannot undo touch zoom');
  advance(500); tap(); advance(100); tap();
  assert.equal(app.viewerZoom, 1); assert.equal(singles, 0);
});

test('a drag after a pending tap cancels the tap and ignores the compatibility click', () => {
  const { state: app, pointer, advance, timers, media } = fixture();
  media.naturalHeight = 800;
  let singles = 0; app.handleViewerTap = () => singles++;
  app.viewerPointerDown(pointer(1, 200, 80, 'pointerdown'));
  advance(20); app.viewerPointerUp(pointer(1, 200, 80, 'pointerup'));
  const pendingTap = app.viewerClickTimer;
  assert.ok(pendingTap, 'letterbox dismissal waits for a possible double tap');
  advance(80); app.viewerPointerDown(pointer(1, 200, 80, 'pointerdown'));
  advance(250); app.viewerPointerMove(pointer(1, 200, 55));
  app.viewerPointerUp(pointer(1, 200, 55, 'pointerup'));
  app.viewerStageClick({ stopPropagation() {} });
  assert.equal(timers.has(pendingTap), false); assert.equal(app.viewerClickTimer, null);
  assert.equal(singles, 0); assert.equal(app.viewerIndex, 0);
});

test('Live Photo taps toggle playback immediately once and zoomed double-taps still reset', () => {
  const { state: app, pointer, advance } = fixture();
  app.viewer.pair.livephoto = { url: 'live.mp4' };
  let toggles = 0;
  app.toggleViewerPlayback = () => toggles++;
  const tap = () => {
    app.viewerPointerDown(pointer(1, 200, 400, 'pointerdown'));
    advance(20); app.viewerPointerUp(pointer(1, 200, 400, 'pointerup'));
  };
  tap();
  assert.equal(toggles, 1, 'playback must toggle in pointerup without a tap arbitration timer');
  assert.equal(app.viewerClickTimer, null); assert.equal(app.viewerTouchTap, null);
  app.viewerStageClick({ stopPropagation() {} });
  assert.equal(toggles, 1, 'compatibility click must not toggle playback a second time');
  advance(100); tap();
  app.viewerDoubleClick({ preventDefault() {}, stopPropagation() {} });
  assert.equal(toggles, 2); assert.equal(app.viewerZoom, 1, 'fitted Live Photo taps belong to playback');
  app.setViewerZoomLevel(2);
  advance(500); tap(); advance(100); tap();
  assert.equal(app.viewerZoom, 1); assert.equal(toggles, 2, 'zoomed double-tap resets without changing playback');
});

test('accepted touch swipe holds the release position while loading and springs back on failure', async () => {
  const { state: app, pointer, advance, window } = fixture();
  const requests = []; let failures = 0;
  window.galleryImageResources = { warm() {}, prepare() {
    let resolve; const promise = new Promise(done => resolve = done); requests.push(resolve);
    return { promise, cancel() { resolve(false); } };
  } };
  app.notify = () => failures++;
  app.viewerPointerDown(pointer(1, 200, 400, 'pointerdown'));
  advance(100); app.viewerPointerMove(pointer(1, 200, 280));
  app.viewerPointerUp(pointer(1, 200, 280, 'pointerup'));
  assert.equal(app.viewerOffsetY, -120); assert.equal(app.viewerVerticalDragging, true);
  assert.equal(app.viewerIndex, 0); assert.equal(app.viewerPendingEntry.pair.pair_index, 2);
  requests[0](false); await new Promise(setImmediate);
  requests[1](false); await new Promise(setImmediate);
  assert.equal(app.viewerOffsetY, 0); assert.equal(app.viewerVerticalDragging, false);
  assert.equal(app.viewerPendingEntry, null); assert.equal(app.viewerIndex, 0); assert.equal(failures, 1);
});

test('touching a prepared transition commits its target before the new drag and rejects late completion', async () => {
  const { state: app, pointer, advance, window } = fixture();
  window.galleryImageResources = { warm() {}, prepare() { return { promise: Promise.resolve(true), cancel() {} }; } };
  app.animatePreparedViewerSwipe = (direction, url) => {
    app.viewerSwipePreview = { direction, url };
    app.viewerSwipeFinish = () => app.cancelViewerSwipe();
    return new Promise(resolve => { app.viewerSwipeResolve = resolve; });
  };
  app.viewerOffsetY = -120;
  const switching = app.finishViewerVerticalSwipe(1);
  await new Promise(setImmediate);
  assert.ok(app.viewerSwipeFinish);
  app.viewerPointerDown(pointer(7, 200, 500, 'pointerdown'));
  assert.equal(app.viewerIndex, 1); assert.equal(app.viewerGesture.active, true);
  await switching;
  assert.equal(app.viewerGesture.active, true, 'obsolete transition must not reset the new pointer');
  advance(50); app.viewerPointerMove(pointer(7, 200, 470));
  assert.equal(app.viewerOffsetY, -30);
});

test('new touch interrupts unprepared navigation and late decoding cannot reset that gesture', async () => {
  const { state: app, pointer, advance, window } = fixture();
  let ready;
  window.galleryImageResources = { warm() {}, prepare() {
    return { promise: new Promise(resolve => { ready = resolve; }), cancel() { ready(false); } };
  } };
  app.viewerOffsetY = -100;
  const switching = app.finishViewerVerticalSwipe(1);
  app.viewerPointerDown(pointer(1, 200, 400, 'pointerdown'));
  ready(true); await switching;
  assert.equal(app.viewerIndex, 0); assert.equal(app.viewerPendingEntry, null);
  advance(50); app.viewerPointerMove(pointer(1, 200, 450));
  assert.equal(app.viewerGesture.active, true);
  assert.equal(app.viewerOffsetY, -50);
});

test('interrupting a prepared Live Photo still autoplays after a short or cancelled touch without waiting for the original', async () => {
  for (const [mode, cancel] of [['once', false], ['loop', true], ['pause', true]]) {
    const { state: app, pointer, advance, window, document, timers } = fixture();
    app.playbackMode = mode;
    app.viewerSequence[1].pair.livephoto = { url: 'next-live.mp4' };
    let plays = 0;
    const video = { src: '', readyState: 2, currentTime: 0,
      dataset: { get viewerToken() { return String(app.viewerToken); }, forward: 'next-live.mp4', hasImage: '1' },
      play() { plays++; return Promise.resolve(); }, pause() {}, load() {},
      removeAttribute() {}, getAttribute: () => 'thumb-2', setAttribute() {} };
    const query = document.querySelector;
    document.querySelector = selector => selector === '.viewer-video' ? video : query(selector);
    window.galleryImageResources = { warm() {}, prepare() { return { promise: Promise.resolve(true), cancel() {} }; } };
    app.animatePreparedViewerSwipe = (direction, url) => {
      app.viewerSwipePreview = { direction, url };
      app.viewerSwipeFinish = () => app.cancelViewerSwipe();
      return new Promise(resolve => { app.viewerSwipeResolve = resolve; });
    };
    app.viewerOffsetY = -120;
    const switching = app.finishViewerVerticalSwipe(1);
    await new Promise(setImmediate);
    app.viewerPointerDown(pointer(7, 200, 500, 'pointerdown'));
    await switching;
    assert.equal(app.viewer.pair.pair_index, 2);
    assert.equal(app.viewerImageReady, false, 'the original image never finishes in this scenario');
    advance(500); app.viewerPointerMove(pointer(7, 200, 475));
    if (cancel) app.viewerPointerCancel(pointer(7, 200, 475, 'pointercancel'));
    else app.viewerPointerUp(pointer(7, 200, 475, 'pointerup'));
    assert.equal(app.viewerIndex, 1); assert.equal(app.viewerOffsetY, 0);
    if (mode === 'pause') {
      assert.equal(app.viewerPlaybackTimer, null); assert.equal(plays, 0);
    } else {
      assert.ok(app.viewerPlaybackTimer, 'prepared media must schedule playback independently of original-image loading');
      timers.get(app.viewerPlaybackTimer)();
      await new Promise(setImmediate);
      assert.equal(plays, 1); assert.equal(video.src, 'next-live.mp4');
      assert.equal(app.viewer.showVideo, true); assert.equal(video.loop, mode === 'loop');
    }
  }
});

test('cancelled pinch discards cached geometry and clamps against the current viewport', () => {
  const { state: app, pointer, stage } = fixture();
  app.viewerZoom = 2;
  app.viewerPointerDown(pointer(1, 200, 400, 'pointerdown'));
  app.viewerPointerMove(pointer(1, 600, 900));
  assert.equal(app.viewerOffsetX, 200); assert.equal(app.viewerOffsetY, 400);
  stage.getBoundingClientRect = () => ({ left: 0, top: 0, width: 300, height: 600, right: 300, bottom: 600 });
  app.viewerPointerCancel(pointer(1, 600, 900, 'lostpointercapture'));
  assert.equal(app.viewerGesture.geometry, null);
  assert.equal(app.viewerOffsetX, 150); assert.equal(app.viewerOffsetY, 300);
  assert.equal(app.viewerZoom, 2);
  app.viewerPointerDown(pointer(2, 150, 300, 'pointerdown'));
  assert.equal(app.viewerGesture.geometry.width, 300);
  assert.equal(app.viewerGesture.geometry.height, 600);
});
