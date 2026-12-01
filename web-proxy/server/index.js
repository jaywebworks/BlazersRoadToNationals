'use strict';
/**
 * Passage — HTTP server entry point.
 *
 * Routes
 *   GET  /               the browser-like UI (static files in /public)
 *   GET  /proxy?url=...  fetch a public web page through the proxy
 *   GET  /healthz        liveness check
 *
 * Privacy: the server keeps no browsing history, never logs visited URLs,
 * never forwards or stores cookies/credentials, and marks every proxied
 * response `Cache-Control: no-store`.
 */

const http = require('node:http');
const crypto = require('node:crypto');
const { pipeline } = require('node:stream');
const { loadConfig } = require('./config');
const { createSecurity, ProxyError } = require('./security');
const { fetchUpstream, readBody, byteLimiter, toProxyError } = require('./upstream');
const { rewriteHtml, rewriteCss, decodeText } = require('./rewrite');
const { renderErrorPage } = require('./pages');
const { serveStatic } = require('./static');
const { createRateLimiter } = require('./rateLimit');

/**
 * Headers on every proxied response. `sandbox` gives the page an opaque
 * origin even if someone opens a /proxy URL directly in a tab, so proxied
 * JavaScript can never act as the Passage origin.
 */
const PROXIED_HEADERS = {
  'Content-Security-Policy': "sandbox allow-scripts allow-forms allow-downloads; frame-ancestors 'self'",
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
};

/** Response headers passed through from the website for non-HTML resources. */
const PASSTHROUGH_HEADERS = ['content-type', 'content-length', 'content-encoding', 'content-range', 'accept-ranges', 'content-disposition', 'last-modified'];

const COMMON_HEADERS = {
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
};

function createApp(config) {
  const security = createSecurity(config);
  const allowRate = createRateLimiter(config.rateLimitPerMinute);
  let inFlight = 0;

  const authExpected =
    config.basicAuthUser && Buffer.from(`${config.basicAuthUser}:${config.basicAuthPass}`).toString('base64');

  function clientIp(req) {
    if (config.trustProxy) {
      const fwd = req.headers['x-forwarded-for'];
      if (typeof fwd === 'string' && fwd) return fwd.split(',')[0].trim();
    }
    return req.socket.remoteAddress || 'unknown';
  }

  function checkAuth(req) {
    if (!authExpected) return true;
    const header = req.headers.authorization || '';
    const given = header.startsWith('Basic ') ? header.slice(6).trim() : '';
    const a = crypto.createHash('sha256').update(given).digest();
    const b = crypto.createHash('sha256').update(authExpected).digest();
    return crypto.timingSafeEqual(a, b);
  }

  function sendError(req, res, err, requestedUrl) {
    const e = toProxyError(err);
    if (res.headersSent) return res.destroy();
    const body = renderErrorPage(e, requestedUrl);
    const headers = {
      ...PROXIED_HEADERS,
      // The error page's tiny inline script must run to notify the UI.
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': Buffer.byteLength(body),
    };
    if (e.status === 429) headers['Retry-After'] = '60';
    res.writeHead(e.status, headers);
    res.end(req.method === 'HEAD' ? undefined : body);
  }

  /** Allow fetch()/fonts/modules from the opaque-origin sandbox (Origin: null). */
  function corsHeaders(req) {
    return req.headers.origin === 'null' ? { 'Access-Control-Allow-Origin': 'null', Vary: 'Origin' } : { Vary: 'Origin' };
  }

  async function handleProxy(req, res, params) {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        ...corsHeaders(req),
        'Access-Control-Allow-Methods': 'GET, HEAD',
        'Access-Control-Allow-Headers': String(req.headers['access-control-request-headers'] || '').slice(0, 512),
        'Access-Control-Max-Age': '600',
      });
      return res.end();
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      throw new ProxyError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed', 'Only GET requests are forwarded, to keep form data and credentials private.');
    }

    const requested = params.get('url') || '';
    const target = security.validateTargetUrl(requested);

    if (inFlight >= config.maxConcurrentUpstream) {
      throw new ProxyError(503, 'BUSY', 'Proxy is busy', 'Too many pages are loading at once. Try again in a moment.');
    }
    inFlight++;
    const abort = new AbortController();
    res.on('close', () => abort.abort());

    try {
      const { response, url } = await fetchUpstream(target, {
        method: req.method,
        clientHeaders: req.headers,
        security,
        config,
        signal: abort.signal,
      });
      const contentType = String(response.headers['content-type'] || '').toLowerCase();
      const kind = /text\/html|application\/xhtml\+xml/.test(contentType) ? 'html' : contentType.includes('text/css') ? 'css' : 'raw';

      if (kind !== 'raw' && req.method === 'GET' && response.statusCode !== 204 && response.statusCode !== 304) {
        // Buffer, decode, rewrite, re-encode as UTF-8.
        const body = await readBody(response, config.maxRewriteBytes);
        const text = decodeText(body, contentType);
        const out = Buffer.from(kind === 'html' ? rewriteHtml(text, url.href) : rewriteCss(text, url.href), 'utf8');
        res.writeHead(response.statusCode, {
          ...PROXIED_HEADERS,
          ...corsHeaders(req),
          'Content-Type': kind === 'html' ? 'text/html; charset=utf-8' : 'text/css; charset=utf-8',
          'Content-Length': out.length,
        });
        return res.end(out);
      }

      // Everything else (images, scripts, video, downloads) streams through
      // untouched, capped at maxResponseBytes.
      const headers = { ...PROXIED_HEADERS, ...corsHeaders(req) };
      for (const name of PASSTHROUGH_HEADERS) {
        if (response.headers[name] !== undefined) headers[name] = response.headers[name];
      }
      const declared = Number(response.headers['content-length']);
      if (Number.isFinite(declared) && declared > config.maxResponseBytes) {
        response.destroy();
        throw new ProxyError(413, 'TOO_LARGE', 'File too large', 'The file is larger than this proxy allows.');
      }
      res.writeHead(response.statusCode, headers);
      if (req.method === 'HEAD') {
        response.resume();
        return res.end();
      }
      await new Promise((resolve) => {
        pipeline(response, byteLimiter(config.maxResponseBytes), res, () => resolve());
      });
    } finally {
      inFlight--;
    }
  }

  return async function app(req, res) {
    for (const [k, v] of Object.entries(COMMON_HEADERS)) res.setHeader(k, v);

    let parsed;
    try {
      parsed = new URL(req.url, 'http://localhost');
    } catch {
      res.writeHead(400).end('Bad request');
      return;
    }
    const { pathname, searchParams } = parsed;

    if (pathname === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      return res.end('{"ok":true}');
    }

    if (!checkAuth(req)) {
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="Passage", charset="UTF-8"', 'Content-Type': 'text/plain' });
      return res.end('Authentication required');
    }

    if (pathname === '/proxy') {
      const requested = searchParams.get('url') || '';
      if (!allowRate(clientIp(req))) {
        return sendError(req, res, new ProxyError(429, 'RATE_LIMITED', 'Slow down', 'Too many requests from your device. Wait a minute and try again.'), requested);
      }
      try {
        await handleProxy(req, res, searchParams);
      } catch (err) {
        sendError(req, res, err, requested);
      }
      return;
    }

    if ((req.method === 'GET' || req.method === 'HEAD') && serveStatic(req, res, pathname)) return;

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
  };
}

function createServer(config = loadConfig()) {
  const server = http.createServer(createApp(config));
  server.headersTimeout = 20_000;
  server.requestTimeout = 120_000;
  return server;
}

if (require.main === module) {
  const config = loadConfig();
  const server = createServer(config);
  server.listen(config.port, config.host, () => {
    const shown = config.host.includes(':') ? `[${config.host}]` : config.host;
    console.log(`Passage is running at http://${shown === '0.0.0.0' ? 'localhost' : shown}:${config.port}`);
    if (config.host !== '127.0.0.1' && config.host !== 'localhost' && config.host !== '::1' && !config.basicAuthUser) {
      console.warn('Warning: listening beyond this computer without BASIC_AUTH_USER/BASIC_AUTH_PASS. Anyone who can reach this port can use your proxy.');
    }
  });
  const shutdown = () => server.close(() => process.exit(0));
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

module.exports = { createApp, createServer };
