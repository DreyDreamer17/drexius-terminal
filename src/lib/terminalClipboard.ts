/**
 * OSC 52 clipboard & DA1 capability helpers for remote/local TUI integration.
 *
 * When a TUI (OpenCode, Neovim, tmux, Zellij, Helix, Claude Code, etc.) runs on
 * a remote server over SSH, it cannot reach the user's local OS clipboard tools
 * (`wl-copy`, `xclip`, `pbcopy`). Instead it emits an OSC 52 escape sequence:
 *
 *   ESC ] 52 ; <selection-targets> ; <base64-utf8-payload> (BEL | ST)
 *
 * Security model:
 *  - Clipboard WRITE is supported (capped at 4 MiB base64 ≈ 3 MiB UTF-8 text).
 *  - Clipboard READ queries (`?`) are ALWAYS rejected so an untrusted remote
 *    host or malicious file output can never exfiltrate local clipboard secrets.
 *  - Empty clear payloads (`52;c;`) are ignored so TUIs cannot silently wipe
 *    the user's clipboard.
 */

export const OSC52_MAX_BASE64_BYTES = 4 * 1024 * 1024; // ~3 MiB decoded UTF-8

const VALID_TARGETS_RE = /^[cpsq0-7]*$/;
const BASE64_BODY_RE = /^[A-Za-z0-9+/]*={0,2}$/;

export type Osc52Action =
  | { kind: 'write'; targets: string; text: string }
  | { kind: 'query'; targets: string }
  | { kind: 'clear'; targets: string }
  | { kind: 'invalid' };

function decodeBase64Utf8(normalizedB64: string): string | null {
  try {
    let bytes: Uint8Array;
    const fromBase64 = (Uint8Array as unknown as { fromBase64?: (s: string) => Uint8Array }).fromBase64;
    if (typeof fromBase64 === 'function') {
      bytes = fromBase64(normalizedB64);
    } else if (typeof atob === 'function') {
      const bin = atob(normalizedB64);
      bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) {
        bytes[i] = bin.charCodeAt(i);
      }
    } else if (typeof Buffer !== 'undefined') {
      bytes = new Uint8Array(Buffer.from(normalizedB64, 'base64'));
    } else {
      return null;
    }
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  } catch {
    return null;
  }
}

/**
 * Parses the payload handed to `term.parser.registerOscHandler(52, data)`.
 * `data` has the leading `52;` and trailing BEL/ST already stripped by xterm.js.
 */
export function parseOsc52Clipboard(data: string): Osc52Action {
  if (typeof data !== 'string') return { kind: 'invalid' };
  const sep = data.indexOf(';');
  if (sep === -1) return { kind: 'invalid' };

  const targets = data.slice(0, sep);
  if (!VALID_TARGETS_RE.test(targets)) return { kind: 'invalid' };

  const rawPayload = data.slice(sep + 1);
  if (rawPayload.trim() === '?') {
    return { kind: 'query', targets };
  }

  // Strip ASCII whitespace (some tools wrap base64 payloads at 76 columns).
  const compact = rawPayload.replace(/[\r\n\t ]+/g, '');
  if (compact.length === 0) {
    return { kind: 'clear', targets };
  }
  if (compact.length > OSC52_MAX_BASE64_BYTES) {
    return { kind: 'invalid' };
  }

  // Normalize URL-safe base64 alphabet and add missing '=' padding.
  let normalized = compact.replace(/-/g, '+').replace(/_/g, '/');
  const rem = normalized.length % 4;
  if (rem === 1) return { kind: 'invalid' };
  if (rem > 0 && !normalized.includes('=')) {
    normalized += '='.repeat(4 - rem);
  }
  if (normalized.length % 4 !== 0 || !BASE64_BODY_RE.test(normalized)) {
    return { kind: 'invalid' };
  }

  const text = decodeBase64Utf8(normalized);
  if (text === null || text.length === 0) {
    return { kind: 'invalid' };
  }

  return { kind: 'write', targets, text };
}

/**
 * Builds the Primary Device Attributes (`CSI c` / DA1) response so TUIs and
 * multiplexers (tmux, OpenCode, Neovim, Helix, Zellij) detect OSC 52 clipboard
 * support (`52`) alongside VT220 (`62`), SIXEL (`4`), charsets (`9`), and ANSI
 * color (`22`).
 */
export function formatDa1Response(sixelSupported: boolean): string {
  return sixelSupported ? '\x1b[?62;4;9;22;52c' : '\x1b[?62;9;22;52c';
}

/**
 * Suppresses immediate back-to-back duplicate OSC 52 clipboard writes (for
 * example, TUIs that emit both `52;c;<b64>` and `52;p;<b64>` for a single copy).
 */
export class Osc52Deduplicator {
  private lastText: string | null = null;
  private lastAt = 0;
  private windowMs: number;

  constructor(windowMs = 250) {
    this.windowMs = windowMs;
  }

  shouldAccept(text: string, now = Date.now()): boolean {
    if (this.lastText === text && now - this.lastAt <= this.windowMs) {
      return false;
    }
    this.lastText = text;
    this.lastAt = now;
    return true;
  }

  reset(): void {
    this.lastText = null;
    this.lastAt = 0;
  }
}

/**
 * Normalizes clipboard line endings (`\r\n` and `\n` → `\r`) to match xterm.js's
 * `prepareTextForTerminal` when falling back to raw PTY writes before the
 * terminal instance is mounted.
 */
export function normalizePasteLineEndings(text: string): string {
  return text.replace(/\r?\n/g, '\r');
}

export interface WrappedLineFeedBufferLineLike {
  isWrapped: boolean;
  getTrimmedLength(): number;
  getWidth?(index: number): number;
  translateToString(trimRight?: boolean, startColumn?: number, endColumn?: number): string;
}

export interface WrappedLineFeedBufferLike {
  y: number;
  ybase: number;
  scrollTop: number;
  scrollBottom: number;
  lines: {
    get(index: number): WrappedLineFeedBufferLineLike | undefined;
  };
}

export interface WrappedLineFeedTerminalLike {
  _core?: {
    _inputHandler?: {
      lineFeed?: () => boolean;
      [WRAPPED_LF_GUARD_TAG]?: boolean;
    };
    _bufferService?: {
      cols: number;
      rows: number;
      buffer: WrappedLineFeedBufferLike;
      buffers?: {
        normal?: WrappedLineFeedBufferLike;
      };
    };
  };
}

const WRAPPED_LF_GUARD_TAG = Symbol('drexius.wrappedLineFeedGuard');

function lineHasNonWhitespace(line: WrappedLineFeedBufferLineLike): boolean {
  if (typeof line.getTrimmedLength !== 'function' || typeof line.translateToString !== 'function') {
    return false;
  }
  if (line.getTrimmedLength() <= 0) return false;
  return line.translateToString(true).trim().length > 0;
}

/**
 * Preserves xterm.js `BufferLine.isWrapped` when a shell line editor (GNU Readline
 * in bash, python REPL, gdb, sqlite3, etc.) moves the cursor downward across an
 * already-wrapped command line using `cud1` (`\n`).
 *
 * Background:
 *   In `xterm-256color`, terminfo defines `cud1=\n`. Whenever Readline edits an
 *   earlier row of a wrapped command, jumps to the end (`Ctrl+E`), or submits a
 *   command while the cursor is not on its final row, it sends `\r\n` to step down
 *   onto the continuation row(s). xterm.js's `InputHandler.lineFeed()` then
 *   unconditionally resets `nextLine.isWrapped = false`. Later, copying that
 *   command inserts a spurious `\n` right at column `cols`, and pasting it back at
 *   the same width triggers Readline's `xenl` pending-wrap blank line and splits
 *   the command into broken fragments.
 *
 * Invariants (all five must hold before `lineFeed()` runs):
 *   1. Active buffer is the normal scrollback buffer (never alternate screen).
 *   2. Cursor is inside `[scrollTop, scrollBottom)` and `y + 1 < rows` (no scroll).
 *   3. Destination row `y + 1` was already marked `isWrapped === true`.
 *   4. Destination row `y + 1` contains non-whitespace content (ignores Readline's
 *      dummy trailing `xenl` wrap space when a command ends at exact column `cols`).
 *   5. Preceding row `y` is still filled to the right margin (`cols`, or `cols - 1`
 *      when a wide 2-cell glyph wrapped onto column 0 of `y + 1`).
 */
export function installWrappedLineFeedGuard(term: unknown): () => void {
  const core = (term as WrappedLineFeedTerminalLike | null | undefined)?._core;
  const inputHandler = core?._inputHandler;
  const bufferService = core?._bufferService;

  if (
    !inputHandler ||
    !bufferService ||
    typeof inputHandler.lineFeed !== 'function' ||
    inputHandler[WRAPPED_LF_GUARD_TAG]
  ) {
    return () => {};
  }

  const origLineFeed = inputHandler.lineFeed;

  const guardedLineFeed = function (this: typeof inputHandler): boolean {
    let restoreLine: WrappedLineFeedBufferLineLike | null = null;
    try {
      const buf = bufferService.buffer;
      const normalBuf = bufferService.buffers?.normal;
      if (
        buf &&
        normalBuf &&
        buf === normalBuf &&
        buf.y >= buf.scrollTop &&
        buf.y < buf.scrollBottom &&
        buf.y + 1 < bufferService.rows
      ) {
        const nextLine = buf.lines?.get?.(buf.ybase + buf.y + 1);
        if (nextLine && nextLine.isWrapped) {
          const prevLine = buf.lines?.get?.(buf.ybase + buf.y);
          if (
            prevLine &&
            typeof prevLine.getTrimmedLength === 'function' &&
            lineHasNonWhitespace(nextLine)
          ) {
            const prevLen = prevLine.getTrimmedLength();
            const prevFull =
              prevLen >= bufferService.cols ||
              (prevLen === bufferService.cols - 1 &&
                typeof nextLine.getWidth === 'function' &&
                nextLine.getWidth(0) === 2);
            if (prevFull) {
              restoreLine = nextLine;
            }
          }
        }
      }
    } catch {
      restoreLine = null;
    }

    const result = origLineFeed.call(this);
    if (restoreLine) {
      restoreLine.isWrapped = true;
    }
    return result;
  };

  inputHandler[WRAPPED_LF_GUARD_TAG] = true;
  inputHandler.lineFeed = guardedLineFeed;

  return () => {
    if (inputHandler.lineFeed === guardedLineFeed) {
      inputHandler.lineFeed = origLineFeed;
    }
    delete inputHandler[WRAPPED_LF_GUARD_TAG];
  };
}
