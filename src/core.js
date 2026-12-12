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
  function pickTitle(anchor) {
    anchor = anchor && typeof anchor === 'object' ? anchor : {};
    const usable = (t) => t && t.length >= 2 && !COUNT_RE.test(t) && !CHROME_RE.test(t) &&
      !/^(笔记封面|封面|图片|image|cover)$/i.test(t);
    for (const field of ['title', 'text', 'ariaLabel', 'imageAlt']) {
      const t = cleanText(anchor[field]);
      if (usable(t)) return t.slice(0, 200);
    }
    const lines = (Array.isArray(anchor.lines) ? anchor.lines : []).map(cleanText).filter(usable);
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
      const key = platform + ':' + id;
      const prev = seen.get(key);
      if (!prev || anchorRichness(a) >= anchorRichness(prev)) seen.set(key, a);
    }
    return seen;
  }

  /*
   * Incremental merge.
   * - New items are added; existing items keep firstSeenAt, refresh lastSeenAt
   *   and fill in any missing fields.
   * - Items not seen in this scan are kept (platform deletion must not erase
   *   the local copy). They are only flagged possiblyDeleted when the caller
   *   says the scan was complete (scanComplete=true) for that platform.
   */
  function mergeItems(existing, incoming, opts) {
    const o = opts || {};
    const now = o.now || new Date().toISOString();
    const map = new Map();
    for (const it of existing || []) map.set(it.key, { ...it });
    let added = 0, updated = 0;
    const seenKeys = new Set();
    for (const inc of incoming || []) {
      seenKeys.add(inc.key);
      const prev = map.get(inc.key);
      if (!prev) {
        map.set(inc.key, { ...inc, firstSeenAt: inc.firstSeenAt || now, lastSeenAt: now, possiblyDeleted: false });
        added++;
      } else {
        const merged = {
          ...prev,
          title: prev.title && prev.title !== '（无标题）' ? prev.title : inc.title,
          author: prev.author || inc.author,
          image: prev.image || inc.image,
          excerpt: prev.excerpt || inc.excerpt,
          url: inc.url || prev.url,
          lastSeenAt: now,
          possiblyDeleted: false,
        };
        map.set(inc.key, merged);
        updated++;
      }
    }
    let flagged = 0;
    if (o.scanComplete && o.platform) {
      for (const it of map.values()) {
        if (it.platform === o.platform && !seenKeys.has(it.key) && !it.possiblyDeleted) {
          it.possiblyDeleted = true;
          flagged++;
        }
      }
    }
    const items = [...map.values()].sort((a, b) =>
      String(b.firstSeenAt).localeCompare(String(a.firstSeenAt)));
    return { items, added, updated, flagged, total: items.length };
  }

  // ---------- search / filter / sort ----------
  // status: 'all' | 'alive' | 'deleted' (platform possibly deleted, local kept)
  function searchItems(items, query, platform, status) {
    const q = cleanText(query).toLowerCase();
    return (items || []).filter((it) => {
      if (!it || typeof it !== 'object') return false;
      if (platform && platform !== 'all' && it.platform !== platform) return false;
      if (status === 'deleted' && !it.possiblyDeleted) return false;
      if (status === 'alive' && it.possiblyDeleted) return false;
      if (!q) return true;
      const hay = [it.title, it.author, it.excerpt, it.url, PLATFORM_LABEL[it.platform] || '']
        .map(cleanText).join(' ').toLowerCase();
      return q.split(' ').every((word) => hay.includes(word));
    });
  }

  function filterItems(items, opts) {
    const o = opts || {};
    return sortItems(searchItems(items, o.query, o.platform, o.status), o.sortBy);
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
    maxRounds: 60,     // scroll rounds cap
    minDelayMs: 900,   // randomized pause between scrolls …
    maxDelayMs: 1900,  // … so scrolling does not look like a fixed metronome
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
      maxRounds: clampInt(o.maxRounds, 1, 300, COLLECT_DEFAULTS.maxRounds),
      minDelayMs,
      maxDelayMs,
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
   * Decide whether a collection run should stop, and why.
   * scanComplete is only true when the page genuinely ran out of content
   * ('complete'); user stop / cap / round limit are partial scans and must
   * never trigger possiblyDeleted flagging downstream.
   */
  function collectStopDecision(state) {
    const s = state && typeof state === 'object' ? state : {};
    const o = normalizeCollectOptions(s);
    if (s.cancelled) return { stop: true, reason: 'cancelled', scanComplete: false };
    if ((s.collectedCount || 0) >= o.maxItems) {
      return { stop: true, reason: 'limit', scanComplete: false };
    }
    if ((s.stableRounds || 0) >= 2) {
      return { stop: true, reason: 'complete', scanComplete: true };
    }
    if ((s.round || 0) >= o.maxRounds) {
      return { stop: true, reason: 'max-rounds', scanComplete: false };
    }
    return { stop: false, reason: '', scanComplete: false };
  }

  // ---------- export ----------
  function sanitizeFilename(name, fallback) {
    const s = cleanText(name)
      .replace(/[\\/:*?"<>|#\n\r\t]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 60);
    return s || fallback || 'untitled';
  }

  function itemToMarkdown(item) {
    const lines = [];
    lines.push('# ' + (item.title || '（无标题）'));
    lines.push('');
    lines.push('- 平台：' + (PLATFORM_LABEL[item.platform] || item.platform));
    if (item.author) lines.push('- 作者：' + item.author);
    lines.push('- 原链接：' + item.url);
    lines.push('- 首次备份：' + (item.firstSeenAt || ''));
    lines.push('- 最近确认：' + (item.lastSeenAt || ''));
    if (item.possiblyDeleted) lines.push('- 状态：平台上可能已删除（本地保留）');
    lines.push('');
    if (item.image) { lines.push('![](' + item.image + ')'); lines.push(''); }
    if (item.excerpt) { lines.push(item.excerpt); lines.push(''); }
    return lines.join('\n');
  }

  // One .md file per item, grouped into per-platform folders inside the zip.
  function itemsToMarkdownFiles(items) {
    const used = new Set();
    return (items || []).map((item) => {
      const folder = PLATFORM_LABEL[item.platform] || item.platform;
      let base = sanitizeFilename(item.title, item.id);
      let name = folder + '/' + base + '.md';
      let n = 2;
      while (used.has(name)) { name = folder + '/' + base + ' (' + n++ + ').md'; }
      used.add(name);
      return { name, content: itemToMarkdown(item) };
    });
  }

  function itemsToJson(items, exportedAt) {
    return JSON.stringify({
      app: 'FavVault',
      version: 1,
      exportedAt: exportedAt || new Date().toISOString(),
      count: (items || []).length,
      items: items || [],
    }, null, 2);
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
    cardsFromAnchors, dedupeAnchors, anchorRichness, pickTitle, pickAuthor,
    pickExcerpt, parseSrcset, pickImageUrl,
    mergeItems, searchItems, filterItems, sortItems,
    coverState, cleanImageUrl, COLLECT_DEFAULTS, normalizeCollectOptions,
    randomDelayMs, collectStopDecision, sanitizeFilename,
    itemToMarkdown, itemsToMarkdownFiles, itemsToJson, crc32, createZip,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.FavVaultCore = api;
})(typeof self !== 'undefined' ? self : globalThis);
