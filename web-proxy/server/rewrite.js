'use strict';
/**
 * Rewrites HTML and CSS so every link, image, stylesheet, script and form
 * points back through the proxy (`/proxy?url=...`).
 *
 * This is a deliberately small, dependency-free tokenizer: it walks the
 * document tag-by-tag, leaves script bodies and comments untouched, rewrites
 * URL-bearing attributes, and injects the client helper script
 * (server/client/inject.js) that handles links and resources created by
 * JavaScript at runtime.
 */

const fs = require('node:fs');
const path = require('node:path');

const PROXY_PREFIX = '/proxy?url=';
const INJECT_SOURCE = fs.readFileSync(path.join(__dirname, 'client', 'inject.js'), 'utf8');

/** Attributes whose value is a single URL. */
const URL_ATTRS = new Set([
  'href', 'src', 'action', 'formaction', 'poster', 'background', 'data',
  'longdesc', 'cite', 'xlink:href', 'manifest', 'icon',
]);
const SRCSET_ATTRS = new Set(['srcset', 'imagesrcset']);
const SKIP_SCHEMES = /^(?:data|blob|javascript|mailto|tel|sms|about|ws|wss):/i;

// --- URL helpers -------------------------------------------------------------

/**
 * Turn any URL found in a page into a proxied URL.
 * Non-web URLs (data:, mailto:, #fragment, ...) are returned unchanged.
 * @param {string} raw
 * @param {string} base  absolute URL used to resolve relative references
 */
function proxify(raw, base) {
  const value = String(raw).trim();
  if (!value || value.startsWith('#') || SKIP_SCHEMES.test(value) || value.startsWith(PROXY_PREFIX)) return raw;
  let abs;
  try {
    abs = new URL(value, base);
  } catch {
    return raw;
  }
  if (abs.protocol !== 'http:' && abs.protocol !== 'https:') return raw;
  // Keep the fragment outside the encoded parameter so the browser can still
  // scroll to anchors without asking the server.
  const hash = abs.hash;
  abs.hash = '';
  return PROXY_PREFIX + encodeURIComponent(abs.href) + hash;
}

function rewriteSrcset(value, base) {
  return value
    .split(/,(?=\s*\S)/)
    .map((candidate) => {
      const m = /^(\s*)(\S+)(.*)$/s.exec(candidate);
      return m ? m[1] + proxify(m[2], base) + m[3] : candidate;
    })
    .join(',');
}

/** Rewrite url(...) references and @import rules in a stylesheet. */
function rewriteCss(css, base) {
  return css
    .replace(/url\(\s*(['"]?)([^'")]*?)\1\s*\)/gi, (whole, quote, u) => {
      if (!u || /^data:/i.test(u)) return whole;
      return `url(${quote}${proxify(u, base)}${quote})`;
    })
    .replace(/@import\s+(['"])([^'"]+)\1/gi, (_w, q, u) => `@import ${q}${proxify(u, base)}${q}`);
}

// --- HTML helpers ------------------------------------------------------------

const NAMED_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

function decodeEntities(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, ent) => {
    if (ent[0] === '#') {
      const code = ent[1] === 'x' || ent[1] === 'X' ? parseInt(ent.slice(2), 16) : parseInt(ent.slice(1), 10);
      try {
        return String.fromCodePoint(code);
      } catch {
        return whole;
      }
    }
    const named = NAMED_ENTITIES[ent.toLowerCase()];
    return named === undefined ? whole : named;
  });
}

function escapeAttr(s) {
  return s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// One attribute: name, optionally = "value" | 'value' | value
const ATTR_RE = /([^\s"'<>\/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;

function parseAttrs(str) {
  const attrs = [];
  ATTR_RE.lastIndex = 0;
  let m;
  while ((m = ATTR_RE.exec(str))) {
    const raw = m[2] ?? m[3] ?? m[4];
    attrs.push({ name: m[1], value: raw === undefined ? null : decodeEntities(raw) });
  }
  return attrs;
}

/**
 * Rewrite a single start tag such as `<img src="a.png" srcset="...">`.
 * Returns '' to delete the tag entirely.
 */
function rewriteTag(tag, ctx) {
  const head = /^<([a-zA-Z][^\s\/>]*)/.exec(tag);
  if (!head) return tag;
  const tagName = head[1].toLowerCase();
  const rest = tag.slice(head[0].length);
  const closeMatch = /\s*\/?>$/.exec(rest);
  const close = closeMatch ? closeMatch[0].trim() : '>';
  const attrs = parseAttrs(closeMatch ? rest.slice(0, closeMatch.index) : rest);
  const get = (n) => attrs.find((a) => a.name.toLowerCase() === n);

  // <base href> was already applied to ctx.base; drop it so it cannot redirect
  // our root-relative /proxy links to the remote site.
  if (tagName === 'base') return '';

  if (tagName === 'meta') {
    const equiv = (get('http-equiv')?.value || '').toLowerCase();
    // Remove the page's own CSP (it would block the proxy) and charset
    // declarations (we always re-encode as UTF-8).
    if (equiv === 'content-security-policy' || equiv === 'content-security-policy-report-only' || equiv === 'content-type' || get('charset')) {
      return '';
    }
    if (equiv === 'refresh') {
      const content = get('content');
      if (content && content.value) {
        content.value = content.value.replace(/(url\s*=\s*['"]?)([^'";]+)/i, (_w, pre, u) => pre + proxify(u, ctx.base));
      }
    }
  }

  const out = [];
  for (const attr of attrs) {
    const name = attr.name.toLowerCase();
    let { value } = attr;
    if (value !== null) {
      if (URL_ATTRS.has(name)) value = proxify(value, ctx.base);
      else if (SRCSET_ATTRS.has(name)) value = rewriteSrcset(value, ctx.base);
      else if (name === 'style') value = rewriteCss(value, ctx.base);
      else if (name === 'integrity' || name === 'crossorigin' || name === 'nonce') continue; // would break rewritten/proxied resources
      else if (name === 'target' && /^_(blank|top|parent)$/i.test(value)) value = '_self';
      else if (name === 'ping') continue; // tracking beacons
    } else if (name === 'crossorigin') {
      continue;
    }
    out.push(value === null ? ` ${attr.name}` : ` ${attr.name}="${escapeAttr(value)}"`);
  }
  return `<${head[1]}${out.join('')}${close === '/>' ? ' />' : '>'}`;
}

// Comments | raw-text elements (script/style/...) | doctype | start tag | end tag
const TOKEN_RE = /<!--[\s\S]*?-->|(<(script|style|textarea|title|xmp|noscript)\b(?:"[^"]*"|'[^']*'|[^'">])*>)([\s\S]*?)(<\/\2\s*>)|<![^>]*>|<[a-zA-Z][^\s\/>]*(?:\s+[^\s\/>"'=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*\s*\/?>/gi;

/**
 * Rewrite a full HTML document.
 * @param {string} html
 * @param {string} pageUrl  final URL of the document (after redirects)
 */
function rewriteHtml(html, pageUrl) {
  const ctx = { base: pageUrl };

  // Honour <base href> for resolving relative URLs.
  const baseTag = /<base\b[^>]*\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(html);
  if (baseTag) {
    try {
      ctx.base = new URL(decodeEntities(baseTag[1] ?? baseTag[2] ?? baseTag[3]), pageUrl).href;
    } catch {
      /* keep page URL */
    }
  }

  let output = html.replace(TOKEN_RE, (whole, rawOpen, rawName, rawBody, rawClose) => {
    if (whole.startsWith('<!')) return whole; // comment or doctype
    if (rawOpen) {
      const name = rawName.toLowerCase();
      const open = rewriteTag(rawOpen, ctx);
      if (name === 'style') return open + rewriteCss(rawBody, ctx.base) + rawClose;
      if (name === 'noscript') return open + rewriteHtml.fragment(rawBody, ctx) + rawClose;
      return open + rawBody + rawClose;
    }
    return rewriteTag(whole, ctx);
  });

  output = injectClient(output, pageUrl, ctx.base);
  return output;
}

/** Rewrite an HTML fragment with an existing context (used for <noscript>). */
rewriteHtml.fragment = (html, ctx) =>
  html.replace(TOKEN_RE, (whole, rawOpen, _n, rawBody, rawClose) => {
    if (whole.startsWith('<!')) return whole;
    if (rawOpen) return rewriteTag(rawOpen, ctx) + rawBody + rawClose;
    return rewriteTag(whole, ctx);
  });

/** Safely embed a value in an inline <script>. */
function scriptJson(value) {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(new RegExp('\\u2028', 'g'), '\\u2028')
    .replace(new RegExp('\\u2029', 'g'), '\\u2029');
}

/** Insert the charset declaration and client helper as early as possible. */
function injectClient(html, pageUrl, base) {
  const snippet =
    '<meta charset="utf-8">' +
    `<script>window.__WP_CFG__=${scriptJson({ url: pageUrl, base })};\n${INJECT_SOURCE}</script>`;

  const headOpen = /<head\b(?:"[^"]*"|'[^']*'|[^'">])*>/i.exec(html);
  if (headOpen) return html.slice(0, headOpen.index + headOpen[0].length) + snippet + html.slice(headOpen.index + headOpen[0].length);
  const htmlOpen = /<html\b(?:"[^"]*"|'[^']*'|[^'">])*>/i.exec(html);
  if (htmlOpen) return html.slice(0, htmlOpen.index + htmlOpen[0].length) + snippet + html.slice(htmlOpen.index + htmlOpen[0].length);
  const doctype = /^\s*<!doctype[^>]*>/i.exec(html);
  if (doctype) return doctype[0] + snippet + html.slice(doctype[0].length);
  return snippet + html;
}

/**
 * Work out the character set of an HTML/CSS body.
 * Order: BOM, Content-Type header, <meta>/@charset in the first 2 KB, UTF-8.
 */
function detectCharset(buffer, contentType) {
  if (buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) return 'utf-8';
  if (buffer[0] === 0xff && buffer[1] === 0xfe) return 'utf-16le';
  if (buffer[0] === 0xfe && buffer[1] === 0xff) return 'utf-16be';
  const fromHeader = /charset\s*=\s*["']?([\w.:-]+)/i.exec(contentType || '');
  if (fromHeader) return fromHeader[1];
  const head = buffer.subarray(0, 2048).toString('latin1');
  const fromMeta = /<meta[^>]+charset\s*=\s*["']?([\w.:-]+)/i.exec(head) || /@charset\s+["']([\w.:-]+)["']/i.exec(head);
  return fromMeta ? fromMeta[1] : 'utf-8';
}

function decodeText(buffer, contentType) {
  const label = detectCharset(buffer, contentType);
  try {
    return new TextDecoder(label).decode(buffer);
  } catch {
    return new TextDecoder('utf-8').decode(buffer);
  }
}

module.exports = { rewriteHtml, rewriteCss, proxify, decodeText, scriptJson, PROXY_PREFIX };
