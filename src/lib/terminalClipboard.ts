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
