const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { performance } = require('node:perf_hooks');
const { createHash } = require('node:crypto');

const currentSource = () => fs.readFileSync(path.join(__dirname, '../app/static/app.js'), 'utf8');
const sha256 = value => createHash('sha256').update(value).digest('hex');

function setup(source = currentSource(), count = 10000) {
  let id = 0;
  const timers = new Map(), frames = new Map(), observers = [];
  const counts = { selectors: 0, geometry: 0, keys: 0, dateParses: 0 };
  const items = Array.from({ length: count }, (_, index) => ({ item_key: `item-${index}`, folder_name: `item-${index}` }));
  const start = Math.max(0, count - 108);
  const cards = items.slice(start).map((item, index) => ({
    isConnected: true,
    getAttribute: () => item.item_key,
    classList: { contains: () => false },
    getBoundingClientRect() { counts.geometry++; return { top: -500 + index * 100, height: 100, bottom: -400 + index * 100 }; },
  }));
  const byKey = new Map(cards.map(card => [card.getAttribute(), card]));
  const document = { hidden: false, documentElement: { dataset: {} },
    querySelector(selector) { counts.selectors++; return byKey.get(selector.match(/^\[data-gallery-key="(.*)"\]$/)?.[1]) || null; },
    querySelectorAll() { counts.selectors++; return cards; },
  };
  const window = {
    setTimeout(fn, delay) { timers.set(++id, { fn, delay }); return id; },
    clearTimeout(key) { timers.delete(key); },
    requestAnimationFrame(fn) { frames.set(++id, fn); return id; },
    cancelAnimationFrame(key) { frames.delete(key); },
    innerWidth: 390, innerHeight: 844, scrollY: 200000,
    matchMedia: () => ({ matches: false }),
  };
  class IntersectionObserver {
    constructor(callback) { this.callback = callback; observers.push(this); }
    observe() {} unobserve() {} disconnect() {}
  }
  const context = vm.createContext({ window, document, localStorage: { getItem: () => null, setItem() {} },
    Date, Intl, URLSearchParams, AbortController, IntersectionObserver, console });
  vm.runInContext(source, context);
  const app = context.galleryApp();
  app.$nextTick = callback => Promise.resolve(callback?.());
  app.gallery = { items, page: 1, page_size: 36, total: count };
  app.galleryRenderStart = start;
  app.galleryRenderEnd = count;
  app.observeNarrowMasonry = () => {};
  app.measureGalleryWindow = () => {};
  app.observeGalleryLoadSentinel = () => {};
  app.scheduleGallerySmallPromotion = () => {};
  const keyFor = app.galleryItemKey;
  app.galleryItemKey = function(item) { counts.keys++; return keyFor.call(this, item); };
  const parseDate = app.parseDateValue;
  app.parseDateValue = function(value) { counts.dateParses++; return parseDate.call(this, value); };
  const drain = () => {
    let budget = 10000;
    while (timers.size && budget-- > 0) {
      const [key, timer] = timers.entries().next().value;
      timers.delete(key); timer.fn();
    }
    if (timers.size) throw new Error('Timer queue failed to settle');
  };
  return { app, cards, byKey, observers, document, window, timers, frames, counts, drain };
}

function benchmark(source) {
  const state = setup(source);
  const { app, cards, observers, counts, drain } = state;
  const measure = run => {
    Object.keys(counts).forEach(key => { counts[key] = 0; });
    const start = performance.now();
    const value = run();
    return { milliseconds: Number((performance.now() - start).toFixed(3)), work: { ...counts }, value };
  };
  const anchor = measure(() => {
    let result;
    for (let i = 0; i < 100; i++) result = app.captureGalleryAnchor();
    return result;
  });
  app.observeGalleryCards();
  const observer = observers[0];
  const visible = cards.slice(0, 36).map(target => ({ target, isIntersecting: true }));
  const exposure = measure(() => {
    for (let i = 0; i < 30; i++) { app.galleryCardQuality = {}; app.galleryQualityUpdateQueue = {}; observer.callback(visible); }
    return Object.keys(app.galleryQualityUpdateQueue);
  });
  exposure.value = { count: exposure.value.length, keysSha256: sha256(exposure.value.join('\n')) };
  app.observeGalleryCards = () => {};
  app.galleryRenderStart = 0;
  const append = measure(() => {
    for (let page = 0; page < 30; page++) {
      const batch = Array.from({ length: 36 }, (_, index) => ({ item_key: `next-${page}-${index}`, folder_name: `next-${page}-${index}` }));
      batch.splice(3, 0, app.gallery.items[0], batch[2]);
      batch.push({ item_key: `deleted-placeholder-${page}`, __deleted_placeholder: true, folder_name: `deleted-${page}` });
      app.queueGalleryBatch(batch, app.galleryRenderToken); drain();
    }
    return app.gallery.items;
  });
  append.value = { count: append.value.length, keysSha256: sha256(append.value.map(item => item.item_key).join('\n')) };
  app.subscriptions = Array.from({ length: 2000 }, (_, index) => ({ uid: `source-${index}`,
    latest_content_ts: 1700000000 + ((index * 7919) % 2000) * 3600 }));
  app.subscriptionOverviewSort = 'recent';
  const subscriptionSort = measure(() => app.subscriptionOverviewItems().map(item => item.uid).join(','));
  subscriptionSort.value = { count: 2000, first: subscriptionSort.value.split(',')[0],
    last: subscriptionSort.value.split(',').at(-1), orderSha256: sha256(subscriptionSort.value) };
  return { anchor, exposure, append, subscriptionSort };
}

module.exports = { setup, benchmark };

if (require.main === module) {
  const baselinePath = process.argv[2];
  if (!baselinePath) throw new Error('Usage: node gallery_performance.cjs BASELINE_APP_JS');
  const baseline = fs.readFileSync(baselinePath, 'utf8');
  const current = currentSource();
  benchmark(baseline); benchmark(current);
  const runs = { before: [], after: [] };
  for (let repetition = 0; repetition < 5; repetition++) {
    for (const arm of repetition % 2 ? ['after', 'before'] : ['before', 'after']) {
      runs[arm].push(benchmark(arm === 'before' ? baseline : current));
    }
    for (const name of Object.keys(runs.before[repetition])) {
      if (JSON.stringify(runs.before[repetition][name].value) !== JSON.stringify(runs.after[repetition][name].value)) {
        throw new Error(`${name}: before/after results differ in repetition ${repetition + 1}`);
      }
    }
  }
  const summarize = samples => Object.fromEntries(Object.keys(samples[0]).map(name => {
    const times = samples.map(sample => sample[name].milliseconds).sort((a, b) => a - b);
    for (const sample of samples) {
      if (JSON.stringify(sample[name].work) !== JSON.stringify(samples[0][name].work)) {
        throw new Error(`${name}: deterministic work counts differ across repetitions`);
      }
    }
    return [name, { milliseconds: { median: times[Math.floor(times.length / 2)], min: times[0], max: times.at(-1), samples: times },
      work: samples[0][name].work, value: samples[0][name].value }];
  }));
  const before = summarize(runs.before), after = summarize(runs.after);
  const ratios = Object.fromEntries(Object.keys(before).map(name => [name,
    Number((before[name].milliseconds.median / Math.max(0.001, after[name].milliseconds.median)).toFixed(2))]));
  console.log(JSON.stringify({ environment: `Node ${process.version}, VM + synthetic DOM; no rendering/network/device timing`,
    method: 'One warmup per arm, then five measured repetitions with alternating arm order; ratios compare median elapsed times',
    baselineSha256: sha256(baseline), currentSha256: sha256(current),
    workload: '10,000 loaded records; 108 mounted cards; 100 anchors; 30 exposures of 36 cards; 30 appends of 39 records; 2,000 subscriptions',
    before, after, measuredTimeRatio: ratios }, null, 2));
}
