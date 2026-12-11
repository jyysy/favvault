(function () {
  'use strict';
  const Core = window.FavVaultCore;
  const $ = (id) => document.getElementById(id);
  let allItems = [];

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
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

  function render() {
    const items = currentFiltered();
    const deletedCount = allItems.filter((it) => it.possiblyDeleted).length;
    $('count').textContent = '共 ' + allItems.length + ' 条，当前显示 ' + items.length + ' 条' +
      (deletedCount ? '（其中 ' + deletedCount + ' 条平台可能已删除，本地保留）' : '');
    $('empty').hidden = allItems.length > 0;
    $('noResult').hidden = !(allItems.length > 0 && items.length === 0);
    $('list').innerHTML = items.map((it) => `
      <article class="card">
        ${coverHtml(it)}
        <div class="card-body">
          <a class="title" href="${esc(it.url)}" target="_blank" rel="noreferrer">${esc(it.title)}</a>
          <div class="meta">
            <span class="badge">${esc(Core.PLATFORM_LABEL[it.platform] || it.platform)}</span>
            ${it.author ? `<span>${esc(it.author)}</span>` : ''}
            <span>备份于 ${esc((it.firstSeenAt || '').slice(0, 10))}</span>
            ${it.possiblyDeleted ? '<span class="deleted">平台可能已删除 · 本地保留</span>' : ''}
          </div>
          ${it.excerpt ? `<p class="excerpt">${esc(it.excerpt)}</p>` : ''}
        </div>
      </article>`).join('');
  }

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

  function download(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  }

  $('exportMd').addEventListener('click', () => {
    const items = currentFiltered();
    if (!items.length) return;
    const files = Core.itemsToMarkdownFiles(items);
    const zip = Core.createZip(files);
    download(new Blob([zip], { type: 'application/zip' }), 'favvault-markdown.zip');
  });

  $('exportJson').addEventListener('click', () => {
    const items = currentFiltered();
    if (!items.length) return;
    download(new Blob([Core.itemsToJson(items)], { type: 'application/json' }), 'favvault.json');
  });

  $('search').addEventListener('input', render);
  $('platform').addEventListener('change', render);
  $('status').addEventListener('change', render);
  $('sort').addEventListener('change', render);

  chrome.runtime.sendMessage({ type: 'FAVVAULT_LIST' }).then((resp) => {
    if (resp && resp.ok) { allItems = resp.items; render(); }
  });
})();
