/** Imperative registry of live terminal panes (used by Snippets / AI / SFTP / Magnifier). */
import type { Terminal } from '@xterm/xterm';
import type { DrexiusTheme } from './themes';
import type { PaneStatus } from './types';

export interface TerminalMagnifierSource {
  paneId: string;
  term: Terminal;
  /** The `.xterm-screen` element whose bounding rect defines cell geometry. */
  screenEl: HTMLElement;
  /** The pane root element whose rect defines pane boundaries. */
  paneEl?: HTMLElement | null;
  /** The rendered wallpaper layer element (includes blur overscan if present). */
  wallpaperEl?: HTMLElement | null;
  terminalWallpaper?: string;
  wallpaperOpacity?: number;
  terminalOpacity?: number;
  terminalBlur?: number;
  fontSize: number;
  fontFamily: string;
  fontWeight: string;
  letterSpacing: number;
  cursorStyle: 'block' | 'underline' | 'bar';
  theme: DrexiusTheme;
  /** Human-readable label for clipboard history metadata. */
  hostLabel?: string;
  /** Focuses this split pane in the workspace when interacted with through the lens. */
  focusPane?: () => void;
}

export interface LivePane {
  paneId: string;
  hostId: string;
  sessionId: string | null;
  status: PaneStatus;
  cwd: string;
  lastCommand: string | null;
  term: Terminal | null;
  send: (data: string) => void;
  /** Accessory-key input (modifier latches, application cursor mode) — same path as the phone key row. */
  key?: (data: string) => void;
  /** Put a command on the prompt (optionally run it), keeping the pane's suggestion state in sync. */
  insert?: (command: string, execute?: boolean) => void;
  /** Toggle the in-terminal search bar. */
  toggleSearch?: () => void;
  /** Open the command history & reverse search modal. */
  openHistory?: () => void;
  /** Open the clipboard history modal. */
  openClipboard?: () => void;
  /** Force refit and repaint of the terminal buffer and renderer. */
  refresh?: () => void;
  /** Snapshot of live terminal geometry & styling for the desktop magnifying lens. */
  getMagnifierSource?: () => TerminalMagnifierSource | null;
}

const panes = new Map<string, LivePane>();
type RegistryListener = (paneId: string, pane: LivePane) => void;
const listeners = new Set<RegistryListener>();

export const registry = {
  set(p: LivePane) {
    panes.set(p.paneId, p);
    listeners.forEach((l) => {
      try { l(p.paneId, p); } catch {}
    });
  },
  patch(id: string, patch: Partial<LivePane>) {
    const p = panes.get(id);
    if (p) {
      Object.assign(p, patch);
      listeners.forEach((l) => {
        try { l(id, p); } catch {}
      });
    }
  },
  get(id: string) { return panes.get(id); },
  delete(id: string) { panes.delete(id); },
  all() { return [...panes.values()]; },
  subscribe(listener: RegistryListener) {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  },
  /** Last N lines of terminal buffer as plain text (AI context). */
  context(id: string, n = 60): string {
    const t = panes.get(id)?.term;
    if (!t) return '';
    const buf = t.buffer.active;
    const end = buf.baseY + buf.cursorY;
    const lines: string[] = [];
    for (let i = Math.max(0, end - n); i <= end; i++) lines.push(buf.getLine(i)?.translateToString(true) ?? '');
    return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  },
};
