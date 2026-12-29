import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent } from 'react';
import type { Terminal } from '@xterm/xterm';
import { ClipboardList } from 'lucide-react';
import { BackPriority } from '../lib/backNavigation';
import { useBackHandler } from '../hooks/useBackHandler';
import { computeSelectionHandleLayout, type SelectionHandleLayout } from '../lib/mobileTerminal';
import { useConsumeTouchMove } from './BottomDrawer';

/** A buffer cell: column + absolute buffer row (scrollback included). */
interface Cell { x: number; y: number }

interface Props {
  term: Terminal | null;
  /** Positioning root — the pane's terminal container (position: relative). */
  host: HTMLElement | null;
  accent: string;
  background: string;
  /** Long-press on blank space: client coordinates to anchor a paste menu to (no selection). */
  menuAt: { x: number; y: number } | null;
  /** Bumped whenever optical view zoom/pan changes so handles stay anchored to transformed cells. */
  transformVersion?: number;
  onCopy: (text: string) => void;
  onPaste: () => void;
  onClips: () => void;
  onDismiss?: () => void;
}

const HANDLE_FINGER_OFFSET = 26; // the knob hangs under the line, so the finger reads a line higher
const EDGE = 14;                 // autoscroll band at the top/bottom of the screen, px

/**
 * Native-feeling text selection for the phone terminal: a long-press selects a word (see
 * useTerminalTouch); this overlay draws the two drag handles at the selection edges and the
 * floating Copy · Paste · Select All bubble, and keeps them glued to the cells through
 * scrolling, resizing and handle drags. Everything is positioned from xterm's buffer
 * coordinates, so it is correct for wrapped lines and scrollback.
 */
export function TerminalSelection({ term, host, accent, background, menuAt, transformVersion, onCopy, onPaste, onClips, onDismiss }: Props) {
  const [, bump] = useState(0);
  const [dragging, setDragging] = useState(false);
  const [bubbleSize, setBubbleSize] = useState({ w: 0, h: 0 });
  const bubbleRef = useRef<HTMLDivElement>(null);
  const startRef = useRef<HTMLDivElement>(null);
  const endRef = useRef<HTMLDivElement>(null);
  useConsumeTouchMove(startRef);
  useConsumeTouchMove(endRef);
  const drag = useRef<{
    anchor: Cell;
    pointerId: number;
    startY: number;
    fingerOffsetY: number;
    lastX: number;
    lastY: number;
    timer: number;
  } | null>(null);

  // Re-layout whenever the selection, viewport or geometry changes.
  useEffect(() => {
    if (!term) return;
    const tick = () => bump((n) => n + 1);
    const subs = [term.onSelectionChange(tick), term.onScroll(tick), term.onResize(tick), term.onRender(tick)];
    window.addEventListener('resize', tick);
    return () => { subs.forEach((d) => d.dispose()); window.removeEventListener('resize', tick); };
  }, [term]);

  useEffect(() => {
    if (transformVersion !== undefined) bump((n) => n + 1);
  }, [transformVersion]);

  const metrics = useCallback(() => {
    const screen = host?.querySelector('.xterm-screen');
    if (!term || !host || !screen) return null;
    const s = screen.getBoundingClientRect();
    const h = host.getBoundingClientRect();
    if (!s.width || !s.height || !term.cols || !term.rows) return null;
    return {
      screen: s, host: h,
      left: s.left - h.left, top: s.top - h.top,
      cellW: s.width / term.cols, cellH: s.height / term.rows,
      cols: term.cols, rows: term.rows, viewportY: term.buffer.active.viewportY,
    };
  }, [term, host]);

  /** Current selection as inclusive cells, or null when nothing is selected. */
  const selection = (): { start: Cell; end: Cell } | null => {
    const m = metrics();
    const pos = term?.getSelectionPosition();
    if (!m || !pos || !term?.hasSelection()) return null;
    // xterm's end column is exclusive; fold "column 0 of the next row" back onto the previous row.
    const end: Cell = pos.end.x === 0 && pos.end.y > pos.start.y ? { x: m.cols - 1, y: pos.end.y - 1 } : { x: Math.max(0, pos.end.x - 1), y: pos.end.y };
    return { start: { x: pos.start.x, y: pos.start.y }, end };
  };

  const cellAt = (clientX: number, clientY: number): Cell | null => {
    const m = metrics();
    if (!m) return null;
    const col = Math.max(0, Math.min(m.cols - 1, Math.floor((clientX - m.screen.left) / m.cellW)));
    const vrow = Math.max(0, Math.min(m.rows - 1, Math.floor((clientY - m.screen.top) / m.cellH)));
    return { x: col, y: m.viewportY + vrow };
  };

  const applyRange = (a: Cell, b: Cell) => {
    const m = metrics();
    if (!m || !term) return;
    const before = b.y < a.y || (b.y === a.y && b.x < a.x);
    const start = before ? b : a, end = before ? a : b;
    term.select(start.x, start.y, (end.y - start.y) * m.cols + (end.x - start.x) + 1);
  };

  const stopAutoscroll = () => { if (drag.current?.timer) { window.clearInterval(drag.current.timer); drag.current.timer = 0; } };

  const onHandleDown = (which: 'start' | 'end') => (e: ReactPointerEvent<HTMLDivElement>) => {
    const selNow = selection();
    const curMetrics = metrics();
    if (!selNow || !curMetrics) return;
    e.preventDefault(); // keep focus (and the keyboard) where it is
    e.stopPropagation();

    // When both handles are close together (e.g., a 1-char selection at a screen edge),
    // disambiguate overlapping 44x44 hit-boxes by picking whichever visible knob center is
    // closer to the touch point so one handle's padding never steals touches from its sibling.
    let activeWhich = which;
    const vs = selNow.start.y - curMetrics.viewportY;
    const ve = selNow.end.y - curMetrics.viewportY;
    const startLayout =
      vs >= 0 && vs < curMetrics.rows
        ? computeSelectionHandleLayout({
            which: 'start',
            anchorX: curMetrics.left + selNow.start.x * curMetrics.cellW,
            rowTop: curMetrics.top + vs * curMetrics.cellH,
            rowBottom: curMetrics.top + (vs + 1) * curMetrics.cellH,
            hostWidth: curMetrics.host.width,
            hostHeight: curMetrics.host.height,
          })
        : null;
    const endLayout =
      ve >= 0 && ve < curMetrics.rows
        ? computeSelectionHandleLayout({
            which: 'end',
            anchorX: curMetrics.left + (selNow.end.x + 1) * curMetrics.cellW,
            rowTop: curMetrics.top + ve * curMetrics.cellH,
            rowBottom: curMetrics.top + (ve + 1) * curMetrics.cellH,
            hostWidth: curMetrics.host.width,
            hostHeight: curMetrics.host.height,
          })
        : null;

    if (startLayout && endLayout) {
      const lx = e.clientX - curMetrics.host.left;
      const ly = e.clientY - curMetrics.host.top;
      const dStart = Math.hypot(lx - startLayout.knobCenterX, ly - startLayout.knobCenterY);
      const dEnd = Math.hypot(lx - endLayout.knobCenterX, ly - endLayout.knobCenterY);
      activeWhich = dStart <= dEnd ? 'start' : 'end';
    }

    const activeLayout = activeWhich === 'start' ? startLayout : endLayout;
    const activeCell = activeWhich === 'start' ? selNow.start : selNow.end;
    const cellCenterY = curMetrics.screen.top + (activeCell.y - curMetrics.viewportY + 0.5) * curMetrics.cellH;
    // Normal handles hang below the row (+26px finger offset). Bottom-row handles flip above
    // the row, so start with a negative offset to keep the selection locked on the bottom row
    // without jumping, then smoothly blend back to +26px as the user drags upward.
    const fingerOffsetY = activeLayout?.flippedY
      ? -Math.min(HANDLE_FINGER_OFFSET, Math.max(8, cellCenterY - e.clientY))
      : HANDLE_FINGER_OFFSET;

    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = {
      anchor: activeWhich === 'start' ? selNow.end : selNow.start,
      pointerId: e.pointerId,
      startY: e.clientY,
      fingerOffsetY,
      lastX: e.clientX,
      lastY: e.clientY - fingerOffsetY,
      timer: 0,
    };
    setDragging(true);
  };
  const onHandleMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    const m = metrics();
    if (!d || !m || !term) return;
    let effectiveOffsetY = d.fingerOffsetY;
    if (d.fingerOffsetY < HANDLE_FINGER_OFFSET) {
      const progressUp = Math.max(0, Math.min(1, (d.startY - e.clientY) / Math.max(1, m.cellH * 3)));
      effectiveOffsetY = d.fingerOffsetY * (1 - progressUp) + HANDLE_FINGER_OFFSET * progressUp;
    }
    d.lastX = e.clientX;
    d.lastY = e.clientY - effectiveOffsetY;
    const cell = cellAt(d.lastX, d.lastY);
    if (cell) applyRange(d.anchor, cell);
    // Dragging past the visible screen edge scrolls the buffer and keeps extending the selection.
    // Clamp against `host` too so mobile optical view zoom still autoscrolls at the visible top/bottom edges.
    const visibleTop = Math.max(m.host.top, m.screen.top);
    const visibleBottom = Math.min(m.host.bottom, m.screen.bottom);
    const direction = d.lastY < visibleTop + EDGE ? -1 : d.lastY > visibleBottom - EDGE ? 1 : 0;
    if (!direction) { stopAutoscroll(); return; }
    if (d.timer) return;
    d.timer = window.setInterval(() => {
      const cur = drag.current;
      if (!cur || !term) return;
      term.scrollLines(direction);
      const c = cellAt(cur.lastX, cur.lastY);
      if (c) applyRange(cur.anchor, c);
    }, 70);
  };
  const onHandleUp = () => { stopAutoscroll(); drag.current = null; setDragging(false); };
  useEffect(() => () => stopAutoscroll(), []);

  const m = metrics();
  const sel = m ? selection() : null;
  const hasMenu = !!menuAt && !sel;
  const hostStyle = (x: number, y: number): CSSProperties => ({ left: x, top: y });

  // Handles: drawn only while their row is inside the viewport, clamped and flipped at edges
  // so the 44x44 touch target and teardrop never clip off the left, right, or bottom edge.
  let startHandle: SelectionHandleLayout | null = null;
  let endHandle: SelectionHandleLayout | null = null;
  if (m && sel) {
    const vs = sel.start.y - m.viewportY, ve = sel.end.y - m.viewportY;
    if (vs >= 0 && vs < m.rows) {
      startHandle = computeSelectionHandleLayout({
        which: 'start',
        anchorX: m.left + sel.start.x * m.cellW,
        rowTop: m.top + vs * m.cellH,
        rowBottom: m.top + (vs + 1) * m.cellH,
        hostWidth: m.host.width,
        hostHeight: m.host.height,
      });
    }
    if (ve >= 0 && ve < m.rows) {
      endHandle = computeSelectionHandleLayout({
        which: 'end',
        anchorX: m.left + (sel.end.x + 1) * m.cellW,
        rowTop: m.top + ve * m.cellH,
        rowBottom: m.top + (ve + 1) * m.cellH,
        hostWidth: m.host.width,
        hostHeight: m.host.height,
      });
    }
  }

  // Bubble: above the selection (or the finger), falling back to below when there is no room.
  let bubble: { x: number; y: number } | null = null;
  if (m && !dragging && (sel || hasMenu)) {
    const pad = 6;
    let anchorX: number, above: number, below: number;
    if (sel) {
      const vs = Math.max(0, Math.min(m.rows - 1, sel.start.y - m.viewportY));
      const ve = Math.max(0, Math.min(m.rows - 1, sel.end.y - m.viewportY));
      const left = startHandle?.anchorX ?? m.left;
      const right = endHandle?.anchorX ?? m.left + m.cols * m.cellW;
      const flippedTopClearance = startHandle?.flippedY || (sel.start.y === sel.end.y && endHandle?.flippedY) ? 30 : 12;
      anchorX = sel.start.y === sel.end.y ? (left + right) / 2 : m.left + (m.cols * m.cellW) / 2;
      above = m.top + vs * m.cellH - bubbleSize.h - flippedTopClearance;
      below = m.top + (ve + 1) * m.cellH + 34;
    } else {
      anchorX = menuAt!.x - m.host.left;
      above = menuAt!.y - m.host.top - bubbleSize.h - 22;
      below = menuAt!.y - m.host.top + 28;
    }
    const y = above >= pad ? above : Math.min(below, m.host.height - bubbleSize.h - pad);
    const x = Math.max(pad, Math.min(m.host.width - bubbleSize.w - pad, anchorX - bubbleSize.w / 2));
    bubble = { x, y: Math.max(pad, y) };
  }

  useLayoutEffect(() => {
    const el = bubbleRef.current;
    if (!el) return;
    const w = el.offsetWidth, h = el.offsetHeight;
    if (w !== bubbleSize.w || h !== bubbleSize.h) setBubbleSize({ w, h });
  });

  useBackHandler(
    Boolean(m && (sel || hasMenu)),
    () => {
      term?.clearSelection();
      onDismiss?.();
    },
    BackPriority.SUBVIEW,
  );

  if (!m || (!sel && !hasMenu)) return null;

  const item = (label: string, action: () => void, extra?: string) => (
    <button
      type="button"
      className={`nx-sel-item ${extra ?? ''}`}
      onMouseDown={(e) => e.preventDefault()}
      onClick={(e) => { e.stopPropagation(); action(); }}
    >
      {label}
    </button>
  );

  return (
    <div className="nx-sel-layer" style={{ '--nx-accent': accent } as CSSProperties} aria-hidden={false}>
      {startHandle && (
        <div ref={startRef} className="nx-sel-handle nx-sel-handle-start" style={hostStyle(startHandle.boxLeft, startHandle.boxTop)}
          role="slider" aria-label="Selection start" aria-valuetext={`column ${sel!.start.x + 1}`}
          onTouchStart={(e) => e.stopPropagation()}
          onMouseDown={(e) => { e.preventDefault(); e.stopPropagation(); }}
          onPointerDown={onHandleDown('start')} onPointerMove={onHandleMove} onPointerUp={onHandleUp} onPointerCancel={onHandleUp}>
          <span style={{ left: startHandle.knobLeft, top: startHandle.knobTop, borderRadius: startHandle.borderRadius }} />
        </div>
      )}
      {endHandle && (
        <div ref={endRef} className="nx-sel-handle nx-sel-handle-end" style={hostStyle(endHandle.boxLeft, endHandle.boxTop)}
          role="slider" aria-label="Selection end" aria-valuetext={`column ${sel!.end.x + 1}`}
          onTouchStart={(e) => e.stopPropagation()}
          onMouseDown={(e) => { e.preventDefault(); e.stopPropagation(); }}
          onPointerDown={onHandleDown('end')} onPointerMove={onHandleMove} onPointerUp={onHandleUp} onPointerCancel={onHandleUp}>
          <span style={{ left: endHandle.knobLeft, top: endHandle.knobTop, borderRadius: endHandle.borderRadius }} />
        </div>
      )}
      {bubble && (
        <div ref={bubbleRef} className="nx-sel-bubble" role="toolbar" aria-label="Selection actions"
          onTouchStart={(e) => e.stopPropagation()}
          onMouseDown={(e) => { e.preventDefault(); e.stopPropagation(); }}
          style={{ ...hostStyle(bubble.x, bubble.y), background, visibility: bubbleSize.w ? 'visible' : 'hidden' }}>
          {sel && item('Copy', () => { const text = term?.getSelection() ?? ''; if (text) onCopy(text); term?.clearSelection(); })}
          {item('Paste', onPaste)}
          {item('Select all', () => term?.selectAll())}
          <button type="button" className="nx-sel-item nx-sel-item-icon" aria-label="Clipboard history" title="Clipboard history"
            onMouseDown={(e) => e.preventDefault()} onClick={(e) => { e.stopPropagation(); onClips(); }}>
            <ClipboardList size={16} />
          </button>
        </div>
      )}
    </div>
  );
}
