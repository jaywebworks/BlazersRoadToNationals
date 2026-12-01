/*
 * Passage client helper — injected at the top of every proxied HTML page.
 *
 * The proxied page runs in a sandboxed iframe with an opaque origin, so it can
 * never touch the Passage UI. This script:
 *   - keeps links, forms and JS-created resources routed through /proxy
 *   - navigates with location.replace() so the real browser history stays clean
 *   - reports the current address and title to the Passage UI via postMessage
 *   - provides in-memory stand-ins for cookies/localStorage (gone when the tab
 *     closes; nothing is ever persisted)
 *   - disables WebSockets and beacons, which would bypass the proxy
 */
(function () {
  'use strict';
  if (window.__WP_ACTIVE__) return;
  window.__WP_ACTIVE__ = true;

  var CFG = window.__WP_CFG__ || {};
  var PREFIX = '/proxy?url=';
  var ORIGIN = location.origin; // the proxy server's origin
  var pageUrl = CFG.url; // the real address of this page
  var base = CFG.base || CFG.url; // base for resolving relative URLs

  var isAppFrame = false;
  try {
    isAppFrame = window.parent !== window && window.parent === window.top;
  } catch (e) {}

  // ---------------------------------------------------------------- helpers
  function isProxied(s) {
    return s.indexOf(PREFIX) === 0 || s.indexOf(ORIGIN + PREFIX) === 0;
  }

  /** Real URL from a proxied one (or null). */
  function unproxify(s) {
    if (!s || !isProxied(s)) return null;
    try {
      var u = new URL(s, ORIGIN);
      var real = u.searchParams.get('url');
      return real ? real + u.hash : null;
    } catch (e) {
      return null;
    }
  }

  /** Route a URL through the proxy. Non-web URLs are returned unchanged. */
  function proxify(input) {
    if (input == null) return input;
    var s = String(input).trim();
    if (!s || s.charAt(0) === '#' || /^(data|blob|javascript|mailto|tel|about|sms):/i.test(s) || isProxied(s)) return input;
    var abs;
    try {
      abs = new URL(s, base);
    } catch (e) {
      return input;
    }
    // Something resolved against the proxy's own origin really meant the site.
    if (abs.origin === ORIGIN) abs = new URL(abs.pathname + abs.search + abs.hash, base);
    if (abs.protocol !== 'http:' && abs.protocol !== 'https:') return input;
    var hash = abs.hash;
    abs.hash = '';
    return PREFIX + encodeURIComponent(abs.href) + hash;
  }

  function proxifySrcset(v) {
    return String(v)
      .split(/,(?=\s*\S)/)
      .map(function (c) {
        var m = /^(\s*)(\S+)(.*)$/.exec(c);
        return m ? m[1] + proxify(m[2]) + m[3] : c;
      })
      .join(',');
  }

  function post(msg) {
    if (!isAppFrame) return;
    msg.__passage = 1;
    try {
      window.parent.postMessage(msg, ORIGIN);
    } catch (e) {}
  }

  function currentAddress() {
    var h = location.hash;
    return h && pageUrl.indexOf('#') === -1 ? pageUrl + h : pageUrl;
  }

  function faviconUrl() {
    var link = document.querySelector('link[rel~="icon" i], link[rel="shortcut icon" i], link[rel="apple-touch-icon" i]');
    if (link && link.getAttribute('href')) return proxify(link.getAttribute('href'));
    try {
      return proxify(new URL('/favicon.ico', pageUrl).href);
    } catch (e) {
      return '';
    }
  }

  function report(kind) {
    post({ type: 'navigated', kind: kind || 'load', url: currentAddress(), title: document.title || '', favicon: faviconUrl() });
  }

  function navigate(proxiedUrl) {
    post({ type: 'loading' });
    location.replace(proxiedUrl);
  }

  // ------------------------------------------------- in-memory storage shims
  function memoryStorage() {
    var data = Object.create(null);
    return {
      getItem: function (k) { k = String(k); return k in data ? data[k] : null; },
      setItem: function (k, v) { data[String(k)] = String(v); },
      removeItem: function (k) { delete data[String(k)]; },
      clear: function () { data = Object.create(null); },
      key: function (i) { var keys = Object.keys(data); return i < keys.length ? keys[i] : null; },
      get length() { return Object.keys(data).length; },
    };
  }
  ['localStorage', 'sessionStorage'].forEach(function (name) {
    var works = false;
    try { works = !!window[name]; } catch (e) {}
    if (!works) {
      try { Object.defineProperty(window, name, { value: memoryStorage(), configurable: true }); } catch (e) {}
    }
  });
  try {
    document.cookie; // throws in an opaque-origin sandbox
  } catch (e) {
    var jar = Object.create(null);
    try {
      Object.defineProperty(document, 'cookie', {
        configurable: true,
        get: function () {
          return Object.keys(jar).map(function (k) { return k + '=' + jar[k]; }).join('; ');
        },
        set: function (v) {
          var pair = String(v).split(';')[0];
          var i = pair.indexOf('=');
          if (i < 0) return;
          var key = pair.slice(0, i).trim();
          if (/;\s*(max-age=0|expires=thu, 01 jan 1970)/i.test(v)) delete jar[key];
          else jar[key] = pair.slice(i + 1).trim();
        },
      });
    } catch (e2) {}
  }

  // ------------------------------------------- keep JS-created URLs proxied
  var PROPS = [
    ['HTMLImageElement', 'src'], ['HTMLImageElement', 'srcset'], ['HTMLScriptElement', 'src'],
    ['HTMLLinkElement', 'href'], ['HTMLIFrameElement', 'src'], ['HTMLSourceElement', 'src'],
    ['HTMLSourceElement', 'srcset'], ['HTMLMediaElement', 'src'], ['HTMLVideoElement', 'poster'],
    ['HTMLTrackElement', 'src'], ['HTMLEmbedElement', 'src'], ['HTMLObjectElement', 'data'],
    ['HTMLFormElement', 'action'], ['HTMLInputElement', 'src'],
  ];
  PROPS.forEach(function (p) {
    var C = window[p[0]];
    if (!C) return;
    var d = Object.getOwnPropertyDescriptor(C.prototype, p[1]);
    if (!d || !d.set) return;
    Object.defineProperty(C.prototype, p[1], {
      configurable: true,
      enumerable: d.enumerable,
      get: d.get,
      set: function (v) { d.set.call(this, p[1] === 'srcset' ? proxifySrcset(v) : proxify(v)); },
    });
  });

  var REWRITE_ATTRS = { src: 1, srcset: 1, poster: 1, action: 1, formaction: 1, data: 1, href: 1 };
  function shouldRewrite(el, name) {
    if (!REWRITE_ATTRS[name]) return false;
    // <a href> is resolved at click time, so SPA routers can still read it.
    if (name === 'href') return el.tagName === 'LINK';
    if (name === 'data') return el.tagName === 'OBJECT';
    return true;
  }
  var nativeSetAttribute = Element.prototype.setAttribute;
  Element.prototype.setAttribute = function (name, value) {
    var n = String(name).toLowerCase();
    if (shouldRewrite(this, n)) value = n === 'srcset' ? proxifySrcset(value) : proxify(value);
    return nativeSetAttribute.call(this, name, value);
  };

  function fixElement(el) {
    for (var name in REWRITE_ATTRS) {
      if (!shouldRewrite(el, name)) continue;
      var v = el.getAttribute(name);
      if (v == null) continue;
      var nv = name === 'srcset' ? proxifySrcset(v) : proxify(v);
      if (nv !== v) nativeSetAttribute.call(el, name, nv);
    }
  }
  // Catches markup inserted via innerHTML and similar.
  new MutationObserver(function (mutations) {
    mutations.forEach(function (m) {
      if (m.type === 'attributes') return fixElement(m.target);
      m.addedNodes.forEach(function (n) {
        if (n.nodeType !== 1) return;
        fixElement(n);
        if (n.querySelectorAll) n.querySelectorAll('[src],[srcset],[poster],[action],link[href],object[data]').forEach(fixElement);
      });
    });
  }).observe(document.documentElement, {
    subtree: true, childList: true, attributes: true,
    attributeFilter: ['src', 'srcset', 'poster', 'action', 'href', 'data'],
  });

  // ---------------------------------------------- network API interception
  if (window.fetch) {
    var nativeFetch = window.fetch;
    window.fetch = function (input, init) {
      try {
        if (typeof input === 'string' || input instanceof URL) input = proxify(String(input));
        else if (input && input.url) input = new Request(proxify(input.url), input);
      } catch (e) {}
      return nativeFetch.call(this, input, init);
    };
  }
  var nativeOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, url) {
    var args = Array.prototype.slice.call(arguments);
    args[1] = proxify(String(url));
    return nativeOpen.apply(this, args);
  };
  if (window.EventSource) {
    var NativeES = window.EventSource;
    window.EventSource = function (url, opts) { return new NativeES(proxify(String(url)), opts); };
    window.EventSource.prototype = NativeES.prototype;
  }
  // These would connect to the site directly, revealing the user's IP.
  window.WebSocket = function () { throw new Error('WebSockets are not available through this proxy'); };
  if (navigator.sendBeacon) navigator.sendBeacon = function () { return true; };

  window.open = function (url) {
    if (url) {
      var p = proxify(String(url));
      var real = unproxify(p);
      if (real) post({ type: 'open-tab', url: real });
    }
    return null;
  };

  // Single-page apps: track pushState/replaceState without changing the
  // frame's real URL (which must stay /proxy?url=...).
  ['pushState', 'replaceState'].forEach(function (fn) {
    var native = history[fn];
    history[fn] = function (state, title, url) {
      if (url != null && url !== '') {
        try {
          var abs = new URL(String(url), pageUrl);
          if (abs.origin === ORIGIN) abs = new URL(abs.pathname + abs.search + abs.hash, pageUrl);
          pageUrl = abs.href;
          if (!CFG.base || CFG.base === CFG.url) base = pageUrl;
        } catch (e) {}
        var r = native.call(history, state, title);
        report(fn === 'pushState' ? 'push' : 'replace');
        return r;
      }
      return native.apply(history, arguments);
    };
  });
  window.addEventListener('hashchange', function () { report('replace'); });

  // ------------------------------------------------------ links and forms
  // Bubble phase on window = runs after the page's own handlers, so client-side
  // routers that call preventDefault() keep working.
  window.addEventListener('click', function (e) {
    if (e.defaultPrevented || e.button !== 0) return;
    var a = e.target && e.target.closest ? e.target.closest('a[href], area[href]') : null;
    if (!a || a.hasAttribute('download')) return;
    var href = a.getAttribute('href');
    if (!href || href.charAt(0) === '#' || /^javascript:/i.test(href)) return;
    var proxied = proxify(href);
    var real = unproxify(proxied);
    if (!real) return; // mailto:, tel:, ...
    e.preventDefault();
    if (e.ctrlKey || e.metaKey || e.shiftKey) return post({ type: 'open-tab', url: real });
    // Same page, different #fragment: just scroll.
    var hashAt = real.indexOf('#');
    if (hashAt !== -1 && real.slice(0, hashAt) === pageUrl.split('#')[0]) {
      location.hash = real.slice(hashAt);
      return;
    }
    navigate(proxied);
  });

  function submitForm(form, submitter) {
    var attr = function (n) { return (submitter && submitter.getAttribute('form' + n)) || form.getAttribute(n); };
    var method = (attr('method') || 'get').toLowerCase();
    if (method === 'dialog') return false;
    if (method !== 'get') {
      post({ type: 'notice', message: 'This form sends data with POST. Passage only forwards GET forms so that passwords and personal data never pass through the proxy.' });
      return true;
    }
    var action = attr('action');
    var target = action ? unproxify(action) || action : pageUrl;
    var data;
    try { data = new FormData(form, submitter || undefined); } catch (err) { data = new FormData(form); }
    var u = new URL(target, base);
    var params = new URLSearchParams();
    data.forEach(function (v, k) { params.append(k, typeof v === 'string' ? v : v.name); });
    u.search = params.toString();
    u.hash = '';
    navigate(proxify(u.href));
    return true;
  }
  window.addEventListener('submit', function (e) {
    if (e.defaultPrevented) return;
    if (submitForm(e.target, e.submitter)) e.preventDefault();
  });
  HTMLFormElement.prototype.submit = function () { submitForm(this, null); };

  // ------------------------------------------------------ reporting
  function watchTitle() {
    var last = document.title;
    new MutationObserver(function () {
      if (document.title !== last) {
        last = document.title;
        post({ type: 'title', title: last });
      }
    }).observe(document.head || document.documentElement, { subtree: true, childList: true, characterData: true });
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () { report('load'); watchTitle(); });
  } else {
    report('load');
    watchTitle();
  }
  window.addEventListener('beforeunload', function () { post({ type: 'loading' }); });
})();
