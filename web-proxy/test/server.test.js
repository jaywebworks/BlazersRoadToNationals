'use strict';
/**
 * End-to-end tests: a real Passage server plus a local "fake website".
 * The fake site lives on 127.0.0.1, which Passage normally blocks, so these
 * tests use the programmatic, test-only `addressExceptions` hook to allow
 * exactly that one address — and then verify everything else stays blocked.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const zlib = require('node:zlib');
const { createServer } = require('../server/index');

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

let site, sitePort, proxy, base;
const P = (u) => `${base}/proxy?url=${encodeURIComponent(u)}`;

test.before(async () => {
  site = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (req.headers.cookie) return res.writeHead(500).end('cookie leaked');
    switch (u.pathname) {
      case '/':
        res.writeHead(200, { 'Content-Type': 'text/html', 'Set-Cookie': 'sid=secret', 'Content-Security-Policy': "default-src 'none'" });
        return res.end('<html><head><title>Home</title></head><body><a href="/next">next</a><img src="/logo.png"></body></html>');
      case '/gz':
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Encoding': 'gzip' });
        return res.end(zlib.gzipSync('<p><a href="/x">compressed</a></p>'));
      case '/style.css':
        res.writeHead(200, { 'Content-Type': 'text/css' });
        return res.end('a{background:url(/bg.png)}');
      case '/logo.png':
        res.writeHead(200, { 'Content-Type': 'image/png' });
        return res.end(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      case '/redirect':
        res.writeHead(302, { Location: '/' });
        return res.end();
      case '/redirect-internal':
        res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/' });
        return res.end();
      case '/redirect-loop':
        res.writeHead(302, { Location: '/redirect-loop' });
        return res.end();
      case '/big':
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': 3 * 1024 * 1024 });
        return res.end(Buffer.alloc(3 * 1024 * 1024));
      case '/big-stream': // no Content-Length: limit must be enforced while streaming
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        for (let i = 0; i < 48; i++) res.write(Buffer.alloc(64 * 1024));
        return res.end();
      case '/big-html':
        res.writeHead(200, { 'Content-Type': 'text/html' });
        return res.end('<p>' + 'x'.repeat(2 * 1024 * 1024));
      case '/headers':
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(req.headers));
      default:
        res.writeHead(404, { 'Content-Type': 'text/html' });
        return res.end('<h1>Not here</h1>');
    }
  });
  sitePort = await listen(site);

  const config = {
    host: '127.0.0.1', port: 0,
    allowedPorts: [80, 443, sitePort],
    hostAllowlist: [], hostDenylist: [],
    requestTimeoutMs: 5000, maxRedirects: 3,
    maxResponseBytes: 2 * 1024 * 1024, maxRewriteBytes: 1024 * 1024, maxConcurrentUpstream: 16,
    userAgent: 'PassageTest', rateLimitPerMinute: 0, trustProxy: false,
    basicAuthUser: '', basicAuthPass: '',
    addressExceptions: ['127.0.0.1'], // TEST ONLY
  };
  proxy = createServer(config);
  base = `http://127.0.0.1:${await listen(proxy)}`;
});

test.after(() => {
  proxy.close();
  site.close();
  proxy.closeAllConnections?.();
  site.closeAllConnections?.();
});

const siteUrl = (p) => `http://127.0.0.1:${sitePort}${p}`;

test('serves the UI with a strict CSP', async () => {
  const res = await fetch(`${base}/`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.match(await res.text(), /<title>Passage<\/title>/);
});

test('proxies and rewrites an HTML page, stripping cookies and the site CSP', async () => {
  const res = await fetch(P(siteUrl('/')), { headers: { cookie: 'mine=1' } });
  const body = await res.text();
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('set-cookie'), null);
  assert.match(res.headers.get('content-security-policy'), /^sandbox allow-scripts/);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.ok(body.includes(`href="/proxy?url=${encodeURIComponent(siteUrl('/next'))}"`));
  assert.ok(body.includes('window.__WP_CFG__'));
});

test('decompresses gzip HTML before rewriting', async () => {
  const body = await (await fetch(P(siteUrl('/gz')))).text();
  assert.ok(body.includes(encodeURIComponent(siteUrl('/x'))));
});

test('rewrites CSS and streams binary content', async () => {
  const css = await (await fetch(P(siteUrl('/style.css')))).text();
  assert.ok(css.includes(encodeURIComponent(siteUrl('/bg.png'))));
  const img = await fetch(P(siteUrl('/logo.png')));
  assert.equal(img.headers.get('content-type'), 'image/png');
  assert.equal((await img.arrayBuffer()).byteLength, 4);
});

test('follows safe redirects', async () => {
  const res = await fetch(P(siteUrl('/redirect')));
  assert.equal(res.status, 200);
  assert.ok((await res.text()).includes('<title>Home</title>'));
});

test('blocks redirects to internal addresses', async () => {
  const res = await fetch(P(siteUrl('/redirect-internal')));
  assert.equal(res.status, 403);
  assert.ok((await res.text()).includes('DESTINATION_BLOCKED'));
});

test('stops redirect loops', async () => {
  const res = await fetch(P(siteUrl('/redirect-loop')));
  assert.equal(res.status, 502);
  assert.ok((await res.text()).includes('TOO_MANY_REDIRECTS'));
});

test('blocks private destinations even with the test exception in place', async () => {
  for (const u of ['http://localhost/', 'http://10.0.0.1/', 'http://[::1]/', 'http://169.254.169.254/', 'http://127.0.0.2/']) {
    const res = await fetch(P(u));
    assert.equal(res.status, 403, u);
  }
});

test('rejects bad requests clearly', async () => {
  assert.equal((await fetch(`${base}/proxy`)).status, 400);
  assert.equal((await fetch(P('ftp://example.com/'))).status, 400);
  assert.equal((await fetch(P(siteUrl('/')), { method: 'POST', body: 'a=1' })).status, 405);
});

test('enforces the response size limits', async () => {
  assert.equal((await fetch(P(siteUrl('/big')))).status, 413); // declared length
  assert.equal((await fetch(P(siteUrl('/big-html')))).status, 413); // page to rewrite
  const streamed = await fetch(P(siteUrl('/big-stream')));
  await assert.rejects(streamed.arrayBuffer()); // connection cut once the cap is hit
});

test('does not forward identifying headers', async () => {
  const res = await fetch(P(siteUrl('/headers')), {
    headers: { cookie: 'a=b', authorization: 'Bearer x', 'x-forwarded-for': '1.2.3.4', referer: 'http://me/' },
  });
  const sent = await res.json();
  for (const h of ['cookie', 'authorization', 'x-forwarded-for', 'referer']) assert.equal(sent[h], undefined, h);
  assert.equal(sent['user-agent'], 'PassageTest');
});

test('passes upstream 404 pages through', async () => {
  const res = await fetch(P(siteUrl('/missing')));
  assert.equal(res.status, 404);
  assert.ok((await res.text()).includes('Not here'));
});
