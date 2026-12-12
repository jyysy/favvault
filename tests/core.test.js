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
    const img = (chunk.match(/<img src="([^"]+)"/) || [])[1] || '';
    const author = (chunk.match(/class="(?:name|UserLink-link)"[^>]*>([^<]+)</) || [])[1] || '';
    const excerpt = (chunk.match(/<p>([^<]+)<\/p>/) || [])[1] || '';
    const lines = [...chunk.matchAll(/>([^<]{2,})</g)].map((m) => m[1].trim()).filter(Boolean);
    for (const m of chunk.matchAll(/<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g)) {
      const text = m[2].replace(/<[^>]+>/g, '').trim();
      anchors.push({ href: m[1], text, title: text, author, excerpt, image: img, lines });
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
  assert.equal(r2.updated, 2);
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
  assert.match(files[0].content, /原链接：https:\/\/www\.xiaohongshu\.com\//);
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
  // page genuinely exhausted = the only complete scan
  assert.deepEqual(
    Core.collectStopDecision({ collectedCount: 42, stableRounds: 2 }),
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
