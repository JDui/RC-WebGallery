const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function fixture() {
  let timerId = 0;
  const timers = new Map();
  const document = { hidden: false, querySelector: () => null, querySelectorAll: () => [],
    documentElement: { dataset: {} } };
  const window = { innerWidth: 390, innerHeight: 844,
    setTimeout(fn, delay) { timers.set(++timerId, { fn, delay }); return timerId; },
    clearTimeout(id) { timers.delete(id); }, matchMedia: () => ({ matches: false }) };
  const context = vm.createContext({ window, document, Date, Intl, URLSearchParams, AbortController, console,
    localStorage: { getItem: () => null, setItem() {} } });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../app/static/app.js'), 'utf8'), context);
  const app = context.galleryApp();
  app.$nextTick = fn => Promise.resolve(fn?.());
  app.syncBodyLock = () => {};
  app.prepareLayerExit = () => 1;
  app.finishGalleryLayer = (_layer, _generation, finish) => { finish(); return true; };
  app.cachedDetail = () => null;
  app.cacheDetailPayload = () => {};
  app.notify = () => {};
  return { app, timers, document, window };
}

function sequence(length) {
  return Array.from({ length }, (_, index) => ({ folder: { folder_name: 'post' },
    pair: { item_key: `post::${index}`, pair_index: index, image: { url: `image-${index}` } } }));
}

test('large viewer sequences do not scan the library during sustained pointer movement', () => {
  const { app } = fixture();
  app.viewerSequence = sequence(20000);
  app.viewerIndex = 19998;
  app.viewer = { open: true, ...app.viewerSequence[app.viewerIndex] };
  const key = app.viewerEntryKey.bind(app);
  let reads = 0;
  app.viewerEntryKey = entry => { reads++; return key(entry); };
  app.viewerGesture = { pointers: { 1: { x: 190, y: 500 } }, active: true,
    startX: 190, startY: 500, startOffsetX: 0, startOffsetY: 0, samples: [],
    isPinch: false, moved: false, dismissAxis: '' };
  for (let index = 0; index < 1200; index++) {
    app.viewerPointerMove({ pointerId: 1, clientX: 190, clientY: 450 - (index % 80) });
    app.viewerNeighbor(-1); app.viewerNeighbor(1);
  }
  assert.equal(app.viewerIndex, 19998);
  assert.ok(app.viewerOffsetY < 0);
  assert.ok(reads <= 3603, `expected bounded lookup work, inspected ${reads} entries`);
  assert.equal(app.viewerGesture.samples.length <= 12, true);
});

test('viewer cursors validate pending entries, in-place deletion and replaced sequences', () => {
  const { app } = fixture();
  app.viewerSequence = sequence(10000);
  app.viewerIndex = 5000;
  app.viewer = { open: true, ...app.viewerSequence[5000] };
  assert.equal(app.currentViewerSequenceIndex(), 5000);
  app.viewerPendingEntry = app.viewerSequence[5001];
  assert.equal(app.currentViewerSequenceIndex(), 5001);
  app.viewerSequence.splice(0, 20);
  assert.equal(app.currentViewerSequenceIndex(), 4981);
  app.viewerSequence.push(...sequence(3));
  assert.equal(app.currentViewerSequenceIndex(), 4981);
  app.viewerPendingEntry = null;
  assert.equal(app.currentViewerSequenceIndex(), 4980);
  app.viewerSequence = app.viewerSequence.slice().reverse();
  assert.equal(app.currentViewerSequenceIndex(), app.viewerSequence.length - 1 - 4980);
  app.viewerSequence = [];
  assert.equal(app.currentViewerSequenceIndex(), -1);
});

function openFeed(app) {
  const items = ['before', 'current', 'after'].map(folder_name => ({ folder_name, video_count: 1 }));
  app.videoNote = { open: true, loading: false, folder: items[1], video: { url: 'current.mp4' }, error: '' };
  app.videoFeed = { active: true, items, index: 1, page: 1, totalPages: 1, busy: false };
  return items;
}

test('repeated video open, swipe and close aborts every abandoned read and releases busy state', async () => {
  const { app, timers } = fixture();
  let active = 0, aborted = 0;
  app.api = (_url, { signal }) => new Promise((_resolve, reject) => {
    active++;
    signal.addEventListener('abort', () => {
      active--; aborted++;
      reject(Object.assign(new Error('cancelled'), { name: 'AbortError' }));
    }, { once: true });
  });
  for (let index = 0; index < 100; index++) {
    openFeed(app);
    const request = app.stepVideoFeed(1);
    assert.equal(active, 1);
    app.videoFeedQueuedDirection = -1;
    app.closeVideoNote(true);
    await request;
    assert.equal(active, 0);
    assert.equal(app.videoFeed.busy, false);
    assert.equal(app.videoFeedPending, null);
    assert.equal(app.videoFeedQueuedDirection, 0);
    assert.equal(app.videoNote.open, false);
  }
  assert.equal(aborted, 100);
  assert.equal(timers.size, 0);
});

test('preparing another video feed aborts its old read and ignores a late successful response', async () => {
  const { app } = fixture();
  openFeed(app);
  let resolve, signal;
  app.api = (_url, options) => {
    signal = options.signal;
    return new Promise(done => { resolve = done; });
  };
  const request = app.stepVideoFeed(1);
  app.prepareVideoFeed({ folder_name: 'replacement', video_count: 1 });
  assert.equal(signal.aborted, true);
  resolve({ folder: { folder_name: 'after' }, videos: [{ url: 'after.mp4' }] });
  await request;
  assert.equal(app.videoFeedPending, null);
  assert.equal(app.videoFeed.items[app.videoFeed.index].folder_name, 'replacement');
  assert.equal(app.videoFeed.busy, false);
});

test('closing an initially loading video aborts its detail read without cancelling a later photo detail', async () => {
  const { app, timers } = fixture();
  for (const method of ['rememberFolderMotionOrigin', 'enterGalleryLayer', 'pauseCurrentViewerMedia',
    'cancelDeleteViewerPair', 'setInteracting', 'scrollDetailTop', 'resetDetailWindow']) app[method] = () => {};
  app.prepareLayerEntrance = () => 0;
  const requests = [];
  app.api = (_url, { signal }) => new Promise((resolve, reject) => {
    requests.push({ signal, resolve, reject });
    signal.addEventListener('abort', () => reject(Object.assign(new Error('cancelled'), { name: 'AbortError' })), { once: true });
  });
  const video = app.openFolder('loading-video', { folder_name: 'loading-video', video_count: 1 });
  assert.equal(app.videoNote.loading, true);
  app.closeVideoNote(true);
  assert.equal(requests[0].signal.aborted, true);
  await video;
  assert.equal(timers.size, 0);
  const photo = app.openFolder('loading-photo', { folder_name: 'loading-photo', image_count: 1, preview_tiles: [] });
  assert.equal(app.detailLoading, true);
  app.closeVideoNote(true);
  assert.equal(requests[1].signal.aborted, false, 'the closed video cannot own a new photo detail request');
  requests[1].reject(new Error('offline'));
  await photo;
  assert.equal(timers.size, 0);
});
