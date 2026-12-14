(function () {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const status = $('status');
  let collecting = false;

  function setStatus(text, isError) {
    status.textContent = text;
    status.className = 'status' + (isError ? ' error' : '');
  }

  function setCollecting(on) {
    collecting = on;
    $('backup').disabled = on;
    $('limit').disabled = on;
    $('stop').hidden = !on;
    $('stop').disabled = false;
  }

  async function refreshStats() {
    const resp = await chrome.runtime.sendMessage({ type: 'FAVVAULT_STATS' });
    if (resp && resp.ok) {
      const parts = Object.entries(resp.byPlatform)
        .map(([p, n]) => (window.FavVaultCore.PLATFORM_LABEL[p] || p) + ' ' + n + ' 条');
      $('stats').textContent = resp.total
        ? '本地已备份：共 ' + resp.total + ' 条（' + parts.join('，') + '）'
        : '本地还没有备份。打开小红书/知乎收藏页，点下面按钮。';
    }
  }

  // Live progress from the content script: "已采集 N 条（上限 M）".
  chrome.runtime.onMessage.addListener((msg) => {
    if (!msg || msg.type !== 'FAVVAULT_PROGRESS' || !collecting) return;
    setStatus('正在采集…已找到 ' + msg.collected + ' 条（单次上限 ' +
      msg.maxItems + ' 条）。请勿切换标签页，可随时点停止。');
  });

  $('stop').addEventListener('click', async () => {
    $('stop').disabled = true;
    setStatus('正在停止…已采集的收藏会保存到本地。');
    try {
      await chrome.runtime.sendMessage({ type: 'FAVVAULT_STOP_BACKUP' });
    } catch { /* the backup call below will still settle with partial data */ }
  });

  $('backup').addEventListener('click', async () => {
    const maxItems = Number($('limit').value) || 500;
    setCollecting(true);
    setStatus('正在慢慢滚动页面收集收藏（单次上限 ' + maxItems +
      ' 条，随机间隔防风控），请稍等，不要切换标签页…');
    try {
      const resp = await chrome.runtime.sendMessage({
        type: 'FAVVAULT_BACKUP',
        options: { maxItems },
      });
      if (!resp || !resp.ok) throw new Error((resp && resp.error) || '备份失败');
      const r = resp.result;
      let msg = (r.cancelled ? '已停止采集，已保存：'
        : r.scanComplete ? '备份完成（已采完整个收藏页）：'
        : '已保存（还没采完）：') +
        '本页找到 ' + r.found + ' 条，新增 ' + r.added +
        ' 条，本地共 ' + r.total + ' 条。';
      if (r.flagged) msg += ' 其中 ' + r.flagged + ' 条在平台上可能已被删除，本地已保留并标记。';
      if (r.limitReached) {
        msg += ' 已达到单次上限 ' + r.maxItems +
          ' 条，收藏可能还没采完——可调高上限，或再点一次继续补（已备份的不会重复）。';
      } else if (!r.scanComplete && !r.cancelled) {
        msg += '（页面较长未滚完，可再点一次继续补。）';
      }
      setStatus(msg);
      await refreshStats();
    } catch (err) {
      setStatus(String(err.message || err), true);
    } finally {
      setCollecting(false);
    }
  });

  $('openViewer').addEventListener('click', () => {
    chrome.runtime.sendMessage({ type: 'FAVVAULT_OPEN_VIEWER' });
    window.close();
  });

  refreshStats();
})();
