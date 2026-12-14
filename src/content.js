/*
 * FavVault content script.
 * Runs only on xiaohongshu.com / zhihu.com pages the user opened themselves.
 * It reads links/cards already rendered on the page (the user's own favorites
 * list) and hands plain anchor data to the background worker. It never calls
 * platform APIs, never reads cookies/passwords, never bypasses any limit.
 */
(function () {
  'use strict';
  if (window.__favvaultInjected) return;
  window.__favvaultInjected = true;

  const Core = window.FavVaultCore;

  // Per-platform hints. These only *prefer* certain containers; if they match
  // nothing, the generic anchor scan below still works (fallback).
  // NOTE: cardSelector must use exact class tokens only. A substring
  // selector like [class*="ContentItem"] also matches .ContentItem-title /
  // .ContentItem-meta, so closest() stops inside the card and author /
  // excerpt (siblings under the real card) are lost — real-device P1.
  const ADAPTERS = {
    xiaohongshu: {
      cardSelector: 'section.note-item, div.note-item, .note-item',
      authorSelector: '[class*="author"] [class*="name"], [class*="author-name"], .name',
      titleSelector: '.title, [class*="title"]',
      excerptSelector: '[class*="desc"], [class*="content"]',
    },
    zhihu: {
      cardSelector: 'div.ContentItem, .ContentItem.AnswerItem, .ContentItem.ArticleItem, .List-item',
      authorSelector: '.AuthorInfo-name .UserLink-link, .AuthorInfo-name, .UserLink-link',
      titleSelector: '.ContentItem-title, h2',
      excerptSelector: '.RichContent-inner, .RichText, [class*="RichContent"]',
    },
    generic: {
      cardSelector: 'article, li, section', authorSelector: '',
      titleSelector: 'h1,h2,h3', excerptSelector: 'p',
    },
  };

  // Cover candidates in preference order: what the browser actually loaded,
  // then lazy-load attributes (src is often a data: placeholder until the
  // card scrolls into view), srcset, video poster, CSS background.
  // The first <img> in a Zhihu card is usually the author's avatar, not
  // the cover (real-device P1: avatar stored as cover). Skip images inside
  // author/avatar zones and avatar-classed images.
  function coverImage(card) {
    if (!card || !card.querySelectorAll) return null;
    for (const img of card.querySelectorAll('img')) {
      if (img.closest('.AuthorInfo, .UserLink, [class*="Avatar"], [class*="avatar"]')) continue;
      return img;
    }
    return null;
  }

  function imageCandidates(card, anchor) {
    const out = [];
    const img = coverImage(card);
    if (img) {
      out.push(img.currentSrc, img.getAttribute('data-src'),
        img.getAttribute('data-original'), img.getAttribute('srcset'), img.src);
    }
    const video = card && card.querySelector ? card.querySelector('video[poster]') : null;
    if (video) out.push(video.getAttribute('poster'));
    for (const el of [anchor, card]) {
      const bg = el && el.style && el.style.backgroundImage;
      const m = bg && bg.match(/url\(["']?([^"')]+)["']?\)/);
      if (m) out.push(m[1]);
    }
    return out.filter(Boolean);
  }

  function textLines(el) {
    if (!el) return [];
    return (el.innerText || el.textContent || '')
      .split('\n').map((s) => s.trim()).filter(Boolean).slice(0, 12);
  }

  function cardOf(anchor, adapter, platform) {
    if (adapter.cardSelector) {
      let card = anchor.closest(adapter.cardSelector);
      // Belt and braces: if a future selector change ever lands on a
      // *-title / *-meta sub-element, climb to the real card so author
      // and excerpt are read from the whole card.
      while (card && platform !== 'generic' &&
             !Core.isCardClassNames(platform, card.className) &&
             card.parentElement) {
        card = card.parentElement.closest(adapter.cardSelector);
      }
      if (card) return card;
    }
    // Generic fallback: walk up a few levels to a container that has an image
    // or a decent amount of text, but stop before swallowing the whole page.
    let el = anchor.parentElement;
    for (let i = 0; i < 5 && el && el !== document.body; i++) {
      const len = (el.innerText || '').length;
      if (el.querySelector && el.querySelector('img') && len > 0 && len < 2000) return el;
      el = el.parentElement;
    }
    return anchor.parentElement || anchor;
  }

  // Where inside its card an anchor sits. Author/meta-zone links are
  // never favorites (a Zhihu author badge can link to a /question/ URL —
  // real-device P1); see Core.shouldCollectAnchor for the full rule.
  function anchorZones(a, platform) {
    const inTitleZone = platform === 'zhihu'
      ? !!a.closest('.ContentItem-title, h2')
      : !!a.closest('[class*="title"]');
    return {
      inAuthorZone: !!a.closest(
        '.AuthorInfo, .UserLink, [class*="AuthorInfo"], [class*="author"]'),
      inMetaZone: !!a.closest('.ContentItem-meta, [class*="-meta"]'),
      inTitleZone,
      hasImage: !!a.querySelector('img'),
    };
  }

  function collectAnchors(platform) {
    const adapter = ADAPTERS[platform] || ADAPTERS.generic;
    const strict = [];
    const relaxed = [];
    document.querySelectorAll('a[href]').forEach((a) => {
      const href = a.href;
      if (!Core.extractId(platform, href)) return; // only content links
      const zones = anchorZones(a, platform);
      if (zones.inAuthorZone || zones.inMetaZone) return;
      const card = cardOf(a, adapter, platform);
      const img = coverImage(card);
      // Try selectors in preference order (querySelector with a list
      // returns document order, not preference order).
      const pick = (sel) => {
        if (!sel || !card || !card.querySelector) return '';
        for (const one of sel.split(',')) {
          const el = card.querySelector(one.trim());
          const text = el ? (el.innerText || el.textContent || '').trim() : '';
          if (text) return text;
        }
        return '';
      };
      const anchor = {
        href,
        text: (a.innerText || a.textContent || '').trim(),
        title: pick(adapter.titleSelector),
        author: pick(adapter.authorSelector),
        excerpt: pick(adapter.excerptSelector),
        ariaLabel: (a.getAttribute && a.getAttribute('aria-label')) || '',
        imageAlt: img ? (img.alt || '') : '',
        imageCandidates: imageCandidates(card, a),
        lines: textLines(card),
        zones,
      };
      relaxed.push(anchor);
      if (Core.shouldCollectAnchor(platform, href, zones)) strict.push(anchor);
    });
    // Strict title/cover-zone rule normally; if a platform redesign moves
    // the title markup and strict finds nothing, fall back to the relaxed
    // set (author/meta zones still excluded) rather than collecting zero.
    return strict.length ? strict : relaxed;
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // Collection state for the current run; the popup stop button flips
  // `cancelled` via a FAVVAULT_STOP_COLLECT message.
  const runState = { collecting: false, cancelled: false };

  function reportProgress(collectedCount, round, opts) {
    try {
      chrome.runtime.sendMessage({
        type: 'FAVVAULT_PROGRESS',
        collected: collectedCount,
        round,
        maxItems: opts.maxItems,
      });
    } catch { /* popup may be closed; progress is best-effort */ }
  }

  function pageLoading() {
    const els = document.querySelectorAll(
      '[class*="loading"], [class*="Loading"], [aria-busy="true"]');
    for (const el of els) {
      const r = el.getBoundingClientRect && el.getBoundingClientRect();
      if (r && r.width > 0 && r.height > 0 &&
          r.bottom > 0 && r.top < window.innerHeight) return true;
    }
    return false;
  }

  function pageEndMarker() {
    // A standalone end-of-list label only — the same words inside a
    // favorite's title/excerpt must not shorten the stability window.
    const els = document.querySelectorAll('div, span, p');
    for (const el of els) {
      if (el.children.length) continue;
      const t = (el.innerText || el.textContent || '').trim();
      if (!/^(没有更多(了|内容)?|已经到底了?|到底了|—\s*没有更多\s*—)[。~～]?$/.test(t)) continue;
      const r = el.getBoundingClientRect && el.getBoundingClientRect();
      if (r && r.width > 0 && r.height > 0) return true;
    }
    return false;
  }

  /*
   * Scroll to load more favorites, collecting as we go.
   * Anti rate-limit pacing: randomized pause between scrolls, a single-run
   * item cap, and a user stop button. Collection always starts from the
   * top (starting mid-page skipped everything above — real-device P1),
   * and a scan only counts as complete when bottom + height + item count
   * stay stable across several observations spanning seconds, with no
   * loading indicator (see Core.updateScanStability); stopped/capped/
   * round-limited runs are partial and never flag deletions.
   */
  async function collectWithScroll(platform, rawOpts) {
    const opts = Core.normalizeCollectOptions(rawOpts);
    const seen = new Map();
    let stability = null;
    let lastObsAt = Date.now();
    let decision = { stop: false, reason: '', scanComplete: false };
    const startY = window.scrollY;
    runState.collecting = true;
    runState.cancelled = false;
    try {
      window.scrollTo(0, 0);
      await sleep(Core.randomDelayMs(opts));
      lastObsAt = Date.now();
      for (let round = 0; round <= opts.maxRounds; round++) {
        // Dedupe by content id (not raw href: token/query variants of the
        // same note are one item), keeping the richest copy per item.
        // The cap applies to unique items; already-seen items may still
        // be refreshed with richer data from later rounds.
        const fresh = Core.dedupeAnchors(collectAnchors(platform), platform, location.href);
        for (const [key, a] of fresh) {
          if (!seen.has(key) && seen.size >= opts.maxItems) continue;
          const prev = seen.get(key);
          if (!prev || Core.anchorRichness(a) >= Core.anchorRichness(prev)) {
            seen.set(key, a);
          }
        }
        reportProgress(seen.size, round, opts);
        const h = document.documentElement.scrollHeight;
        const atBottom = window.scrollY + window.innerHeight >= h - 4;
        const now = Date.now();
        stability = Core.updateScanStability(stability, {
          height: h,
          count: seen.size,
          atBottom,
          loading: atBottom && pageLoading(),
          endMarker: atBottom && pageEndMarker(),
          elapsedMs: now - lastObsAt,
        }, opts);
        lastObsAt = now;
        decision = Core.collectStopDecision({
          ...opts, round,
          stableRounds: stability.stableRounds,
          stableMs: stability.stableMs,
          scanStable: stability.complete,
          collectedCount: seen.size, cancelled: runState.cancelled,
        });
        if (decision.stop) break;
        // Scroll by roughly one viewport (not a teleport to the bottom),
        // then wait a randomized interval before the next round. At the
        // bottom this is a no-op scroll that just waits for batch loads.
        window.scrollBy(0, Math.max(400, Math.floor(window.innerHeight * 0.9)));
        await sleep(Core.randomDelayMs(opts));
      }
    } finally {
      runState.collecting = false;
      window.scrollTo(0, startY);
    }
    return {
      anchors: [...seen.values()],
      scanComplete: decision.scanComplete,
      stopReason: decision.reason || 'max-rounds',
      limitReached: decision.reason === 'limit',
      cancelled: decision.reason === 'cancelled',
      maxItems: opts.maxItems,
    };
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg) return false;
    if (msg.type === 'FAVVAULT_STOP_COLLECT') {
      runState.cancelled = true;
      sendResponse({ ok: true, wasCollecting: runState.collecting });
      return false;
    }
    if (msg.type !== 'FAVVAULT_COLLECT') return false;
    if (runState.collecting) {
      sendResponse({ ok: false, error: '正在采集中，请等这一轮结束或先点停止' });
      return false;
    }
    (async () => {
      try {
        const platform = Core.detectPlatform(location.href);
        const r = await collectWithScroll(platform, msg.options);
        const items = Core.cardsFromAnchors(r.anchors, platform, location.href);
        sendResponse({
          ok: true, platform, items,
          scanComplete: r.scanComplete, stopReason: r.stopReason,
          limitReached: r.limitReached, cancelled: r.cancelled,
          maxItems: r.maxItems, pageUrl: location.href,
        });
      } catch (err) {
        sendResponse({ ok: false, error: String(err && err.message || err) });
      }
    })();
    return true; // async response
  });
})();
