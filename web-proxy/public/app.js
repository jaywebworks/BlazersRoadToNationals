/*
 * Passage — browser UI.
 *
 * Each tab keeps its own back/forward stack IN MEMORY ONLY. Nothing about the
 * sites you visit is written to localStorage, cookies or the server; closing
 * the tab or the window forgets everything. (The only thing persisted is your
 * light/dark theme choice.)
 *
 * Proxied pages load in a sandboxed <iframe> (opaque origin, no
 * allow-same-origin), so they can never read or script this UI. They talk to
 * us only through postMessage, and every message is validated.
 */
(() => {
  'use strict';

  const HOME = 'passage:home';
  const PROXY_PREFIX = '/proxy?url=';
  const SEARCH_URL = 'https://html.duckduckgo.com/html/?q=';
  const FRAME_SANDBOX = 'allow-scripts allow-forms allow-downloads';

  const $ = (id) => document.getElementById(id);
  const els = {
    app: document.querySelector('.app'),
    tabs: $('tabs'),
    newTab: $('newTab'),
    theme: $('themeToggle'),
    back: $('back'),
    forward: $('forward'),
    reload: $('reload'),
    home: $('home'),
    omnibox: $('omnibox'),
    address: $('address'),
    security: $('security'),
    viewport: $('viewport'),
    toast: $('toast'),
    homeTemplate: $('homeTemplate'),
    errorTemplate: $('errorTemplate'),
  };

  /** @type {Tab[]} */
  const tabs = [];
  let activeTab = null;
  let nextId = 1;

  // ------------------------------------------------------------------ utils

  /** Turn address-bar text into a URL: a real address or a search. */
  function resolveInput(text) {
    const t = text.trim();
    if (!t) return null;
    if (/^https?:\/\//i.test(t)) {
      try { return new URL(t).href; } catch { return SEARCH_URL + encodeURIComponent(t); }
    }
    const looksLikeHost =
      !/\s/.test(t) &&
      (/^[\w-]+(\.[\w-]+)*\.[a-z]{2,}(:\d+)?([/?#].*)?$/i.test(t) || // example.com/path
        /^\d{1,3}(\.\d{1,3}){3}(:\d+)?([/?#].*)?$/.test(t) || // 1.2.3.4
        /^\[[0-9a-f:.]+\](:\d+)?([/?#].*)?$/i.test(t) || // [ipv6]
        /^localhost(:\d+)?([/?#].*)?$/i.test(t)); // (will be blocked, but say so clearly)
    if (looksLikeHost) {
      try { return new URL('https://' + t).href; } catch { /* fall through */ }
    }
    return SEARCH_URL + encodeURIComponent(t);
  }

  const isWebUrl = (u) => typeof u === 'string' && /^https?:\/\//i.test(u) && u.length < 8192;

  function hostOf(url) {
    try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return url; }
  }

  /** Strip the proxy wrapper if someone pastes a /proxy?url=... link. */
  function unwrap(url) {
    try {
      const u = new URL(url, location.origin);
      if (u.origin === location.origin && u.pathname === '/proxy' && u.searchParams.get('url')) return u.searchParams.get('url');
    } catch { /* ignore */ }
    return url;
  }

  let toastTimer;
  function toast(message) {
    els.toast.textContent = message;
    els.toast.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => els.toast.classList.remove('show'), 4500);
  }

  function svgIcon(path) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    svg.innerHTML = path; // static, trusted markup only
    return svg;
  }
  const GLOBE = '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/>';
  const CLOSE = '<path d="M6 6l12 12M18 6L6 18"/>';

  // ------------------------------------------------------------------ tabs

  /**
   * @typedef {{ url: string, title: string, favicon: string }} Entry
   * @typedef {object} Tab
   * @property {number} id
   * @property {Entry[]} entries
   * @property {number} index
   * @property {boolean} loading
   * @property {boolean} pending   a navigation we started hasn't reported back yet
   * @property {boolean} gotMessage
   * @property {object|null} error
   */

  function createTab(url, { activate = true } = {}) {
    const tab = {
      id: nextId++,
      entries: [{ url: HOME, title: 'New Tab', favicon: '' }],
      index: 0,
      loading: false,
      pending: false,
      gotMessage: false,
      error: null,
      frame: null,
    };

    // Tab button
    tab.button = document.createElement('div');
    tab.button.className = 'tab';
    tab.button.setAttribute('role', 'tab');
    tab.button.tabIndex = 0;
    tab.iconEl = document.createElement('span');
    tab.iconEl.className = 'tab-icon';
    tab.titleEl = document.createElement('span');
    tab.titleEl.className = 'tab-title';
    const close = document.createElement('button');
    close.className = 'tab-close';
    close.type = 'button';
    close.title = 'Close tab';
    close.setAttribute('aria-label', 'Close tab');
    close.appendChild(svgIcon(CLOSE));
    tab.button.append(tab.iconEl, tab.titleEl, close);
    tab.button.addEventListener('click', () => activateTab(tab));
    tab.button.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') activateTab(tab); });
    tab.button.addEventListener('auxclick', (e) => { if (e.button === 1) closeTab(tab); });
    close.addEventListener('click', (e) => { e.stopPropagation(); closeTab(tab); });
    els.tabs.appendChild(tab.button);

    // Content area: start page + (lazily created) iframe + error panel
    tab.view = document.createElement('div');
    tab.view.className = 'tab-view show-home';
    const home = els.homeTemplate.content.firstElementChild.cloneNode(true);
    wireHome(home);
    tab.errorEl = els.errorTemplate.content.firstElementChild.cloneNode(true);
    tab.errorEl.querySelector('[data-action="retry"]').addEventListener('click', () => reload(tab));
    tab.errorEl.querySelector('[data-action="home"]').addEventListener('click', () => navigate(tab, HOME));
    tab.view.append(home, tab.errorEl);
    els.viewport.appendChild(tab.view);

    tabs.push(tab);
    renderTab(tab);
    if (activate) activateTab(tab);
    if (url) navigate(tab, url);
    else if (activate) setTimeout(() => home.querySelector('input').focus(), 0);
    return tab;
  }

  function wireHome(home) {
    const form = home.querySelector('.home-search');
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      const url = resolveInput(form.q.value);
      if (url) navigate(activeTab, url);
      form.q.value = '';
    });
    home.querySelectorAll('[data-url]').forEach((b) => b.addEventListener('click', () => navigate(activeTab, b.dataset.url)));
  }

  function activateTab(tab) {
    activeTab = tab;
    for (const t of tabs) {
      const on = t === tab;
      t.button.setAttribute('aria-selected', String(on));
      t.view.classList.toggle('active', on);
    }
    renderChrome();
  }

  function closeTab(tab) {
    const i = tabs.indexOf(tab);
    if (i === -1) return;
    tabs.splice(i, 1);
    tab.button.remove();
    tab.view.remove(); // drops the iframe and its in-memory cookies/storage
    if (tabs.length === 0) return createTab();
    if (activeTab === tab) activateTab(tabs[Math.min(i, tabs.length - 1)]);
  }

  const current = (tab) => tab.entries[tab.index];

  // ------------------------------------------------------------ navigation

  function navigate(tab, url) {
    url = url === HOME ? HOME : unwrap(url);
    tab.entries = tab.entries.slice(0, tab.index + 1);
    tab.entries.push({ url, title: url === HOME ? 'New Tab' : hostOf(url), favicon: '' });
    tab.index = tab.entries.length - 1;
    load(tab);
  }

  function go(tab, delta) {
    const i = tab.index + delta;
    if (i < 0 || i >= tab.entries.length) return;
    tab.index = i;
    load(tab);
  }

  function reload(tab) {
    load(tab);
  }

  /** Show the current history entry of a tab. */
  function load(tab) {
    const entry = current(tab);
    showError(tab, null);

    if (entry.url === HOME) {
      tab.view.classList.add('show-home');
      setLoading(tab, false);
      if (tab.frame) { tab.frame.remove(); tab.frame = null; } // free memory, forget page state
      renderTab(tab);
      renderChrome();
      if (tab === activeTab) setTimeout(() => tab.view.querySelector('.home input').focus(), 0);
      return;
    }

    const src = PROXY_PREFIX + encodeURIComponent(entry.url.split('#')[0]) + (entry.url.includes('#') ? '#' + entry.url.split('#').slice(1).join('#') : '');
    tab.view.classList.remove('show-home');
    tab.pending = true;
    tab.gotMessage = false;
    setLoading(tab, true);

    if (!tab.frame) {
      tab.frame = document.createElement('iframe');
      tab.frame.setAttribute('sandbox', FRAME_SANDBOX);
      tab.frame.setAttribute('referrerpolicy', 'no-referrer');
      tab.frame.setAttribute('allow', '');
      tab.frame.title = 'Web page';
      tab.frame.addEventListener('load', () => onFrameLoad(tab));
      tab.frame.src = src;
      tab.view.prepend(tab.frame);
    } else {
      // replace() keeps the real browser history clean (no extra entries).
      try { tab.frame.contentWindow.location.replace(src); } catch { tab.frame.src = src; }
    }
    renderTab(tab);
    renderChrome();
  }

  function stop(tab) {
    if (!tab.frame) return;
    try { tab.frame.contentWindow.stop(); } catch { /* cross-origin: fall back */ }
    setLoading(tab, false);
  }

  async function onFrameLoad(tab) {
    setLoading(tab, false);
    // A page that never talked to us is either a non-HTML resource (image,
    // PDF, ...) or a browser network error page. Check the server is alive.
    await new Promise((r) => setTimeout(r, 250));
    if (tab.gotMessage || !tab.frame) return;
    tab.pending = false;
    try {
      const res = await fetch('/healthz', { cache: 'no-store' });
      if (!res.ok) throw new Error();
    } catch {
      showError(tab, {
        title: "Can't reach Passage",
        detail: 'The Passage server is not responding. Make sure it is still running, then try again.',
        code: 'SERVER_UNREACHABLE',
        status: 0,
        url: current(tab).url,
      });
    }
  }

  function setLoading(tab, on) {
    tab.loading = on;
    renderTab(tab);
    if (tab === activeTab) renderChrome();
  }

  function showError(tab, error) {
    tab.error = error;
    if (!error) {
      tab.errorEl.hidden = true;
    } else {
      tab.errorEl.querySelector('.error-title').textContent = error.title || 'Could not load the page';
      tab.errorEl.querySelector('.error-detail').textContent = error.detail || '';
      tab.errorEl.querySelector('.error-url').textContent = error.url || '';
      tab.errorEl.querySelector('.error-code').textContent = `${error.code || 'ERROR'}${error.status ? ' · ' + error.status : ''}`;
      tab.errorEl.hidden = false;
    }
    if (tab === activeTab) renderChrome();
  }

  // --------------------------------------------- messages from proxied pages

  window.addEventListener('message', (e) => {
    // Sandboxed frames have origin "null"; identify the sender by its window.
    if (e.origin !== 'null' && e.origin !== location.origin) return;
    const tab = tabs.find((t) => t.frame && t.frame.contentWindow === e.source);
    const d = e.data;
    if (!tab || !d || typeof d !== 'object' || d.__passage !== 1) return;

    switch (d.type) {
      case 'loading':
        setLoading(tab, true);
        break;

      case 'navigated': {
        if (!isWebUrl(d.url)) break;
        tab.gotMessage = true;
        const entry = { url: d.url, title: String(d.title || '').slice(0, 300) || hostOf(d.url), favicon: '' };
        if (typeof d.favicon === 'string' && d.favicon.startsWith(PROXY_PREFIX)) entry.favicon = d.favicon;

        if (tab.pending || d.kind === 'replace') {
          tab.entries[tab.index] = entry; // our own navigation (maybe redirected)
        } else if (d.kind === 'push' || entry.url !== current(tab).url) {
          tab.entries = tab.entries.slice(0, tab.index + 1); // in-page link click / SPA route
          tab.entries.push(entry);
          tab.index++;
        } else {
          tab.entries[tab.index] = entry;
        }
        tab.pending = false;
        if (d.kind === 'load') setLoading(tab, false);

        const err = d.error && typeof d.error === 'object' ? d.error : null;
        showError(tab, err && {
          title: String(err.title || ''), detail: String(err.detail || ''),
          code: String(err.code || ''), status: Number(err.status) || 0, url: String(err.url || ''),
        });
        renderTab(tab);
        if (tab === activeTab) renderChrome();
        break;
      }

      case 'title':
        current(tab).title = String(d.title || '').slice(0, 300) || hostOf(current(tab).url);
        renderTab(tab);
        break;

      case 'open-tab':
        if (isWebUrl(d.url)) createTab(d.url);
        break;

      case 'notice':
        if (typeof d.message === 'string') toast(d.message.slice(0, 300));
        break;
    }
  });

  // ------------------------------------------------------------- rendering

  function renderTab(tab) {
    const entry = current(tab);
    tab.titleEl.textContent = tab.error ? tab.error.title : entry.title;
    tab.button.title = entry.url === HOME ? 'New Tab' : `${entry.title}\n${entry.url}`;
    tab.iconEl.replaceChildren();
    if (tab.loading) {
      const s = document.createElement('span');
      s.className = 'spinner';
      tab.iconEl.appendChild(s);
    } else if (entry.url === HOME) {
      const img = document.createElement('img');
      img.src = '/favicon.svg';
      img.alt = '';
      tab.iconEl.appendChild(img);
    } else if (entry.favicon && !tab.error) {
      const img = document.createElement('img');
      img.alt = '';
      img.referrerPolicy = 'no-referrer';
      img.addEventListener('error', () => img.replaceWith(svgIcon(GLOBE)));
      img.src = entry.favicon;
      tab.iconEl.appendChild(img);
    } else {
      tab.iconEl.appendChild(svgIcon(GLOBE));
    }
  }

  function renderChrome() {
    const tab = activeTab;
    if (!tab) return;
    const entry = current(tab);
    els.back.disabled = tab.index === 0;
    els.forward.disabled = tab.index >= tab.entries.length - 1;
    els.app.classList.toggle('is-loading', tab.loading);
    els.reload.title = tab.loading ? 'Stop' : 'Reload (Ctrl+R)';
    els.reload.setAttribute('aria-label', tab.loading ? 'Stop' : 'Reload');

    if (document.activeElement !== els.address) {
      els.address.value = entry.url === HOME ? '' : entry.url;
    }

    let state = 'home';
    let tip = 'Search or enter an address';
    if (tab.error) { state = 'error'; tip = tab.error.title; }
    else if (entry.url.startsWith('https:')) { state = 'secure'; tip = 'Encrypted connection between the proxy and this site'; }
    else if (entry.url.startsWith('http:')) { state = 'insecure'; tip = 'Not secure: this site does not use HTTPS'; }
    els.security.dataset.state = state;
    els.security.title = tip;
    document.title = entry.url === HOME ? 'Passage' : `${entry.title} — Passage`;
  }

  // -------------------------------------------------------------- controls

  els.omnibox.addEventListener('submit', (e) => {
    e.preventDefault();
    const url = resolveInput(els.address.value);
    if (!url) return;
    els.address.blur();
    navigate(activeTab, url);
  });
  els.address.addEventListener('focus', () => els.address.select());
  els.address.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { els.address.blur(); renderChrome(); }
  });
  els.address.addEventListener('blur', () => setTimeout(renderChrome, 0));

  els.back.addEventListener('click', () => go(activeTab, -1));
  els.forward.addEventListener('click', () => go(activeTab, +1));
  els.reload.addEventListener('click', () => (activeTab.loading ? stop(activeTab) : reload(activeTab)));
  els.home.addEventListener('click', () => navigate(activeTab, HOME));
  els.newTab.addEventListener('click', () => createTab());

  // Theme: the only thing Passage remembers.
  function setTheme(theme) {
    document.documentElement.dataset.theme = theme;
    try { localStorage.setItem('passage-theme', theme); } catch { /* private mode */ }
  }
  els.theme.addEventListener('click', () => setTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark'));
  try {
    const saved = localStorage.getItem('passage-theme');
    if (saved === 'light' || saved === 'dark') document.documentElement.dataset.theme = saved;
  } catch { /* ignore */ }

  // Keyboard shortcuts (work while focus is in the Passage chrome).
  document.addEventListener('keydown', (e) => {
    const mod = e.ctrlKey || e.metaKey;
    if (mod && e.key.toLowerCase() === 'l') { e.preventDefault(); els.address.focus(); }
    else if ((mod && e.key.toLowerCase() === 'r') || e.key === 'F5') { e.preventDefault(); reload(activeTab); }
    else if (e.altKey && e.key === 'ArrowLeft') { e.preventDefault(); go(activeTab, -1); }
    else if (e.altKey && e.key === 'ArrowRight') { e.preventDefault(); go(activeTab, +1); }
    else if (e.altKey && e.key === 'Home') { e.preventDefault(); navigate(activeTab, HOME); }
    else if (e.altKey && e.key.toLowerCase() === 't') { e.preventDefault(); createTab(); }
    else if (e.altKey && e.key.toLowerCase() === 'w') { e.preventDefault(); closeTab(activeTab); }
  });

  // Start with one tab. A link like /#https://example.com opens that site.
  const initial = decodeURIComponent(location.hash.slice(1));
  history.replaceState(null, '', '/');
  createTab(isWebUrl(initial) ? initial : null);
})();
