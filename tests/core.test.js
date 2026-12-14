'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Core = require('../src/core.js');

// --- tiny fixture parser: mimics what content.js collects from a real page ---
// Splits HTML into card chunks, then extracts anchors + img + author per chunk.
function anchorsFromFixture(file, cardMarker) {
  const html = fs.readFileSync(path.join(__dirname, 'fixtures', file), 'utf8');
  const chunks = html.split(cardMarker).slice(1);
  const anchors = [];
  // nav anchors (should be filtered out by cardsFromAnchors)
  const nav = html.split(cardMarker)[0];
  for (const m of nav.matchAll(/<a href="([^"]+)">([^<]*)<\/a>/g)) {
    anchors.push({ href: m[1], text: m[2], lines: [m[2]] });
  }
  for (const chunk of chunks) {
    // coverImage() in content.js skips author avatars; mirror that here
    const img = ([...chunk.matchAll(/<img([^>]*)src="([^"]+)"/g)]
      .find((m) => !/Avatar|avatar/.test(m[1])) || [])[2] || '';
    const author = (chunk.match(/class="(?:name|UserLink-link)"[^>]*>([^<]+)</) || [])[1] || '';
    const excerpt = (chunk.match(/<p>([^<]+)<\/p>/) || [])[1] || '';
    const lines = [...chunk.matchAll(/>([^<]{2,})</g)].map((m) => m[1].trim()).filter(Boolean);
    for (const m of chunk.matchAll(/<a([^>]*)href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g)) {
      const text = m[3].replace(/<[^>]+>/g, '').trim();
      // data-zone simulates content.js anchorZones() on a real page
      const zone = (m[1].match(/data-zone="(\w+)"/) || [])[1];
      const zones = zone ? {
        inAuthorZone: zone === 'author',
        inMetaZone: zone === 'meta',
        inTitleZone: zone === 'title',
        hasImage: /<img/.test(m[3]),
      } : undefined;
      anchors.push({ href: m[2], text, title: text, author, excerpt, image: img, lines, zones });
    }
  }
  return anchors;
}

const NOW = '2026-12-11T00:00:00.000Z';

test('detectPlatform', () => {
  assert.equal(Core.detectPlatform('https://www.xiaohongshu.com/user/profile/x'), 'xiaohongshu');
  assert.equal(Core.detectPlatform('https://www.zhihu.com/collections/mine'), 'zhihu');
  assert.equal(Core.detectPlatform('https://zhuanlan.zhihu.com/p/1'), 'zhihu');
  assert.equal(Core.detectPlatform('https://example.com/'), 'generic');
  assert.equal(Core.detectPlatform('not a url'), 'generic');
});

test('extractId filters non-content links', () => {
  assert.equal(Core.extractId('xiaohongshu', 'https://www.xiaohongshu.com/explore/abc123'), 'abc123');
  assert.equal(Core.extractId('xiaohongshu', 'https://www.xiaohongshu.com/user/profile/abc'), null);
  assert.equal(Core.extractId('xiaohongshu', 'https://www.xiaohongshu.com/explore'), null);
  assert.equal(Core.extractId('zhihu', 'https://www.zhihu.com/question/1/answer/2'), '1-2');
  assert.equal(Core.extractId('zhihu', 'https://zhuanlan.zhihu.com/p/99'), '99');
  assert.equal(Core.extractId('zhihu', 'https://www.zhihu.com/people/someone'), null);
});

test('xiaohongshu fixture: extracts 2 unique notes, drops nav + duplicates, strips token', () => {
  const anchors = anchorsFromFixture('xiaohongshu-favorites.html', 'note-item');
  const items = Core.cardsFromAnchors(anchors, 'xiaohongshu',
    'https://www.xiaohongshu.com/user/profile/me?tab=fav', NOW);
  assert.equal(items.length, 2);
  const salt = items.find((i) => i.title.includes('盐湖'));
  assert.ok(salt, 'salt-lake note present');
  assert.equal(salt.author, '旅行者小满');
  assert.equal(salt.image, 'https://example.com/img1.jpg');
  assert.ok(!salt.url.includes('xsec_token'), 'tracking token stripped from url');
  assert.equal(salt.key, 'xiaohongshu:65f1a2b3000000000c03abcd');
});

test('zhihu fixture: extracts answer + article + question', () => {
  const anchors = anchorsFromFixture('zhihu-favorites.html', 'List-item');
  const items = Core.cardsFromAnchors(anchors, 'zhihu',
    'https://www.zhihu.com/collections/mine', NOW);
  assert.equal(items.length, 3);
  assert.ok(items.some((i) => i.title.includes('学习写作') && i.author === '林小溪'));
  assert.ok(items.some((i) => i.url === 'https://zhuanlan.zhihu.com/p/99887766'));
});

test('generic fallback: unknown site links still collected', () => {
  const items = Core.cardsFromAnchors(
    [{ href: 'https://blog.example.com/posts/hello-world', text: 'Hello World 文章', lines: ['Hello World 文章'] },
     { href: 'https://blog.example.com/', text: '首页', lines: ['首页'] }],
    'generic', 'https://blog.example.com/favorites', NOW);
  assert.equal(items.length, 1);
  assert.equal(items[0].title, 'Hello World 文章');
});

test('mergeItems: incremental backup only adds new, keeps firstSeenAt', () => {
  const first = Core.cardsFromAnchors(
    anchorsFromFixture('xiaohongshu-favorites.html', 'note-item'),
    'xiaohongshu', 'https://www.xiaohongshu.com/', NOW);
  const r1 = Core.mergeItems([], first, { platform: 'xiaohongshu', scanComplete: true, now: NOW });
  assert.equal(r1.added, 2);
  assert.equal(r1.total, 2);

  // second backup: same 2 + 1 new
  const second = [...first, {
    key: 'xiaohongshu:newnote1', platform: 'xiaohongshu', id: 'newnote1',
    url: 'https://www.xiaohongshu.com/explore/newnote1', title: '新收藏的笔记',
    author: '某人', image: '', excerpt: '', firstSeenAt: '2026-12-12T00:00:00.000Z',
    lastSeenAt: '2026-12-12T00:00:00.000Z', possiblyDeleted: false,
  }];
  const r2 = Core.mergeItems(r1.items, second,
    { platform: 'xiaohongshu', scanComplete: true, now: '2026-12-12T00:00:00.000Z' });
  assert.equal(r2.added, 1);
  assert.equal(r2.seen, 3);
  assert.equal(r2.updated, 0, 'unchanged re-scan is seen, not updated');
  assert.equal(r2.total, 3);
  const old = r2.items.find((i) => i.title.includes('盐湖'));
  assert.equal(old.firstSeenAt, NOW, 'firstSeenAt preserved');
  assert.equal(old.lastSeenAt, '2026-12-12T00:00:00.000Z');
});

test('mergeItems: platform-deleted items are kept and flagged only on complete scan', () => {
  const first = Core.cardsFromAnchors(
    anchorsFromFixture('xiaohongshu-favorites.html', 'note-item'),
    'xiaohongshu', 'https://www.xiaohongshu.com/', NOW);
  const r1 = Core.mergeItems([], first, { now: NOW });
  // partial scan seeing only 1 of 2: must NOT flag (page may not have loaded all)
  const partial = Core.mergeItems(r1.items, [first[0]],
    { platform: 'xiaohongshu', scanComplete: false, now: NOW });
  assert.equal(partial.flagged, 0);
  assert.equal(partial.total, 2);
  // complete scan seeing only 1 of 2: the missing one is flagged but kept
  const complete = Core.mergeItems(r1.items, [first[0]],
    { platform: 'xiaohongshu', scanComplete: true, now: NOW });
  assert.equal(complete.flagged, 1);
  assert.equal(complete.total, 2, 'deleted-on-platform item still in local vault');
  assert.equal(complete.items.filter((i) => i.possiblyDeleted).length, 1);
});

test('searchItems: full-text + platform filter', () => {
  const items = [
    ...Core.cardsFromAnchors(anchorsFromFixture('xiaohongshu-favorites.html', 'note-item'),
      'xiaohongshu', 'https://www.xiaohongshu.com/', NOW),
    ...Core.cardsFromAnchors(anchorsFromFixture('zhihu-favorites.html', 'List-item'),
      'zhihu', 'https://www.zhihu.com/', NOW),
  ];
  assert.equal(Core.searchItems(items, '盐湖', 'all').length, 1);
  assert.equal(Core.searchItems(items, '写作', 'zhihu').length, 1);
  assert.equal(Core.searchItems(items, '写作', 'xiaohongshu').length, 0);
  assert.equal(Core.searchItems(items, '', 'all').length, 5);
  assert.equal(Core.searchItems(items, '旅行者 盐湖', 'all').length, 1, 'multi-word AND search');
});

test('markdown export: per-item files, platform folders, deduped filenames', () => {
  const items = Core.cardsFromAnchors(
    anchorsFromFixture('xiaohongshu-favorites.html', 'note-item'),
    'xiaohongshu', 'https://www.xiaohongshu.com/', NOW);
  const files = Core.itemsToMarkdownFiles([...items, { ...items[0], key: 'xiaohongshu:dup' }]);
  assert.equal(files.length, 3);
  assert.ok(files[0].name.startsWith('小红书/'));
  assert.ok(files[0].name.endsWith('.md'));
  assert.notEqual(files[0].name, files[2].name, 'duplicate titles get distinct filenames');
  assert.match(files[0].content, /# .+/);
  assert.match(files[0].content, /原链接：<https:\/\/www\.xiaohongshu\.com\//);
});

test('zip export: produces a valid zip container', () => {
  const zip = Core.createZip([
    { name: '小红书/测试.md', content: '# 你好\n内容' },
    { name: '知乎/另一篇.md', content: '# 标题\n正文' },
  ]);
  // local file header signature + end-of-central-directory signature
  assert.deepEqual([...zip.slice(0, 4)], [0x50, 0x4b, 0x03, 0x04]);
  const tail = zip.slice(zip.length - 22);
  assert.deepEqual([...tail.slice(0, 4)], [0x50, 0x4b, 0x05, 0x06]);
  const view = new DataView(tail.buffer, tail.byteOffset);
  assert.equal(view.getUint16(10, true), 2, 'two entries in central directory');
});

test('json export round-trips', () => {
  const items = Core.cardsFromAnchors(
    anchorsFromFixture('zhihu-favorites.html', 'List-item'),
    'zhihu', 'https://www.zhihu.com/', NOW);
  const parsed = JSON.parse(Core.itemsToJson(items, NOW));
  assert.equal(parsed.app, 'FavVault');
  assert.equal(parsed.count, 3);
  assert.equal(parsed.items.length, 3);
});

test('sanitizeFilename strips path-hostile characters', () => {
  assert.equal(Core.sanitizeFilename('a/b:c*d?e"f<g>h|i'), 'a b c d e f g h i');
  assert.equal(Core.sanitizeFilename('', 'fallback'), 'fallback');
});

// ---------- v0.2: collection pacing / stop / limit ----------

test('normalizeCollectOptions: defaults + clamping', () => {
  assert.deepEqual(Core.normalizeCollectOptions(), Core.COLLECT_DEFAULTS);
  assert.deepEqual(Core.normalizeCollectOptions(null), Core.COLLECT_DEFAULTS);
  assert.equal(Core.normalizeCollectOptions({ maxItems: 0 }).maxItems, 1);
  assert.equal(Core.normalizeCollectOptions({ maxItems: 99999 }).maxItems, 5000);
  assert.equal(Core.normalizeCollectOptions({ maxItems: 'abc' }).maxItems, 500);
  const o = Core.normalizeCollectOptions({ minDelayMs: 2000, maxDelayMs: 1000 });
  assert.ok(o.maxDelayMs >= o.minDelayMs, 'max delay never below min delay');
});

test('randomDelayMs: randomized within bounds, deterministic with injected rng', () => {
  const opts = { minDelayMs: 900, maxDelayMs: 1900 };
  assert.equal(Core.randomDelayMs(opts, () => 0), 900);
  assert.equal(Core.randomDelayMs(opts, () => 0.5), 1400);
  assert.ok(Core.randomDelayMs(opts, () => 0.999999) <= 1900);
  assert.equal(Core.randomDelayMs(opts, () => NaN), 900, 'bad rng falls back safely');
  const samples = new Set(Array.from({ length: 50 }, () => Core.randomDelayMs(opts)));
  assert.ok(samples.size > 10, 'delays actually vary (not a fixed metronome)');
  for (const v of samples) assert.ok(v >= 900 && v <= 1900);
});

test('collectStopDecision: cancelled / limit / complete / max-rounds', () => {
  // user stop wins over everything and is a partial scan
  assert.deepEqual(
    Core.collectStopDecision({ cancelled: true, collectedCount: 9999, stableRounds: 9 }),
    { stop: true, reason: 'cancelled', scanComplete: false });
  // hitting the single-run cap stops and is partial (no deletion flagging)
  assert.deepEqual(
    Core.collectStopDecision({ collectedCount: 500, maxItems: 500 }),
    { stop: true, reason: 'limit', scanComplete: false });
  // page genuinely exhausted = the only complete scan; 2 stable rounds
  // (the old threshold) is NOT enough — virtual lists batch-load slower
  assert.equal(Core.collectStopDecision(
    { collectedCount: 42, stableRounds: 2, stableMs: 3000 }).stop, false);
  assert.equal(Core.collectStopDecision(
    { collectedCount: 42, stableRounds: 4, stableMs: 1000 }).stop, false,
    'stable rounds without enough elapsed time is not complete');
  assert.deepEqual(
    Core.collectStopDecision({ collectedCount: 42, stableRounds: 4, stableMs: 6000 }),
    { stop: true, reason: 'complete', scanComplete: true });
  assert.deepEqual(
    Core.collectStopDecision({ collectedCount: 42, scanStable: true }),
    { stop: true, reason: 'complete', scanComplete: true });
  assert.deepEqual(
    Core.collectStopDecision({ collectedCount: 42, round: 60, maxRounds: 60 }),
    { stop: true, reason: 'max-rounds', scanComplete: false });
  assert.equal(Core.collectStopDecision({ collectedCount: 42, round: 3 }).stop, false);
  assert.equal(Core.collectStopDecision().stop, false, 'no state does not crash');
});

// ---------- v0.2: viewer filter / sort / cover degradation ----------

const VIEW_ITEMS = [
  { key: 'xiaohongshu:a', platform: 'xiaohongshu', id: 'a', title: '盐湖攻略', author: '小满',
    url: 'https://www.xiaohongshu.com/explore/a', image: 'https://example.com/a.jpg', excerpt: '',
    firstSeenAt: '2026-12-09T00:00:00.000Z', lastSeenAt: '2026-12-11T00:00:00.000Z', possiblyDeleted: false },
  { key: 'zhihu:b', platform: 'zhihu', id: 'b', title: '写作方法', author: '林小溪',
    url: 'https://www.zhihu.com/question/1/answer/2', image: '', excerpt: '',
    firstSeenAt: '2026-12-11T00:00:00.000Z', lastSeenAt: '2026-12-11T00:00:00.000Z', possiblyDeleted: false },
  { key: 'xiaohongshu:c', platform: 'xiaohongshu', id: 'c', title: '已被删的笔记', author: '',
    url: 'https://www.xiaohongshu.com/explore/c', image: 'not-a-url', excerpt: '',
    firstSeenAt: '2026-12-10T00:00:00.000Z', lastSeenAt: '2026-12-10T00:00:00.000Z', possiblyDeleted: true },
];

test('filterItems: status filter (deleted / alive) combines with platform + query', () => {
  assert.equal(Core.filterItems(VIEW_ITEMS, { status: 'deleted' }).length, 1);
  assert.equal(Core.filterItems(VIEW_ITEMS, { status: 'deleted' })[0].id, 'c');
  assert.equal(Core.filterItems(VIEW_ITEMS, { status: 'alive' }).length, 2);
  assert.equal(Core.filterItems(VIEW_ITEMS, { status: 'all' }).length, 3);
  assert.equal(Core.filterItems(VIEW_ITEMS, { platform: 'zhihu', status: 'deleted' }).length, 0);
  assert.equal(Core.searchItems(VIEW_ITEMS, '', 'all', 'deleted').length, 1,
    'searchItems status argument works too');
});

test('sortItems: backup time desc (default) / asc / confirmed / title', () => {
  assert.deepEqual(Core.sortItems(VIEW_ITEMS).map((i) => i.id), ['b', 'c', 'a']);
  assert.deepEqual(Core.sortItems(VIEW_ITEMS, 'backup-desc').map((i) => i.id), ['b', 'c', 'a']);
  assert.deepEqual(Core.sortItems(VIEW_ITEMS, 'backup-asc').map((i) => i.id), ['a', 'c', 'b']);
  assert.deepEqual(Core.sortItems(VIEW_ITEMS, 'confirmed-desc').map((i) => i.id), ['a', 'b', 'c']);
  assert.equal(Core.sortItems(VIEW_ITEMS, 'title').length, 3);
  assert.deepEqual(Core.sortItems(null), [], 'null input does not crash');
  assert.equal(Core.filterItems(VIEW_ITEMS, { sortBy: 'backup-asc' })[0].id, 'a');
});

test('coverState: image vs graceful placeholder degradation', () => {
  assert.deepEqual(Core.coverState(VIEW_ITEMS[0]),
    { kind: 'image', src: 'https://example.com/a.jpg' });
  const noCover = Core.coverState(VIEW_ITEMS[1]);
  assert.equal(noCover.kind, 'placeholder');
  assert.equal(noCover.label, '知乎');
  assert.equal(noCover.initial, '写');
  const badUrl = Core.coverState(VIEW_ITEMS[2]);
  assert.equal(badUrl.kind, 'placeholder', 'invalid image URL degrades, no broken img');
  assert.equal(Core.coverState({}).kind, 'placeholder');
  assert.equal(Core.coverState(null).initial, '藏');
  assert.equal(Core.coverState({ title: '（无标题）', platform: 'xiaohongshu' }).initial, '藏');
});

// ---------- v0.2: adapter robustness on broken cards ----------

test('xiaohongshu broken fixture: missing author/cover/title does not crash', () => {
  const anchors = anchorsFromFixture('xiaohongshu-broken.html', 'note-item');
  const items = Core.cardsFromAnchors(anchors, 'xiaohongshu',
    'https://www.xiaohongshu.com/user/profile/me?tab=fav', NOW);
  assert.equal(items.length, 3, 'bad href + profile link filtered, 3 notes kept');
  const empty = items.find((i) => i.id === 'brokennote0001');
  assert.equal(empty.title, '（无标题）');
  assert.equal(empty.author, '');
  assert.equal(empty.image, '');
  const titleOnly = items.find((i) => i.id === 'brokennote0002');
  assert.equal(titleOnly.title, '只有标题没有作者和封面的笔记');
  assert.equal(titleOnly.author, '');
  const badImg = items.find((i) => i.id === 'brokennote0003');
  assert.equal(badImg.image, '', 'javascript: cover URL is stripped');
});

test('zhihu broken fixture: missing author/title does not crash', () => {
  const anchors = anchorsFromFixture('zhihu-broken.html', 'List-item');
  const items = Core.cardsFromAnchors(anchors, 'zhihu',
    'https://www.zhihu.com/collections/mine', NOW);
  assert.equal(items.length, 3);
  assert.equal(items.find((i) => i.id === '111-222').title, '（无标题）');
  assert.equal(items.find((i) => i.id === '333').author, '');
  assert.equal(items.find((i) => i.id === '444').author, '');
});

test('cardsFromAnchors: malformed anchor objects never crash', () => {
  const items = Core.cardsFromAnchors([
    null, undefined, 42, 'string', {},
    { href: 12345 },
    { href: 'https://www.xiaohongshu.com/explore/oknote1', title: null, author: { name: 'x' },
      image: 999, lines: 'not-an-array', excerpt: ['array'] },
    { href: 'https://www.xiaohongshu.com/explore/oknote2', title: 2026, author: null,
      image: 'https://example.com/ok.jpg', lines: [null, 42, '真实标题行'] },
  ], 'xiaohongshu', 'https://www.xiaohongshu.com/', NOW);
  assert.equal(items.length, 2);
  const ok1 = items.find((i) => i.id === 'oknote1');
  assert.equal(ok1.title, '（无标题）');
  assert.equal(ok1.author, '', 'object author is not stringified');
  assert.equal(ok1.image, '');
  assert.equal(ok1.excerpt, '');
  const ok2 = items.find((i) => i.id === 'oknote2');
  assert.equal(ok2.image, 'https://example.com/ok.jpg');
  assert.ok(!ok2.title.includes('[object'), 'no [object Object] titles');
  assert.deepEqual(Core.cardsFromAnchors(null, 'zhihu', 'https://www.zhihu.com/', NOW), []);
});

// ---------- v0.3 (12-12): platform adapter polish ----------

test('extractId/canonical: zhihu standalone answer, xiaohongshu discovery->explore', () => {
  assert.equal(Core.extractId('zhihu', 'https://www.zhihu.com/answer/87654321'), '87654321');
  assert.equal(Core.extractId('zhihu', 'https://www.zhihu.com/collection/123'), null,
    'a collection itself is not collectable content');
  assert.equal(Core.extractId('zhihu', 'https://www.zhihu.com/topic/123'), null);
  assert.equal(
    Core.canonicalUrl('xiaohongshu', 'https://www.xiaohongshu.com/discovery/item/abc123?xsec_token=t'),
    'https://www.xiaohongshu.com/explore/abc123');
  assert.equal(
    Core.canonicalUrl('zhihu', 'https://www.zhihu.com/question/1/answer/2/'),
    'https://www.zhihu.com/question/1/answer/2', 'trailing slash dropped');
});

test('pickTitle: explicit title beats longer excerpt-like link text; chrome filtered', () => {
  assert.equal(Core.pickTitle({
    title: '真正的标题', text: '这是一段比标题长得多的正文摘要文字，整卡可点时链接文本就是它',
  }), '真正的标题');
  assert.equal(Core.pickTitle({ title: '阅读全文', text: '备用标题' }), '备用标题');
  assert.equal(Core.pickTitle({ ariaLabel: '无障碍标签标题', imageAlt: '笔记封面' }), '无障碍标签标题');
  assert.equal(Core.pickTitle({ imageAlt: '笔记封面', lines: ['卡片里的标题行'] }), '卡片里的标题行');
  assert.equal(Core.pickTitle({ title: '1.2万', lines: [] }), '（无标题）');
});

test('pickAuthor/pickExcerpt: date & chrome lines are not authors; excerpt cleaned', () => {
  assert.equal(Core.pickAuthor({ author: '林小溪 关注' }, '标题'), '林小溪');
  assert.equal(Core.pickAuthor({ lines: ['标题', '3天前', '老陈读书', '1.2万'] }, '标题'), '老陈读书');
  assert.equal(Core.pickAuthor({ lines: ['标题', '昨天'] }, '标题'), '');
  assert.equal(Core.pickExcerpt({ excerpt: '正文摘要…… 阅读全文' }, '标题', '作者'), '正文摘要……');
  assert.equal(Core.pickExcerpt({ excerpt: '标题' }, '标题', '作者'), '',
    'excerpt repeating the title is dropped');
  const long = '这是一行足够长的正文内容，用来模拟知乎卡片里的回答摘要文字部分。';
  assert.equal(Core.pickExcerpt({ lines: ['标题', '作者', long] }, '标题', '作者'), long);
  assert.equal(Core.pickExcerpt({ lines: ['标题', '作者', '1.2万'] }, '标题', '作者'), '',
    'xiaohongshu-style short lines yield no excerpt');
});

test('pickImageUrl: lazy-load candidates, srcset widest, protocol-relative', () => {
  assert.equal(Core.pickImageUrl(['data:image/gif;base64,R0lGOD', '//pic.example.com/a.jpg']),
    'https://pic.example.com/a.jpg');
  assert.equal(Core.pickImageUrl(['', null, 'javascript:alert(1)', 'https://example.com/ok.jpg']),
    'https://example.com/ok.jpg');
  assert.equal(
    Core.pickImageUrl(['https://example.com/s.jpg 200w, https://example.com/l.jpg 800w']),
    'https://example.com/l.jpg', 'srcset picks widest');
  assert.equal(Core.pickImageUrl([]), '');
  assert.equal(Core.pickImageUrl('https://example.com/one.jpg'), 'https://example.com/one.jpg');
  assert.deepEqual(Core.parseSrcset('a.jpg 1x, b.jpg 2x').map((e) => e.url), ['a.jpg', 'b.jpg']);
});

test('dedupeAnchors: token variants are one item, richest copy kept', () => {
  const seen = Core.dedupeAnchors([
    { href: 'https://www.xiaohongshu.com/explore/note1?xsec_token=aaa', text: '', lines: [] },
    { href: 'https://www.xiaohongshu.com/explore/note1?xsec_token=bbb',
      title: '完整标题', author: '作者', imageCandidates: ['https://example.com/c.jpg'], lines: ['完整标题'] },
    { href: 'https://www.xiaohongshu.com/discovery/item/note1', text: '完整标题', lines: [] },
    { href: 'https://www.xiaohongshu.com/user/profile/someone', text: '主页' },
    { href: 'https://www.xiaohongshu.com/explore/note2', title: '第二条' },
  ], 'xiaohongshu', 'https://www.xiaohongshu.com/user/profile/me?tab=fav');
  assert.equal(seen.size, 2, 'three links to note1 count once (progress/cap accuracy)');
  assert.equal(seen.get('xiaohongshu:note1').author, '作者', 'richest anchor wins');
  // accumulating into an existing map across scroll rounds
  Core.dedupeAnchors([{ href: '/explore/note3', title: '第三条' }],
    'xiaohongshu', 'https://www.xiaohongshu.com/', seen);
  assert.equal(seen.size, 3);
});

test('zhihu fixture excerpt now lands on the item (searchable/exportable)', () => {
  const items = Core.cardsFromAnchors(
    anchorsFromFixture('zhihu-favorites.html', 'List-item'),
    'zhihu', 'https://www.zhihu.com/collections/mine', NOW);
  const ans = items.find((i) => i.title.includes('学习写作'));
  assert.ok(ans.excerpt.includes('写作不是天赋'), 'excerpt extracted, was always empty before');
  assert.equal(Core.searchItems(items, '天赋', 'zhihu').length, 1, 'excerpt is searchable');
});

const VIEWER_ITEMS = [
  { key: 'x:1', platform: 'xiaohongshu', id: '1', title: '手冲咖啡入门', author: '小明',
    excerpt: '水温九十二度', url: 'https://www.xiaohongshu.com/explore/1',
    firstSeenAt: '2026-12-01T00:00:00Z', lastSeenAt: '2026-12-01T00:00:00Z' },
  { key: 'z:2', platform: 'zhihu', id: '2', title: '咖啡与睡眠', author: '小红',
    excerpt: '手冲 咖啡 分开写', url: 'https://www.zhihu.com/question/2',
    firstSeenAt: '2026-12-03T00:00:00Z', lastSeenAt: '2026-12-03T00:00:00Z',
    possiblyDeleted: true },
  { key: 'z:3', platform: 'zhihu', id: '3', title: '猫的日常', author: '小明',
    excerpt: '广告合作请私信', url: 'https://www.zhihu.com/question/3',
    firstSeenAt: '2026-12-02T00:00:00Z', lastSeenAt: '2026-12-02T00:00:00Z' },
];

test('parseQuery/search: quoted phrase, exclusion, field filters', () => {
  assert.deepEqual(Core.parseQuery('"手冲咖啡" -广告 作者：小明').include,
    [{ term: '手冲咖啡', field: null }, { term: '小明', field: 'author' }]);
  assert.deepEqual(Core.parseQuery('-广告').exclude, [{ term: '广告', field: null }]);
  // phrase must match as a whole: item 2 has the words split, item 1 has the phrase
  assert.deepEqual(Core.searchItems(VIEWER_ITEMS, '"手冲咖啡"').map((i) => i.id), ['1']);
  assert.deepEqual(Core.searchItems(VIEWER_ITEMS, '咖啡 -睡眠').map((i) => i.id), ['1']);
  assert.deepEqual(Core.searchItems(VIEWER_ITEMS, 'author:小明').map((i) => i.id), ['1', '3']);
  assert.deepEqual(Core.searchItems(VIEWER_ITEMS, '标题：猫').map((i) => i.id), ['3']);
  assert.deepEqual(Core.searchItems(VIEWER_ITEMS, 'platform:知乎').map((i) => i.id), ['2', '3']);
  assert.equal(Core.searchItems(VIEWER_ITEMS, '作者：不存在').length, 0);
  // unknown field prefix is searched literally, never silently dropped
  assert.equal(Core.parseQuery('foo:bar').include[0].term, 'foo:bar');
});

test('relevance sort: title hit beats excerpt hit; no query falls back to newest', () => {
  const ranked = Core.filterItems(VIEWER_ITEMS, { query: '咖啡', sortBy: 'relevance' });
  assert.deepEqual(ranked.map((i) => i.id), ['2', '1'],
    'title-start hit (咖啡与睡眠) outranks title-middle hit (手冲咖啡入门)');
  assert.ok(Core.relevanceScore(VIEWER_ITEMS[0], '手冲') >
    Core.relevanceScore(VIEWER_ITEMS[1], '手冲'), 'title hit beats excerpt hit');
  assert.deepEqual(
    Core.filterItems(VIEWER_ITEMS, { query: '', sortBy: 'relevance' }).map((i) => i.id),
    ['2', '3', '1'], 'empty query = backup-desc');
});

test('highlightSegments: longest term wins, no overlap, case-insensitive', () => {
  assert.deepEqual(Core.highlightSegments('手冲咖啡真好喝', '咖啡 手冲咖啡'), [
    { text: '手冲咖啡', hit: true }, { text: '真好喝', hit: false }]);
  assert.deepEqual(Core.highlightSegments('Hello hello', 'HELLO'), [
    { text: 'Hello', hit: true }, { text: ' ', hit: false }, { text: 'hello', hit: true }]);
  assert.deepEqual(Core.highlightSegments('<script>', 'script'), [
    { text: '<', hit: false }, { text: 'script', hit: true }, { text: '>', hit: false }],
    'segments stay raw; viewer escapes each before <mark>');
  assert.deepEqual(Core.highlightSegments('无命中', ''), [{ text: '无命中', hit: false }]);
  assert.deepEqual(Core.highlightSegments('', '猫'), []);
});

test('paginate/facetCounts: viewer pages a large library, stats break down', () => {
  const many = Array.from({ length: 250 }, (_, i) => ({ ...VIEWER_ITEMS[0], id: String(i) }));
  const page = Core.paginate(many, 100, 100);
  assert.equal(page.visible.length, 100);
  assert.equal(page.hasMore, true);
  assert.equal(page.nextShown, 200);
  assert.equal(Core.paginate(many, 9999, 100).shown, 250, 'clamped to total');
  assert.equal(Core.paginate([], 100, 100).hasMore, false);
  const facets = Core.facetCounts(VIEWER_ITEMS);
  assert.deepEqual(facets.byPlatform, { xiaohongshu: 1, zhihu: 2 });
  assert.equal(facets.deleted, 1);
  assert.equal(facets.authorCount, 2);
});

// ---------- v0.5: export / incremental / import ----------
test('mergeItems: refreshed fields win, updated counts only real changes', () => {
  const base = [{ key: 'xiaohongshu:a1', platform: 'xiaohongshu', id: 'a1',
    url: 'https://www.xiaohongshu.com/explore/a1', title: '旧标题', author: '旧名字',
    image: '', excerpt: '', firstSeenAt: NOW, lastSeenAt: NOW, possiblyDeleted: true }];
  const again = [{ ...base[0], title: '新标题', author: '新名字',
    image: 'https://example.com/c.jpg', possiblyDeleted: false }];
  const r = Core.mergeItems(base, again, { now: '2026-12-14T00:00:00.000Z' });
  assert.equal(r.added, 0);
  assert.equal(r.updated, 1, 'title/author/cover/deleted-flag changed');
  assert.equal(r.seen, 1);
  assert.equal(r.items[0].title, '新标题', 'platform-side rename refreshes local copy');
  assert.equal(r.items[0].author, '新名字');
  assert.equal(r.items[0].firstSeenAt, NOW);
  assert.equal(r.items[0].possiblyDeleted, false, 'seen again clears deleted flag');
  // identical re-scan: seen but not updated; placeholder title never overwrites
  const r2 = Core.mergeItems(r.items,
    [{ ...again[0], title: '（无标题）', author: '', image: '' }],
    { now: '2026-12-14T01:00:00.000Z' });
  assert.equal(r2.updated, 0);
  assert.equal(r2.items[0].title, '新标题');
  assert.equal(r2.items[0].author, '新名字', 'empty incoming field keeps stored value');
});

test('mergeItems: duplicate/malformed incoming counted once, identity rebuilt', () => {
  const dup = { key: 'fake:key', platform: 'zhihu', id: '999',
    url: 'https://www.zhihu.com/question/42/answer/7', title: '回答',
    author: '', image: '', excerpt: '', firstSeenAt: NOW, lastSeenAt: NOW };
  const r = Core.mergeItems([null, { nope: true }], [dup, dup, null, { title: '无身份' }],
    { now: NOW });
  assert.equal(r.added, 1);
  assert.equal(r.total, 1);
  assert.equal(r.items[0].key, 'zhihu:42-7', 'key rebuilt from URL, fake key discarded');
});

test('import mode: earliest firstSeen, latest lastSeen, deleted flag survives', () => {
  const existing = [{ key: 'zhihu:42-7', platform: 'zhihu', id: '42-7',
    url: 'https://www.zhihu.com/question/42/answer/7', title: '回答', author: '',
    image: '', excerpt: '', firstSeenAt: '2026-12-10T00:00:00.000Z',
    lastSeenAt: '2026-12-12T00:00:00.000Z', possiblyDeleted: true }];
  const imported = [{ ...existing[0], firstSeenAt: '2026-11-01T00:00:00.000Z',
    lastSeenAt: '2026-11-02T00:00:00.000Z', possiblyDeleted: false }];
  const r = Core.mergeItems(existing, imported,
    { mode: 'import', now: '2026-12-14T00:00:00.000Z' });
  assert.equal(r.items[0].firstSeenAt, '2026-11-01T00:00:00.000Z');
  assert.equal(r.items[0].lastSeenAt, '2026-12-12T00:00:00.000Z',
    'import does not fabricate a fresh platform confirmation');
  assert.equal(r.items[0].possiblyDeleted, true);
});

test('parseImportJson: round-trip, bare array, broken entries skipped, junk rejected', () => {
  const items = Core.cardsFromAnchors(
    anchorsFromFixture('zhihu-favorites.html', 'List-item'),
    'zhihu', 'https://www.zhihu.com/', NOW);
  const back = Core.parseImportJson(Core.itemsToJson(items, NOW));
  assert.equal(back.items.length, 3);
  assert.equal(back.skipped, 0);
  assert.deepEqual(back.items.map((i) => i.key).sort(),
    items.map((i) => i.key).sort(), 'export -> import identity preserved');
  const bare = Core.parseImportJson(JSON.stringify([items[0], { title: '坏条目' }, null]));
  assert.equal(bare.items.length, 1);
  assert.equal(bare.skipped, 2);
  assert.throws(() => Core.parseImportJson('not json'), /不是有效的 JSON/);
  assert.throws(() => Core.parseImportJson('{"app":"Other","items":[]}'), /不是 FavVault/);
  assert.throws(() => Core.parseImportJson('{"hello":1}'), /没有找到收藏列表/);
  // javascript: URLs never survive import
  const evil = Core.parseImportJson(JSON.stringify([{ platform: 'zhihu', id: '1',
    url: 'javascript:alert(1)', title: 'x' }]));
  assert.equal(evil.items.length, 0);
  assert.equal(evil.skipped, 1);
});

test('markdown export v0.5: frontmatter, index file, safe links', () => {
  const items = [
    { key: 'xiaohongshu:a1', platform: 'xiaohongshu', id: 'a1',
      url: 'https://www.xiaohongshu.com/explore/a1', title: '标题: 带"引号"',
      author: '小满', image: 'https://example.com/a(1).jpg', excerpt: '摘要',
      firstSeenAt: NOW, lastSeenAt: NOW, possiblyDeleted: true },
    { key: 'zhihu:9', platform: 'zhihu', id: '9',
      url: 'https://www.zhihu.com/question/9', title: '知乎问题', author: '',
      image: '', excerpt: '', firstSeenAt: NOW, lastSeenAt: NOW },
  ];
  const files = Core.itemsToMarkdownFiles(items, { index: true, exportedAt: NOW });
  assert.equal(files.length, 3);
  const md = files[0].content;
  assert.ok(md.startsWith('---\ntitle: "标题: 带\\"引号\\""'), 'YAML frontmatter escaped');
  assert.match(md, /possibly_deleted_on_platform: true/);
  assert.match(md, /原链接：<https:\/\/www\.xiaohongshu\.com\/explore\/a1>/);
  assert.match(md, /!\[\]\(<https:\/\/example\.com\/a\(1\)\.jpg>\)/,
    'parenthesised image URL stays a valid markdown link');
  const index = files[2];
  assert.equal(index.name, '索引.md');
  assert.match(index.content, /共 2 条/);
  assert.match(index.content, /## 小红书/);
  assert.match(index.content, /## 知乎/);
  assert.ok(index.content.includes(encodeURIComponent(files[0].name.split('/')[1])),
    'index links to the actual (deduped) filename');
  assert.equal(Core.itemsToMarkdownFiles(items).length, 2, 'no index unless asked');
});

test('exportFilename: dated, filtered subset labelled', () => {
  assert.equal(Core.exportFilename('markdown', '2026-12-14T10:00:00Z', false),
    'favvault-markdown-2026-12-14.zip');
  assert.equal(Core.exportFilename('json', '2026-12-14T10:00:00Z', true),
    'favvault-2026-12-14-筛选结果.json');
  assert.equal(Core.sanitizeFilename('标题...   '), '标题',
    'trailing dots/spaces stripped for Windows');
});

// ---------- v0.6: real-device smoke-test fixes (2026-12-14) ----------

test('isCardClassNames: exact card tokens only, never *-title/*-meta (P1-1)', () => {
  assert.equal(Core.isCardClassNames('zhihu', 'ContentItem AnswerItem'), true);
  assert.equal(Core.isCardClassNames('zhihu', ['List-item']), true);
  assert.equal(Core.isCardClassNames('zhihu', 'ContentItem-title'), false,
    'title sub-element is not the card (author/excerpt live outside it)');
  assert.equal(Core.isCardClassNames('zhihu', 'ContentItem-meta'), false);
  assert.equal(Core.isCardClassNames('xiaohongshu', 'note-item'), true);
  assert.equal(Core.isCardClassNames('xiaohongshu', 'note-item-title'), false);
  assert.equal(Core.isCardClassNames('zhihu', ''), false);
  assert.equal(Core.isCardClassNames('zhihu', null), false);
});

test('content.js: no substring card selectors, scrolls to top first (P1-1/P1-3)', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'content.js'), 'utf8');
  assert.ok(!/cardSelector:[^\n]*\[class\*=/.test(src),
    'substring card selector caused author/excerpt loss');
  assert.match(src, /cardSelector: 'div\.ContentItem/);
  assert.match(src, /window\.scrollTo\(0, 0\)/, 'collection starts from the top');
  assert.match(src, /updateScanStability/, 'stability-gated completion');
  assert.match(src, /AuthorInfo/, 'author-zone exclusion present');
});

test('zhihu real fixture: authors + excerpts kept, badge question link dropped (P1-1/P1-2)', () => {
  const anchors = anchorsFromFixture('zhihu-real.html', 'List-item');
  const items = Core.cardsFromAnchors(anchors, 'zhihu',
    'https://www.zhihu.com/collections/mine', NOW);
  assert.equal(items.length, 3,
    '2 answers + 1 question; author badge /question/48510028 not collected');
  const a1 = items.find((i) => i.id === '1001-2001');
  assert.equal(a1.author, '上善若水', 'author read from whole card, not title element');
  assert.ok(a1.excerpt.includes('拆小'), 'excerpt kept');
  assert.notEqual(a1.image, 'https://example.com/avatar1.jpg', 'avatar is not the cover');
  const a2 = items.find((i) => i.id === '1002-2002');
  assert.equal(a2.author, '程序锅');
  assert.ok(a2.excerpt.includes('最小例子'));
  const q = items.find((i) => i.id === '3003');
  assert.ok(q && q.title.includes('小习惯'),
    'genuine question favorite (title-zone link) still collected');
  assert.ok(!items.some((i) => i.title.includes('北京邮电大学')),
    'author badge text never becomes a favorite');
});

test('shouldCollectAnchor: zone rules per platform (P1-2)', () => {
  const badge = 'https://www.zhihu.com/question/48510028';
  assert.equal(Core.shouldCollectAnchor('zhihu', badge,
    { inAuthorZone: true, inTitleZone: false }), false);
  assert.equal(Core.shouldCollectAnchor('zhihu', badge,
    { inMetaZone: true, inTitleZone: false }), false);
  assert.equal(Core.shouldCollectAnchor('zhihu',
    'https://www.zhihu.com/question/3003', { inTitleZone: true }), true,
    'question favorite from title zone kept');
  assert.equal(Core.shouldCollectAnchor('zhihu',
    'https://www.zhihu.com/question/3003', { inTitleZone: false, hasImage: true }), false,
    'bare question link outside title zone dropped even with image');
  assert.equal(Core.shouldCollectAnchor('zhihu',
    'https://www.zhihu.com/question/1/answer/2', { inTitleZone: true }), true);
  assert.equal(Core.shouldCollectAnchor('zhihu',
    'https://www.zhihu.com/question/1/answer/2', { hasImage: true }), true,
    'cover-image answer link kept');
  assert.equal(Core.shouldCollectAnchor('zhihu',
    'https://www.zhihu.com/question/1/answer/2', {}), false,
    'answer mention inside excerpt (no title/cover) dropped');
  assert.equal(Core.shouldCollectAnchor('xiaohongshu',
    'https://www.xiaohongshu.com/explore/abc', { inAuthorZone: true }), false);
  assert.equal(Core.shouldCollectAnchor('xiaohongshu',
    'https://www.xiaohongshu.com/explore/abc', {}), true);
  assert.equal(Core.shouldCollectAnchor('zhihu', badge, undefined), true,
    'no zone info keeps legacy behavior');
  // dedupe path enforces the same rule (progress/cap counts stay clean)
  const seen = Core.dedupeAnchors([
    { href: badge, text: '北京邮电大学 工学硕士', zones: { inAuthorZone: true } },
    { href: 'https://www.zhihu.com/question/3003', text: '小习惯',
      zones: { inTitleZone: true } },
  ], 'zhihu', 'https://www.zhihu.com/collections/mine');
  assert.equal(seen.size, 1);
});

test('updateScanStability: batch-loading virtual list never fakes complete (P1-3)', () => {
  const obs = (over) => ({ height: 10000, count: 94, atBottom: true,
    loading: false, endMarker: false, elapsedMs: 1400, ...over });
  let s = Core.updateScanStability(null, obs());
  assert.equal(s.complete, false);
  s = Core.updateScanStability(s, obs());
  s = Core.updateScanStability(s, obs());
  assert.equal(s.stableRounds, 2);
  assert.equal(s.complete, false,
    'old rule completed here at 94 items; real total was 355+');
  // next batch arrives: count jumps while height stays (virtual recycling)
  s = Core.updateScanStability(s, obs({ count: 154 }));
  assert.equal(s.stableRounds, 0, 'count growth resets stability');
  // height grows before items render: also resets
  s = Core.updateScanStability(s, obs({ count: 154 }));
  s = Core.updateScanStability(s, obs({ count: 154, height: 14000 }));
  assert.equal(s.stableRounds, 0, 'height growth resets stability');
  // loading indicator visible: resets even if nothing else changed
  s = Core.updateScanStability(s, obs({ count: 154, height: 14000 }));
  s = Core.updateScanStability(s, obs({ count: 154, height: 14000, loading: true }));
  assert.equal(s.stableRounds, 0, 'loading indicator resets stability');
  // not at bottom: never stable
  s = Core.updateScanStability(s, obs({ count: 154, height: 14000, atBottom: false }));
  assert.equal(s.stableRounds, 0);
  // genuinely exhausted: 4 stable observations spanning >= 5s completes
  for (let i = 0; i < 4; i++) {
    s = Core.updateScanStability(s, obs({ count: 355, height: 20000, elapsedMs: 1400 }));
  }
  assert.equal(s.stableRounds, 3, 'first observation at new height/count is the baseline');
  assert.equal(s.complete, false);
  s = Core.updateScanStability(s, obs({ count: 355, height: 20000, elapsedMs: 1400 }));
  assert.equal(s.complete, true, 'normal bottom still completes (~5-8s of stability)');
});

test('updateScanStability: end marker shortens, short page completes (P1-3)', () => {
  const obs = (over) => ({ height: 2000, count: 12, atBottom: true,
    loading: false, endMarker: true, elapsedMs: 1200, ...over });
  let s = Core.updateScanStability(null, obs());
  s = Core.updateScanStability(s, obs());
  assert.equal(s.complete, false, 'one stable observation is not enough');
  s = Core.updateScanStability(s, obs());
  assert.equal(s.complete, true, '没有更多 marker + 2 stable obs / >=2s completes');
  // without marker, fast observations still need the full time window
  let t = Core.updateScanStability(null, obs({ endMarker: false, elapsedMs: 300 }));
  for (let i = 0; i < 5; i++) {
    t = Core.updateScanStability(t, obs({ endMarker: false, elapsedMs: 300 }));
  }
  assert.ok(t.stableRounds >= 4);
  assert.equal(t.complete, false, 'rounds alone without elapsed time do not complete');
});

test('pickTitle: author name is not a title when other text exists (P3-1)', () => {
  assert.equal(Core.pickTitle({
    title: '姜墨颜', text: '姜墨颜', author: '姜墨颜',
    lines: ['姜墨颜', '真正的笔记标题在这里', '1.2万'],
  }), '真正的笔记标题在这里');
  assert.equal(Core.pickTitle({
    title: '姜墨颜', author: '姜墨颜', lines: ['姜墨颜'],
  }), '姜墨颜', 'nothing else available: keep, do not blank the title');
  assert.equal(Core.pickTitle({
    title: '正常标题', author: '姜墨颜', lines: ['姜墨颜', '正常标题'],
  }), '正常标题', 'real title unaffected');
  const items = Core.cardsFromAnchors([{
    href: 'https://www.xiaohongshu.com/explore/note9',
    title: '姜墨颜', text: '姜墨颜', author: '姜墨颜',
    lines: ['姜墨颜', '盐湖边的日落太美了', '328'],
  }], 'xiaohongshu', 'https://www.xiaohongshu.com/user/profile/me?tab=fav', NOW);
  assert.equal(items[0].title, '盐湖边的日落太美了');
  assert.equal(items[0].author, '姜墨颜');
});
