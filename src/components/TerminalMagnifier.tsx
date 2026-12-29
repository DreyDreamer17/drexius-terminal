import { useEffect, useRef, useState } from 'react';
import type { IDisposable, Terminal } from '@xterm/xterm';
import { bridge } from '../lib/bridge';
import { findSelectionWordBounds } from '../lib/mobileTerminal';
import { registry, type TerminalMagnifierSource } from '../lib/sessions';
import {
  MAGNIFIER_SIZE_PRESETS,
  clampMagnifierZoom,
  computeMagnifiedDragSelection,
  computeMagnifierLensBox,
  computeMagnifierWallpaperTransform,
  computeVisibleCellWindow,
  formatMagnifierZoom,
  isCellInSelection,
  resolveCellStyle,
  stepMagnifierZoom,
  type MagnifierCellLike,
  type MagnifierLensBox,
  type MagnifierSelectionRange,
  type MagnifierSizePreset,
  type XtermColorPalette,
} from '../lib/terminalMagnifier';
import { getTerminalWallpaperStyles, hexToRgba, isLightTheme, type DrexiusTheme } from '../lib/themes';

interface TerminalMagnifierProps {
  enabled: boolean;
  zoom: number;
  sizePreset: MagnifierSizePreset;
  followCursor: boolean;
  activePaneId: string | null;
  theme: DrexiusTheme;
  /** Changes when wallpaper/opacity/blur settings update so the lens redraws immediately. */
  wallpaperSignature?: string;
  /** Mirrors the user's Copy on Select preference for magnified drag selections. */
  copyOnSelect?: boolean;
  toast?: (msg: string) => void;
  /** Suppresses the lens while a modal dialog or overlay covers the terminal. */
  suppressed?: boolean;
  onZoomChange: (nextZoom: number) => void;
}

interface HitTarget {
  source: TerminalMagnifierSource;
  rect: DOMRect;
}

interface RenderedLensState {
  source: TerminalMagnifierSource;
  rect: DOMRect;
  box: MagnifierLensBox;
  focalX: number;
  focalY: number;
  focalCol: number;
  focalVRow: number;
  cellW: number;
  cellH: number;
  magCellW: number;
  magCellH: number;
  zoom: number;
}

interface ActiveLensSelectionDrag {
  source: TerminalMagnifierSource;
  rect: DOMRect;
  lockedBox: MagnifierLensBox;
  lockedFocalX: number;
  lockedFocalY: number;
  lockedFocalCol: number;
  lockedFocalVRow: number;
  anchorClientX: number;
  anchorClientY: number;
  anchorCol: number;
  anchorVRow: number;
  viewportY: number;
  cellW: number;
  cellH: number;
  magCellW: number;
  magCellH: number;
  dragMode: 'char' | 'word' | 'line';
  wordAnchor?: { left: number; right: number; row: number };
  lineAnchorRow?: number;
  moved: boolean;
  caret: { col: number; vrow: number } | null;
}

interface ParkedLensView {
  source: TerminalMagnifierSource;
  box: MagnifierLensBox;
  focalX: number;
  focalY: number;
  focalCol: number;
  focalVRow: number;
}

const MOUSE_WAKE_DISTANCE_PX = 6;
const PARKED_WAKE_DISTANCE_PX = 8;
const DRAG_THRESHOLD_PX = 4;
const LENS_VIEWPORT_MARGIN = 12;

function isScreenVisible(el: HTMLElement): boolean {
  if (!el.isConnected) return false;
  if (el.offsetParent === null) return false;
  const style = window.getComputedStyle(el);
  if (style.visibility === 'hidden' || style.opacity === '0') return false;
  const rect = el.getBoundingClientRect();
  return rect.width >= 40 && rect.height >= 40;
}

function findSourceAtPoint(clientX: number, clientY: number): HitTarget | null {
  for (const live of registry.all()) {
    const source = live.getMagnifierSource?.();
    if (!source || !isScreenVisible(source.screenEl)) continue;
    const rect = source.screenEl.getBoundingClientRect();
    if (
      clientX >= rect.left &&
      clientX <= rect.right &&
      clientY >= rect.top &&
      clientY <= rect.bottom
    ) {
      return { source, rect };
    }
  }
  return null;
}

function findActiveSource(activePaneId: string | null): HitTarget | null {
  if (activePaneId) {
    const live = registry.get(activePaneId);
    const source = live?.getMagnifierSource?.();
    if (source && isScreenVisible(source.screenEl)) {
      return { source, rect: source.screenEl.getBoundingClientRect() };
    }
  }
  for (const live of registry.all()) {
    const source = live.getMagnifierSource?.();
    if (source && isScreenVisible(source.screenEl)) {
      return { source, rect: source.screenEl.getBoundingClientRect() };
    }
  }
  return null;
}

function cursorClientPoint(source: TerminalMagnifierSource, rect: DOMRect): { x: number; y: number } {
  const { term } = source;
  const cols = Math.max(1, term.cols);
  const rows = Math.max(1, term.rows);
  const cellW = rect.width / cols;
  const cellH = rect.height / rows;
  const buf = term.buffer.active;
  const cursorCol = Math.max(0, Math.min(cols - 1, buf.cursorX));
  const cursorAbsRow = buf.baseY + buf.cursorY;
  const cursorVRow = Math.max(0, Math.min(rows - 1, cursorAbsRow - buf.viewportY));
  return {
    x: rect.left + (cursorCol + 0.5) * cellW,
    y: rect.top + (cursorVRow + 0.5) * cellH,
  };
}

function computeBoldWeight(baseWeight: string): string {
  const n = Number(baseWeight);
  if (Number.isFinite(n)) {
    return String(Math.min(800, Math.max(700, n + 200)));
  }
  return '700';
}

/**
 * Crisp, click-through vector magnifying lens that follows the mouse cursor (or active
 * typing cursor) across all visible terminal panes. Renders directly from xterm's cell
 * buffer onto a high-DPI 2D canvas so magnified glyphs stay razor-sharp at any zoom
 * level across WebGL2 and DOM renderers with zero PTY reflow.
 */
export function TerminalMagnifier({
  enabled,
  zoom,
  sizePreset,
  followCursor,
  activePaneId,
  theme,
  wallpaperSignature,
  copyOnSelect = false,
  toast,
  suppressed = false,
  onZoomChange,
}: TerminalMagnifierProps) {
  const frameRef = useRef<HTMLDivElement>(null);
  const wpImageRef = useRef<HTMLDivElement>(null);
  const wpOverlayRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const lastWallpaperUrlRef = useRef<string>('');

  const [visible, setVisible] = useState(false);
  const [followMode, setFollowMode] = useState<'mouse' | 'cursor' | 'selecting'>('cursor');
  const [zoomFlash, setZoomFlash] = useState(false);

  const zoomRef = useRef(clampMagnifierZoom(zoom));
  zoomRef.current = clampMagnifierZoom(zoom);
  const sizeSpec = MAGNIFIER_SIZE_PRESETS[sizePreset] ?? MAGNIFIER_SIZE_PRESETS.medium;
  const sizeRef = useRef(sizeSpec);
  sizeRef.current = sizeSpec;
  const followCursorRef = useRef(followCursor);
  followCursorRef.current = followCursor;
  const activePaneIdRef = useRef(activePaneId);
  activePaneIdRef.current = activePaneId;
  const copyOnSelectRef = useRef(copyOnSelect);
  copyOnSelectRef.current = copyOnSelect;
  const toastRef = useRef(toast);
  toastRef.current = toast;
  const suppressedRef = useRef(suppressed);
  suppressedRef.current = suppressed;
  const onZoomChangeRef = useRef(onZoomChange);
  onZoomChangeRef.current = onZoomChange;

  const visibleRef = useRef(false);
  const modeRef = useRef<'mouse' | 'cursor' | 'parked'>('cursor');
  const pointerRef = useRef<{ x: number; y: number; hasMoved: boolean }>({ x: 0, y: 0, hasMoved: false });
  const cursorAnchorMouseRef = useRef<{ x: number; y: number } | null>(null);
  const lastRenderRef = useRef<RenderedLensState | null>(null);
  const selectionDragRef = useRef<ActiveLensSelectionDrag | null>(null);
  const parkedViewRef = useRef<ParkedLensView | null>(null);
  const subscribedTermRef = useRef<Terminal | null>(null);
  const termDisposablesRef = useRef<IDisposable[]>([]);
  const rafRef = useRef<number>(0);
  const scheduleDrawRef = useRef<() => void>(() => {});
  const zoomFlashTimerRef = useRef<number>(0);

  useEffect(() => {
    if (!enabled) {
      setVisible(false);
      visibleRef.current = false;
      return;
    }

    // Start focused on the active pane's cursor so activating via button or shortcut
    // immediately presents the lens right on the prompt.
    modeRef.current = 'cursor';
    parkedViewRef.current = null;
    selectionDragRef.current = null;
    lastRenderRef.current = null;
    setFollowMode('cursor');
    cursorAnchorMouseRef.current = pointerRef.current.hasMoved
      ? { x: pointerRef.current.x, y: pointerRef.current.y }
      : null;

    const setVis = (next: boolean) => {
      if (visibleRef.current !== next) {
        visibleRef.current = next;
        setVisible(next);
      }
    };

    const setMode = (next: 'mouse' | 'cursor' | 'parked', uiBadge?: 'mouse' | 'cursor' | 'selecting') => {
      modeRef.current = next;
      const badge = uiBadge ?? (next === 'cursor' ? 'cursor' : 'mouse');
      setFollowMode((prev) => (prev === badge ? prev : badge));
    };

    const clearTermListeners = () => {
      for (const d of termDisposablesRef.current) {
        try {
          d.dispose();
        } catch {}
      }
      termDisposablesRef.current = [];
      subscribedTermRef.current = null;
    };

    const ensureTermListeners = (term: Terminal) => {
      if (subscribedTermRef.current === term) return;
      clearTermListeners();
      subscribedTermRef.current = term;
      termDisposablesRef.current = [
        term.onRender(() => scheduleDraw()),
        term.onScroll(() => scheduleDraw()),
        term.onSelectionChange(() => scheduleDraw()),
        term.onCursorMove(() => scheduleDraw()),
      ];
    };

    const drawFrame = () => {
      rafRef.current = 0;
      const frame = frameRef.current;
      const canvas = canvasRef.current;
      if (!frame || !canvas || suppressedRef.current) {
        setVis(false);
        return;
      }

      let hit: HitTarget | null = null;
      let focalX = 0;
      let focalY = 0;
      let lockedBox: MagnifierLensBox | null = null;

      const activeDrag = selectionDragRef.current;
      const parked = parkedViewRef.current;

      if (activeDrag && isScreenVisible(activeDrag.source.screenEl)) {
        hit = { source: activeDrag.source, rect: activeDrag.source.screenEl.getBoundingClientRect() };
        focalX = activeDrag.lockedFocalX;
        focalY = activeDrag.lockedFocalY;
        lockedBox = activeDrag.lockedBox;
      } else if (modeRef.current === 'parked' && parked && isScreenVisible(parked.source.screenEl)) {
        hit = { source: parked.source, rect: parked.source.screenEl.getBoundingClientRect() };
        focalX = parked.focalX;
        focalY = parked.focalY;
        lockedBox = parked.box;
      } else if (modeRef.current === 'mouse') {
        hit = findSourceAtPoint(pointerRef.current.x, pointerRef.current.y);
        if (!hit) {
          lastRenderRef.current = null;
          setVis(false);
          return;
        }
        focalX = pointerRef.current.x;
        focalY = pointerRef.current.y;
      } else {
        hit = findActiveSource(activePaneIdRef.current);
        if (!hit) {
          lastRenderRef.current = null;
          setVis(false);
          return;
        }
        const pt = cursorClientPoint(hit.source, hit.rect);
        focalX = pt.x;
        focalY = pt.y;
      }

      const { source, rect } = hit;
      const { term } = source;
      if (!term.cols || !term.rows || rect.width < 10 || rect.height < 10) {
        lastRenderRef.current = null;
        setVis(false);
        return;
      }

      ensureTermListeners(term);

      const curZoom = zoomRef.current;
      const spec = sizeRef.current;
      const headerEl = document.querySelector('header');
      const headerBottom =
        headerEl && headerEl.offsetParent !== null
          ? Math.ceil(headerEl.getBoundingClientRect().bottom) + 6
          : LENS_VIEWPORT_MARGIN;
      const box =
        lockedBox ??
        computeMagnifierLensBox({
          focalX,
          focalY,
          lensWidth: spec.width,
          lensHeight: spec.height,
          viewportWidth: window.innerWidth,
          viewportHeight: window.innerHeight,
          margin: LENS_VIEWPORT_MARGIN,
          minTop: headerBottom,
        });

      frame.style.transform = `translate3d(${box.left}px, ${box.top}px, 0)`;
      frame.style.width = `${box.width}px`;
      frame.style.height = `${box.height}px`;

      const dpr = Math.max(1, Math.min(3, window.devicePixelRatio || 1));
      const targetCanvasW = Math.round(box.width * dpr);
      const targetCanvasH = Math.round(box.height * dpr);
      // Compare directly against the live canvas element's intrinsic size so a freshly
      // mounted <canvas> (after toggling the lens off and back on) never stays at 300×150.
      if (canvas.width !== targetCanvasW || canvas.height !== targetCanvasH) {
        canvas.width = targetCanvasW;
        canvas.height = targetCanvasH;
      }

      const ctx = canvas.getContext('2d');
      if (!ctx) return;

      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

      const light = isLightTheme(source.theme);
      const baseBg = source.theme.xterm.background || (light ? '#eff1f5' : '#0b101b');
      const palette: XtermColorPalette = {
        ...source.theme.xterm,
        background: baseBg,
        foreground: source.theme.xterm.foreground || (light ? '#0f172a' : '#e2e8f0'),
      };
      const accent = source.theme.accent || '#22d3ee';

      // Sync magnified wallpaper Layer 0 + tinted scrim Layer 1 when a terminal wallpaper is active.
      const hasWallpaper = Boolean(source.terminalWallpaper);
      const wpImageEl = wpImageRef.current;
      const wpOverlayEl = wpOverlayRef.current;
      const wpTargetEl = source.wallpaperEl ?? source.paneEl ?? source.screenEl;

      if (hasWallpaper && wpImageEl && wpOverlayEl && wpTargetEl) {
        const wpRect = wpTargetEl.getBoundingClientRect();
        const wpTx = computeMagnifierWallpaperTransform({
          focalX,
          focalY,
          lensWidth: box.width,
          lensHeight: box.height,
          zoom: curZoom,
          wallpaperRect: {
            left: wpRect.left,
            top: wpRect.top,
            width: wpRect.width,
            height: wpRect.height,
          },
        });
        const wpStyles = getTerminalWallpaperStyles({
          terminalWallpaper: source.terminalWallpaper,
          wallpaperOpacity: source.wallpaperOpacity,
          terminalOpacity: source.terminalOpacity,
          terminalBlur: source.terminalBlur,
          background: baseBg,
          overlayZIndex: 0,
        });
        if (
          !wpImageEl.style.backgroundImage ||
          wpImageEl.style.backgroundImage === 'none' ||
          lastWallpaperUrlRef.current !== source.terminalWallpaper
        ) {
          wpImageEl.style.backgroundImage = wpStyles.layer0Style.backgroundImage;
          lastWallpaperUrlRef.current = source.terminalWallpaper || '';
        }
        wpImageEl.style.display = 'block';
        wpImageEl.style.width = `${wpTx.width}px`;
        wpImageEl.style.height = `${wpTx.height}px`;
        wpImageEl.style.opacity = String(wpStyles.layer0Style.opacity);
        wpImageEl.style.filter = wpStyles.layer0Style.filter ?? 'none';
        wpImageEl.style.transform = `translate3d(${wpTx.left}px, ${wpTx.top}px, 0) scale(${wpTx.scale})`;

        wpOverlayEl.style.display = wpStyles.showOverlay ? 'block' : 'none';
        wpOverlayEl.style.backgroundColor = wpStyles.layer1Style.backgroundColor;

        // Clear canvas transparently so the optically magnified wallpaper shows cleanly behind the vector glyphs.
        ctx.clearRect(0, 0, box.width, box.height);
      } else {
        if (wpImageEl) {
          wpImageEl.style.display = 'none';
          if (lastWallpaperUrlRef.current) {
            wpImageEl.style.backgroundImage = 'none';
            lastWallpaperUrlRef.current = '';
          }
        }
        if (wpOverlayEl) wpOverlayEl.style.display = 'none';
        // Solid terminal background for crisp high-contrast legibility when no wallpaper is configured.
        ctx.fillStyle = baseBg;
        ctx.fillRect(0, 0, box.width, box.height);
      }

      const cellW = rect.width / term.cols;
      const cellH = rect.height / term.rows;
      const magCellW = cellW * curZoom;
      const magCellH = cellH * curZoom;
      const magFontSize = source.fontSize * curZoom;

      const focalCol = (focalX - rect.left) / cellW;
      const focalVRow = (focalY - rect.top) / cellH;

      lastRenderRef.current = {
        source,
        rect,
        box,
        focalX,
        focalY,
        focalCol,
        focalVRow,
        cellW,
        cellH,
        magCellW,
        magCellH,
        zoom: curZoom,
      };

      // Dim any out-of-bounds area beyond the pane (when wallpaper is active) or terminal edges.
      const boundsRect = hasWallpaper && source.paneEl ? source.paneEl.getBoundingClientRect() : rect;
      const boundLeftPx = hasWallpaper
        ? box.width / 2 + (boundsRect.left - focalX) * curZoom
        : box.width / 2 - focalCol * magCellW;
      const boundTopPx = hasWallpaper
        ? box.height / 2 + (boundsRect.top - focalY) * curZoom
        : box.height / 2 - focalVRow * magCellH;
      const boundRightPx = hasWallpaper
        ? boundLeftPx + boundsRect.width * curZoom
        : boundLeftPx + term.cols * magCellW;
      const boundBottomPx = hasWallpaper
        ? boundTopPx + boundsRect.height * curZoom
        : boundTopPx + term.rows * magCellH;

      const outShade = light ? 'rgba(15, 23, 42, 0.06)' : 'rgba(0, 0, 0, 0.34)';
      ctx.fillStyle = outShade;
      if (boundLeftPx > 0) ctx.fillRect(0, 0, Math.min(box.width, boundLeftPx), box.height);
      if (boundRightPx < box.width) ctx.fillRect(Math.max(0, boundRightPx), 0, box.width - Math.max(0, boundRightPx), box.height);
      const midLeft = Math.max(0, boundLeftPx);
      const midWidth = Math.max(0, Math.min(box.width, boundRightPx) - midLeft);
      if (midWidth > 0) {
        if (boundTopPx > 0) ctx.fillRect(midLeft, 0, midWidth, Math.min(box.height, boundTopPx));
        if (boundBottomPx < box.height) ctx.fillRect(midLeft, Math.max(0, boundBottomPx), midWidth, box.height - Math.max(0, boundBottomPx));
      }

      const buf = term.buffer.active;
      const rawSelection = term.hasSelection() ? term.getSelectionPosition() : null;
      const selection: MagnifierSelectionRange | null = rawSelection
        ? {
            start: { x: rawSelection.start.x, y: rawSelection.start.y },
            end: { x: rawSelection.end.x, y: rawSelection.end.y },
          }
        : null;
      const selectionBg = palette.selectionBackground || hexToRgba(accent, light ? 0.28 : 0.34);

      const win = computeVisibleCellWindow({
        focalCol,
        focalVRow,
        lensWidth: box.width,
        lensHeight: box.height,
        magCellW,
        magCellH,
        cols: term.cols,
        rows: term.rows,
      });

      const baseWeight = source.fontWeight || '400';
      const boldWeight = computeBoldWeight(baseWeight);
      const fontFamily = source.fontFamily;
      let lastFont = '';

      ctx.textBaseline = 'middle';
      ctx.textAlign = 'left';

      const reusableCell = buf.getNullCell();

      for (let vrow = win.startVRow; vrow <= win.endVRow; vrow++) {
        const bufferRow = buf.viewportY + vrow;
        const line = buf.getLine(bufferRow);
        if (!line) continue;

        const drawY = box.height / 2 + (vrow - focalVRow) * magCellH;

        for (let col = win.startCol; col <= win.endCol; col++) {
          const cell = line.getCell(col, reusableCell);
          if (!cell) continue;
          const widthUnits = cell.getWidth();
          if (widthUnits === 0) continue; // second half of a wide glyph

          const drawX = box.width / 2 + (col - focalCol) * magCellW;
          const spanW = magCellW * widthUnits;
          const style = resolveCellStyle(cell as unknown as MagnifierCellLike, palette);
          const selected = isCellInSelection(col, bufferRow, selection);

          if (style.hasExplicitBg) {
            ctx.fillStyle = style.bg;
            ctx.fillRect(Math.floor(drawX), Math.floor(drawY), Math.ceil(spanW) + 0.5, Math.ceil(magCellH) + 0.5);
          }

          if (selected) {
            ctx.fillStyle = selectionBg;
            ctx.fillRect(Math.floor(drawX), Math.floor(drawY), Math.ceil(spanW) + 0.5, Math.ceil(magCellH) + 0.5);
          }

          const chars = cell.getChars();
          if (chars && chars !== ' ' && !style.invisible) {
            const weight = style.bold ? boldWeight : baseWeight;
            const font = `${style.italic ? 'italic ' : ''}${weight} ${magFontSize}px ${fontFamily}`;
            if (font !== lastFont) {
              ctx.font = font;
              lastFont = font;
            }
            ctx.fillStyle = style.fg;
            if (style.dim) ctx.globalAlpha = 0.55;
            ctx.fillText(chars, drawX, drawY + magCellH * 0.52);
            if (style.dim) ctx.globalAlpha = 1;
          }

          if (style.underline && !style.invisible) {
            ctx.fillStyle = style.fg;
            const ulThick = Math.max(1, curZoom * 0.65);
            ctx.fillRect(drawX, drawY + magCellH - ulThick - 1, spanW, ulThick);
          }

          if (style.strikethrough && !style.invisible) {
            ctx.fillStyle = style.fg;
            const stThick = Math.max(1, curZoom * 0.6);
            ctx.fillRect(drawX, drawY + magCellH * 0.52, spanW, stThick);
          }
        }
      }

      // Render the live terminal cursor if it falls inside the visible lens window.
      const cursorAbsRow = buf.baseY + buf.cursorY;
      const cursorVRow = cursorAbsRow - buf.viewportY;
      if (
        cursorVRow >= win.startVRow &&
        cursorVRow <= win.endVRow &&
        buf.cursorX >= win.startCol &&
        buf.cursorX <= win.endCol
      ) {
        const cx = box.width / 2 + (buf.cursorX - focalCol) * magCellW;
        const cy = box.height / 2 + (cursorVRow - focalVRow) * magCellH;
        const cursorColor = palette.cursor || accent;
        ctx.fillStyle = cursorColor;

        if (source.cursorStyle === 'bar') {
          const barW = Math.max(2, Math.round(2 * curZoom));
          ctx.fillRect(cx, cy + 1, barW, Math.max(2, magCellH - 2));
        } else if (source.cursorStyle === 'underline') {
          const barH = Math.max(2, Math.round(2 * curZoom));
          ctx.fillRect(cx, cy + magCellH - barH, magCellW, barH);
        } else {
          ctx.save();
          ctx.globalAlpha = 0.72;
          ctx.fillRect(cx, cy, magCellW, magCellH);
          ctx.restore();
          // Re-draw character underneath block cursor with high contrast.
          const cLine = buf.getLine(cursorAbsRow);
          const cCell = cLine?.getCell(buf.cursorX, reusableCell);
          const cChar = cCell?.getChars();
          if (cChar && cChar !== ' ') {
            ctx.font = `${baseWeight} ${magFontSize}px ${fontFamily}`;
            ctx.fillStyle = baseBg;
            ctx.fillText(cChar, cx, cy + magCellH * 0.52);
          }
        }
      }

      // While actively dragging a magnified selection, render a crisp vertical caret at the
      // selection endpoint so character boundaries are unmistakably clear.
      if (activeDrag?.caret) {
        const caretX = box.width / 2 + (activeDrag.caret.col - focalCol) * magCellW;
        const caretY = box.height / 2 + (activeDrag.caret.vrow - focalVRow) * magCellH;
        ctx.save();
        ctx.fillStyle = accent;
        ctx.fillRect(Math.round(caretX) - 1, Math.round(caretY) + 1, 2.5, Math.max(4, Math.round(magCellH) - 2));
        ctx.restore();
      } else {
        // Subtle hovered-cell highlight (only when hovering a non-blank character so empty space stays clean).
        const focusColInt = Math.floor(focalCol);
        const focusRowInt = Math.floor(focalVRow);
        if (focusColInt >= 0 && focusColInt < term.cols && focusRowInt >= 0 && focusRowInt < term.rows) {
          const focusLine = buf.getLine(buf.viewportY + focusRowInt);
          const focusCell = focusLine?.getCell(focusColInt, reusableCell);
          const focusChar = focusCell?.getChars() ?? '';
          if (focusChar.trim().length > 0) {
            const hx = box.width / 2 + (focusColInt - focalCol) * magCellW;
            const hy = box.height / 2 + (focusRowInt - focalVRow) * magCellH;
            const fw = magCellW * Math.max(1, focusCell?.getWidth() ?? 1);
            ctx.save();
            ctx.fillStyle = hexToRgba(accent, light ? 0.1 : 0.08);
            ctx.fillRect(Math.round(hx), Math.round(hy), Math.round(fw), Math.round(magCellH));
            ctx.strokeStyle = hexToRgba(accent, light ? 0.28 : 0.22);
            ctx.lineWidth = 1;
            ctx.strokeRect(Math.round(hx) + 0.5, Math.round(hy) + 0.5, Math.round(fw) - 1, Math.round(magCellH) - 1);
            ctx.restore();
          }
        }
      }

      // Delicate optical center ticks at the perimeter of the lens center — never overlaps text.
      const cxMid = Math.round(box.width / 2) + 0.5;
      const cyMid = Math.round(box.height / 2) + 0.5;
      ctx.save();
      ctx.strokeStyle = hexToRgba(accent, light ? 0.42 : 0.36);
      ctx.lineWidth = 1.25;
      ctx.beginPath();
      // Top & bottom hairline notches on bezel
      ctx.moveTo(cxMid, 0);
      ctx.lineTo(cxMid, 6);
      ctx.moveTo(cxMid, box.height - 6);
      ctx.lineTo(cxMid, box.height);
      // Left & right hairline notches on bezel
      ctx.moveTo(0, cyMid);
      ctx.lineTo(6, cyMid);
      ctx.moveTo(box.width - 6, cyMid);
      ctx.lineTo(box.width, cyMid);
      ctx.stroke();
      ctx.restore();

      setVis(true);
    };

    const scheduleDraw = () => {
      if (rafRef.current) return;
      rafRef.current = requestAnimationFrame(drawFrame);
    };
    scheduleDrawRef.current = scheduleDraw;

    const findWordAt = (term: Terminal, absRow: number, col: number) => {
      const line = term.buffer.active.getLine(absRow);
      if (!line) return null;
      return findSelectionWordBounds(
        (c) => line.getCell(c)?.getChars() ?? '',
        term.cols,
        col,
        (c) => line.getCell(c)?.getWidth() ?? 1,
      );
    };

    const onMouseDown = (e: MouseEvent) => {
      if (e.button !== 0 || e.ctrlKey || e.metaKey || suppressedRef.current) return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        typeof target.closest === 'function' &&
        target.closest(
          'button, input, select, a, textarea:not(.xterm-helper-textarea), [role="menu"], [role="dialog"], [role="separator"], [draggable="true"], [data-dropdown-index]',
        )
      ) {
        return;
      }

      const last = lastRenderRef.current;
      const hitUnderCursor = findSourceAtPoint(e.clientX, e.clientY);

      // Determine whether the user clicked inside an already-visible parked/cursor lens
      // on the terminal itself (never intercepting clicks on adjacent panels or splitters).
      const targetInLastTerminal =
        !!last &&
        !!target &&
        (last.source.screenEl.contains(target) || !!last.source.paneEl?.contains(target));
      const insideLastLens =
        targetInLastTerminal &&
        visibleRef.current &&
        isScreenVisible(last.source.screenEl) &&
        e.clientX >= last.box.left &&
        e.clientX <= last.box.left + last.box.width &&
        e.clientY >= last.box.top &&
        e.clientY <= last.box.top + last.box.height;

      const useParkedMapping =
        insideLastLens && (modeRef.current === 'parked' || modeRef.current === 'cursor');

      const source = useParkedMapping ? last!.source : hitUnderCursor?.source;
      const rect = useParkedMapping
        ? last!.source.screenEl.getBoundingClientRect()
        : hitUnderCursor?.rect;
      if (!source || !rect || rect.width < 10 || rect.height < 10) return;

      const { term } = source;
      if (!term.cols || !term.rows) return;

      // Respect mouse-tracking TUIs (htop, vim, tmux, opencode) unless Shift or Alt forces text selection.
      const tuiMouse = (term.modes.mouseTrackingMode ?? 'none') !== 'none';
      if (tuiMouse && !e.shiftKey && !e.altKey) return;

      e.preventDefault();
      e.stopPropagation();

      source.focusPane?.();
      term.focus();

      const curZoom = zoomRef.current;
      const cellW = rect.width / term.cols;
      const cellH = rect.height / term.rows;
      const magCellW = cellW * curZoom;
      const magCellH = cellH * curZoom;

      let anchorCol: number;
      let anchorVRow: number;
      let lockedFocalX: number;
      let lockedFocalY: number;
      let lockedBox: MagnifierLensBox;

      if (useParkedMapping && last) {
        // Click landed directly on magnified text inside a parked lens: map the clicked point
        // using the lens's exact inverse optical projection so WYSIWYG clicking works cleanly!
        anchorCol = Math.max(
          0,
          Math.min(term.cols, last.focalCol + (e.clientX - (last.box.left + last.box.width / 2)) / last.magCellW),
        );
        anchorVRow = Math.max(
          0,
          Math.min(term.rows - 0.001, last.focalVRow + (e.clientY - (last.box.top + last.box.height / 2)) / last.magCellH),
        );
        lockedFocalX = last.focalX;
        lockedFocalY = last.focalY;
        lockedBox = last.box;
      } else {
        anchorCol = Math.max(0, Math.min(term.cols, (e.clientX - rect.left) / cellW));
        anchorVRow = Math.max(0, Math.min(term.rows - 0.001, (e.clientY - rect.top) / cellH));
        lockedFocalX = e.clientX;
        lockedFocalY = e.clientY;
        const headerEl = document.querySelector('header');
        const headerBottom =
          headerEl && headerEl.offsetParent !== null
            ? Math.ceil(headerEl.getBoundingClientRect().bottom) + 6
            : LENS_VIEWPORT_MARGIN;
        lockedBox = computeMagnifierLensBox({
          focalX: lockedFocalX,
          focalY: lockedFocalY,
          lensWidth: sizeRef.current.width,
          lensHeight: sizeRef.current.height,
          viewportWidth: window.innerWidth,
          viewportHeight: window.innerHeight,
          margin: LENS_VIEWPORT_MARGIN,
          minTop: headerBottom,
        });
      }

      const buf = term.buffer.active;
      const viewportY = buf.viewportY;
      const anchorAbsRow = Math.max(
        0,
        Math.min(Math.max(0, buf.length - 1), viewportY + Math.floor(anchorVRow)),
      );

      let dragMode: 'char' | 'word' | 'line' = 'char';
      let wordAnchor: { left: number; right: number; row: number } | undefined;
      let lineAnchorRow: number | undefined;

      if (e.detail >= 3) {
        dragMode = 'line';
        lineAnchorRow = anchorAbsRow;
        term.selectLines(anchorAbsRow, anchorAbsRow);
      } else if (e.detail === 2) {
        dragMode = 'word';
        const bounds = findWordAt(term, anchorAbsRow, Math.floor(anchorCol));
        if (bounds) {
          wordAnchor = { left: bounds.left, right: bounds.right, row: anchorAbsRow };
          term.select(bounds.left, anchorAbsRow, bounds.right - bounds.left + 1);
        } else {
          term.clearSelection();
        }
      } else {
        term.clearSelection();
      }

      parkedViewRef.current = null;
      selectionDragRef.current = {
        source,
        rect,
        lockedBox,
        lockedFocalX,
        lockedFocalY,
        lockedFocalCol: (lockedFocalX - rect.left) / cellW,
        lockedFocalVRow: (lockedFocalY - rect.top) / cellH,
        anchorClientX: e.clientX,
        anchorClientY: e.clientY,
        anchorCol,
        anchorVRow,
        viewportY,
        cellW,
        cellH,
        magCellW,
        magCellH,
        dragMode,
        wordAnchor,
        lineAnchorRow,
        moved: false,
        caret: null,
      };
      setMode('mouse', 'selecting');
      scheduleDraw();
    };

    const finishSelectionDrag = (clientX: number, clientY: number, cancelled = false) => {
      const drag = selectionDragRef.current;
      if (!drag) return;
      selectionDragRef.current = null;

      const { term } = drag.source;
      const hadSelectionInteraction = !cancelled && (drag.moved || drag.dragMode !== 'char');

      if (hadSelectionInteraction) {
        // Keep the lens calmly parked over the completed selection until the user moves
        // the mouse away so they can verify or copy without a sudden jump.
        parkedViewRef.current = {
          source: drag.source,
          box: drag.lockedBox,
          focalX: drag.lockedFocalX,
          focalY: drag.lockedFocalY,
          focalCol: drag.lockedFocalCol,
          focalVRow: drag.lockedFocalVRow,
        };
        cursorAnchorMouseRef.current = { x: clientX, y: clientY };
        setMode('parked', 'mouse');

        if (copyOnSelectRef.current && term.hasSelection()) {
          const sel = term.getSelection();
          if (sel && sel.trim().length > 0) {
            bridge
              .writeClipboard(sel)
              .then(() => toastRef.current?.('Copied to clipboard'))
              .catch(() => {});
            bridge
              .addClipboardHistory(sel, `Terminal (${drag.source.hostLabel || 'Local'})`)
              .catch(() => {});
          }
        }
      } else {
        parkedViewRef.current = null;
        pointerRef.current = { x: clientX, y: clientY, hasMoved: true };
        setMode('mouse', 'mouse');
      }
      scheduleDraw();
    };

    const onMouseUp = (e: MouseEvent) => {
      if (!selectionDragRef.current) return;
      e.preventDefault();
      e.stopPropagation();
      finishSelectionDrag(e.clientX, e.clientY, false);
    };

    const onWindowBlur = () => {
      if (selectionDragRef.current) {
        finishSelectionDrag(pointerRef.current.x, pointerRef.current.y, true);
      }
    };

    const onMouseMove = (e: MouseEvent) => {
      pointerRef.current = { x: e.clientX, y: e.clientY, hasMoved: true };

      const drag = selectionDragRef.current;
      if (drag) {
        if ((e.buttons & 1) === 0) {
          finishSelectionDrag(e.clientX, e.clientY, false);
          return;
        }
        e.preventDefault();
        e.stopPropagation();

        const { term } = drag.source;
        const buf = term.buffer.active;
        const dist = Math.hypot(e.clientX - drag.anchorClientX, e.clientY - drag.anchorClientY);
        if (!drag.moved && dist < DRAG_THRESHOLD_PX) return;
        drag.moved = true;

        const res = computeMagnifiedDragSelection({
          anchorClientX: drag.anchorClientX,
          anchorClientY: drag.anchorClientY,
          currentClientX: e.clientX,
          currentClientY: e.clientY,
          anchorCol: drag.anchorCol,
          anchorVRow: drag.anchorVRow,
          viewportY: drag.viewportY,
          magCellW: drag.magCellW,
          magCellH: drag.magCellH,
          cols: term.cols,
          rows: term.rows,
          bufferLength: buf.length,
        });

        if (drag.dragMode === 'line' && drag.lineAnchorRow !== undefined) {
          const curAbsRow = Math.max(
            0,
            Math.min(Math.max(0, buf.length - 1), drag.viewportY + res.caretVRow),
          );
          term.selectLines(
            Math.min(drag.lineAnchorRow, curAbsRow),
            Math.max(drag.lineAnchorRow, curAbsRow),
          );
          drag.caret = null;
        } else if (drag.dragMode === 'word' && drag.wordAnchor) {
          const curAbsRow = Math.max(
            0,
            Math.min(Math.max(0, buf.length - 1), drag.viewportY + res.caretVRow),
          );
          const curColInt = Math.max(0, Math.min(term.cols - 1, Math.floor(res.currentCol)));
          const curWord = findWordAt(term, curAbsRow, curColInt);
          const curLeft = curWord ? curWord.left : curColInt;
          const curRight = curWord ? curWord.right : curColInt;
          const anchor = drag.wordAnchor;
          if (curAbsRow > anchor.row || (curAbsRow === anchor.row && curRight >= anchor.right)) {
            const len = (curAbsRow - anchor.row) * term.cols + (curRight - anchor.left) + 1;
            term.select(anchor.left, anchor.row, Math.max(1, len));
          } else {
            const len = (anchor.row - curAbsRow) * term.cols + (anchor.right - curLeft) + 1;
            term.select(curLeft, curAbsRow, Math.max(1, len));
          }
          drag.caret = null;
        } else {
          if (res.length > 0) {
            term.select(res.startCol, res.startRow, res.length);
          } else {
            term.clearSelection();
          }
          drag.caret = { col: res.caretCol, vrow: res.caretVRow };
        }

        // Gently keep the selection tip inside the locked lens if the user drags past its bezel.
        const marginCols = Math.max(1.5, drag.lockedBox.width / (drag.magCellW * 8));
        const halfVisibleCols = drag.lockedBox.width / (2 * drag.magCellW);
        const minVisCol = drag.lockedFocalCol - halfVisibleCols + marginCols;
        const maxVisCol = drag.lockedFocalCol + halfVisibleCols - marginCols;
        if (res.caretCol < minVisCol) {
          drag.lockedFocalCol = Math.max(0, res.caretCol + halfVisibleCols - marginCols);
          drag.lockedFocalX = drag.rect.left + drag.lockedFocalCol * drag.cellW;
        } else if (res.caretCol > maxVisCol) {
          drag.lockedFocalCol = Math.min(term.cols, res.caretCol - halfVisibleCols + marginCols);
          drag.lockedFocalX = drag.rect.left + drag.lockedFocalCol * drag.cellW;
        }

        const marginRows = 0.8;
        const halfVisibleRows = drag.lockedBox.height / (2 * drag.magCellH);
        const minVisRow = drag.lockedFocalVRow - halfVisibleRows + marginRows;
        const maxVisRow = drag.lockedFocalVRow + halfVisibleRows - marginRows;
        if (res.caretVRow < minVisRow) {
          drag.lockedFocalVRow = Math.max(0, res.caretVRow + halfVisibleRows - marginRows);
          drag.lockedFocalY = drag.rect.top + drag.lockedFocalVRow * drag.cellH;
        } else if (res.caretVRow + 1 > maxVisRow) {
          drag.lockedFocalVRow = Math.min(term.rows, res.caretVRow + 1 - halfVisibleRows + marginRows);
          drag.lockedFocalY = drag.rect.top + drag.lockedFocalVRow * drag.cellH;
        }

        scheduleDraw();
        return;
      }

      if (modeRef.current === 'cursor' || modeRef.current === 'parked') {
        if (!cursorAnchorMouseRef.current) {
          cursorAnchorMouseRef.current = { x: e.clientX, y: e.clientY };
        }
        const wakeThreshold =
          modeRef.current === 'parked' ? PARKED_WAKE_DISTANCE_PX : MOUSE_WAKE_DISTANCE_PX;
        const dist = Math.hypot(
          e.clientX - cursorAnchorMouseRef.current.x,
          e.clientY - cursorAnchorMouseRef.current.y,
        );
        if (dist >= wakeThreshold) {
          const hit = findSourceAtPoint(e.clientX, e.clientY);
          if (hit) {
            parkedViewRef.current = null;
            setMode('mouse');
            cursorAnchorMouseRef.current = null;
            scheduleDraw();
          } else if (modeRef.current === 'parked') {
            parkedViewRef.current = null;
            setMode('mouse');
            cursorAnchorMouseRef.current = null;
            setVis(false);
          }
        }
        return;
      }
      scheduleDraw();
    };

    const onMouseLeaveWindow = () => {
      if (modeRef.current === 'mouse') {
        setVis(false);
      }
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (!followCursorRef.current) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      if (!target || typeof target.closest !== 'function') return;
      if (!target.closest('.xterm-helper-textarea')) return;
      const isTypingKey =
        e.key.length === 1 ||
        e.key === 'Backspace' ||
        e.key === 'Delete' ||
        e.key === 'Enter' ||
        e.key === 'Tab' ||
        e.key === 'ArrowLeft' ||
        e.key === 'ArrowRight' ||
        e.key === 'ArrowUp' ||
        e.key === 'ArrowDown' ||
        e.key === 'Home' ||
        e.key === 'End';
      if (!isTypingKey) return;
      parkedViewRef.current = null;
      setMode('cursor');
      cursorAnchorMouseRef.current = pointerRef.current.hasMoved
        ? { x: pointerRef.current.x, y: pointerRef.current.y }
        : null;
      scheduleDraw();
    };

    // Alt + Scroll wheel smoothly adjusts lens magnification without scrolling the terminal.
    const onWheel = (e: WheelEvent) => {
      if (!e.altKey || suppressedRef.current || e.deltaY === 0) return;
      const overTerminal = findSourceAtPoint(e.clientX, e.clientY);
      if (!overTerminal && !visibleRef.current) return;
      e.preventDefault();
      e.stopPropagation();
      const next = stepMagnifierZoom(zoomRef.current, e.deltaY < 0 ? 1 : -1);
      if (next !== zoomRef.current) {
        zoomRef.current = next;
        onZoomChangeRef.current(next);
        setZoomFlash(true);
        window.clearTimeout(zoomFlashTimerRef.current);
        zoomFlashTimerRef.current = window.setTimeout(() => setZoomFlash(false), 1100);
        scheduleDraw();
      }
    };

    const onResize = () => scheduleDraw();
    const unsubRegistry = registry.subscribe(() => scheduleDraw());

    window.addEventListener('mousedown', onMouseDown, true);
    window.addEventListener('mouseup', onMouseUp, true);
    window.addEventListener('mousemove', onMouseMove, true);
    window.addEventListener('blur', onWindowBlur);
    document.addEventListener('mouseleave', onMouseLeaveWindow);
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('wheel', onWheel, { capture: true, passive: false });
    window.addEventListener('resize', onResize, { passive: true });

    // Kick off initial render on mount / enable.
    scheduleDraw();

    return () => {
      scheduleDrawRef.current = () => {};
      lastWallpaperUrlRef.current = '';
      selectionDragRef.current = null;
      parkedViewRef.current = null;
      lastRenderRef.current = null;
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
      rafRef.current = 0;
      window.clearTimeout(zoomFlashTimerRef.current);
      clearTermListeners();
      unsubRegistry();
      window.removeEventListener('mousedown', onMouseDown, true);
      window.removeEventListener('mouseup', onMouseUp, true);
      window.removeEventListener('mousemove', onMouseMove, true);
      window.removeEventListener('blur', onWindowBlur);
      document.removeEventListener('mouseleave', onMouseLeaveWindow);
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('wheel', onWheel, true);
      window.removeEventListener('resize', onResize);
    };
  }, [enabled]);

  // Redraw immediately when zoom, lens size, active pane, theme, or modal suppression changes.
  useEffect(() => {
    if (!enabled) return;
    if (suppressed) {
      selectionDragRef.current = null;
      parkedViewRef.current = null;
      visibleRef.current = false;
      setVisible(false);
      return;
    }
    scheduleDrawRef.current();
  }, [enabled, zoom, sizePreset, activePaneId, theme, wallpaperSignature, suppressed]);

  if (!enabled) return null;

  const light = isLightTheme(theme);
  const accent = theme.accent || '#22d3ee';

  return (
    <div
      ref={frameRef}
      role="presentation"
      aria-hidden="true"
      data-magnifier-lens="true"
      className="nx-magnifier-lens max-md:hidden"
      style={{
        opacity: visible && !suppressed ? 1 : 0,
        boxShadow: light
          ? `0 18px 46px rgba(15, 23, 42, 0.24), 0 0 0 1px rgba(15, 23, 42, 0.08), 0 0 24px ${hexToRgba(accent, 0.16)}`
          : `0 22px 54px rgba(0, 0, 0, 0.72), 0 0 0 1px rgba(255, 255, 255, 0.07), 0 0 28px ${hexToRgba(accent, 0.22)}`,
        backgroundColor: theme.xterm.background || (light ? '#eff1f5' : '#0b101b'),
      }}
    >
      {/* Layer 0: Optically magnified terminal wallpaper aligned to the pane underneath */}
      <div
        ref={wpImageRef}
        data-magnifier-wallpaper="image"
        className="pointer-events-none absolute left-0 top-0 bg-cover bg-center"
        style={{ display: 'none', transformOrigin: '0 0', willChange: 'transform' }}
      />

      {/* Layer 1: Matching tinted scrim so text contrast stays identical to the terminal */}
      <div
        ref={wpOverlayRef}
        data-magnifier-wallpaper="overlay"
        className="pointer-events-none absolute inset-0"
        style={{ display: 'none' }}
      />

      <canvas ref={canvasRef} className="relative z-10 block h-full w-full" />

      {/* Crisp inner bezel ring + glass top-edge specular sheen (overlayed so canvas keeps exact 1:1 box dimensions) */}
      <div
        className="pointer-events-none absolute inset-0 z-20 rounded-[inherit]"
        style={{
          border: `1.5px solid ${hexToRgba(accent, light ? 0.55 : 0.48)}`,
          boxShadow: light
            ? 'inset 0 1px 0 rgba(255, 255, 255, 0.8), inset 0 0 0 1px rgba(15, 23, 42, 0.05)'
            : 'inset 0 1px 0 rgba(255, 255, 255, 0.14), inset 0 -1px 0 rgba(0, 0, 0, 0.35)',
        }}
      />

      {/* Compact optical readout badge tucked cleanly inside the bottom-right bezel */}
      <div
        className="pointer-events-none absolute bottom-1.5 right-2 z-20 flex items-center gap-1.5 rounded-full border px-2 py-0.5 font-mono text-[9.5px] font-semibold tracking-tight transition-opacity duration-200"
        style={{
          opacity: zoomFlash ? 0.96 : 0.62,
          backgroundColor: light ? 'rgba(255, 255, 255, 0.88)' : 'rgba(8, 12, 20, 0.82)',
          borderColor: hexToRgba(accent, zoomFlash ? 0.65 : 0.3),
          color: light ? '#0f172a' : '#e2e8f0',
          boxShadow: zoomFlash ? `0 0 12px ${hexToRgba(accent, 0.35)}` : undefined,
        }}
      >
        <span style={{ color: accent }}>{formatMagnifierZoom(zoom)}</span>
        <span className="opacity-45">·</span>
        <span className="opacity-75">
          {followMode === 'selecting' ? 'Selecting' : followMode === 'cursor' ? 'Cursor' : 'Alt+Scroll'}
        </span>
      </div>
    </div>
  );
}
