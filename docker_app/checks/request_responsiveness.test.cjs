const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function setup() {
  let next = 0;
  const timers = new Map(), storage = new Map(), notices = [];
  const window = {
    setTimeout(callback, delay) { const id = next++; timers.set(id, { callback, delay }); return id; },
    clearTimeout(id) { timers.delete(id); }, cancelAnimationFrame() {},
    matchMedia: () => ({ matches: false }), innerWidth: 390, innerHeight: 844,
  };
  const document = { hidden: false, documentElement: { dataset: {}, classList: { add() {}, remove() {} } },
    querySelector: () => null, querySelectorAll: () => [] };
  const context = vm.createContext({ window, document, Date, Intl, URLSearchParams, AbortController, console,
    localStorage: { getItem: key => storage.get(key) || null, setItem: (key, value) => storage.set(key, value),
      removeItem: key => storage.delete(key), key: i => [...storage.keys()][i], get length() { return storage.size; } } });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../app/static/app.js'), 'utf8'), context);
  const app = context.galleryApp();
  app.$nextTick = () => {};
  app.notify = (...args) => notices.push(args);
  app.lockGalleryMinHeight = app.releaseGalleryMinHeight = () => {};
  app.observeGalleryCards = app.observeGalleryLoadSentinel = () => {};
  const reads = [];
  app.api = (url, options = {}) => new Promise((resolve, reject) => reads.push({ url, options, resolve, reject }));
  return { app, reads, timers, notices, window, context };
}

const recent = name => ({ groups: [{ task_id: name, items: [{ folder_name: name }] }], total_groups: 1, total_items: 1 });
const tick = () => new Promise(resolve => setImmediate(resolve));

test('changing recent-update sources starts the latest read without waiting for a stalled source', async () => {
  const { app, reads } = setup();
  app.currentView = 'recent-updates';
  const stale = app.refreshRecentUpdates();
  app.sourceKind = 'site';
  const current = app.refreshRecentUpdates();
  assert.equal(reads.length, 2, 'latest source must have its own request before the old request finishes');
  assert.equal(reads[0].options.signal.aborted, true);
  assert.match(reads[1].url, /source_kind=site/);
  reads[1].resolve(recent('site'));
  await current;
  assert.equal(app.recentUpdates.groups[0].items[0].folder_name, 'site');
  reads[0].resolve(recent('obsolete'));
  await stale;
  assert.equal(app.recentUpdates.groups[0].items[0].folder_name, 'site');
  assert.equal(app.recentUpdatesLoading, false);
  assert.equal(app.recentUpdatesPendingRefresh, false);
});

test('a burst of same-source refreshes retains only one fresh reread and remains recoverable on failure', async () => {
  const { app, reads, notices } = setup();
  const first = app.refreshRecentUpdates();
  for (let index = 0; index < 200; index++) await app.refreshRecentUpdates();
  assert.equal(reads.length, 1);
  reads[0].resolve(recent('first'));
  await first;
  assert.equal(reads.length, 2);
  reads[1].reject(new Error('offline'));
  await tick();
  assert.equal(app.recentUpdatesLoading, false);
  assert.equal(app.recentUpdatesPendingRefresh, false);
  assert.equal(notices.length, 1);
  assert.equal(app.recentUpdates.groups[0].items[0].folder_name, 'first');
  const retry = app.refreshRecentUpdates();
  reads[2].resolve(recent('recovered'));
  await retry;
  assert.equal(app.recentUpdates.groups[0].items[0].folder_name, 'recovered');
});

test('leaving a recent-update page cancels its read and queued followup without a late write', async () => {
  const { app, reads } = setup();
  app.currentView = 'recent-updates';
  const first = app.refreshRecentUpdates();
  await app.refreshRecentUpdates();
  app.currentView = 'settings';
  app.cancelInactiveViewReads();
  assert.equal(reads[0].options.signal.aborted, true);
  assert.equal(app.recentUpdatesLoading, false);
  reads[0].resolve(recent('obsolete'));
  await first;
  assert.equal(reads.length, 1);
  assert.equal(app.recentUpdates.groups.length, 0);
});

test('a direct recent-update refresh failure is contained and keeps the page retryable', async () => {
  const { app, reads, notices } = setup();
  app.recentUpdates = recent('retained');
  const pending = app.refreshRecentUpdates();
  reads[0].reject(new Error('temporary network failure'));
  assert.equal(await pending, false);
  assert.equal(app.recentUpdatesLoading, false);
  assert.equal(app.recentUpdates.groups[0].items[0].folder_name, 'retained');
  assert.equal(notices.length, 1);
  const retry = app.refreshRecentUpdates();
  reads[1].resolve(recent('new'));
  await retry;
  assert.equal(app.recentUpdates.groups[0].items[0].folder_name, 'new');
});

test('200 overlapping panel opens cancel replaced reads and only the latest result applies', async () => {
  const { app, reads, notices } = setup();
  const applied = [];
  const pending = Array.from({ length: 200 }, (_, index) => app.loadPanel('logs', '/api/filter/logs', () => applied.push(index)));
  assert.equal(reads.filter(read => !read.options.signal.aborted).length, 1);
  reads.at(-1).resolve({ items: ['latest'] });
  await pending.at(-1);
  for (const read of reads.slice(0, -1).reverse()) read.resolve({ items: ['obsolete'] });
  await Promise.all(pending);
  assert.deepEqual(applied, [199]);
  assert.equal(app.panelLoading.logs, false);
  assert.equal(app.panelErrors.logs, '');
  assert.equal(notices.length, 0);
});

test('navigation cancels hidden panels while retaining settings task reads and shared subscription metadata', async () => {
  const { app, reads } = setup();
  const applied = [];
  const pending = ['logs', 'settings', 'tasks', 'subscriptions'].map(key => app.loadPanel(key, `/api/${key}`, () => applied.push(key)));
  app.currentView = 'settings';
  app.cancelInactiveViewReads();
  assert.equal(reads[0].options.signal.aborted, true);
  assert.equal(reads.slice(1).some(read => read.options.signal.aborted), false);
  reads.forEach(read => read.resolve({}));
  await Promise.all(pending);
  assert.deepEqual(applied, ['settings', 'tasks', 'subscriptions']);
  assert.equal(app.panelLoading.logs, false);
});

test('adding subscriptions keeps pending and confirmed rows through overlapping and failed refreshes', async () => {
  const { app, reads, notices } = setup();
  const existing = { uid: '11', uname: '已有订阅', folder_count: 7, status: 'active' };
  app.subscriptions = [existing];
  app.newSubscriptionUid = '22';
  const addition = app.createSubscription();
  app.newSubscriptionUid = '11';
  const update = app.createSubscription();
  app.newSubscriptionUid = '33';

  const initialRead = app.loadSubscriptions();
  reads[2].resolve({ items: [existing] });
  await initialRead;
  assert.equal(app.upSubscriptions().length, 2);
  assert.equal(app.subscriptions.some(item => item.status === 'pending'), true);

  reads[1].resolve({ item: { uid: '11', uname: '新的昵称' } });
  await tick();
  const updated = app.subscriptions.find(item => item.uid === '11');
  assert.equal(updated.uname, '新的昵称');
  assert.equal(updated.folder_count, 7);
  reads[3].resolve({ items: [updated] });
  reads[4].resolve({ counts: {} });
  await update;
  assert.equal(app.subscriptions.some(item => item.status === 'pending'), true);

  reads[0].resolve({ item: { uid: '22', uname: '新订阅', status: 'active' } });
  await tick();
  reads[5].reject(new Error('列表刷新失败'));
  reads[6].reject(new Error('图库刷新失败'));
  await addition;
  assert.deepEqual(Array.from(app.upSubscriptions(), item => item.uid).sort(), ['11', '22']);
  assert.equal(app.subscriptionOverviewItems().length, 2);
  assert.equal(app.sidebarCount('subscriptions'), 2);
  assert.equal(app.newSubscriptionUid, '33');
  assert.equal(notices.filter(([kind]) => kind === 'success').length, 2);
  assert.equal(notices.some(([, title]) => title === '添加订阅失败'), false);
  assert.match(app.panelErrors.subscriptions, /列表刷新失败/);
});

test('cancelled settings loads do not launch secondary maintenance reads after leaving', async () => {
  const { app, reads } = setup();
  app.currentView = 'settings';
  app.settingsDirty = () => false;
  const pending = app.loadSettings();
  app.currentView = 'gallery';
  app.cancelInactiveViewReads();
  reads[0].resolve({});
  await pending;
  assert.equal(reads.length, 1);
  assert.equal(app.panelLoading.settings, false);
});

test('superseded settings maintenance reads are cancelled and cannot overwrite a reopened page', async () => {
  const { app, reads } = setup();
  const themes = [];
  app.currentView = 'settings';
  app.settingsDirty = () => false;
  app.settingsFingerprint = () => 'saved';
  app.syncThemeState = () => {};
  app.applyThemeSpec = value => themes.push(value.id);
  const old = app.loadSettings();
  reads[0].resolve({});
  await tick();
  assert.equal(reads.length, 5);
  app.currentView = 'gallery';
  app.cancelInactiveViewReads();
  assert.ok(reads.slice(1, 5).every(read => read.options.signal.aborted));
  app.currentView = 'settings';
  const latest = app.loadSettings();
  reads[5].resolve({});
  await tick();
  assert.equal(reads.length, 10);
  reads[6].resolve({ gallery_index: { id: 'latest' } });
  reads[7].resolve({ stats: { id: 'latest' } });
  reads[8].resolve({ id: 'latest' });
  reads[9].resolve({ id: 'latest' });
  await latest;
  reads[1].resolve({ gallery_index: { id: 'old' } });
  reads[2].resolve({ stats: { id: 'old' } });
  reads[3].resolve({ id: 'old' });
  reads[4].resolve({ id: 'old' });
  await old;
  assert.equal(app.galleryIndexStatus.id, 'latest');
  assert.equal(app.storageStats.id, 'latest');
  assert.equal(app.dataUpgrade.id, 'latest');
  assert.deepEqual(themes, ['latest']);
});

test('editing settings before a pending read resolves prevents maintenance fanout', async () => {
  const { app, reads } = setup();
  app.currentView = 'settings';
  let dirty = false;
  app.settingsDirty = () => dirty;
  const pending = app.loadSettings();
  dirty = true;
  reads[0].resolve({});
  await pending;
  assert.equal(reads.length, 1);
  assert.equal(app.lazyLoaded.settings, false);
});

test('a settings refresh superseded between main apply and continuation does not start stale reads', async () => {
  const { app, reads } = setup();
  app.currentView = 'settings';
  app.settingsDirty = () => false;
  app.settingsFingerprint = () => 'saved';
  app.syncThemeState = app.applyThemeSpec = () => {};
  const first = app.loadSettings();
  reads[0].resolve({});
  await Promise.resolve();
  const second = app.loadSettings();
  await tick();
  assert.equal(reads.length, 2, 'superseded continuation must not start its secondary batch');
  reads[1].resolve({});
  await tick();
  assert.equal(reads.length, 6);
  reads.slice(2).forEach(read => read.resolve({}));
  await Promise.all([first, second]);
});

test('clear search aborts an in-flight gallery read and clears loading ownership immediately', async () => {
  const { app, reads } = setup();
  app.sortOrder = 'imported';
  app.gallery = { items: [{ folder_name: 'existing' }], total: 1, page_size: 36, page: 1 };
  const pending = app.refreshGallery();
  assert.equal(app.galleryFetching, true);
  app.clearSearch();
  assert.equal(reads[0].options.signal.aborted, true);
  assert.equal(app.galleryFetching, false);
  assert.equal(app.galleryLoading, false);
  reads[0].resolve({ items: [{ folder_name: 'obsolete' }], total: 1 });
  await pending;
  assert.equal(app.gallery.items.length, 0);
  assert.equal(app.galleryFetching, false);
});

test('metadata joins preserve exact UID identity and first duplicate semantics with linear lookups', async () => {
  const { app, reads } = setup();
  let lookups = 0;
  const size = 10000;
  const records = Array.from({ length: size }, (_, index) => ({ get uid() { lookups++; return index; }, count: index + 1 }));
  records.push({ uid: 3, count: -1 });
  app.subscriptions = Array.from({ length: size }, (_, index) => ({ uid: index, folder_count: 0 }));
  app.subscriptions.push({ uid: '3', folder_count: 7 });
  const pending = app.refreshMeta();
  reads[0].resolve({ subscriptions: records, counts: { all: 10000 } });
  await pending;
  assert.equal(app.subscriptions[3].folder_count, 4);
  assert.equal(app.subscriptions.at(-1).folder_count, 7);
  assert.ok(lookups <= size * 3, `metadata scanned ${lookups} UIDs for ${size} records`);
});

test('late metadata response cannot overwrite current counts or completed newer metadata', async () => {
  const { app, reads } = setup();
  const first = app.refreshMeta();
  const second = app.refreshMeta();
  assert.equal(reads[0].options.signal.aborted, true);
  app.meta.counts.review = 9;
  reads[1].resolve({ counts: { all: 2 }, subscriptions: [] });
  await second;
  reads[0].resolve({ counts: { all: 1 }, subscriptions: [] });
  await first;
  assert.equal(app.meta.counts.all, 2);
  assert.equal(app.meta.counts.review, 9);
});

test('200 replaceable idle tasks retain one callback, including timer handle zero', () => {
  const { app, timers } = setup();
  const ran = [];
  for (let index = 0; index < 200; index++) app.scheduleIdleWork(() => ran.push(index), 500, 'preference');
  assert.equal(timers.size, 1);
  assert.equal(Object.keys(app.idleTaskHandles).length, 1);
  const [id, task] = [...timers][0];
  timers.delete(id); task.callback();
  assert.deepEqual(ran, [199]);
  assert.equal(Object.keys(app.idleTaskHandles).length, 0);
});

test('panel failure releases only its own gate and a new read can recover', async () => {
  const { app, reads } = setup();
  app.panelLoaded.logs = true;
  const first = app.loadPanel('logs', '/api/logs', () => assert.fail('failed payload cannot apply'));
  reads[0].reject(new Error('temporary network failure'));
  await assert.rejects(first, /temporary network failure/);
  assert.equal(app.panelLoading.logs, false);
  assert.equal(app.panelLoaded.logs, true);
  assert.match(app.panelErrors.logs, /temporary/);
  let applied = false;
  const retry = app.loadPanel('logs', '/api/logs', () => { applied = true; });
  reads[1].resolve({}); await retry;
  assert.equal(applied, true);
  assert.equal(app.panelErrors.logs, '');
});
