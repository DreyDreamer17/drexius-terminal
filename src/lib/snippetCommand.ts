/**
 * Shell-safe formatting and terminal encoding for snippets and saved commands.
 *
 * Keeps multi-line commands readable inside the vault while sending them to
 * live shells cleanly:
 *   1. Unquoted POSIX backslash line continuations (`\` + newline) are
 *      collapsed to a single editable command line so bash/zsh don't print a
 *      `> ` (PS2) continuation prompt on every line and lock earlier lines out
 *      of cursor editing.
 *   2. Quoted strings (`'...'`, `"..."`), `#` comments, escaped `\\`, and
 *      heredocs (`<<EOF`) are preserved verbatim so semantics never change.
 *   3. Truly multi-line scripts (multiple statements, loops, heredocs) use
 *      xterm Bracketed Paste (`\x1b[200~...\x1b[201~`) whenever the shell
 *      supports it (`bracketedPasteMode`), so Insert never executes lines
 *      prematurely and Run submits the block cleanly without `> ` prompts.
 */

const BRACKETED_PASTE_START = '\x1b[200~';
const BRACKETED_PASTE_END = '\x1b[201~';
const BRACKETED_PASTE_MARKERS_RE = /\x1b\[20[01]~/g;

/** Normalizes CRLF/CR line endings to LF for storage and processing. */
export function normalizeSnippetText(raw: string): string {
  return raw.replace(/\r\n?/g, '\n');
}

function isTokenBoundary(ch: string | undefined): boolean {
  return (
    ch === undefined ||
    ch === ' ' ||
    ch === '\t' ||
    ch === '\n' ||
    ch === ';' ||
    ch === '&' ||
    ch === '|' ||
    ch === '('
  );
}

/**
 * Prepares a snippet or saved command for terminal insertion/execution.
 *
 * Normalizes line endings, trims leading/trailing empty newlines, and
 * collapses unquoted POSIX backslash line continuations (`\` followed
 * immediately by `\n`) while preserving quotes, comments, escaped `\\`, and
 * heredocs verbatim.
 */
export function prepareSnippetCommand(raw: string): string {
  const normalized = normalizeSnippetText(raw).replace(/^\n+|\n+$/g, '');
  if (!normalized || !normalized.includes('\n')) return normalized;

  let out = '';
  let state: 'normal' | 'single' | 'double' | 'comment' = 'normal';
  let i = 0;

  while (i < normalized.length) {
    const ch = normalized[i];

    if (state === 'single') {
      out += ch;
      if (ch === "'") state = 'normal';
      i += 1;
      continue;
    }

    if (state === 'double') {
      if (ch === '\\' && i + 1 < normalized.length) {
        out += ch + normalized[i + 1];
        i += 2;
        continue;
      }
      out += ch;
      if (ch === '"') state = 'normal';
      i += 1;
      continue;
    }

    if (state === 'comment') {
      out += ch;
      if (ch === '\n') state = 'normal';
      i += 1;
      continue;
    }

    // Normal (unquoted) shell state.
    // Bail out on unquoted heredocs (`<<EOF`, `<<-EOF`, `<<'EOF'`, `<<"EOF"`, `<<\EOF`),
    // while ignoring here-strings (`<<<`) and arithmetic bit shifts (`$((1 << 4))`).
    if (
      normalized[i - 1] !== '<' &&
      ch === '<' &&
      normalized[i + 1] === '<' &&
      normalized[i + 2] !== '<'
    ) {
      const rest = normalized.slice(i + 2);
      if (/^-?[ \t]*(?:'[^']+'|"[^"]+"|\\?[A-Za-z_][A-Za-z0-9_.-]*)/.test(rest)) {
        return normalized;
      }
    }

    if (ch === "'") {
      state = 'single';
      out += ch;
      i += 1;
      continue;
    }

    if (ch === '"') {
      state = 'double';
      out += ch;
      i += 1;
      continue;
    }

    if (ch === '#' && isTokenBoundary(normalized[i - 1])) {
      state = 'comment';
      out += ch;
      i += 1;
      continue;
    }

    if (ch === '\\') {
      const next = normalized[i + 1];
      if (next === '\n') {
        // POSIX line continuation: `\` immediately before `\n`.
        const hadSpaceBefore = out.endsWith(' ') || out.endsWith('\t');
        if (hadSpaceBefore) {
          out = out.replace(/[ \t]+$/, '');
        }
        let j = i + 2;
        while (j < normalized.length && (normalized[j] === ' ' || normalized[j] === '\t')) {
          j += 1;
        }
        const hadSpaceAfter = j > i + 2;
        // Preserve token separation with a single space if there was whitespace on either
        // side (unless at the very start of a line or immediately followed by another `\n`).
        if (
          (hadSpaceBefore || hadSpaceAfter) &&
          out.length > 0 &&
          !out.endsWith('\n') &&
          j < normalized.length &&
          normalized[j] !== '\n'
        ) {
          out += ' ';
        }
        i = j;
        continue;
      }
      if (next !== undefined) {
        // Escaped character (including `\\` before `\n`): consume both verbatim.
        out += ch + next;
        i += 2;
        continue;
      }
    }

    out += ch;
    i += 1;
  }

  return out;
}

export interface EncodeTerminalCommandOptions {
  /** Whether to press Enter after inserting the command. */
  execute: boolean;
  /** Whether the active shell has enabled xterm Bracketed Paste Mode (`?2004h`). */
  bracketedPaste: boolean;
}

/**
 * Encodes a prepared command string into the exact byte stream to write to
 * the PTY/SSH channel.
 */
export function encodeTerminalCommand(
  prepared: string,
  options: EncodeTerminalCommandOptions
): string {
  if (!prepared) return '';
  // Strip any embedded bracketed-paste control markers so snippet text cannot break out.
  const safe = prepared.replace(BRACKETED_PASTE_MARKERS_RE, '');
  const isMultiline = safe.includes('\n');
  const crText = safe.replace(/\n/g, '\r');

  if (!isMultiline) {
    return options.execute ? `${crText}\r` : crText;
  }

  if (options.bracketedPaste) {
    const wrapped = `${BRACKETED_PASTE_START}${crText}${BRACKETED_PASTE_END}`;
    return options.execute ? `${wrapped}\r` : wrapped;
  }

  return options.execute ? `${crText}\r` : crText;
}

/** Counts non-empty-bounded lines in a snippet command (for multi-line badges). */
export function countSnippetLines(raw: string): number {
  const trimmed = normalizeSnippetText(raw).replace(/^\n+|\n+$/g, '');
  if (!trimmed) return 0;
  return trimmed.split('\n').length;
}

/**
 * Builds a clean single-line card preview: backslash continuations collapse
 * naturally, and true multi-line statements join with ` ↵ `.
 */
export function formatSnippetPreview(raw: string): string {
  const prepared = prepareSnippetCommand(raw);
  if (!prepared) return '';
  return prepared
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .join(' ↵ ');
}

/**
 * Prepares and encodes a startup command (from a snippet or host config) for
 * immediate execution in a freshly connected PTY/SSH session. Returns null
 * when empty.
 */
export function encodeStartupCommand(raw: string, bracketedPaste: boolean): string | null {
  const prepared = prepareSnippetCommand(raw).trim();
  if (!prepared) return null;
  return encodeTerminalCommand(prepared, { execute: true, bracketedPaste });
}

const SNIPPET_PLACEHOLDER_RE = /\{\{\s*(\w+)\s*\}\}/g;

/** Extracts unique `{{var}}` placeholder names from a snippet command in order of appearance. */
export function extractSnippetPlaceholders(cmd: string): string[] {
  return [...new Set([...cmd.matchAll(SNIPPET_PLACEHOLDER_RE)].map((m) => m[1]))];
}

/** Substitutes `{{var}}` placeholders in a snippet command using the provided map. */
export function substituteSnippetPlaceholders(cmd: string, vars: Record<string, string>): string {
  let out = cmd;
  for (const [k, v] of Object.entries(vars)) {
    const escaped = k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(new RegExp(`\\{\\{\\s*${escaped}\\s*\\}\\}`, 'g'), v);
  }
  return out;
}

export const SNIPPET_VARS_STORAGE_KEY = 'drx.snippet.saved_vars.v1';

/** Reads all saved snippet variable maps from localStorage (safe in non-browser test envs). */
export function loadAllSavedSnippetVars(): Record<string, Record<string, string>> {
  try {
    if (typeof localStorage === 'undefined') return {};
    const raw = localStorage.getItem(SNIPPET_VARS_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, Record<string, string>>) : {};
  } catch {
    return {};
  }
}

export function loadSavedSnippetVars(snippetId: string): Record<string, string> {
  if (!snippetId) return {};
  const all = loadAllSavedSnippetVars();
  const entry = all[snippetId];
  return entry && typeof entry === 'object' ? entry : {};
}

export function saveSnippetVars(snippetId: string, vars: Record<string, string>): void {
  if (!snippetId) return;
  try {
    if (typeof localStorage === 'undefined') return;
    const all = loadAllSavedSnippetVars();
    all[snippetId] = { ...(all[snippetId] ?? {}), ...vars };
    localStorage.setItem(SNIPPET_VARS_STORAGE_KEY, JSON.stringify(all));
  } catch {}
}
