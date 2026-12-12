import test from 'node:test';
import assert from 'node:assert/strict';
import { titleForPaneCount } from '../src/lib/layoutPresets.ts';

test('titleForPaneCount keeps the auto "+N" convention for unnamed tabs', () => {
  const tab = { title: 'web-server-1', titleCustom: false };
  assert.equal(titleForPaneCount(tab, 1, 'web-server-1'), 'web-server-1');
  assert.equal(titleForPaneCount(tab, 2, 'web-server-1'), 'web-server-1 +1');
  assert.equal(titleForPaneCount(tab, 4, 'web-server-1'), 'web-server-1 +3');
  // An already-suffixed auto title rebases on its base, not the old count.
  assert.equal(titleForPaneCount({ title: 'web-server-1 +3', titleCustom: false }, 2, 'x'), 'web-server-1 +1');
});

test('titleForPaneCount freezes a custom (renamed) tab title at every pane count', () => {
  const tab = { title: 'Build Server', titleCustom: true };
  assert.equal(titleForPaneCount(tab, 1, 'web-server-1'), 'Build Server');
  assert.equal(titleForPaneCount(tab, 3, 'web-server-1'), 'Build Server');
  // Even a custom title containing " +" is left intact.
  assert.equal(titleForPaneCount({ title: 'A + B', titleCustom: true }, 5, 'x'), 'A + B');
});

test('titleForPaneCount without titleCustom falls back to the single-pane title at count 1', () => {
  assert.equal(titleForPaneCount({ title: 'host +2' }, 1, 'other-host'), 'other-host');
  assert.equal(titleForPaneCount({ title: 'host' }, 0, 'other-host'), 'other-host');
});
