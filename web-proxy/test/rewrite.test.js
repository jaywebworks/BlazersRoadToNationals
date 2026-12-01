'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { rewriteHtml, rewriteCss, proxify, decodeText } = require('../server/rewrite');

const P = (u) => '/proxy?url=' + encodeURIComponent(u);

test('proxify resolves relative URLs and keeps fragments outside', () => {
  assert.equal(proxify('/a/b?c=1', 'https://site.org/x/y'), P('https://site.org/a/b?c=1'));
  assert.equal(proxify('img.png', 'https://site.org/x/y'), P('https://site.org/x/img.png'));
  assert.equal(proxify('//cdn.site.org/s.js', 'https://site.org/'), P('https://cdn.site.org/s.js'));
  assert.equal(proxify('/doc#sec', 'https://site.org/'), P('https://site.org/doc') + '#sec');
  for (const keep of ['#top', 'mailto:a@b.c', 'data:image/png;base64,xx', 'javascript:void(0)', 'tel:123']) {
    assert.equal(proxify(keep, 'https://site.org/'), keep);
  }
});

test('rewriteHtml rewrites URL attributes, srcset, styles and forms', () => {
  const html = `<!doctype html><html><head><meta charset="windows-1252"><base href="https://site.org/sub/">
<link rel="stylesheet" href="main.css" integrity="sha384-x" crossorigin="anonymous">
<meta http-equiv="Content-Security-Policy" content="default-src 'self'">
<style>body{background:url('bg.png')}</style></head>
<body><a href="/page?a=1&amp;b=2" target="_blank">x</a>
<img src="i.png" srcset="i.png 1x, /i2.png 2x" style="background:url(s.png)">
<form action="/search" method="get"><input name="q"></form>
<script src="app.js"></script><script>var s = "<a href='/notouch'>";</script>
<!-- <img src="comment.png"> --></body></html>`;
  const out = rewriteHtml(html, 'https://site.org/index.html');

  assert.match(out, /^<!doctype html><html><head><meta charset="utf-8"><script>window.__WP_CFG__=/);
  assert.ok(out.includes(`href="${P('https://site.org/sub/main.css')}"`), 'link href');
  assert.ok(!out.includes('integrity'), 'SRI removed');
  assert.ok(!out.includes('crossorigin'), 'crossorigin removed');
  assert.ok(!out.includes('windows-1252'), 'old charset removed');
  assert.ok(!/<base/i.test(out), 'base removed');
  assert.ok(!out.includes("default-src 'self'"), 'meta CSP removed');
  assert.ok(out.includes(`url('${P('https://site.org/sub/bg.png')}')`), 'style element');
  assert.ok(out.includes(`href="${P('https://site.org/page?a=1&b=2')}" target="_self"`), 'anchor + target');
  assert.ok(out.includes(`src="${P('https://site.org/sub/i.png')}"`), 'img src');
  assert.ok(out.includes(`srcset="${P('https://site.org/sub/i.png')} 1x, ${P('https://site.org/i2.png')} 2x"`), 'srcset');
  assert.ok(out.includes(`style="background:url(${P('https://site.org/sub/s.png')})"`), 'inline style');
  assert.ok(out.includes(`action="${P('https://site.org/search')}"`), 'form action');
  assert.ok(out.includes(`src="${P('https://site.org/sub/app.js')}"`), 'script src');
  assert.ok(out.includes(`var s = "<a href='/notouch'>";`), 'script body untouched');
  assert.ok(out.includes('<!-- <img src="comment.png"> -->'), 'comments untouched');
});

test('rewriteHtml escapes the injected config safely', () => {
  const out = rewriteHtml('<p>x</p>', 'https://site.org/</script><script>alert(1)</script>');
  assert.ok(!out.includes('</script><script>alert(1)'));
});

test('rewriteCss handles url() and @import', () => {
  const css = `@import "theme.css"; a{background:url( "../img/a.png" )} b{src:url(data:font/woff2;base64,AA)}`;
  const out = rewriteCss(css, 'https://site.org/css/main.css');
  assert.ok(out.includes(`@import "${P('https://site.org/css/theme.css')}"`));
  assert.ok(out.includes(`url("${P('https://site.org/img/a.png')}")`));
  assert.ok(out.includes('url(data:font/woff2;base64,AA)'));
});

test('decodeText honours declared charsets', () => {
  const latin1 = Buffer.from([0x63, 0x61, 0x66, 0xe9]); // "café" in windows-1252
  assert.equal(decodeText(latin1, 'text/html; charset=windows-1252'), 'café');
  const meta = Buffer.concat([Buffer.from('<meta charset="iso-8859-1">'), latin1]);
  assert.ok(decodeText(meta, 'text/html').endsWith('café'));
});
