const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(process.env.RC_UI_SOURCE_ROOT || path.join(__dirname, '../app/static'), 'app.js'), 'utf8');

function setup() {
  let id = 0;
  const timers = new Map();
  const document = { hidden: false, documentElement: { dataset: { performanceMode: 'full' } },
    querySelector: () => null, querySelectorAll: () => [] };
  const window = { setTimeout(fn, delay) { timers.set(++id, { fn, delay }); return id; },
    clearTimeout(key) { timers.delete(key); }, cancelAnimationFrame() {},
    matchMedia: () => ({ matches: false }), innerWidth: 1440, innerHeight: 900,
    getComputedStyle: () => ({ transform: 'matrix(1, 0, 0, 1, 0, 23)' }) };
  const context = vm.createContext({ window, document, localStorage: { getItem: () => null, setItem() {} }, Date, Intl, URLSearchParams, console, AbortController });
  vm.runInContext(source, context);
  const app = context.galleryApp();
  app.$nextTick = callback => Promise.resolve(callback?.());
  app.notify = () => {};
  return { app, timers, document, window, context };
}
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const result = (offset = 0, generation = 'a', extra = {}) => ({ items: [{ signature: `${generation}-${offset}`, items: [] }],
  active_total: 150, total: 150, has_more: offset < 100, limit: 50, offset, has_cache: true, cache_generation: generation, ...extra });

test('simultaneous health refreshes share one request and release the gate after failure', async () => {
  const { app } = setup(); let calls = 0; let pending = deferred();
  app.api = () => { calls++; return pending.promise; };
  const first = app.refreshStatus(), second = app.refreshStatus();
  assert.equal(calls, 1);
  pending.reject(new Error('temporary'));
  await Promise.allSettled([first, second]);
  pending = deferred();
  const third = app.refreshStatus();
  assert.equal(calls, 2); pending.resolve({}); await third;
});

test('task completion refreshes the visible panel without rebuilding previously visited panels', async () => {
  const { app } = setup(); const reads = [];
  app.currentView = 'gallery'; app.lastTaskId = 1;
  Object.keys(app.lazyLoaded).forEach(key => { app.lazyLoaded[key] = true; });
  app.api = async () => ({ status: { running: false, last_run: { id: 2 } } });
  for (const name of ['refreshMeta', 'loadSubscriptions', 'refreshReview', 'refreshDuplicates', 'refreshLogs',
    'refreshTasks', 'refreshRecentUpdates', 'refreshTrash', 'refreshSites', 'refreshGalleryAfterTask', 'loadSettings']) app[name] = async () => { reads.push(name); };
  await app.refreshStatus();
  assert.deepEqual(reads.sort(), ['loadSubscriptions', 'refreshGalleryAfterTask', 'refreshMeta']);
});

test('duplicate pages stay bounded and switching generation restarts at the first page', async () => {
  const { app } = setup(); app.applyDuplicatePayload(result());
  app.currentView = 'duplicates'; const urls = [];
  app.api = async url => { urls.push(url); const offset = Number(new URLSearchParams(url.split('?')[1]).get('offset')); return result(offset, 'b'); };
  await app.refreshDuplicates(false, 50);
  assert.equal(urls.length, 2); assert.match(urls[1], /offset=0/);
  assert.equal(app.duplicateOffset, 0); assert.equal(app.duplicateGeneration, 'b');
  assert.equal(app.duplicateGroups.length, 1); assert.equal(app.sidebarCounts.duplicates, 150);
});

test('duplicate scan request returns current results and polls only while active and visible', async () => {
  const { app, timers, document } = setup(); app.currentView = 'duplicates';
  const pending = deferred(); let calls = 0;
  app.api = () => { calls++; return pending.promise; };
  const request = app.refreshDuplicates(true);
  await app.refreshDuplicates(true);
  assert.equal(calls, 1);
  pending.resolve(result(0, 'a', { scan_queued: true })); await request;
  assert.equal(app.duplicateLoading, false); assert.equal(app.duplicateScanQueued, true);
  assert.ok(app.duplicatePollTimer);
  document.hidden = true; app.scheduleDuplicateRefresh();
  assert.equal(app.duplicatePollTimer, null);
  document.hidden = false; app.currentView = 'settings'; app.scheduleDuplicateRefresh();
  assert.equal(app.duplicatePollTimer, null);
  assert.equal([...timers.values()].filter(timer => timer.delay === 4000).length, 0);
});

test('duplicate read errors preserve the current page and overall count', async () => {
  const { app } = setup(); app.applyDuplicatePayload(result(50));
  app.api = async () => { throw new Error('busy'); };
  await assert.rejects(app.refreshDuplicates(false, 100), /busy/);
  assert.equal(app.duplicateOffset, 50); assert.equal(app.duplicateGroups[0].signature, 'a-50');
  assert.equal(app.duplicateTotal, 150); assert.equal(app.duplicateError, 'busy'); assert.equal(app.duplicateLoading, false);
  app.removeDuplicateGroupLocally('a-50');
  assert.equal(app.sidebarCounts.duplicates, 149);
});

test('a previous QR status response cannot replace a newly generated login QR', async () => {
  const { app } = setup(); const pending = deferred(); let reads = 0;
  app.currentView = 'settings'; app.qr = { image_data_url: 'old' };
  app.api = async url => url.endsWith('/start') ? { image_data_url: 'new', status: 'waiting' } : (reads++, pending.promise);
  app.loadSettings = async () => { throw new Error('old login must not reload settings'); };
  const first = app.pollQrStatus(), second = app.pollQrStatus();
  assert.equal(reads, 1);
  await app.startQrLogin();
  pending.resolve({ status: 'done' }); await Promise.all([first, second]);
  assert.equal(app.qr.image_data_url, 'new'); assert.equal(app.qr.status, 'waiting');
});

test('XHS QR polling schedules from completion and stop prevents a late reschedule', async () => {
  const { app, timers } = setup(); const pending = deferred();
  app.xhsLoginSession = { state: 'LOGIN_IN_PROGRESS' }; app.api = () => pending.promise;
  app.startXhsQrPolling();
  const first = [...timers.entries()].find(([, timer]) => timer.delay === 0);
  assert.ok(first); timers.delete(first[0]);
  const running = first[1].fn();
  assert.equal(app.xhsQrBusy, true); assert.equal(timers.size, 0);
  app.stopXhsQrPolling(); pending.resolve({ phase: 'await_scan' }); await running;
  assert.equal(app.xhsQrBusy, false); assert.equal(timers.size, 0);
});

test('starting a vertical drag during rebound continues at the displayed offset', () => {
  const { app } = setup(); let cancelled = false;
  app.viewer.open = true;
  app.viewerVisibleMedia = () => ({}); app.viewerEdgeCancel = () => { cancelled = true; };
  app.canShowNextPair = app.canShowPreviousPair = () => true;
  const event = (y, type) => ({ type, pointerId: 1, pointerType: 'touch', clientX: 120, clientY: y,
    currentTarget: { setPointerCapture() {} } });
  app.viewerPointerDown(event(200, 'pointerdown'));
  assert.equal(cancelled, true); assert.equal(app.viewerOffsetY, 23);
  app.viewerPointerMove(event(230, 'pointermove'));
  assert.equal(app.viewerOffsetY, 53);
});

test('a failed spring animation cancels partial effects and leaves a usable resting state', () => {
  const { app, document } = setup(); let cancelled = 0;
  document.querySelectorAll = () => [{ animate: () => ({ cancel() { cancelled++; } }) }, { animate() { throw new Error('unsupported'); } }];
  app.viewerOffsetY = -28;
  assert.doesNotThrow(() => app.springViewerEdge());
  assert.equal(cancelled, 1); assert.equal(app.viewerOffsetY, 0); assert.equal(app.viewerEdgeCancel, null);
});

test('runtime motion settlement finishes the video handoff without leaving busy or old frames', () => {
  const { app } = setup(); let layers = 0, bounce = 0;
  app.layerMotionEngine = () => ({ finishAll() { layers++; } });
  app.viewerEdgeCancel = () => { bounce++; }; app.viewerOffsetY = 20;
  app.videoNote.open = true; app.videoFeedToken = app.videoFeedMotionToken = 4;
  app.videoFeedAnimating = true; app.videoFeed.busy = true; app.videoFeedRetiring = { key: 'old' };
  app.settleSpatialMotion();
  assert.equal(layers, 1); assert.equal(bounce, 1); assert.equal(app.viewerOffsetY, 0);
  assert.equal(app.videoFeed.busy, false); assert.equal(app.videoFeedAnimating, false); assert.equal(app.videoFeedRetiring, null);
});

test('lightweight task list summaries keep the complete-result action discoverable', () => {
  const { app } = setup();
  assert.equal(app.taskHasAddedItems({ details: { added_items_total: 50000 } }), true);
  app.pullStatus = { stats: { added_items_total: 50000, added_items: [] } };
  assert.equal(app.currentTaskHasAddedItems(), true);
});


test('large duplicate groups page members without discarding a selected keeper or changing whole-group scope', async () => {
  const { app } = setup();
  const group = { signature: 'a', post_count: 130, group_items_total: 130, group_items_truncated: true,
    recommended_folder: 'first', items: [{ folder_name: 'first', title: 'Keep this', can_keep_only: true },
      ...Array.from({ length: 129 }, (_, index) => ({ folder_name: `item-${index}` }))] };
  app.applyDuplicatePayload(result(0, 'a', { items: [group] }));
  assert.equal(app.duplicateGroups[0].items.length, 8, 'even an oversized preview response cannot build the whole group DOM');
  app.selectDuplicateKeep(group, group.items[0]);
  app.api = async url => {
    assert.match(url, /limit=8&offset=8/);
    return { signature: 'a', items: [{ folder_name: 'ninth' }], offset: 8, limit: 8, total: 130,
      group_items_total: 130, has_more: true, cache_generation: 'a' };
  };
  await app.changeDuplicateMemberPage(group, 1);
  assert.equal(app.duplicateGroups[0].items.length, 1);
  assert.equal(app.duplicateGroups[0].items[0].folder_name, 'ninth');
  assert.equal(app.duplicateGroups[0].group_items_offset, 8);
  assert.equal(app.duplicateGroups[0].recommended_folder, 'first');
  assert.equal(app.duplicateKeepSelection('a'), 'first');
  assert.equal(app.duplicateKeepLabels.a, 'Keep this');
  app.applyDuplicatePayload(result(0, 'a', { items: [group] }));
  assert.equal(app.duplicateGroups[0].group_items_offset, 8, 'same-generation polling preserves member page');
  assert.equal(app.duplicateGroups[0].post_count, 130);
});

test('a late failed duplicate mutation restores only its own group and cannot restore an obsolete page', () => {
  const { app } = setup();
  const groups = ['a', 'b', 'c'].map(signature => ({ signature, items: [] }));
  app.applyDuplicatePayload(result(0, 'generation', { items: groups }));
  const first = app.duplicateMutationSnapshot('a');
  app.removeDuplicateGroupLocally('a'); app.removeDuplicateGroupLocally('b');
  app.restoreDuplicateMutation(first);
  assert.deepEqual(Array.from(app.duplicateGroups, group => group.signature), ['a', 'c']);
  assert.equal(app.sidebarCounts.duplicates, 149);
  app.applyDuplicatePayload(result(50, 'generation'));
  app.restoreDuplicateMutation(first);
  assert.deepEqual(Array.from(app.duplicateGroups, group => group.signature), ['generation-50']);
});

test('GET timeout aborts the read and frees its timer while POST defaults do not impose a mutation deadline', async () => {
  const { app, timers, context } = setup(); const requests = [];
  context.fetch = (_url, options) => new Promise((resolve, reject) => {
    requests.push({ options, resolve });
    options.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
  });
  const pending = app.api('/api/health');
  const timeout = [...timers.entries()].find(([, timer]) => timer.delay === 30000);
  assert.ok(timeout); timeout[1].fn();
  await assert.rejects(pending, /读取超时/);
  assert.equal(timers.has(timeout[0]), false); assert.equal(requests[0].options.signal.aborted, true);
  const write = app.api('/api/settings', { method: 'POST', body: '{}' });
  assert.equal(timers.size, 0);
  requests[1].resolve({ ok: true, json: async () => ({ ok: true }) }); await write;
});

test('destroy releases lifecycle handlers, pending reads and observer/timer ownership', async () => {
  const { app, timers, context } = setup(); let handlers = 0, disconnected = 0;
  const target = { addEventListener() { handlers++; }, removeEventListener() { handlers--; } };
  app.listenLifecycle(target, 'resize', () => {});
  app.layoutResizeObserver = { disconnect() { disconnected++; } };
  app.scheduleStatusRefresh();
  context.fetch = (_url, options) => new Promise((_resolve, reject) => {
    options.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
  });
  const pending = app.api('/api/gallery/meta');
  app.destroy(); app.destroy();
  await assert.rejects(pending, /aborted/);
  assert.equal(handlers, 0); assert.equal(disconnected, 1); assert.equal(timers.size, 0);
  app.scheduleStatusRefresh(); assert.equal(timers.size, 0);
});

test('short completed tasks refresh the visible panel even while their successor is running', async () => {
  const { app } = setup(); const reads = [];
  app.currentView = 'trash';
  for (const name of ['refreshMeta', 'loadSubscriptions', 'refreshTrash', 'refreshGalleryAfterTask']) {
    app[name] = async () => reads.push(name);
  }
  let status = { running: true, last_run: { id: 2, status: 'running' },
    last_completed: { id: 1, status: 'success', finished_at: 'first' } };
  app.api = async () => ({ status });
  await app.refreshStatus();
  assert.equal(reads.length, 0, 'initial historical completion is not a fresh task event');
  status = { running: true, last_run: { id: 3, status: 'running' },
    last_completed: { id: 2, status: 'success', finished_at: 'second' } };
  await app.refreshStatus();
  assert.deepEqual(reads.sort(), ['loadSubscriptions', 'refreshGalleryAfterTask', 'refreshMeta', 'refreshTrash']);
  await app.refreshStatus(); assert.equal(reads.length, 4, 'the same completion does not replay');
});

test('queued maintenance acceptance keeps displayed data and does not claim completion', async () => {
  for (const queued of [true, false]) {
  const { app } = setup(); const notices = []; let feedback = 0;
  app.notify = (_tone, title) => notices.push(title);
  app.applyQueuedTaskFeedback = () => feedback++;
  app.clearLocalGalleryCaches = () => {};
  const subscriptionRequests = [];
  app.api = async (url, options) => {
    if (url.startsWith('/api/subscriptions/')) subscriptionRequests.push([url, options?.method]);
    return { ok: true, queued, stats: { image_files: 42 } };
  };
  app.gallery = { items: [{ folder_name: 'existing' }], total: 1 };
  app.clearDataConfirmStep = 3;
  await app.confirmClearAllData();
  assert.equal(app.gallery.items[0].folder_name, 'existing');
  assert.equal(app.clearDataSubmitting, false);
  app.subscriptions = [{ uid: 'A' }]; app.selectedSubscriptionUids = ['A'];
  app.askSubscriptionDelete('A');
  app.askSubscriptionDelete('A');
  await app.confirmSubscriptionDelete('A');
  assert.deepEqual(subscriptionRequests, [['/api/subscriptions/A?linked=false', 'DELETE']]);
  assert.equal(app.subscriptions.length, 1);
  assert.equal(app.selectedSubscriptionUids[0], 'A');
  await app.refreshStorageStats(true);
  assert.equal(app.storageStats.image_files, 42); assert.equal(app.storageStatsQueued, true);
  assert.equal(feedback, 3);
  assert.ok(notices.includes('清空任务已提交'));
  assert.ok(notices.includes('退订任务已提交'));
  assert.equal(notices.includes('内容已清空') || notices.includes('已退订'), false);
  app.trashItems = [{ id: 8, folder_name: 'restored' }];
  await app.restoreTrash(8, true);
  assert.ok(notices.includes('恢复任务已提交'));
  assert.equal(notices.includes('恢复完成'), false, 'queued=false starts a worker and is not completion');
  }
});

test('an ignored duplicate cannot be resurrected by an older in-flight page response', async () => {
  const { app } = setup(); const stale = deferred(); const fresh = deferred(); let reads = 0;
  const group = { signature: 'ignored', items: [] };
  app.applyDuplicatePayload(result(0, 'old', { items: [group] }));
  app.api = (url, options) => {
    if (options?.method === 'POST') return Promise.resolve({ ok: true });
    return ++reads === 1 ? stale.promise : fresh.promise;
  };
  const oldRead = app.refreshDuplicates();
  app.duplicateIgnoreConfirmSignature = 'ignored';
  const ignore = app.confirmIgnoreDuplicate(group);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reads, 2, 'committed mutation owns a fresh read even if a previous read was loading');
  fresh.resolve(result(0, 'new', { items: [], total: 0, active_total: 0 }));
  await ignore;
  stale.resolve(result(0, 'old', { items: [group] })); await oldRead;
  assert.equal(app.duplicateGroups.length, 0);
  assert.equal(app.duplicateGeneration, 'new');
  assert.equal(app.duplicateLoading, false);
});

test('a changed member generation cannot lose its refresh behind an old list request', async () => {
  const { app } = setup(); const stale = deferred(); let reads = 0;
  const group = { signature: 'large', group_items_total: 130, items: [] };
  app.applyDuplicatePayload(result(0, 'old', { items: [group] }));
  app.api = url => {
    if (url.includes('/groups/')) return Promise.resolve({ items: [], cache_generation: 'new' });
    return ++reads === 1 ? stale.promise : Promise.resolve(result(0, 'new', { items: [group] }));
  };
  const oldRead = app.refreshDuplicates();
  await app.changeDuplicateMemberPage(group, 1);
  assert.equal(reads, 2); assert.equal(app.duplicateGeneration, 'new');
  stale.resolve(result(0, 'old', { items: [group] })); await oldRead;
  assert.equal(app.duplicateGeneration, 'new');
});

test('motion settlement releases captured pointers and ignores their late drag and release', () => {
  const { app, document, timers, window } = setup(); const released = [];
  document.querySelector = () => ({ releasePointerCapture: id => released.push(id) });
  app.viewer.open = true; app.viewerZoom = 1;
  app.viewerGesture = { pointers: { 7: { x: 10, y: 10 }, 8: { x: 12, y: 12 } },
    active: true, isPinch: true, startDistance: 3, dismissAxis: 'vertical' };
  app.viewerClickTimer = window.setTimeout(() => assert.fail('stale tap'), 220);
  app.viewerEdgeWheelTimer = window.setTimeout(() => assert.fail('stale wheel'), 45);
  app.settleSpatialMotion();
  app.viewerPointerMove({ pointerId: 7, clientX: 200, clientY: 200 });
  app.viewerPointerUp({ pointerId: 7, clientX: 200, clientY: 200, type: 'pointerup' });
  assert.deepEqual(released, [7, 8]);
  assert.equal(Object.keys(app.viewerGesture.pointers).length, 0);
  assert.equal(app.viewerGesture.active, false); assert.equal(app.viewerGesture.isPinch, false);
  assert.equal(app.viewerOffsetY, 0); assert.equal(timers.size, 0);
});

test('a failed restore reinserts only its item after another restore has been accepted', async () => {
  const { app } = setup(); const first = deferred();
  app.trashItems = [{ id: 1, folder_name: 'A' }, { id: 2, folder_name: 'B' }];
  app.clearLocalGalleryCaches = () => {}; app.applyQueuedTaskFeedback = () => {};
  app.api = url => url.includes('/1/') ? first.promise : Promise.resolve({ ok: true, queued: true });
  const restoring = app.restoreTrash(1, true);
  await app.restoreTrash(2, true);
  first.reject(new Error('failed')); await restoring;
  assert.deepEqual(Array.from(app.trashItems, item => item.id), [1]);
});

test('failed maintenance completion is visible and releases the statistics action for retry', async () => {
  const { app } = setup(); const notices = [];
  app.currentView = 'settings'; app.notify = (...args) => notices.push(args);
  for (const name of ['refreshMeta', 'loadSubscriptions', 'refreshGalleryAfterTask', 'loadSettings']) app[name] = async () => {};
  let status = { running: false, last_completed: { id: 1, status: 'success' } };
  app.api = async url => url === '/api/health' ? { status } : { stats: { image_bytes: 42 } };
  await app.refreshStatus();
  app.storageStatsQueued = true;
  status = { running: false, queue: [], last_completed: { id: 2, task_type: 'storage-stats', status: 'failed', message: 'disk unavailable' } };
  await app.refreshStatus();
  assert.equal(app.storageStatsQueued, false);
  assert.ok(notices.some(([tone, title, message]) => tone === 'error' && title === '存储统计失败' && message.includes('disk unavailable')));
});

test('file cleanup and restore retries survive cancellation and show network failures without overlapping submissions', async () => {
  const { app } = setup(); const notices = []; const pending = deferred(); let calls = 0;
  const item = { id: 42, task_type: 'file-cleanup', status: 'cancelled', details: { retry_action: { kind: 'file-cleanup' } } };
  assert.equal(app.canRetryTask(item), true);
  assert.equal(app.canRetryTask({ ...item, task_type: 'restore', details: { retry_action: { kind: 'restore' } } }), true);
  app.notify = (...args) => notices.push(args);
  app.api = () => { calls++; return pending.promise; };
  const first = app.retryTask(item); await app.retryTask(item);
  assert.equal(calls, 1);
  pending.reject(new Error('network unavailable')); await first;
  assert.equal(app.taskRetryPending[42], undefined);
  assert.ok(notices.some(([tone, title, message]) => tone === 'error' && title === '重试提交失败' && message.includes('network unavailable')));
});

test('cancelling a queued restore refreshes the visible trash panel and preserves an accepted cancellation on read failure', async () => {
  const { app } = setup(); let refreshed = 0;
  app.currentView = 'trash'; app.queuedTasks = [{ queue_id: 8, kind: 'restore' }]; app.queuedCancelConfirmId = 8;
  app.api = async () => ({ ok: true });
  app.refreshTasks = async () => { throw new Error('read failed'); };
  app.refreshStatus = async () => {};
  app.refreshTrash = async () => { refreshed++; };
  await app.confirmCancelQueuedTask(8);
  assert.equal(refreshed, 1);
  assert.equal(app.queuedTasks.length, 0, 'a failed follow-up read is not a failed cancellation');
});

test('a user task accepted before bootstrap health still refreshes the visible subscription result', async () => {
  const { app } = setup(); let subscriptions = 0;
  app.currentView = 'subscriptions'; app.scheduleIdleWork = () => {};
  app.api = async () => ({ status: { running: false,
    last_completed: { id: 10, task_type: 'unsubscribe', status: 'success', finished_at: 'now' } } });
  app.refreshMeta = async () => {};
  app.loadSubscriptions = async () => { subscriptions++; };
  app.applyQueuedTaskFeedback({ ok: true, queued: false });
  await app.refreshStatus();
  assert.equal(subscriptions, 1, 'explicit user submission is distinct from passive initial history');
});
