import test from 'node:test';
import assert from 'node:assert/strict';
import { validateExternalUrl } from '../src/lib/externalUrl.ts';

test('validateExternalUrl accepts http and https URLs', () => {
  assert.equal(validateExternalUrl('http://127.0.0.1:8080'), 'http://127.0.0.1:8080/');
  assert.equal(validateExternalUrl('https://www.google.com'), 'https://www.google.com/');
  assert.equal(
    validateExternalUrl('https://example.com:8443/path?q=1#frag'),
    'https://example.com:8443/path?q=1#frag',
  );
  // Scheme/host case is normalized by the URL parser.
  assert.equal(validateExternalUrl('HTTPS://EXAMPLE.COM/Path'), 'https://example.com/Path');
});

test('validateExternalUrl rejects non-http(s) schemes from untrusted terminal output', () => {
  for (const bad of [
    'javascript:alert(1)',
    'file:///etc/passwd',
    'data:text/html,<script>alert(1)</script>',
    'mailto:someone@example.com',
    'ftp://example.com/file',
    'custom-app://open',
    '//example.com/protocol-relative',
  ]) {
    assert.throws(() => validateExternalUrl(bad), /http\(s\)|Invalid URL/, bad);
  }
});

test('validateExternalUrl rejects malformed input', () => {
  for (const bad of ['', '   ', 'not a url', 'http://', '://missing-scheme']) {
    assert.throws(() => validateExternalUrl(bad), /Invalid URL|http\(s\)/, JSON.stringify(bad));
  }
});
