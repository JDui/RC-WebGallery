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

test('intersection promotion is constant per entry and ignores retired or replaced cards', () => {
  const { app, cards, observers, counts } = setup(undefined, 100000);
  app.observeGalleryCards();
  const current = cards[0], replaced = { ...cards[1] }, disconnected = cards[2];
  disconnected.isConnected = false;
  counts.keys = 0;
  observers[0].callback([current, replaced, disconnected].map(target => ({ target, isIntersecting: true })));
  assert.deepEqual(Object.keys(app.galleryQualityUpdateQueue), [current.getAttribute()]);
  assert.equal(counts.keys, 0, 'no full-history item lookup is needed to promote a known mounted key');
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

test('queued batches recheck deletions and cancel safely when a newer render takes over', () => {
  const { app, timers, drain } = setup(undefined, 0);
  app.observeGalleryCards = () => {};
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
  app.observeGalleryCards = () => {};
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
  app.galleryRenderEnd = 108;
  let length, keys;
  const effect = Alpine.effect(() => {
    length = app.gallery.items.length;
    keys = app.galleryWindowItems().map(item => item.item_key).join(',');
  });
  try {
    const existing = app.gallery.items[0];
    app.appendGalleryItems([{ item_key: 'new' }]);
    await Promise.resolve();
    assert.equal(length, 3);
    assert.equal(keys, 'item-0,item-1,new');
    assert.equal(app.gallery.items[0], existing);
  } finally { Alpine.release(effect); }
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
