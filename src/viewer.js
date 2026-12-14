(function () {
  'use strict';
  const Core = window.FavVaultCore;
  const $ = (id) => document.getElementById(id);
  const PAGE_SIZE = 100;
  let allItems = [];
  let shown = PAGE_SIZE;

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  // Escape first, then wrap hits — highlightSegments works on raw text,
  // each segment is escaped independently so item text can never inject HTML.
  function highlighted(text) {
    return Core.highlightSegments(text, $('search').value)
      .map((seg) => seg.hit ? '<mark>' + esc(seg.text) + '</mark>' : esc(seg.text))
      .join('');
  }

  function currentFiltered() {
    return Core.filterItems(allItems, {
      query: $('search').value,
      platform: $('platform').value,
      status: $('status').value,
      sortBy: $('sort').value,
    });
  }

  function placeholderHtml(item) {
    const cover = Core.coverState(item);
    return '<div class="thumb placeholder" aria-hidden="true">' +
      '<span class="placeholder-initial">' + esc(cover.initial || '藏') + '</span>' +
      '<span class="placeholder-label">' + esc(cover.label || '收藏') + '</span></div>';
  }

  function coverHtml(item) {
    const cover = Core.coverState(item);
    if (cover.kind !== 'image') return placeholderHtml(item);
    // referrerpolicy helps against some anti-hotlink checks; if the image
    // still fails (403 / offline), the error handler below swaps in the
    // text placeholder so there is never a broken-image icon.
    return '<img class="thumb" src="' + esc(cover.src) + '" alt="" loading="lazy" ' +
      'referrerpolicy="no-referrer" ' +
      'data-platform="' + esc(item.platform || '') + '" ' +
      'data-title="' + esc(item.title || '') + '">';
  }

  function filtersActive() {
    return Boolean($('search').value.trim()) || $('platform').value !== 'all' ||
      $('status').value !== 'all';
  }

  function render() {
    const items = currentFiltered();
    // Render one page at a time: a library of thousands must not freeze
    // the page. Export below still uses the full filtered list.
    const page = Core.paginate(items, shown, PAGE_SIZE);
    const facets = Core.facetCounts(allItems);
    const breakdown = Object.entries(facets.byPlatform)
      .map(([p, n]) => (Core.PLATFORM_LABEL[p] || p) + ' ' + n).join(' · ');
    $('count').textContent = '共 ' + facets.total + ' 条' +
      (breakdown ? '（' + breakdown + '）' : '') +
      '，当前显示 ' + page.shown + ' / ' + items.length + ' 条' +
      (facets.deleted ? '（其中 ' + facets.deleted + ' 条平台可能已删除，本地保留）' : '');
    $('empty').hidden = allItems.length > 0;
    $('noResult').hidden = !(allItems.length > 0 && items.length === 0);
    $('clearFilters').hidden = !filtersActive();
    $('loadMore').hidden = !page.hasMore;
    if (page.hasMore) {
      $('loadMore').textContent = '显示更多（还剩 ' + (page.total - page.shown) + ' 条）';
    }
    $('list').innerHTML = page.visible.map((it) => `
      <article class="card">
        ${coverHtml(it)}
        <div class="card-body">
          <a class="title" href="${esc(it.url)}" target="_blank" rel="noreferrer">${highlighted(it.title)}</a>
          <div class="meta">
            <span class="badge">${esc(Core.PLATFORM_LABEL[it.platform] || it.platform)}</span>
            ${it.author ? `<button class="author-link" data-author="${esc(it.author)}" title="只看这位作者的收藏">${highlighted(it.author)}</button>` : ''}
            <span>备份于 ${esc((it.firstSeenAt || '').slice(0, 10))}</span>
            ${it.possiblyDeleted ? '<span class="deleted">平台可能已删除 · 本地保留</span>' : ''}
          </div>
          ${it.excerpt ? `<p class="excerpt">${highlighted(it.excerpt)}</p>` : ''}
        </div>
      </article>`).join('');
  }

  function resetAndRender() { shown = PAGE_SIZE; render(); }

  // Image load failures do not bubble; listen in the capture phase and
  // replace the broken <img> with the same text placeholder used for
  // items that never had a cover.
  $('list').addEventListener('error', (ev) => {
    const img = ev.target;
    if (!img || img.tagName !== 'IMG') return;
    const holder = document.createElement('div');
    holder.innerHTML = placeholderHtml({
      platform: img.dataset.platform,
      title: img.dataset.title,
      image: '',
    });
    img.replaceWith(holder.firstElementChild);
  }, true);

  // Clicking an author filters the library to that author.
  $('list').addEventListener('click', (ev) => {
    const btn = ev.target.closest && ev.target.closest('.author-link');
    if (!btn) return;
    $('search').value = '作者：' + btn.dataset.author;
    resetAndRender();
  });

  function download(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  }

  function notice(msg) {
    $('notice').textContent = msg;
    $('notice').hidden = !msg;
  }

  // Export always covers the full filtered list (not just the visible
  // page); when a filter is active the filename says 筛选结果 so a subset
  // is never mistaken for a full-library backup.
  $('exportMd').addEventListener('click', () => {
    const items = currentFiltered();
    if (!items.length) { notice('当前没有可导出的收藏（先备份，或清除筛选再试）。'); return; }
    const now = new Date().toISOString();
    const files = Core.itemsToMarkdownFiles(items, { index: true, exportedAt: now });
    const zip = Core.createZip(files);
    download(new Blob([zip], { type: 'application/zip' }),
      Core.exportFilename('markdown', now, filtersActive()));
    notice('已导出 ' + items.length + ' 条为 Markdown（zip 内含索引.md）' +
      (filtersActive() ? '——注意这是筛选结果，不是全部收藏。' : '。'));
  });

  $('exportJson').addEventListener('click', () => {
    const items = currentFiltered();
    if (!items.length) { notice('当前没有可导出的收藏（先备份，或清除筛选再试）。'); return; }
    const now = new Date().toISOString();
    download(new Blob([Core.itemsToJson(items, now)], { type: 'application/json' }),
      Core.exportFilename('json', now, filtersActive()));
    notice('已导出 ' + items.length + ' 条为 JSON，之后可用「导入 JSON」导回' +
      (filtersActive() ? '——注意这是筛选结果，不是全部收藏。' : '。'));
  });

  // Restore / migrate: parse locally, merge in the background worker
  // (import mode keeps earliest backup time and deleted flags).
  $('importJson').addEventListener('click', () => $('importFile').click());
  $('importFile').addEventListener('change', async (ev) => {
    const file = ev.target.files && ev.target.files[0];
    ev.target.value = '';
    if (!file) return;
    if (file.size > 20 * 1024 * 1024) { notice('文件超过 20MB，已拒绝导入。'); return; }
    try {
      const parsed = Core.parseImportJson(await file.text());
      if (!parsed.items.length) {
        notice('文件里没有可导入的收藏（' + parsed.skipped + ' 条无效条目已跳过）。');
        return;
      }
      const resp = await chrome.runtime.sendMessage(
        { type: 'FAVVAULT_IMPORT', items: parsed.items });
      if (!resp || !resp.ok) throw new Error((resp && resp.error) || '导入失败');
      const r = resp.result;
      notice('导入完成：新增 ' + r.added + ' 条，更新 ' + r.updated + ' 条' +
        (parsed.skipped ? '，跳过无效条目 ' + parsed.skipped + ' 条' : '') +
        '，收藏库共 ' + r.total + ' 条。');
      const list = await chrome.runtime.sendMessage({ type: 'FAVVAULT_LIST' });
      if (list && list.ok) { allItems = list.items; resetAndRender(); }
    } catch (err) {
      notice('导入失败：' + String((err && err.message) || err));
    }
  });

  $('loadMore').addEventListener('click', () => { shown += PAGE_SIZE; render(); });
  $('clearFilters').addEventListener('click', () => {
    $('search').value = '';
    $('platform').value = 'all';
    $('status').value = 'all';
    resetAndRender();
    $('search').focus();
  });

  $('search').addEventListener('input', resetAndRender);
  $('platform').addEventListener('change', resetAndRender);
  $('status').addEventListener('change', resetAndRender);
  $('sort').addEventListener('change', resetAndRender);

  document.addEventListener('keydown', (ev) => {
    const tag = (ev.target && ev.target.tagName) || '';
    if (ev.key === '/' && tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'SELECT') {
      ev.preventDefault();
      $('search').focus();
      $('search').select();
    } else if (ev.key === 'Escape' && document.activeElement === $('search') && $('search').value) {
      $('search').value = '';
      resetAndRender();
    }
  });

  chrome.runtime.sendMessage({ type: 'FAVVAULT_LIST' }).then((resp) => {
    if (resp && resp.ok) { allItems = resp.items; render(); }
  });
})();
