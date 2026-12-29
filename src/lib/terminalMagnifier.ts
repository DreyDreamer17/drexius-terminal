/**
 * Pure geometry, color-resolution, and viewport-transform helpers for:
 * 1. Desktop cursor-following terminal magnifying lens (vector Canvas2D rendering from xterm buffer).
 * 2. Mobile multi-touch optical viewport zoom & pan (no font-size change or PTY reflow).
 *
 * Kept DOM-free so every calculation is directly unit-testable under Node's test runner.
 */

// ─── Desktop Magnifying Lens ──────────────────────────────────────────────────

export const MAGNIFIER_ZOOM_MIN = 1.5;
export const MAGNIFIER_ZOOM_MAX = 3.5;
export const MAGNIFIER_ZOOM_DEFAULT = 2.2;
export const MAGNIFIER_ZOOM_STEP = 0.25;

export type MagnifierSizePreset = 'compact' | 'medium' | 'large' | 'square';

export interface MagnifierSizeSpec {
  id: MagnifierSizePreset;
  label: string;
  width: number;
  height: number;
  hint: string;
}

export const MAGNIFIER_SIZE_PRESETS: Record<MagnifierSizePreset, MagnifierSizeSpec> = {
  compact: {
    id: 'compact',
    label: 'Compact',
    width: 340,
    height: 176,
    hint: '340 × 176 px',
  },
  medium: {
    id: 'medium',
    label: 'Wide',
    width: 460,
    height: 224,
    hint: '460 × 224 px',
  },
  large: {
    id: 'large',
    label: 'Large',
    width: 600,
    height: 288,
    hint: '600 × 288 px',
  },
  square: {
    id: 'square',
    label: 'Square',
    width: 320,
    height: 320,
    hint: '320 × 320 px',
  },
};

export function clampMagnifierZoom(zoom: number): number {
  if (!Number.isFinite(zoom)) return MAGNIFIER_ZOOM_DEFAULT;
  const clamped = Math.max(MAGNIFIER_ZOOM_MIN, Math.min(MAGNIFIER_ZOOM_MAX, zoom));
  return Math.round(clamped * 100) / 100;
}

export function stepMagnifierZoom(current: number, direction: 1 | -1): number {
  const base = clampMagnifierZoom(current);
  // Snap cleanly to 0.25 increments when stepping via wheel or buttons.
  const next = Math.round((base + direction * MAGNIFIER_ZOOM_STEP) * 4) / 4;
  return clampMagnifierZoom(next);
}

/**
 * Formats a magnification factor consistently across lens bezel, header tooltip,
 * settings slider badge, and status toast (e.g. `2.0×`, `2.2×`, `2.25×`, `3.0×`).
 */
export function formatMagnifierZoom(zoom: number): string {
  const rounded = clampMagnifierZoom(zoom);
  const formatted = Number.isInteger(rounded)
    ? rounded.toFixed(1)
    : rounded.toFixed(2).replace(/0$/, '');
  return `${formatted}×`;
}

export function normalizeMagnifierSize(value: unknown): MagnifierSizePreset {
  if (value === 'compact' || value === 'medium' || value === 'large' || value === 'square') {
    return value;
  }
  return 'medium';
}

export interface MagnifierLensBoxInput {
  focalX: number;
  focalY: number;
  lensWidth: number;
  lensHeight: number;
  viewportWidth: number;
  viewportHeight: number;
  margin?: number;
  /** Optional top boundary (e.g. bottom of workspace header) so the lens never covers tabs/toolbar. */
  minTop?: number;
}

export interface MagnifierLensBox {
  left: number;
  top: number;
  width: number;
  height: number;
}

/**
 * Centers the magnifying lens box directly over `(focalX, focalY)` and clamps it inside
 * the viewport so the frame never clips off-screen. Inside the canvas, the magnified
 * terminal content stays centered on `(focalX, focalY)` even when the box clamps near
 * a bottom or side edge (crucial for reading shell prompts at the bottom row).
 */
export function computeMagnifierLensBox({
  focalX,
  focalY,
  lensWidth,
  lensHeight,
  viewportWidth,
  viewportHeight,
  margin = 10,
  minTop,
}: MagnifierLensBoxInput): MagnifierLensBox {
  const safeMargin = Math.max(0, margin);
  const topBound = Math.max(safeMargin, minTop ?? safeMargin);
  const availW = Math.max(120, viewportWidth - safeMargin * 2);
  const availH = Math.max(90, viewportHeight - topBound - safeMargin);
  const width = Math.min(Math.max(120, lensWidth), availW);
  const height = Math.min(Math.max(90, lensHeight), availH);

  const maxLeft = Math.max(safeMargin, viewportWidth - width - safeMargin);
  const maxTop = Math.max(topBound, viewportHeight - height - safeMargin);

  const left = Math.round(Math.max(safeMargin, Math.min(maxLeft, focalX - width / 2)));
  const top = Math.round(Math.max(topBound, Math.min(maxTop, focalY - height / 2)));

  return { left, top, width, height };
}

export interface VisibleCellWindowInput {
  focalCol: number;
  focalVRow: number;
  lensWidth: number;
  lensHeight: number;
  magCellW: number;
  magCellH: number;
  cols: number;
  rows: number;
}

export interface VisibleCellWindow {
  startCol: number;
  endCol: number;
  startVRow: number;
  endVRow: number;
}

export interface MagnifierWallpaperTransformInput {
  focalX: number;
  focalY: number;
  lensWidth: number;
  lensHeight: number;
  zoom: number;
  wallpaperRect: { left: number; top: number; width: number; height: number };
}

export interface MagnifierWallpaperTransform {
  left: number;
  top: number;
  width: number;
  height: number;
  scale: number;
}

/**
 * Computes the GPU transform for the magnified terminal wallpaper layer inside the lens
 * so any point `(focalX, focalY)` on the wallpaper aligns to the exact center of the lens
 * at the same optical scale `zoom` as the magnified terminal text.
 */
export function computeMagnifierWallpaperTransform({
  focalX,
  focalY,
  lensWidth,
  lensHeight,
  zoom,
  wallpaperRect,
}: MagnifierWallpaperTransformInput): MagnifierWallpaperTransform {
  return {
    left: lensWidth / 2 + (wallpaperRect.left - focalX) * zoom,
    top: lensHeight / 2 + (wallpaperRect.top - focalY) * zoom,
    width: wallpaperRect.width,
    height: wallpaperRect.height,
    scale: zoom,
  };
}

export interface MagnifiedDragSelectionInput {
  anchorClientX: number;
  anchorClientY: number;
  currentClientX: number;
  currentClientY: number;
  /** Fractional cell column & viewport row focused when mouse button went down. */
  anchorCol: number;
  anchorVRow: number;
  /** `term.buffer.active.viewportY` at selection start. */
  viewportY: number;
  /** Magnified cell dimensions inside the lens (`cellW * zoom`, `cellH * zoom`). */
  magCellW: number;
  magCellH: number;
  cols: number;
  rows: number;
  bufferLength: number;
}

export interface MagnifiedDragSelectionResult {
  startCol: number;
  startRow: number;
  length: number;
  currentCol: number;
  currentVRow: number;
  caretCol: number;
  caretVRow: number;
}

/**
 * Maps a mouse drag performed while looking inside a locked magnifying lens directly
 * into xterm cell selection coordinates at the lens's magnified scale (`magCellW × magCellH`).
 *
 * Key UX properties:
 * - Horizontal travel matches the enlarged characters 1:1 instead of the tiny unmagnified grid
 *   behind the lens, eliminating optical parallax overshooting.
 * - Vertical row selection is centered on the anchor row (`anchorRowInt + 0.5`), giving a full
 *   `±0.5 * magCellH` single-line vertical band so slight vertical hand drift while selecting a
 *   word never accidentally jumps onto a second line.
 * - A 25% character-entry threshold prevents grazing adjacent whitespace from grabbing extra
 *   leading/trailing spaces or neighboring words.
 */
export function computeMagnifiedDragSelection({
  anchorClientX,
  anchorClientY,
  currentClientX,
  currentClientY,
  anchorCol,
  anchorVRow,
  viewportY,
  magCellW,
  magCellH,
  cols,
  rows,
  bufferLength,
}: MagnifiedDragSelectionInput): MagnifiedDragSelectionResult {
  if (cols <= 0 || rows <= 0 || magCellW <= 0 || magCellH <= 0 || bufferLength <= 0) {
    return {
      startCol: 0,
      startRow: 0,
      length: 0,
      currentCol: 0,
      currentVRow: 0,
      caretCol: 0,
      caretVRow: 0,
    };
  }

  const maxRow = Math.max(0, bufferLength - 1);
  const clampedAnchorCol = Math.max(0, Math.min(cols, anchorCol));
  const anchorCellCol = Math.max(0, Math.min(cols - 1, Math.floor(clampedAnchorCol)));
  const anchorVRowInt = Math.max(0, Math.min(rows - 1, Math.floor(anchorVRow)));
  const anchorRow = Math.max(0, Math.min(maxRow, viewportY + anchorVRowInt));

  const deltaCol = (currentClientX - anchorClientX) / magCellW;
  const deltaVRow = (currentClientY - anchorClientY) / magCellH;

  const currentCol = Math.max(0, Math.min(cols, clampedAnchorCol + deltaCol));
  // Anchor vertical drag from the center of the clicked row so any hand drift within
  // half a magnified row height stays cleanly on that single line.
  const currentVRow = Math.max(0, Math.min(rows - 0.001, anchorVRowInt + 0.5 + deltaVRow));
  const currentVRowInt = Math.max(0, Math.min(rows - 1, Math.floor(currentVRow)));
  const currentRow = Math.max(0, Math.min(maxRow, viewportY + currentVRowInt));

  if (currentRow === anchorRow) {
    if (currentCol >= clampedAnchorCol) {
      const startCol = anchorCellCol;
      const endExclusive = Math.max(startCol, Math.min(cols, Math.floor(currentCol + 0.75)));
      return {
        startCol,
        startRow: anchorRow,
        length: Math.max(0, endExclusive - startCol),
        currentCol,
        currentVRow,
        caretCol: endExclusive,
        caretVRow: currentVRowInt,
      };
    }
    const startCol = Math.max(0, Math.min(anchorCellCol, Math.ceil(currentCol - 0.75)));
    const endExclusive = Math.min(cols, anchorCellCol + 1);
    return {
      startCol,
      startRow: anchorRow,
      length: Math.max(0, endExclusive - startCol),
      currentCol,
      currentVRow,
      caretCol: startCol,
      caretVRow: currentVRowInt,
    };
  }

  if (currentRow > anchorRow) {
    const startCol = anchorCellCol;
    const endExclusive = Math.max(0, Math.min(cols, Math.floor(currentCol + 0.75)));
    const length = Math.max(0, (currentRow - anchorRow) * cols + (endExclusive - startCol));
    return {
      startCol,
      startRow: anchorRow,
      length,
      currentCol,
      currentVRow,
      caretCol: endExclusive,
      caretVRow: currentVRowInt,
    };
  }

  const startCol = Math.max(0, Math.min(cols - 1, Math.ceil(currentCol - 0.75)));
  const endExclusive = Math.min(cols, anchorCellCol + 1);
  const length = Math.max(0, (anchorRow - currentRow) * cols + (endExclusive - startCol));
  return {
    startCol,
    startRow: currentRow,
    length,
    currentCol,
    currentVRow,
    caretCol: startCol,
    caretVRow: currentVRowInt,
  };
}

/**
 * Computes the inclusive viewport column and row bounds that intersect the lens canvas,
 * with a 1-cell margin for wide characters (CJK/emoji) and italic overhang.
 */
export function computeVisibleCellWindow({
  focalCol,
  focalVRow,
  lensWidth,
  lensHeight,
  magCellW,
  magCellH,
  cols,
  rows,
}: VisibleCellWindowInput): VisibleCellWindow {
  if (cols <= 0 || rows <= 0 || magCellW <= 0 || magCellH <= 0) {
    return { startCol: 0, endCol: -1, startVRow: 0, endVRow: -1 };
  }
  const halfCols = lensWidth / (2 * magCellW);
  const halfRows = lensHeight / (2 * magCellH);

  const startCol = Math.max(0, Math.floor(focalCol - halfCols) - 1);
  const endCol = Math.min(cols - 1, Math.ceil(focalCol + halfCols) + 1);
  const startVRow = Math.max(0, Math.floor(focalVRow - halfRows) - 1);
  const endVRow = Math.min(rows - 1, Math.ceil(focalVRow + halfRows) + 1);

  return { startCol, endCol, startVRow, endVRow };
}

// ─── Xterm Color & Cell Style Resolution ──────────────────────────────────────

export interface XtermColorPalette {
  background: string;
  foreground: string;
  cursor?: string;
  selectionBackground?: string;
  black?: string;
  red?: string;
  green?: string;
  yellow?: string;
  blue?: string;
  magenta?: string;
  cyan?: string;
  white?: string;
  brightBlack?: string;
  brightRed?: string;
  brightGreen?: string;
  brightYellow?: string;
  brightBlue?: string;
  brightMagenta?: string;
  brightCyan?: string;
  brightWhite?: string;
}

const DEFAULT_ANSI_16: readonly string[] = [
  '#000000', '#cd3131', '#0dbc79', '#e5e510',
  '#2472c8', '#bc3fbc', '#11a8cd', '#e5e5e5',
  '#666666', '#f14c4c', '#23d18b', '#f5f543',
  '#3b8eea', '#d670d6', '#29b8db', '#ffffff',
];

const CUBE_LEVELS = [0, 95, 135, 175, 215, 255] as const;

function hexByte(n: number): string {
  return Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0');
}

export function resolveXtermRgbColor(rgb: number): string {
  const r = (rgb >> 16) & 0xff;
  const g = (rgb >> 8) & 0xff;
  const b = rgb & 0xff;
  return `#${hexByte(r)}${hexByte(g)}${hexByte(b)}`;
}

export function resolveXtermPaletteColor(index: number, palette: XtermColorPalette): string {
  if (index >= 0 && index < 16) {
    const mapped: (string | undefined)[] = [
      palette.black,
      palette.red,
      palette.green,
      palette.yellow,
      palette.blue,
      palette.magenta,
      palette.cyan,
      palette.white,
      palette.brightBlack,
      palette.brightRed,
      palette.brightGreen,
      palette.brightYellow,
      palette.brightBlue,
      palette.brightMagenta,
      palette.brightCyan,
      palette.brightWhite,
    ];
    return mapped[index] || DEFAULT_ANSI_16[index];
  }
  if (index >= 16 && index <= 231) {
    const n = index - 16;
    const r = CUBE_LEVELS[Math.floor(n / 36) % 6];
    const g = CUBE_LEVELS[Math.floor(n / 6) % 6];
    const b = CUBE_LEVELS[n % 6];
    return `#${hexByte(r)}${hexByte(g)}${hexByte(b)}`;
  }
  if (index >= 232 && index <= 255) {
    const level = 8 + (index - 232) * 10;
    const h = hexByte(level);
    return `#${h}${h}${h}`;
  }
  return palette.foreground;
}

export interface MagnifierCellLike {
  isFgDefault(): boolean;
  isFgPalette(): boolean;
  isFgRGB(): boolean;
  getFgColor(): number;
  isBgDefault(): boolean;
  isBgPalette(): boolean;
  isBgRGB(): boolean;
  getBgColor(): number;
  isBold(): number | boolean;
  isItalic(): number | boolean;
  isDim(): number | boolean;
  isUnderline(): number | boolean;
  isStrikethrough(): number | boolean;
  isInverse(): number | boolean;
  isInvisible(): number | boolean;
}

export interface ResolvedCellStyle {
  fg: string;
  bg: string;
  hasExplicitBg: boolean;
  bold: boolean;
  italic: boolean;
  dim: boolean;
  underline: boolean;
  strikethrough: boolean;
  invisible: boolean;
}

export function resolveCellStyle(cell: MagnifierCellLike, palette: XtermColorPalette): ResolvedCellStyle {
  const bold = Boolean(cell.isBold());
  const italic = Boolean(cell.isItalic());
  const dim = Boolean(cell.isDim());
  const underline = Boolean(cell.isUnderline());
  const strikethrough = Boolean(cell.isStrikethrough());
  const inverse = Boolean(cell.isInverse());
  const invisible = Boolean(cell.isInvisible());

  let fg = palette.foreground;
  if (!cell.isFgDefault()) {
    if (cell.isFgRGB()) {
      fg = resolveXtermRgbColor(cell.getFgColor());
    } else if (cell.isFgPalette()) {
      fg = resolveXtermPaletteColor(cell.getFgColor(), palette);
    }
  }

  let bg = palette.background;
  let hasExplicitBg = false;
  if (!cell.isBgDefault()) {
    hasExplicitBg = true;
    if (cell.isBgRGB()) {
      bg = resolveXtermRgbColor(cell.getBgColor());
    } else if (cell.isBgPalette()) {
      bg = resolveXtermPaletteColor(cell.getBgColor(), palette);
    }
  }

  if (inverse) {
    const swappedFg = bg;
    const swappedBg = fg;
    fg = swappedFg;
    bg = swappedBg;
    hasExplicitBg = true;
  }

  return { fg, bg, hasExplicitBg, bold, italic, dim, underline, strikethrough, invisible };
}

export interface MagnifierSelectionRange {
  start: { x: number; y: number };
  end: { x: number; y: number };
}

/**
 * Matches xterm.js `getSelectionPosition()` semantics (start inclusive, end.x exclusive).
 */
export function isCellInSelection(
  col: number,
  bufferRow: number,
  selection: MagnifierSelectionRange | null,
): boolean {
  if (!selection) return false;
  const { start, end } = selection;
  if (bufferRow < start.y || bufferRow > end.y) return false;
  if (start.y === end.y) {
    return col >= start.x && col < end.x;
  }
  if (bufferRow === start.y) return col >= start.x;
  if (bufferRow === end.y) return col < end.x;
  return true;
}

// ─── Mobile Optical Viewport Zoom & Pan ───────────────────────────────────────

export const MOBILE_VIEW_ZOOM_MIN = 1.0;
export const MOBILE_VIEW_ZOOM_MAX = 3.0;
export const MOBILE_VIEW_ZOOM_SNAP_THRESHOLD = 1.06;
export const MOBILE_VIEW_ZOOM_STEP = 0.35;

export type MobilePinchMode = 'font' | 'view';

export interface MobileViewTransform {
  scale: number;
  panX: number;
  panY: number;
}

export const IDENTITY_VIEW_TRANSFORM: MobileViewTransform = {
  scale: 1,
  panX: 0,
  panY: 0,
};

export function normalizeMobilePinchMode(value: unknown): MobilePinchMode {
  return value === 'view' ? 'view' : 'font';
}

export interface TouchPoint2D {
  x: number;
  y: number;
}

export interface MultiTouchGeometry {
  x: number;
  y: number;
  spread: number;
}

/**
 * Computes centroid and mean radial spread for 2, 3, or more simultaneous touch points.
 * Spread is invariant to finger ordering and scales proportionally with pinch expansion
 * (for 2 fingers, spread equals half the distance, so ratios are identical).
 */
export function computeMultiTouchGeometry(points: readonly TouchPoint2D[]): MultiTouchGeometry {
  const n = points.length;
  if (n === 0) return { x: 0, y: 0, spread: 0 };
  let sumX = 0;
  let sumY = 0;
  for (let i = 0; i < n; i++) {
    sumX += points[i].x;
    sumY += points[i].y;
  }
  const x = sumX / n;
  const y = sumY / n;
  let sumDist = 0;
  for (let i = 0; i < n; i++) {
    sumDist += Math.hypot(points[i].x - x, points[i].y - y);
  }
  return { x, y, spread: sumDist / n };
}

/**
 * Clamps scale to `[1.0, 3.0]` and constrains `(panX, panY)` so the zoomed terminal
 * fills the viewport without exposing empty margins on any edge (assuming `transform-origin: 0 0`
 * and `transform: translate3d(panX, panY, 0) scale(scale)`).
 */
export function clampMobileViewTransform(
  transform: MobileViewTransform,
  viewportWidth: number,
  viewportHeight: number,
): MobileViewTransform {
  const rawScale = Number.isFinite(transform.scale) ? transform.scale : 1;
  const scale = Math.max(MOBILE_VIEW_ZOOM_MIN, Math.min(MOBILE_VIEW_ZOOM_MAX, rawScale));
  if (scale <= 1.001 || viewportWidth <= 0 || viewportHeight <= 0) {
    return { scale: 1, panX: 0, panY: 0 };
  }
  const minPanX = viewportWidth * (1 - scale);
  const minPanY = viewportHeight * (1 - scale);
  const panX = Math.max(minPanX, Math.min(0, Number.isFinite(transform.panX) ? transform.panX : 0));
  const panY = Math.max(minPanY, Math.min(0, Number.isFinite(transform.panY) ? transform.panY : 0));
  return { scale, panX, panY };
}

export interface StepMobileViewZoomInput {
  startTransform: MobileViewTransform;
  startSpread: number;
  startCentroid: TouchPoint2D;
  currentSpread: number;
  currentCentroid: TouchPoint2D;
  viewportLeft: number;
  viewportTop: number;
  viewportWidth: number;
  viewportHeight: number;
}

/**
 * Advances optical zoom and pan smoothly from a gesture start snapshot, pinning the
 * terminal content that started beneath `startCentroid` under `currentCentroid`.
 */
export function stepMobileViewZoom({
  startTransform,
  startSpread,
  startCentroid,
  currentSpread,
  currentCentroid,
  viewportLeft,
  viewportTop,
  viewportWidth,
  viewportHeight,
}: StepMobileViewZoomInput): MobileViewTransform {
  const safeStartScale = Math.max(MOBILE_VIEW_ZOOM_MIN, startTransform.scale || 1);
  const ratio = currentSpread / Math.max(12, startSpread);
  const nextScale = Math.max(MOBILE_VIEW_ZOOM_MIN, Math.min(MOBILE_VIEW_ZOOM_MAX, safeStartScale * ratio));

  if (nextScale <= 1.001) {
    return { scale: 1, panX: 0, panY: 0 };
  }

  // Unscaled local terminal coordinate originally under the fingers' centroid.
  const localX = (startCentroid.x - viewportLeft - startTransform.panX) / safeStartScale;
  const localY = (startCentroid.y - viewportTop - startTransform.panY) / safeStartScale;

  const panX = currentCentroid.x - viewportLeft - localX * nextScale;
  const panY = currentCentroid.y - viewportTop - localY * nextScale;

  return clampMobileViewTransform({ scale: nextScale, panX, panY }, viewportWidth, viewportHeight);
}

/**
 * Zooms cleanly around the visual center of the viewport (used by the `+` / `-` buttons
 * in the mobile optical zoom HUD).
 */
export function zoomMobileViewAroundCenter(
  current: MobileViewTransform,
  targetScale: number,
  viewportWidth: number,
  viewportHeight: number,
): MobileViewTransform {
  const cx = viewportWidth / 2;
  const cy = viewportHeight / 2;
  return stepMobileViewZoom({
    startTransform: current,
    startSpread: 100,
    startCentroid: { x: cx, y: cy },
    currentSpread: 100 * (targetScale / Math.max(1, current.scale || 1)),
    currentCentroid: { x: cx, y: cy },
    viewportLeft: 0,
    viewportTop: 0,
    viewportWidth,
    viewportHeight,
  });
}

export interface PanMobileViewResult {
  transform: MobileViewTransform;
  /**
   * Unused vertical finger delta (same sign as `deltaY`: positive = finger moved down,
   * negative = finger moved up) once vertical pan reaches the top or bottom edge of the
   * zoomed terminal, so callers can seamlessly spill into terminal scrollback.
   */
  overflowY: number;
}

/**
 * Pans a zoomed mobile terminal by finger movement `(deltaX, deltaY)` and reports any
 * vertical movement past the top/bottom edge so scrollback stays reachable while zoomed.
 */
export function panMobileViewTransform(
  current: MobileViewTransform,
  deltaX: number,
  deltaY: number,
  viewportWidth: number,
  viewportHeight: number,
): PanMobileViewResult {
  if (current.scale <= 1.001 || viewportWidth <= 0 || viewportHeight <= 0) {
    return { transform: { scale: 1, panX: 0, panY: 0 }, overflowY: deltaY };
  }
  const minPanX = viewportWidth * (1 - current.scale);
  const minPanY = viewportHeight * (1 - current.scale);

  const rawPanX = current.panX + deltaX;
  const rawPanY = current.panY + deltaY;

  const panX = Math.max(minPanX, Math.min(0, rawPanX));
  const panY = Math.max(minPanY, Math.min(0, rawPanY));

  const appliedY = panY - current.panY;
  const overflowY = deltaY - appliedY;

  return {
    transform: { scale: current.scale, panX, panY },
    overflowY: Math.abs(overflowY) < 0.01 ? 0 : overflowY,
  };
}

/**
 * Snaps tiny residual scales (< 1.06x) back to crisp 1.0x on gesture release.
 */
export function finalizeMobileViewTransform(
  transform: MobileViewTransform,
  viewportWidth: number,
  viewportHeight: number,
): MobileViewTransform {
  if (!Number.isFinite(transform.scale) || transform.scale < MOBILE_VIEW_ZOOM_SNAP_THRESHOLD) {
    return { scale: 1, panX: 0, panY: 0 };
  }
  return clampMobileViewTransform(transform, viewportWidth, viewportHeight);
}
