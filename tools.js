/* Made by Basit · © Basit */
/**
 * Temu Order Exporter — Workspace & Tools (v5.6.2)
 */
(() => {
  'use strict';
  const C = window.TEMU_CONSTANTS;
  const { STORAGE_KEYS, MSG, HISTORY_LIMIT } = C;
  const STATE_KEY    = STORAGE_KEYS.STATE;
  const UI_KEY       = STORAGE_KEYS.UI;
  const HISTORY_KEY  = STORAGE_KEYS.HISTORY;
  const SCHEDULE_KEY = STORAGE_KEYS.SCHEDULE;
  const COLS_KEY     = STORAGE_KEYS.COLUMNS;
  const BULK_URL     = `${C.SELLER_ORIGIN}${C.BULK_PATH}`;

  let state          = defaultState();
  let historyEntries = [];
  let uiPrefs        = { ...C.DEFAULT_UI_PREFS };
  let schedulePrefs  = { enabled: false, time: '09:00' };
  let selectedColumns = null; // null = use MAIN_COLUMNS default
  let busy = false;

  const $  = sel => document.querySelector(sel);
  const $$ = sel => [...document.querySelectorAll(sel)];

  /* ── State helpers ──────────────────────────────────────── */
  function defaultState() {
    return { version: 8, status: 'idle', sourceUrl: '', rows: [], records: [], errors: [], warnings: [], inFlight: [], attempts: {}, updatedAt: null };
  }
  function cleanRecord(r) {
    if (!r) return r;
    const { __key, __index, __attempts, __lineIndex, ...clean } = r;
    return clean;
  }
  function formatDate(value) {
    try { return new Date(value).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }); }
    catch (_) { return value || ''; }
  }
  function stats() {
    const total   = Array.isArray(state.rows)    ? state.rows.length    : 0;
    const records = Array.isArray(state.records) ? state.records        : [];
    const done    = new Set(records.map(r => r.__key || `${r['Order No']||''}::${r['Tracking Number']||''}`)).size;
    return {
      total, done, rows: records.length,
      errors:   (state.errors   || []).length,
      warnings: (state.warnings || []).length,
      percent: total ? Math.min(100, Math.round(done / total * 100)) : 0
    };
  }

  /* ── Messaging ──────────────────────────────────────────── */
  function send(message) {
    return new Promise((resolve) => {
      if (typeof chrome === 'undefined' || !chrome?.runtime?.id) {
        resolve({ ok: false, error: 'Extension reloaded.' });
        return;
      }
      try {
        chrome.runtime.sendMessage(message, response => {
          const err = chrome.runtime.lastError;
          if (err) resolve({ ok: false, error: err.message }); else resolve(response || {});
        });
      } catch (e) {
        resolve({ ok: false, error: e?.message || 'Messaging error' });
      }
    });
  }

  /* ── Toast feedback ─────────────────────────────────────── */
  function feedback(message, tone = 'info') {
    const el = $('[data-role="feedback"]');
    if (!el) return;
    el.textContent = message;
    el.dataset.tone = tone;
    el.hidden = false;
    clearTimeout(feedback._t);
    feedback._t = setTimeout(() => { el.hidden = true; }, 4000);
  }

  /* ── Status copy ────────────────────────────────────────── */
  function statusCopy() {
    if (state.status === 'running')  return ['Running',              'Live extraction is in progress.'];
    if (state.status === 'paused')   return ['Paused',               'Checkpoint saved — ready to resume.'];
    if (state.status === 'complete' && state.errors?.length)   return ['Complete with errors', 'Successful records ready; retry failed orders.'];
    if (state.status === 'complete' && state.warnings?.length) return ['Complete with notes',  'Workbook ready — review notes in diagnostics.'];
    if (state.status === 'complete') return ['Complete',             'Workbook is ready for download.'];
    return ['Ready', 'Open the bulk-shipping page to begin.'];
  }

  /* ── Render state ───────────────────────────────────────── */
  function renderState() {
    const data = stats();
    const [status, detail] = statusCopy();

    $('[data-role="status"]').textContent       = status;
    $('[data-role="status-detail"]').textContent = detail;
    $('[data-role="progress-fill"]').style.width = `${data.percent}%`;
    $('[data-role="progress-text"]').textContent  = data.total ? `${data.done} of ${data.total} orders processed` : 'No orders loaded · Open bulk page to start';
    $('[data-role="progress-percent"]').textContent = `${data.percent}%`;
    $('[data-stat="orders"]').textContent   = `${data.done}/${data.total || 0}`;
    $('[data-stat="rows"]').textContent     = String(data.rows);
    $('[data-stat="errors"]').textContent   = String(data.errors);
    $('[data-stat="warnings"]').textContent = String(data.warnings);

    // Status chip
    const chip = $('[data-role="status-chip"]');
    if (chip) {
      chip.dataset.status = state.status;
      chip.textContent = state.status.toUpperCase();
    }
    // Status card
    const card = $('[data-role="status-card"]');
    if (card) card.dataset.status = state.status;

    // Buttons
    const retryBtn    = $('#btn-retry');
    const downloadBtn = $('#btn-download');
    const stopBtn     = $('#btn-stop');
    if (retryBtn)    retryBtn.disabled    = !data.errors || state.status === 'running';
    if (downloadBtn) downloadBtn.disabled = !data.rows;
    if (stopBtn)     stopBtn.disabled     = state.status === 'idle' && !data.rows;
  }

  /* ── Empty state helper ─────────────────────────────────── */
  function emptyEl(text) {
    const el = document.createElement('div');
    el.className = 'tp-empty';
    el.textContent = text;
    return el;
  }

  /* ── History status badge ───────────────────────────────── */
  function historyBadge(entry) {
    const span = document.createElement('span');
    if (entry.completed) {
      if ((entry.errors || 0) > 0) { span.textContent = 'Partial';  span.className = 'tp-history-badge partial'; }
      else                         { span.textContent = 'Complete'; span.className = 'tp-history-badge complete'; }
    } else {
      span.textContent = 'Incomplete'; span.className = 'tp-history-badge incomplete';
    }
    return span;
  }

  /* ── Render history (with search filter) ────────────────── */
  function renderHistory(filter = '') {
    const list = $('[data-role="history-list"]');
    list.replaceChildren();
    if (!historyEntries.length) {
      list.appendChild(emptyEl('No saved sheets yet. Completed workbooks will appear here.'));
      return;
    }
    const q = filter.toLowerCase().trim();
    let shown = 0;
    historyEntries.slice(0, HISTORY_LIMIT).forEach(entry => {
      const dateStr = formatDate(entry.createdAt);
      const metaStr = `${entry.orders||0} orders ${entry.rows||0} rows`;
      if (q && !dateStr.toLowerCase().includes(q) && !metaStr.toLowerCase().includes(q)) return;
      shown++;

      const item = document.createElement('div');
      item.className = 'tp-history-item';

      const iconWrap = document.createElement('div');
      iconWrap.className = 'tp-history-icon-wrap';
      iconWrap.innerHTML = `<svg viewBox="0 0 16 16" fill="none"><path d="M4 2h5l3 3v9H4V2Z" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/><path d="M9 2v3h3" stroke="currentColor" stroke-width="1.3"/><path d="M6 8h4M6 11h4" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/></svg>`;

      const main = document.createElement('div');
      main.className = 'tp-history-main';

      const topRow = document.createElement('div');
      topRow.className = 'tp-history-top-row';
      const title = document.createElement('strong');
      title.textContent = dateStr;
      topRow.append(title, historyBadge(entry));

      const meta = document.createElement('small');
      meta.textContent = `${Number(entry.orders)||0} orders · ${Number(entry.rows)||0} rows · ${Number(entry.errors)||0} errors`;
      main.append(topRow, meta);

      const actions = document.createElement('div');
      actions.className = 'tp-history-actions';
      [['download', 'Download', '↓'], ['delete', 'Delete', '×']].forEach(([action, label, text]) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.dataset.historyAction = action;
        btn.dataset.historyId = entry.id;
        btn.title = label; btn.setAttribute('aria-label', label);
        btn.textContent = text;
        actions.appendChild(btn);
      });

      item.append(iconWrap, main, actions);
      list.appendChild(item);
    });

    if (shown === 0 && q) {
      list.appendChild(emptyEl(`No history matches "${filter}".`));
    }
  }

  /* ── Universal Order & Tracking Search ──────────────────── */
  function allHistoricalRecords() {
    const records = [];
    (historyEntries || []).forEach(entry => {
      const batchDate = formatDate(entry.createdAt);
      (entry.records || []).forEach(rec => {
        records.push({ ...rec, __batchDate: batchDate, __batchId: entry.id });
      });
    });
    return records;
  }

  function renderGlobalSearch(filter = '') {
    const list = $('[data-role="global-search-results"]');
    const badge = $('[data-role="global-search-count"]');
    if (!list) return;
    list.replaceChildren();

    const allRecords = allHistoricalRecords();
    if (badge) badge.textContent = `${allRecords.length} order${allRecords.length === 1 ? '' : 's'} indexed`;

    const q = filter.toLowerCase().trim();
    if (!q) {
      list.appendChild(emptyEl(
        allRecords.length
          ? `Type any Order ID, Tracking #, Customer Name, or SKU above to search across ${allRecords.length} indexed orders.`
          : 'No historical orders indexed yet. Completed sessions will be searchable here.'
      ));
      return;
    }

    const matched = allRecords.filter(r => {
      const orderNo   = String(r['Order No'] || '').toLowerCase();
      const tracking  = String(r['Tracking Number'] || '').toLowerCase();
      const customer  = String(r['Customer Name'] || '').toLowerCase();
      const product   = String(r['Product Details'] || '').toLowerCase();
      const sku       = String(r['SKU ID'] || '').toLowerCase();
      const goods     = String(r['Goods ID'] || '').toLowerCase();
      const carrier   = String(r['Carrier'] || '').toLowerCase();
      const shipFrom  = String(r['Shipping From'] || '').toLowerCase();
      return orderNo.includes(q) || tracking.includes(q) || customer.includes(q) ||
             product.includes(q) || sku.includes(q) || goods.includes(q) || carrier.includes(q) || shipFrom.includes(q);
    });

    if (badge) badge.textContent = `${matched.length} order${matched.length === 1 ? '' : 's'} found`;

    if (!matched.length) {
      list.appendChild(emptyEl(`No orders matched "${filter}".`));
      return;
    }

    matched.slice(0, 60).forEach(record => {
      const card = document.createElement('div');
      card.className = 'tp-global-order-card';

      const header = document.createElement('div');
      header.className = 'tp-global-order-header';

      const snDiv = document.createElement('div');
      snDiv.className = 'tp-global-order-sn';
      snDiv.innerHTML = `<span>📦 <strong>${record['Order No'] || 'Unknown Order'}</strong></span><span class="tp-history-badge complete">${record.__batchDate}</span>`;

      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'tp-copy-btn';
      copyBtn.textContent = 'Copy Details';
      copyBtn.title = 'Copy complete order row as text';
      copyBtn.addEventListener('click', () => {
        const text = Object.entries(record)
          .filter(([k]) => !k.startsWith('__'))
          .map(([k, v]) => `${k}: ${v}`)
          .join('\n');
        navigator.clipboard.writeText(text);
        feedback(`Order ${record['Order No']} details copied to clipboard!`, 'success');
      });

      header.append(snDiv, copyBtn);

      const grid = document.createElement('div');
      grid.className = 'tp-global-order-grid';

      const fields = [
        ['Customer', record['Customer Name'] || '—'],
        ['Tracking #', record['Tracking Number'] || '—', true],
        ['Carrier', record['Carrier'] || '—'],
        ['Product', record['Product Details'] || '—'],
        ['Qty', record['Qty (No)'] || '1'],
        ['Revenue', record['Est. Revenue'] || '—'],
        ['Shipping', record['Shipping Cost'] || '—'],
        ['SKU ID', record['SKU ID'] || '—'],
        ['Goods ID', record['Goods ID'] || '—'],
        ['Shipping From', record['Shipping From'] || '—']
      ];

      fields.forEach(([label, val, isTracking]) => {
        const f = document.createElement('div');
        f.className = 'tp-global-field';
        const span = document.createElement('span');
        span.textContent = label;
        const strong = document.createElement('strong');
        strong.textContent = val;
        if (isTracking && val !== '—') {
          strong.className = 'tracking';
          const copyPill = document.createElement('button');
          copyPill.type = 'button';
          copyPill.className = 'tp-copy-btn';
          copyPill.textContent = 'Copy';
          copyPill.title = 'Copy tracking number';
          copyPill.addEventListener('click', (e) => {
            e.stopPropagation();
            navigator.clipboard.writeText(val);
            feedback(`Tracking # ${val} copied!`, 'success');
          });
          strong.appendChild(copyPill);
        }
        f.append(span, strong);
        grid.appendChild(f);
      });

      card.append(header, grid);
      list.appendChild(card);
    });
  }

  /* ── Products & Filters (orders per product / warehouse) ─── */
  function productSourceRecords() {
    const source = $('#products-source')?.value || 'current';
    if (source === 'current') return (state.records || []).map(cleanRecord);
    if (source === 'all') return allHistoricalRecords().map(cleanRecord);
    const entry = historyEntries.find(e => e.id === source);
    return (entry?.records || []).map(cleanRecord);
  }

  function renderProductSourceOptions() {
    const select = $('#products-source');
    if (!select) return;
    const previous = select.value || 'current';
    select.replaceChildren();
    const add = (value, text) => {
      const opt = document.createElement('option');
      opt.value = value; opt.textContent = text;
      select.appendChild(opt);
    };
    add('current', `Current batch (${(state.records || []).length} rows)`);
    historyEntries.forEach(entry => add(entry.id, `Saved: ${formatDate(entry.createdAt)} · ${Number(entry.orders) || 0} orders`));
    if (historyEntries.length > 1) add('all', 'All saved sheets');
    select.value = [...select.options].some(o => o.value === previous) ? previous : 'current';
  }

  function renderWarehouseOptions(records) {
    const select = $('#products-warehouse');
    if (!select) return;
    const previous = select.value || '';
    const counts = new Map();
    records.forEach(r => {
      const w = C.normalize(r['Shipping From']) || '(not captured)';
      counts.set(w, (counts.get(w) || 0) + 1);
    });
    select.replaceChildren();
    const all = document.createElement('option');
    all.value = ''; all.textContent = 'All warehouses';
    select.appendChild(all);
    [...counts.entries()].sort((a, b) => b[1] - a[1]).forEach(([name]) => {
      const opt = document.createElement('option');
      opt.value = name; opt.textContent = name;
      select.appendChild(opt);
    });
    select.value = counts.has(previous) ? previous : '';
  }

  let shownProductGroups = [];
  let lastScopedRecords  = [];

  function filteredProductGroups() {
    const records   = productSourceRecords();
    renderWarehouseOptions(records);
    const warehouse = $('#products-warehouse')?.value || '';
    const mode      = $('#products-group')?.value || 'product';
    const minOrders = Math.max(1, Number($('#products-min')?.value) || 1);
    const q         = ($('#products-search')?.value || '').toLowerCase().trim();
    const scoped = warehouse
      ? records.filter(r => (C.normalize(r['Shipping From']) || '(not captured)') === warehouse)
      : records;
    lastScopedRecords = scoped;
    return C.summarizeProducts(scoped, mode).filter(group => {
      if (group.orders < minOrders) return false;
      if (!q) return true;
      return [group.product, ...group.skuIds, ...group.goodsIds].some(v => String(v).toLowerCase().includes(q));
    });
  }

  function copyText(text, message) {
    navigator.clipboard.writeText(text)
      .then(() => feedback(message, 'success'))
      .catch(() => feedback('Clipboard is not available.', 'error'));
  }

  function renderProducts() {
    const list  = $('[data-role="products-list"]');
    const badge = $('[data-role="products-count"]');
    if (!list) return;
    list.replaceChildren();
    shownProductGroups = filteredProductGroups();
    const totalOrders = new Set(shownProductGroups.flatMap(g => g.orderNos)).size;
    if (badge) badge.textContent = `${shownProductGroups.length} product${shownProductGroups.length === 1 ? '' : 's'} · ${totalOrders} orders`;
    if (!shownProductGroups.length) {
      list.appendChild(emptyEl(productSourceRecords().length
        ? 'No products match these filters.'
        : 'No order rows in this data source yet. Run an export or pick a saved sheet.'));
      return;
    }
    shownProductGroups.forEach((group, index) => {
      const card = document.createElement('div');
      card.className = 'tp-product-card';

      const count = document.createElement('div');
      count.className = 'tp-product-count';
      const n = document.createElement('strong'); n.textContent = String(group.orders);
      const l = document.createElement('small');  l.textContent = group.orders === 1 ? 'ORDER' : 'ORDERS';
      count.append(n, l);

      const main = document.createElement('div');
      main.className = 'tp-product-main';
      const title = document.createElement('div');
      title.className = 'tp-product-title';
      title.textContent = group.product;
      const meta = document.createElement('div');
      meta.className = 'tp-product-meta';
      const parts = [
        ['Qty', String(group.qty)],
        group.goodsIds.length ? ['Goods ID', group.goodsIds.join(', ')] : null,
        group.skuIds.length ? ['SKU', group.skuIds.join(', ')] : null,
        ['Ships from', group.warehouses.join(' | ') || '—']
      ].filter(Boolean);
      parts.forEach(([k, v], i) => {
        if (i) meta.append(' · ');
        const b = document.createElement('b'); b.textContent = `${k}: `;
        meta.append(b, v);
      });
      main.append(title, meta);

      const actions = document.createElement('div');
      actions.className = 'tp-product-actions';
      const mk = (text, action) => {
        const btn = document.createElement('button');
        btn.type = 'button'; btn.className = 'tp-copy-btn';
        btn.textContent = text;
        btn.dataset.productAction = action;
        btn.dataset.productIndex = String(index);
        return btn;
      };
      actions.append(mk('Copy Order Nos', 'copy'), mk('Download Excel', 'download'), mk('Show orders', 'toggle'));

      card.append(count, main, actions);
      list.appendChild(card);
    });
  }

  function groupOrderLines(group) {
    const seen = new Set();
    return group.records.filter(r => {
      const key = r['Order No'] || '';
      if (seen.has(key)) return false;
      seen.add(key); return true;
    }).map(r => [r['Order No'], r['Tracking Number'], r['Customer Name'], `x${r['Qty (No)'] || 1}`].filter(Boolean).join('  ·  '));
  }

  function downloadGroupRecords(groups, suffix) {
    // Only the product lines of the chosen groups, in the original sheet order,
    // so same-order rows stay adjacent and cell merging still works.
    const wanted = new Set(groups.flatMap(g => g.records));
    const rows = lastScopedRecords.filter(r => wanted.has(r));
    if (!rows.length) { feedback('Nothing to download for this filter.', 'warning'); return; }
    const cols = selectedColumns && selectedColumns.length ? selectedColumns : undefined;
    window.TemuXlsx.downloadWorkbook(rows, [], cols, uiPrefs.mergeCells !== false, suffix);
    feedback(`Downloading ${new Set(rows.map(r => r['Order No'])).size} orders…`, 'success');
  }

  $('[data-role="products-list"]')?.addEventListener('click', event => {
    const btn = event.target.closest('[data-product-action]');
    if (!btn) return;
    const group = shownProductGroups[Number(btn.dataset.productIndex)];
    if (!group) return;
    const action = btn.dataset.productAction;
    if (action === 'copy') copyText(group.orderNos.join('\n'), `${group.orderNos.length} order numbers copied.`);
    if (action === 'download') downloadGroupRecords([group], group.skuIds[0] || group.goodsIds[0] || 'product');
    if (action === 'toggle') {
      const card = btn.closest('.tp-product-card');
      const existing = card.querySelector('.tp-product-orders');
      if (existing) { existing.remove(); btn.textContent = 'Show orders'; return; }
      const box = document.createElement('div');
      box.className = 'tp-product-orders';
      box.textContent = groupOrderLines(group).join('\n');
      card.appendChild(box);
      btn.textContent = 'Hide orders';
    }
  });

  $('#btn-products-copy-all')?.addEventListener('click', () => {
    const nos = [...new Set(shownProductGroups.flatMap(g => g.orderNos))];
    if (!nos.length) { feedback('No orders in the current filter.', 'warning'); return; }
    copyText(nos.join('\n'), `${nos.length} order numbers copied.`);
  });
  $('#btn-products-download-all')?.addEventListener('click', () => {
    if (!shownProductGroups.length) { feedback('No orders in the current filter.', 'warning'); return; }
    downloadGroupRecords(shownProductGroups, 'filtered');
  });
  ['#products-source', '#products-group', '#products-warehouse', '#products-min', '#products-search'].forEach(sel => {
    $(sel)?.addEventListener(sel === '#products-search' || sel === '#products-min' ? 'input' : 'change', () => renderProducts());
  });

  /* ── Render diagnostics ─────────────────────────────────── */
  function renderDiagnostics() {
    const list = $('[data-role="diagnostics"]');
    list.replaceChildren();
    const rows = [
      ...(state.errors   || []).map(e => ({ ...e, tone: 'error',   label: 'Error' })),
      ...(state.warnings || []).map(w => ({ ...w, tone: 'warning', label: 'Note'  }))
    ];
    $('[data-role="diagnostic-count"]').textContent = `${rows.length} entr${rows.length === 1 ? 'y' : 'ies'}`;
    if (!rows.length) {
      list.appendChild(emptyEl('No errors or parser notes in the current batch.'));
      return;
    }
    rows.slice(0, 80).forEach(row => {
      const item = document.createElement('div');
      item.className = 'tp-diagnostic';
      item.dataset.tone = row.tone;
      const strong = document.createElement('strong');
      strong.textContent = row.label;
      const small = document.createElement('small');
      small.textContent = row.message || 'No additional details available.';
      item.append(strong, small);
      list.appendChild(item);
    });
  }

  /* ── Schedule status ────────────────────────────────────── */
  function renderScheduleStatus() {
    const note = $('[data-role="schedule-status"]');
    if (!note) return;
    if (schedulePrefs.enabled && schedulePrefs.time) {
      note.textContent = `Daily reminder set for ${schedulePrefs.time}. The bulk-shipping page opens automatically; Chrome must be running.`;
      note.style.color = 'var(--tp-green)';
    } else {
      note.textContent = 'Schedule not set. Enable above and save to activate.';
      note.style.color = '';
    }
    const timeRow = $('#schedule-time-row');
    if (timeRow) timeRow.style.display = schedulePrefs.enabled ? 'flex' : 'none';
  }

  /* ── Column selector ────────────────────────────────────── */
  const DEFAULT_COLUMNS = () => window.TemuXlsx?.MAIN_COLUMNS || [];
  const ALL_COLUMNS     = () => window.TemuXlsx?.ALL_COLUMNS  || DEFAULT_COLUMNS();

  function renderColGrid() {
    const grid = $('#col-grid');
    if (!grid) return;
    const allCols = ALL_COLUMNS();
    const defCols = new Set(DEFAULT_COLUMNS());
    const active  = new Set(selectedColumns || DEFAULT_COLUMNS());

    grid.replaceChildren();
    allCols.forEach(col => {
      const label = document.createElement('label');
      label.className = 'tp-col-item' + (active.has(col) ? ' is-checked' : '') + (!defCols.has(col) ? ' is-new' : '');
      label.setAttribute('title', col);

      const input = document.createElement('input');
      input.type = 'checkbox';
      input.value = col;
      input.checked = active.has(col);
      input.setAttribute('aria-label', col);

      const span = document.createElement('span');
      span.textContent = col;

      input.addEventListener('change', () => {
        if (input.checked) { label.classList.add('is-checked'); active.add(col); }
        else               { label.classList.remove('is-checked'); active.delete(col); }
        selectedColumns = allCols.filter(c => active.has(c)); // preserve order
        chrome.storage.local.set({ [COLS_KEY]: selectedColumns }).catch(() => {});
        feedback(`Column "${col}" ${input.checked ? 'added to' : 'removed from'} export.`, 'info');
      });

      label.append(input, span);
      grid.appendChild(label);
    });
  }

  /* ── Save schedule ──────────────────────────────────────── */
  async function saveSchedule() {
    try {
      await chrome.storage.local.set({ [SCHEDULE_KEY]: schedulePrefs });
      if (schedulePrefs.enabled && schedulePrefs.time) {
        await send({ type: MSG.SCHEDULE_SET, time: schedulePrefs.time, enabled: true });
        feedback(`Daily reminder set for ${schedulePrefs.time}.`, 'success');
      } else {
        await send({ type: MSG.SCHEDULE_SET, enabled: false });
        feedback('Reminder cleared.', 'success');
      }
    } catch (_) { feedback('Could not save schedule.', 'error'); }
    renderScheduleStatus();
  }

  /* ── Load all data ──────────────────────────────────────── */
  async function load() {
    try {
      const [response, stored] = await Promise.all([
        send({ type: MSG.GET_STATE }),
        chrome.storage.local.get([HISTORY_KEY, UI_KEY, SCHEDULE_KEY, COLS_KEY])
      ]);
      state          = { ...defaultState(), ...(response.state || {}) };
      historyEntries = Array.isArray(stored[HISTORY_KEY]) ? stored[HISTORY_KEY].slice(0, HISTORY_LIMIT) : [];
      uiPrefs        = { ...uiPrefs, ...(stored[UI_KEY]       || {}) };
      schedulePrefs  = { ...schedulePrefs, ...(stored[SCHEDULE_KEY] || {}) };
      selectedColumns = Array.isArray(stored[COLS_KEY]) && stored[COLS_KEY].length ? stored[COLS_KEY] : null;
    } catch (_) {
      try {
        const stored = await chrome.storage.local.get([STATE_KEY, HISTORY_KEY, UI_KEY, SCHEDULE_KEY, COLS_KEY]);
        state          = { ...defaultState(), ...(stored[STATE_KEY]     || {}) };
        historyEntries = Array.isArray(stored[HISTORY_KEY]) ? stored[HISTORY_KEY].slice(0, HISTORY_LIMIT) : [];
        uiPrefs        = { ...uiPrefs, ...(stored[UI_KEY]       || {}) };
        schedulePrefs  = { ...schedulePrefs, ...(stored[SCHEDULE_KEY] || {}) };
        selectedColumns = Array.isArray(stored[COLS_KEY]) && stored[COLS_KEY].length ? stored[COLS_KEY] : null;
      } catch (err) { feedback('Could not load workspace data.', 'error'); }
    }

    // Sync toggles
    $$('[data-setting]').forEach(input => {
      const key = input.dataset.setting;
      if (key === 'scheduleEnabled') input.checked = Boolean(schedulePrefs.enabled);
      else if (key in uiPrefs) input.checked = Boolean(uiPrefs[key]);
    });
    const timeInput = $('[data-role="schedule-time"]');
    if (timeInput && schedulePrefs.time) timeInput.value = schedulePrefs.time;

    // Sync speed profile radio
    const speedRadio = $(`input[name="speedProfile"][value="${uiPrefs.speedProfile || 'balanced'}"]`);
    if (speedRadio) speedRadio.checked = true;

    renderState();
    renderHistory();
    renderGlobalSearch($('#global-order-search')?.value || '');
    renderDiagnostics();
    renderScheduleStatus();
    renderColGrid();
    renderProductSourceOptions();
    renderProducts();
  }

  /* ── Download helper (passes selected columns) ──────────── */
  function downloadRecords(records, errors) {
    const cols = selectedColumns && selectedColumns.length ? selectedColumns : undefined;
    window.TemuXlsx.downloadWorkbook(records, errors, cols, uiPrefs.mergeCells !== false);
  }

  /* ── Action runner ──────────────────────────────────────── */
  async function run(action, trigger) {
    if (busy) return;
    busy = true;
    if (trigger) { trigger.disabled = true; trigger.setAttribute('aria-busy', 'true'); }
    try {
      if (action === 'open-bulk') {
        await chrome.tabs.create({ url: state.sourceUrl || BULK_URL }); return;
      }
      if (action === 'resume') {
        const sent = await send({ type: MSG.OPEN_PANEL });
        if (!sent?.ok) await chrome.tabs.create({ url: state.sourceUrl || BULK_URL });
        return;
      }
      if (action === 'retry')    await send({ type: MSG.RETRY_FAILED });
      if (action === 'stop')     await send({ type: MSG.STOP_JOB });
      if (action === 'download-current') {
        const records = (state.records || []).map(cleanRecord);
        if (!records.length) { feedback('No workbook rows are ready yet.', 'warning'); return; }
        downloadRecords(records, [...(state.errors||[]), ...(state.warnings||[]).map(w => ({ ...w, message: w.message || 'Parser warning' }))]);
        feedback('Workbook download started.', 'success'); return;
      }
      if (action === 'clear-history') {
        historyEntries = [];
        await chrome.storage.local.set({ [HISTORY_KEY]: [] });
        feedback('Sheet history cleared.', 'success');
        renderHistory(); return;
      }
      if (action === 'refresh')       { await load(); feedback('Workspace refreshed.', 'success'); return; }
      if (action === 'save-schedule') { await saveSchedule(); return; }
      if (action === 'cols-all') {
        selectedColumns = [...ALL_COLUMNS()];
        await chrome.storage.local.set({ [COLS_KEY]: selectedColumns });
        renderColGrid(); feedback('All columns selected.', 'success'); return;
      }
      if (action === 'cols-default') {
        selectedColumns = null;
        await chrome.storage.local.remove(COLS_KEY);
        renderColGrid(); feedback('Columns reset to default.', 'success'); return;
      }
      await load();
    } catch (error) {
      feedback(error?.message || 'Action could not be completed.', 'error');
    } finally {
      busy = false;
      if (trigger) { trigger.disabled = false; trigger.removeAttribute('aria-busy'); }
      renderState();
    }
  }

  /* ── Event listeners ────────────────────────────────────── */
  // History list clicks
  $('[data-role="history-list"]').addEventListener('click', event => {
    const btn = event.target.closest('[data-history-action]');
    if (!btn) return;
    const entry = historyEntries.find(e => e.id === btn.dataset.historyId);
    if (!entry) return;
    if (btn.dataset.historyAction === 'download') {
      downloadRecords((entry.records || []).map(cleanRecord), entry.errorsData || []);
      feedback('Downloading history workbook…', 'success');
    }
    if (btn.dataset.historyAction === 'delete') {
      historyEntries = historyEntries.filter(e => e.id !== entry.id);
      chrome.storage.local.set({ [HISTORY_KEY]: historyEntries });
      renderHistory($('#history-search')?.value || '');
      feedback('History item deleted.', 'success');
    }
  });

  // General button clicks
  document.addEventListener('click', event => {
    const btn = event.target.closest('[data-action]');
    if (btn) void run(btn.dataset.action, btn);
  });

  // Column selector quick buttons
  $('#btn-cols-all')?.addEventListener('click', () => void run('cols-all'));
  $('#btn-cols-default')?.addEventListener('click', () => void run('cols-default'));

  // Settings toggles
  $$('[data-setting]').forEach(input => input.addEventListener('change', async event => {
    const key     = event.target.dataset.setting;
    const checked = event.target.checked;

    if (key === 'scheduleEnabled') {
      schedulePrefs.enabled = checked;
      renderScheduleStatus();
      await chrome.storage.local.set({ [SCHEDULE_KEY]: schedulePrefs });
      if (!checked) await send({ type: MSG.SCHEDULE_SET, enabled: false }).catch(() => {});
    } else {
      uiPrefs[key] = checked;
      await chrome.storage.local.set({ [UI_KEY]: uiPrefs });
      try { await send({ type: MSG.UI_PREFS_UPDATE, prefs: uiPrefs }); } catch (_) {}
      const labels = { motion: 'Motion effects', saveHistory: 'Sheet history', autoExport: 'Auto-export', autoRetry: 'Auto-retry', notifyOnComplete: 'Completion notifications' };
      feedback(`${labels[key] || key} ${checked ? 'enabled' : 'disabled'}.`, 'success');
    }
  }));

  // Schedule time
  $('[data-role="schedule-time"]')?.addEventListener('change', event => {
    schedulePrefs.time = event.target.value;
  });

  // Schedule enabled → show/hide time row
  $('#schedule-enabled')?.addEventListener('change', () => renderScheduleStatus());

  // History search filter
  $('#history-search')?.addEventListener('input', event => {
    renderHistory(event.target.value);
  });

  // Global order search filter
  $('#global-order-search')?.addEventListener('input', event => {
    renderGlobalSearch(event.target.value);
  });

  // Speed profile selection in workspace
  $$('input[name="speedProfile"]').forEach(radio => {
    radio.addEventListener('change', async event => {
      if (!event.target.checked) return;
      uiPrefs.speedProfile = event.target.value;
      await chrome.storage.local.set({ [UI_KEY]: uiPrefs });
      try { await send({ type: MSG.UI_PREFS_UPDATE, prefs: uiPrefs }); } catch (_) {}
      const speedLabels = { stealth: '🛡️ Stealth (Safe Mode)', balanced: '⚡ Balanced (Default)', turbo: '🚀 Turbo (Fast)' };
      feedback(`Speed profile set to ${speedLabels[event.target.value] || event.target.value}.`, 'success');
    });
  });

  // Live state updates from background
  chrome.runtime.onMessage.addListener(message => {
    if (message?.type === MSG.STATE_UPDATE) {
      state = { ...defaultState(), ...(message.state || {}) };
      renderState();
      renderDiagnostics();
      if ($('#tab-products')?.classList.contains('active') && ($('#products-source')?.value || 'current') === 'current') {
        renderProductSourceOptions();
        renderProducts();
      }
    }
  });

  chrome.storage?.onChanged?.addListener(changes => {
    if (changes[HISTORY_KEY] || changes[UI_KEY] || changes[SCHEDULE_KEY]) load();
  });

  // ── Tab Navigation ──────────────────────────────────────────
  $$('.tp-tab-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const tabId = btn.dataset.tab;
      $$('.tp-tab-btn').forEach(b => {
        const active = b === btn;
        b.classList.toggle('active', active);
        b.setAttribute('aria-selected', String(active));
      });
      $$('.tp-tab-pane').forEach(pane => {
        pane.classList.toggle('active', pane.id === tabId);
      });
      if (tabId === 'tab-products') { renderProductSourceOptions(); renderProducts(); }
      if (tabId === 'tab-search') {
        setTimeout(() => { $('#global-order-search')?.focus(); }, 120);
      }
    });
  });

  // Init
  // Author credit (visible): header pill + footer pill, logo opens the card on 5 clicks.
  (() => {
    const sig = window.BASIT_SIGNATURE;
    if (!sig) return;
    $('[data-role="basit-header"]')?.appendChild(sig.badge(document, { size: 'md' }));
    $('[data-role="basit-footer"]')?.appendChild(sig.badge(document, { text: 'Made with \u2665 by Basit' }));
    sig.hook($('.tp-logo'));
  })();
  const versionEl = $('[data-role="version"]');
  if (versionEl) versionEl.textContent = `WORKSPACE & TOOLS · v${chrome.runtime.getManifest().version}`;
  const footerVersionEl = $('[data-role="footer-version"]');
  if (footerVersionEl) footerVersionEl.textContent = `Temu Order Exporter v${chrome.runtime.getManifest().version}`;
  load();
})();
