/*
 * FavVault background service worker.
 * Owns local storage (chrome.storage.local). No network requests at all:
 * data goes page -> this worker -> local storage -> viewer/export, and
 * never leaves the user's machine.
 */
importScripts('core.js');
const Core = self.FavVaultCore;
const STORAGE_KEY = 'favvault_items_v1';
const META_KEY = 'favvault_meta_v1';

async function loadItems() {
  const data = await chrome.storage.local.get(STORAGE_KEY);
  return data[STORAGE_KEY] || [];
}

async function saveItems(items) {
  await chrome.storage.local.set({
    [STORAGE_KEY]: items,
    [META_KEY]: { updatedAt: new Date().toISOString(), count: items.length },
  });
}

async function backupActiveTab(options) {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || !tab.id) throw new Error('没有找到当前标签页');
  const platform = Core.detectPlatform(tab.url || '');
  if (platform === 'generic') {
    throw new Error('请先打开小红书或知乎的收藏页面，再点备份');
  }
  let resp;
  try {
    resp = await chrome.tabs.sendMessage(tab.id,
      { type: 'FAVVAULT_COLLECT', options: Core.normalizeCollectOptions(options) });
  } catch (e) {
    throw new Error('页面还没准备好，请刷新收藏页后再试一次');
  }
  if (!resp || !resp.ok) throw new Error((resp && resp.error) || '采集失败，请刷新页面重试');
  const existing = await loadItems();
  const result = Core.mergeItems(existing, resp.items, {
    platform: resp.platform,
    scanComplete: resp.scanComplete,
  });
  await saveItems(result.items);
  return {
    platform: resp.platform,
    found: resp.items.length,
    added: result.added,
    updated: result.updated,
    flagged: result.flagged,
    total: result.total,
    scanComplete: resp.scanComplete,
    stopReason: resp.stopReason || '',
    limitReached: !!resp.limitReached,
    cancelled: !!resp.cancelled,
    maxItems: resp.maxItems || null,
  };
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    try {
      if (msg.type === 'FAVVAULT_BACKUP') {
        sendResponse({ ok: true, result: await backupActiveTab(msg.options) });
      } else if (msg.type === 'FAVVAULT_STOP_BACKUP') {
        const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
        let stopped = false;
        if (tab && tab.id) {
          try {
            const r = await chrome.tabs.sendMessage(tab.id, { type: 'FAVVAULT_STOP_COLLECT' });
            stopped = !!(r && r.ok);
          } catch { stopped = false; }
        }
        sendResponse({ ok: true, stopped });
      } else if (msg.type === 'FAVVAULT_PROGRESS') {
        // Progress is consumed by the popup directly; just acknowledge here
        // so it does not surface as an "unknown message" error.
        sendResponse({ ok: true });
      } else if (msg.type === 'FAVVAULT_IMPORT') {
        // Restore a JSON export: merge (never replace) in import mode, so
        // importing an old file cannot erase newer local backups or clear
        // possiblyDeleted flags. Items are re-normalized inside mergeItems.
        const existing = await loadItems();
        const result = Core.mergeItems(existing, msg.items || [], { mode: 'import' });
        await saveItems(result.items);
        sendResponse({ ok: true, result: {
          added: result.added, updated: result.updated,
          seen: result.seen, total: result.total,
        } });
      } else if (msg.type === 'FAVVAULT_LIST') {
        sendResponse({ ok: true, items: await loadItems() });
      } else if (msg.type === 'FAVVAULT_STATS') {
        const items = await loadItems();
        const byPlatform = {};
        for (const it of items) byPlatform[it.platform] = (byPlatform[it.platform] || 0) + 1;
        sendResponse({ ok: true, total: items.length, byPlatform });
      } else if (msg.type === 'FAVVAULT_OPEN_VIEWER') {
        await chrome.tabs.create({ url: chrome.runtime.getURL('src/viewer.html') });
        sendResponse({ ok: true });
      } else {
        sendResponse({ ok: false, error: 'unknown message' });
      }
    } catch (err) {
      sendResponse({ ok: false, error: String((err && err.message) || err) });
    }
  })();
  return true;
});
