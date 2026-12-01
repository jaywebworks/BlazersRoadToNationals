'use strict';
/**
 * Minimal fixed-window rate limiter, kept in memory. Only a counter per client
 * IP is stored — never URLs — and entries expire every minute.
 */
function createRateLimiter(limitPerMinute) {
  const windows = new Map();
  const timer = setInterval(() => windows.clear(), 60_000);
  timer.unref();

  /** @returns {boolean} true if the request is allowed */
  return function allow(ip) {
    if (!limitPerMinute) return true;
    const count = (windows.get(ip) || 0) + 1;
    windows.set(ip, count);
    return count <= limitPerMinute;
  };
}

module.exports = { createRateLimiter };
