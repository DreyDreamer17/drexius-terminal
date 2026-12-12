import type { CommandHistoryItem } from './types';

export const BRACKETED_PASTE_START = '\x1b[200~';
export const BRACKETED_PASTE_END = '\x1b[201~';

export const COMMON_SHELL_COMMANDS = [
  'pm2 status',
  'pm2 logs',
  'pm2 restart all',
  'pm2 stop all',
  'pm2 list',
  'pm2 monit',
  'speedtest',
  'git status',
  'git pull',
  'git push',
  'git log --oneline -n 10',
  'git diff',
  'git checkout -b ',
  'git checkout ',
  'git branch -a',
  'git commit -m "',
  'docker ps -a',
  'docker compose up -d',
  'docker compose down',
  'docker compose logs -f --tail=100',
  'docker exec -it ',
  'docker images',
  'systemctl status ',
  'systemctl restart ',
  'journalctl -u ',
  'journalctl -xe',
  'kubectl get pods -A',
  'kubectl logs -f ',
  'kubectl describe pod ',
  'npm run dev',
  'npm run build',
  'npm test',
  'cargo check',
  'cargo build --release',
  'cargo test',
  'cargo run',
  'htop',
  'df -h',
  'free -h',
  'netstat -tulpn',
  'ss -tulpn',
  'tar -czvf ',
  'tar -xzvf ',
  'chmod +x ',
  'find . -name "',
  'grep -rnw . -e "',
  'curl -fsSL ',
];

const SENSITIVE_COMMAND_KEYWORDS = [
  'password',
  'passwd',
  'passphrase',
  'passcode',
  'token',
  'secret',
  'api_key',
  'apikey',
  'api-key',
  'private_key',
  'credential',
  'bearer ',
  'authorization:',
  'aws_secret_access_key',
  'ghp_',
  'github_pat_',
  'xoxb-',
  'xoxp-',
];

/**
 * Mirrors Rust `vault::history::looks_sensitive_command` on the frontend so secret-bearing
 * commands never enter in-memory ghost caches or browser fallback history.
 */
export function looksSensitiveCommand(cmd: string): boolean {
  const lower = cmd.toLowerCase();
  if (lower.includes('-----begin') && lower.includes('private key')) {
    return true;
  }
  return SENSITIVE_COMMAND_KEYWORDS.some((kw) => lower.includes(kw));
}

/**
 * Normalizes Unix timestamps stored in either seconds (Rust SQLite) or milliseconds (JS Date.now).
 */
export function normalizeHistoryTimestampMs(ts: number): number {
  if (!Number.isFinite(ts) || ts <= 0) return 0;
  return ts < 1e12 ? ts * 1000 : ts;
}

/**
 * Normalizes a working directory path for equality comparisons across hosts/sessions.
 */
export function normalizeHistoryCwd(cwd?: string | null): string {
  if (!cwd) return '';
  let out = cwd.trim().replace(/\\/g, '/');
  if (out.length > 1) {
    out = out.replace(/\/+$/, '');
  }
  return out;
}

export interface BracketedPasteExtractResult {
  /** True if this chunk started, continued, or ended a bracketed paste sequence. */
  handled: boolean;
  /** Unwrapped pasted text with `\x1b[200~` and `\x1b[201~` control wrappers removed. */
  text: string;
  /** Updated in-paste state to carry into the next `onData` chunk. */
  inPaste: boolean;
}

/**
 * Unwraps xterm.js Bracketed Paste (`\x1b[200~ ... \x1b[201~`) payloads across single or
 * multi-chunk `term.onData` callbacks so pasted commands are tracked and recorded just like
 * typed commands instead of being discarded by generic `\x1b` escape-sequence handling.
 */
export function extractBracketedPastePayload(
  data: string,
  wasInPaste: boolean,
): BracketedPasteExtractResult {
  if (!wasInPaste && !data.includes(BRACKETED_PASTE_START)) {
    return { handled: false, text: '', inPaste: false };
  }

  let inPaste = wasInPaste;
  let pos = 0;
  let out = '';

  while (pos < data.length) {
    if (!inPaste) {
      const startIdx = data.indexOf(BRACKETED_PASTE_START, pos);
      if (startIdx === -1) {
        // Trailing non-paste bytes after a completed paste (e.g. a trailing Enter)
        out += data.slice(pos);
        break;
      }
      if (startIdx > pos) {
        out += data.slice(pos, startIdx);
      }
      inPaste = true;
      pos = startIdx + BRACKETED_PASTE_START.length;
    } else {
      const endIdx = data.indexOf(BRACKETED_PASTE_END, pos);
      if (endIdx === -1) {
        const chunk = data.slice(pos);
        // Ctrl+C cancels an interrupted paste stream so state cannot wedge
        if (chunk.includes('\x03')) {
          inPaste = false;
        }
        out += chunk;
        break;
      }
      out += data.slice(pos, endIdx);
      inPaste = false;
      pos = endIdx + BRACKETED_PASTE_END.length;
    }
  }

  return { handled: true, text: out, inPaste };
}

/**
 * Strips a recognised shell prompt from the start of a logical terminal line; returns `null`
 * if no known prompt prefix matched.
 */
export function stripShellPrompt(line: string): string | null {
  // 1. user@host:path[$#%>] (standard Linux, macOS, bash, zsh)
  const userHost = line.match(/^(?:(?:\([^)]+\)\s*)?[a-zA-Z0-9_.\-]+@[a-zA-Z0-9_.\-]+[^$#%>]*[$#%>]\s+)(.*)$/);
  if (userHost && userHost[1] !== undefined) return userHost[1];

  // 2. Bracketed prompt: [user@host path]$ or (venv) [user@host path]#
  const bracketed = line.match(/^(?:(?:\([^)]+\)\s*)?\[[^\]]+\][$#%>]\s+)(.*)$/);
  if (bracketed && bracketed[1] !== undefined) return bracketed[1];

  // 3. PowerShell prompt: "PS C:\Users\name> " or "PS /home/user> "
  const powershell = line.match(/^PS\s+[^>]+>\s*(.*)$/);
  if (powershell && powershell[1] !== undefined) return powershell[1];

  // 4. Modern prompt glyphs: ❯, ➜, λ, », › (Starship, Pure, Oh-My-Zsh, Fish)
  const glyph = line.match(/^.*?[❯➜λ»›]\s*(.*)$/);
  if (glyph && glyph[1] !== undefined) return glyph[1];

  // 5. Box-drawing multiline prompt endings: "└─$ ", "╰─> ", "└─) ", "┗━# "
  const boxPrompt = line.match(/^[└╰┗├├─━─\s]+[$#%>)»]\s+(.*)$/);
  if (boxPrompt && boxPrompt[1] !== undefined) return boxPrompt[1];

  // 6. Secondary continuation prompt (PS2): "> command"
  const ps2 = line.match(/^>\s+(.*)$/);
  if (ps2 && ps2[1] !== undefined) return ps2[1];

  // 7. Simple prompt: "$ ", "# ", "% " at prompt start (without matching spaces in command body)
  const simple = line.match(/^(?:(?:\([^)]+\)\s*)?[a-zA-Z0-9_.\-~/:*]*?[$#%]\s+)(.*)$/);
  if (simple && simple[1] !== undefined) return simple[1];

  return null;
}

/**
 * Extracts the next word/path segment from a ghost suggestion suffix for word-wise partial
 * accept (`Ctrl+ArrowRight`).
 *
 * Examples:
 * - `" compose up -d"` -> `" compose"`
 * - `"cker compose up"` -> `"cker"`
 * - `"/log/nginx/error.log"` -> `"/log"`
 */
export function extractNextSuggestionWord(suffix: string): string {
  if (!suffix) return '';
  const match = suffix.match(/^\s*(?:\/[^\s/]*|[^\s/]+|\/)/);
  return match ? match[0] : suffix;
}

export interface GhostDismissal {
  count: number;
  lastAtMs: number;
}

export interface GhostRankContext {
  hostId?: string | null;
  cwd?: string | null;
  nowMs?: number;
  /** Last command executed in this pane — entries that historically followed it get a sequence bonus. */
  prevCommand?: string | null;
  /** Explicit Esc-dismissals per `${hostId}\0${command}` (see dismissalKey), session-scoped. */
  dismissals?: ReadonlyMap<string, GhostDismissal>;
}

export interface GhostSuggestionMatch {
  full: string;
  suffix: string;
  source: 'history' | 'builtin';
  /** Human-readable provenance for the ghost tooltip, e.g. "ran 12× · 2h ago · in app". */
  hint: string;
}

/** Key for dismissal bookkeeping: one command per host (null host = local terminal). */
export function dismissalKey(hostId: string | null | undefined, command: string): string {
  return `${hostId ?? ''}\0${command}`;
}

/** A cwd of exactly '~' means "never resolved" (pane default), not the home directory — treat as unknown. */
function normalizeKnownCwd(cwd?: string | null): string {
  const normalized = normalizeHistoryCwd(cwd);
  return normalized === '~' ? '' : normalized;
}

function pathSegments(path: string): string[] {
  return path.split('/').filter((s) => s.length > 0);
}

function commonSegmentCount(a: readonly string[], b: readonly string[]): number {
  let n = 0;
  while (n < a.length && n < b.length && a[n] === b[n]) n++;
  return n;
}

/** True when one path is a strict ancestor of the other (same project, different subdir). */
function isAncestorRelated(a: readonly string[], b: readonly string[]): boolean {
  if (a.length === b.length) return false;
  const [shorter, longer] = a.length < b.length ? [a, b] : [b, a];
  return shorter.every((seg, i) => seg === longer[i]);
}

function formatGhostAge(ageMs: number): string {
  if (ageMs < 60_000) return 'just now';
  if (ageMs < 3_600_000) return `${Math.round(ageMs / 60_000)}m ago`;
  if (ageMs < 86_400_000) return `${Math.round(ageMs / 3_600_000)}h ago`;
  return `${Math.round(ageMs / 86_400_000)}d ago`;
}

/** Esc-dismissal penalty: 15 points per dismissal (capped 60), decaying with a 24h half-life. */
export function dismissalPenalty(dismissal: GhostDismissal | undefined, nowMs: number): number {
  if (!dismissal || dismissal.count <= 0) return 0;
  const raw = Math.min(60, dismissal.count * 15);
  const ageHours = Math.max(0, nowMs - dismissal.lastAtMs) / 3_600_000;
  return raw * Math.pow(0.5, ageHours / 24);
}

export type GhostMatchKind = 'prefix' | 'word' | 'substring';

/** One ranked dropdown candidate (extends the ghost match with score + where it matched). */
export interface GhostSuggestionCandidate extends GhostSuggestionMatch {
  score: number;
  matchIndex: number;
  matchKind: GhostMatchKind;
}

interface ScoredGhostCandidate {
  entry: CommandHistoryItem | null;
  command: string;
  score: number;
  matchIndex: number;
  matchKind: GhostMatchKind;
  followsPrev: boolean;
  order: number;
}

/** Classifies a substring hit: at the start, at a word boundary, or mid-word. */
function classifyMatch(cmd: string, matchIndex: number): GhostMatchKind {
  if (matchIndex === 0) return 'prefix';
  return /[\s/=:]/.test(cmd[matchIndex - 1]) ? 'word' : 'substring';
}

function kindFactor(kind: GhostMatchKind): number {
  return kind === 'prefix' ? 1 : kind === 'word' ? 0.82 : 0.65;
}

function buildGhostHint(entry: CommandHistoryItem, nowMs: number, followsPrev: boolean): string {
  const runs = Math.max(1, entry.runCount ?? 1);
  const ageMs = Math.max(0, nowMs - normalizeHistoryTimestampMs(entry.executedAt));
  const bits: string[] = [];
  if (entry.starred) bits.push('starred');
  bits.push(`ran ${runs}× · ${formatGhostAge(ageMs)}`);
  const entryCwd = normalizeKnownCwd(entry.cwd);
  if (entryCwd) {
    const segs = pathSegments(entryCwd);
    bits.push(`in ${segs[segs.length - 1] ?? entryCwd}`);
  }
  if (followsPrev && entry.prevCommand) {
    const prev = entry.prevCommand.trim();
    bits.push(`follows ${prev.length > 32 ? `${prev.slice(0, 32)}…` : prev}`);
  }
  return bits.join(' · ');
}

/**
 * Scores every history entry matching `prefix` and returns candidates best-first.
 *
 * Scoring is multiplicative: a frecency base (recency decay + frequency) scaled by a
 * context factor, so strong frecency can occasionally overcome weaker context instead
 * of being permanently locked out by tier cliffs:
 *   same host ×1.25 · same-host same CWD ×1.28 more · ancestor/descendant CWD ×1.16 more
 *   · sibling CWDs sharing ≥2 leading segments ×1.08 more · other-host exact CWD ×1.15
 *   · starred ×1.5 · follows the pane's previous command ×1.35
 * Explicit Esc-dismissals subtract a decaying penalty. A cwd of '~' is "unknown" and
 * earns no CWD factor. With `includeSubstring`, mid-command matches are kept at a
 * discount (word-boundary ×0.82, mid-word ×0.65) for the dropdown list.
 */
function collectGhostCandidates(
  prefix: string,
  entries: readonly CommandHistoryItem[],
  context: GhostRankContext,
  includeSubstring: boolean,
): ScoredGhostCandidate[] {
  const prefixLower = prefix.toLowerCase();
  const targetHost = context.hostId ?? null;
  const targetCwd = normalizeKnownCwd(context.cwd);
  const targetSegs = pathSegments(targetCwd);
  const nowMs = context.nowMs ?? Date.now();
  const prevCommand = context.prevCommand?.trim() ?? '';

  const scored: ScoredGhostCandidate[] = [];

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const cmd = entry.command;
    if (!cmd || cmd.length <= prefix.length) continue;
    const matchIndex = cmd.toLowerCase().indexOf(prefixLower);
    if (matchIndex < 0) continue;
    if (!includeSubstring && matchIndex > 0) continue;
    const matchKind = classifyMatch(cmd, matchIndex);

    const entryHost = entry.hostId ?? null;
    const sameHost = entryHost === targetHost;
    const entryCwd = normalizeKnownCwd(entry.cwd);

    const executedMs = normalizeHistoryTimestampMs(entry.executedAt);
    const ageMs = Math.max(0, nowMs - executedMs);
    const ageHours = ageMs / 3_600_000;
    // 24h half-life recency (0..120) + immediate-session boost (+40 within 10 min)
    const recencyScore = 120 / (1 + ageHours / 24) + (ageMs <= 600_000 ? 40 : 0);
    // Log-scaled frequency (0..60); saturates around 16 runs by design
    const runs = Math.max(1, entry.runCount ?? 1);
    const freqScore = Math.min(60, Math.log2(runs) * 15);
    // Exact-case prefix match tie-breaker
    const caseBoost = cmd.startsWith(prefix) ? 5 : 0;

    let factor = 1;
    if (entry.starred) factor *= 1.5;
    if (sameHost) {
      factor *= 1.25;
      if (targetCwd && entryCwd) {
        if (entryCwd === targetCwd) {
          factor *= 1.28;
        } else {
          const entrySegs = pathSegments(entryCwd);
          if (isAncestorRelated(entrySegs, targetSegs)) {
            factor *= 1.16;
          } else if (commonSegmentCount(entrySegs, targetSegs) >= 2) {
            factor *= 1.08;
          }
        }
      }
    } else if (targetCwd && entryCwd === targetCwd) {
      factor *= 1.15;
    }

    const followsPrev =
      prevCommand.length > 0 && !!entry.prevCommand && entry.prevCommand.trim() === prevCommand;
    if (followsPrev) factor *= 1.35;
    factor *= kindFactor(matchKind);

    const base = 10 + recencyScore + freqScore + caseBoost;
    const penalty = dismissalPenalty(
      context.dismissals?.get(dismissalKey(entryHost, cmd)),
      nowMs,
    );
    const score = base * factor - penalty;

    scored.push({ entry, command: cmd, score, matchIndex, matchKind, followsPrev, order: i });
  }

  scored.sort((a, b) => b.score - a.score || a.order - b.order);
  return scored;
}

function toGhostCandidate(prefix: string, c: ScoredGhostCandidate, nowMs: number): GhostSuggestionCandidate {
  return {
    full: c.command,
    suffix: c.matchIndex === 0 ? c.command.slice(prefix.length) : '',
    source: c.entry ? 'history' : 'builtin',
    hint: c.entry ? buildGhostHint(c.entry, nowMs, c.followsPrev) : 'common command',
    score: c.score,
    matchIndex: c.matchIndex,
    matchKind: c.matchKind,
  };
}

/**
 * Selects the single best inline ghost suggestion for `prefix` (prefix matches only,
 * built-in commands as fallback), exactly as before the dropdown list existed.
 */
export function rankGhostSuggestion(
  prefix: string,
  entries: readonly CommandHistoryItem[],
  context: GhostRankContext = {},
  fallbackCommands: readonly string[] = COMMON_SHELL_COMMANDS,
): GhostSuggestionMatch | null {
  if (!prefix || prefix.trim().length < 2) return null;

  const prefixLower = prefix.toLowerCase();
  const nowMs = context.nowMs ?? Date.now();
  const candidates = collectGhostCandidates(prefix, entries, context, false);

  // Preserve the historical argmax floor: a candidate whose dismissal penalty drives
  // its score to ≤ -1 is treated as no match (falls through to built-ins), not shown.
  const best = candidates.find((c) => c.score > -1);
  if (best) {
    return {
      full: best.command,
      suffix: best.command.slice(prefix.length),
      source: 'history',
      hint: buildGhostHint(best.entry as CommandHistoryItem, nowMs, best.followsPrev),
    };
  }

  // Fallback to built-in common commands (prefer exact-case prefix match if available)
  let fallbackCaseFold: string | null = null;
  for (let i = 0; i < fallbackCommands.length; i++) {
    const cmd = fallbackCommands[i];
    if (cmd.length <= prefix.length) continue;
    if (cmd.startsWith(prefix)) {
      return { full: cmd, suffix: cmd.slice(prefix.length), source: 'builtin', hint: 'common command' };
    }
    if (!fallbackCaseFold && cmd.toLowerCase().startsWith(prefixLower)) {
      fallbackCaseFold = cmd;
    }
  }

  if (fallbackCaseFold) {
    return {
      full: fallbackCaseFold,
      suffix: fallbackCaseFold.slice(prefix.length),
      source: 'builtin',
      hint: 'common command',
    };
  }

  return null;
}

export interface GhostSuggestionListOptions {
  /** Max candidates returned (default 6). */
  limit?: number;
  /** Also match substrings anywhere in the command (dropdown mode). Default false = prefix only. */
  includeSubstring?: boolean;
}

/**
 * Ranked candidate list for the desktop dropdown, using the same scoring as the ghost
 * suggestion. With `includeSubstring` (dropdown mode), built-in commands are scored
 * into the same list (base weight only, no context) and duplicates collapse to the
 * best-scoring occurrence of each command string. Without it, this is the prefix-only
 * history ranking, with built-ins used only when history has no match.
 */
export function rankGhostSuggestions(
  prefix: string,
  entries: readonly CommandHistoryItem[],
  context: GhostRankContext = {},
  fallbackCommands: readonly string[] = COMMON_SHELL_COMMANDS,
  options: GhostSuggestionListOptions = {},
): GhostSuggestionCandidate[] {
  if (!prefix || prefix.trim().length < 2) return [];

  const limit = Math.max(1, options.limit ?? 6);
  const includeSubstring = options.includeSubstring ?? false;
  const nowMs = context.nowMs ?? Date.now();
  const prefixLower = prefix.toLowerCase();
  const targetHost = context.hostId ?? null;

  let candidates = collectGhostCandidates(prefix, entries, context, includeSubstring);

  if (includeSubstring) {
    for (let j = 0; j < fallbackCommands.length; j++) {
      const cmd = fallbackCommands[j];
      if (!cmd || cmd.length <= prefix.length) continue;
      const matchIndex = cmd.toLowerCase().indexOf(prefixLower);
      if (matchIndex < 0) continue;
      const matchKind = classifyMatch(cmd, matchIndex);
      const caseBoost = cmd.startsWith(prefix) ? 5 : 0;
      const penalty = dismissalPenalty(
        context.dismissals?.get(dismissalKey(targetHost, cmd)),
        nowMs,
      );
      candidates.push({
        entry: null,
        command: cmd,
        score: (10 + caseBoost) * kindFactor(matchKind) - penalty,
        matchIndex,
        matchKind,
        followsPrev: false,
        order: 1_000_000 + j,
      });
    }
    candidates.sort((a, b) => b.score - a.score || a.order - b.order);
  } else if (candidates.length === 0) {
    const only = rankGhostSuggestion(prefix, entries, context, fallbackCommands);
    return only ? [{ ...only, score: 0, matchIndex: 0, matchKind: 'prefix' }] : [];
  }

  // Deduplicate by command string, keeping the best-scoring occurrence.
  const seen = new Set<string>();
  const deduped: ScoredGhostCandidate[] = [];
  for (const c of candidates) {
    if (seen.has(c.command)) continue;
    seen.add(c.command);
    deduped.push(c);
    if (deduped.length >= limit) break;
  }
  return deduped.map((c) => toGhostCandidate(prefix, c, nowMs));
}

const MAX_STORE_UNSTARRED = 1000;

function trimStoreEntries(items: CommandHistoryItem[]): CommandHistoryItem[] {
  let unstarredCount = 0;
  const result: CommandHistoryItem[] = [];
  for (const item of items) {
    if (item.starred) {
      result.push(item);
    } else if (unstarredCount < MAX_STORE_UNSTARRED) {
      unstarredCount++;
      result.push(item);
    }
  }
  return result;
}

export type HistoryStoreListener = () => void;

/**
 * Shared in-memory command history store synced across all open terminal panes,
 * `CommandSearchModal`, and `LogsPanel`.
 */
export class CommandHistoryStore {
  private entries: CommandHistoryItem[] = [];
  private listeners = new Set<HistoryStoreListener>();
  private hydrated = false;
  private inflightHydration: Promise<CommandHistoryItem[]> | null = null;
  /** Session-scoped Esc-dismissal counts feeding rankGhostSuggestion penalties (not persisted). */
  private dismissals = new Map<string, GhostDismissal>();

  getEntries(): readonly CommandHistoryItem[] {
    return this.entries;
  }

  isHydrated(): boolean {
    return this.hydrated;
  }

  subscribe(listener: HistoryStoreListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(): void {
    for (const listener of this.listeners) {
      try {
        listener();
      } catch {
        /* listener errors must not break other subscribers */
      }
    }
  }

  async hydrate(
    loader: (limit: number) => Promise<CommandHistoryItem[]>,
    force = false,
  ): Promise<readonly CommandHistoryItem[]> {
    if (this.hydrated && !force) return this.entries;
    if (this.inflightHydration && !force) {
      await this.inflightHydration;
      return this.entries;
    }

    const req = loader(500)
      .then((items) => {
        const deduped: CommandHistoryItem[] = [];
        const seen = new Set<string>();
        for (const raw of items) {
          const cmd = (raw.command || '').trim();
          if (!cmd || looksSensitiveCommand(cmd)) continue;
          const key = `${raw.hostId ?? ''}\0${cmd}`;
          if (seen.has(key)) continue;
          seen.add(key);
          deduped.push({
            ...raw,
            command: cmd,
            runCount: Math.max(1, raw.runCount ?? 1),
          });
        }
        this.entries = trimStoreEntries(deduped);
        this.hydrated = true;
        this.emit();
        return this.entries;
      })
      .finally(() => {
        if (this.inflightHydration === req) {
          this.inflightHydration = null;
        }
      });

    this.inflightHydration = req;
    try {
      await req;
    } catch {
      /* ignore hydration errors when vault is locked */
    }
    return this.entries;
  }

  /**
   * Optimistically inserts or bumps a recorded command across all subscribed panes.
   */
  record(input: {
    id?: string;
    hostId?: string | null;
    hostLabel: string;
    command: string;
    cwd?: string | null;
    executedAt?: number;
    starred?: boolean;
    runCount?: number;
    prevCommand?: string | null;
  }): CommandHistoryItem | null {
    const trimmed = input.command.trim();
    if (!trimmed || looksSensitiveCommand(trimmed)) return null;

    const hostId = input.hostId ?? null;
    const executedAt = input.executedAt ?? Date.now();
    const idx = this.entries.findIndex(
      (e) => (e.hostId ?? null) === hostId && e.command === trimmed,
    );

    let nextItem: CommandHistoryItem;
    const nextList = [...this.entries];

    if (idx !== -1) {
      const prev = nextList[idx];
      nextList.splice(idx, 1);
      nextItem = {
        ...prev,
        id: input.id ?? prev.id,
        hostLabel: input.hostLabel || prev.hostLabel,
        cwd: input.cwd ?? prev.cwd,
        executedAt,
        starred: input.starred ?? prev.starred,
        runCount: input.runCount ?? Math.max(1, prev.runCount ?? 1) + 1,
        prevCommand: input.prevCommand ?? prev.prevCommand ?? null,
      };
    } else {
      nextItem = {
        id: input.id ?? `tmp-${executedAt}-${Math.random().toString(36).slice(2, 8)}`,
        hostId,
        hostLabel: input.hostLabel,
        command: trimmed,
        cwd: input.cwd ?? null,
        executedAt,
        starred: input.starred ?? false,
        runCount: input.runCount ?? 1,
        prevCommand: input.prevCommand ?? null,
      };
    }

    nextList.unshift(nextItem);
    this.entries = trimStoreEntries(nextList);
    this.emit();
    return nextItem;
  }

  /**
   * Reconciles an optimistic entry with the canonical persisted item returned by the backend.
   */
  reconcile(saved: CommandHistoryItem): void {
    const hostId = saved.hostId ?? null;
    const idx = this.entries.findIndex(
      (e) => e.id === saved.id || ((e.hostId ?? null) === hostId && e.command === saved.command),
    );
    const nextList = [...this.entries];
    if (idx !== -1) {
      nextList[idx] = {
        ...saved,
        runCount: Math.max(1, saved.runCount ?? nextList[idx].runCount ?? 1),
      };
    } else {
      nextList.unshift({ ...saved, runCount: Math.max(1, saved.runCount ?? 1) });
    }
    this.entries = trimStoreEntries(nextList);
    this.emit();
  }

  setStarred(id: string, starred: boolean): void {
    let changed = false;
    const nextList = this.entries.map((item) => {
      if (item.id === id) {
        changed = true;
        return { ...item, starred };
      }
      return item;
    });
    if (changed) {
      this.entries = nextList;
      this.emit();
    }
  }

  remove(id: string): void {
    const removed = this.entries.find((item) => item.id === id);
    const nextList = this.entries.filter((item) => item.id !== id);
    if (nextList.length !== this.entries.length) {
      this.entries = nextList;
      // A deleted command's dismissal record is moot; drop every host's entry for it.
      if (removed) {
        for (const key of [...this.dismissals.keys()]) {
          if (key.endsWith(`\0${removed.command}`)) this.dismissals.delete(key);
        }
      }
      this.emit();
    }
  }

  /** Records an explicit Esc-dismissal of `command` on `hostId` (session-scoped negative feedback). */
  recordDismissal(command: string, hostId?: string | null, atMs: number = Date.now()): void {
    const trimmed = command.trim();
    if (!trimmed) return;
    if (this.dismissals.size >= 2000) this.dismissals.clear();
    const key = dismissalKey(hostId, trimmed);
    const prev = this.dismissals.get(key);
    this.dismissals.set(key, { count: (prev?.count ?? 0) + 1, lastAtMs: atMs });
  }

  getDismissals(): ReadonlyMap<string, GhostDismissal> {
    return this.dismissals;
  }

  clearUnstarred(): void {
    const nextList = this.entries.filter((item) => item.starred);
    if (nextList.length !== this.entries.length) {
      this.entries = nextList;
      this.emit();
    }
  }

  reset(): void {
    this.entries = [];
    this.hydrated = false;
    this.inflightHydration = null;
    this.dismissals.clear();
    this.emit();
  }
}

export const commandHistoryStore = new CommandHistoryStore();
