const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function setup() {
  let now = 1000, timerId = 0;
  const timers = new Map(), listeners = new Map(), requests = [];
  const player = {
    readyState: 4, paused: false, pause() { this.paused = true; },
    removeAttribute() {}, load() {},
    getBoundingClientRect: () => ({ bottom: 800 }),
  };
  const document = {
    hidden: false, body: {}, documentElement: { dataset: {} },
    querySelector: selector => selector.includes(':not(.is-retiring)') ? null : player,
    addEventListener(name, listener) {
      if (!listeners.has(name)) listeners.set(name, []);
      listeners.get(name).push(listener);
    },
    removeEventListener() {},
  };
  const context = vm.createContext({
    Date: class extends Date { static now() { return now; } }, Intl, URLSearchParams, console, AbortController,
    localStorage: { getItem: () => null, setItem() {} }, document,
    window: {
      innerWidth: 390, innerHeight: 800, scrollY: 0,
      getSelection: () => ({ toString: () => '' }),
      getComputedStyle: element => ({ overflowX: element.overflowX || 'visible', overflowY: element.overflowY || 'visible', transform: 'none' }),
      matchMedia: () => ({ matches: false }),
      addEventListener(name, listener) {
        const key = `window:${name}`;
        if (!listeners.has(key)) listeners.set(key, []);
        listeners.get(key).push(listener);
      },
      removeEventListener() {},
      setTimeout(fn, delay) { timers.set(++timerId, { fn, delay }); return timerId; },
      clearTimeout(id) { timers.delete(id); },
    },
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../app/static/app.js'), 'utf8'), context);
  const app = context.galleryApp();
  app.compactViewport = true;
  app.$nextTick = fn => Promise.resolve().then(() => fn?.());
  app.cachedDetail = () => null;
  app.cacheDetailPayload = () => {};
  app.startVideoNote = () => {};
  const folders = ['before', 'current', 'after', 'last'].map(folder_name => ({ folder_name, video_count: 1, image_count: 0 }));
  function openVideo() {
    app.videoNote = { open: true, loading: false, folder: folders[1], video: { url: 'current.mp4' }, error: '' };
    app.videoFeed = { active: true, items: folders, index: 1, page: 1, totalPages: 1, busy: false };
    app.api = async url => {
      requests.push(url);
      const folder = folders.find(item => url.endsWith(`/${item.folder_name}`));
      return { folder, videos: [{ url: `${folder.folder_name}.mp4` }] };
    };
  }
  function dispatch(name, event) {
    for (const listener of listeners.get(name) || []) listener(event);
  }
  function runDelay(delay) {
    const timer = [...timers].find(([, value]) => value.delay === delay);
    assert.ok(timer, `expected timer ${delay}`);
    timers.delete(timer[0]); timer[1].fn();
  }
  return { app, context, player, folders, timers, requests, openVideo, dispatch, runDelay,
    advance: milliseconds => { now += milliseconds; } };
}

const target = () => ({ closest: () => null });
const touch = (x, y, id = 1) => ({ clientX: x, clientY: y, identifier: id });
function move(x, y, element = target(), id = 1) {
  return { touches: [touch(x, y, id)], target: element, cancelable: true,
    preventDefault() { this.prevented = true; } };
}
function release(x, y, id = 1) {
  return { touches: [], changedTouches: [touch(x, y, id)], cancelable: true,
    preventDefault() { this.prevented = true; } };
}
const flush = () => new Promise(setImmediate);

test('short fast video flicks commit, while the same drag after a pause springs back', () => {
  for (const paused of [false, true]) {
    const { app, openVideo, advance } = setup(); openVideo();
    let direction = 0;
    app.stepVideoFeed = value => { direction = value; };
    app.startVideoFeedGesture(move(190, 400));
    advance(20); app.moveVideoFeedGesture(move(192, 370));
    advance(paused ? 150 : 10);
    app.endVideoFeedGesture(release(192, 370));
    assert.equal(direction, paused ? 0 : 1);
    assert.equal(app.videoFeedGesture, null);
    assert.equal(app.videoFeedDragY, 0);
  }
});

test('video start/end without touchmove still commits qualified flicks and full-distance drags once', () => {
  for (const [dy, elapsed, direction] of [[-55, 58, 1], [55, 58, -1], [-90, 1800, 1], [90, 1800, -1]]) {
    const { app, openVideo, advance } = setup(); openVideo();
    const steps = [];
    app.stepVideoFeed = (value, options) => steps.push({ value, options });
    app.startVideoFeedGesture(move(190, 400));
    advance(elapsed);
    const end = release(192, 400 + dy);
    app.endVideoFeedGesture(end);
    app.endVideoFeedGesture(end);
    assert.equal(steps.length, 1, `dy=${dy}, elapsed=${elapsed}`);
    assert.equal(steps[0].value, direction);
    assert.equal(steps[0].options.fromGesture, true);
    assert.equal(steps[0].options.dragY, 0, 'no unseen movement invents a painted drag offset');
    assert.equal(end.prevented, true, 'accepted release cannot also activate native playback');
    assert.ok(app.touchBackClickUntil > 1000 + elapsed);
    assert.equal(app.videoFeedGesture, null);
    assert.equal(app.videoFeedDragY, 0);
  }
});

test('release-only video contacts keep distance, speed and clear-axis requirements', () => {
  for (const [dx, dy, elapsed] of [[0, -23, 20], [0, -55, 180], [0, -55, 2000],
    [60, -20, 30], [55, -55, 40], [50, -55, 40], [8, -8, 20], [0, 0, 30]]) {
    const { app, openVideo, advance } = setup(); openVideo();
    let stepped = 0; app.stepVideoFeed = () => { stepped++; };
    app.startVideoFeedGesture(move(190, 400));
    advance(elapsed);
    const end = release(190 + dx, 400 + dy);
    app.endVideoFeedGesture(end);
    assert.equal(stepped, 0, `dx=${dx}, dy=${dy}, elapsed=${elapsed}`);
    assert.equal(app.videoFeedGesture, null);
    if (dx === 0 && dy === 0) assert.equal(end.prevented, undefined, 'a tap keeps its native action');
  }
});

test('release-only video fallback cannot revive cancelled or disowned contacts', () => {
  for (const reason of ['cancel', 'second-finger', 'remaining-finger', 'wrong-finger', 'context', 'player', 'closed', 'native']) {
    const { app, openVideo, advance } = setup(); openVideo();
    let stepped = 0; app.stepVideoFeed = () => { stepped++; };
    app.startVideoFeedGesture(move(190, 400));
    advance(58);
    const end = release(190, 345);
    if (reason === 'cancel') app.cancelVideoFeedGesture();
    if (reason === 'second-finger') app.startVideoFeedGesture({ touches: [touch(190, 400), touch(230, 400, 2)] });
    if (reason === 'remaining-finger') end.touches = [touch(230, 400, 2)];
    if (reason === 'wrong-finger') end.changedTouches = [touch(190, 345, 2)];
    if (reason === 'context') app.videoFeedToken++;
    if (reason === 'player') app.videoNote.video = { url: 'another.mp4' };
    if (reason === 'closed') app.videoNote.open = false;
    if (reason === 'native') end.cancelable = false;
    app.endVideoFeedGesture(end);
    assert.equal(stepped, 0, reason);
    assert.equal(end.prevented, undefined, reason);
    assert.equal(app.videoFeedGesture, null, reason);
  }
});

test('release-only video fallback never takes contacts that began on controls', () => {
  for (const control of ['button', 'header', '.video-feed-caption', '[role="slider"]', '[data-gesture-ignore]', 'native-strip']) {
    const { app, openVideo, advance } = setup(); openVideo();
    let stepped = 0; app.stepVideoFeed = () => { stepped++; };
    const element = { closest: selector => control !== 'native-strip' && selector.includes(control) ? {} : null };
    const y = control === 'native-strip' ? 760 : 400;
    app.startVideoFeedGesture(move(190, y, element));
    advance(58);
    const end = release(190, y - 55);
    app.endVideoFeedGesture(end);
    assert.equal(stepped, 0, control);
    assert.equal(end.prevented, undefined, control);
  }
});

test('a hold before a quick flick does not dilute release velocity', () => {
  const { app, openVideo, advance } = setup(); openVideo();
  let direction = 0; app.stepVideoFeed = value => { direction = value; };
  app.startVideoFeedGesture(move(190, 400));
  advance(800); app.moveVideoFeedGesture(move(190, 399));
  advance(20); app.moveVideoFeedGesture(move(191, 366));
  advance(10); app.endVideoFeedGesture(release(191, 366));
  assert.equal(direction, 1);
});

test('release velocity follows the final reversal rather than the earlier drag', () => {
  const { app, openVideo, advance } = setup(); openVideo();
  let direction = 0; app.stepVideoFeed = value => { direction = value; };
  app.startVideoFeedGesture(move(190, 400));
  advance(50); app.moveVideoFeedGesture(move(190, 270));
  advance(30); app.moveVideoFeedGesture(move(190, 300));
  advance(5); app.endVideoFeedGesture(release(190, 305));
  assert.equal(direction, 0, 'reversing before release cancels despite crossing the distance threshold');
});

test('diagonal initial noise can become a vertical swipe, but horizontal ownership cannot change mid-contact', () => {
  const { app, openVideo, advance } = setup(); openVideo();
  app.startVideoFeedGesture(move(190, 400));
  advance(20); app.moveVideoFeedGesture(move(201, 388));
  assert.ok(app.videoFeedGesture);
  assert.equal(app.videoFeedGesture.locked, false);
  advance(20); app.moveVideoFeedGesture(move(204, 350));
  assert.equal(app.videoFeedGesture.locked, true);
  app.cancelVideoFeedGesture();
  app.startVideoFeedGesture(move(190, 400));
  advance(20); app.moveVideoFeedGesture(move(220, 398));
  assert.equal(app.videoFeedGesture, null);
  advance(20); app.moveVideoFeedGesture(move(220, 200));
  let stepped = false; app.stepVideoFeed = () => { stepped = true; };
  app.endVideoFeedGesture(release(220, 200));
  assert.equal(stepped, false);
});

test('a locked axis stays authoritative when the finger drifts sideways before release', () => {
  const { app, openVideo, advance } = setup(); openVideo();
  let direction = 0; app.stepVideoFeed = value => { direction = value; };
  app.startVideoFeedGesture(move(190, 400));
  advance(50); app.moveVideoFeedGesture(move(190, 370));
  advance(100); app.moveVideoFeedGesture(move(290, 300));
  app.endVideoFeedGesture(release(290, 300));
  assert.equal(direction, 1);
  app.videoNote.open = false;
  app.detail.open = true;
  let closed = false; app.closeDetail = () => { closed = true; };
  app.startTouchBack(move(190, 400));
  advance(50); app.moveTouchBack(move(220, 400));
  advance(100); app.moveTouchBack(move(290, 500));
  app.endTouchBack(release(290, 500));
  assert.equal(closed, true);
});

test('video cancellation, multiple fingers and changed media identity never navigate', () => {
  for (const reason of ['cancel', 'pinch', 'identity', 'token']) {
    const { app, openVideo, advance } = setup(); openVideo();
    let stepped = false; app.stepVideoFeed = () => { stepped = true; };
    app.startVideoFeedGesture(move(190, 400));
    advance(30); app.moveVideoFeedGesture(move(190, 300));
    if (reason === 'cancel') app.cancelVideoFeedGesture();
    if (reason === 'pinch') app.moveVideoFeedGesture({ touches: [touch(190, 300), touch(220, 300, 2)] });
    if (reason === 'identity') app.videoNote.video = { url: 'different.mp4' };
    if (reason === 'token') app.videoFeedToken += 1;
    app.endVideoFeedGesture(release(190, 300));
    assert.equal(stepped, false, reason);
    assert.equal(app.videoFeedGesture, null, reason);
    assert.equal(app.videoFeedDragY, 0, reason);
  }
});

test('video controls, ignored surfaces and already native-scrolling events keep their gesture', () => {
  const { app, openVideo, advance } = setup(); openVideo();
  for (const element of [
    { closest: selector => selector.includes('button') ? {} : null },
    { closest: selector => selector.includes('[data-gesture-ignore]') ? {} : null },
  ]) {
    app.startVideoFeedGesture(move(190, 400, element));
    assert.equal(app.videoFeedGesture, null);
  }
  app.startVideoFeedGesture(move(190, 760));
  assert.equal(app.videoFeedGesture, null, 'native control strip');
  app.startVideoFeedGesture(move(190, 400));
  advance(30); const event = move(190, 300); event.cancelable = false;
  app.moveVideoFeedGesture(event);
  assert.equal(event.prevented, undefined);
  assert.equal(app.videoFeedGesture, null);
});

test('the released video offset survives asynchronous preparation and returns on error', async () => {
  const { app, openVideo, advance } = setup(); openVideo();
  let reject;
  app.api = () => new Promise((_resolve, fail) => { reject = fail; });
  app.startVideoFeedGesture(move(190, 400));
  advance(80); app.moveVideoFeedGesture(move(190, 300));
  const offset = app.videoFeedDragY;
  assert.ok(offset < -70 && offset > -100, 'content closely follows the finger');
  advance(20); app.endVideoFeedGesture(release(190, 300));
  assert.equal(app.videoFeedDragY, offset);
  assert.equal(app.videoFeed.busy, true);
  assert.equal(app.videoNote.video.url, 'current.mp4');
  reject(Error('offline')); await flush();
  assert.equal(app.videoFeedDragY, 0);
  assert.equal(app.videoFeed.busy, false);
  assert.match(app.videoFeedMessage, /offline/);
});

test('native controls during a pending switch do not reset the held video offset', async () => {
  const { app, openVideo } = setup(); openVideo();
  await app.stepVideoFeed(1, { fromGesture: true, dragY: -95 });
  app.startVideoFeedGesture(move(190, 760));
  app.moveVideoFeedGesture(move(250, 760));
  app.endVideoFeedGesture(release(250, 760));
  assert.equal(app.videoFeedDragY, -95);
  await app.failPendingVideo(app.videoFeedToken);
  assert.equal(app.videoFeedDragY, 0);
});

test('busy video gestures retain only the latest direction and run after the current transition', async () => {
  const { app, openVideo, runDelay, requests } = setup(); openVideo();
  await app.stepVideoFeed(1);
  await app.stepVideoFeed(1, { fromGesture: true });
  await app.stepVideoFeed(1, { fromGesture: true });
  await app.stepVideoFeed(-1, { fromGesture: true });
  assert.equal(app.videoFeedQueuedDirection, -1);
  assert.equal(requests.length, 1);
  const next = app.videoNotePlayers().find(item => item.key !== app.videoNotePlayerKey());
  const ready = app.videoNotePlayerReady(next, { currentTarget: { readyState: 4 } });
  runDelay(70); await ready;
  assert.equal(requests.length, 1, 'no overlapping player switch');
  app.finishVideoFeedMotion(app.videoFeedMotionToken, next.key);
  await flush();
  assert.equal(requests.length, 2);
  assert.match(requests[1], /\/current$/);
  assert.equal(app.videoFeedQueuedDirection, 0);
});

test('readiness during a second contact preserves it through the video handoff', async () => {
  const { app, openVideo, advance, runDelay, requests } = setup(); openVideo();
  await app.stepVideoFeed(1);
  app.startVideoFeedGesture(move(190, 400));
  advance(50); app.moveVideoFeedGesture(move(190, 360));
  const gesture = app.videoFeedGesture;
  const next = app.videoNotePlayers().find(item => item.key !== app.videoNotePlayerKey());
  const ready = app.videoNotePlayerReady(next, { currentTarget: { readyState: 4 } });
  runDelay(70); await ready;
  assert.equal(app.videoFeedGesture, gesture);
  assert.equal(gesture.playerKey, app.videoNotePlayerKey());
  advance(40); app.moveVideoFeedGesture(move(190, 300));
  app.endVideoFeedGesture(release(190, 300));
  assert.equal(app.videoFeedQueuedDirection, 1);
  app.finishVideoFeedMotion(app.videoFeedMotionToken, next.key);
  await flush();
  assert.equal(requests.length, 2);
  assert.match(requests[1], /\/last$/);
});

async function holdAcrossVideoTransition() {
  const state = setup();
  const { app, openVideo, player, runDelay } = state;
  openVideo(); app.installTouchNavigation();
  player.dataset = { videoKey: app.videoNotePlayerKey() };
  player.closest = selector => selector === 'video' ? player : null;
  await app.stepVideoFeed(1);
  const start = move(190, 400, player);
  state.dispatch('touchstart', start);
  app.startVideoFeedGesture(start);
  const next = app.videoNotePlayers().find(item => item.key !== app.videoNotePlayerKey());
  const ready = app.videoNotePlayerReady(next, { currentTarget: { readyState: 4 } });
  runDelay(70); await ready;
  app.finishVideoFeedMotion(app.videoFeedMotionToken, next.key);
  return state;
}

test('the original touch target stays mounted after its video retires until physical release', async () => {
  const { app, player, advance, dispatch, requests } = await holdAcrossVideoTransition();
  assert.equal(app.videoFeedRetiringTouchHeld, true);
  assert.equal(app.videoFeedRetiring.key, player.dataset.videoKey);
  assert.equal(app.videoNotePlayers().length, 2, 'retain one paused original node, never an unbounded history');
  assert.equal(player.paused, true);
  advance(400);
  const drag = move(190, 300, player);
  dispatch('touchmove', drag); app.moveVideoFeedGesture(drag);
  assert.ok(app.videoFeedDragY < 0);
  const end = release(190, 300);
  dispatch('touchend', end); app.endVideoFeedGesture(end);
  assert.equal(app.videoFeedRetiringTouchHeld, false);
  assert.equal(app.videoFeedTouchContact, null);
  await flush();
  assert.equal(requests.length, 2);
});

test('switching ownership to back keeps the retired target until the same contact ends', async () => {
  const { app, player, advance, dispatch } = await holdAcrossVideoTransition();
  let closed = false; app.closeVideoNote = () => { closed = true; };
  advance(200); dispatch('touchmove', move(300, 402, player));
  assert.equal(app.touchBackGesture.locked, true);
  assert.equal(app.videoFeedGesture, null);
  assert.equal(app.videoFeedRetiringTouchHeld, true, 'cancelling the video recognizer is not finger-up');
  dispatch('touchend', release(300, 402));
  assert.equal(closed, true);
  assert.equal(app.videoFeedRetiringTouchHeld, false);
  assert.equal(app.videoFeedTouchContact, null);
});

test('another finger ending cannot retire the original target and blur releases retained resources', async () => {
  const { app, dispatch } = await holdAcrossVideoTransition();
  app.cancelVideoFeedGesture();
  dispatch('touchend', { touches: [touch(190, 400)], changedTouches: [touch(220, 400, 2)] });
  assert.equal(app.videoFeedRetiringTouchHeld, true);
  dispatch('window:blur', {});
  assert.equal(app.videoFeedRetiringTouchHeld, false);
  assert.equal(app.videoFeedRetiring, null);
  assert.equal(app.videoFeedTouchContact, null);
});

test('closing or changing the touch context clears a queued video direction', async () => {
  for (const reason of ['close', 'cancel', 'new-source']) {
    const { app, openVideo } = setup(); openVideo();
    await app.stepVideoFeed(1);
    await app.stepVideoFeed(-1, { fromGesture: true });
    assert.equal(app.videoFeedQueuedDirection, -1);
    if (reason === 'cancel') app.cancelVideoFeedGesture();
    if (reason === 'new-source') { app.currentView = 'gallery'; app.prepareVideoFeed({ folder_name: 'new' }); }
    if (reason === 'close') { app.syncBodyLock = () => {}; app.closeVideoNote(true); }
    assert.equal(app.videoFeedQueuedDirection, 0, reason);
  }
});

test('gallery navigation works from the center and edge while controls never arm back', () => {
  const { app } = setup();
  app.startTouchBack(move(190, 400));
  assert.equal(app.touchBackGesture.layer, 'open-sidebar');
  app.moveTouchBack(move(290, 402));
  assert.equal(app.touchBackGesture.dragX, 100);
  app.cancelTouchBack();
  app.startTouchBack(move(28, 400));
  assert.ok(app.touchBackGesture);
  app.cancelTouchBack();
  app.detail.open = true;
  app.startTouchBack(move(190, 400, { closest: selector => selector.includes('button:not') ? {} : null }));
  assert.equal(app.touchBackGesture, null);
});

test('deliberate short back flicks work and slow full-distance back gestures have no arbitrary timeout', () => {
  for (const slow of [false, true]) {
    const { app, advance } = setup(); app.detail.open = true;
    let closed = 0; app.closeDetail = () => { closed += 1; };
    app.startTouchBack(move(190, 400));
    advance(slow ? 1800 : 20);
    app.moveTouchBack(move(slow ? 300 : 230, 402));
    advance(10); app.endTouchBack(release(slow ? 300 : 230, 402));
    assert.equal(closed, 1);
  }
});

test('release-only video back uses the same real contact and cannot also switch the feed', () => {
  for (const [dx, elapsed] of [[55, 58], [110, 1800]]) {
    const { app, openVideo, advance, dispatch } = setup(); openVideo(); app.installTouchNavigation();
    let closed = 0, stepped = 0;
    app.closeVideoNote = () => { closed++; };
    app.stepVideoFeed = () => { stepped++; };
    const start = move(190, 400);
    dispatch('touchstart', start); app.startVideoFeedGesture(start);
    advance(elapsed);
    const end = release(190 + dx, 402);
    dispatch('touchend', end); app.endVideoFeedGesture(end);
    dispatch('touchend', end); app.endVideoFeedGesture(end);
    assert.equal(closed, 1);
    assert.equal(stepped, 0);
    assert.equal(end.prevented, true);
    assert.equal(app.touchBackGesture, null);
    assert.equal(app.videoFeedGesture, null);
  }
});

test('release-only video back rejects vertical, ambiguous, cancelled, stale and multi-touch contacts', () => {
  for (const reason of ['vertical', 'diagonal', 'left', 'short', 'slow', 'cancel', 'second-finger',
    'remaining-finger', 'wrong-finger', 'context', 'closed', 'native', 'controls']) {
    const { app, openVideo, advance } = setup(); openVideo();
    let closed = 0; app.closeVideoNote = () => { closed++; };
    const element = reason === 'controls' ? { closest: selector => selector.includes('button:not') ? {} : null } : target();
    app.startTouchBack(move(190, 400, element));
    advance(reason === 'slow' ? 200 : 58);
    const end = release(245, 402);
    if (reason === 'vertical') end.changedTouches = [touch(192, 345)];
    if (reason === 'diagonal') end.changedTouches = [touch(245, 345)];
    if (reason === 'left') end.changedTouches = [touch(135, 402)];
    if (reason === 'short') end.changedTouches = [touch(215, 402)];
    if (reason === 'cancel') app.cancelTouchBack();
    if (reason === 'second-finger') app.startTouchBack({ touches: [touch(190, 400), touch(230, 400, 2)] });
    if (reason === 'remaining-finger') end.touches = [touch(230, 400, 2)];
    if (reason === 'wrong-finger') end.changedTouches = [touch(245, 402, 2)];
    if (reason === 'context') app.videoFeedToken++;
    if (reason === 'closed') app.videoNote.open = false;
    if (reason === 'native') end.cancelable = false;
    app.endTouchBack(end);
    assert.equal(closed, 0, reason);
    assert.equal(app.touchBackGesture, null, reason);
  }
});

test('a synthetic click after a drag is suppressed but an immediate deliberate tap remains usable', () => {
  const { app, dispatch } = setup();
  app.installTouchNavigation();
  app.touchBackClickUntil = 1450;
  const click = () => ({ detail: 1, target: target(),
    preventDefault() { this.prevented = true; }, stopImmediatePropagation() {} });
  const stale = click(); dispatch('click', stale); assert.equal(stale.prevented, true);
  const button = { closest: selector => selector.includes('button') ? {} : null };
  dispatch('touchstart', move(190, 400, button));
  const intentional = click(); dispatch('click', intentional);
  assert.equal(intentional.prevented, undefined);
});

test('an abandoned random pull cannot click through to a media card and a nested scroller is untouched', () => {
  const { app, advance } = setup(); app.randomPullAllowed = () => true;
  const workspace = { closest: selector => selector === '.workspace' ? workspace : null };
  let refreshed = false; app.refreshRandomGallery = () => { refreshed = true; };
  app.startRandomPull(move(190, 300, workspace));
  advance(100); app.moveRandomPull(move(190, 350, workspace));
  const end = release(190, 350); app.endRandomPull(end);
  assert.equal(refreshed, false);
  assert.equal(end.prevented, true);
  assert.ok(app.touchBackClickUntil > 1100);
  const scroller = { ...workspace, scrollHeight: 1000, clientHeight: 300, scrollTop: 0, overflowY: 'auto' };
  app.startRandomPull(move(190, 300, scroller));
  assert.equal(app.randomPullGesture, null);
});

test('random pull uses the tracked finger and refreshes exactly once at a height-aware threshold', () => {
  const { app, context } = setup(); app.randomPullAllowed = () => true;
  context.window.innerHeight = 480;
  const workspace = { closest: selector => selector === '.workspace' ? workspace : null };
  let refreshed = 0; app.refreshRandomGallery = () => { refreshed += 1; };
  app.startRandomPull(move(190, 200, workspace, 7));
  app.moveRandomPull(move(190, 230, workspace, 7));
  app.moveRandomPull(move(290, 295, workspace, 7));
  const end = release(290, 295, 7);
  end.changedTouches.unshift(touch(190, 200, 8));
  app.endRandomPull(end); app.endRandomPull(end);
  assert.equal(refreshed, 1);
});

test('long press cannot target a recycled card or capture the native video controls', () => {
  const { app, dispatch, runDelay, player } = setup(); app.installMediaContextMenu();
  let opened = 0; app.openMediaContextMenu = () => { opened += 1; };
  const card = { isConnected: true, dataset: { mediaMenuFolder: 'original' },
    closest: selector => selector === '[data-media-menu-folder]' ? card : null };
  dispatch('touchstart', move(190, 300, card));
  card.dataset.mediaMenuFolder = 'replacement'; runDelay(550);
  assert.equal(opened, 0);
  const video = { ...card, closest: selector => selector === 'video' ? player
    : selector === '[data-media-menu-folder]' ? card : null };
  dispatch('touchstart', move(190, 760, video));
  dispatch('touchend', release(190, 760));
  assert.equal(opened, 0);
});

test('touch pointer movement cancels a pending long press even without touchmove', () => {
  for (const eventType of ['pointermove', 'pointercancel']) {
    const { app, dispatch, timers } = setup(); app.installMediaContextMenu();
    let opened = 0; app.openMediaContextMenu = () => { opened++; };
    const card = { isConnected: true, dataset: { mediaMenuFolder: 'original' },
      closest: selector => selector === '[data-media-menu-folder]' ? card : null };
    dispatch('touchstart', move(190, 300, card));
    const [timerId, timer] = [...timers].find(([, value]) => value.delay === 550);
    const feed = app.videoFeedGesture = { locked: false };
    const back = app.touchBackGesture = { locked: false };
    dispatch(eventType, { pointerType: 'touch', clientX: 190, clientY: 289,
      preventDefault() { assert.fail('pointer observation must remain passive'); },
      stopPropagation() { assert.fail('pointer observation must not take ownership'); } });
    assert.equal(timers.has(timerId), false, eventType);
    timer.fn();
    assert.equal(opened, 0, 'even an already queued hold callback sees cancellation');
    assert.equal(app.videoFeedGesture, feed);
    assert.equal(app.touchBackGesture, back);
  }
});

test('small touch pointer jitter and unrelated mouse input preserve a valid long press', () => {
  for (const [type, pointerType, x, y] of [['pointermove', 'touch', 196, 308],
    ['pointermove', 'mouse', 300, 100], ['pointercancel', 'mouse', 190, 300]]) {
    const { app, dispatch, runDelay } = setup(); app.installMediaContextMenu();
    let opened = 0; app.openMediaContextMenu = () => { opened++; };
    const card = { isConnected: true, dataset: { mediaMenuFolder: 'original' },
      closest: selector => selector === '[data-media-menu-folder]' ? card : null };
    dispatch('touchstart', move(190, 300, card));
    dispatch(type, { pointerType, clientX: x, clientY: y });
    runDelay(550);
    assert.equal(opened, 1, `${type}/${pointerType}`);
  }
});
