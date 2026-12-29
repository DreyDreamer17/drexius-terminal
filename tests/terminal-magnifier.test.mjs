import assert from 'node:assert/strict';
import test from 'node:test';
import {
  IDENTITY_VIEW_TRANSFORM,
  MAGNIFIER_ZOOM_DEFAULT,
  MAGNIFIER_ZOOM_MAX,
  MAGNIFIER_ZOOM_MIN,
  MOBILE_VIEW_ZOOM_MAX,
  MOBILE_VIEW_ZOOM_MIN,
  clampMagnifierZoom,
  clampMobileViewTransform,
  computeMagnifiedDragSelection,
  computeMagnifierLensBox,
  computeMagnifierWallpaperTransform,
  computeMultiTouchGeometry,
  computeVisibleCellWindow,
  finalizeMobileViewTransform,
  formatMagnifierZoom,
  isCellInSelection,
  normalizeMagnifierSize,
  normalizeMobilePinchMode,
  panMobileViewTransform,
  resolveCellStyle,
  resolveXtermPaletteColor,
  resolveXtermRgbColor,
  stepMagnifierZoom,
  stepMobileViewZoom,
  zoomMobileViewAroundCenter,
} from '../src/lib/terminalMagnifier.ts';
import {
  DEFAULT_SHORTCUTS,
  DEFAULT_UI_PREFERENCES,
  loadUiPreferences,
  saveUiPreferences,
} from '../src/lib/settings.ts';

class MemoryStorage {
  #map = new Map();
  getItem(key) { return this.#map.has(key) ? this.#map.get(key) : null; }
  setItem(key, value) { this.#map.set(key, String(value)); }
  removeItem(key) { this.#map.delete(key); }
  clear() { this.#map.clear(); }
}

test('desktop magnifier zoom clamps and steps cleanly within bounds', () => {
  assert.equal(clampMagnifierZoom(Number.NaN), MAGNIFIER_ZOOM_DEFAULT);
  assert.equal(clampMagnifierZoom(0.5), MAGNIFIER_ZOOM_MIN);
  assert.equal(clampMagnifierZoom(9), MAGNIFIER_ZOOM_MAX);
  assert.equal(clampMagnifierZoom(2.2), 2.2);

  assert.equal(stepMagnifierZoom(2.0, 1), 2.25);
  assert.equal(stepMagnifierZoom(2.0, -1), 1.75);
  assert.equal(stepMagnifierZoom(MAGNIFIER_ZOOM_MAX, 1), MAGNIFIER_ZOOM_MAX);
  assert.equal(stepMagnifierZoom(MAGNIFIER_ZOOM_MIN, -1), MAGNIFIER_ZOOM_MIN);

  assert.equal(formatMagnifierZoom(1.5), '1.5×');
  assert.equal(formatMagnifierZoom(2.0), '2.0×');
  assert.equal(formatMagnifierZoom(2.2), '2.2×');
  assert.equal(formatMagnifierZoom(2.25), '2.25×');
  assert.equal(formatMagnifierZoom(3.0), '3.0×');
  assert.equal(formatMagnifierZoom(3.5), '3.5×');
});

test('desktop magnifier size and mobile pinch mode normalize defensively', () => {
  assert.equal(normalizeMagnifierSize('compact'), 'compact');
  assert.equal(normalizeMagnifierSize('square'), 'square');
  assert.equal(normalizeMagnifierSize('invalid'), 'medium');
  assert.equal(normalizeMobilePinchMode('view'), 'view');
  assert.equal(normalizeMobilePinchMode('font'), 'font');
  assert.equal(normalizeMobilePinchMode('unknown'), 'font');
});

test('computeMagnifierLensBox centers directly on cursor and clamps inside viewport edges', () => {
  // Centered in the middle of a 1440x900 screen
  const mid = computeMagnifierLensBox({
    focalX: 700,
    focalY: 450,
    lensWidth: 460,
    lensHeight: 224,
    viewportWidth: 1440,
    viewportHeight: 900,
    margin: 12,
  });
  assert.deepEqual(mid, { left: 470, top: 338, width: 460, height: 224 });

  // Bottom-left corner (typical shell prompt position): clamps safely inside margin
  const bottomLeft = computeMagnifierLensBox({
    focalX: 24,
    focalY: 888,
    lensWidth: 460,
    lensHeight: 224,
    viewportWidth: 1440,
    viewportHeight: 900,
    margin: 12,
  });
  assert.equal(bottomLeft.left, 12);
  assert.equal(bottomLeft.top, 900 - 224 - 12);

  // Top-right corner with header clearance (`minTop`): stays below the workspace header
  const topRight = computeMagnifierLensBox({
    focalX: 1430,
    focalY: 10,
    lensWidth: 460,
    lensHeight: 224,
    viewportWidth: 1440,
    viewportHeight: 900,
    margin: 12,
    minTop: 52,
  });
  assert.equal(topRight.left, 1440 - 460 - 12);
  assert.equal(topRight.top, 52);
});

test('computeMagnifierWallpaperTransform aligns focal wallpaper point to exact lens center at zoom scale', () => {
  const tx = computeMagnifierWallpaperTransform({
    focalX: 600,
    focalY: 400,
    lensWidth: 460,
    lensHeight: 224,
    zoom: 1.5,
    wallpaperRect: { left: 0, top: 40, width: 1440, height: 860 },
  });
  assert.equal(tx.scale, 1.5);
  assert.equal(tx.width, 1440);
  assert.equal(tx.height, 860);
  // Point (focalX - rect.left, focalY - rect.top) inside wallpaper must map to (lensWidth/2, lensHeight/2)
  const mappedX = tx.left + (600 - 0) * tx.scale;
  const mappedY = tx.top + (400 - 40) * tx.scale;
  assert.equal(mappedX, 230);
  assert.equal(mappedY, 112);
});

test('computeMagnifiedDragSelection selects exact single word at magnified scale without jumping lines', () => {
  // 8px x 16px terminal cells magnified 2.5x -> 20px x 40px inside the lens.
  // Word "60934.89" (8 chars) sits at cols 20..27 on viewport row 10.
  const magCellW = 20;
  const magCellH = 40;

  // Forward drag: start on '6' (col 20.3, near bottom of row 10 at 10.82), drag right 8 magnified chars
  // (154px = 7.7 cols -> col 28.0) with +14px vertical hand drift (would cross into row 11 unmagnified!).
  const forward = computeMagnifiedDragSelection({
    anchorClientX: 500,
    anchorClientY: 300,
    currentClientX: 500 + 154,
    currentClientY: 300 + 14,
    anchorCol: 20.3,
    anchorVRow: 10.82,
    viewportY: 100,
    magCellW,
    magCellH,
    cols: 120,
    rows: 40,
    bufferLength: 200,
  });
  assert.equal(forward.startRow, 110, 'slight vertical drift stays strictly on a single line');
  assert.equal(forward.startCol, 20);
  assert.equal(forward.length, 8, 'dragging across 8 magnified chars selects exactly 8 chars (not 20!)');

  // Grazing 10% into trailing space after col 27 (col 28.1) still does NOT grab the space
  const grazeSpace = computeMagnifiedDragSelection({
    anchorClientX: 500,
    anchorClientY: 300,
    currentClientX: 500 + Math.round((28.1 - 20.3) * magCellW),
    currentClientY: 300,
    anchorCol: 20.3,
    anchorVRow: 10.5,
    viewportY: 100,
    magCellW,
    magCellH,
    cols: 120,
    rows: 40,
    bufferLength: 200,
  });
  assert.equal(grazeSpace.startCol, 20);
  assert.equal(grazeSpace.length, 8);

  // Backward drag (right-to-left): click on '9' (col 27.6), drag left to '6' (col 20.3) with -12px vertical drift
  const backward = computeMagnifiedDragSelection({
    anchorClientX: 650,
    anchorClientY: 300,
    currentClientX: 650 - Math.round((27.6 - 20.3) * magCellW),
    currentClientY: 300 - 12,
    anchorCol: 27.6,
    anchorVRow: 10.15,
    viewportY: 100,
    magCellW,
    magCellH,
    cols: 120,
    rows: 40,
    bufferLength: 200,
  });
  assert.equal(backward.startRow, 110);
  assert.equal(backward.startCol, 20);
  assert.equal(backward.length, 8);

  // Deliberate downward drag (> half a magnified row = +30px) cleanly enters row 11
  const multiLine = computeMagnifiedDragSelection({
    anchorClientX: 500,
    anchorClientY: 300,
    currentClientX: 500 + 40,
    currentClientY: 300 + 30,
    anchorCol: 20.3,
    anchorVRow: 10.5,
    viewportY: 100,
    magCellW,
    magCellH,
    cols: 120,
    rows: 40,
    bufferLength: 200,
  });
  assert.equal(multiLine.startRow, 110);
  assert.equal(multiLine.startCol, 20);
  assert.equal(multiLine.caretVRow, 11);
  assert.ok(multiLine.length > 120, 'deliberate downward drag selects across rows cleanly');
});

test('computeVisibleCellWindow restricts canvas rendering to intersecting viewport cells', () => {
  const win = computeVisibleCellWindow({
    focalCol: 40,
    focalVRow: 20,
    lensWidth: 400,
    lensHeight: 200,
    magCellW: 20,
    magCellH: 40,
    cols: 120,
    rows: 40,
  });
  assert.equal(win.startCol, 29);
  assert.equal(win.endCol, 51);
  assert.equal(win.startVRow, 16);
  assert.equal(win.endVRow, 24);

  // Near top-left corner: never goes negative or past grid bounds
  const edge = computeVisibleCellWindow({
    focalCol: 1,
    focalVRow: 0.5,
    lensWidth: 400,
    lensHeight: 200,
    magCellW: 20,
    magCellH: 40,
    cols: 80,
    rows: 24,
  });
  assert.equal(edge.startCol, 0);
  assert.equal(edge.startVRow, 0);
  assert.ok(edge.endCol < 80);
  assert.ok(edge.endVRow < 24);
});

test('xterm color resolution handles 16-color theme palette, 216-color cube, grayscale, RGB, and inverse', () => {
  const palette = {
    background: '#0b101b',
    foreground: '#e2e8f0',
    red: '#f43f5e',
    brightCyan: '#67e8f9',
  };

  assert.equal(resolveXtermPaletteColor(1, palette), '#f43f5e');
  assert.equal(resolveXtermPaletteColor(14, palette), '#67e8f9');
  assert.equal(resolveXtermPaletteColor(16, palette), '#000000');
  assert.equal(resolveXtermPaletteColor(196, palette), '#ff0000');
  assert.equal(resolveXtermPaletteColor(232, palette), '#080808');
  assert.equal(resolveXtermPaletteColor(255, palette), '#eeeeee');
  assert.equal(resolveXtermRgbColor(0x22d3ee), '#22d3ee');

  const inverseCell = {
    isFgDefault: () => false,
    isFgPalette: () => true,
    isFgRGB: () => false,
    getFgColor: () => 1,
    isBgDefault: () => true,
    isBgPalette: () => false,
    isBgRGB: () => false,
    getBgColor: () => 0,
    isBold: () => 1,
    isItalic: () => 0,
    isDim: () => 0,
    isUnderline: () => 1,
    isStrikethrough: () => 0,
    isInverse: () => 1,
    isInvisible: () => 0,
  };
  const resolved = resolveCellStyle(inverseCell, palette);
  assert.equal(resolved.fg, '#0b101b');
  assert.equal(resolved.bg, '#f43f5e');
  assert.equal(resolved.hasExplicitBg, true);
  assert.equal(resolved.bold, true);
  assert.equal(resolved.underline, true);
});

test('isCellInSelection matches single-line and multi-line xterm selection ranges', () => {
  const single = { start: { x: 4, y: 10 }, end: { x: 8, y: 10 } };
  assert.equal(isCellInSelection(3, 10, single), false);
  assert.equal(isCellInSelection(4, 10, single), true);
  assert.equal(isCellInSelection(7, 10, single), true);
  assert.equal(isCellInSelection(8, 10, single), false);

  const multi = { start: { x: 5, y: 2 }, end: { x: 3, y: 4 } };
  assert.equal(isCellInSelection(4, 2, multi), false);
  assert.equal(isCellInSelection(5, 2, multi), true);
  assert.equal(isCellInSelection(0, 3, multi), true);
  assert.equal(isCellInSelection(2, 4, multi), true);
  assert.equal(isCellInSelection(3, 4, multi), false);
});

test('computeMultiTouchGeometry computes centroid and radial spread for 2 and 3 fingers', () => {
  const two = computeMultiTouchGeometry([{ x: 100, y: 200 }, { x: 200, y: 200 }]);
  assert.deepEqual(two, { x: 150, y: 200, spread: 50 });

  // Equilateral-like triangle centered at (200, 300)
  const three = computeMultiTouchGeometry([
    { x: 200, y: 240 },
    { x: 140, y: 330 },
    { x: 260, y: 330 },
  ]);
  assert.equal(Math.round(three.x), 200);
  assert.equal(Math.round(three.y), 300);
  assert.ok(three.spread > 60 && three.spread < 70);

  // Doubling triangle size around the same centroid doubles spread
  const threeExpanded = computeMultiTouchGeometry([
    { x: 200, y: 180 },
    { x: 80, y: 360 },
    { x: 320, y: 360 },
  ]);
  assert.ok(Math.abs(threeExpanded.spread / three.spread - 2) < 1e-9);
});

test('mobile 3-finger optical zoom anchors focal point under fingers and clamps to viewport bounds', () => {
  // Pinch out 2x centered at (150, 200) in a 390x600 viewport
  const zoomed = stepMobileViewZoom({
    startTransform: IDENTITY_VIEW_TRANSFORM,
    startSpread: 50,
    startCentroid: { x: 150, y: 200 },
    currentSpread: 100,
    currentCentroid: { x: 150, y: 200 },
    viewportLeft: 0,
    viewportTop: 0,
    viewportWidth: 390,
    viewportHeight: 600,
  });
  assert.equal(zoomed.scale, 2);
  // Point (150, 200) stays pinned at (150, 200): 150 - 150*2 = -150, 200 - 200*2 = -200
  assert.equal(zoomed.panX, -150);
  assert.equal(zoomed.panY, -200);

  // Excessive zoom caps at MOBILE_VIEW_ZOOM_MAX and keeps pan inside valid bounds
  const capped = stepMobileViewZoom({
    startTransform: zoomed,
    startSpread: 50,
    startCentroid: { x: 350, y: 550 },
    currentSpread: 250,
    currentCentroid: { x: 10, y: 10 },
    viewportLeft: 0,
    viewportTop: 0,
    viewportWidth: 390,
    viewportHeight: 600,
  });
  assert.equal(capped.scale, MOBILE_VIEW_ZOOM_MAX);
  assert.ok(capped.panX >= 390 * (1 - MOBILE_VIEW_ZOOM_MAX) && capped.panX <= 0);
  assert.ok(capped.panY >= 600 * (1 - MOBILE_VIEW_ZOOM_MAX) && capped.panY <= 0);
});

test('panMobileViewTransform pans smoothly within bounds and spills vertical overflow into scrollback', () => {
  const start = clampMobileViewTransform({ scale: 2, panX: -100, panY: -20 }, 400, 600);
  // Drag finger down 50px: panY moves from -20 to 0 (uses 20px), remaining +30px overflows to scrollback
  const res = panMobileViewTransform(start, 30, 50, 400, 600);
  assert.equal(res.transform.panX, -70);
  assert.equal(res.transform.panY, 0);
  assert.equal(res.overflowY, 30);

  // Dragging within interior consumes all vertical movement with zero scrollback spill
  const inner = panMobileViewTransform({ scale: 2, panX: -100, panY: -200 }, -40, -60, 400, 600);
  assert.equal(inner.transform.panX, -140);
  assert.equal(inner.transform.panY, -260);
  assert.equal(inner.overflowY, 0);
});

test('finalizeMobileViewTransform snaps tiny residual zooms cleanly back to 1x', () => {
  assert.deepEqual(finalizeMobileViewTransform({ scale: 1.04, panX: -10, panY: -5 }, 390, 600), {
    scale: MOBILE_VIEW_ZOOM_MIN,
    panX: 0,
    panY: 0,
  });
  const kept = finalizeMobileViewTransform({ scale: 1.8, panX: -50, panY: -80 }, 390, 600);
  assert.equal(kept.scale, 1.8);
  assert.equal(kept.panX, -50);
  assert.equal(kept.panY, -80);

  const centered = zoomMobileViewAroundCenter(IDENTITY_VIEW_TRANSFORM, 2, 400, 600);
  assert.deepEqual(centered, { scale: 2, panX: -200, panY: -300 });
});

test('magnifier shortcut and preferences persist and normalize cleanly', () => {
  globalThis.localStorage = new MemoryStorage();
  assert.equal(DEFAULT_SHORTCUTS.toggle_magnifier?.keys, 'Ctrl+Shift+G');

  saveUiPreferences({
    ...DEFAULT_UI_PREFERENCES,
    showMagnifierButton: false,
    magnifierZoom: 99,
    magnifierSize: 'square',
    magnifierFollowCursor: false,
    mobilePinchMode: 'view',
  });
  const loaded = loadUiPreferences();
  assert.equal(loaded.showMagnifierButton, false);
  assert.equal(loaded.magnifierZoom, MAGNIFIER_ZOOM_MAX);
  assert.equal(loaded.magnifierSize, 'square');
  assert.equal(loaded.magnifierFollowCursor, false);
  assert.equal(loaded.mobilePinchMode, 'view');
});
