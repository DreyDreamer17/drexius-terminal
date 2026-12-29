import type {
  Layout,
  Host,
  Pane,
  Tab,
  LayoutPreset,
  LayoutPresetPane,
  PopoutPaneEntry,
  Snippet,
} from './types.ts';
import { leafIds, toPresetTree, type LayoutNode } from './splitTree.ts';
import {
  extractSnippetPlaceholders,
  substituteSnippetPlaceholders,
} from './snippetCommand.ts';

export type { LayoutPreset, LayoutPresetPane };

export const BUILTIN_LAYOUT_PRESETS: LayoutPreset[] = [
  {
    id: 'builtin-dual-vert',
    name: 'Dual Vertical (50/50)',
    description: '50/50 vertical side-by-side',
    createdAt: 0,
    layout: 'vertical',
    isBuiltin: true,
    panes: [
      { hostId: '__current__', label: 'Pane 1 (Left)' },
      { hostId: '__local__', isLocal: true, label: 'Pane 2 (Right)' },
    ],
  },
  {
    id: 'builtin-dual-horiz',
    name: 'Dual Horizontal (50/50)',
    description: '50/50 horizontal stacked',
    createdAt: 0,
    layout: 'horizontal',
    isBuiltin: true,
    panes: [
      { hostId: '__current__', label: 'Pane 1 (Top)' },
      { hostId: '__local__', isLocal: true, label: 'Pane 2 (Bottom)' },
    ],
  },
  {
    id: 'builtin-main-left',
    name: 'Main Left + 2 Stacked Right',
    description: 'Large left IDE pane + 2 right stack',
    createdAt: 0,
    layout: 'main-left',
    isBuiltin: true,
    panes: [
      { hostId: '__current__', label: 'Main Left' },
      { hostId: '__local__', isLocal: true, label: 'Top Right' },
      { hostId: '__local__', isLocal: true, label: 'Bottom Right' },
    ],
  },
  {
    id: 'builtin-main-top',
    name: 'Main Top + 2 Side Bottom',
    description: 'Wide top editor + 2 bottom terminals',
    createdAt: 0,
    layout: 'main-top',
    isBuiltin: true,
    panes: [
      { hostId: '__current__', label: 'Main Top' },
      { hostId: '__local__', isLocal: true, label: 'Bottom Left' },
      { hostId: '__local__', isLocal: true, label: 'Bottom Right' },
    ],
  },
  {
    id: 'builtin-3-cols',
    name: 'Triple Columns (33/33/33)',
    description: '3 equal vertical columns',
    createdAt: 0,
    layout: '3-columns',
    isBuiltin: true,
    panes: [
      { hostId: '__current__', label: 'Column 1' },
      { hostId: '__local__', isLocal: true, label: 'Column 2' },
      { hostId: '__local__', isLocal: true, label: 'Column 3' },
    ],
  },
  {
    id: 'builtin-quad-grid',
    name: 'Quad Grid (2x2)',
    description: '4-quadrant 2x2 terminal grid',
    createdAt: 0,
    layout: 'grid',
    isBuiltin: true,
    panes: [
      { hostId: '__current__', label: 'Top Left' },
      { hostId: '__local__', isLocal: true, label: 'Top Right' },
      { hostId: '__local__', isLocal: true, label: 'Bottom Left' },
      { hostId: '__local__', isLocal: true, label: 'Bottom Right' },
    ],
  },
];

const PRESETS_STORAGE_KEY = 'drx.layout_presets.v1';

export function loadUserLayoutPresets(): LayoutPreset[] {
  try {
    const raw = localStorage.getItem(PRESETS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function saveUserLayoutPresets(presets: LayoutPreset[]): void {
  try {
    localStorage.setItem(PRESETS_STORAGE_KEY, JSON.stringify(presets));
  } catch {}
}

/**
 * Derives a tab title after its pane count changes. Auto titles keep the
 * "<base> +N" convention; a user-renamed tab (titleCustom) keeps its title
 * verbatim at every pane count. `singlePaneTitle` is the title to use when
 * the tab is back down to one pane and has no custom name.
 */
export function titleForPaneCount(
  current: Pick<Tab, 'title' | 'titleCustom'>,
  paneCount: number,
  singlePaneTitle: string,
): string {
  if (current.titleCustom) return current.title;
  if (paneCount > 1) return `${current.title.split(' +')[0]} +${paneCount - 1}`;
  return singlePaneTitle;
}

export function sanitizePresetCwd(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) return undefined;
  return trimmed;
}

/**
 * Normalizes a preset pane before saving to localStorage.
 *
 * Security invariant: when a pane references a vault snippet via `snippetId`,
 * `startupCommand` is intentionally stripped so encrypted vault snippet bodies
 * are never duplicated into plaintext localStorage.
 */
export function sanitizePresetPane(
  pp: LayoutPresetPane,
  hostMap: Map<string, Host>,
  snippetMap?: Map<string, Snippet>,
): LayoutPresetPane {
  const isLocal = pp.isLocal ?? pp.hostId === '__local__';
  const h = hostMap.get(pp.hostId);
  const lbl = h?.label || pp.hostLabel || pp.label || (isLocal ? 'Local Terminal' : 'Remote Session');
  const snippetId = pp.snippetId?.trim() || undefined;
  const resolvedSnippet = snippetId ? snippetMap?.get(snippetId) : undefined;
  const snippetName = snippetId
    ? (resolvedSnippet?.name || pp.snippetName?.trim() || undefined)
    : undefined;
  // Never store vault snippet command text alongside a snippetId in plaintext localStorage.
  const startupCommand = snippetId ? undefined : (pp.startupCommand?.trim() || undefined);
  const initialCwd = sanitizePresetCwd(pp.initialCwd);

  return {
    hostId: pp.hostId,
    isLocal,
    label: lbl,
    hostLabel: lbl,
    ...(h?.color ?? pp.color ? { color: h?.color ?? pp.color ?? undefined } : {}),
    ...(pp.poppedOut ? { poppedOut: true } : {}),
    ...(pp.popoutBounds ? { popoutBounds: pp.popoutBounds } : {}),
    ...(snippetId ? { snippetId } : {}),
    ...(snippetName ? { snippetName } : {}),
    ...(startupCommand ? { startupCommand } : {}),
    ...(initialCwd ? { initialCwd } : {}),
  };
}

export interface PresetDraftOptions {
  liveCwds?: Map<string, string>;
  snippetMap?: Map<string, Snippet>;
  poppedOutEntries?: PopoutPaneEntry[];
}

/** Builds editable LayoutPresetPane drafts in visual split-tree order from a live tab. */
export function buildPresetPaneDrafts(
  tree: LayoutNode,
  panes: Pane[],
  hostMap: Map<string, Host>,
  options?: PresetDraftOptions,
): { panes: LayoutPresetPane[]; popoutPanes: LayoutPresetPane[] } {
  const order = leafIds(tree);
  const byId = new Map(panes.map((p) => [p.id, p]));
  const ordered = order.map((id) => byId.get(id)).filter((p): p is Pane => !!p);
  const liveCwds = options?.liveCwds;
  const snippetMap = options?.snippetMap;

  const toDraft = (p: Pane, extra?: { poppedOut?: boolean; popoutBounds?: LayoutPresetPane['popoutBounds'] }): LayoutPresetPane => {
    const h = hostMap.get(p.hostId);
    const lbl = h?.label || (p.isLocal ? 'Local Terminal' : 'Remote Session');
    const cwd = sanitizePresetCwd(liveCwds?.get(p.id) ?? p.initialCwd);
    return sanitizePresetPane(
      {
        hostId: p.hostId,
        isLocal: p.isLocal,
        label: lbl,
        hostLabel: lbl,
        color: h?.color ?? undefined,
        ...(extra?.poppedOut ? { poppedOut: true } : {}),
        ...(extra?.popoutBounds ? { popoutBounds: extra.popoutBounds } : {}),
        ...(p.snippetId ? { snippetId: p.snippetId } : {}),
        ...(p.snippetName ? { snippetName: p.snippetName } : {}),
        ...(!p.snippetId && p.startupCommand?.trim() ? { startupCommand: p.startupCommand.trim() } : {}),
        ...(cwd ? { initialCwd: cwd } : {}),
      },
      hostMap,
      snippetMap,
    );
  };

  return {
    panes: ordered.map((p) => toDraft(p)),
    popoutPanes: (options?.poppedOutEntries ?? []).map((entry) =>
      toDraft(entry.pane, { poppedOut: true, popoutBounds: entry.bounds }),
    ),
  };
}

export interface CreateUserPresetOptions {
  liveCwds?: Map<string, string>;
  snippetMap?: Map<string, Snippet>;
  panesOverride?: LayoutPresetPane[];
  popoutPanesOverride?: LayoutPresetPane[];
}

function buildPresetDescription(paneCount: number, layout: Layout, popoutCount: number): string {
  const paneWord = paneCount === 1 ? 'pane' : 'panes';
  const popoutSuffix = popoutCount > 0 ? ` + ${popoutCount} popped out` : '';
  return `${paneCount} ${paneWord} (${getLayoutDescription(layout)}${popoutSuffix})`;
}

/** Snapshot a tab's free-form arrangement (plus any popped-out panes). Panes are stored in visual order. */
export function createUserPreset(
  name: string,
  tree: LayoutNode,
  panes: Pane[],
  hostMap: Map<string, Host>,
  poppedOutEntries?: PopoutPaneEntry[],
  tabName?: string,
  options?: CreateUserPresetOptions,
): LayoutPreset {
  const order = leafIds(tree);
  const drafts = buildPresetPaneDrafts(tree, panes, hostMap, {
    liveCwds: options?.liveCwds,
    snippetMap: options?.snippetMap,
    poppedOutEntries,
  });

  const presetPanes: LayoutPresetPane[] = options?.panesOverride
    ? options.panesOverride.map((pp) => sanitizePresetPane(pp, hostMap, options.snippetMap))
    : drafts.panes;

  const popoutPanes: LayoutPresetPane[] = options?.popoutPanesOverride
    ? options.popoutPanesOverride.map((pp) => sanitizePresetPane({ ...pp, poppedOut: true }, hostMap, options.snippetMap))
    : drafts.popoutPanes;

  const layout: Layout = presetPanes.length <= 1 ? 'single' : 'custom';

  return {
    id: 'preset_' + Date.now() + '_' + Math.random().toString(36).substring(2, 7),
    name: name.trim() || 'Custom Layout',
    ...(tabName?.trim() ? { tabName: tabName.trim() } : {}),
    description: buildPresetDescription(presetPanes.length, layout, popoutPanes.length),
    createdAt: Date.now(),
    layout,
    tree: toPresetTree(tree, order),
    panes: presetPanes,
    ...(popoutPanes.length > 0 ? { popoutPanes } : {}),
    isBuiltin: false,
  };
}

/** Updates an existing user layout preset's metadata and per-pane host/snippet/cwd bindings. */
export function updateUserPreset(
  existing: LayoutPreset,
  updates: {
    name: string;
    tabName?: string;
    panes: LayoutPresetPane[];
    popoutPanes?: LayoutPresetPane[];
  },
  hostMap: Map<string, Host>,
  snippetMap?: Map<string, Snippet>,
): LayoutPreset {
  const panes = updates.panes.map((pp) => sanitizePresetPane(pp, hostMap, snippetMap));
  const popoutPanes = (updates.popoutPanes ?? []).map((pp) =>
    sanitizePresetPane({ ...pp, poppedOut: true }, hostMap, snippetMap),
  );
  const tabName = updates.tabName?.trim() || undefined;
  const next: LayoutPreset = {
    ...existing,
    name: updates.name.trim() || existing.name || 'Custom Layout',
    description: buildPresetDescription(panes.length, existing.layout, popoutPanes.length),
    panes,
    isBuiltin: false,
  };
  if (tabName) {
    next.tabName = tabName;
  } else {
    delete next.tabName;
  }
  if (popoutPanes.length > 0) {
    next.popoutPanes = popoutPanes;
  } else {
    delete next.popoutPanes;
  }
  return next;
}

export interface ResolvedPresetPaneStartup {
  startupCommand?: string;
  snippetId?: string;
  snippetName?: string;
  initialCwd?: string;
  missingSnippet?: boolean;
}

export interface PresetRequiredVar {
  /** Vault snippet id, or `custom:<idx>` for ad-hoc commands with `{{var}}`. */
  scopeId: string;
  /** Human-readable snippet or pane label shown in the prompt. */
  scopeLabel: string;
  key: string;
  /** Whether this variable belongs to a vault snippet (so values can be saved to saved_vars). */
  isSnippet: boolean;
}

export interface ResolvedPresetLaunch {
  panes: ResolvedPresetPaneStartup[];
  popoutPanes: ResolvedPresetPaneStartup[];
  missingSnippets: Array<{ paneLabel: string; snippetId: string; snippetName: string }>;
  requiredVars: PresetRequiredVar[];
  usedSnippetIds: string[];
}

/**
 * Resolves a LayoutPreset's per-pane startup snippets / ad-hoc commands and `initialCwd`
 * against the unlocked vault snippets and any saved/provided `{{var}}` placeholder values.
 */
export function resolvePresetLaunch(
  preset: LayoutPreset,
  snippets: Snippet[],
  savedVarsBySnippet: Record<string, Record<string, string>> = {},
  providedVars: Record<string, Record<string, string>> = {},
): ResolvedPresetLaunch {
  const snippetMap = new Map(snippets.map((s) => [s.id, s]));
  const missingSnippets: ResolvedPresetLaunch['missingSnippets'] = [];
  const requiredVars: PresetRequiredVar[] = [];
  const seenVarKeys = new Set<string>();
  const usedSnippetSet = new Set<string>();

  const resolveList = (list: LayoutPresetPane[], isPopout: boolean): ResolvedPresetPaneStartup[] =>
    list.map((pp, idx) => {
      const paneLabel = pp.hostLabel || pp.label || (pp.isLocal ? 'Local Terminal' : `Pane ${idx + 1}`);
      const initialCwd = sanitizePresetCwd(pp.initialCwd);

      if (pp.snippetId) {
        const snippet = snippetMap.get(pp.snippetId);
        if (!snippet) {
          const fallbackName = pp.snippetName || 'Deleted snippet';
          missingSnippets.push({
            paneLabel,
            snippetId: pp.snippetId,
            snippetName: fallbackName,
          });
          return {
            snippetId: pp.snippetId,
            snippetName: fallbackName,
            ...(initialCwd ? { initialCwd } : {}),
            missingSnippet: true,
          };
        }

        usedSnippetSet.add(snippet.id);
        const placeholders = extractSnippetPlaceholders(snippet.command);
        const providedForSnippet = providedVars[snippet.id];
        const mergedVars: Record<string, string> = {
          ...(savedVarsBySnippet[snippet.id] ?? {}),
          ...(providedForSnippet ?? {}),
        };
        for (const key of placeholders) {
          const explicitlyProvided = Boolean(
            providedForSnippet && Object.prototype.hasOwnProperty.call(providedForSnippet, key),
          );
          const val = mergedVars[key];
          if (!explicitlyProvided && (val === undefined || val === '')) {
            const dedupeKey = `${snippet.id}::${key}`;
            if (!seenVarKeys.has(dedupeKey)) {
              seenVarKeys.add(dedupeKey);
              requiredVars.push({
                scopeId: snippet.id,
                scopeLabel: snippet.name,
                key,
                isSnippet: true,
              });
            }
          }
        }
        const resolvedCmd = placeholders.length
          ? substituteSnippetPlaceholders(snippet.command, mergedVars).trim()
          : snippet.command.trim();

        return {
          ...(resolvedCmd ? { startupCommand: resolvedCmd } : {}),
          snippetId: snippet.id,
          snippetName: snippet.name,
          ...(initialCwd ? { initialCwd } : {}),
        };
      }

      const rawCustom = pp.startupCommand?.trim();
      if (rawCustom) {
        const scopeId = `custom:${isPopout ? 'pop' : 'pane'}:${idx}`;
        const placeholders = extractSnippetPlaceholders(rawCustom);
        const providedForCustom = providedVars[scopeId];
        const customVars = providedForCustom ?? {};
        for (const key of placeholders) {
          const explicitlyProvided = Boolean(
            providedForCustom && Object.prototype.hasOwnProperty.call(providedForCustom, key),
          );
          const val = customVars[key];
          if (!explicitlyProvided && (val === undefined || val === '')) {
            const dedupeKey = `${scopeId}::${key}`;
            if (!seenVarKeys.has(dedupeKey)) {
              seenVarKeys.add(dedupeKey);
              requiredVars.push({
                scopeId,
                scopeLabel: `${paneLabel} (Pane ${idx + 1})`,
                key,
                isSnippet: false,
              });
            }
          }
        }
        const resolvedCmd = placeholders.length
          ? substituteSnippetPlaceholders(rawCustom, customVars).trim()
          : rawCustom;
        return {
          ...(resolvedCmd ? { startupCommand: resolvedCmd } : {}),
          ...(initialCwd ? { initialCwd } : {}),
        };
      }

      return {
        ...(initialCwd ? { initialCwd } : {}),
      };
    });

  return {
    panes: resolveList(preset.panes, false),
    popoutPanes: resolveList(preset.popoutPanes ?? [], true),
    missingSnippets,
    requiredVars,
    usedSnippetIds: [...usedSnippetSet],
  };
}

/**
 * Strips one-shot `startupCommand` from panes before persisting workspace state
 * so restarting the app does not unexpectedly re-run commands on cold boot,
 * while preserving `snippetId`/`snippetName` metadata for header badges and
 * saving layout presets.
 */
export function sanitizePaneForPersistence(pane: Pane): Pane {
  if (pane.startupCommand === undefined) return pane;
  const { startupCommand: _omit, ...rest } = pane;
  return rest;
}

export function sanitizeTabsForPersistence(tabs: Tab[]): Tab[] {
  return tabs.map((tab) =>
    Array.isArray(tab.panes)
      ? { ...tab, panes: tab.panes.map(sanitizePaneForPersistence) }
      : tab,
  );
}

export function sanitizePopoutsForPersistence(popouts: PopoutPaneEntry[]): PopoutPaneEntry[] {
  return popouts.map((entry) => ({
    ...entry,
    pane: sanitizePaneForPersistence(entry.pane),
  }));
}

export function getLayoutDescription(layout: Layout): string {
  switch (layout) {
    case 'vertical':
      return '2 Columns (Side-by-side)';
    case 'horizontal':
      return '2 Rows (Stacked)';
    case 'main-left':
      return '1 Main Left + 2 Stacked Right';
    case 'main-right':
      return '2 Stacked Left + 1 Main Right';
    case 'main-top':
      return '1 Main Top + 2 Side-by-side Bottom';
    case 'main-bottom':
      return '2 Side-by-side Top + 1 Main Bottom';
    case '3-columns':
      return '3 Columns (Side-by-side)';
    case '3-rows':
      return '3 Rows (Stacked)';
    case '4-columns':
      return '4 Columns (Side-by-side)';
    case 'columns':
      return 'Columns (Side-by-side)';
    case 'rows':
      return 'Rows (Stacked)';
    case 'grid':
      return 'Grid';
    case 'custom':
      return 'Free-form split layout';
    case 'single':
    default:
      return 'Single Pane';
  }
}
