import { useEffect, type RefObject } from 'react';
import type { Terminal } from '@xterm/xterm';
import {
  ALT_KEY_ROW_MULTIPLIER,
  TUI_WHEEL_MIN_INTERVAL_MS,
  accumulateTuiWheelRemainder,
  computeTuiWheelStepPx,
  decayTouchVelocity,
  findSelectionWordBounds,
  resolveTouchCoastVelocity,
  smoothTouchVelocity,
} from '../lib/mobileTerminal';

/** Trigger before Android WebView's ~400–500ms native long-press `contextmenu`/`touchcancel`. */
const LONG_PRESS_MS = 380;
/** High-DPI phone thumbs naturally squish 8–12px while holding still. */
const HOLD_SLOP_PX = 14;
/** Window after any touch during which browser-synthesized mouse events are suppressed. */
const SYNTHETIC_MOUSE_GUARD_MS = 1500;

/** What a phone gesture on the terminal resolved to (coordinates are client pixels). */
export type TerminalTouchGesture =
  | { kind: 'touch'; x: number; y: number }   // any finger down — dismisses floating UI
  | { kind: 'select'; x: number; y: number }  // long-press on a word: it is now selected
  | { kind: 'menu'; x: number; y: number }    // long-press on blank space: offer paste / select all
  // two-finger pinch: `scale` is the current finger distance over the distance at 'start'
  | { kind: 'pinch'; phase: 'start' | 'move' | 'end'; scale: number; x: number; y: number };

/** Capture touch scroll before xterm's own handler to avoid double scrolling.
 * Supports:
 * - Native scrollback in normal shell buffers
 * - SGR / DEC mouse wheel events and direct tap-clicks in interactive TUIs (OpenCode, lazygit, htop, etc.)
 * - Cursor key scrolling in non-mouse alternate buffers (less, man, etc.)
 * - Pinch-to-zoom font scaling
 * - Long-press for selection or context menu
 */
export function useTerminalTouch(
  element: RefObject<HTMLDivElement | null>,
  terminal: RefObject<Terminal | null>,
  enabled: boolean,
  onGesture: (gesture: TerminalTouchGesture) => void
) {
  useEffect(() => {
    const el = element.current,
      term = terminal.current;
    if (!enabled || !el || !term) return;

    let hold = 0,
      coastFrame = 0,
      drainFrame = 0,
      startX = 0,
      startY = 0,
      lastX = 0,
      lastY = 0,
      lastTime = 0,
      lastTuiTickAt = 0,
      lastTouchAt = 0,
      lastHoldAt = 0,
      touchStartTime = 0;
    let velocity = 0,
      remainder = 0,
      touchActive = false,
      moved = false,
      held = false;

    // Guard xterm's `SelectionService.disable()` against redundant TUI mouse-mode refreshes
    // (`\x1b[?1000h` / `?1002h` / `?1003h`): xterm unconditionally fires `onProtocolChange`
    // even when mouse tracking is ALREADY active, which calls `disable()` -> `clearSelection()`
    // and wipes a mobile long-press selection mid-TUI. Transitioning normal -> TUI still clears.
    const selService = (term as any)._core?._selectionService as
      | { _enabled?: boolean; disable?: () => void }
      | undefined;
    const origDisable = selService?.disable;
    if (selService && typeof origDisable === 'function') {
      selService.disable = function guardedMobileDisable(this: { _enabled?: boolean }) {
        if (this._enabled === false && term.hasSelection()) {
          return;
        }
        return origDisable.call(this);
      };
    }

    // Pinch state
    let pinchBase = 0,
      pinchScale = 1,
      pinching = false,
      settling = false;

    const stop = () => {
      clearTimeout(hold);
      cancelAnimationFrame(coastFrame);
      cancelAnimationFrame(drainFrame);
      coastFrame = 0;
      drainFrame = 0;
    };

    const pinchGeometry = (t: TouchList) => ({
      distance: Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY),
      x: (t[0].clientX + t[1].clientX) / 2,
      y: (t[0].clientY + t[1].clientY) / 2,
    });

    const beginPinch = (t: TouchList) => {
      stop();
      velocity = 0;
      moved = false;
      held = false;
      const g = pinchGeometry(t);
      pinchBase = Math.max(1, g.distance);
      pinchScale = 1;
      pinching = true;
      settling = true;
      onGesture({ kind: 'pinch', phase: 'start', scale: 1, x: g.x, y: g.y });
    };

    const rowHeight = () =>
      (el.querySelector('.xterm-screen')?.getBoundingClientRect().height ?? el.clientHeight) / term.rows;

    const isMouseTracking = (): boolean => {
      if (term.modes.mouseTrackingMode !== 'none') return true;
      const core = (term as any)._core;
      return !!core?.coreMouseService?.areMouseEventsActive;
    };

    const getCoords = (clientX: number, clientY: number) => {
      const screen = el.querySelector('.xterm-screen') as HTMLElement | null;
      const rect = screen ? screen.getBoundingClientRect() : el.getBoundingClientRect();
      const x = Math.max(0, Math.round(clientX - rect.left));
      const y = Math.max(0, Math.round(clientY - rect.top));
      const col = Math.max(0, Math.min(term.cols - 1, Math.floor((clientX - rect.left) / Math.max(1, rect.width / term.cols))));
      const row = Math.max(0, Math.min(term.rows - 1, Math.floor((clientY - rect.top) / Math.max(1, rect.height / term.rows))));
      return { col, row, x, y };
    };

    const sendWheel = (col: number, row: number, x: number, y: number, up: boolean) => {
      const core = (term as any)._core;
      if (core?.coreMouseService?.triggerMouseEvent) {
        core.coreMouseService.triggerMouseEvent({
          col,
          row,
          x,
          y,
          button: 4,
          action: up ? 0 : 1,
          ctrl: false,
          alt: false,
          shift: false,
        });
      } else {
        const code = up ? 64 : 65;
        term.input(`\x1b[<${code};${col + 1};${row + 1}M`, true);
      }
    };

    const sendClick = (col: number, row: number, x: number, y: number) => {
      const core = (term as any)._core;
      if (core?.coreMouseService?.triggerMouseEvent) {
        core.coreMouseService.triggerMouseEvent({
          col,
          row,
          x,
          y,
          button: 0,
          action: 1, // down
          ctrl: false,
          alt: false,
          shift: false,
        });
        core.coreMouseService.triggerMouseEvent({
          col,
          row,
          x,
          y,
          button: 0,
          action: 0, // up
          ctrl: false,
          alt: false,
          shift: false,
        });
      } else {
        term.input(`\x1b[<0;${col + 1};${row + 1}M`, true);
        term.input(`\x1b[<0;${col + 1};${row + 1}m`, true);
      }
    };

    const drainTuiWheel = () => {
      drainFrame = 0;
      if (!isMouseTracking() || Math.abs(remainder) < 1) return;
      const now = performance.now();
      if (now - lastTuiTickAt >= TUI_WHEEL_MIN_INTERVAL_MS) {
        const step = remainder > 0 ? 1 : -1;
        remainder -= step;
        lastTuiTickAt = now;
        const { col, row, x, y } = getCoords(lastX, lastY);
        sendWheel(col, row, x, y, step < 0);
      }
      if (Math.abs(remainder) >= 1) {
        drainFrame = requestAnimationFrame(drainTuiWheel);
      }
    };

    const scroll = (pixels: number, clientX: number, clientY: number) => {
      const rh = Math.max(1, rowHeight());

      if (isMouseTracking()) {
        // TUI mode (OpenCode, lazygit, htop, btop, tmux, etc.):
        // Scale drag distance by ~2.2 rows per wheel tick and pace emission at ~22ms
        // intervals so remote TUIs render smooth intermediate frames instead of jumping.
        const stepPx = computeTuiWheelStepPx(rh);
        remainder = accumulateTuiWheelRemainder(remainder, pixels, stepPx);
        lastX = clientX;
        lastY = clientY;
        if (Math.abs(remainder) >= 1) {
          const now = performance.now();
          if (now - lastTuiTickAt >= TUI_WHEEL_MIN_INTERVAL_MS) {
            const step = remainder > 0 ? 1 : -1;
            remainder -= step;
            lastTuiTickAt = now;
            const { col, row, x, y } = getCoords(clientX, clientY);
            sendWheel(col, row, x, y, step < 0);
          }
          if (Math.abs(remainder) >= 1 && !drainFrame) {
            drainFrame = requestAnimationFrame(drainTuiWheel);
          }
        }
      } else if (term.buffer.active.type === 'alternate') {
        // Pagers without mouse reporting (e.g. less, man, more)
        if (remainder !== 0 && (remainder > 0) !== (pixels > 0)) remainder = 0;
        remainder += pixels / (rh * ALT_KEY_ROW_MULTIPLIER);
        const lines = Math.trunc(remainder);
        if (!lines) return;
        const isApp = term.modes.applicationCursorKeysMode;
        const key = lines > 0 ? (isApp ? '\x1bOB' : '\x1b[B') : (isApp ? '\x1bOA' : '\x1b[A');
        const count = Math.min(Math.abs(lines), 3);
        for (let i = 0; i < count; i++) {
          term.input(key, true);
        }
        remainder -= Math.sign(lines) * count;
      } else {
        // Normal terminal buffer: 1:1 native scrollback
        if (remainder !== 0 && (remainder > 0) !== (pixels > 0)) remainder = 0;
        remainder += pixels / rh;
        const lines = Math.trunc(remainder);
        if (!lines) return;
        term.scrollLines(lines);
        remainder -= lines;
      }
    };

    const selectWord = (x: number, y: number) => {
      lastHoldAt = Date.now();
      const rect = el.querySelector('.xterm-screen')?.getBoundingClientRect();
      if (!rect) return;
      const col = Math.max(0, Math.min(term.cols - 1, Math.floor((x - rect.left) / (rect.width / term.cols))));
      const row =
        term.buffer.active.viewportY +
        Math.max(0, Math.min(term.rows - 1, Math.floor((y - rect.top) / (rect.height / term.rows))));
      const line = term.buffer.active.getLine(row);
      try {
        navigator.vibrate?.(8);
      } catch {
        /* not available */
      }
      const bounds = findSelectionWordBounds(
        (c) => line?.getCell(c)?.getChars() ?? '',
        term.cols,
        col,
        (c) => line?.getCell(c)?.getWidth() ?? 1,
      );
      if (!bounds) {
        term.clearSelection();
        onGesture({ kind: 'menu', x, y });
        return;
      }
      term.select(bounds.left, row, bounds.right - bounds.left + 1);
      onGesture({ kind: 'select', x, y });
    };

    const start = (e: TouchEvent) => {
      lastTouchAt = Date.now();
      if (e.touches.length === 2) {
        touchActive = false;
        beginPinch(e.touches);
        return;
      }
      if (e.touches.length > 2) {
        touchActive = false;
        stop();
        return;
      }
      stop();
      velocity = 0;
      remainder = 0;
      touchActive = true;
      moved = false;
      held = false;
      settling = false;
      startX = lastX = e.touches[0].clientX;
      startY = lastY = e.touches[0].clientY;
      lastTime = touchStartTime = performance.now();
      onGesture({ kind: 'touch', x: startX, y: startY });

      hold = window.setTimeout(() => {
        if (!touchActive || moved || pinching) return;
        held = true;
        // Allow long-press word selection (with draggable handles + Copy bubble) even inside
        // mouse-tracking TUIs (OpenCode, Neovim, tmux, htop, lazygit). Blank space falls back
        // to the Paste / Select All menu automatically inside `selectWord`.
        selectWord(startX, startY);
      }, LONG_PRESS_MS);
    };

    const move = (e: TouchEvent) => {
      lastTouchAt = Date.now();
      if (pinching && e.touches.length >= 2) {
        e.preventDefault();
        e.stopImmediatePropagation();
        const g = pinchGeometry(e.touches);
        pinchScale = g.distance / pinchBase;
        onGesture({ kind: 'pinch', phase: 'move', scale: pinchScale, x: g.x, y: g.y });
        return;
      }
      if (e.touches.length !== 1 || settling) {
        stop();
        return;
      }
      const x = e.touches[0].clientX;
      const y = e.touches[0].clientY;
      if (!moved && !held && Math.hypot(y - startY, x - startX) > HOLD_SLOP_PX) {
        clearTimeout(hold);
        moved = true;
      }
      if (!moved && !held) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (!held) {
        const now = performance.now();
        const delta = lastY - y;
        velocity = smoothTouchVelocity(velocity, delta, now - lastTime);
        scroll(delta, x, y);
        lastX = x;
        lastY = y;
        lastTime = now;
      }
    };

    const end = (e: TouchEvent) => {
      lastTouchAt = Date.now();
      clearTimeout(hold);
      if (e.touches.length === 0) {
        touchActive = false;
      }
      if (pinching && e.touches.length < 2) {
        pinching = false;
        e.preventDefault();
        e.stopImmediatePropagation();
        onGesture({ kind: 'pinch', phase: 'end', scale: pinchScale, x: 0, y: 0 });
        return;
      }
      if (settling) {
        if (e.touches.length === 0) settling = false;
        e.preventDefault();
        e.stopImmediatePropagation();
        return;
      }

      // Tap (finger up without moving or holding)
      if (!moved && !held) {
        if (term.hasSelection()) {
          // Dismiss an active selection on plain tap (and never click through to a TUI underneath).
          e.preventDefault();
          e.stopImmediatePropagation();
          term.clearSelection();
          return;
        }
        if (isMouseTracking()) {
          e.preventDefault();
          e.stopImmediatePropagation();
          const { col, row, x, y } = getCoords(startX, startY);
          sendClick(col, row, x, y);
          try {
            navigator.vibrate?.(10);
          } catch {
            /* not available */
          }
          return;
        }
      }

      if (held || moved) {
        e.preventDefault();
        e.stopImmediatePropagation();
      }

      const tuiMode = isMouseTracking();
      const isAltWithoutMouse = term.buffer.active.type === 'alternate' && !tuiMode;
      if (!moved || held || isAltWithoutMouse) return;

      const launchVelocity = resolveTouchCoastVelocity(velocity, tuiMode, performance.now() - lastTime);
      if (launchVelocity === 0) return;
      velocity = launchVelocity;

      const stopThreshold = tuiMode ? 0.04 : 0.015;
      let previous = performance.now();
      const coast = (now: number) => {
        coastFrame = 0;
        const dt = Math.min(32, now - previous);
        previous = now;
        velocity = decayTouchVelocity(velocity, dt, tuiMode);
        scroll(velocity * dt, lastX, lastY);
        if (Math.abs(velocity) > stopThreshold) {
          coastFrame = requestAnimationFrame(coast);
        }
      };
      coastFrame = requestAnimationFrame(coast);
    };

    // Block Android/iOS WebView compatibility mouse events (synthesized `mousemove`/`mousedown`/
    // `mouseup` after touch/long-press). In `?1003h` / `?1000h` TUIs (OpenCode, Neovim, tmux),
    // a single synthetic `mousemove`/`mousedown` triggers xterm's `triggerMouseEvent` ->
    // `onUserInput` -> `clearSelection()`, making selection handles flash briefly and vanish.
    // In normal shell buffers without an active selection/long-press, let plain tap mouse events
    // through so clickable links (`WebLinksAddon`) keep working on mobile.
    const blockSyntheticMouse = (e: MouseEvent) => {
      const now = Date.now();
      const shouldBlock = isMouseTracking()
        ? now - lastTouchAt < SYNTHETIC_MOUSE_GUARD_MS || held || term.hasSelection()
        : held || term.hasSelection() || now - lastHoldAt < 600;
      if (shouldBlock) {
        e.preventDefault();
        e.stopImmediatePropagation();
      }
    };

    // Intercept native long-press `contextmenu`: prevent Android WebView from hijacking the touch
    // and, if the user's system touch-and-hold delay fired earlier than `LONG_PRESS_MS`, select immediately.
    const handleContextMenu = (e: MouseEvent) => {
      e.preventDefault();
      e.stopImmediatePropagation();
      lastTouchAt = Date.now();
      if (touchActive && !moved && !held && !pinching) {
        clearTimeout(hold);
        held = true;
        selectWord(startX, startY);
      }
    };

    const cancel = () => {
      const wasLongHold = touchActive && !moved && !held && !pinching && performance.now() - touchStartTime >= 250;
      lastTouchAt = Date.now();
      touchActive = false;
      stop();
      if (pinching) {
        pinching = false;
        settling = false;
        onGesture({ kind: 'pinch', phase: 'end', scale: pinchScale, x: 0, y: 0 });
      } else if (wasLongHold) {
        // Android WebView sometimes emits `touchcancel` when its own long-press recognizer fires;
        // complete our selection instead of dropping it.
        held = true;
        selectWord(startX, startY);
      }
    };

    el.addEventListener('touchstart', start, { passive: true, capture: true });
    el.addEventListener('touchmove', move, { passive: false, capture: true });
    el.addEventListener('touchend', end, { passive: false, capture: true });
    el.addEventListener('touchcancel', cancel, { capture: true });
    el.addEventListener('mousedown', blockSyntheticMouse, { capture: true });
    el.addEventListener('mousemove', blockSyntheticMouse, { capture: true });
    el.addEventListener('mouseup', blockSyntheticMouse, { capture: true });
    el.addEventListener('contextmenu', handleContextMenu, { capture: true });

    return () => {
      stop();
      if (selService && origDisable) {
        selService.disable = origDisable;
      }
      el.removeEventListener('touchstart', start, true);
      el.removeEventListener('touchmove', move, true);
      el.removeEventListener('touchend', end, true);
      el.removeEventListener('touchcancel', cancel, true);
      el.removeEventListener('mousedown', blockSyntheticMouse, true);
      el.removeEventListener('mousemove', blockSyntheticMouse, true);
      el.removeEventListener('mouseup', blockSyntheticMouse, true);
      el.removeEventListener('contextmenu', handleContextMenu, true);
    };
  }, [element, terminal, enabled, onGesture]);
}
