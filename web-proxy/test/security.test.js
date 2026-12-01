'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createSecurity, isBlockedIp } = require('../server/security');

const config = { allowedPorts: [80, 443], hostAllowlist: [], hostDenylist: ['blocked.example.org'], addressExceptions: [] };
const { validateTargetUrl, safeLookup } = createSecurity(config);

test('private, loopback, link-local and reserved IPs are blocked', () => {
  for (const ip of [
    '127.0.0.1', '127.255.255.254', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1',
    '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1', '255.255.255.255', '198.18.0.1',
    '::1', '::', 'fe80::1', 'fc00::1', 'fd12:3456::1', 'ff02::1', '::ffff:127.0.0.1',
    '::ffff:7f00:1', '::ffff:192.168.0.1', '64:ff9b::a00:1', '2002:7f00:1::', '2001:db8::1',
    '::127.0.0.1', 'not-an-ip',
  ]) {
    assert.equal(isBlockedIp(ip), true, `${ip} should be blocked`);
  }
});

test('public IPs are allowed', () => {
  for (const ip of ['93.184.215.14', '1.1.1.1', '8.8.8.8', '172.32.0.1', '2606:4700:4700::1111', '::ffff:1.1.1.1']) {
    assert.equal(isBlockedIp(ip), false, `${ip} should be allowed`);
  }
});

test('validateTargetUrl accepts normal public URLs', () => {
  assert.equal(validateTargetUrl('https://example.com/a?b=c#frag').href, 'https://example.com/a?b=c');
  assert.equal(validateTargetUrl('http://en.wikipedia.org').hostname, 'en.wikipedia.org');
});

test('validateTargetUrl rejects SSRF tricks', () => {
  const bad = {
    'http://localhost/': 'DESTINATION_BLOCKED',
    'http://LOCALHOST./': 'DESTINATION_BLOCKED',
    'http://foo.localhost/': 'DESTINATION_BLOCKED',
    'http://127.0.0.1/': 'DESTINATION_BLOCKED',
    'http://2130706433/': 'DESTINATION_BLOCKED', // decimal 127.0.0.1
    'http://0x7f.1/': 'DESTINATION_BLOCKED', // hex shorthand
    'http://017700000001/': 'DESTINATION_BLOCKED', // octal
    'http://[::1]/': 'DESTINATION_BLOCKED',
    'http://[::ffff:127.0.0.1]/': 'DESTINATION_BLOCKED',
    'http://169.254.169.254/latest/meta-data/': 'DESTINATION_BLOCKED',
    'http://metadata.google.internal/': 'DESTINATION_BLOCKED',
    'http://router/': 'DESTINATION_BLOCKED', // single-label intranet name
    'http://nas.local/': 'DESTINATION_BLOCKED',
    'http://printer.home.arpa/': 'DESTINATION_BLOCKED',
    'http://192.168.1.1/': 'DESTINATION_BLOCKED',
    'https://example.com:22/': 'PORT_BLOCKED',
    'http://example.com:8080/': 'PORT_BLOCKED',
    'https://user:pass@example.com/': 'CREDENTIALS_IN_URL',
    'ftp://example.com/': 'BAD_SCHEME',
    'file:///etc/passwd': 'BAD_SCHEME',
    'gopher://example.com/': 'BAD_SCHEME',
    'javascript:alert(1)': 'BAD_SCHEME',
    'https://blocked.example.org/': 'HOST_DENIED',
    'not a url': 'INVALID_URL',
    '': 'MISSING_URL',
  };
  for (const [url, code] of Object.entries(bad)) {
    assert.throws(() => validateTargetUrl(url), (e) => e.code === code, `${url} should fail with ${code}`);
  }
});

test('allowlist restricts destinations', () => {
  const s = createSecurity({ ...config, hostAllowlist: ['wikipedia.org'] });
  assert.ok(s.validateTargetUrl('https://en.wikipedia.org/'));
  assert.throws(() => s.validateTargetUrl('https://example.com/'), (e) => e.code === 'HOST_NOT_ALLOWED');
});

test('safeLookup refuses names that resolve to private addresses (DNS check at connect time)', async () => {
  // "localhost" resolves via /etc/hosts, so this works offline.
  const err = await new Promise((resolve) => safeLookup('localhost', {}, (e) => resolve(e)));
  assert.equal(err && err.code, 'EBLOCKEDADDRESS');
  const errAll = await new Promise((resolve) => safeLookup('localhost', { all: true }, (e) => resolve(e)));
  assert.equal(errAll && errAll.code, 'EBLOCKEDADDRESS');
});
