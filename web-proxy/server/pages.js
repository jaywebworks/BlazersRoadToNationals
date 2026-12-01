'use strict';
/**
 * Server-rendered error page shown inside the viewer when a page can't load.
 * It also tells the Passage UI about the error so the UI can show its own
 * error panel with Retry / Home buttons.
 */

const { scriptJson } = require('./rewrite');

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

/**
 * @param {import('./security').ProxyError} err
 * @param {string} [requestedUrl]
 */
function renderErrorPage(err, requestedUrl) {
  const info = {
    status: err.status,
    code: err.code,
    title: err.title,
    detail: err.detail,
    url: requestedUrl || '',
  };
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(err.title)}</title>
<style>
  :root{color-scheme:light dark;--bg:#0e0f13;--fg:#e8e9ee;--muted:#9a9cab;--card:#171920;--line:#262833;--accent:#f87171}
  @media (prefers-color-scheme:light){:root{--bg:#f6f7f9;--fg:#15161b;--muted:#5d6070;--card:#fff;--line:#e3e5ea;--accent:#dc2626}}
  body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--fg);font:15px/1.55 system-ui,-apple-system,"Segoe UI",sans-serif}
  .card{max-width:460px;margin:24px;padding:32px;background:var(--card);border:1px solid var(--line);border-radius:16px}
  h1{font-size:20px;margin:0 0 8px} p{margin:0 0 16px;color:var(--muted)}
  code{font:12px ui-monospace,monospace;color:var(--accent)} .url{word-break:break-all;font-size:13px}
</style></head>
<body><div class="card">
  <h1>${escapeHtml(err.title)}</h1>
  <p>${escapeHtml(err.detail)}</p>
  ${requestedUrl ? `<p class="url">${escapeHtml(requestedUrl)}</p>` : ''}
  <code>${escapeHtml(err.code)} · ${err.status}</code>
</div>
<script>(function(){var e=${scriptJson(info)};try{if(parent!==window&&parent===top)parent.postMessage({__passage:1,type:'navigated',kind:'load',url:e.url,title:e.title,error:e},location.origin)}catch(x){}})();</script>
</body></html>`;
}

module.exports = { renderErrorPage, escapeHtml };
