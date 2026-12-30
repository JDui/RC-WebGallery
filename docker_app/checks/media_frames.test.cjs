const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const appRoot = path.join(__dirname, '../app');
const html = fs.readFileSync(path.join(appRoot, 'templates/index.html'), 'utf8');
const css = fs.readFileSync(path.join(appRoot, 'static/media-frames.css'), 'utf8');
const stylesheetUrls = [...html.matchAll(/<link\s+rel="stylesheet"\s+href="([^"?]+)/g)].map(match => match[1]);

// Source-level cascade guards: these do not replace browser paint validation.
function leafRules(source) {
  return [...source.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .map(match => ({ selectors: match[1].trim().split(',').map(value => value.trim()), declarations: match[2] }));
}

function ruleFor(selector, source = css) {
  const rule = leafRules(source).find(rule => rule.selectors.includes(selector));
  assert.ok(rule, `missing ${selector}`);
  return rule.declarations;
}

function blockFor(marker) {
  const start = css.indexOf(marker);
  assert.ok(start >= 0, `missing ${marker}`);
  const opening = css.indexOf('{', start);
  let depth = 1, end = opening + 1;
  while (depth && end < css.length) {
    if (css[end] === '{') depth++;
    if (css[end] === '}') depth--;
    end++;
  }
  assert.equal(depth, 0);
  return css.slice(opening + 1, end - 1);
}

test('media identity loads after theme and layout sheets without theme color rewriting', () => {
  assert.equal(stylesheetUrls.at(-1), '/static/media-frames.css');
  assert.ok(stylesheetUrls.indexOf('/theme/liquid-glass.css') < stylesheetUrls.indexOf('/static/media-frames.css'));
  assert.ok(stylesheetUrls.indexOf('/static/responsive-layout.css') < stylesheetUrls.indexOf('/static/media-frames.css'));
});

test('glass and compact layout rules cannot flatten media frames or change the media identity', () => {
  for (const url of stylesheetUrls.filter(url => url !== '/static/media-frames.css')) {
    const source = fs.readFileSync(path.join(appRoot, 'static', path.basename(url)), 'utf8');
    for (const rule of leafRules(source)) {
      if (!rule.selectors.some(selector => /\.(?:photo-card|detail-card)\.(?:live|video)\b/.test(selector))) continue;
      assert.doesNotMatch(rule.declarations, /(?:^|;)\s*(?:background|border|animation)(?:-[a-z-]+)?\s*:/,
        `${url}: ${rule.selectors.join(', ')} overwrites the media identity layer`);
    }
  }
});

test('the same hairline and print geometry frame every media type, including missing covers', () => {
  const frame = ruleFor('.shell .workspace .photo-card');
  assert.match(frame, /border:\s*1px solid/);
  assert.match(ruleFor('.shell .workspace .gallery-page'), /grid-auto-rows:\s*1fr/);
  assert.match(ruleFor('.shell .workspace .gallery-item-card .photo-visual'), /aspect-ratio:\s*4 \/ 5/);
  assert.match(ruleFor('.shell .workspace .gallery-item-card .photo-collage-tile img'), /object-fit:\s*cover/);
  assert.match(css, /\.no-cover \.photo-collage::before/);
  assert.match(ruleFor('.shell .workspace .duplicate-post-card.selected'), /outline:/);
  assert.match(ruleFor('.detail-card.live'), /--media-accent:/);
  assert.notEqual(ruleFor('.photo-card.live'), ruleFor('.photo-card.video'));
  for (const type of ['live', 'video']) {
    assert.doesNotMatch(ruleFor('.photo-card.' + type), /(?:^|;)\s*(?:border|padding|animation):/);
    assert.match(html, new RegExp('class="photo-badge ' + type + ' photo-badge-corner"'));
  }
  assert.equal((html.match(/\{\{ media_marker\(\) \}\}/g) || []).length, 3);
});

test('edge shine runs only on pointer hover, once, and respects motion preferences', () => {
  assert.doesNotMatch(css, /\binfinite\b|video-border-flow/);
  const hover = blockFor('@media (hover: hover) and (pointer: fine)');
  const selector = 'html:not([data-performance-mode="low"]) .shell .workspace .photo-card:hover .photo-visual::before';
  assert.match(ruleFor(selector, hover), /animation:\s*gallery-edge-glint/);
  const reduced = blockFor('@media (prefers-reduced-motion: reduce) {');
  assert.match(ruleFor('.shell .workspace .photo-card:hover .photo-visual::before', reduced), /animation:\s*none/);
});

test('gallery, recent updates, duplicates and detail use media flags independently of source kind', () => {
  const context = vm.createContext({localStorage:{getItem:()=>null}, Date, Intl, URLSearchParams});
  vm.runInContext(fs.readFileSync(path.join(appRoot, 'static/app.js'), 'utf8'), context);
  const app = context.galleryApp();
  const articles = [...html.matchAll(/<article\b[\s\S]*?>/g)].map(match => match[0]);
  for (const className of ['photo-card gallery-item-card', 'photo-card recent-update-card', 'photo-card duplicate-post-card']) {
    const article = articles.find(value => value.includes(`class="${className}"`));
    const binding = article?.match(/:class="([^"]+)"/)?.[1];
    assert.ok(binding, `${className} lacks its media state binding`);
    for (const source_kind of ['up','site','xhs']) {
      for (const [has_livephoto, video_count] of [[false,0],[true,0],[false,1]]) {
        const item = {folder_name:`${source_kind}_sample`, source_kind, has_livephoto, video_count};
        const classes = vm.runInNewContext(`(${binding})`, {item, group:{signature:'group'}, stagedTrash:new Map(),
          isStandaloneVideoFolder:app.isStandaloneVideoFolder, galleryQualityFor:()=> 'small', duplicateKeepSelection:()=>item.folder_name});
        assert.equal(classes.live,has_livephoto,`${className}: ${source_kind} Live Photo flag`);
        assert.equal(classes.video,video_count > 0,`${className}: ${source_kind} video flag`);
        if (className.includes('duplicate')) assert.equal(classes.selected,true);
      }
    }
  }
  const detailBinding = articles.find(value => value.includes('class="detail-card"')).match(/:class="([^"]+)"/)[1];
  for (const livephoto of [null,{url:'forward.mp4'}]) {
    const classes = vm.runInNewContext(`(${detailBinding})`, {pair:{livephoto}, stagedPairTrash:new Map(), detailPairKey:()=> "post::1"});
    assert.equal(Boolean(classes.live),Boolean(livephoto));
  }
});

test('expanded recent cards stay painted through both sides of an undoable flip', () => {
  const selector = '.recent-update-grid.large-update .recent-update-card.deleted-placeholder-card:not(:has(.card-undo.undo-expired))';
  assert.match(ruleFor(selector), /content-visibility:\s*visible/);
});

test('detail shows the Live Photo badge only on the corresponding loaded tiles', () => {
  const thumb = html.split('<div class="detail-thumb"')[1].split('<div class="card-trash-zone')[0];
  const condition = thumb.match(/<template x-if="([^"]+)">\s*\{\{ live_photo_marker\(\) \}\}/)?.[1];
  assert.ok(condition, 'detail thumbnail needs its own Live Photo marker');
  const label = thumb.match(/:aria-label="([^"]+)"/)[1];
  const motion = {url:'forward.mp4'};
  for (const [livephoto, placeholder, expected] of [
    [motion, false, true], [null, false, false], [motion, true, false], [null, true, false],
  ]) {
    const context = {pair:{pair_index:2, livephoto, placeholder}};
    assert.equal(Boolean(vm.runInNewContext(condition, context)), expected);
    if (!placeholder) assert.equal(vm.runInNewContext(label, context).includes('实况照片'), expected);
  }
  assert.match(ruleFor('.detail-shell .detail-card .photo-badge-corner'), /pointer-events:\s*none/);
});
