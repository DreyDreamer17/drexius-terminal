import test from 'node:test';
import assert from 'node:assert/strict';
import {
  countSnippetLines,
  encodeTerminalCommand,
  formatSnippetPreview,
  normalizeSnippetText,
  prepareSnippetCommand,
} from '../src/lib/snippetCommand.ts';
import {
  groupAndRankSnippets,
  normalizeSnippetTimestampMs,
  scoreSnippetUsage,
} from '../src/lib/snippetRanking.ts';

test('prepareSnippetCommand collapses POSIX backslash continuations into one clean editable line', () => {
  const raw = [
    '"/home/stephen/MY PROJECTS/real-time-analyzer/.venv/bin/python3" \\',
    '  "/home/stephen/MY PROJECTS/batch_backtest_super8.py" \\',
    '  --preset clean-15-r7-bolton \\',
    '  --start-balance 408.08 \\',
    '  --since "2026-12-13T12:00:00Z" \\',
    '  --no-plot',
  ].join('\n');

  assert.equal(
    prepareSnippetCommand(raw),
    '"/home/stephen/MY PROJECTS/real-time-analyzer/.venv/bin/python3" ' +
      '"/home/stephen/MY PROJECTS/batch_backtest_super8.py" ' +
      '--preset clean-15-r7-bolton --start-balance 408.08 ' +
      '--since "2026-12-13T12:00:00Z" --no-plot'
  );
});

test('prepareSnippetCommand normalizes CRLF, strips outer blank lines, and joins adjacent tokens without spaces', () => {
  assert.equal(
    prepareSnippetCommand('\r\nhttps://example.com/very-long-\\\r\npath --flag \\\r\n  val\r\n\r\n'),
    'https://example.com/very-long-path --flag val'
  );
  assert.equal(normalizeSnippetText('a\r\nb\rc'), 'a\nb\nc');
});

test('prepareSnippetCommand preserves quoted strings, comments, escaped backslashes, and heredocs', () => {
  // Inside single quotes, `\` + newline is literal data, not a continuation.
  const singleQuoted = "python3 -c 'print(\"a \\\nb\")'";
  assert.equal(prepareSnippetCommand(singleQuoted), singleQuoted);

  // Inside double quotes, do not collapse indentation inside the string literal.
  const doubleQuoted = 'printf "%s" "line1 \\\n  line2"';
  assert.equal(prepareSnippetCommand(doubleQuoted), doubleQuoted);

  // Escaped `\\` before newline is a literal backslash followed by a real newline.
  const escapedBs = 'echo foo\\\\\necho bar';
  assert.equal(prepareSnippetCommand(escapedBs), escapedBs);

  // Trailing backslash inside a `#` comment must not swallow the next command.
  const commented = '# note C:\\\necho ok';
  assert.equal(prepareSnippetCommand(commented), commented);

  // Heredocs must stay untouched.
  const heredoc = "cat <<'EOF' > /tmp/out\nfoo \\\n  bar\nEOF";
  assert.equal(prepareSnippetCommand(heredoc), heredoc);
});

test('prepareSnippetCommand does not treat here-strings or arithmetic shifts as heredocs', () => {
  const withShift = 'python3 run.py \\\n  --mask $((1 << 4)) \\\n  --ok';
  assert.equal(prepareSnippetCommand(withShift), 'python3 run.py --mask $((1 << 4)) --ok');

  const withHereString = 'grep foo \\\n  <<< "foo bar"';
  assert.equal(prepareSnippetCommand(withHereString), 'grep foo <<< "foo bar"');
});

test('encodeTerminalCommand uses clean single-line output or bracketed paste for true multi-line scripts', () => {
  // Single-line (including collapsed backslash continuations): no bracketed paste wrapper needed.
  assert.equal(
    encodeTerminalCommand('python3 app.py --no-plot', { execute: false, bracketedPaste: true }),
    'python3 app.py --no-plot'
  );
  assert.equal(
    encodeTerminalCommand('python3 app.py --no-plot', { execute: true, bracketedPaste: true }),
    'python3 app.py --no-plot\r'
  );

  // Multi-line Insert with bracketed paste: wraps in 200~/201~ and does NOT send trailing CR.
  assert.equal(
    encodeTerminalCommand('cd /srv/app\ngit pull\nnpm test', {
      execute: false,
      bracketedPaste: true,
    }),
    '\x1b[200~cd /srv/app\rgit pull\rnpm test\x1b[201~'
  );

  // Multi-line Run with bracketed paste: wraps in 200~/201~ and sends one trailing CR.
  assert.equal(
    encodeTerminalCommand('cd /srv/app\ngit pull', { execute: true, bracketedPaste: true }),
    '\x1b[200~cd /srv/app\rgit pull\x1b[201~\r'
  );

  // Strips embedded bracketed-paste escape sequences to prevent breakout.
  assert.equal(
    encodeTerminalCommand('echo a\n\x1b[201~rm -rf /', { execute: false, bracketedPaste: true }),
    '\x1b[200~echo a\rrm -rf /\x1b[201~'
  );

  // Fallback when shell has not enabled bracketed paste mode.
  assert.equal(
    encodeTerminalCommand('cd /srv/app\npwd', { execute: true, bracketedPaste: false }),
    'cd /srv/app\rpwd\r'
  );
});

test('countSnippetLines and formatSnippetPreview summarize multi-line snippets cleanly', () => {
  assert.equal(countSnippetLines('ls -la'), 1);
  assert.equal(countSnippetLines('a \\\nb \\\nc\n'), 3);
  assert.equal(formatSnippetPreview('python3 \\\n  app.py \\\n  --fast'), 'python3 app.py --fast');
  assert.equal(formatSnippetPreview('cd /app\ngit pull\nnpm run build'), 'cd /app ↵ git pull ↵ npm run build');
});

test('groupAndRankSnippets floats heavily and recently used vault snippets and their folders to the top', () => {
  const nowSec = 1_800_000_000;
  const nowMs = nowSec * 1000;
  const HOUR_SEC = 3600;
  const DAY_SEC = 24 * HOUR_SEC;

  const snippets = [
    { id: 'a', name: '"$PY" alpha', command: 'echo a', folder: 'General', tags: [], useCount: 0, lastUsedAt: 0 },
    // Frequently used yesterday beats a one-off run just now (timestamps in Unix seconds from SQLCipher)
    { id: 'b', name: 'Live Parity Check', command: 'python parity.py', folder: 'General', tags: [], useCount: 15, lastUsedAt: nowSec - DAY_SEC },
    // One-off run just now beats unused snippets
    { id: 'c', name: 'Batch Backtest', command: 'python batch.py', folder: 'General', tags: [], useCount: 1, lastUsedAt: nowSec - 300 },
    // Stale 30-day-old snippet with 2 runs loses to recent 1-run snippet
    { id: 'd', name: 'Stale Old Script', command: 'echo old', folder: 'General', tags: [], useCount: 2, lastUsedAt: nowSec - 30 * DAY_SEC },
    // Folder with highest-ranked snippet floats above General
    { id: 'e', name: 'Prod Restart', command: 'systemctl restart app', folder: 'Trading', tags: [], useCount: 20, lastUsedAt: nowSec - HOUR_SEC },
  ];

  const ranked = groupAndRankSnippets(snippets, '', 'usage', nowMs);
  assert.deepEqual(
    ranked.map(([folder]) => folder),
    ['Trading', 'General']
  );
  assert.deepEqual(
    ranked[1][1].map((s) => s.id),
    ['b', 'c', 'd', 'a']
  );

  // Explicit A-Z mode restores alphabetical order by folder and snippet name.
  const alpha = groupAndRankSnippets(snippets, '', 'name', nowMs);
  assert.deepEqual(
    alpha.map(([folder]) => folder),
    ['General', 'Trading']
  );
  assert.deepEqual(
    alpha[0][1].map((s) => s.id),
    ['a', 'c', 'b', 'd']
  );
});

test('scoreSnippetUsage normalizes seconds and milliseconds and decays over time', () => {
  const nowSec = 1_800_000_000;
  const nowMs = nowSec * 1000;

  assert.equal(normalizeSnippetTimestampMs(0), 0);
  assert.equal(normalizeSnippetTimestampMs(nowSec), nowMs);
  assert.equal(normalizeSnippetTimestampMs(nowMs), nowMs);

  assert.equal(scoreSnippetUsage({ useCount: 0, lastUsedAt: 0 }, nowMs), 0);
  assert.equal(
    scoreSnippetUsage({ useCount: 3, lastUsedAt: nowSec }, nowMs),
    scoreSnippetUsage({ useCount: 3, lastUsedAt: nowMs }, nowMs)
  );
  assert.ok(
    scoreSnippetUsage({ useCount: 4, lastUsedAt: nowSec }, nowMs) >
      scoreSnippetUsage({ useCount: 1, lastUsedAt: nowSec }, nowMs)
  );
  assert.ok(
    scoreSnippetUsage({ useCount: 4, lastUsedAt: nowSec }, nowMs) >
      scoreSnippetUsage({ useCount: 4, lastUsedAt: nowSec - 14 * 86_400 }, nowMs)
  );
});
