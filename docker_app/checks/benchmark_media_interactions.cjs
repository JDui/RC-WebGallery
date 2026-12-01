const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { performance } = require('node:perf_hooks');
const { createHash } = require('node:crypto');

const args = process.argv.slice(2);
const value = (name, fallback) => args.includes(name) ? args[args.indexOf(name) + 1] : fallback;
const entries = Math.max(100, Number(value('--entries', '10000')));
const moves = Math.max(100, Number(value('--moves', '1200')));
const samples = Math.max(3, Number(value('--samples', '5')));
const currentPath = path.resolve(value('--current', path.join(__dirname, '../app/static/app.js')));
const baselinePath = value('--baseline', '');
if (!baselinePath) throw new Error('Provide --baseline /path/to/baseline/app.js for an identical-workload comparison');

function fixture(source) {
  const context = vm.createContext({ window: { clearTimeout() {}, innerWidth: 390, innerHeight: 844 },
    document: { hidden: false }, Date, Intl, URLSearchParams, console,
    localStorage: { getItem: () => null, setItem() {} } });
  vm.runInContext(source, context);
  const app = context.galleryApp();
  app.viewerSequence = Array.from({ length: entries }, (_, index) => ({ folder: { folder_name: 'post' },
    pair: { item_key: `post::${index}`, pair_index: index,
      image: { url: `image-${index}`, small_thumb_url: `thumb-${index}` } } }));
  app.viewerIndex = entries - 2;
  app.viewer = { open: true, ...app.viewerSequence[app.viewerIndex] };
  app.viewerGesture = { pointers: { 1: { x: 190, y: 500 } }, active: true,
    startX: 190, startY: 500, startOffsetX: 0, startOffsetY: 0, samples: [],
    isPinch: false, moved: false, dismissAxis: '' };
  let inspections = 0;
  const originalKey = app.viewerEntryKey.bind(app);
  app.viewerEntryKey = entry => { inspections++; return originalKey(entry); };
  return { app, inspected: () => inspections, reset: () => { inspections = 0; } };
}

function exercise(app, count) {
  for (let index = 0; index < count; index++) {
    app.viewerPointerMove({ pointerId: 1, clientX: 190, clientY: 450 - (index % 80) });
    app.viewerNeighborUrl(-1);
    app.viewerNeighborUrl(1);
  }
}

function runSample(source) {
  const h = fixture(source);
  exercise(h.app, 25);
  h.reset();
  const started = performance.now();
  exercise(h.app, moves);
  const milliseconds = performance.now() - started;
  if (h.app.viewerIndex !== entries - 2 || h.app.viewerOffsetY >= 0) throw new Error('Viewer state changed during benchmark');
  return { milliseconds, inspections: h.inspected() };
}

function summarize(results) {
  const timings = results.map(result => result.milliseconds);
  timings.sort((a, b) => a - b);
  return { median_ms: Number(timings[Math.floor(timings.length / 2)].toFixed(3)),
    samples_ms: results.map(result => Number(result.milliseconds.toFixed(3))),
    inspected_entries: results[0].inspections };
}

const baselineSource = fs.readFileSync(path.resolve(baselinePath), 'utf8');
const currentSource = fs.readFileSync(currentPath, 'utf8');
const sha256 = source => createHash('sha256').update(source).digest('hex');
const baselineSamples = [], currentSamples = [];
for (let sample = 0; sample < samples; sample++) {
  if (sample % 2 === 0) {
    baselineSamples.push(runSample(baselineSource));
    currentSamples.push(runSample(currentSource));
  } else {
    currentSamples.push(runSample(currentSource));
    baselineSamples.push(runSample(baselineSource));
  }
}
const baseline = summarize(baselineSamples);
const current = summarize(currentSamples);
process.stdout.write(JSON.stringify({
  workload: 'Sustained vertical pointer movement plus both neighbor URL bindings near the end of a loaded sequence',
  scope: 'Node VM synchronous JavaScript only; excludes DOM, Alpine effects, network, decode, rendering and real-device latency',
  runtime: process.version, entries, moves, samples, order: 'Alternating baseline/current then current/baseline by round',
  baseline_sha256: sha256(baselineSource), current_sha256: sha256(currentSource), baseline, current,
  median_speedup: Number((baseline.median_ms / current.median_ms).toFixed(2)),
  lookup_reduction: Number((baseline.inspected_entries / current.inspected_entries).toFixed(2)),
}, null, 2) + '\n');
