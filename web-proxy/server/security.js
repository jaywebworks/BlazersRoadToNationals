'use strict';
/**
 * SSRF protection.
 *
 * Three layers stop the proxy from being used to reach anything that is not a
 * public website:
 *
 *   1. validateTargetUrl() — rejects bad schemes, embedded credentials,
 *      non-allowed ports, internal-looking hostnames and private IP literals
 *      before any network activity happens.
 *   2. createSafeLookup()  — a DNS lookup used for every outgoing connection.
 *      It resolves the hostname and refuses if ANY returned address is private.
 *      Because the socket connects to exactly the address we checked, DNS
 *      rebinding (resolve public, then connect private) is not possible.
 *   3. Redirects are followed manually and every hop goes through 1 and 2 again.
 */

const dns = require('node:dns');
const net = require('node:net');

class ProxyError extends Error {
  /**
   * @param {number} status  HTTP status to return to the client
   * @param {string} code    short machine-readable code
   * @param {string} title   short human-readable title
   * @param {string} detail  longer explanation shown to the user
   */
  constructor(status, code, title, detail) {
    super(detail || title);
    this.status = status;
    this.code = code;
    this.title = title;
    this.detail = detail || '';
  }
}

// ---------------------------------------------------------------------------
// IP address classification
// ---------------------------------------------------------------------------

/** IPv4 ranges that are never public internet destinations. [network, prefix] */
const BLOCKED_V4 = [
  ['0.0.0.0', 8], // "this network"
  ['10.0.0.0', 8], // private
  ['100.64.0.0', 10], // carrier-grade NAT
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local, incl. cloud metadata 169.254.169.254
  ['172.16.0.0', 12], // private
  ['192.0.0.0', 24], // IETF protocol assignments
  ['192.0.2.0', 24], // documentation
  ['192.88.99.0', 24], // 6to4 relay anycast
  ['192.168.0.0', 16], // private
  ['198.18.0.0', 15], // benchmarking
  ['198.51.100.0', 24], // documentation
  ['203.0.113.0', 24], // documentation
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved + broadcast
].map(([addr, bits]) => [ipv4ToInt(addr), bits]);

/** IPv6 ranges that are never public destinations. [network, prefix] */
const BLOCKED_V6 = [
  ['::', 96], // unspecified, loopback, deprecated IPv4-compatible
  ['64:ff9b::', 96], // NAT64 (could reach internal IPv4)
  ['64:ff9b:1::', 48], // local-use NAT64
  ['100::', 64], // discard-only
  ['2001::', 23], // IETF protocol assignments (Teredo, ORCHID, ...)
  ['2001:db8::', 32], // documentation
  ['2002::', 16], // 6to4 (embeds arbitrary IPv4)
  ['3fff::', 20], // documentation
  ['5f00::', 16], // segment routing
  ['fc00::', 7], // unique local (private)
  ['fe80::', 10], // link-local
  ['fec0::', 10], // site-local (deprecated)
  ['ff00::', 8], // multicast
].map(([addr, bits]) => [ipv6ToBigInt(addr), bits]);

function ipv4ToInt(addr) {
  const parts = addr.split('.');
  if (parts.length !== 4) return null;
  let n = 0;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const v = Number(p);
    if (v > 255) return null;
    n = n * 256 + v;
  }
  return n;
}

/** Expand any textual IPv6 address (incl. "::" and embedded IPv4) to 8 numbers. */
function ipv6Groups(addr) {
  let a = addr.toLowerCase();
  const zone = a.indexOf('%');
  if (zone !== -1) a = a.slice(0, zone);

  // Convert a trailing dotted IPv4 part ("::ffff:1.2.3.4") into two hex groups.
  const lastColon = a.lastIndexOf(':');
  const tail = a.slice(lastColon + 1);
  if (tail.includes('.')) {
    const v4 = ipv4ToInt(tail);
    if (v4 === null) return null;
    a = `${a.slice(0, lastColon + 1)}${(v4 >>> 16).toString(16)}:${(v4 & 0xffff).toString(16)}`;
  }

  const halves = a.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const rest = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  let groups;
  if (halves.length === 2) {
    const fill = 8 - head.length - rest.length;
    if (fill < 1) return null;
    groups = [...head, ...new Array(fill).fill('0'), ...rest];
  } else {
    groups = head;
  }
  if (groups.length !== 8 || groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return null;
  return groups.map((g) => Number.parseInt(g, 16));
}

function ipv6ToBigInt(addr) {
  const groups = ipv6Groups(addr);
  if (!groups) return null;
  return groups.reduce((acc, g) => (acc << 16n) | BigInt(g), 0n);
}

function inV4Range(n, [net, bits]) {
  if (bits === 0) return true;
  const shift = 32 - bits;
  return Math.floor(n / 2 ** shift) === Math.floor(net / 2 ** shift);
}

function inV6Range(n, [net, bits]) {
  const shift = BigInt(128 - bits);
  return n >> shift === net >> shift;
}

/**
 * True if the address must not be connected to. Unknown/unparseable input is
 * treated as blocked (fail closed).
 * @param {string} address
 */
function isBlockedIp(address) {
  if (typeof address !== 'string') return true;
  const addr = address.replace(/^\[|\]$/g, '');

  if (net.isIPv4(addr)) {
    const n = ipv4ToInt(addr);
    return n === null || BLOCKED_V4.some((r) => inV4Range(n, r));
  }

  if (net.isIPv6(addr)) {
    const groups = ipv6Groups(addr);
    if (!groups) return true;
    // IPv4-mapped (::ffff:a.b.c.d) and IPv4-translated (::ffff:0:a.b.c.d):
    // judge by the embedded IPv4 address.
    const zeros = (from, to) => groups.slice(from, to).every((g) => g === 0);
    if (zeros(0, 5) && groups[5] === 0xffff) {
      return isBlockedIp(`${groups[6] >> 8}.${groups[6] & 255}.${groups[7] >> 8}.${groups[7] & 255}`);
    }
    if (zeros(0, 4) && groups[4] === 0xffff && groups[5] === 0) return true;
    const n = groups.reduce((acc, g) => (acc << 16n) | BigInt(g), 0n);
    return BLOCKED_V6.some((r) => inV6Range(n, r));
  }

  return true;
}

// ---------------------------------------------------------------------------
// Hostname / URL validation
// ---------------------------------------------------------------------------

/** Hostname suffixes that only ever point at internal infrastructure. */
const BLOCKED_SUFFIXES = [
  'localhost',
  'local',
  'localdomain',
  'internal',
  'intranet',
  'lan',
  'home',
  'corp',
  'private',
  'home.arpa',
  'in-addr.arpa',
  'ip6.arpa',
  'onion',
  'test',
  'invalid',
  'example', // (example.com is fine; the bare .example TLD is reserved)
];

function matchesDomain(hostname, domain) {
  return hostname === domain || hostname.endsWith(`.${domain}`);
}

/**
 * Build the security helpers bound to a configuration.
 * @param {ReturnType<import('./config').loadConfig>} config
 */
function createSecurity(config) {
  const exceptions = new Set(config.addressExceptions || []);
  const addressAllowed = (address) => exceptions.has(address) || !isBlockedIp(address);

  /**
   * Parse and validate a user-supplied URL. Throws ProxyError when refused.
   * @param {string} input
   * @returns {URL}
   */
  function validateTargetUrl(input) {
    if (typeof input !== 'string' || input.trim() === '') {
      throw new ProxyError(400, 'MISSING_URL', 'No address given', 'Enter a website address to visit.');
    }
    if (input.length > 8192) {
      throw new ProxyError(414, 'URL_TOO_LONG', 'Address too long', 'That address is longer than 8 KB.');
    }

    let url;
    try {
      url = new URL(input.trim());
    } catch {
      throw new ProxyError(400, 'INVALID_URL', 'Invalid address', 'That does not look like a valid web address.');
    }

    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new ProxyError(400, 'BAD_SCHEME', 'Unsupported address type', 'Only http:// and https:// websites can be opened.');
    }
    if (url.username || url.password) {
      throw new ProxyError(400, 'CREDENTIALS_IN_URL', 'Credentials not allowed',
        'Addresses containing a username or password are refused so no credentials pass through the proxy.');
    }

    const port = url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80;
    if (!config.allowedPorts.includes(port)) {
      throw new ProxyError(403, 'PORT_BLOCKED', 'Port not allowed',
        `Connections to port ${port} are blocked. Allowed ports: ${config.allowedPorts.join(', ')}.`);
    }

    // WHATWG URL already normalises tricks like http://2130706433/ or
    // http://0x7f.1/ into dotted IPv4 and lower-cases the hostname.
    const hostname = url.hostname.replace(/\.$/, '');
    const bare = hostname.replace(/^\[|\]$/g, '');

    if (net.isIP(bare)) {
      if (!addressAllowed(bare)) throw blockedError();
    } else {
      if (!hostname.includes('.') || BLOCKED_SUFFIXES.some((s) => matchesDomain(hostname, s))) {
        // Single-label names ("intranet", "router") resolve via local search domains.
        throw blockedError();
      }
      if (config.hostDenylist.some((d) => matchesDomain(hostname, d))) {
        throw new ProxyError(403, 'HOST_DENIED', 'Site blocked', 'This website is blocked by the proxy administrator.');
      }
      if (config.hostAllowlist.length && !config.hostAllowlist.some((d) => matchesDomain(hostname, d))) {
        throw new ProxyError(403, 'HOST_NOT_ALLOWED', 'Site not allowed', 'This proxy is restricted to an approved list of websites.');
      }
    }

    url.hash = '';
    return url;
  }

  /**
   * Drop-in replacement for dns.lookup, passed to http(s).request({ lookup }).
   * Node connects to exactly the address returned here, so validating it
   * closes the DNS-rebinding window.
   */
  function safeLookup(hostname, options, callback) {
    if (typeof options === 'function') {
      callback = options;
      options = {};
    } else if (typeof options === 'number') {
      options = { family: options };
    }
    options = options || {};

    dns.lookup(hostname, { all: true, family: options.family || 0, hints: options.hints }, (err, addresses) => {
      if (err) return callback(err);
      if (!addresses || addresses.length === 0) {
        const e = new Error(`No addresses for ${hostname}`);
        e.code = 'ENOTFOUND';
        return callback(e);
      }
      // Refuse if ANY record is private: an attacker-controlled domain could
      // otherwise mix public and private records.
      if (addresses.some((a) => !addressAllowed(a.address))) {
        const e = new Error('Destination resolves to a private or reserved address');
        e.code = 'EBLOCKEDADDRESS';
        return callback(e);
      }
      if (options.all) return callback(null, addresses);
      return callback(null, addresses[0].address, addresses[0].family);
    });
  }

  return { validateTargetUrl, safeLookup, addressAllowed };
}

function blockedError() {
  return new ProxyError(403, 'DESTINATION_BLOCKED', 'Destination blocked',
    'For security, this proxy cannot open localhost, private-network, link-local or other internal addresses.');
}

module.exports = { createSecurity, isBlockedIp, ProxyError, blockedError };
