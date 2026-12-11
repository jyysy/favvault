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
    },
    zhihu: {
      cardSelector: '.ContentItem, .List-item, [class*="ContentItem"]',
      authorSelector: '.AuthorInfo-name, [class*="AuthorInfo"] a, .UserLink-link',
      titleSelector: '.ContentItem-title, h2, [class*="title"]',
    },
    generic: { cardSelector: 'article, li, section', authorSelector: '', titleSelector: 'h1,h2,h3' },
  };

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
      const titleEl = adapter.titleSelector && card && card.querySelector
        ? card.querySelector(adapter.titleSelector) : null;
      const authorEl = adapter.authorSelector && card && card.querySelector
        ? card.querySelector(adapter.authorSelector) : null;
      anchors.push({
        href,
        text: (a.innerText || a.textContent || '').trim(),
        title: titleEl ? (titleEl.innerText || titleEl.textContent || '').trim() : '',
        author: authorEl ? (authorEl.innerText || authorEl.textContent || '').trim() : '',
        image: img ? (img.currentSrc || img.src || '') : '',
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
        for (const a of collectAnchors(platform)) {
          if (seen.size >= opts.maxItems && !seen.has(a.href)) continue;
          seen.set(a.href, a);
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
