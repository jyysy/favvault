/*
 * FavVault core logic — pure functions, no browser APIs.
 * Shared by the extension (content/background/viewer) and Node tests.
 * In the browser it attaches to `self.FavVaultCore`; in Node it uses module.exports.
 */
(function (global) {
  'use strict';

  // ---------- platform detection ----------
  function detectPlatform(url) {
    try {
      const host = new URL(url).hostname;
      if (/(^|\.)xiaohongshu\.com$/.test(host)) return 'xiaohongshu';
      if (/(^|\.)zhihu\.com$/.test(host)) return 'zhihu';
      return 'generic';
    } catch {
      return 'generic';
    }
  }

  const PLATFORM_LABEL = { xiaohongshu: '小红书', zhihu: '知乎', generic: '其他' };

  // ---------- id extraction ----------
  // Returns a stable content id for a URL, or null if the URL is not a
  // piece of collectable content (nav links, profile pages, etc.).
  function extractId(platform, url) {
    let u;
    try { u = new URL(url); } catch { return null; }
    const path = u.pathname;
    if (platform === 'xiaohongshu') {
      // /explore/<id>  or  /discovery/item/<id>
      let m = path.match(/^\/(?:explore|discovery\/item)\/([A-Za-z0-9]+)/);
      if (m) return m[1];
      return null;
    }
    if (platform === 'zhihu') {
      let m =
        path.match(/^\/question\/(\d+)\/answer\/(\d+)/) ||
        path.match(/^\/question\/(\d+)/) ||
        path.match(/^\/answer\/(\d+)/) ||       // standalone answer link
        path.match(/^\/p\/(\d+)/) ||            // zhuanlan article (www.zhihu.com/p/…)
        path.match(/^\/pin\/(\d+)/) ||          // 想法
        path.match(/^\/zvideo\/(\d+)/);
      if (m) return m.slice(1).join('-');
      if (u.hostname === 'zhuanlan.zhihu.com') {
        m = path.match(/^\/p\/(\d+)/);
        if (m) return m[1];
      }
      return null;
    }
    // generic: any http(s) link with a non-trivial path counts
    if (!/^https?:$/.test(u.protocol)) return null;
    if (path === '/' || path.length < 2) return null;
    return u.hostname + path;
  }

  function canonicalUrl(platform, url) {
    try {
      const u = new URL(url);
      // Drop tracking/query params; keep origin + path only.
      let path = u.pathname.replace(/\/+$/, '') || '/';
      // Same Xiaohongshu note reachable via old /discovery/item/ and new
      // /explore/ links; store one canonical form so exports don't split.
      if (platform === 'xiaohongshu') {
        path = path.replace(/^\/discovery\/item\//, '/explore/');
      }
      return u.origin + path;
    } catch {
      return url;
    }
  }

  /*
   * Is this element's class list a whole favorite card (not a sub-element)?
   * Real-device P1: a substring selector like [class*="ContentItem"] also
   * matches .ContentItem-title / .ContentItem-meta, so closest() stopped at
   * the title element and author/excerpt (siblings under the real card)
   * were lost. Exact class tokens only: "ContentItem" yes,
   * "ContentItem-title" no.
   */
  function isCardClassNames(platform, classNames) {
    const tokens = (Array.isArray(classNames) ? classNames
      : String(classNames == null ? '' : classNames).split(/\s+/)).filter(Boolean);
    if (platform === 'zhihu') return tokens.includes('ContentItem') || tokens.includes('List-item');
    if (platform === 'xiaohongshu') return tokens.includes('note-item');
    return false;
  }

  /*
   * Should this anchor be collected as a favorite?
   * zones = where the anchor sits inside its card, as detected by the
   * content script: { inAuthorZone, inMetaZone, inTitleZone, hasImage }.
   * Real-device P1: a Zhihu author's badge/avatar link can point at a
   * /question/<id> URL, so author/meta-zone links are never content, and a
   * bare question link only counts from the card's title zone (a favorited
   * question's own link lives there). Answer/article links must come from
   * the title zone or a cover image, not from mentions inside the excerpt.
   * Anchors without zone info (older callers/tests) keep the old behavior.
   */
  function shouldCollectAnchor(platform, url, zones) {
    if (!extractId(platform, url)) return false;
    if (!zones || typeof zones !== 'object') return true;
    if (zones.inAuthorZone || zones.inMetaZone) return false;
    if (platform !== 'zhihu') return true;
    let path = '';
    try { path = new URL(url).pathname; } catch { return false; }
    if (/^\/question\/\d+\/?$/.test(path)) return !!zones.inTitleZone;
    return !!(zones.inTitleZone || zones.hasImage);
  }

  function cleanText(s) {
    // Cards on real pages can have missing / non-string fields; never crash
    // and never render "[object Object]" into a title or author.
    if (typeof s !== 'string' && typeof s !== 'number') return '';
    return String(s).replace(/\s+/g, ' ').trim();
  }

  // Only http(s) cover URLs are kept; anything else (empty, javascript:,
  // data: placeholders, relative junk, non-string) becomes '' so the viewer
  // shows a placeholder. Protocol-relative //host/path is normalized.
  function cleanImageUrl(s) {
    let v = cleanText(s);
    if (!v) return '';
    if (v.startsWith('//')) v = 'https:' + v;
    try {
      const u = new URL(v);
      return (u.protocol === 'http:' || u.protocol === 'https:') ? v : '';
    } catch {
      return '';
    }
  }

  // Parse an <img srcset> value into [{url, width}] (width 0 when unknown).
  function parseSrcset(srcset) {
    if (typeof srcset !== 'string') return [];
    return srcset.split(',').map((part) => {
      const bits = part.trim().split(/\s+/).filter(Boolean);
      if (!bits.length) return null;
      const w = bits[1] && /^(\d+)w$/.test(bits[1]) ? Number(bits[1].slice(0, -1)) : 0;
      const x = bits[1] && /^([\d.]+)x$/.test(bits[1]) ? Number(bits[1].slice(0, -1)) * 400 : 0;
      return { url: bits[0], width: w || x };
    }).filter(Boolean);
  }

  /*
   * Pick the best cover from lazy-load candidates. Real cards often have a
   * data: placeholder in src and the real image in data-src / srcset /
   * currentSrc, so candidates are tried in order and srcset's widest wins.
   * candidates: array of strings (url or srcset) — first usable http(s) wins,
   * except a srcset contributes its widest entry.
   */
  function pickImageUrl(candidates) {
    for (const c of Array.isArray(candidates) ? candidates : [candidates]) {
      if (typeof c !== 'string' || !c.trim()) continue;
      if (/\s\d+w\b|\s[\d.]+x\b/.test(c) && c.includes(',')) {
        const entries = parseSrcset(c)
          .map((e) => ({ ...e, url: cleanImageUrl(e.url) }))
          .filter((e) => e.url)
          .sort((a, b) => b.width - a.width);
        if (entries.length) return entries[0].url;
        continue;
      }
      const v = cleanImageUrl(c);
      if (v) return v;
    }
    return '';
  }

  // Card chrome that must never become a title/author.
  const CHROME_RE = /^(阅读全文|展开阅读|查看全文|赞同|反对|评论|收藏|分享|关注|已关注|点赞|喜欢|转发|更多|\.\.\.|…)$/;
  const COUNT_RE = /^\d+(\.\d+)?[万wWkK]?$/;
  const DATE_RE = /^(\d+\s*(分钟|小时|天|周|个月|年)前|昨天|前天|刚刚|\d{4}[-/]\d{1,2}[-/]\d{1,2}|\d{1,2}[-/]\d{1,2})$/;

  // Heuristic title pick. The adapter's explicit title element wins over
  // link text (a whole-card link's text is often the excerpt, longer than
  // the real title); aria-label / image alt are fallbacks, then card lines.
  // A candidate equal to the author name is almost always the author line
  // leaking into the title slot (real-device P3: notes titled with the
  // author's own name), so other candidates/lines win first; the author
  // name is only kept when nothing else exists.
  function pickTitle(anchor) {
    anchor = anchor && typeof anchor === 'object' ? anchor : {};
    const author = cleanText(anchor.author).replace(/\s*(关注|已关注)$/, '').trim();
    const usable = (t) => t && t.length >= 2 && !COUNT_RE.test(t) && !CHROME_RE.test(t) &&
      !/^(笔记封面|封面|图片|image|cover)$/i.test(t);
    let authorFallback = '';
    for (const field of ['title', 'text', 'ariaLabel', 'imageAlt']) {
      const t = cleanText(anchor[field]);
      if (!usable(t)) continue;
      if (author && t === author) { authorFallback = authorFallback || t; continue; }
      return t.slice(0, 200);
    }
    const lines = (Array.isArray(anchor.lines) ? anchor.lines : []).map(cleanText).filter(usable);
    const nonAuthor = lines.filter((t) => t !== author);
    nonAuthor.sort((a, b) => b.length - a.length);
    if (nonAuthor[0]) return nonAuthor[0].slice(0, 200);
    if (authorFallback) return authorFallback.slice(0, 200);
    lines.sort((a, b) => b.length - a.length);
    return (lines[0] || '（无标题）').slice(0, 200);
  }

  function pickAuthor(anchor, title) {
    anchor = anchor && typeof anchor === 'object' ? anchor : {};
    const explicit = cleanText(anchor.author)
      .replace(/\s*(关注|已关注)$/, '').trim();
    if (explicit && !CHROME_RE.test(explicit)) return explicit.slice(0, 60);
    const lines = (Array.isArray(anchor.lines) ? anchor.lines : []).map(cleanText).filter(Boolean);
    // Author is often a short line that is neither the title nor chrome,
    // a count, or a date stamp.
    const cand = lines.find(
      (t) => t !== title && t.length >= 1 && t.length <= 30 &&
        !COUNT_RE.test(t) && !CHROME_RE.test(t) && !DATE_RE.test(t)
    );
    return cand || '';
  }

  // Excerpt: adapter-provided text first (trailing 阅读全文 stripped, a
  // repeat of the title dropped); otherwise the longest card line that is
  // clearly body text (>30 chars, not title/author) — Zhihu cards carry
  // the answer excerpt as such a line, Xiaohongshu cards usually don't.
  function pickExcerpt(anchor, title, author) {
    anchor = anchor && typeof anchor === 'object' ? anchor : {};
    let ex = cleanText(anchor.excerpt)
      .replace(/\s*(阅读全文|展开阅读|查看全文)\s*$/, '').trim();
    if (ex && ex !== title) return ex.slice(0, 500);
    const lines = (Array.isArray(anchor.lines) ? anchor.lines : []).map(cleanText)
      .filter((t) => t.length > 30 && t !== title && t !== author && !CHROME_RE.test(t));
    lines.sort((a, b) => b.length - a.length);
    return (lines[0] || '').slice(0, 500);
  }

  /*
   * Turn raw anchors collected from a page into normalized favorite items.
   * anchor = { href, text, title, author, image, lines: [..card text lines..] }
   */
  function cardsFromAnchors(anchors, platform, pageUrl, now) {
    const ts = now || new Date().toISOString();
    const byKey = new Map();
    for (const a of anchors || []) {
      if (!a || !a.href) continue;
      let abs;
      try { abs = new URL(a.href, pageUrl).href; } catch { continue; }
      const id = extractId(platform, abs);
      if (!id) continue;
      if (!shouldCollectAnchor(platform, abs, a.zones)) continue;
      const key = platform + ':' + id;
      const title = pickTitle(a);
      const author = pickAuthor(a, title);
      const item = {
        key,
        platform,
        id,
        url: canonicalUrl(platform, abs),
        title,
        author,
        image: pickImageUrl(a.imageCandidates || a.image),
        excerpt: pickExcerpt(a, title, author),
        firstSeenAt: ts,
        lastSeenAt: ts,
        possiblyDeleted: false,
      };
      const prev = byKey.get(key);
      // Keep the richer record (longer title / has image / has author)
      if (!prev || score(item) > score(prev)) byKey.set(key, item);
    }
    return [...byKey.values()];
  }

  function score(item) {
    return (item.title ? item.title.length : 0) +
      (item.image ? 20 : 0) + (item.author ? 10 : 0) + (item.excerpt ? 10 : 0);
  }

  // How much usable data a raw anchor carries; used to keep the richest
  // copy when the same content is seen again in a later scroll round
  // (lazy-loaded cover/author may only appear after scrolling).
  function anchorRichness(a) {
    if (!a || typeof a !== 'object') return 0;
    return (cleanText(a.title) ? 4 : 0) + (cleanText(a.text) ? 2 : 0) +
      (cleanText(a.author) ? 2 : 0) + (cleanText(a.excerpt) ? 2 : 0) +
      (pickImageUrl(a.imageCandidates || a.image) ? 3 : 0) +
      Math.min(3, (Array.isArray(a.lines) ? a.lines : []).filter((l) => cleanText(l)).length);
  }

  /*
   * Dedupe raw anchors by content identity (platform + id), not raw href:
   * the same note linked with different xsec_token / query params is one
   * item, so progress counts and the single-run cap stay accurate.
   * Returns a Map key -> richest anchor seen for that key.
   */
  function dedupeAnchors(anchors, platform, pageUrl, into) {
    const seen = into instanceof Map ? into : new Map();
    for (const a of anchors || []) {
      if (!a || !a.href) continue;
      let abs;
      try { abs = new URL(a.href, pageUrl).href; } catch { continue; }
      const id = extractId(platform, abs);
      if (!id) continue;
      if (!shouldCollectAnchor(platform, abs, a.zones)) continue;
      const key = platform + ':' + id;
      const prev = seen.get(key);
      if (!prev || anchorRichness(a) >= anchorRichness(prev)) seen.set(key, a);
    }
    return seen;
  }

  /*
   * Normalize one stored/imported item, or return null if it has no usable
   * identity. The key is always rebuilt as platform:id so a hand-edited or
   * corrupted export cannot create duplicate identities under fake keys.
   * With requireUrl (imports), items without an http(s) link are rejected;
   * without it (local storage), identity alone is enough — local data is
   * never dropped just because a field went missing.
   */
  function normalizeItem(raw, opts) {
    const o = opts || {};
    if (!raw || typeof raw !== 'object') return null;
    let platform = cleanText(raw.platform);
    const url = cleanText(raw.url);
    if (!PLATFORM_LABEL[platform]) platform = url ? detectPlatform(url) : '';
    if (!PLATFORM_LABEL[platform]) return null;
    let id = cleanText(raw.id);
    if (url) {
      const fromUrl = extractId(platform, url);
      if (fromUrl) id = fromUrl;
    }
    if (!id) return null;
    const httpUrl = /^https?:\/\//i.test(url) ? canonicalUrl(platform, url) : '';
    if (o.requireUrl && !httpUrl) return null;
    const validDate = (v) => {
      const t = cleanText(v);
      return t && !Number.isNaN(Date.parse(t)) ? new Date(t).toISOString() : '';
    };
    return {
      key: platform + ':' + id,
      platform,
      id,
      url: httpUrl,
      title: cleanText(raw.title).slice(0, 200) || '（无标题）',
      author: cleanText(raw.author).slice(0, 60),
      image: cleanImageUrl(raw.image),
      excerpt: cleanText(raw.excerpt).slice(0, 500),
      firstSeenAt: validDate(raw.firstSeenAt),
      lastSeenAt: validDate(raw.lastSeenAt),
      possiblyDeleted: raw.possiblyDeleted === true,
    };
  }

  /*
   * Incremental merge (scan mode, the default).
   * - New items are added; existing items keep firstSeenAt, refresh
   *   lastSeenAt, and take the latest non-empty title/author/cover/excerpt
   *   (a renamed author or fixed title on the platform should not stay
   *   stale locally forever; a placeholder （无标题） never overwrites).
   * - `updated` counts only items whose stored fields actually changed;
   *   `seen` counts every distinct item in this scan.
   * - Items not seen in this scan are kept (platform deletion must not
   *   erase the local copy). They are only flagged possiblyDeleted when
   *   the caller says the scan was complete for that platform.
   * Import mode (opts.mode === 'import', restoring a JSON export) differs:
   * firstSeenAt keeps the earliest, lastSeenAt the latest of the two
   * records (importing is not a platform re-confirmation, so it must not
   * fabricate a fresh lastSeenAt), and a possiblyDeleted flag on either
   * side survives.
   */
  function mergeItems(existing, incoming, opts) {
    const o = opts || {};
    const now = o.now || new Date().toISOString();
    const isImport = o.mode === 'import';
    const map = new Map();
    for (const raw of existing || []) {
      const it = normalizeItem(raw);
      if (it && !map.has(it.key)) map.set(it.key, it);
    }
    // Dedupe incoming by identity first: the same item twice in one scan
    // or import file is one item, counted once.
    const incomingByKey = new Map();
    for (const raw of incoming || []) {
      const it = normalizeItem(raw, { requireUrl: isImport });
      if (it) incomingByKey.set(it.key, it);
    }
    let added = 0, updated = 0;
    const seenKeys = new Set();
    for (const inc of incomingByKey.values()) {
      seenKeys.add(inc.key);
      const prev = map.get(inc.key);
      if (!prev) {
        map.set(inc.key, {
          ...inc,
          firstSeenAt: inc.firstSeenAt || now,
          lastSeenAt: isImport ? (inc.lastSeenAt || inc.firstSeenAt || now) : now,
          possiblyDeleted: isImport ? inc.possiblyDeleted : false,
        });
        added++;
        continue;
      }
      const merged = { ...prev };
      if (inc.title && inc.title !== '（无标题）') merged.title = inc.title;
      if (inc.author) merged.author = inc.author;
      if (inc.image) merged.image = inc.image;
      if (inc.excerpt) merged.excerpt = inc.excerpt;
      if (inc.url) merged.url = inc.url;
      if (isImport) {
        const firsts = [prev.firstSeenAt, inc.firstSeenAt].filter(Boolean).sort();
        const lasts = [prev.lastSeenAt, inc.lastSeenAt].filter(Boolean).sort();
        merged.firstSeenAt = firsts[0] || now;
        merged.lastSeenAt = lasts[lasts.length - 1] || merged.firstSeenAt;
        merged.possiblyDeleted = prev.possiblyDeleted || inc.possiblyDeleted;
      } else {
        merged.firstSeenAt = prev.firstSeenAt || inc.firstSeenAt || now;
        merged.lastSeenAt = now;
        merged.possiblyDeleted = false;
      }
      const changed = ['title', 'author', 'image', 'excerpt', 'url', 'possiblyDeleted']
        .some((f) => merged[f] !== prev[f]);
      if (changed) updated++;
      map.set(inc.key, merged);
    }
    let flagged = 0;
    if (!isImport && o.scanComplete && o.platform) {
      for (const it of map.values()) {
        if (it.platform === o.platform && !seenKeys.has(it.key) && !it.possiblyDeleted) {
          it.possiblyDeleted = true;
          flagged++;
        }
      }
    }
    const items = [...map.values()].sort((a, b) =>
      String(b.firstSeenAt).localeCompare(String(a.firstSeenAt)));
    return { items, added, updated, seen: seenKeys.size, flagged, total: items.length };
  }

  // ---------- search / filter / sort ----------
  /*
   * Query syntax (viewer search box):
   *   猫 咖啡            both words must match (AND, any field)
   *   "手冲咖啡"          quoted phrase must match as a whole
   *   -广告               exclude items containing the word
   *   author:小明 / 作者：小明 / title:猫 / 标题：猫 / platform:知乎
   * Field values may be quoted: author:"李 小明".
   */
  const FIELD_ALIASES = {
    author: 'author', '作者': 'author',
    title: 'title', '标题': 'title',
    platform: 'platform', '平台': 'platform',
    excerpt: 'excerpt', '摘要': 'excerpt',
  };

  function parseQuery(query) {
    const raw = String(query == null ? '' : query).replace(/　/g, ' ');
    const include = [], exclude = [];
    const re = /(-)?(?:([A-Za-z]+|[一-鿿]{2})[:：])?(?:"([^"]+)"|“([^”]+)”|(\S+))/g;
    let m;
    while ((m = re.exec(raw)) !== null) {
      const term = cleanText(m[3] || m[4] || m[5]).toLowerCase();
      if (!term) continue;
      const field = m[2] ? (FIELD_ALIASES[m[2].toLowerCase()] || null) : null;
      // Unknown "foo:bar" is searched literally, not silently dropped.
      const entry = field ? { term, field } : { term: m[2] ? (m[2] + ':' + term) : term, field: null };
      (m[1] ? exclude : include).push(entry);
    }
    return { include, exclude };
  }

  function fieldText(item, field) {
    if (field === 'platform') {
      return ((PLATFORM_LABEL[item.platform] || '') + ' ' + (item.platform || '')).toLowerCase();
    }
    return cleanText(item[field]).toLowerCase();
  }

  function haystack(item) {
    return [item.title, item.author, item.excerpt, item.url, PLATFORM_LABEL[item.platform] || '']
      .map(cleanText).join(' ').toLowerCase();
  }

  function matchesEntry(item, entry, hay) {
    return entry.field ? fieldText(item, entry.field).includes(entry.term) : hay.includes(entry.term);
  }

  // status: 'all' | 'alive' | 'deleted' (platform possibly deleted, local kept)
  function searchItems(items, query, platform, status) {
    const parsed = parseQuery(query);
    return (items || []).filter((it) => {
      if (!it || typeof it !== 'object') return false;
      if (platform && platform !== 'all' && it.platform !== platform) return false;
      if (status === 'deleted' && !it.possiblyDeleted) return false;
      if (status === 'alive' && it.possiblyDeleted) return false;
      if (!parsed.include.length && !parsed.exclude.length) return true;
      const hay = haystack(it);
      return parsed.include.every((e) => matchesEntry(it, e, hay)) &&
        !parsed.exclude.some((e) => matchesEntry(it, e, hay));
    });
  }

  // Title hits outrank author hits, which outrank excerpt hits; a term at
  // the very start of the title is the strongest signal.
  function relevanceScore(item, query) {
    const parsed = typeof query === 'string' || query == null ? parseQuery(query) : query;
    let score = 0;
    for (const e of parsed.include) {
      if (e.field) { if (fieldText(item, e.field).includes(e.term)) score += 8; continue; }
      const title = cleanText(item.title).toLowerCase();
      if (title.startsWith(e.term)) score += 14;
      else if (title.includes(e.term)) score += 10;
      if (cleanText(item.author).toLowerCase().includes(e.term)) score += 6;
      if (cleanText(item.excerpt).toLowerCase().includes(e.term)) score += 3;
      if (cleanText(item.url).toLowerCase().includes(e.term)) score += 1;
    }
    return score;
  }

  function filterItems(items, opts) {
    const o = opts || {};
    const found = searchItems(items, o.query, o.platform, o.status);
    if (o.sortBy === 'relevance') {
      const parsed = parseQuery(o.query);
      if (!parsed.include.length) return sortItems(found, 'backup-desc');
      return found.sort((a, b) =>
        relevanceScore(b, parsed) - relevanceScore(a, parsed) ||
        String(b.firstSeenAt || '').localeCompare(String(a.firstSeenAt || '')));
    }
    return sortItems(found, o.sortBy);
  }

  /*
   * Split text into [{text, hit}] segments for search highlighting.
   * Longest terms win, matches never overlap, case-insensitive.
   * The viewer escapes each segment before wrapping hits in <mark>.
   */
  function highlightSegments(text, query) {
    const s = String(text == null ? '' : text);
    const terms = [...new Set(parseQuery(query).include.map((e) => e.term))]
      .filter(Boolean).sort((a, b) => b.length - a.length);
    if (!s || !terms.length) return s ? [{ text: s, hit: false }] : [];
    const lower = s.toLowerCase();
    const segments = [];
    let i = 0, plainStart = 0;
    while (i < s.length) {
      const term = terms.find((t) => lower.startsWith(t, i));
      if (!term) { i++; continue; }
      if (i > plainStart) segments.push({ text: s.slice(plainStart, i), hit: false });
      segments.push({ text: s.slice(i, i + term.length), hit: true });
      i += term.length;
      plainStart = i;
    }
    if (plainStart < s.length) segments.push({ text: s.slice(plainStart), hit: false });
    return segments;
  }

  // Viewer renders in pages so a library of thousands stays responsive;
  // export always uses the full filtered list, never just the visible page.
  function paginate(items, shown, pageSize) {
    const list = Array.isArray(items) ? items : [];
    const size = clampInt(pageSize, 1, 1000, 100);
    const count = Math.min(list.length, Math.max(size, clampInt(shown, 1, 100000, size)));
    return {
      visible: list.slice(0, count),
      total: list.length,
      shown: count,
      hasMore: count < list.length,
      nextShown: Math.min(list.length, count + size),
    };
  }

  function facetCounts(items) {
    const list = (items || []).filter((it) => it && typeof it === 'object');
    const byPlatform = {};
    const authors = new Set();
    let deleted = 0;
    for (const it of list) {
      byPlatform[it.platform || 'generic'] = (byPlatform[it.platform || 'generic'] || 0) + 1;
      if (cleanText(it.author)) authors.add(cleanText(it.author));
      if (it.possiblyDeleted) deleted++;
    }
    return { total: list.length, byPlatform, deleted, alive: list.length - deleted, authorCount: authors.size };
  }

  // sortBy: 'backup-desc' (default, newest backup first) | 'backup-asc'
  //       | 'confirmed-desc' (most recently re-confirmed on platform)
  //       | 'title'
  function sortItems(items, sortBy) {
    const list = [...(items || [])].filter((it) => it && typeof it === 'object');
    const byTime = (field, dir) => (a, b) =>
      dir * String(a[field] || '').localeCompare(String(b[field] || ''));
    switch (sortBy) {
      case 'backup-asc': return list.sort(byTime('firstSeenAt', 1));
      case 'confirmed-desc': return list.sort(byTime('lastSeenAt', -1));
      case 'title':
        return list.sort((a, b) =>
          cleanText(a.title).localeCompare(cleanText(b.title), 'zh-Hans-CN'));
      case 'backup-desc':
      default: return list.sort(byTime('firstSeenAt', -1));
    }
  }

  // What the viewer should render for a card cover. Missing/invalid image
  // URLs degrade to a text placeholder instead of a broken-image icon;
  // the viewer also swaps to this placeholder if the image fails to load
  // (e.g. platform anti-hotlinking).
  function coverState(item) {
    const it = item && typeof item === 'object' ? item : {};
    const src = cleanImageUrl(it.image);
    if (src) return { kind: 'image', src };
    const title = cleanText(it.title);
    return {
      kind: 'placeholder',
      label: PLATFORM_LABEL[it.platform] || '收藏',
      initial: title && title !== '（无标题）' ? title.slice(0, 1) : '藏',
    };
  }

  // ---------- collection pacing (anti rate-limit) ----------
  const COLLECT_DEFAULTS = {
    maxItems: 500,     // single-run cap; user can pick a smaller/larger one
    maxRounds: 240,    // scroll rounds cap (355 real favorites need ~70)
    minDelayMs: 900,   // randomized pause between scrolls …
    maxDelayMs: 1900,  // … so scrolling does not look like a fixed metronome
    // A scan is only "complete" after the page bottom, height AND item
    // count all stay unchanged for this many consecutive observations
    // spanning at least this long. Real-device P1: 2 stable rounds was
    // enough for a virtual list that was still batch-loading, producing a
    // false complete scan at 94 of 355+ favorites — and a false complete
    // scan flags unseen items as possiblyDeleted. Err partial, never fake
    // complete; a genuinely exhausted page still finishes in ~5-8s.
    stableRoundsRequired: 4,
    stableMsRequired: 5000,
  };

  function clampInt(v, lo, hi, fallback) {
    const n = Math.floor(Number(v));
    if (!Number.isFinite(n)) return fallback;
    return Math.min(hi, Math.max(lo, n));
  }

  function normalizeCollectOptions(opts) {
    const o = opts && typeof opts === 'object' ? opts : {};
    const minDelayMs = clampInt(o.minDelayMs, 300, 10000, COLLECT_DEFAULTS.minDelayMs);
    const maxDelayMs = Math.max(minDelayMs,
      clampInt(o.maxDelayMs, 300, 15000, COLLECT_DEFAULTS.maxDelayMs));
    return {
      maxItems: clampInt(o.maxItems, 1, 5000, COLLECT_DEFAULTS.maxItems),
      maxRounds: clampInt(o.maxRounds, 1, 600, COLLECT_DEFAULTS.maxRounds),
      minDelayMs,
      maxDelayMs,
      stableRoundsRequired: clampInt(o.stableRoundsRequired, 2, 20,
        COLLECT_DEFAULTS.stableRoundsRequired),
      stableMsRequired: clampInt(o.stableMsRequired, 0, 60000,
        COLLECT_DEFAULTS.stableMsRequired),
    };
  }

  // rng is injectable for tests; defaults to Math.random.
  function randomDelayMs(opts, rng) {
    const o = normalizeCollectOptions(opts);
    const r = typeof rng === 'function' ? rng() : Math.random();
    const unit = Number.isFinite(r) ? Math.min(0.999999, Math.max(0, r)) : 0;
    return Math.round(o.minDelayMs + unit * (o.maxDelayMs - o.minDelayMs));
  }

  /*
   * Track whether a scrolling page has genuinely run out of content.
   * Feed one observation per collect round:
   *   obs = { height, count, atBottom, loading, endMarker, elapsedMs }
   * (elapsedMs = time since the previous observation).
   * Stability requires atBottom, no loading indicator, and BOTH page
   * height and collected count unchanged — a virtual list can keep the
   * height fixed while batches still arrive (count grows), or grow the
   * height before items render (count lags); either change resets the
   * clock. Complete needs stableRoundsRequired consecutive stable
   * observations spanning stableMsRequired; a platform "没有更多" end
   * marker shortens that to 2 observations / 2s. Anything else is not
   * complete, however long it takes.
   */
  function updateScanStability(prev, obs, opts) {
    const o = normalizeCollectOptions(opts);
    const p = prev && typeof prev === 'object' ? prev : null;
    const b = obs && typeof obs === 'object' ? obs : {};
    const height = Number(b.height) || 0;
    const count = Number(b.count) || 0;
    const elapsed = Math.max(0, Number(b.elapsedMs) || 0);
    let stableRounds = 0;
    let stableMs = 0;
    if (p && b.atBottom && !b.loading && height === p.height && count === p.count) {
      stableRounds = (p.stableRounds || 0) + 1;
      stableMs = (p.stableMs || 0) + elapsed;
    }
    const complete = b.endMarker
      ? stableRounds >= 2 && stableMs >= 2000
      : stableRounds >= o.stableRoundsRequired && stableMs >= o.stableMsRequired;
    return { height, count, stableRounds, stableMs, complete: !!complete };
  }

  /*
   * Decide whether a collection run should stop, and why.
   * scanComplete is only true when the page genuinely ran out of content
   * ('complete', per updateScanStability); user stop / cap / round limit
   * are partial scans and must never trigger possiblyDeleted flagging.
   */
  function collectStopDecision(state) {
    const s = state && typeof state === 'object' ? state : {};
    const o = normalizeCollectOptions(s);
    if (s.cancelled) return { stop: true, reason: 'cancelled', scanComplete: false };
    if ((s.collectedCount || 0) >= o.maxItems) {
      return { stop: true, reason: 'limit', scanComplete: false };
    }
    if (s.scanStable === true ||
        ((s.stableRounds || 0) >= o.stableRoundsRequired &&
         (s.stableMs == null || s.stableMs >= o.stableMsRequired))) {
      return { stop: true, reason: 'complete', scanComplete: true };
    }
    if ((s.round || 0) >= o.maxRounds) {
      return { stop: true, reason: 'max-rounds', scanComplete: false };
    }
    return { stop: false, reason: '', scanComplete: false };
  }

  // ---------- export / import ----------
  function sanitizeFilename(name, fallback) {
    const s = cleanText(name)
      .replace(/[\\/:*?"<>|#\n\r\t]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 60)
      .replace(/[. ]+$/, ''); // trailing dots/spaces break Windows filenames
    return s || fallback || 'untitled';
  }

  // YAML double-quoted scalar: JSON string syntax is valid YAML here and
  // safely carries quotes, colons and CJK text into Obsidian etc.
  function yamlString(v) { return JSON.stringify(cleanText(v)); }

  function itemToMarkdown(item) {
    const it = normalizeItem(item) || item || {};
    const title = cleanText(it.title) || '（无标题）';
    const lines = [
      '---',
      'title: ' + yamlString(title),
      'platform: ' + yamlString(PLATFORM_LABEL[it.platform] || it.platform || ''),
    ];
    if (it.author) lines.push('author: ' + yamlString(it.author));
    if (it.url) lines.push('url: ' + yamlString(it.url));
    if (it.firstSeenAt) lines.push('backed_up_at: ' + yamlString(it.firstSeenAt));
    if (it.lastSeenAt) lines.push('last_confirmed_at: ' + yamlString(it.lastSeenAt));
    if (it.possiblyDeleted) lines.push('possibly_deleted_on_platform: true');
    lines.push('tags: [favvault, ' + yamlString(PLATFORM_LABEL[it.platform] || '收藏') + ']');
    lines.push('---', '', '# ' + title, '');
    lines.push('- 平台：' + (PLATFORM_LABEL[it.platform] || it.platform || ''));
    if (it.author) lines.push('- 作者：' + cleanText(it.author));
    if (it.url) lines.push('- 原链接：<' + it.url + '>');
    lines.push('- 首次备份：' + (it.firstSeenAt || ''));
    lines.push('- 最近确认：' + (it.lastSeenAt || ''));
    if (it.possiblyDeleted) lines.push('- 状态：平台上可能已删除（本地保留）');
    lines.push('');
    // Angle-bracket destination so URLs containing parentheses stay valid.
    if (it.image) { lines.push('![](<' + it.image + '>)'); lines.push(''); }
    if (it.excerpt) { lines.push(cleanText(it.excerpt)); lines.push(''); }
    return lines.join('\n');
  }

  /*
   * One .md file per item, grouped into per-platform folders inside the
   * zip. With opts.index, a root 索引.md links every file (relative links,
   * grouped by platform) so the unzipped folder is browsable as-is.
   */
  function itemsToMarkdownFiles(items, opts) {
    const o = opts || {};
    const used = new Set();
    const files = [];
    const indexRows = [];
    for (const raw of items || []) {
      const item = normalizeItem(raw) || raw || {};
      const folder = PLATFORM_LABEL[item.platform] || item.platform || '其他';
      let base = sanitizeFilename(item.title, item.id);
      let name = folder + '/' + base + '.md';
      let n = 2;
      while (used.has(name)) { name = folder + '/' + base + ' (' + n++ + ').md'; }
      used.add(name);
      files.push({ name, content: itemToMarkdown(item) });
      indexRows.push({ folder, name, item });
    }
    if (o.index && files.length) {
      const lines = ['# FavVault 收藏索引', ''];
      lines.push('共 ' + files.length + ' 条，导出于 ' +
        (o.exportedAt || new Date().toISOString()) + '。', '');
      let lastFolder = '';
      for (const row of indexRows) {
        if (row.folder !== lastFolder) {
          lines.push('## ' + row.folder, '');
          lastFolder = row.folder;
        }
        const title = cleanText(row.item.title) || '（无标题）';
        const link = row.name.split('/').map(encodeURIComponent).join('/');
        lines.push('- [' + title.replace(/[\[\]]/g, '') + '](' + link + ')' +
          (row.item.author ? ' — ' + cleanText(row.item.author) : '') +
          (row.item.possiblyDeleted ? '（平台可能已删除，本地保留）' : ''));
      }
      lines.push('');
      files.push({ name: '索引.md', content: lines.join('\n') });
    }
    return files;
  }

  function itemsToJson(items, exportedAt) {
    const normalized = (items || []).map((it) => normalizeItem(it)).filter(Boolean);
    return JSON.stringify({
      app: 'FavVault',
      version: 1,
      exportedAt: exportedAt || new Date().toISOString(),
      count: normalized.length,
      items: normalized,
    }, null, 2);
  }

  /*
   * Parse a FavVault JSON export back into items (restore / move to a new
   * browser). Accepts the exported envelope or a bare items array.
   * Throws an Error with a user-readable message on anything else;
   * individually broken entries are skipped and counted, not fatal.
   */
  function parseImportJson(text) {
    let data;
    try { data = JSON.parse(String(text == null ? '' : text)); }
    catch { throw new Error('这个文件不是有效的 JSON，无法导入'); }
    const list = Array.isArray(data) ? data
      : (data && Array.isArray(data.items) ? data.items : null);
    if (!list) throw new Error('文件里没有找到收藏列表，请选择 FavVault 导出的 JSON 文件');
    if (!Array.isArray(data) && data.app && data.app !== 'FavVault') {
      throw new Error('这不是 FavVault 导出的文件（app=' + cleanText(data.app) + '）');
    }
    if (list.length > 20000) throw new Error('文件里的收藏超过 20000 条，已拒绝导入以免卡死浏览器');
    const byKey = new Map();
    let skipped = 0;
    for (const raw of list) {
      const it = normalizeItem(raw, { requireUrl: true });
      if (!it) { skipped++; continue; }
      byKey.set(it.key, it);
    }
    return { items: [...byKey.values()], skipped, total: list.length };
  }

  // Dated export filename; a filtered subset is labelled as such so it is
  // never mistaken for a full-library backup.
  function exportFilename(kind, dateIso, filtered) {
    const day = (cleanText(dateIso) || new Date().toISOString()).slice(0, 10);
    const suffix = filtered ? '-筛选结果' : '';
    return kind === 'markdown'
      ? 'favvault-markdown-' + day + suffix + '.zip'
      : 'favvault-' + day + suffix + '.json';
  }

  // ---------- minimal ZIP writer (store, no compression) ----------
  const CRC_TABLE = (() => {
    const t = new Int32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      t[n] = c;
    }
    return t;
  })();

  function crc32(bytes) {
    let c = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) {
      c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
  }

  // files: [{name, content(string)}] -> Uint8Array (a valid .zip)
  function createZip(files) {
    const enc = new TextEncoder();
    const chunks = [];
    const central = [];
    let offset = 0;
    for (const f of files) {
      const nameBytes = enc.encode(f.name);
      const data = enc.encode(f.content);
      const crc = crc32(data);
      const local = new DataView(new ArrayBuffer(30));
      local.setUint32(0, 0x04034b50, true);
      local.setUint16(4, 20, true);          // version needed
      local.setUint16(6, 0x0800, true);      // UTF-8 filename flag
      local.setUint16(8, 0, true);           // method: store
      local.setUint16(10, 0, true);          // time
      local.setUint16(12, 0x21, true);       // date: 1980-01-01
      local.setUint32(14, crc, true);
      local.setUint32(18, data.length, true);
      local.setUint32(22, data.length, true);
      local.setUint16(26, nameBytes.length, true);
      local.setUint16(28, 0, true);
      chunks.push(new Uint8Array(local.buffer), nameBytes, data);

      const cen = new DataView(new ArrayBuffer(46));
      cen.setUint32(0, 0x02014b50, true);
      cen.setUint16(4, 20, true);
      cen.setUint16(6, 20, true);
      cen.setUint16(8, 0x0800, true);
      cen.setUint16(10, 0, true);
      cen.setUint16(12, 0, true);
      cen.setUint16(14, 0x21, true);
      cen.setUint32(16, crc, true);
      cen.setUint32(20, data.length, true);
      cen.setUint32(24, data.length, true);
      cen.setUint16(28, nameBytes.length, true);
      cen.setUint32(42, offset, true);
      central.push(new Uint8Array(cen.buffer), nameBytes);

      offset += 30 + nameBytes.length + data.length;
    }
    const centralSize = central.reduce((s, c) => s + c.length, 0);
    const end = new DataView(new ArrayBuffer(22));
    end.setUint32(0, 0x06054b50, true);
    end.setUint16(8, files.length, true);
    end.setUint16(10, files.length, true);
    end.setUint32(12, centralSize, true);
    end.setUint32(16, offset, true);
    const all = [...chunks, ...central, new Uint8Array(end.buffer)];
    const total = all.reduce((s, c) => s + c.length, 0);
    const out = new Uint8Array(total);
    let pos = 0;
    for (const c of all) { out.set(c, pos); pos += c.length; }
    return out;
  }

  const api = {
    detectPlatform, PLATFORM_LABEL, extractId, canonicalUrl, cleanText,
    isCardClassNames, shouldCollectAnchor,
    cardsFromAnchors, dedupeAnchors, anchorRichness, pickTitle, pickAuthor,
    pickExcerpt, parseSrcset, pickImageUrl,
    mergeItems, normalizeItem, searchItems, filterItems, sortItems,
    parseQuery, relevanceScore, highlightSegments, paginate, facetCounts,
    coverState, cleanImageUrl, COLLECT_DEFAULTS, normalizeCollectOptions,
    randomDelayMs, collectStopDecision, updateScanStability, sanitizeFilename,
    itemToMarkdown, itemsToMarkdownFiles, itemsToJson, parseImportJson,
    exportFilename, crc32, createZip,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.FavVaultCore = api;
})(typeof self !== 'undefined' ? self : globalThis);
