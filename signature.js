/*
 * signature.js — author signature by Basit.
 *
 * Drop-in file: copy it into any extension and load it before your own scripts.
 *   • BASIT_SIGNATURE.badge(doc)  → visible "Made by Basit" pill with the logo
 *   • BASIT_SIGNATURE.hook(el)    → 5 quick clicks on el open a credit card
 *   • a styled "Made by Basit" line (with logo) in the DevTools console
 */
(function attachBasitSignature(root) {
  'use strict';
  if (root.BASIT_SIGNATURE) return;

  const NAME = 'Basit';
  const LOGO_PATH = 'icons/icon128.png';
  const TAG = 'Made with ♥ by ' + NAME;

  function logoUrl() {
    try { return root.chrome?.runtime?.getURL ? root.chrome.runtime.getURL(LOGO_PATH) : LOGO_PATH; }
    catch (_) { return LOGO_PATH; }
  }

  function productName() {
    try { return root.chrome?.runtime?.getManifest?.().name || ''; } catch (_) { return ''; }
  }

  let printed = false;
  function printConsole() {
    if (printed || typeof console === 'undefined') return;
    printed = true;
    const product = productName();
    try {
      console.log(
        '%c %c ' + TAG + (product ? '  ·  ' + product : ''),
        'padding:18px 18px;margin-right:6px;border-radius:50%;background:url("' + logoUrl() + '") center/cover no-repeat;',
        'color:#00e5ff;background:#04101e;padding:6px 12px;border-radius:999px;font:700 12px/1.4 system-ui,sans-serif;'
      );
    } catch (_) {}
  }

  function showCard(container) {
    const doc = (container && container.ownerDocument) || root.document;
    if (!doc) return;
    const target = container || doc.documentElement;
    const old = target.querySelector && target.querySelector('[data-basit-card]');
    if (old) { old.remove(); return; }
    const card = doc.createElement('div');
    card.setAttribute('data-basit-card', '');
    card.setAttribute('data-author', NAME);
    card.style.cssText = [
      'position:fixed', 'left:50%', 'top:50%', 'transform:translate(-50%,-50%)', 'z-index:2147483647',
      'display:flex', 'flex-direction:column', 'align-items:center', 'gap:10px', 'padding:22px 30px',
      'background:#04101e', 'color:#f2fcff', 'border:1px solid rgba(0,229,255,.5)', 'border-radius:16px',
      'box-shadow:0 20px 60px rgba(0,0,0,.55)', 'font:600 13px/1.4 system-ui,sans-serif', 'text-align:center',
      'cursor:pointer'
    ].join(';');
    const img = doc.createElement('img');
    img.src = logoUrl();
    img.alt = NAME;
    img.style.cssText = 'width:84px;height:84px;border-radius:50%;box-shadow:0 0 0 3px #00e5ff;object-fit:cover';
    const title = doc.createElement('strong');
    title.textContent = NAME;
    title.style.cssText = 'font-size:20px;color:#00e5ff;letter-spacing:.04em';
    const line = doc.createElement('span');
    line.textContent = TAG;
    const product = doc.createElement('small');
    product.textContent = productName();
    product.style.cssText = 'color:#8ab4c2;font-size:11px';
    card.append(img, title, line, product);
    card.addEventListener('click', () => card.remove());
    target.appendChild(card);
    setTimeout(() => card.remove(), 6000);
  }

  /**
   * Visible credit: a small pill with the round logo and "Made by Basit".
   * size: 'sm' (default) or 'md'; theme: 'dark' (default) or 'light'. Clicking it opens the credit card.
   */
  function badge(doc, opts) {
    doc = doc || root.document;
    const options = opts || {};
    const md = options.size === 'md';
    const light = options.theme === 'light';
    const el = doc.createElement('span');
    el.setAttribute('data-author', NAME);
    el.setAttribute('data-basit-badge', '');
    el.title = TAG;
    el.style.cssText = [
      'display:inline-flex', 'align-items:center', 'gap:' + (md ? '7px' : '5px'),
      'padding:' + (md ? '3px 10px 3px 3px' : '2px 8px 2px 2px'),
      'border-radius:999px',
      light ? 'border:1px solid #0891b2' : 'border:1px solid rgba(0,229,255,.45)',
      light ? 'background:#ecfeff' : 'background:rgba(0,229,255,.10)',
      light ? 'color:#0e7490' : 'color:#bff7ff', 'font:700 ' + (md ? '11.5px' : '10px') + '/1 system-ui,-apple-system,"Segoe UI",sans-serif',
      'letter-spacing:.02em', 'white-space:nowrap', 'cursor:pointer', 'vertical-align:middle'
    ].join(';');
    const img = doc.createElement('img');
    img.src = logoUrl();
    img.alt = '';
    const px = md ? 22 : 16;
    img.style.cssText = 'width:' + px + 'px;height:' + px + 'px;border-radius:50%;object-fit:cover;box-shadow:0 0 0 1.5px #00e5ff;display:block';
    const text = doc.createElement('span');
    text.textContent = options.text || ('Made by ' + NAME);
    el.append(img, text);
    el.addEventListener('click', event => { event.stopPropagation(); showCard(options.container); });
    return el;
  }

  /** Hidden trigger: 5 quick clicks on `element` toggle the credit card. */
  function hook(element, container) {
    if (!element || element.__basitHooked) return;
    element.__basitHooked = true;
    try { element.setAttribute('data-author', NAME); } catch (_) {}
    let clicks = 0;
    let timer = null;
    element.addEventListener('click', () => {
      clicks += 1;
      clearTimeout(timer);
      timer = setTimeout(() => { clicks = 0; }, 1200);
      if (clicks >= 5) { clicks = 0; showCard(container); }
    });
  }

  root.BASIT_SIGNATURE = Object.freeze({ name: NAME, tag: TAG, logoUrl, printConsole, showCard, hook, badge });
  printConsole();
})(typeof self !== 'undefined' ? self : globalThis);
