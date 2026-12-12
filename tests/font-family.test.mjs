import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BUNDLED_TERMINAL_FONT_IDS,
  FALLBACK_FONT_STACK,
  POPULAR_TERMINAL_FONTS,
  resolveTerminalFontFamily,
} from '../src/lib/settings.ts';

test('every bundled font id exists in the picker list and resolves to its own family first', () => {
  const pickerIds = new Set(POPULAR_TERMINAL_FONTS.map((f) => f.id));
  for (const id of BUNDLED_TERMINAL_FONT_IDS) {
    assert.ok(pickerIds.has(id), `bundled id ${id} must be in POPULAR_TERMINAL_FONTS`);
    const entry = POPULAR_TERMINAL_FONTS.find((f) => f.id === id);
    assert.ok(entry.family.length > 0, `${id} must declare a non-empty family stack`);
    const resolved = resolveTerminalFontFamily(id);
    assert.ok(
      resolved.startsWith(entry.family),
      `${id} should resolve starting with its declared family, got: ${resolved}`,
    );
    assert.ok(resolved.endsWith(FALLBACK_FONT_STACK), `${id} stack should end with the shared fallback`);
  }
});

test('bundled variable fonts resolve by their exact @font-face family names', () => {
  // @fontsource-variable packages declare "<Name> Variable"; resolving to the
  // plain name would miss the bundled face and silently fall back (issue #62).
  assert.ok(resolveTerminalFontFamily('Source Code Pro').startsWith('"Source Code Pro Variable"'));
  assert.ok(resolveTerminalFontFamily('Fira Code').startsWith('"Fira Code Variable"'));
  assert.ok(resolveTerminalFontFamily('Cascadia Code').startsWith('"Cascadia Code Variable"'));
  assert.ok(resolveTerminalFontFamily('Roboto Mono').startsWith('"Roboto Mono Variable"'));
  assert.ok(resolveTerminalFontFamily('Inconsolata').startsWith('"Inconsolata Variable"'));
  assert.ok(resolveTerminalFontFamily('Ubuntu Mono').startsWith('"Ubuntu Mono"'));
});

test('default and system-only fonts still resolve sensibly', () => {
  assert.equal(resolveTerminalFontFamily('JetBrains Mono'), FALLBACK_FONT_STACK);
  assert.equal(resolveTerminalFontFamily(undefined), FALLBACK_FONT_STACK);
  assert.ok(resolveTerminalFontFamily('Menlo').startsWith('"Menlo"'));
  assert.ok(resolveTerminalFontFamily('custom', 'Victor Mono').startsWith('"Victor Mono"'));
});
