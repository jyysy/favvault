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
  const ADAPTERS = {
    xiaohongshu: {
      cardSelector: 'section.note-item, .note-item, [class*="note-item"], [class*="feeds-page"] section',
      authorSelector: '[class*="author"] [class*="name"], [class*="author-name"], .name',
      titleSelector: '[class*="title"], .title',
      excerptSelector: '[class*="desc"], [class*="content"]',
    },
    zhihu: {
      cardSelector: '.ContentItem, .List-item, [class*="ContentItem"]',
      authorSelector: '.AuthorInfo-name, [class*="AuthorInfo"] a, .UserLink-link',
      titleSelector: '.ContentItem-title, h2, [class*="title"]',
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
  function imageCandidates(card, anchor) {
    const out = [];
    const img = card && card.querySelector ? card.querySelector('img') : null;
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

  function cardOf(anchor, adapter) {
    if (adapter.cardSelector) {
      const card = anchor.closest(adapter.cardSelector);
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

  function collectAnchors(platform) {
    const adapter = ADAPTERS[platform] || ADAPTERS.generic;
    const anchors = [];
    document.querySelectorAll('a[href]').forEach((a) => {
      const href = a.href;
      if (!Core.extractId(platform, href)) return; // only content links
      const card = cardOf(a, adapter);
      const img = card && card.querySelector ? card.querySelector('img') : null;
      const pick = (sel) => {
        const el = sel && card && card.querySelector ? card.querySelector(sel) : null;
        return el ? (el.innerText || el.textContent || '').trim() : '';
      };
      anchors.push({
        href,
        text: (a.innerText || a.textContent || '').trim(),
        title: pick(adapter.titleSelector),
        author: pick(adapter.authorSelector),
        excerpt: pick(adapter.excerptSelector),
        ariaLabel: (a.getAttribute && a.getAttribute('aria-label')) || '',
        imageAlt: img ? (img.alt || '') : '',
        imageCandidates: imageCandidates(card, a),
        lines: textLines(card),
      });
    });
    return anchors;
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

  /*
   * Scroll to load more favorites, collecting as we go.
   * Anti rate-limit pacing: randomized pause between scrolls, a single-run
   * item cap, and a user stop button. Only a page that genuinely stops
   * growing counts as a complete scan (see Core.collectStopDecision);
   * stopped/capped runs are partial and never flag deletions.
   */
  async function collectWithScroll(platform, rawOpts) {
    const opts = Core.normalizeCollectOptions(rawOpts);
    const seen = new Map();
    let lastHeight = 0;
    let stableRounds = 0;
    let decision = { stop: false, reason: '', scanComplete: false };
    const startY = window.scrollY;
    runState.collecting = true;
    runState.cancelled = false;
    try {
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
        decision = Core.collectStopDecision({
          ...opts, round, stableRounds,
          collectedCount: seen.size, cancelled: runState.cancelled,
        });
        if (decision.stop) break;
        // Scroll by roughly one viewport (not a teleport to the bottom),
        // then wait a randomized interval before the next round.
        window.scrollBy(0, Math.max(400, Math.floor(window.innerHeight * 0.9)));
        await sleep(Core.randomDelayMs(opts));
        const h = document.documentElement.scrollHeight;
        const atBottom = window.scrollY + window.innerHeight >= h - 4;
        if (h === lastHeight && atBottom) {
          stableRounds++;
        } else {
          stableRounds = 0;
          lastHeight = h;
        }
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
