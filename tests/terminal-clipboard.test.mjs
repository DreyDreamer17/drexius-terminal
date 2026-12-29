import test from 'node:test';
import assert from 'node:assert/strict';
import {
  OSC52_MAX_BASE64_BYTES,
  Osc52Deduplicator,
  formatDa1Response,
  installWrappedLineFeedGuard,
  normalizePasteLineEndings,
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

test('normalizePasteLineEndings converts CRLF and LF to CR while preserving intentional blank lines', () => {
  assert.equal(normalizePasteLineEndings('echo one\necho two'), 'echo one\recho two');
  assert.equal(normalizePasteLineEndings('echo one\r\necho two'), 'echo one\recho two');
  assert.equal(normalizePasteLineEndings('a\r\n\r\nb'), 'a\r\rb');
  assert.equal(normalizePasteLineEndings('already\rcr'), 'already\rcr');
  assert.equal(normalizePasteLineEndings('single line'), 'single line');
});

function createMockLine(text, { isWrapped = false, firstCellWidth = 1 } = {}) {
  return {
    isWrapped,
    getTrimmedLength: () => text.length,
    getWidth: (index) => (index === 0 ? firstCellWidth : 1),
    translateToString: () => text,
  };
}

function createMockTerminal({ cols = 80, rows = 24, lines = [], y = 0, ybase = 0, scrollTop = 0, scrollBottom = rows - 1, alternate = false } = {}) {
  const normalBuf = {
    y,
    ybase,
    scrollTop,
    scrollBottom,
    lines: {
      get: (index) => lines[index],
    },
  };
  const altBuf = {
    y,
    ybase: 0,
    scrollTop,
    scrollBottom,
    lines: {
      get: (index) => lines[index],
    },
  };
  const activeBuf = alternate ? altBuf : normalBuf;
  const inputHandler = {
    lineFeed() {
      activeBuf.y += 1;
      if (activeBuf.y === activeBuf.scrollBottom + 1) {
        activeBuf.y -= 1;
        lines.push(createMockLine('', { isWrapped: false }));
        activeBuf.ybase += 1;
      } else if (activeBuf.y >= rows) {
        activeBuf.y = rows - 1;
      } else {
        const dest = activeBuf.lines.get(activeBuf.ybase + activeBuf.y);
        if (dest) dest.isWrapped = false;
      }
      return true;
    },
  };
  return {
    _core: {
      _inputHandler: inputHandler,
      _bufferService: {
        cols,
        rows,
        buffer: activeBuf,
        buffers: { normal: normalBuf, alt: altBuf },
      },
    },
    activeBuf,
    inputHandler,
  };
}

test('installWrappedLineFeedGuard preserves isWrapped when stepping down onto a wrapped continuation row', () => {
  const lines = [
    createMockLine('A'.repeat(80), { isWrapped: false }),
    createMockLine(' --no-plot --dual-shield-full-parity', { isWrapped: true }),
  ];
  const term = createMockTerminal({ cols: 80, rows: 10, lines, y: 0 });
  const dispose = installWrappedLineFeedGuard(term);

  term.inputHandler.lineFeed();
  assert.equal(term.activeBuf.y, 1);
  assert.equal(lines[1].isWrapped, true);

  // After disposing, original xterm lineFeed behavior (clearing isWrapped) is restored.
  dispose();
  term.activeBuf.y = 0;
  term.inputHandler.lineFeed();
  assert.equal(lines[1].isWrapped, false);
});

test('installWrappedLineFeedGuard preserves isWrapped when a wide glyph wrapped from cols - 1', () => {
  const lines = [
    createMockLine('A'.repeat(79), { isWrapped: false }),
    createMockLine('世rest', { isWrapped: true, firstCellWidth: 2 }),
  ];
  const term = createMockTerminal({ cols: 80, rows: 10, lines, y: 0 });
  installWrappedLineFeedGuard(term);

  term.inputHandler.lineFeed();
  assert.equal(lines[1].isWrapped, true);
});

test('installWrappedLineFeedGuard never sets isWrapped on non-wrapped rows after exact-width output', () => {
  const lines = [
    createMockLine('A'.repeat(80), { isWrapped: false }),
    createMockLine('next independent output line', { isWrapped: false }),
  ];
  const term = createMockTerminal({ cols: 80, rows: 10, lines, y: 0 });
  installWrappedLineFeedGuard(term);

  term.inputHandler.lineFeed();
  assert.equal(lines[1].isWrapped, false);
});

test('installWrappedLineFeedGuard ignores whitespace-only wrapped rows (Readline dummy xenl wrap space)', () => {
  const lines = [
    createMockLine('A'.repeat(80), { isWrapped: false }),
    createMockLine(' ', { isWrapped: true }),
  ];
  const term = createMockTerminal({ cols: 80, rows: 10, lines, y: 0 });
  installWrappedLineFeedGuard(term);

  term.inputHandler.lineFeed();
  assert.equal(lines[1].isWrapped, false);
});

test('installWrappedLineFeedGuard clears isWrapped when preceding row is no longer full', () => {
  const lines = [
    createMockLine('short', { isWrapped: false }),
    createMockLine('stale continuation', { isWrapped: true }),
  ];
  const term = createMockTerminal({ cols: 80, rows: 10, lines, y: 0 });
  installWrappedLineFeedGuard(term);

  term.inputHandler.lineFeed();
  assert.equal(lines[1].isWrapped, false);
});

test('installWrappedLineFeedGuard does not run in alternate screen or when scrolling at scrollBottom', () => {
  const altLines = [
    createMockLine('A'.repeat(80), { isWrapped: false }),
    createMockLine('alt continuation', { isWrapped: true }),
  ];
  const altTerm = createMockTerminal({ cols: 80, rows: 10, lines: altLines, y: 0, alternate: true });
  installWrappedLineFeedGuard(altTerm);
  altTerm.inputHandler.lineFeed();
  assert.equal(altLines[1].isWrapped, false);

  const scrollLines = [
    createMockLine('A'.repeat(80), { isWrapped: false }),
    createMockLine('bottom row full'.padEnd(80, 'x'), { isWrapped: true }),
  ];
  const scrollTerm = createMockTerminal({ cols: 80, rows: 2, lines: scrollLines, y: 1, scrollBottom: 1 });
  installWrappedLineFeedGuard(scrollTerm);
  scrollTerm.inputHandler.lineFeed();
  assert.equal(scrollLines[scrollLines.length - 1].isWrapped, false);
});

test('installWrappedLineFeedGuard is idempotent and handles missing _core safely', () => {
  assert.doesNotThrow(() => installWrappedLineFeedGuard(null)());
  assert.doesNotThrow(() => installWrappedLineFeedGuard({})());

  const lines = [
    createMockLine('A'.repeat(80), { isWrapped: false }),
    createMockLine('continuation', { isWrapped: true }),
  ];
  const term = createMockTerminal({ cols: 80, rows: 10, lines, y: 0 });
  const origFn = term.inputHandler.lineFeed;
  const disposeFirst = installWrappedLineFeedGuard(term);
  const wrappedFn = term.inputHandler.lineFeed;
  const disposeSecond = installWrappedLineFeedGuard(term);
  assert.equal(term.inputHandler.lineFeed, wrappedFn);

  disposeSecond();
  assert.equal(term.inputHandler.lineFeed, wrappedFn);

  disposeFirst();
  assert.equal(term.inputHandler.lineFeed, origFn);
});
