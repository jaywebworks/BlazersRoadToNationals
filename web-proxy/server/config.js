'use strict';
/**
 * Runtime configuration, read once from environment variables.
 * Every value has a safe default so `npm start` works with no setup.
 */

function int(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n < 0) throw new Error(`Invalid value for ${name}: ${raw}`);
  return n;
}

function list(name, fallback = []) {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  return raw.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
}

function loadConfig() {
  const config = {
    host: process.env.HOST || '127.0.0.1',
    port: int('PORT', 8080),

    // Upstream fetching
    allowedPorts: list('ALLOWED_PORTS', ['80', '443']).map(Number),
    hostAllowlist: list('HOST_ALLOWLIST'),
    hostDenylist: list('HOST_DENYLIST'),
    requestTimeoutMs: int('REQUEST_TIMEOUT_MS', 15000),
    maxRedirects: int('MAX_REDIRECTS', 5),
    maxResponseBytes: int('MAX_RESPONSE_BYTES', 50 * 1024 * 1024),
    maxRewriteBytes: int('MAX_REWRITE_BYTES', 8 * 1024 * 1024),
    maxConcurrentUpstream: int('MAX_CONCURRENT_UPSTREAM', 64),
    userAgent:
      process.env.UPSTREAM_USER_AGENT ||
      'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36',

    // Abuse protection
    rateLimitPerMinute: int('RATE_LIMIT_PER_MINUTE', 600),
    trustProxy: process.env.TRUST_PROXY === '1' || process.env.TRUST_PROXY === 'true',
    basicAuthUser: process.env.BASIC_AUTH_USER || '',
    basicAuthPass: process.env.BASIC_AUTH_PASS || '',

    /**
     * TEST-ONLY escape hatch: exact IP addresses that bypass the private-address
     * block. Deliberately NOT readable from the environment; only the automated
     * test suite sets it programmatically to talk to a local fake website.
     */
    addressExceptions: [],
  };

  if (config.allowedPorts.some((p) => !Number.isInteger(p) || p < 1 || p > 65535)) {
    throw new Error('ALLOWED_PORTS must be a comma-separated list of port numbers');
  }
  if (Boolean(config.basicAuthUser) !== Boolean(config.basicAuthPass)) {
    throw new Error('Set both BASIC_AUTH_USER and BASIC_AUTH_PASS, or neither');
  }
  return config;
}

module.exports = { loadConfig };
