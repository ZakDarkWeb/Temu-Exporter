/* Temu Order Exporter · © Basit */
/**
 * Temu Order Exporter — Orders-page Product Filter (v5.5.2)
 *
 * Runs on the Temu Seller "Manage Orders" list (orders.html). Reads the rendered
 * order table, groups the rows by product (Goods ID) or variant (SKU ID) and
 * shows a side panel with order counts per product. Picking products filters the
 * table to just those orders and can tick their checkboxes, so labels can be
 * bought with Temu's own "Buy shipping in bulk" button.
 *
 * Everything is read from the visible page — no network calls, nothing leaves
 * the browser. Temu's CSS class names are hashed, so parsing relies on text
 * labels ("Goods ID:", "SKU ID:", "PO-…") rather than class names.
 */
(() => {
  'use strict';
  if (window.__temuOrdersFilterLoaded) return;
  window.__temuOrdersFilterLoaded = true;

  const C = window.TEMU_CONSTANTS || {};
  const MSG_TOGGLE = C.MSG?.TOGGLE_FILTER || 'TEMU_TOGGLE_FILTER';
  const HOST_ID = 'temu-orders-filter-host';
  const PREFS_KEY = 'temuOrdersFilterPrefsV1';
  // No \b: cell texts are glued together in textContent ("agoPO-211-…151Copy").
  const ORDER_RE = /PO-\d{3}-\d{6,}/;
  const GOODS_RE = /Goods ID\s*:?\s*([0-9]{6,})/i;
  const SKU_RE = /(?:^|\s)SKU ID\s*:?\s*([0-9]{6,})/i;
  const ITEM_ID_RE = /Order item ID/i;
  const NOISE_RE = /^(No source\b.*|\+?\s*Add source|Contribution SKU\b.*|Copy|Temu Incentive|Seller)$/i;

  const prefs = loadPrefs();
  let host = null;
  let ui = {};
  let orders = [];            // parsed orders on the current page
  let selectedKeys = new Set(); // product keys picked in the panel
  let allPagesCounts = null;  // Map<key, {orders, qty}> after "Scan all pages"
  let scanning = false;
  let observer = null;
  let rescanTimer = null;
  let lastSignature = '';

  /* ── Helpers ─────────────────────────────────────────────── */
  function normalize(value) {
    return String(value ?? '').replace(/ /g, ' ').replace(/[ \t]+/g, ' ').trim();
  }
  function lines(element) {
    return String(element?.innerText || element?.textContent || '')
      .split(/\n+/).map(normalize).filter(Boolean);
  }
  function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }
  function loadPrefs() {
    try { return { open: true, mode: 'product', side: 'left', ...(JSON.parse(localStorage.getItem(PREFS_KEY) || '{}')) }; }
    catch (_) { return { open: true, mode: 'product', side: 'left' }; }
  }
  function savePrefs() {
    try { localStorage.setItem(PREFS_KEY, JSON.stringify(prefs)); } catch (_) {}
  }
  function isOrdersPage() {
    return /\/orders\.html$/i.test(location.pathname);
  }

  /* ── Table discovery ─────────────────────────────────────── */
  // The main body is the <tbody> whose rows carry the PO numbers. Temu's table
  // component renders fixed columns (checkbox / Actions) as separate tables
  // with the same row count; those are "mirrors" that must be hidden in step.
  function findTable() {
    const bodies = [...document.querySelectorAll('tbody')];
    let primary = null;
    let best = 0;
    for (const body of bodies) {
      const hits = [...body.rows].filter(row => ORDER_RE.test(row.textContent || '') || GOODS_RE.test(row.textContent || '')).length;
      if (hits > best) { best = hits; primary = body; }
    }
    if (!primary) return null;
    let root = primary.parentElement;
    for (let level = 0; root && level < 8; level += 1, root = root.parentElement) {
      if (root.querySelectorAll('tbody').length > 1) break;
    }
    const mirrors = root
      ? [...root.querySelectorAll('tbody')].filter(body => body !== primary && body.rows.length === primary.rows.length)
      : [];
    return { primary, mirrors };
  }

  /* ── Row parsing ─────────────────────────────────────────── */
  function parseItems(cell) {
    const items = [];
    let current = null;
    const startItem = () => { current = { title: '', variant: '', goodsId: '', skuId: '' }; items.push(current); };
    for (const line of lines(cell)) {
      if (NOISE_RE.test(line)) continue;
      const goods = line.match(GOODS_RE);
      const sku = line.match(SKU_RE);
      if (goods || sku || ITEM_ID_RE.test(line)) {
        if (!current) startItem();
        if (goods && !current.goodsId) current.goodsId = goods[1];
        if (sku && !current.skuId) current.skuId = sku[1];
        continue;
      }
      // A text line after an item already has IDs starts the next product.
      if (!current || current.goodsId || current.skuId) startItem();
      if (!current.title) current.title = line;
      else if (!current.variant) current.variant = line;
    }
    return items.filter(item => item.goodsId || item.skuId || item.title);
  }

  function parseQuantities(row) {
    for (const cell of row.cells) {
      const text = normalize(cell.innerText || cell.textContent);
      if (!/^[×x]\s*\d+/.test(text)) continue;
      return [...text.matchAll(/[×x]\s*(\d+)/g)].map(match => Number(match[1]) || 1);
    }
    return [];
  }

  function parseOrders(table) {
    const result = [];
    let last = null;
    [...table.primary.rows].forEach((row, rowIndex) => {
      const text = row.textContent || '';
      const productCell = [...row.cells].find(cell => GOODS_RE.test(cell.textContent || '') || SKU_RE.test(cell.textContent || ''));
      const orderNo = text.match(ORDER_RE)?.[0] || '';
      if (!orderNo && !productCell) return;
      const items = productCell ? parseItems(productCell) : [];
      const qtys = parseQuantities(row);
      const images = productCell ? [...productCell.querySelectorAll('img')].map(img => img.currentSrc || img.src).filter(Boolean) : [];
      items.forEach((item, index) => {
        item.qty = qtys[index] || 1;
        item.image = images[index] || images[0] || '';
      });
      // Rows without a PO number continue the previous order (row-spanned layout).
      if (!orderNo && last) {
        last.rowIndexes.push(rowIndex);
        last.items.push(...items);
        return;
      }
      last = { orderNo, rowIndexes: [rowIndex], items, checkboxRow: rowIndex };
      result.push(last);
    });
    return result;
  }

  function productKey(item, mode) {
    if (mode === 'sku') return item.skuId ? `sku:${item.skuId}` : `title:${item.title.toLowerCase()}|${item.variant.toLowerCase()}`;
    return item.goodsId ? `goods:${item.goodsId}` : `title:${item.title.toLowerCase()}`;
  }

  function groupProducts(list, mode) {
    const groups = new Map();
    list.forEach(order => {
      const seenInOrder = new Set();
      order.items.forEach(item => {
        const key = productKey(item, mode);
        let group = groups.get(key);
        if (!group) {
          group = { key, title: item.title, variant: mode === 'sku' ? item.variant : '', goodsId: item.goodsId, skuIds: new Set(), image: item.image, orderNos: new Set(), qty: 0 };
          groups.set(key, group);
        }
        if (!group.title && item.title) group.title = item.title;
        if (!group.image && item.image) group.image = item.image;
        if (item.skuId) group.skuIds.add(item.skuId);
        group.qty += item.qty || 1;
        if (!seenInOrder.has(key)) { seenInOrder.add(key); group.orderNos.add(order.orderNo || `row-${order.rowIndexes[0]}`); }
      });
    });
    return [...groups.values()]
      .map(group => ({ ...group, orders: group.orderNos.size, skuIds: [...group.skuIds] }))
      .sort((a, b) => b.orders - a.orders || b.qty - a.qty || a.title.localeCompare(b.title));
  }

  /* ── Table filtering & selection ─────────────────────────── */
  function matchingOrders() {
    if (!selectedKeys.size) return orders;
    return orders.filter(order => order.items.some(item => selectedKeys.has(productKey(item, prefs.mode))));
  }

  function applyFilter() {
    const table = findTable();
    if (!table) return;
    const visible = new Set(matchingOrders().flatMap(order => order.rowIndexes));
    const filtering = selectedKeys.size > 0;
    const bodies = [table.primary, ...table.mirrors];
    bodies.forEach(body => {
      [...body.rows].forEach((row, index) => {
        const hide = filtering && !visible.has(index);
        if (hide) row.setAttribute('data-temu-filter-hidden', '1');
        else row.removeAttribute('data-temu-filter-hidden');
        row.style.display = hide ? 'none' : '';
      });
    });
  }

  function rowCheckbox(order, table) {
    for (const body of [table.primary, ...table.mirrors]) {
      const row = body.rows[order.checkboxRow];
      const box = row?.querySelector('input[type="checkbox"]');
      if (box) return box;
    }
    return null;
  }

  async function setSelection(list, checked) {
    const table = findTable();
    if (!table) return 0;
    let changed = 0;
    for (const order of list) {
      const box = rowCheckbox(order, table);
      if (!box || box.disabled || box.checked === checked) continue;
      box.click();
      changed += 1;
      if (changed % 10 === 0) await sleep(30);
    }
    return changed;
  }

  /* ── Pagination (Scan all pages) ─────────────────────────── */
  function isDisabled(element) {
    return element.disabled || element.getAttribute('aria-disabled') === 'true' ||
      /\b(is-)?disabled\b/i.test(element.className || '') || element.closest('[aria-disabled="true"], .is-disabled, [class*="disabled"]');
  }

  function findNextPageButton() {
    const candidates = [
      ...document.querySelectorAll('[data-testid*="pagination-next"], [data-testid*="next-page"], li[class*="pagination-next"], li[class*="next"] > button, button[aria-label*="next" i], [aria-label="Next page" i]'),
      ...[...document.querySelectorAll('[class*="pagination"] li, [class*="pagination"] button')].filter(el => /^(>|›|next)$/i.test(normalize(el.textContent)))
    ];
    return candidates.find(el => el.offsetParent !== null && !isDisabled(el)) || null;
  }

  function findPageButton(number) {
    return [...document.querySelectorAll('[class*="pagination"] li, [class*="pagination"] button')]
      .find(el => normalize(el.textContent) === String(number) && el.offsetParent !== null) || null;
  }

  async function waitForPageChange(previous) {
    for (let i = 0; i < 40; i += 1) {
      await sleep(250);
      const table = findTable();
      const first = table?.primary.rows[0]?.textContent || '';
      if (first && first !== previous) { await sleep(400); return true; }
    }
    return false;
  }

  async function scanAllPages() {
    if (scanning) return;
    scanning = true;
    render();
    const counts = new Map();
    const seenOrders = new Set();
    let page = 1;
    try {
      while (page <= 60) {
        setStatus(`Scanning page ${page}…`);
        const table = findTable();
        if (!table) break;
        const pageOrders = parseOrders(table).filter(order => !seenOrders.has(order.orderNo));
        pageOrders.forEach(order => seenOrders.add(order.orderNo));
        groupProducts(pageOrders, prefs.mode).forEach(group => {
          const total = counts.get(group.key) || { orders: 0, qty: 0, title: group.title, variant: group.variant, goodsId: group.goodsId, skuIds: group.skuIds, image: group.image };
          total.orders += group.orders;
          total.qty += group.qty;
          counts.set(group.key, total);
        });
        // Prefer clicking the next page number (unambiguous); fall back to the arrow.
        const next = findPageButton(page + 1) || findNextPageButton();
        if (!next) break;
        const before = table.primary.rows[0]?.textContent || '';
        (next.querySelector('button') || next).click();
        if (!(await waitForPageChange(before))) break;
        page += 1;
      }
      allPagesCounts = { mode: prefs.mode, counts, orders: seenOrders.size, pages: page };
      if (page > 1) {
        const first = findPageButton(1);
        const before = findTable()?.primary.rows[0]?.textContent || '';
        if (first) { first.click(); await waitForPageChange(before); }
      }
      setStatus(`Scanned ${page} page${page === 1 ? '' : 's'} · ${seenOrders.size} orders`);
    } catch (error) {
      setStatus(`Scan stopped: ${error?.message || error}`);
    } finally {
      scanning = false;
      rescan(true);
    }
  }

  /* ── Panel UI ────────────────────────────────────────────── */
  const STYLE = `
    :host { all: initial; }
    [hidden] { display: none !important; }
    .pill.right, .panel.right { left: auto; right: 16px; }
    * { box-sizing: border-box; font-family: Inter, "Segoe UI", system-ui, sans-serif; }
    .pill {
      position: fixed; left: 16px; bottom: 18px; z-index: 2147483646;
      display: flex; align-items: center; gap: 8px; padding: 9px 14px;
      color: #04101e; background: #00e5ff; border: 0; border-radius: 999px;
      font-size: 13px; font-weight: 800; cursor: pointer;
      box-shadow: 0 6px 22px rgba(0, 229, 255, .35);
    }
    .pill b { background: #04101e; color: #00e5ff; border-radius: 99px; padding: 1px 8px; font-size: 12px; }
    .panel {
      position: fixed; left: 16px; top: 86px; bottom: 16px; z-index: 2147483646;
      width: 360px; max-width: calc(100vw - 32px);
      display: flex; flex-direction: column;
      color: #f2fcff; background: rgba(6, 18, 32, .97);
      border: 1px solid rgba(0, 229, 255, .35); border-radius: 14px;
      box-shadow: 0 18px 50px rgba(0, 0, 0, .45);
      overflow: hidden;
    }
    .head { display: flex; align-items: center; gap: 8px; padding: 12px 14px; border-bottom: 1px solid rgba(120,190,215,.18); }
    .head strong { flex: 1; font-size: 14px; }
    .head small { color: #8ab4c2; font-size: 11px; }
    .icon-btn { width: 28px; height: 28px; border-radius: 8px; border: 1px solid rgba(120,190,215,.25); background: transparent; color: #c8e8f0; cursor: pointer; font-size: 14px; }
    .icon-btn:hover { border-color: #00e5ff; color: #00e5ff; }
    .controls { padding: 10px 14px; display: flex; flex-direction: column; gap: 8px; border-bottom: 1px solid rgba(120,190,215,.12); }
    .seg { display: flex; background: #0c1f34; border-radius: 9px; padding: 3px; }
    .seg button { flex: 1; padding: 6px; border: 0; border-radius: 7px; background: transparent; color: #8ab4c2; font-size: 12px; font-weight: 700; cursor: pointer; }
    .seg button.on { background: #00e5ff; color: #04101e; }
    input[type="search"] { width: 100%; height: 32px; padding: 0 10px; border-radius: 8px; border: 1px solid rgba(120,190,215,.25); background: #0c1f34; color: #f2fcff; font-size: 12px; outline: none; }
    input[type="search"]:focus { border-color: #00e5ff; }
    .row { display: flex; gap: 6px; flex-wrap: wrap; }
    .btn { flex: 1 1 auto; padding: 7px 9px; border-radius: 8px; border: 1px solid rgba(120,190,215,.25); background: #10283f; color: #f2fcff; font-size: 11.5px; font-weight: 700; cursor: pointer; white-space: nowrap; }
    .btn:hover:not(:disabled) { border-color: #00e5ff; }
    .btn:disabled { opacity: .45; cursor: default; }
    .btn.primary { background: #ff6a00; border-color: #ff6a00; color: #fff; }
    .status { padding: 6px 14px; color: #8ab4c2; font-size: 11px; min-height: 26px; border-bottom: 1px solid rgba(120,190,215,.12); }
    .status b { color: #00e5ff; }
    .list { flex: 1; overflow-y: auto; padding: 8px; display: flex; flex-direction: column; gap: 6px; }
    .item { display: grid; grid-template-columns: 44px 1fr auto; gap: 9px; align-items: center; padding: 7px; border-radius: 10px; border: 1px solid rgba(120,190,215,.16); background: #081828; cursor: pointer; text-align: left; color: inherit; width: 100%; }
    .item:hover { border-color: rgba(0,229,255,.45); }
    .item.on { border-color: #00e5ff; background: rgba(0,229,255,.10); }
    .thumb { width: 44px; height: 44px; border-radius: 8px; object-fit: cover; background: #10283f; }
    .title { font-size: 12px; font-weight: 700; line-height: 1.3; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
    .meta { margin-top: 2px; color: #8ab4c2; font-size: 10.5px; line-height: 1.35; word-break: break-all; }
    .count { min-width: 46px; text-align: center; }
    .count strong { display: block; color: #00e5ff; font-size: 18px; font-weight: 900; line-height: 1; }
    .count small { display: block; color: #8ab4c2; font-size: 9px; font-weight: 800; margin-top: 2px; }
    .count em { display: block; color: #fbbf24; font-size: 9.5px; font-style: normal; font-weight: 700; margin-top: 3px; }
    .empty { padding: 24px 10px; color: #8ab4c2; font-size: 12px; text-align: center; line-height: 1.5; }
  `;

  function build() {
    if (host) return;
    host = document.createElement('div');
    host.id = HOST_ID;
    const shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = `
      <style>${STYLE}</style>
      <button class="pill" type="button" data-act="open">Product Filter <b data-ref="pillCount">0</b></button>
      <section class="panel" hidden>
        <div class="head">
          <div style="flex:1"><strong>Product Filter</strong><br><small data-ref="summary">—</small></div>
          <button class="icon-btn" type="button" data-act="side" title="Move panel to the other side">⇆</button>
          <button class="icon-btn" type="button" data-act="rescan" title="Re-read the table">⟳</button>
          <button class="icon-btn" type="button" data-act="close" title="Minimize">–</button>
        </div>
        <div class="controls">
          <div class="seg">
            <button type="button" data-mode="product">Product (Goods ID)</button>
            <button type="button" data-mode="sku">Variant (SKU)</button>
          </div>
          <input type="search" data-ref="search" placeholder="Search name, Goods ID, SKU ID…">
          <div class="row">
            <button class="btn primary" type="button" data-act="select">Tick shown orders</button>
            <button class="btn" type="button" data-act="unselect">Untick</button>
            <button class="btn" type="button" data-act="copy">Copy Order Nos</button>
          </div>
          <div class="row">
            <button class="btn" type="button" data-act="clear">Show all orders</button>
            <button class="btn" type="button" data-act="scan">Count all pages</button>
          </div>
        </div>
        <div class="status" data-ref="status"></div>
        <div class="list" data-ref="list"></div>
      </section>`;
    ui = {
      shadow,
      pill: shadow.querySelector('.pill'),
      panel: shadow.querySelector('.panel'),
      pillCount: shadow.querySelector('[data-ref="pillCount"]'),
      summary: shadow.querySelector('[data-ref="summary"]'),
      search: shadow.querySelector('[data-ref="search"]'),
      status: shadow.querySelector('[data-ref="status"]'),
      list: shadow.querySelector('[data-ref="list"]')
    };
    shadow.addEventListener('click', onClick);
    window.BASIT_SIGNATURE?.hook(shadow.querySelector('.head strong'), shadow);
    ui.search.addEventListener('input', () => renderList());
    document.documentElement.appendChild(host);
    setOpen(prefs.open);
  }

  function setOpen(open) {
    prefs.open = Boolean(open);
    savePrefs();
    if (!host) return;
    ui.panel.hidden = !prefs.open;
    ui.pill.hidden = prefs.open;
    applySide();
  }

  function applySide() {
    if (!host) return;
    const right = prefs.side === 'right';
    ui.panel.classList.toggle('right', right);
    ui.pill.classList.toggle('right', right);
  }

  function setStatus(text) {
    if (ui.status) ui.status.textContent = text;
  }

  function copyText(text) {
    return navigator.clipboard.writeText(text).then(() => true).catch(() => {
      const area = document.createElement('textarea');
      area.value = text; document.body.appendChild(area); area.select();
      const ok = document.execCommand('copy'); area.remove(); return ok;
    });
  }

  async function onClick(event) {
    const target = event.target.closest('button');
    if (!target) return;
    const act = target.dataset.act;
    if (target.dataset.mode) {
      if (prefs.mode !== target.dataset.mode) {
        prefs.mode = target.dataset.mode;
        savePrefs();
        selectedKeys.clear();
        applyFilter();
        render();
      }
      return;
    }
    if (target.dataset.key) {
      const key = target.dataset.key;
      if (selectedKeys.has(key)) selectedKeys.delete(key); else selectedKeys.add(key);
      applyFilter();
      render();
      return;
    }
    if (act === 'open') setOpen(true);
    if (act === 'close') setOpen(false);
    if (act === 'side') { prefs.side = prefs.side === 'right' ? 'left' : 'right'; savePrefs(); applySide(); }
    if (act === 'rescan') rescan(true);
    if (act === 'clear') { selectedKeys.clear(); applyFilter(); render(); }
    if (act === 'scan') await scanAllPages();
    if (act === 'select' || act === 'unselect') {
      const list = matchingOrders();
      const changed = await setSelection(list, act === 'select');
      setStatus(act === 'select'
        ? `Ticked ${changed} order${changed === 1 ? '' : 's'} — now use Temu's “Buy shipping in bulk”.`
        : `Unticked ${changed} order${changed === 1 ? '' : 's'}.`);
    }
    if (act === 'copy') {
      const nos = [...new Set(matchingOrders().map(order => order.orderNo).filter(Boolean))];
      if (!nos.length) { setStatus('No order numbers to copy.'); return; }
      await copyText(nos.join('\n'));
      setStatus(`Copied ${nos.length} order number${nos.length === 1 ? '' : 's'}.`);
    }
  }

  function render() {
    if (!host) return;
    ui.shadow.querySelectorAll('[data-mode]').forEach(button => button.classList.toggle('on', button.dataset.mode === prefs.mode));
    ui.shadow.querySelectorAll('[data-act="scan"]').forEach(button => {
      button.disabled = scanning;
      button.textContent = scanning ? 'Scanning…' : 'Count all pages';
    });
    const shown = matchingOrders().length;
    ui.pillCount.textContent = selectedKeys.size ? `${shown}/${orders.length}` : String(orders.length);
    ui.summary.textContent = selectedKeys.size
      ? `${shown} of ${orders.length} orders on this page match`
      : `${orders.length} orders on this page`;
    renderList();
  }

  function renderList() {
    if (!host) return;
    const list = ui.list;
    list.replaceChildren();
    const groups = groupProducts(orders, prefs.mode);
    const totals = allPagesCounts?.mode === prefs.mode ? allPagesCounts.counts : null;
    // Products seen only on other pages (after a full scan) are listed too, without a page count.
    if (totals) {
      const known = new Set(groups.map(group => group.key));
      totals.forEach((total, key) => {
        if (!known.has(key)) groups.push({ key, title: total.title, variant: total.variant, goodsId: total.goodsId, skuIds: total.skuIds, image: total.image, orders: 0, qty: 0, orderNos: new Set() });
      });
      groups.sort((a, b) => (totals.get(b.key)?.orders || 0) - (totals.get(a.key)?.orders || 0) || b.orders - a.orders);
    }
    const q = ui.search.value.toLowerCase().trim();
    const filtered = q
      ? groups.filter(group => [group.title, group.variant, group.goodsId, ...group.skuIds].some(value => String(value || '').toLowerCase().includes(q)))
      : groups;
    if (!orders.length) {
      list.innerHTML = '<div class="empty">No orders found in the table yet.<br>Wait for the order list to load, then press ⟳.</div>';
      return;
    }
    if (!filtered.length) {
      list.innerHTML = '<div class="empty">No products match your search.</div>';
      return;
    }
    filtered.forEach(group => {
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'item' + (selectedKeys.has(group.key) ? ' on' : '');
      item.dataset.key = group.key;
      item.title = group.title;

      const img = document.createElement('img');
      img.className = 'thumb';
      img.alt = '';
      if (group.image) img.src = group.image;

      const main = document.createElement('div');
      const title = document.createElement('div');
      title.className = 'title';
      title.textContent = group.title || '(no title)';
      const meta = document.createElement('div');
      meta.className = 'meta';
      meta.textContent = [
        group.variant,
        group.goodsId ? `Goods ID ${group.goodsId}` : '',
        prefs.mode === 'sku' && group.skuIds.length ? `SKU ${group.skuIds.join(', ')}` : '',
        group.qty ? `Qty ${group.qty}` : ''
      ].filter(Boolean).join(' · ');
      main.append(title, meta);

      const count = document.createElement('div');
      count.className = 'count';
      const strong = document.createElement('strong');
      strong.textContent = String(group.orders);
      const small = document.createElement('small');
      small.textContent = 'THIS PAGE';
      count.append(strong, small);
      const total = totals?.get(group.key);
      if (total) {
        const em = document.createElement('em');
        em.textContent = `${total.orders} all pages`;
        count.appendChild(em);
      }
      item.append(img, main, count);
      list.appendChild(item);
    });
  }

  /* ── Lifecycle ───────────────────────────────────────────── */
  function rescan(force = false) {
    if (!isOrdersPage()) {
      if (host) host.style.display = 'none';
      return;
    }
    build();
    host.style.display = '';
    if (scanning && !force) return;
    const table = findTable();
    const signature = table ? [...table.primary.rows].map(row => row.textContent?.length || 0).join(',') + `|${table.primary.rows[0]?.textContent?.slice(0, 80)}` : '';
    if (!force && signature === lastSignature) return;
    lastSignature = signature;
    orders = table ? parseOrders(table) : [];
    if (!scanning) applyFilter();
    render();
    if (!scanning && !ui.status.textContent) setStatus('Pick one or more products to filter the table.');
  }

  function scheduleRescan() {
    clearTimeout(rescanTimer);
    rescanTimer = setTimeout(() => rescan(false), 500);
  }

  function start() {
    rescan(true);
    observer = new MutationObserver(mutations => {
      if (mutations.every(m => host && host.contains(m.target))) return;
      scheduleRescan();
    });
    observer.observe(document.body || document.documentElement, { childList: true, subtree: true });
    // Seller Center can switch pages without a reload; keep checking the path.
    let lastPath = location.pathname;
    setInterval(() => {
      if (location.pathname !== lastPath) { lastPath = location.pathname; selectedKeys.clear(); rescan(true); }
    }, 1000);
  }

  try {
    chrome.runtime?.onMessage?.addListener((message, _sender, sendResponse) => {
      if (message?.type !== MSG_TOGGLE) return;
      if (!isOrdersPage()) { sendResponse({ ok: false }); return; }
      build();
      setOpen(!prefs.open || ui.panel.hidden);
      rescan(true);
      sendResponse({ ok: true });
    });
  } catch (_) { /* extension context reloaded */ }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
  else start();
})();
