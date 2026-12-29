const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function setup() {
  let id = 0;
  const timers = new Map(), storage = new Map();
  const context = vm.createContext({
    Date, Intl, URLSearchParams, AbortController, console,
    localStorage: {
      getItem: key => storage.get(key) || null,
      setItem: (key, value) => storage.set(key, value),
      removeItem: key => storage.delete(key),
      key: index => [...storage.keys()][index],
      get length() { return storage.size; },
    },
    window: { setTimeout: fn => { timers.set(++id, fn); return id; }, clearTimeout: key => timers.delete(key) },
    document: { querySelectorAll: () => [], querySelector: () => null },
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../app/static/app.js'), 'utf8'), context);
  const state = context.galleryApp();
  state.$nextTick = () => {};
  state.galleryCardRectFor = () => null;
  state.notify = () => {};
  state.schedulePostMutationRefresh = () => {};
  state.scheduleIdleWork = fn => { timers.set(++id, fn); return id; };
  state.releaseGalleryMinHeight = state.lockGalleryMinHeight = () => {};
  state.galleryViewMode = state.displayedGalleryViewMode = 'pair';
  const folder = { folder_name: 'post', image_count: 3, asset_count: 3 };
  const pairs = [1, 2, 3].map(pair_index => ({ pair_index, image: { url: `image-${pair_index}` } }));
  state.detail = { open: true, folder, pairs, videos: [] };
  state.gallery = { items: pairs.map(pair => ({ ...pair, folder_name: 'post', item_key: `post::${pair.pair_index}` })), total: 3, page: 1, page_size: 24 };
  state.cacheDetailPayload('post', state.detail);
  return { state, timers, storage, context };
}

const liveKeys = state => Array.from(state.gallery.items.filter(item => !item.__deleted_placeholder), item => item.item_key);

test('deleting an expanded random cover holds four photos in front and uses only the original cover on the back', async () => {
  const {state, context} = setup();
  state.galleryViewMode = state.displayedGalleryViewMode = 'folder';
  state.settings.wide_single_cover = true;
  state.settings.random_cover_enabled = true;
  const photos = ['a', 'b', 'c', 'd'].map(small_thumb_url => ({small_thumb_url}));
  const item = {folder_name: 'album', random_cover: photos[2], preview_tiles: photos};
  state.gallery.items = [item];
  const collage = {
    dataset: {coverHover:'open'},
    querySelector: () => ({currentSrc:'decoded-c'}),
  };
  const host = {dataset:{motionFolder:'album'}, querySelector: selector => selector === '.photo-collage' ? collage : null};
  state.api = () => new Promise(() => {});
  state.askTrashFolder('album');
  await state.trashFolderCard('album', item, host);
  const held = state.galleryCoverData(item, collage);
  assert.equal(held.hold, true);
  assert.deepEqual(Array.from(held.tiles, tile => tile.url), ['c', 'a', 'b', 'd']);
  const layers = [];
  context.document.createElement = () => ({style:{}});
  const face = {parentElement:host, querySelector: () => ({style:{}, append: node => layers.push(node)})};
  item.random_cover = photos[0];
  state.mountTrashFace(face, state.stagedTrash.get('album'), item);
  assert.deepEqual(layers.map(node => node.style.backgroundImage), ['url("decoded-c")']);
  assert.equal(state.showCardTrashConfirm('album'), true);
  state.expireTrashCard(state.stagedTrash.get('album'));
  assert.equal(state.galleryCoverData(item, collage).tiles.length, 0);
  assert.equal(state.showCardTrashConfirm('album'), false);
});

test('whole cards retain their positions, deadline ends undo and only a receipt changes the status', async () => {
  const {state, storage, timers} = setup();
  state.galleryViewMode = state.displayedGalleryViewMode = 'folder';
  state.immichCache = {linked: true};
  const items = ['a', 'b', 'c'].map(folder_name => ({
    folder_name, item_key: folder_name, top_dynamic_id: 'post', source_dynamic_id: folder_name,
  }));
  state.gallery.items = items;
  const writes = [];
  state.api = async (url, options) => {
    if (url.endsWith('/deletions/status')) {
      return {pending: [], jobs: [{job_id: 2, state: 'success', ok: true, queued: false}]};
    }
    writes.push([url, options.keepalive, JSON.parse(options.body)]);
    if (url.endsWith('/undo')) return {state: 'cancelled', job_id: 1, queued: false};
    return {queued: true, state: 'queued', job_id: writes.length, undo_remaining_ms: 10000};
  };
  for (const item of items.slice(0, 2)) {
    state.askTrashFolder(item.folder_name);
    await state.trashFolderCard(item.folder_name, item);
  }
  assert.equal(state.gallery.items, items);
  assert.equal(state.deletedGalleryTimer, null);
  assert.deepEqual(Array.from(state.galleryFolderSequence()), ['c']);
  assert.equal(writes.length, 2);
  assert.ok(writes.every(([,keepalive,body]) => keepalive && body.undoable && body.linked));
  assert.deepEqual(writes[1][2].expected_post, ['post', 'b']);
  await state.undoCardTrash('a');
  assert.equal(writes[2][0], '/api/gallery/deletions/undo');
  assert.equal(writes[2][2].request_id, writes[0][2].request_id);
  assert.deepEqual(Array.from(state.galleryFolderSequence()), ['a', 'c']);
  assert.equal(state.gallery.items[0], items[0]);
  assert.equal(storage.size, 0);
  const card = state.stagedTrash.get('b');
  assert.equal(card.expired, false);
  timers.get(card.timer)();
  assert.equal(card.expired, true);
  assert.equal(card.done, false);
  await state.undoCardTrash('b');
  await state.pollDeletions();
  await tick();
  assert.equal(card.done, true);
  assert.equal(state.gallery.items, items);
  state.switchMediaList(() => {}, false);
  assert.equal(state.stagedTrash.get('b'), card);
  state.switchMediaList(() => {});
  assert.equal(writes.length, 3, 'navigation never accelerates or resubmits a delete');
  assert.deepEqual(liveKeys(state), ['a', 'c']);
  assert.equal(state.stagedTrash.size, 0);
});

test('undo supersedes an unacknowledged delivery and a late response cannot hide the restored card', async () => {
  const {state, storage} = setup();
  const first = deferred(), undo = deferred();
  state.api = url => url.endsWith('/undo') ? undo.promise : first.promise;
  state.stageCardTrash('post', false);
  const restoring = state.undoCardTrash('post');
  assert.equal(storage.size, 1);
  assert.equal(JSON.parse([...storage.values()][0]).undo, true);
  undo.resolve({job_id: 1, state: 'cancelled'});
  await restoring;
  first.resolve({job_id: 1, state: 'queued', queued: true});
  await tick();
  assert.equal(state.pendingDeletions.length, 0);
  assert.equal(state.stagedTrash.size, 0);
  assert.equal(storage.size, 0);
  assert.equal(state.isGalleryItemDeleted({folder_name:'post'}), false);
});

test('an earlier status read cannot replace an undo with a stale pending job', async () => {
  const {state} = setup();
  const read = deferred();
  state.api = async url => {
    if (url.endsWith('/status')) return read.promise;
    if (url.endsWith('/undo')) return {job_id: 8, state: 'cancelled'};
    return {job_id: 8, queued: true, state: 'queued', undo_remaining_ms: 10000};
  };
  state.stageCardTrash('post', false);
  await tick();
  const pending = state.pendingDeletions;
  const poll = state.pollDeletions();
  await state.undoCardTrash('post');
  read.resolve({pending, jobs: [{job_id: 8, queued: true, state: 'queued'}]});
  await poll;
  assert.equal(state.pendingDeletions.length, 0);
  assert.equal(state.isGalleryItemDeleted({folder_name: 'post'}), false);
});

test('interface settings share the saved server values and keep explicit false and zero', async () => {
  const {state, context, storage} = setup();
  storage.set('gallery_performance_mode', 'low');
  storage.set('livephoto_hover_preview', '1');
  storage.set('video_hover_preview', '1');
  assert.equal(context.galleryApp().performanceMode, 'low');
  state.settingsBaseline = state.settingsFingerprint();
  state.settings.video_hover_preview = false;
  assert.ok(state.settingsDirty());
  Object.assign(state.settings, {app_title:'GalleryRC', gallery_performance_mode:'full',
    video_default_loop:false, video_default_volume:0, gallery_default_random:true,
    livephoto_hover_preview:false, wide_single_cover:true, random_cover_enabled:false, hover_multi_cover:true});
  let saved;
  state.api = async (url, options) => {
    assert.equal(url, '/api/settings');
    assert.equal(options.method, 'PUT');
    return saved = JSON.parse(options.body);
  };
  state.loadSettings = state.refreshMeta = async () => {};
  await state.saveSettings();
  assert.equal(state.settingsError, '');
  const reopened = context.galleryApp(saved);
  assert.equal(reopened.performanceMode, 'full');
  assert.equal(reopened.hoverPreviewEnabled, false);
  assert.equal(reopened.videoHoverPreviewEnabled, false);
  for (const key of ['app_title', 'gallery_default_random', 'video_default_loop', 'wide_single_cover',
    'random_cover_enabled', 'hover_multi_cover', 'video_default_volume']) {
    assert.equal(reopened.settings[key], state.settings[key]);
  }
});

test('a linked delete and late health read do not reset the next open post or gallery page', async () => {
  const { state } = setup();
  const old = {enabled:true, linked:true, trash_revision:'a'};
  state.immichCache = {...old};
  state.currentView = 'gallery';
  state.gallery.page = 6;
  let resets = 0;
  state.refreshGallery = async () => { resets++; };
  state.cancelThumbnailRebuild = () => {};
  const request = deferred();
  state.api = () => request.promise;
  const poll = state.refreshStatusNow();
  const write = deferred();
  const pending = state.runFolderMutation('other', () => write.promise);
  state.applyImmichStatus({...old, trash_revision:'b'});
  write.resolve({linked:true, previous_trash_revision:'a', trash_revision:'b', trash_count:5});
  await pending;
  request.resolve({immich_cache:old});
  await poll;
  assert.equal(state.immichCache.trash_revision, 'b');
  assert.equal(state.immichCache.trash_count, 5);
  state.applyImmichStatus({...old, trash_revision:'b'});
  assert.equal(resets, 0);
  assert.equal(state.gallery.page, 6);
  assert.ok(state.detailCache.post);
  await state.runFolderMutation('other', async () => ({previous_trash_revision:'external', trash_revision:'c'}));
  state.applyImmichStatus({...old, trash_revision:'c'});
  assert.equal(resets, 1);
});

test('collapse waits for unlock and anchors to the surviving card even without animation', () => {
  const { state, timers, context } = setup();
  state.currentView = 'gallery';
  state.bodyLockTop = 820;
  state.removePairFromGallery('post', 1, {placeholder:true});
  timers.get(state.deletedGalleryTimer)();
  assert.ok(state.gallery.items[0].__deleted_placeholder);
  const classList = {add(){}, remove(){}, toggle(){}};
  context.document.documentElement = {classList, style:{}};
  context.document.body = {classList, style:{}};
  context.window.scrollTo = (_, y) => { context.window.scrollY = y; };
  state.detail.open = false;
  state.syncBodyLock();
  assert.equal(context.window.scrollY, 820);
  assert.ok(timers.has(state.deletedGalleryTimer));
  const card = {isConnected:true, classList:{contains:()=>false}, getAttribute:()=> 'post::2',
    getBoundingClientRect:()=>({top:state.gallery.items.length === 3 ? 20 : -180, height:260})};
  context.document.querySelectorAll = () => [card];
  context.document.querySelector = () => card;
  const moves = [];
  Object.assign(context.window, {innerHeight:800, scrollY:820, scrollBy:move=>moves.push(move.top)});
  state.resolvedPerformanceMode = 'low';
  state.observeGalleryCards = () => {};
  state.$nextTick = callback => callback();
  timers.get(state.deletedGalleryTimer)();
  assert.deepEqual(moves, [-200]);
  assert.deepEqual(liveKeys(state), ['post::2','post::3']);
});

test('linked pair deletion updates only the affected folder cover and count', async () => {
  const {state} = setup();
  state.galleryViewMode = state.displayedGalleryViewMode = 'folder';
  state.immichCache = {enabled:true, linked:true, trash_revision:'a'};
  state.detail.pairs.forEach(pair => { pair.image.pair_index = pair.pair_index; });
  state.cacheDetailPayload('post', state.detail);
  const other = {folder_name:'other'};
  const first = state.detail.pairs[0].image;
  const card = {...state.detail.folder, preview_tiles:[first], random_cover:first};
  state.gallery.items = [other, card];
  state.api = async () => ({linked:true, previous_trash_revision:'a', trash_revision:'b', trash_count:1});
  state.askDeletePair('post', 1);
  await state.confirmDeletePair('post', 1);
  assert.equal(state.gallery.items[0], other);
  assert.equal(card.image_count, 2);
  assert.equal(card.random_cover, null);
  assert.deepEqual(Array.from(card.preview_tiles, tile => tile.pair_index), [2,3]);
});
const pairKeys = state => Array.from(state.detail.pairs, pair => pair.pair_index);
const tick = () => new Promise(resolve => setImmediate(resolve));

test('detail confirmation binding enables idle pairs and disables only their pending deletion', async () => {
  // Keep Alpine's evaluator and boolean-attribute handling intact; only DOM
  // attribute storage is stubbed so this regression needs no browser process.
  class Element {
    constructor() { this.attributes = new Map(); this.tagName = 'BUTTON'; }
    getAttribute(name) { return this.attributes.get(name) ?? null; }
    setAttribute(name, value) { this.attributes.set(name, String(value)); }
    removeAttribute(name) { this.attributes.delete(name); }
    hasAttribute(name) { return this.attributes.has(name); }
  }
  let initializing = true;
  const context = vm.createContext({
    window: { Element }, Element,
    document: { createElement: () => new Element() },
    MutationObserver: class { observe() {} disconnect() {} takeRecords() { return []; } },
    // Skip automatic document startup, then preserve reactive effect scheduling.
    queueMicrotask(callback) { if (!initializing) queueMicrotask(callback); },
    setTimeout, clearTimeout, console,
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../app/static/vendor/alpinejs.min.js'), 'utf8'), context);
  initializing = false;
  const Alpine = context.window.Alpine;
  const { state } = setup();
  const scope = Alpine.reactive({ ...state, pair: state.detail.pairs[0] });
  const html = fs.readFileSync(path.join(__dirname, '../app/templates/index.html'), 'utf8');
  const markup = html.match(/<button\b[^>]*@click="confirmDeletePair\([^\"]*\)"[^>]*>/)?.[0];
  const expression = markup?.match(/:disabled="([^\"]+)"/)?.[1];
  assert.ok(expression, 'detail confirmation must expose its disabled binding');
  const button = new Element();
  Alpine.addScopeToNode(button, scope);
  const dispose = Alpine.bind(button, { ':disabled': expression });
  try {
    assert.equal(button.hasAttribute('disabled'), false, 'idle confirmation is clickable');
    const key = scope.pairDeleteKey('post', 1);
    scope.pairDeletingKeys[key] = true;
    await tick();
    assert.equal(button.hasAttribute('disabled'), true, 'matching deletion blocks repeated clicks');
    delete scope.pairDeletingKeys[key];
    await tick();
    assert.equal(button.hasAttribute('disabled'), false, 'cleared deletion enables confirmation again');
    scope.pairDeletingKeys[scope.pairDeleteKey('post', 2)] = true;
    await tick();
    assert.equal(button.hasAttribute('disabled'), false, 'another pair can be confirmed independently');
  } finally {
    dispose();
  }
});

test('rapid pair deletes send both clicks immediately and roll back only the failed image', async () => {
  const { state } = setup();
  const first = deferred(), second = deferred(), calls = [];
  state.api = url => { calls.push(url); return calls.length === 1 ? first.promise : second.promise; };
  state.askDeletePair('post', 1);
  const a = state.confirmDeletePair('post', 1);
  state.askDeletePair('post', 2);
  const b = state.confirmDeletePair('post', 2);
  assert.deepEqual(pairKeys(state), [3]);
  assert.deepEqual(liveKeys(state), ['post::3']);
  await tick();
  assert.equal(calls.length, 2);
  first.reject(new Error('first write failed'));
  await a;
  await tick();
  assert.equal(calls.length, 2);
  second.resolve({ ok: true });
  await b;
  assert.deepEqual(pairKeys(state), [1, 3]);
  assert.deepEqual(liveKeys(state), ['post::1', 'post::3']);
  assert.equal(state.detail.folder.image_count, 2);
  assert.equal(Object.keys(state.pairDeletingKeys).length, 0);
});

test('out-of-order post failure preserves later successful deletion and untouched image objects', async () => {
  const { state } = setup();
  state.detail = { open: false, folder: null, pairs: [] };
  const items = ['a', 'b', 'c'].map(folder_name => ({ folder_name, item_key: folder_name }));
  state.gallery.items = items;
  const first = deferred(), second = deferred();
  state.api = url => url.includes('/a/') ? first.promise : second.promise;
  state.askTrashFolder('a'); const a = state.trashFolderCard('a');
  state.askTrashFolder('b'); const b = state.trashFolderCard('b');
  await tick();
  second.resolve({ ok: true }); await b;
  first.reject(new Error('failed')); await a;
  assert.deepEqual(liveKeys(state), ['a', 'c']);
  assert.equal(state.gallery.total, 2);
  assert.equal(state.gallery.items.find(item => item.folder_name === 'c'), items[2]);
});

test('late failure never overwrites a newly opened detail or gallery', async () => {
  const { state } = setup();
  const response = deferred(); state.api = () => response.promise;
  state.askDeletePair('post', 1); const deletion = state.confirmDeletePair('post', 1);
  const other = { open: true, folder: { folder_name: 'other' }, pairs: [] };
  state.detail = other;
  state.galleryRequestId += 1;
  state.gallery.items = [{ folder_name: 'other', item_key: 'other' }];
  response.reject(new Error('failed')); await deletion;
  assert.equal(state.detail, other);
  assert.deepEqual(liveKeys(state), ['other']);
});

test('late gallery responses and idle cache writes cannot resurrect deleted content', async () => {
  const { state, timers, storage } = setup();
  const response = deferred(); state.api = () => response.promise;
  const payload = { items: [...state.gallery.items], total: 3, page_size: 24 };
  state.writeLocalGalleryCache('gallery-page:test', payload);
  const idleWrite = [...timers.values()][0];
  const refresh = state.refreshGallery(false);
  state.beginGalleryDeletion('post', 1);
  state.removePairFromGallery('post', 1);
  idleWrite();
  assert.equal(storage.has('gallery-page:test'), false);
  response.resolve(payload); await refresh;
  assert.deepEqual(liveKeys(state), ['post::2', 'post::3']);
  assert.equal(state.galleryFetching, false);
  state.applyGalleryPagePayload(payload, 1, 'replace');
  assert.deepEqual(liveKeys(state), ['post::2', 'post::3']);
});

test('queued rendering and detail cache reads filter deleted targets', () => {
  const { state } = setup();
  const original = { ...state.detail, pairs: [...state.detail.pairs] };
  const items = [...state.gallery.items];
  state.beginGalleryDeletion('post', 1);
  state.gallery.items = [];
  state.queueGalleryBatch(items, state.galleryRenderToken);
  assert.deepEqual(liveKeys(state), ['post::2', 'post::3']);
  state.cacheDetailPayload('post', original);
  assert.deepEqual(Array.from(state.cachedDetail('post').pairs, pair => pair.pair_index), [2, 3]);
});

test('task polling keeps the deletion session intact instead of reloading thumbnails', async () => {
  const { state } = setup();
  state.beginGalleryDeletion('post', 1);
  state.lastTaskId = 1;
  state.api = async () => ({ status: { running: false, last_run: { id: 2 } } });
  state.refreshGallery = () => { throw new Error('must not replace current gallery'); };
  for (const method of ['refreshMeta', 'loadSubscriptions']) state[method] = async () => {};
  state.isSitePanelActive = () => false;
  await state.refreshStatus();
  assert.equal(state.lastTaskId, 2);
});

test('placeholder collapse waits until the next delete confirmation has ended', () => {
  const { state, timers } = setup();
  state.beginGalleryDeletion('post', 1);
  state.removePairFromGallery('post', 1, { placeholder: true });
  state.askDeletePair('post', 2);
  timers.get(state.deletedGalleryTimer)();
  assert.ok(state.gallery.items.some(item => item.__deleted_placeholder));
  state.cancelDeleteViewerPair();
  state.animateGalleryReflow = update => update();
  timers.get(state.deletedGalleryTimer)();
  assert.equal(state.gallery.items.some(item => item.__deleted_placeholder), false);
});

test('explicit navigation still finishes when an earlier deletion completes during its request', async () => {
  const { state } = setup();
  state.beginGalleryDeletion('post', 1);
  const response = deferred(); state.api = () => response.promise;
  const refresh = state.refreshGallery(true);
  state.clearLocalGalleryCaches(); // The delete request completes after navigation started.
  response.resolve({ items: [{ item_key: 'other', folder_name: 'other' }], total: 1 });
  await refresh;
  assert.deepEqual(liveKeys(state), ['other']);
  assert.equal(state.galleryFetching, false);
});


test('unsubscribing with linked trash requires confirmation and submits a delete task', async () => {
  const { state } = setup();
  const uid = '31968078';
  state.immichCache = { enabled: true, linked: true };
  state.subscriptions = [{ uid, uname: '测试 UP' }];
  state.selectedSubscriptionUids = [uid];
  state.applyQueuedTaskFeedback = () => {};
  const requests = [];
  state.api = async (url, { method }) => {
    requests.push([url, method]);
    return { ok: true, queued: true };
  };

  state.askSubscriptionDelete(uid);
  await state.confirmSubscriptionDelete(uid);
  assert.deepEqual(requests, []);
  state.immichCache.linked = false;
  state.askSubscriptionDelete(uid);
  await state.confirmSubscriptionDelete(uid);
  assert.deepEqual(requests, [], 'a changed link mode requires fresh confirmation');
  state.immichCache.linked = true;
  state.askSubscriptionDelete(uid);
  state.askSubscriptionDelete(uid);
  await state.confirmSubscriptionDelete(uid);

  assert.deepEqual(requests, [[`/api/subscriptions/${uid}?linked=true`, 'DELETE']]);
  assert.equal(state.subscriptions[0].uid, uid);
  assert.equal(state.selectedSubscriptionUids[0], uid);
});

test('linked deletes submit across posts without waiting and keep the confirmed recycle mode', async () => {
  const {state} = setup();
  state.immichCache = {linked:true};
  let finish;
  const events = [];
  const first = state.runFolderMutation('a', () => new Promise(resolve => {finish = resolve;}));
  const second = state.runFolderMutation('b', linked => events.push(linked));
  state.immichCache.linked = false;
  await Promise.resolve(); await Promise.resolve();
  assert.deepEqual(events, [true]);
  finish();
  await Promise.all([first, second]);
  assert.deepEqual(events, [true]);
});

test('all clicks are posted immediately with keepalive, one poll reconciles independent receipts', async () => {
  const {state, storage} = setup();
  const writes = [];
  state.api = async (url, options) => {
    if (url.endsWith('/deletions/status')) {
      assert.deepEqual(JSON.parse(options.body).ids, [10, 11]);
      return {pending: [], jobs: [
        {job_id: 10, state: 'success', ok: true},
        {job_id: 11, state: 'failed', message: 'changed'},
      ]};
    }
    writes.push({url, options});
    return {queued: true, job_id: writes.length + 9};
  };
  const a = state.submitDeletion('a', null, true);
  const b = state.submitDeletion('b', 2, true);
  assert.equal(writes.length, 2);
  assert.ok(writes.every(w => w.options.keepalive && JSON.parse(w.options.body).linked));
  assert.equal(new Set(writes.map(w => JSON.parse(w.options.body).request_id)).size, 2);
  assert.equal(storage.size, 2);
  await tick();
  assert.equal(storage.size, 0);
  const completed = Promise.allSettled([a, b]);
  await state.pollDeletions();
  const results = await completed;
  assert.equal(results[0].value.ok, true);
  assert.equal(results[1].reason.message, 'changed');
  assert.equal(writes.length, 2);
});

test('a new page resends only unacknowledged commands under the original request ID', async () => {
  const page = setup();
  const sent = [];
  page.state.api = (url, options) => { sent.push(options); return new Promise(() => {}); };
  page.state.submitDeletion('lost', 1, true);
  const next = setup();
  for (const [key, value] of page.storage) next.storage.set(key, value);
  next.state.api = async (url, options) => { sent.push(options); return {ok:true, state:'success'}; };
  next.state.resumeDeletionDeliveries();
  await tick();
  assert.equal(sent.length, 2);
  assert.equal(sent[0].body, sent[1].body);
  assert.equal(next.storage.size, 0);
  next.state.resumeDeletionDeliveries();
  assert.equal(sent.length, 2);
});
