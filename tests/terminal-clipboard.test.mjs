import test from 'node:test';
import assert from 'node:assert/strict';
import {
  OSC52_MAX_BASE64_BYTES,
  Osc52Deduplicator,
  formatDa1Response,
  parseOsc52Clipboard,
} from '../src/lib/terminalClipboard.ts';

const toB64 = (s) => Buffer.from(s, 'utf8').toString('base64');

test('parseOsc52Clipboard decodes standard clipboard writes with UTF-8, multiline, and emojis', () => {
  const sample = 'const greeting = "Hello 世界 🚀 — café";\nconsole.log(greeting);\n';
  const res = parseOsc52Clipboard(`c;${toB64(sample)}`);
  assert.deepEqual(res, { kind: 'write', targets: 'c', text: sample });
});

test('parseOsc52Clipboard supports empty target, primary, select, cut buffers, and combined targets', () => {
  for (const target of ['', 'c', 'p', 's', 'q', '0', '7', 'cp', 'pc', 's0']) {
    const res = parseOsc52Clipboard(`${target};${toB64('copied')}`);
    assert.deepEqual(res, { kind: 'write', targets: target, text: 'copied' });
  }
});

test('parseOsc52Clipboard handles line-wrapped base64, URL-safe base64, and unpadded base64', () => {
  const sample = 'a?>b?>c?>d?>>hello world from remote TUI';
  const standard = toB64(sample);
  // Wrap at 12 chars with CRLF and spaces
  const wrapped = standard.replace(/(.{12})/g, '$1\r\n ');
  assert.deepEqual(parseOsc52Clipboard(`c;${wrapped}`), {
    kind: 'write',
    targets: 'c',
    text: sample,
  });

  // URL-safe without trailing '=' padding
  const urlSafeNoPad = standard.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  assert.deepEqual(parseOsc52Clipboard(`c;${urlSafeNoPad}`), {
    kind: 'write',
    targets: 'c',
    text: sample,
  });
});

test('parseOsc52Clipboard blocks clipboard read queries (?) for security', () => {
  assert.deepEqual(parseOsc52Clipboard('c;?'), { kind: 'query', targets: 'c' });
  assert.deepEqual(parseOsc52Clipboard('; ? '), { kind: 'query', targets: '' });
  assert.deepEqual(parseOsc52Clipboard('pc;?'), { kind: 'query', targets: 'pc' });
});

test('parseOsc52Clipboard classifies empty payloads as clear instead of write', () => {
  assert.deepEqual(parseOsc52Clipboard('c;'), { kind: 'clear', targets: 'c' });
  assert.deepEqual(parseOsc52Clipboard(';   \n'), { kind: 'clear', targets: '' });
});

test('parseOsc52Clipboard rejects malformed targets, missing separators, bad base64, and oversized payloads', () => {
  assert.deepEqual(parseOsc52Clipboard('no-semicolon'), { kind: 'invalid' });
  assert.deepEqual(parseOsc52Clipboard('x;SGVsbG8='), { kind: 'invalid' });
  assert.deepEqual(parseOsc52Clipboard('c;not!valid*b64'), { kind: 'invalid' });
  assert.deepEqual(parseOsc52Clipboard('c;A'), { kind: 'invalid' }); // length % 4 === 1
  assert.deepEqual(parseOsc52Clipboard('c;===A'), { kind: 'invalid' });

  const tooBig = 'A'.repeat(OSC52_MAX_BASE64_BYTES + 4);
  assert.deepEqual(parseOsc52Clipboard(`c;${tooBig}`), { kind: 'invalid' });
});

test('formatDa1Response advertises OSC 52 (52) alongside SIXEL (4) when available', () => {
  assert.equal(formatDa1Response(true), '\x1b[?62;4;9;22;52c');
  assert.equal(formatDa1Response(false), '\x1b[?62;9;22;52c');
});

test('Osc52Deduplicator suppresses duplicate c/p writes within the dedup window and allows later copies', () => {
  const dedup = new Osc52Deduplicator(250);
  assert.equal(dedup.shouldAccept('hello', 1000), true);
  assert.equal(dedup.shouldAccept('hello', 1050), false);
  assert.equal(dedup.shouldAccept('hello', 1250), false);
  assert.equal(dedup.shouldAccept('hello', 1251), true);
  assert.equal(dedup.shouldAccept('different', 1260), true);
  dedup.reset();
  assert.equal(dedup.shouldAccept('different', 1265), true);
});
