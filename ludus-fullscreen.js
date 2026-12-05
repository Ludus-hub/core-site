/*
 * ludus-fullscreen.js — OPTIONAL "tab fullscreen" rules.
 *
 *   File deployed      -> anything that asks for fullscreen fills the browser TAB instead of the whole screen.
 *   File not deployed  -> the <script> tag fails quietly and fullscreen works normally.
 *
 * Nothing else depends on this file, so a build gets the behaviour by shipping it and loses it by leaving it out.
 *
 * Pages include it with one line, as early as possible:   <script src="ludus-fullscreen.js"></script>
 * Same-origin frames inside such a page (games, calculator, etc.) get it automatically.
 *
 * Exit with Esc, the "Exit full tab" button, or whatever the app already uses to leave fullscreen.
 */
(() => {
  'use strict';
  const MARK = '__ludusTabFullscreen';
  const MESSAGE = 'ludus:tab-fullscreen';
  if (window[MARK]) return;

  const SRC = (document.currentScript && document.currentScript.src) || new URL('ludus-fullscreen.js', location.href).href;
  const Doc = Document.prototype;
  const nativeDescriptor = Object.getOwnPropertyDescriptor(Doc, 'fullscreenElement') || Object.getOwnPropertyDescriptor(Doc, 'webkitFullscreenElement');
  const nativeElement = () => { try { return nativeDescriptor ? nativeDescriptor.get.call(document) : null; } catch { return null; } };
  const nativeExit = Doc.exitFullscreen || Doc.webkitExitFullscreen;

  let current = null;       // the element that fills this document right now
  let undo = null;          // puts that element back the way it was
  let toldOuter = false;    // a cross-origin parent was asked to expand our frame

  const apiOf = win => { try { return win[MARK] || null; } catch { return null; } };
  const ownFrame = () => { try { return window.parent !== window ? window.frameElement : null; } catch { return null; } };
  const isFrame = el => Boolean(el) && /^(IFRAME|FRAME|EMBED|OBJECT)$/.test(el.tagName);
  const frameWindow = el => { try { return el.contentWindow || null; } catch { return null; } };
  const readable = el => { try { return Boolean(el.contentWindow.document); } catch { return false; } };

  // ── Events the apps already listen for ─────────────────────────────────────────────────────────
  const announce = target => {
    const from = target && target.isConnected ? target : document;
    for (const name of ['fullscreenchange', 'webkitfullscreenchange']) from.dispatchEvent(new Event(name, { bubbles: true, composed: true }));
  };

  // Rules written for :fullscreen should still apply, so they are copied onto the [data-ludus-fs] attribute.
  const mirrorFullscreenCss = () => {
    const found = [];
    const walk = (rules, wrap) => {
      for (const rule of rules) {
        if (rule.selectorText && /:(-webkit-full-screen|fullscreen)\b/.test(rule.selectorText)) {
          const text = rule.cssText.replace(/:(-webkit-full-screen|fullscreen)\b/g, '[data-ludus-fs]');
          found.push(wrap ? `${wrap}{${text}}` : text);
        } else if (rule.cssRules && rule.media) walk(rule.cssRules, `@media ${rule.media.mediaText}`);
      }
    };
    for (const sheet of document.styleSheets) {
      if (sheet.ownerNode && sheet.ownerNode.id === 'ludus-fs-style') continue;
      try { walk(sheet.cssRules, ''); } catch { /* cross-origin stylesheet */ }
    }
    let style = document.getElementById('ludus-fs-style');
    if (!style) { style = document.createElement('style'); style.id = 'ludus-fs-style'; (document.head || document.documentElement).appendChild(style); }
    const css = found.join('\n');
    if (style.textContent !== css) style.textContent = css;
  };

  // ── Make one element cover this document ───────────────────────────────────────────────────────
  const expand = el => {
    const restore = [];
    el.setAttribute('data-ludus-fs', '');
    restore.push(() => el.removeAttribute('data-ludus-fs'));
    if (el === document.documentElement || el === document.body) return () => restore.reverse().forEach(fn => fn());

    const before = getComputedStyle(el);
    const keep = { padding: before.padding, color: before.color, overflow: before.overflow };
    const background = /^(transparent|rgba\(0, 0, 0, 0\))$/.test(before.backgroundColor) ? '#000' : before.backgroundColor;
    const set = (node, name, value) => {
      const old = node.style.getPropertyValue(name), priority = node.style.getPropertyPriority(name);
      node.style.setProperty(name, value, 'important');
      restore.push(() => { if (old) node.style.setProperty(name, old, priority); else node.style.removeProperty(name); });
    };
    Object.entries({
      position: 'fixed', top: '0', right: '0', bottom: '0', left: '0', width: '100%', height: '100%',
      'max-width': 'none', 'max-height': 'none', 'min-width': '0', 'min-height': '0', margin: '0', border: '0',
      'border-radius': '0', transform: 'none', translate: 'none', scale: 'none', 'box-sizing': 'border-box', 'z-index': '2147483646',
      padding: keep.padding, color: keep.color, overflow: keep.overflow, 'background-color': background,
    }).forEach(([name, value]) => set(el, name, value));
    if (el.tagName === 'VIDEO') set(el, 'object-fit', 'contain');

    // The browser's "top layer" draws the element above everything without moving it, so frames never reload.
    let lifted = false;
    if (typeof el.showPopover === 'function' && !el.hasAttribute('popover')) {
      try {
        el.setAttribute('popover', 'manual'); el.showPopover(); lifted = true;
        restore.push(() => { try { el.hidePopover(); } catch { /* already closed */ } el.removeAttribute('popover'); });
      } catch { el.removeAttribute('popover'); }
    }
    if (!lifted) { // older browsers: stop parents from trapping or covering the element
      for (let node = el.parentElement; node && node !== document.body; node = node.parentElement) {
        for (const [name, value] of [['transform', 'none'], ['filter', 'none'], ['backdrop-filter', 'none'], ['perspective', 'none'], ['contain', 'none'], ['will-change', 'auto'], ['z-index', '2147483646']]) set(node, name, value);
      }
    }
    return () => restore.reverse().forEach(fn => fn());
  };

  // ── Exit button (touch screens, and embedded players that swallow the Esc key) ─────────────────
  let button = null, fadeTimer = null;
  const wake = () => {
    if (!button) return;
    button.style.opacity = '.9'; clearTimeout(fadeTimer);
    fadeTimer = setTimeout(() => { if (button) button.style.opacity = '.14'; }, 2500);
  };
  const showButton = () => {
    hideButton();
    button = document.createElement('button');
    button.type = 'button'; button.textContent = '✕ Exit full tab';
    button.id = 'ludus-fs-exit';
    button.style.cssText = 'position:fixed;inset:8px auto auto 50%;transform:translateX(-50%);margin:0;z-index:2147483647;padding:6px 13px;border:1px solid rgba(255,255,255,.3);border-radius:999px;background:rgba(0,0,0,.75);color:#fff;font:600 12px system-ui,sans-serif;cursor:pointer;transition:opacity .3s;overflow:visible';
    button.addEventListener('click', event => { event.stopPropagation(); exit(); });
    button.addEventListener('pointerenter', wake);
    (document.body || document.documentElement).appendChild(button);
    if (typeof button.showPopover === 'function') { try { button.setAttribute('popover', 'manual'); button.showPopover(); } catch { button.removeAttribute('popover'); } }
    wake();
  };
  const hideButton = () => { clearTimeout(fadeTimer); if (button) button.remove(); button = null; };

  // Leave automatically if the filling element is removed or hidden (the same thing real fullscreen does).
  let guard = null;
  const startGuard = () => {
    let seen = false;
    guard = setInterval(() => {
      if (!current) return;
      const visible = current.isConnected && current.getClientRects().length > 0;
      if (visible) seen = true; else if (seen || !current.isConnected) exit();
    }, 500);
  };

  // ── Enter / leave ──────────────────────────────────────────────────────────────────────────────
  function fill(el) {
    if (!el || !el.isConnected) return Promise.reject(new TypeError('Element is not in the page'));
    if (current !== el) {
      if (current) release();
      mirrorFullscreenCss();
      current = el;
      undo = expand(el);
      startGuard();
    }
    // The frame holding this page must fill its own page too, all the way up to the tab.
    let outer = false;
    if (window.parent !== window) {
      const frame = ownFrame();
      if (frame) {
        outer = true;
        const api = apiOf(window.parent);
        if (api) api.fill(frame).catch(() => {});
        else inject(window.parent.document, () => apiOf(window.parent)?.fill(frame).catch(() => {}));
      } else { toldOuter = true; window.parent.postMessage({ type: MESSAGE, on: true }, '*'); }
    }
    if (!outer) showButton();
    announce(el);
    return Promise.resolve();
  }

  function release() { // this document only
    const el = current; if (!el) return;
    clearInterval(guard); guard = null;
    current = null;
    try { undo && undo(); } catch { /* element already gone */ }
    undo = null;
    hideButton();
    if (toldOuter) { toldOuter = false; window.parent.postMessage({ type: MESSAGE, on: false }, '*'); }
    if (isFrame(el)) {
      const inner = frameWindow(el), api = inner && apiOf(inner);
      if (api) api.release();
      else if (inner) inner.postMessage({ type: MESSAGE, release: true }, '*');
    }
    announce(el);
  }

  function exit() { // the whole chain, starting from the outermost page
    const frame = ownFrame();
    const above = frame && apiOf(window.parent);
    if (above && above.element === frame) above.exit();
    else release();
    return Promise.resolve();
  }

  window[MARK] = { fill, exit, release, get element() { return current; } };

  // ── Replace the fullscreen API ─────────────────────────────────────────────────────────────────
  const define = (target, name, descriptor) => { try { Object.defineProperty(target, name, { configurable: true, ...descriptor }); } catch { /* read-only here */ } };
  const method = (target, name, value) => define(target, name, { writable: true, value });
  const getter = (target, name, get) => define(target, name, { get, set() {} });

  const request = function () { return fill(this); };
  ['requestFullscreen', 'webkitRequestFullscreen', 'webkitRequestFullScreen', 'mozRequestFullScreen', 'msRequestFullscreen']
    .forEach(name => method(Element.prototype, name, request));
  if (window.HTMLVideoElement) {
    ['webkitEnterFullscreen', 'webkitEnterFullScreen'].forEach(name => method(HTMLVideoElement.prototype, name, request));
    ['webkitExitFullscreen', 'webkitExitFullScreen'].forEach(name => method(HTMLVideoElement.prototype, name, () => { exit(); }));
  }
  const leave = function () {
    if (this === document && current) return exit();
    return nativeElement() && nativeExit ? nativeExit.call(this) : Promise.resolve();
  };
  ['exitFullscreen', 'webkitExitFullscreen', 'webkitCancelFullScreen', 'mozCancelFullScreen', 'msExitFullscreen']
    .forEach(name => method(Doc, name, leave));

  // Same answer the real API gives: the element as seen from this document (shadow content reports its host).
  const element = function () {
    let node = this === document ? current : null;
    while (node && node.getRootNode() !== document && node.getRootNode().host) node = node.getRootNode().host;
    return node;
  };
  ['fullscreenElement', 'webkitFullscreenElement', 'webkitCurrentFullScreenElement', 'mozFullScreenElement', 'msFullscreenElement']
    .forEach(name => getter(Doc, name, element));
  ['fullscreen', 'webkitIsFullScreen'].forEach(name => getter(Doc, name, function () { return Boolean(element.call(this)); }));
  ['fullscreenEnabled', 'webkitFullscreenEnabled'].forEach(name => getter(Doc, name, () => true));

  // Players lock landscape right after entering fullscreen; that must not turn into an "unavailable" error.
  try {
    const orientation = screen.orientation;
    if (orientation && orientation.lock) {
      const lock = orientation.lock.bind(orientation);
      orientation.lock = type => (current ? lock(type).catch(() => {}) : lock(type));
    }
  } catch { /* not supported */ }

  // ── Real fullscreen that did not come through JavaScript here ──────────────────────────────────
  // A <video>'s built-in button, or a player on another website inside a frame. It is turned into tab fill.
  let bouncing = false;
  const onNative = event => {
    if (!event.isTrusted) return; // our own events
    const el = nativeElement();
    if (!el) { bouncing = false; return; }
    if (bouncing) return;
    if (isFrame(el)) { const inner = frameWindow(el); if (inner && apiOf(inner)) return; } // the inner page handles it
    const again = current === el && isFrame(el) && !readable(el); // an outside player's button pressed a second time
    bouncing = true;
    Promise.resolve(nativeExit && nativeExit.call(document)).catch(() => {}).finally(() => { bouncing = false; });
    if (again) exit(); else fill(el).catch(() => {});
  };
  document.addEventListener('fullscreenchange', onNative, true);
  document.addEventListener('webkitfullscreenchange', onNative, true);

  window.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || !current) return;
    event.preventDefault(); event.stopImmediatePropagation();
    exit();
  }, true);
  window.addEventListener('pointermove', wake, { passive: true });
  window.addEventListener('pagehide', () => { if (current) exit(); });

  // A frame from another address that also runs this file asks for (or is told to drop) the full tab.
  window.addEventListener('message', event => {
    const data = event.data;
    if (!data || data.type !== MESSAGE) return;
    if (data.release) { if (event.source === window.parent) { toldOuter = false; release(); } return; }
    const frame = [...document.querySelectorAll('iframe')].find(item => item.contentWindow === event.source);
    if (!frame) return;
    if (data.on) fill(frame).catch(() => {});
    else if (current === frame) exit();
  });

  // ── Same-origin frames get the same rules, even if their page does not include the file ────────
  function inject(doc, done) {
    try {
      const script = doc.createElement('script');
      script.src = SRC;
      if (done) script.onload = done;
      (doc.head || doc.documentElement).appendChild(script);
    } catch { /* frame is not ours to touch */ }
  }
  const hook = frame => {
    try {
      const doc = frame.contentDocument;
      if (!doc || frame.contentWindow[MARK]) return;
      if (doc.URL === 'about:blank' && !frame.hasAttribute('srcdoc') && !(doc.body && doc.body.childElementCount)) return;
      inject(doc);
    } catch { /* another website */ }
  };
  document.addEventListener('load', event => { if (event.target && event.target.tagName === 'IFRAME') hook(event.target); }, true);
  document.querySelectorAll('iframe').forEach(hook);
})();
