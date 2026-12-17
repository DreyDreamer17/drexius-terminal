/**
 * Usage-based (frecency) ranking for vault-backed snippets.
 *
 * Reads `useCount` and `lastUsedAt` directly from the encrypted SQLCipher
 * `snippets` rows (populated by `snippets_list` and updated by
 * `snippet_record_use`), keeping usage metadata inside the encrypted vault
 * instead of plaintext WebView `localStorage`.
 */

import type { Snippet } from './types';

export type SnippetSortMode = 'usage' | 'name';

const SNIPPET_SORT_STORAGE_KEY = 'drx.snippet.sort.v1';
const RECENCY_HALF_LIFE_HOURS = 24 * 7; // 7-day half-life suited for reusable workflows

/** Normalizes Unix timestamps stored in either seconds (SQLCipher) or milliseconds (JS Date.now). */
export function normalizeSnippetTimestampMs(ts: number | undefined): number {
  if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) return 0;
  return ts < 1e12 ? ts * 1000 : ts;
}

export function loadSnippetSortMode(): SnippetSortMode {
  try {
    const raw = localStorage.getItem(SNIPPET_SORT_STORAGE_KEY);
    return raw === 'name' ? 'name' : 'usage';
  } catch {
    return 'usage';
  }
}

export function saveSnippetSortMode(mode: SnippetSortMode): void {
  try {
    localStorage.setItem(SNIPPET_SORT_STORAGE_KEY, mode);
  } catch {}
}

/**
 * Computes a frecency score for a snippet from its vault usage counters.
 *
 * Unused snippets score `0` and remain in alphabetical order below any used
 * snippet. Frequency scales logarithmically (`log2(count + 1) * 45`) so a
 * heavily used snippet stays ahead of a one-off run, while a 7-day recency
 * decay (`0..60`) lets newly active snippets overtake stale ones over time.
 */
export function scoreSnippetUsage(
  snippet: Pick<Snippet, 'useCount' | 'lastUsedAt'>,
  nowMs = Date.now()
): number {
  const count = Math.max(0, Math.floor(snippet.useCount ?? 0));
  if (count <= 0) return 0;
  const freqScore = Math.log2(count + 1) * 45;
  const lastMs = normalizeSnippetTimestampMs(snippet.lastUsedAt);
  const ageHours = lastMs > 0 ? Math.max(0, (nowMs - lastMs) / 3_600_000) : RECENCY_HALF_LIFE_HOURS * 4;
  const recencyScore = 60 / (1 + ageHours / RECENCY_HALF_LIFE_HOURS);
  return freqScore + recencyScore;
}

function compareByName(a: Snippet, b: Snippet): number {
  return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }) || a.id.localeCompare(b.id);
}

/**
 * Filters, groups by folder, and ranks snippets either by usage frecency or
 * alphabetically. In `'usage'` mode, folders containing higher-ranked snippets
 * also float to the top.
 */
export function groupAndRankSnippets(
  snippets: readonly Snippet[],
  query: string,
  sortMode: SnippetSortMode = 'usage',
  nowMs = Date.now()
): [string, Snippet[]][] {
  const needle = query.trim().toLowerCase();
  const groups = new Map<string, Snippet[]>();

  for (const s of snippets) {
    if (needle) {
      const hay = `${s.name} ${s.command} ${s.tags.join(' ')} ${s.folder ?? ''}`.toLowerCase();
      if (!hay.includes(needle)) continue;
    }
    const folder = s.folder?.trim() || 'General';
    const list = groups.get(folder);
    if (list) list.push(s);
    else groups.set(folder, [s]);
  }

  const scoreCache = new Map<string, number>();
  const getScore = (s: Snippet) => {
    let sc = scoreCache.get(s.id);
    if (sc === undefined) {
      sc = scoreSnippetUsage(s, nowMs);
      scoreCache.set(s.id, sc);
    }
    return sc;
  };

  for (const list of groups.values()) {
    if (sortMode === 'name') {
      list.sort(compareByName);
    } else {
      list.sort((a, b) => {
        const diff = getScore(b) - getScore(a);
        if (Math.abs(diff) > 1e-6) return diff;
        const countDiff = (b.useCount ?? 0) - (a.useCount ?? 0);
        if (countDiff !== 0) return countDiff;
        const recDiff =
          normalizeSnippetTimestampMs(b.lastUsedAt) - normalizeSnippetTimestampMs(a.lastUsedAt);
        if (recDiff !== 0) return recDiff;
        return compareByName(a, b);
      });
    }
  }

  const entries = [...groups.entries()];
  if (sortMode === 'name') {
    entries.sort(([a], [b]) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
  } else {
    entries.sort(([folderA, listA], [folderB, listB]) => {
      const topA = listA.length ? getScore(listA[0]) : 0;
      const topB = listB.length ? getScore(listB[0]) : 0;
      const diff = topB - topA;
      if (Math.abs(diff) > 1e-6) return diff;
      return folderA.localeCompare(folderB, undefined, { sensitivity: 'base' });
    });
  }

  return entries;
}
