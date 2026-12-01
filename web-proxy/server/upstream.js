'use strict';
/**
 * Fetching from the real website.
 *
 * - Every connection uses the SSRF-safe DNS lookup.
 * - Redirects are followed manually so each hop is re-validated.
 * - Nothing identifying the user is forwarded: no cookies, no Authorization,
 *   no Referer, no X-Forwarded-For.
 */

const http = require('node:http');
const https = require('node:https');
const zlib = require('node:zlib');
const { Transform } = require('node:stream');
const { ProxyError, blockedError } = require('./security');

// Dedicated agents so global proxy settings (e.g. NODE_USE_ENV_PROXY) never
// route upstream traffic somewhere unexpected.
const agents = {
  'http:': new http.Agent({ keepAlive: true, maxSockets: 32 }),
  'https:': new https.Agent({ keepAlive: true, maxSockets: 32 }),
};

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/** Request headers copied from the browser. Everything else is dropped. */
const FORWARDED_REQUEST_HEADERS = ['accept', 'accept-language', 'range', 'if-range'];

/**
 * Translate low-level network errors into friendly ProxyErrors.
 * @param {any} err
 */
function toProxyError(err) {
  if (err instanceof ProxyError) return err;
  const code = err && err.code;
  if (code === 'EBLOCKEDADDRESS') return blockedError();
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN' || code === 'ENODATA') {
    return new ProxyError(502, 'DNS_FAILED', "Couldn't find that site", 'The domain name could not be resolved. Check the spelling and try again.');
  }
  if (code === 'ECONNREFUSED') {
    return new ProxyError(502, 'CONNECTION_REFUSED', 'Connection refused', 'The website refused the connection.');
  }
  if (code === 'ECONNRESET' || code === 'EPIPE') {
    return new ProxyError(502, 'CONNECTION_RESET', 'Connection was reset', 'The connection to the website was interrupted.');
  }
  if (code === 'ETIMEDOUT' || code === 'UPSTREAM_TIMEOUT') {
    return new ProxyError(504, 'TIMEOUT', 'The site took too long', 'The website did not respond in time.');
  }
  if (code === 'EHOSTUNREACH' || code === 'ENETUNREACH') {
    return new ProxyError(502, 'UNREACHABLE', 'Site unreachable', 'There is no network route to that website.');
  }
  if (typeof code === 'string' && (/CERT|SSL|TLS/.test(code) || code === 'DEPTH_ZERO_SELF_SIGNED_CERT' || code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE')) {
    return new ProxyError(502, 'TLS_ERROR', 'Secure connection failed',
      "The website's security certificate is invalid or untrusted, so the connection was not made.");
  }
  if (code === 'HPE_HEADER_OVERFLOW' || (typeof code === 'string' && code.startsWith('HPE_'))) {
    return new ProxyError(502, 'BAD_RESPONSE', 'Invalid response', 'The website sent a malformed response.');
  }
  return new ProxyError(502, 'UPSTREAM_ERROR', 'Could not load the page', 'Something went wrong while contacting the website.');
}

/**
 * One HTTP request, resolving when response headers arrive.
 * @returns {Promise<import('node:http').IncomingMessage>}
 */
function requestOnce(url, { method, headers, safeLookup, timeoutMs, signal }) {
  return new Promise((resolve, reject) => {
    const mod = url.protocol === 'https:' ? https : http;
    const req = mod.request(url, {
      method,
      headers,
      agent: agents[url.protocol],
      lookup: safeLookup,
      timeout: timeoutMs, // socket idle timeout (also covers slow bodies)
      maxHeaderSize: 64 * 1024,
    });

    // Hard deadline for receiving response headers.
    const deadline = setTimeout(() => {
      const e = new Error('Upstream timeout');
      e.code = 'UPSTREAM_TIMEOUT';
      req.destroy(e);
    }, timeoutMs);

    const onAbort = () => req.destroy(Object.assign(new Error('Client aborted'), { code: 'ECONNRESET' }));
    if (signal) {
      if (signal.aborted) return onAbort();
      signal.addEventListener('abort', onAbort, { once: true });
    }

    req.on('timeout', () => req.destroy(Object.assign(new Error('Socket timeout'), { code: 'UPSTREAM_TIMEOUT' })));
    req.on('error', (err) => {
      clearTimeout(deadline);
      reject(toProxyError(err));
    });
    req.on('response', (res) => {
      clearTimeout(deadline);
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve(res);
    });
    req.end();
  });
}

/**
 * Fetch a URL, following redirects safely.
 *
 * @param {URL} startUrl                already validated
 * @param {object} opts
 * @param {'GET'|'HEAD'} opts.method
 * @param {import('node:http').IncomingHttpHeaders} opts.clientHeaders
 * @param {ReturnType<import('./security').createSecurity>} opts.security
 * @param {object} opts.config
 * @param {AbortSignal} [opts.signal]
 * @returns {Promise<{ response: import('node:http').IncomingMessage, url: URL }>}
 */
async function fetchUpstream(startUrl, { method, clientHeaders, security, config, signal }) {
  const headers = {
    'user-agent': config.userAgent,
    accept: '*/*',
    'accept-language': 'en-US,en;q=0.9',
    'accept-encoding': 'gzip, deflate, br',
  };
  for (const name of FORWARDED_REQUEST_HEADERS) {
    const v = clientHeaders[name];
    if (typeof v === 'string' && v.length < 1024) headers[name] = v;
  }

  let url = startUrl;
  for (let hop = 0; ; hop++) {
    const response = await requestOnce(url, {
      method,
      headers,
      safeLookup: security.safeLookup,
      timeoutMs: config.requestTimeoutMs,
      signal,
    });

    const location = response.headers.location;
    if (!REDIRECT_STATUSES.has(response.statusCode) || !location) {
      return { response, url };
    }

    response.resume(); // discard redirect body
    if (hop >= config.maxRedirects) {
      throw new ProxyError(502, 'TOO_MANY_REDIRECTS', 'Too many redirects', 'The website redirected too many times.');
    }
    let next;
    try {
      next = new URL(location, url).href;
    } catch {
      throw new ProxyError(502, 'BAD_REDIRECT', 'Invalid redirect', 'The website redirected to an invalid address.');
    }
    // Re-validate: a public site must not be able to bounce us to 127.0.0.1.
    url = security.validateTargetUrl(next);
    delete headers.range;
    delete headers['if-range'];
  }
}

/** Transform stream that errors once more than `limit` bytes pass through. */
function byteLimiter(limit) {
  let seen = 0;
  return new Transform({
    transform(chunk, _enc, cb) {
      seen += chunk.length;
      if (seen > limit) {
        return cb(new ProxyError(413, 'TOO_LARGE', 'Page too large', 'The response is larger than this proxy allows.'));
      }
      cb(null, chunk);
    },
  });
}

/** Return a decoder stream for a Content-Encoding, or null for identity/unknown. */
function decoderFor(encoding) {
  switch ((encoding || '').trim().toLowerCase()) {
    case 'gzip':
    case 'x-gzip':
      return zlib.createGunzip();
    case 'br':
      return zlib.createBrotliDecompress();
    case 'deflate':
      return zlib.createInflate();
    default:
      return null;
  }
}

/**
 * Read an entire (possibly compressed) response body into memory, capping the
 * DECOMPRESSED size to defeat compression bombs.
 * @returns {Promise<Buffer>}
 */
function readBody(response, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let source = response;
    const decoder = decoderFor(response.headers['content-encoding']);
    if (decoder) {
      source = response.pipe(decoder);
      response.on('error', (e) => decoder.destroy(e));
    }
    const limiter = byteLimiter(limit);
    source.on('error', (e) => reject(toProxyError(e)));
    limiter.on('error', (e) => {
      response.destroy();
      reject(toProxyError(e));
    });
    limiter.on('data', (c) => chunks.push(c));
    limiter.on('end', () => resolve(Buffer.concat(chunks)));
    source.pipe(limiter);
  });
}

module.exports = { fetchUpstream, readBody, byteLimiter, toProxyError };
