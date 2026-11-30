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

test('glass and compact layout rules cannot flatten media frames or cancel the normal video flow', () => {
  for (const url of stylesheetUrls.filter(url => url !== '/static/media-frames.css')) {
    const source = fs.readFileSync(path.join(appRoot, 'static', path.basename(url)), 'utf8');
    for (const rule of leafRules(source)) {
      if (!rule.selectors.some(selector => /\.(?:photo-card|detail-card)\.(?:live|video)\b/.test(selector))) continue;
      assert.doesNotMatch(rule.declarations, /(?:^|;)\s*(?:background|border|animation)(?:-[a-z-]+)?\s*:/,
        `${url}: ${rule.selectors.join(', ')} overwrites the media identity layer`);
    }
  }
});

test('blue-violet and orange-white frames retain distinct palettes, 3.2px width and hover visibility', () => {
  const live = ruleFor('.detail-card.live');
  const video = ruleFor('.photo-card.video');
  assert.match(live, /#20bce0, #4282f5, #7253ee, #a44de0, #d386f4/);
  assert.match(video, /#f59e0b, #fff7ed, #fb923c, #ffffff, #c2410c, #fff7ed/);
  for (const declarations of [live, video]) {
    assert.match(declarations, /linear-gradient\(var\(--surface-strong\), var\(--surface-strong\)\) padding-box/);
    assert.match(declarations, /border-box/);
    assert.match(declarations, /border:\s*3\.2px solid transparent/);
  }
  assert.match(video, /animation:\s*video-border-flow 8s ease-in-out infinite alternate/);
  assert.match(ruleFor('.photo-card.video.is-appearing'), /card-fade-in[^;]+video-border-flow 8s ease-in-out infinite alternate/);
  for (const selector of ['.photo-card.live:hover', '.photo-card.video:hover', '.detail-card.live:hover',
    '.duplicate-post-card.selected.live', '.duplicate-post-card.selected.video']) {
    assert.match(ruleFor(selector), /border-color:\s*transparent/);
  }
});

test('explicit low power and reduced motion stop movement while leaving both colored frame layers intact', () => {
  const low = ruleFor('html[data-performance-preference="low"] .photo-card.video');
  const reduced = blockFor('@media (prefers-reduced-motion: reduce)');
  for (const declarations of [low, ruleFor('.photo-card.video', reduced), ruleFor('.photo-card.video.is-appearing', reduced)]) {
    assert.match(declarations, /animation:\s*none/);
    assert.doesNotMatch(declarations, /(?:background|border)(?:-[a-z-]+)?\s*:/);
  }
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
        const classes = vm.runInNewContext(`(${binding})`, {item, group:{signature:'group'},
          isStandaloneVideoFolder:app.isStandaloneVideoFolder, galleryQualityFor:()=> 'small', duplicateKeepSelection:()=>item.folder_name});
        assert.equal(classes.live,has_livephoto,`${className}: ${source_kind} Live Photo flag`);
        assert.equal(classes.video,video_count > 0,`${className}: ${source_kind} video flag`);
        if (className.includes('duplicate')) assert.equal(classes.selected,true);
      }
    }
  }
  const detailBinding = articles.find(value => value.includes('class="detail-card"')).match(/:class="([^"]+)"/)[1];
  for (const livephoto of [null,{url:'forward.mp4'}]) {
    const classes = vm.runInNewContext(`(${detailBinding})`, {pair:{livephoto}});
    assert.equal(Boolean(classes.live),Boolean(livephoto));
  }
});
