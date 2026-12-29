const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { setup } = require('./gallery_performance.cjs');

test('gallery anchor work is bounded by mounted cards after a long browsing session', () => {
  const { app, counts } = setup(undefined, 100000);
  const anchor = app.captureGalleryAnchor();
  assert.equal(anchor.key, 'item-99896');
  assert.equal(anchor.top, -100);
  assert.equal(counts.selectors, 1);
  assert.equal(counts.keys, 0);
  assert.equal(counts.geometry, 5);
});

test('gallery anchor excludes deleted/disconnected cards and uses a mounted fallback', () => {
  const { app, cards } = setup(undefined, 200);
  cards[0].isConnected = false;
  cards[1].classList.contains = value => value === 'deleted-placeholder-card';
  cards.forEach(card => { card.getBoundingClientRect = () => ({ top: -500, height: 100 }); });
  assert.equal(app.captureGalleryAnchor().key, 'item-94');
  cards.forEach(card => { card.isConnected = false; });
  assert.equal(app.captureGalleryAnchor(), null);
});

test('scrolling a measured window needs no per-card query or second quality observer', () => {
  const { app, observers, counts } = setup(undefined, 100000);
  app.galleryGridColumns = 4;
  app.galleryBlockSize = 12;
  app.galleryRowPitch = 340;
  app.galleryRenderStart = 0;
  app.galleryRenderEnd = 24;
  app.$refs = {galleryPage: { getBoundingClientRect() { return {top:-3400}; } }};
  app.topOverlayLayer = () => null;
  app.shiftGalleryWindowIfNeeded();
  assert.equal(app.galleryRenderStart, 36);
  assert.equal(app.galleryRenderEnd, 60);
  assert.equal(counts.selectors, 0);
  assert.equal(observers.length, 0);
  assert.equal(counts.keys, 0);
});

test('indexed appends preserve first occurrences, placeholders, and existing item identities', () => {
  const { app } = setup(undefined, 0);
  const first = { item_key: 'a', title: 'original' };
  const placeholder = { item_key: 'deleted:a', __deleted_placeholder: true };
  app.gallery.items = [first, { item_key: 'a', title: 'duplicate' }, placeholder];
  assert.equal(app.appendGalleryItems([{ item_key: 'a' }, { item_key: 'b' }, { item_key: 'b' }]), 1);
  assert.deepEqual(Array.from(app.gallery.items, item => item.item_key), ['a', 'deleted:a', 'b']);
  assert.equal(app.gallery.items[0], first);
  assert.equal(app.gallery.items[1], placeholder);
  const items = app.gallery.items;
  app.appendGalleryItems([{ item_key: 'c' }]);
  assert.equal(app.gallery.items, items, 'subsequent appends do not copy the already-loaded history');
});

test('indexed appends rebuild after replacement or an externally changed array length', () => {
  const { app } = setup(undefined, 0);
  app.appendGalleryItems([{ item_key: 'a' }, { item_key: 'b' }]);
  app.gallery.items = app.gallery.items.filter(item => item.item_key !== 'a');
  assert.equal(app.appendGalleryItems([{ item_key: 'a' }]), 1);
  app.gallery.items.push({ item_key: 'external' });
  assert.equal(app.appendGalleryItems([{ item_key: 'external' }, { item_key: 'c' }]), 1);
  assert.deepEqual(Array.from(app.gallery.items, item => item.item_key), ['b', 'a', 'external', 'c']);
});

test('folder navigation and favorites share an index across appends and ignore deleted cards', () => {
  const { app, counts } = setup(undefined, 0);
  app.gallery.items = [
    { folder_name: 'a', item_key: 'a::1' },
    { folder_name: 'a', item_key: 'deleted:a', __deleted_placeholder: true },
    { folder_name: 'b', item_key: 'b::1' },
    { folder_name: 'a', item_key: 'a::2' },
  ];
  assert.equal(app.canShowNextFolder(), false);
  assert.equal(counts.keys, 0, 'a closed detail never builds an index');
  app.detail = { open: true, folder: { folder_name: 'b' } };
  assert.deepEqual(Array.from(app.galleryFolderSequence()), ['a', 'b']);
  assert.equal(app.canShowPreviousFolder(), true);
  assert.equal(app.canShowNextFolder(), false);
  app.appendGalleryItems([{ folder_name: 'c', item_key: 'c::1' }]);
  assert.equal(app.canShowNextFolder(), true);
  app.applyFolderFavorite('a', true);
  assert.deepEqual(app.gallery.items.map(x => !!x.is_favorite), [true, false, false, true, false]);
  assert.equal(counts.keys, 5, 'only the appended card was indexed after initial lookup');
  app.gallery.items = app.gallery.items.slice(2);
  assert.equal(app.currentDetailFolderIndex(), 0);
  assert.equal(app.galleryFolderCard('a').item_key, 'a::2');
});

test('the displayed viewer position stays on the current image until the pending image commits', () => {
  const { app } = setup(undefined, 0);
  app.viewerSequence = Array.from({ length: 10000 }, (_, i) => ({ pair: { item_key: String(i) } }));
  app.viewerIndex = 9998;
  app.viewer = { open: true, ...app.viewerSequence[9998] };
  app.viewerPendingEntry = app.viewerSequence[9999];
  const key = app.viewerEntryKey;
  let lookups = 0;
  app.viewerEntryKey = entry => { lookups++; return key.call(app, entry); };
  assert.equal(app.viewerPositionText(), '9999 / 10000');
  assert.equal(app.currentViewerSequenceIndex(), 9999);
  assert.ok(lookups <= 5, 'checking nearby images never scans from the beginning');
});

test('queued batches recheck deletions and cancel safely when a newer render takes over', () => {
  const { app, timers, drain } = setup(undefined, 0);
  const items = Array.from({ length: 30 }, (_, index) => ({ item_key: `next-${index}`, folder_name: `next-${index}` }));
  app.queueGalleryBatch(items, app.galleryRenderToken);
  assert.equal(app.gallery.items.length, 12);
  app.deletedFolders['next-13'] = true;
  const [id, timer] = timers.entries().next().value;
  timers.delete(id); timer.fn();
  assert.equal(app.gallery.items.some(item => item.folder_name === 'next-13'), false);
  const active = app.gallery.items;
  app.galleryRenderToken++;
  drain();
  assert.equal(app.gallery.items, active);
  assert.equal(app.gallery.items.length, 23);
  assert.equal(app.galleryBatchTimer, null);
  assert.equal(app.galleryBatchQueue.length, 0);
});

test('repeated batches do not re-key the loaded history for every append', () => {
  const { app, counts, drain } = setup(undefined, 10000);
  for (let page = 0; page < 30; page++) {
    app.queueGalleryBatch(Array.from({ length: 36 }, (_, index) => ({ item_key: `new-${page}-${index}` })), app.galleryRenderToken);
    drain();
  }
  assert.equal(app.gallery.items.length, 11080);
  assert.ok(counts.keys <= 11100, `expected one initial index plus new keys, received ${counts.keys}`);
});

test('Alpine observes appended visible items and array counts without replacing existing objects', async () => {
  const state = setup(undefined, 2);
  class Element {}
  let initializing = true;
  const context = vm.createContext({ window: { Element }, Element, console, setTimeout, clearTimeout,
    document: { createElement: () => new Element() },
    MutationObserver: class { observe() {} disconnect() {} takeRecords() { return []; } },
    queueMicrotask(callback) { if (!initializing) queueMicrotask(callback); } });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../app/static/vendor/alpinejs.min.js'), 'utf8'), context);
  initializing = false;
  const Alpine = context.window.Alpine;
  const app = Alpine.reactive(state.app);
  app.galleryBlockSize = 1;
  app.galleryRenderEnd = 3;
  let length, keys, renders = 0;
  const sizeEffect = Alpine.effect(() => { length = app.gallery.items.length; });
  const effect = Alpine.effect(() => {
    renders++;
    keys = app.galleryWindowItems().map(item => item.item_key).join(',');
  });
  try {
    const existing = app.gallery.items[0];
    app.appendGalleryItems([{ item_key: 'new' }]);
    await Promise.resolve();
    assert.equal(length, 3);
    assert.equal(keys, 'item-0,item-1,new');
    assert.equal(app.gallery.items[0], existing);
    const before = renders;
    app.$refs = { galleryPage: {} };
    app.applyGalleryPagePayload({ page_size: 36, items: [{ item_key: 'offscreen' }] }, 2, 'next');
    await Promise.resolve();
    assert.equal(length, 4);
    assert.equal(app.gallery.items[3].__gallery_index, 36);
    assert.equal(renders, before, 'offscreen pagination should not diff the mounted list');
  } finally { Alpine.release(effect); Alpine.release(sizeEffect); }
});

test('a collapsed recent update mounts one row but archives every waiting post', async () => {
  const { app, frames } = setup(undefined, 0);
  const items = Array.from({ length: 1000 }, (_, i) => ({
    folder_name: 'post-' + i, archive_state: i < 999 ? 'archived' : 'waiting',
  }));
  const group = { task_id: 7, items };
  app.recentUpdates = { groups: [group] };
  assert.equal(app.visibleRecentUpdateItems(group).length, 2);
  app.recentUpdateColumns[7] = 4;
  assert.equal(app.visibleRecentUpdateItems(group).length, 4);
  app.expandRecentUpdate(group);
  const state = { batches: 1 }, grid = { isConnected: true };
  app.currentView = 'recent-updates';
  app.advanceRecentBatches(grid, state, group);
  assert.equal(app.visibleRecentUpdateItems(group).length, 12);
  frames.get(1)();
  assert.equal(state.batches, 2);
  assert.equal(app.visibleRecentUpdateItems(group, 2)[0], items[12]);
  app.advanceRecentBatches(grid, state, group);
  app.collapseRecentUpdate(7);
  frames.get(2)();
  assert.equal(state.batches, 2, 'a pending callback cannot add cards after collapse');
  app.advanceRecentBatches(grid, state, group);
  assert.equal(state.batches, 1);
  assert.equal(app.visibleRecentUpdateItems(group).length, 4);
  assert.equal(app.groupArchiveSummary(group).waiting, 1);
  let submission;
  app.api = async (path, options) => { submission = JSON.parse(options.body); };
  app.scheduleArchivePoll = () => {};
  await app.archiveGroup(group);
  assert.deepEqual(submission.folders, ['post-999']);
  assert.equal(app.groupArchiveSummary(group).label, '归档中 999/1000');
  assert.equal(app.groupArchiveSummary(group).canArchive, false);
});

test('recent filters count matching posts before folding and keep detail navigation in that filter', () => {
  const {app} = setup(undefined, 0);
  app.currentView = 'recent-updates';
  const archived = {folder_name:'a', archive_state:'archived'};
  const retry = {folder_name:'b', archive_state:'waiting', archive_error:'interrupted'};
  const active = {folder_name:'c', archive_state:'archiving'};
  app.recentUpdates = {groups:[{task_id:1,items:[archived,retry,active]}, {task_id:2,items:[archived]}]};
  app.recentArchiveFilter = 'waiting';
  const filtered = app.filteredRecentUpdates();
  assert.equal(filtered.total_items, 2);
  assert.equal(filtered.total_groups, 1);
  assert.equal(app.groupArchiveSummary(filtered.groups[0]).label, '归档中 1/3');
  assert.deepEqual(Array.from(app.galleryFolderSequence()), ['b','c']);
  active.archive_state = 'archived';
  assert.equal(app.groupArchiveSummary(app.filteredRecentUpdates().groups[0]).retry, true);
  assert.equal(app.filteredRecentUpdates().total_items, 1);
  app.recentArchiveFilter = 'archived';
  assert.equal(app.filteredRecentUpdates().total_groups, 2);
  assert.equal(app.filteredRecentUpdates().total_items, 3);
  assert.deepEqual(Array.from(app.galleryFolderSequence()), ['a','c']);
  assert.equal(app.recentUpdates.groups[0].items.length, 3);
});

test('subscription date sort computes one key per match and preserves equal-key order', () => {
  const { app, counts } = setup(undefined, 0);
  app.subscriptions = [
    { uid: 'first', uname: 'match', latest_content_ts: 1700000200 },
    { uid: 'second', uname: 'match', latest_content_ts: 1700000300 },
    { uid: 'third', uname: 'match', latest_content_ts: 1700000200 },
    { uid: 'hidden', uname: 'hidden', latest_content_ts: 1700000400 },
  ];
  app.subscriptionOverviewSort = 'recent';
  app.subscriptionSearch = 'match';
  assert.deepEqual(Array.from(app.subscriptionOverviewItems(), item => item.uid), ['second', 'first', 'third']);
  assert.equal(counts.dateParses, 3);
  app.subscriptions[0].latest_content_ts = 1700000500;
  assert.equal(app.subscriptionOverviewItems()[0].uid, 'first', 'in-place edits are reflected without stale derived caches');
});

test('subscription names use the existing locale ordering without mutating source order', () => {
  const { app } = setup(undefined, 0);
  const names = ['张三', 'Alice', '阿西', '中村', 'alice'];
  app.subscriptions = names.map((uname, uid) => ({ uname, uid }));
  app.subscriptionOverviewSort = 'name';
  const expected = [...app.subscriptions].sort((a, b) => a.uname.toLowerCase().localeCompare(b.uname.toLowerCase(), 'zh-Hans-CN'));
  assert.deepEqual(Array.from(app.subscriptionOverviewItems(), item => item.uid), expected.map(item => item.uid));
  assert.deepEqual(app.subscriptions.map(item => item.uname), names);
});
