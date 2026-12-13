/* Made by Basit · © Basit */
/**
 * Temu Order Exporter — Orders-page Product Filter (v5.6.2)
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
  const BAR_HOST_ID = 'temu-orders-filter-bar-host';
  const PREFS_KEY = 'temuOrdersFilterPrefsV1';
  const PICKED_KEY = 'temuOrdersFilterPickedV1';
  // Temu's pager is <ul data-testid="beast-core-pagination"> with hashed PGT_* classes.
  const PAGER_ITEMS = '[data-testid="beast-core-pagination"] li, [class*="pagination"] li, [class*="pagination"] button';
  // No \b: cell texts are glued together in textContent ("agoPO-211-…151Copy").
  const ORDER_RE = /PO-\d{3}-\d{6,}/;
  const GOODS_RE = /Goods ID\s*:?\s*([0-9]{6,})/i;
  const SKU_RE = /(?:^|\s)SKU ID\s*:?\s*([0-9]{6,})/i;
  const ITEM_ID_RE = /Order item ID/i;
  const NOISE_RE = /^(?:No source\b.*|.*\bAdd source\b.*|Contribution SKU\b.*|Copy|Temu Incentive|Seller|[+＋•·\-]+)$/i;

  const prefs = loadPrefs();
  let host = null;
  let barHost = null;
  let ui = {};
  let barUi = {};
  let orders = [];            // parsed orders on the current page
  let selectedKeys = new Set(); // product keys picked in the panel
  let allPagesCounts = null;  // Map<key, {orders, qty}> after "Scan all pages"
  let scanning = false;
  let observer = null;
  let rescanTimer = null;
  let lastSignature = '';
  let lastOrderSet = '';
  let syncing = false;
  const picked = loadPicked();     // Map<orderNo, {page, keys}> across pages
  const knownGroups = new Map();   // key -> group info seen on any page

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
    try { return { open: false, mode: 'product', side: 'left', ...(JSON.parse(localStorage.getItem(PREFS_KEY) || '{}')) }; }
    catch (_) { return { open: false, mode: 'product', side: 'left' }; }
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
  // Other extensions (e.g. a "Pickup overdue" banner) also render tables full of
  // PO numbers, so the Temu table is the one whose rows carry Goods IDs and
  // checkboxes — a bare PO count is not enough.
  function findTable() {
    const bodies = [...document.querySelectorAll('tbody')]
      .filter(body => !body.closest(`#${HOST_ID}, #${BAR_HOST_ID}, #tla-banner`));
    let primary = null;
    let best = 0;
    for (const body of bodies) {
      let score = 0;
      for (const row of body.rows) {
        const text = row.textContent || '';
        if (GOODS_RE.test(text)) score += 10;
        else if (ORDER_RE.test(text)) score += 1;
        if (row.querySelector('input[type="checkbox"]')) score += 2;
      }
      if (score > best) { best = score; primary = body; }
    }
    if (!primary) return null;
    let root = primary.parentElement;
    let multiRoot = null;
    for (let level = 0; root && level < 8; level += 1, root = root.parentElement) {
      if (root.querySelectorAll('tbody').length > 1) {
        if (!root.querySelector('header, nav')) multiRoot = root;
        break;
      }
    }
    const mirrors = multiRoot
      ? [...multiRoot.querySelectorAll('tbody')].filter(body => body !== primary && body.rows.length === primary.rows.length)
      : [];
    const anchor = multiRoot || primary.closest('table') || primary.parentElement;
    return { primary, mirrors, anchor };
  }

  /* ── Row parsing ─────────────────────────────────────────── */
  // Lines inside one product block that are never the product name/variant.
  const ITEM_NOISE_RE = /^(?:[×x]\s*\d+|\d+\s+(?:un)?shipped\b.*|.*\bprice\s*:.*|Each\b.*|Buy\b.*|Contribution SKU\b.*|Seller|Temu Incentive|Copy|No source\b.*|.*\bAdd source\b.*|\$[\d.,]+|[+＋•·\-]+)$/i;
  const goodsCount = element => (String(element?.textContent || '').match(/Goods ID/gi) || []).length;

  // In multi-product orders Temu stacks every product (name, IDs, qty, prices)
  // inside one cell. Each product's block is the largest element that holds
  // exactly one "Goods ID", so the cell is split on those blocks.
  function itemBlocks(cell) {
    const deepest = [...cell.querySelectorAll('*')].filter(el => goodsCount(el) === 1 && ![...el.children].some(child => goodsCount(child) === 1));
    const blocks = [];
    for (const el of deepest) {
      let block = el;
      while (block.parentElement && block.parentElement !== cell && goodsCount(block.parentElement) === 1) block = block.parentElement;
      if (!blocks.includes(block)) blocks.push(block);
    }
    return blocks;
  }

  function parseBlock(block) {
    const all = lines(block);
    const idIndex = all.findIndex(line => GOODS_RE.test(line) || SKU_RE.test(line));
    const head = (idIndex >= 0 ? all.slice(0, idIndex) : all).filter(line => !ITEM_NOISE_RE.test(line));
    const text = all.join('\n');
    const tail = idIndex >= 0 ? all.slice(idIndex) : [];
    const qtyLine = tail.find(line => /^[×x]\s*\d+$/.test(line));
    const img = block.querySelector('img');
    return {
      title: head[0] || '',
      variant: head[1] || '',
      goodsId: text.match(GOODS_RE)?.[1] || '',
      skuId: text.match(SKU_RE)?.[1] || '',
      qty: qtyLine ? Number(qtyLine.replace(/\D/g, '')) || 1 : 0,
      image: img ? (img.currentSrc || img.src || '') : ''
    };
  }

  function parseItems(cell) {
    const blocks = itemBlocks(cell);
    if (blocks.length) return blocks.map(parseBlock).filter(item => item.goodsId || item.skuId);
    return parseItemsFromText(cell);
  }

  function parseItemsFromText(cell) {
    const items = [];
    let current = null;
    const startItem = () => { current = { title: '', variant: '', goodsId: '', skuId: '' }; items.push(current); };
    for (const line of lines(cell)) {
      if (NOISE_RE.test(line) || ITEM_NOISE_RE.test(line)) continue;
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
    const withIds = items.filter(item => item.goodsId || item.skuId);
    return withIds.length ? withIds : items.filter(item => item.title);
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
    // Rows hidden by the filter (display:none) lose their line breaks in
    // innerText, which breaks parsing — show them while reading.
    const hidden = [...table.primary.rows].filter(row => row.style.display === 'none');
    hidden.forEach(row => { row.style.display = ''; });
    try {
    [...table.primary.rows].forEach((row, rowIndex) => {
      const text = row.textContent || '';
      const productCell = [...row.cells].find(cell => GOODS_RE.test(cell.textContent || '') || SKU_RE.test(cell.textContent || ''));
      const orderNo = text.match(ORDER_RE)?.[0] || '';
      if (!orderNo && !productCell) return;
      const items = productCell ? parseItems(productCell) : [];
      const qtys = parseQuantities(row);
      const images = productCell ? [...productCell.querySelectorAll('img')].map(img => img.currentSrc || img.src).filter(Boolean) : [];
      items.forEach((item, index) => {
        item.qty = item.qty || qtys[index] || 1;
        item.image = item.image || images[index] || images[0] || '';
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
    } finally {
      hidden.forEach(row => { row.style.display = 'none'; });
    }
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
    let revealed = 0;
    bodies.forEach(body => {
      [...body.rows].forEach((row, index) => {
        const hide = filtering && !visible.has(index);
        if (!hide && row.style.display === 'none') revealed += 1;
        if (hide) row.setAttribute('data-temu-filter-hidden', '1');
        else row.removeAttribute('data-temu-filter-hidden');
        row.style.display = hide ? 'none' : '';
      });
    });
    if (revealed) remeasureRows();
  }

  // Overdue orders carry an orange "This order has already exceeded…" banner
  // that floats over the row; Temu reserves room for it with a per-row
  // --row-header-td padding it measures from the banner. If Temu re-measured
  // while the row was hidden (display:none), the room is too small once the
  // row is shown and the banner overlaps the order. A resize event makes Temu
  // measure again.
  let remeasureTimer = 0;
  function remeasureRows() {
    clearTimeout(remeasureTimer);
    remeasureTimer = setTimeout(() => {
      requestAnimationFrame(() => window.dispatchEvent(new Event('resize')));
    }, 60);
  }

  function rowCheckbox(order, table) {
    for (const body of [table.primary, ...table.mirrors]) {
      const row = body.rows[order.checkboxRow];
      const box = row?.querySelector('input[type="checkbox"]');
      if (box) return box;
    }
    return null;
  }

  function isChecked(box) {
    const label = box.closest('[data-checked]');
    return label ? label.getAttribute('data-checked') === 'true' : box.checked;
  }

  /* ── Cross-page picked orders ─────────────────────────────── */
  // Orders picked with "Tick" are remembered by order number for this tab, so
  // picks made on page 1, 2, 3… add up to one total, and going back to a page
  // ticks its picked orders again.
  function loadPicked() {
    try { return new Map(JSON.parse(sessionStorage.getItem(PICKED_KEY) || '[]')); }
    catch (_) { return new Map(); }
  }
  function savePicked() {
    try { sessionStorage.setItem(PICKED_KEY, JSON.stringify([...picked])); } catch (_) {}
  }
  function pickInfo(order) {
    return {
      page: currentPage(),
      keys: order.items.flatMap(item => [productKey(item, 'product'), productKey(item, 'sku')])
    };
  }
  function currentPage() {
    const active = [...document.querySelectorAll(PAGER_ITEMS)]
      .find(el => /active|selected|current/i.test(el.className || '') && /^\d+$/.test(normalize(el.textContent)));
    return active ? Number(normalize(active.textContent)) : 0;
  }
  function pickedCountFor(key) {
    let count = 0;
    picked.forEach(info => { if (info.keys.includes(key)) count += 1; });
    return count;
  }

  // Temu's beast-core checkbox ignores a click sent straight to the <input>;
  // it reacts to clicks on its <label> wrapper (like a real mouse click).
  async function toggleBox(box, want) {
    const label = box.closest('label') || box.closest('[data-testid="beast-core-checkbox"]');
    (label || box).click();
    for (let i = 0; i < 10 && isChecked(box) !== want; i += 1) await sleep(20);
    if (isChecked(box) !== want && label) {
      box.click();
      await sleep(20);
    }
  }

  // Makes the Temu checkboxes on this page match `picked`. With `exact`, rows
  // that are not picked are unticked too, so only the chosen products stay
  // selected; otherwise picked rows are only added.
  async function syncChecks(exact) {
    const table = findTable();
    if (!table) return { ticked: 0, unticked: 0 };
    syncing = true;
    let ticked = 0;
    let unticked = 0;
    try {
      for (const order of orders) {
        if (!order.orderNo) continue;
        const want = picked.has(order.orderNo);
        if (!want && !exact) continue;
        const box = rowCheckbox(order, findTable() || table);
        if (!box || box.disabled || isChecked(box) === want) continue;
        await toggleBox(box, want);
        if (want) ticked += 1; else unticked += 1;
      }
    } finally {
      await sleep(50);
      syncing = false;
    }
    return { ticked, unticked };
  }

  async function pickShown(add) {
    const list = matchingOrders().filter(order => order.orderNo);
    list.forEach(order => {
      if (add) picked.set(order.orderNo, pickInfo(order));
      else picked.delete(order.orderNo);
    });
    savePicked();
    await syncChecks(true);
    render();
    const total = picked.size;
    return add
      ? `Picked ${list.length} order${list.length === 1 ? '' : 's'} here · ${total} picked in total — use Temu's “Buy shipping in bulk”.`
      : `Removed ${list.length} order${list.length === 1 ? '' : 's'} · ${total} still picked.`;
  }

  async function clearPicked() {
    picked.clear();
    savePicked();
    await syncChecks(true);
    render();
    return 'Cleared all picked orders.';
  }

  // A row ticked or unticked by hand counts as a pick too.
  // Listens to clicks (Temu's checkbox may not fire a native "change").
  function onTableChange(event) {
    if (syncing) return;
    const wrapper = event.target instanceof Element ? event.target.closest('label, [data-testid="beast-core-checkbox"]') : null;
    const box = wrapper?.querySelector('input[type="checkbox"]') || event.target;
    if (!(box instanceof HTMLInputElement) || box.type !== 'checkbox') return;
    const table = findTable();
    if (!table) return;
    const row = box.closest('tr');
    const bodies = [table.primary, ...table.mirrors];
    const body = bodies.find(b => b.contains(row));
    if (!body) return;
    const index = [...body.rows].indexOf(row);
    const order = orders.find(o => o.checkboxRow === index);
    if (!order?.orderNo) return;
    setTimeout(() => {
      if (isChecked(box)) picked.set(order.orderNo, pickInfo(order));
      else picked.delete(order.orderNo);
      savePicked();
      render();
    }, 150);
  }

  /* ── Drag to select ──────────────────────────────────────── */
  // Press on a row's checkbox and drag up/down over other rows: every row the
  // pointer passes gets the same state (ticked or unticked) as the first one.
  // Near the top/bottom edge of the window the page scrolls along.
  let drag = null;

  function rowInfo(row) {
    const table = findTable();
    if (!table || !row) return null;
    const body = [table.primary, ...table.mirrors].find(b => b.contains(row));
    if (!body) return null;
    const index = [...body.rows].indexOf(row);
    const order = orders.find(o => o.rowIndexes.includes(index));
    const box = order ? rowCheckbox(order, table) : null;
    return order && box ? { order, box, index } : null;
  }

  function setRow(info, want) {
    if (!info || info.box.disabled) return Promise.resolve();
    drag.queue = drag.queue.then(async () => {
      syncing = true;
      try {
        if (isChecked(info.box) !== want) await toggleBox(info.box, want);
      } finally { syncing = false; }
      if (!info.order.orderNo) return;
      if (isChecked(info.box)) picked.set(info.order.orderNo, pickInfo(info.order));
      else picked.delete(info.order.orderNo);
    });
    return drag.queue;
  }

  function dragOver(x, y) {
    if (!drag) return;
    const row = document.elementFromPoint(x, y)?.closest('tr');
    const info = rowInfo(row);
    if (!info) return;
    if (!drag.moved) {
      if (info.index === drag.start.index) return;
      // Left the first row: from now on this is a drag, not a click.
      drag.moved = true;
      document.documentElement.style.userSelect = 'none';
      window.getSelection()?.removeAllRanges();
      setRow(drag.start, drag.want);
    }
    // Fill every row between the last one and this one (fast moves skip rows).
    const from = Math.min(drag.last, info.index);
    const to = Math.max(drag.last, info.index);
    const table = findTable();
    for (let i = from; i <= to; i += 1) {
      if (drag.done.has(i)) continue;
      const next = rowInfo(table?.primary.rows[i]);
      if (!next || next.box.closest('tr')?.style.display === 'none') continue;
      drag.done.add(i);
      setRow(next, drag.want);
    }
    drag.last = info.index;
  }

  function onDragStart(event) {
    if (event.button !== 0 || scanning) return;
    const cell = event.target instanceof Element ? event.target.closest('td') : null;
    const row = cell?.closest('tr');
    if (!cell || !row) return;
    // Drag may start on the checkbox or anywhere in the "Order date" cell next
    // to it (a bigger target). Links/buttons there keep working normally.
    const checkCell = row.cells[0]?.querySelector('input[type="checkbox"]') ? row.cells[0] : null;
    const onCheck = cell === checkCell;
    const onDate = checkCell && cell === row.cells[1] && !event.target.closest('a, button, input, [role="button"]');
    if (!onCheck && !onDate) return;
    const info = rowInfo(row);
    if (!info) return;
    // Stop text selection / native drag (and other page drag tools) here.
    if (onDate) event.preventDefault();
    drag = { start: info, want: !isChecked(info.box), last: info.index, done: new Set([info.index]), moved: false, queue: Promise.resolve(), x: event.clientX, y: event.clientY, timer: 0 };
    drag.timer = setInterval(() => {
      if (!drag?.moved) return;
      const edge = 60;
      const dy = drag.y < edge ? -18 : drag.y > window.innerHeight - edge ? 18 : 0;
      if (!dy) return;
      const scroller = scrollParent(findTable()?.primary);
      if (scroller) scroller.scrollTop += dy; else window.scrollBy(0, dy);
      dragOver(drag.x, drag.y);
    }, 40);
  }

  function scrollParent(element) {
    for (let el = element?.parentElement; el && el !== document.body; el = el.parentElement) {
      const style = getComputedStyle(el);
      if (/(auto|scroll)/.test(style.overflowY) && el.scrollHeight > el.clientHeight + 4) return el;
    }
    return null;
  }

  function onDragMove(event) {
    if (!drag) return;
    drag.x = event.clientX;
    drag.y = event.clientY;
    dragOver(event.clientX, event.clientY);
    if (drag.moved) event.preventDefault();
  }

  async function onDragEnd(event) {
    if (!drag) return;
    const current = drag;
    drag = null;
    clearInterval(current.timer);
    document.documentElement.style.userSelect = '';
    if (!current.moved) return; // plain click: Temu handles it
    // The mouseup happened on another row, so stop the browser's click from
    // landing on a checkbox.
    if (event) {
      const swallow = e => { e.stopPropagation(); e.preventDefault(); };
      window.addEventListener('click', swallow, { capture: true, once: true });
      setTimeout(() => window.removeEventListener('click', swallow, true), 0);
    }
    await current.queue;
    savePicked();
    render();
    const count = current.done.size;
    setMessage(`${current.want ? 'Ticked' : 'Unticked'} ${count} order${count === 1 ? '' : 's'} by dragging · ${picked.size} picked in total.`);
  }

  /* ── Pagination (Scan all pages) ─────────────────────────── */
  function isDisabled(element) {
    return element.disabled || element.getAttribute('aria-disabled') === 'true' ||
      /\b(is-)?disabled\b/i.test(element.className || '') || element.closest('[aria-disabled="true"], .is-disabled, [class*="disabled"]');
  }

  function findNextPageButton() {
    const candidates = [
      ...document.querySelectorAll('[data-testid*="pagination-next"], [data-testid*="next-page"], li[class*="pagination-next"], li[class*="next"] > button, button[aria-label*="next" i], [aria-label="Next page" i]'),
      ...[...document.querySelectorAll(PAGER_ITEMS)].filter(el => /^(>|›|next)$/i.test(normalize(el.textContent)))
    ];
    return candidates.find(el => el.offsetParent !== null && !isDisabled(el)) || null;
  }

  function findPageButton(number) {
    return [...document.querySelectorAll(PAGER_ITEMS)]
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
    .credit { display: flex; justify-content: center; padding: 8px 10px; border-top: 1px solid rgba(120,190,215,.14); background: rgba(4,16,30,.9); }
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
            <button class="btn" type="button" data-act="copy" title="Copies picked orders (all pages); if none are picked, the shown orders">Copy Order Nos</button>
          </div>
          <div class="row">
            <button class="btn" type="button" data-act="clearpicked">Clear picked</button>
          </div>
          <div class="row">
            <button class="btn" type="button" data-act="clear">Show all orders</button>
            <button class="btn" type="button" data-act="scan">Count all pages</button>
          </div>
        </div>
        <div class="status" data-ref="status"></div>
        <div class="list" data-ref="list"></div>
        <div class="credit" data-ref="credit"></div>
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
    if (window.BASIT_SIGNATURE) {
      shadow.querySelector('[data-ref="credit"]')?.appendChild(window.BASIT_SIGNATURE.badge(document, { container: shadow }));
      window.BASIT_SIGNATURE.hook(shadow.querySelector('.head strong'), shadow);
    }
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
    if (act === 'select' || act === 'unselect') setMessage(await pickShown(act === 'select'));
    if (act === 'clearpicked') setMessage(await clearPicked());
    if (act === 'copy') {
      const nos = picked.size ? [...picked.keys()] : [...new Set(matchingOrders().map(order => order.orderNo).filter(Boolean))];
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
    ui.summary.textContent = (selectedKeys.size
      ? `${shown} of ${orders.length} orders on this page match`
      : `${orders.length} orders on this page`) + (picked.size ? ` · ${picked.size} picked (all pages)` : '');
    renderList();
    renderBar();
  }

  // A chosen product stays chosen on the next page; if it has no orders there
  // it is still listed (count 0) so it can be switched off.
  function withSelectedGroups(groups) {
    groups.forEach(group => knownGroups.set(group.key, group));
    const present = new Set(groups.map(group => group.key));
    selectedKeys.forEach(key => {
      if (present.has(key)) return;
      const known = knownGroups.get(key);
      groups.push({ key, title: known?.title || key, variant: known?.variant || '', goodsId: known?.goodsId || '', skuIds: known?.skuIds || [], image: known?.image || '', orders: 0, qty: 0 });
    });
    return groups;
  }

  function renderList() {
    if (!host) return;
    const list = ui.list;
    list.replaceChildren();
    const groups = withSelectedGroups(groupProducts(orders, prefs.mode));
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
      const pickedHere = pickedCountFor(group.key);
      if (pickedHere) {
        const em = document.createElement('em');
        em.style.color = '#ff6a00';
        em.textContent = `✓${pickedHere} picked`;
        count.appendChild(em);
      }
      item.append(img, main, count);
      list.appendChild(item);
    });
  }

  /* ── Inline Horizontal Filter Bar (above orders table) ───── */
  const BAR_STYLE = `
    :host { all: initial; display: block; margin: 8px 0 10px; font-family: Inter, "Segoe UI", system-ui, sans-serif; }
    * { box-sizing: border-box; font-family: inherit; }
    .bar {
      display: flex; align-items: center; gap: 8px; flex-wrap: wrap;
      padding: 8px 12px; background: #fff;
      border: 1px solid #e5e7eb; border-radius: 8px;
      box-shadow: 0 1px 2px rgba(0, 0, 0, .03);
      color: #1f2937; font-size: 12px;
    }
    .label { font-weight: 700; color: #111827; font-size: 12.5px; white-space: nowrap; margin-right: 2px; }
    .mode-seg { display: inline-flex; background: #f3f4f6; border-radius: 6px; padding: 2px; flex-shrink: 0; }
    .mode-seg button {
      border: 0; background: transparent; color: #6b7280; font-size: 11px; font-weight: 600;
      padding: 4px 8px; border-radius: 4px; cursor: pointer; white-space: nowrap;
    }
    .mode-seg button.on { background: #fff; color: #111827; box-shadow: 0 1px 2px rgba(0,0,0,.08); }
    .chips { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; flex: 1 1 260px; min-width: 0; }
    .chip {
      display: inline-flex; align-items: center; gap: 5px; height: 28px; padding: 0 9px;
      border-radius: 6px; border: 1px solid #d1d5db; background: #fff; color: #374151;
      font-size: 12px; cursor: pointer; max-width: 240px; transition: border-color .12s, background .12s;
    }
    .chip:hover { border-color: #1677ff; color: #1677ff; }
    .chip.on { border-color: #1677ff; background: #e6f4ff; color: #1677ff; font-weight: 600; }
    .chip img { width: 16px; height: 16px; border-radius: 3px; object-fit: cover; flex-shrink: 0; background: #f3f4f6; }
    .chip-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .chip-count { font-size: 11px; font-weight: 700; color: #6b7280; flex-shrink: 0; }
    .chip.on .chip-count { color: #1677ff; }
    .actions { display: inline-flex; align-items: center; gap: 6px; margin-left: auto; flex-wrap: wrap; }
    .bar-search {
      width: 140px; height: 28px; padding: 0 8px; border-radius: 6px;
      border: 1px solid #d1d5db; background: #fff; color: #111827; font-size: 12px; outline: none;
    }
    .bar-search:focus { border-color: #1677ff; }
    .act-btn {
      height: 28px; padding: 0 10px; border-radius: 6px; border: 1px solid #d1d5db;
      background: #fff; color: #374151; font-size: 11.5px; font-weight: 600; cursor: pointer; white-space: nowrap;
    }
    .act-btn:hover { border-color: #1677ff; color: #1677ff; }
    .act-btn.primary { background: #ff6a00; border-color: #ff6a00; color: #fff; }
    .act-btn.primary:hover { background: #e85f00; border-color: #e85f00; color: #fff; }
    .picked { width: 100%; display: flex; align-items: center; gap: 10px; padding: 6px 10px; border-radius: 6px; background: #fff7ed; border: 1px solid #fed7aa; color: #9a3412; font-size: 12px; }
    .picked b { color: #c2410c; }
    .picked[hidden] { display: none; }
    .link-btn { border: 0; background: transparent; color: #1677ff; font-size: 12px; font-weight: 600; cursor: pointer; padding: 0; }
    .link-btn:hover { text-decoration: underline; }
    .chip-picked { font-size: 10.5px; font-weight: 700; color: #fff; background: #ff6a00; border-radius: 99px; padding: 0 6px; flex-shrink: 0; }
    .bar-msg { width: 100%; font-size: 11px; color: #4b5563; padding-top: 2px; }
    .bar-msg:empty { display: none; }
  `;

  function buildBar() {
    if (barHost) return;
    barHost = document.createElement('div');
    barHost.id = BAR_HOST_ID;
    const shadow = barHost.attachShadow({ mode: 'open' });
    shadow.innerHTML = `
      <style>${BAR_STYLE}</style>
      <div class="bar">
        <span class="label">Product filter</span>
        <div class="mode-seg">
          <button type="button" data-bar-mode="product">Product</button>
          <button type="button" data-bar-mode="sku">SKU</button>
        </div>
        <div class="chips" data-ref="chips"></div>
        <div class="actions">
          <input class="bar-search" type="search" data-ref="barSearch" placeholder="Search product…">
          <button class="act-btn primary" type="button" data-bar-act="select" title="Tick only the orders of the chosen product(s) on this page; picks from other pages are kept and added up">Tick shown</button>
          <button class="act-btn" type="button" data-bar-act="unselect" title="Untick the shown orders and remove them from the picked total">Untick</button>
          <button class="act-btn" type="button" data-bar-act="panel" title="Open side panel for multi-page scan & export">Panel</button>
          <span data-ref="credit"></span>
        </div>
        <div class="picked" data-ref="picked">
          <span data-ref="pickedText"></span>
          <button class="link-btn" type="button" data-bar-act="copy" title="Copy the order numbers picked on all pages">Copy</button>
          <button class="link-btn" type="button" data-bar-act="clearpicked" title="Untick and forget all picked orders">Clear</button>
        </div>
        <div class="bar-msg" data-ref="barMsg"></div>
      </div>`;
    barUi = {
      shadow,
      chips: shadow.querySelector('[data-ref="chips"]'),
      search: shadow.querySelector('[data-ref="barSearch"]'),
      msg: shadow.querySelector('[data-ref="barMsg"]'),
      picked: shadow.querySelector('[data-ref="picked"]'),
      pickedText: shadow.querySelector('[data-ref="pickedText"]')
    };
    shadow.addEventListener('click', onBarClick);
    barUi.search.addEventListener('input', () => renderBar());
    if (window.BASIT_SIGNATURE) {
      shadow.querySelector('[data-ref="credit"]')?.appendChild(window.BASIT_SIGNATURE.badge(document, { container: shadow, theme: 'light' }));
      window.BASIT_SIGNATURE.hook(shadow.querySelector('.label'), shadow);
    }
  }

  function attachBar(table) {
    if (!table?.anchor?.parentElement) {
      if (barHost && barHost.isConnected) barHost.remove();
      return;
    }
    buildBar();
    if (table.anchor.previousElementSibling !== barHost) {
      table.anchor.parentElement.insertBefore(barHost, table.anchor);
    }
  }

  async function onBarClick(event) {
    const target = event.target.closest('button');
    if (!target) return;
    if (target.dataset.barMode) {
      if (prefs.mode !== target.dataset.barMode) {
        prefs.mode = target.dataset.barMode;
        savePrefs();
        selectedKeys.clear();
        applyFilter();
        render();
      }
      return;
    }
    if (target.dataset.barAll !== undefined) {
      selectedKeys.clear();
      if (barUi.msg) barUi.msg.textContent = '';
      applyFilter();
      render();
      return;
    }
    if (target.dataset.barKey) {
      const key = target.dataset.barKey;
      const multi = event.ctrlKey || event.metaKey || event.shiftKey;
      if (multi) {
        if (selectedKeys.has(key)) selectedKeys.delete(key);
        else selectedKeys.add(key);
      } else if (selectedKeys.size === 1 && selectedKeys.has(key)) {
        selectedKeys.clear();
      } else {
        selectedKeys.clear();
        selectedKeys.add(key);
      }
      if (barUi.msg) barUi.msg.textContent = '';
      applyFilter();
      render();
      return;
    }
    const act = target.dataset.barAct;
    if (act === 'panel') {
      setOpen(!prefs.open || ui.panel.hidden);
      return;
    }
    if (act === 'select' || act === 'unselect') setMessage(await pickShown(act === 'select'));
    if (act === 'clearpicked') setMessage(await clearPicked());
    if (act === 'copy') {
      const nos = [...picked.keys()];
      if (!nos.length) { setMessage('No picked orders to copy.'); return; }
      await copyText(nos.join('\n'));
      setMessage(`Copied ${nos.length} picked order number${nos.length === 1 ? '' : 's'}.`);
    }
  }

  function setMessage(text) {
    setStatus(text);
    if (barUi.msg) barUi.msg.textContent = text;
  }

  function renderBar() {
    if (!barHost || !barHost.isConnected) return;
    barUi.shadow.querySelectorAll('[data-bar-mode]').forEach(btn => {
      btn.classList.toggle('on', btn.dataset.barMode === prefs.mode);
    });
    const chips = barUi.chips;
    chips.replaceChildren();

    const allBtn = document.createElement('button');
    allBtn.type = 'button';
    allBtn.className = 'chip' + (selectedKeys.size === 0 ? ' on' : '');
    allBtn.dataset.barAll = '1';
    allBtn.innerHTML = `<span class="chip-name">${selectedKeys.size === 0 ? '✓ ' : ''}All</span><span class="chip-count">${orders.length}</span>`;
    chips.appendChild(allBtn);

    // Picked-across-pages summary.
    const pages = new Set([...picked.values()].map(info => info.page).filter(Boolean));
    const here = orders.filter(order => picked.has(order.orderNo)).length;
    barUi.picked.hidden = picked.size === 0;
    barUi.pickedText.innerHTML = `✓ Picked <b>${picked.size}</b> order${picked.size === 1 ? '' : 's'}`
      + (pages.size > 1 ? ` on <b>${pages.size}</b> pages` : '')
      + ` · <b>${here}</b> on this page`;

    const groups = withSelectedGroups(groupProducts(orders, prefs.mode));
    const q = (barUi.search?.value || '').toLowerCase().trim();
    const filtered = q
      ? groups.filter(g => [g.title, g.variant, g.goodsId, ...g.skuIds].some(v => String(v || '').toLowerCase().includes(q)))
      : groups;

    filtered.forEach(group => {
      const active = selectedKeys.has(group.key);
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'chip' + (active ? ' on' : '');
      btn.dataset.barKey = group.key;
      const labelText = prefs.mode === 'sku' && group.variant
        ? `${group.title || group.goodsId || 'Product'} (${group.variant})`
        : (group.title || group.goodsId || '(no title)');
      btn.title = [
        group.title,
        group.variant ? `Variant: ${group.variant}` : '',
        group.goodsId ? `Goods ID: ${group.goodsId}` : '',
        group.skuIds.length ? `SKU: ${group.skuIds.join(', ')}` : '',
        `Orders: ${group.orders} · Qty: ${group.qty}`
      ].filter(Boolean).join('\n');

      if (group.image) {
        const img = document.createElement('img');
        img.src = group.image;
        img.alt = '';
        btn.appendChild(img);
      }
      const name = document.createElement('span');
      name.className = 'chip-name';
      name.textContent = (active ? '✓ ' : '') + labelText;
      const count = document.createElement('span');
      count.className = 'chip-count';
      count.textContent = String(group.orders);
      btn.append(name, count);
      const pickedHere = pickedCountFor(group.key);
      if (pickedHere) {
        const badge = document.createElement('span');
        badge.className = 'chip-picked';
        badge.textContent = `✓${pickedHere}`;
        badge.title = `${pickedHere} order${pickedHere === 1 ? '' : 's'} of this product picked (all pages)`;
        btn.appendChild(badge);
      }
      chips.appendChild(btn);
    });
  }

  /* ── Lifecycle ───────────────────────────────────────────── */
  function rescan(force = false) {
    if (!isOrdersPage()) {
      if (host) host.style.display = 'none';
      if (barHost && barHost.isConnected) barHost.remove();
      return;
    }
    build();
    host.style.display = '';
    if (scanning && !force) return;
    const table = findTable();
    attachBar(table);
    const signature = table ? [...table.primary.rows].map(row => row.textContent?.length || 0).join(',') + `|${table.primary.rows[0]?.textContent?.slice(0, 80)}` : '';
    if (!force && signature === lastSignature) return;
    lastSignature = signature;
    orders = table ? parseOrders(table) : [];
    if (!scanning) applyFilter();
    render();
    // New page shown: tick the orders picked here earlier (e.g. after going back).
    const orderSet = orders.map(order => order.orderNo).join(',');
    if (!scanning && orderSet !== lastOrderSet) {
      lastOrderSet = orderSet;
      if (orders.some(order => picked.has(order.orderNo))) setTimeout(() => { if (!scanning) syncChecks(false).then(render); }, 300);
    }
    if (!scanning && !ui.status.textContent) setStatus('Pick one or more products to filter the table.');
  }

  function scheduleRescan() {
    clearTimeout(rescanTimer);
    rescanTimer = setTimeout(() => rescan(false), 500);
  }

  function start() {
    rescan(true);
    observer = new MutationObserver(mutations => {
      if (mutations.every(m => (host && host.contains(m.target)) || (barHost && barHost.contains(m.target)))) return;
      scheduleRescan();
    });
    observer.observe(document.body || document.documentElement, { childList: true, subtree: true });
    document.addEventListener('click', onTableChange, true);
    document.addEventListener('mousedown', onDragStart, true);
    // Show a "+" cursor on the drag handles (checkbox and Order date cells).
    const dragStyle = document.createElement('style');
    dragStyle.textContent = 'tbody[data-testid="beast-core-table-middle-tbody"] > tr > td:nth-child(-n+2) { cursor: cell; }';
    (document.head || document.documentElement).appendChild(dragStyle);
    document.addEventListener('mousemove', onDragMove, true);
    document.addEventListener('mouseup', onDragEnd, true);
    window.addEventListener('blur', () => onDragEnd(null));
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
