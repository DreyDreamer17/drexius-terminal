import { useMemo, useState, type Dispatch, type SetStateAction } from 'react';
import {
  AlertTriangle,
  Bookmark,
  ChevronDown,
  Code2,
  Columns2,
  Columns3,
  FolderOpen,
  Grid2x2,
  Layers,
  PanelLeft,
  PanelTop,
  Pencil,
  Play,
  Rows2,
  Search,
  Terminal as TerminalIcon,
  Trash2,
  X,
  Zap,
} from 'lucide-react';
import {
  BUILTIN_LAYOUT_PRESETS,
  type LayoutPreset,
  type LayoutPresetPane,
  type PresetRequiredVar,
} from '../lib/layoutPresets';
import { formatSnippetPreview } from '../lib/snippetCommand';
import { groupAndRankSnippets } from '../lib/snippetRanking';
import type { SplitDirection } from '../lib/splitTree';
import type { DrexiusTheme } from '../lib/themes';
import type { Host, Layout, Pane, PopoutPaneEntry, Snippet, Tab } from '../lib/types';
import { LOCAL_HOST, type SplitMenuState, type SplitPaneStartupOptions } from '../lib/workspaceState';
import { BackPriority } from '../lib/backNavigation';
import { useBackHandler } from '../hooks/useBackHandler';
import { cn } from '../utils/cn';
import { CustomSelect, type SelectOption } from './CustomSelect';
import { OsIcon } from './OsIcon';

export interface SplitMenuPopoverProps {
  splitMenu: SplitMenuState;
  setSplitMenu: Dispatch<SetStateAction<SplitMenuState | null>>;
  theme: DrexiusTheme;
  activeTab: Tab | null;
  activePane: Pane | undefined;
  hosts: Host[];
  hostMap: Map<string, Host>;
  snippets: Snippet[];
  userPresets: LayoutPreset[];
  poppedOutPanes: PopoutPaneEntry[];
  onSplitPaneInDirection: (
    direction: SplitDirection,
    targetHost?: Host,
    fromPaneId?: string,
    startup?: SplitPaneStartupOptions,
  ) => void;
  onChangeActiveTabLayout: (layout: Layout) => void;
  onEqualizeActiveTab: () => void;
  onOpenSavePresetModal: (defaultName: string) => Promise<void> | void;
  onEditPreset: (preset: LayoutPreset) => void;
  onApplyLayoutPreset: (preset: LayoutPreset) => Promise<void> | void;
  onDeletePreset: (id: string, name: string) => void;
}

export function SplitMenuPopover({
  splitMenu,
  setSplitMenu,
  theme,
  activeTab,
  activePane,
  hosts,
  hostMap,
  snippets,
  userPresets,
  poppedOutPanes,
  onSplitPaneInDirection,
  onChangeActiveTabLayout,
  onEqualizeActiveTab,
  onOpenSavePresetModal,
  onEditPreset,
  onApplyLayoutPreset,
  onDeletePreset,
}: SplitMenuPopoverProps) {
  useBackHandler(true, () => setSplitMenu(null), BackPriority.POPOVER);

  const [selectedSnippetId, setSelectedSnippetId] = useState<string | null>(null);
  const [showSnippetPicker, setShowSnippetPicker] = useState(false);
  const [snippetQuery, setSnippetQuery] = useState('');

  const snippetMap = useMemo(() => new Map(snippets.map((s) => [s.id, s])), [snippets]);
  const selectedSnippet = selectedSnippetId ? snippetMap.get(selectedSnippetId) ?? null : null;
  const rankedSnippetGroups = useMemo(
    () => groupAndRankSnippets(snippets, snippetQuery, 'usage'),
    [snippets, snippetQuery],
  );
  const startupOption: SplitPaneStartupOptions | undefined = selectedSnippet
    ? { snippet: selectedSnippet }
    : undefined;

  const canSavePreset = Boolean(
    activeTab && activeTab.kind !== 'sftp' && (activeTab.panes.length > 0 || poppedOutPanes.length > 0),
  );

  return (
    <>
      <div className="fixed inset-0 z-40" onClick={() => setSplitMenu(null)} />
      <div
        className="fixed z-50 w-80 overflow-hidden rounded-xl border p-2.5 shadow-2xl backdrop-blur-xl ring-1 ring-white/10 text-slate-200"
        style={{
          top: splitMenu.top,
          left: Math.min(splitMenu.left, window.innerWidth - 340),
          backgroundColor: theme.xterm.background || '#0e131d',
          borderColor: `${theme.accent}30`,
          boxShadow: `0 16px 36px rgba(0,0,0,0.6), 0 0 20px ${theme.accent}15`,
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <div
          className="pointer-events-none absolute inset-x-0 top-0 h-20 opacity-20"
          style={{ background: `radial-gradient(ellipse at top, ${theme.accent} 0%, transparent 70%)` }}
        />

        {/* Top Navigation Tabs */}
        <div className="relative z-10 flex items-center gap-1 p-0.5 mb-2.5 rounded-lg bg-white/[0.04] border border-white/5 text-xs">
          <button
            type="button"
            onClick={() => setSplitMenu((prev) => (prev ? { ...prev, tab: 'split' } : null))}
            className={cn(
              'flex-1 py-1 rounded-md text-[11px] font-medium transition text-center flex items-center justify-center gap-1.5',
              splitMenu.tab === 'split' ? 'bg-white/10 text-white shadow-sm' : 'text-slate-400 hover:text-slate-200'
            )}
            style={splitMenu.tab === 'split' ? { color: theme.accent } : undefined}
          >
            <Columns2 className="h-3 w-3" />
            Split
          </button>
          <button
            type="button"
            onClick={() => setSplitMenu((prev) => (prev ? { ...prev, tab: 'layout' } : null))}
            className={cn(
              'flex-1 py-1 rounded-md text-[11px] font-medium transition text-center flex items-center justify-center gap-1.5',
              splitMenu.tab === 'layout' ? 'bg-white/10 text-white shadow-sm' : 'text-slate-400 hover:text-slate-200'
            )}
            style={splitMenu.tab === 'layout' ? { color: theme.accent } : undefined}
          >
            <Layers className="h-3 w-3" />
            Layout
          </button>
          <button
            type="button"
            onClick={() => setSplitMenu((prev) => (prev ? { ...prev, tab: 'presets' } : null))}
            className={cn(
              'flex-1 py-1 rounded-md text-[11px] font-medium transition text-center flex items-center justify-center gap-1.5',
              splitMenu.tab === 'presets' ? 'bg-white/10 text-white shadow-sm' : 'text-slate-400 hover:text-slate-200'
            )}
            style={splitMenu.tab === 'presets' ? { color: theme.accent } : undefined}
          >
            <Bookmark className="h-3 w-3" />
            Presets
          </button>
        </div>

        {/* Tab 1: Directional Split */}
        {splitMenu.tab === 'split' && (
          <div className="relative z-10 py-1 space-y-2">
            <div>
              <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-400 px-1 mb-1 flex items-center justify-between">
                <span>Split Direction</span>
                <span className="text-[9px] font-mono text-slate-500">From active pane</span>
              </div>
              <div className="grid grid-cols-4 gap-1 p-1 rounded-lg bg-black/30 border border-white/5">
                {(['left', 'right', 'up', 'down'] as const).map((dir) => {
                  const isSelected = splitMenu.direction === dir;
                  const label = dir === 'left' ? '← Left' : dir === 'right' ? 'Right →' : dir === 'up' ? '↑ Up' : '↓ Down';
                  return (
                    <button
                      key={dir}
                      type="button"
                      onClick={() => setSplitMenu((prev) => (prev ? { ...prev, direction: dir } : null))}
                      className={cn(
                        'py-1 rounded text-[10px] font-semibold tracking-wide transition border',
                        isSelected
                          ? 'text-white'
                          : 'text-slate-400 hover:text-white border-transparent hover:bg-white/5'
                      )}
                      style={
                        isSelected
                          ? {
                              backgroundColor: `${theme.accent}25`,
                              borderColor: `${theme.accent}60`,
                              color: theme.accent,
                            }
                          : undefined
                      }
                    >
                      {label}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Optional Startup Snippet Selector */}
            <div className="pt-1 border-t border-white/5 space-y-1.5">
              <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-400 px-1 flex items-center justify-between">
                <span>Run Snippet on Open</span>
                <span className="text-[9px] font-mono text-slate-500">Optional</span>
              </div>

              {selectedSnippet ? (
                <div className="flex items-center gap-1.5 rounded-lg border border-violet-400/35 bg-violet-500/15 px-2 py-1.5 text-xs">
                  <Code2 className="h-3.5 w-3.5 shrink-0 text-violet-300" />
                  <button
                    type="button"
                    onClick={() => setShowSnippetPicker((v) => !v)}
                    className="min-w-0 flex-1 text-left"
                    title={selectedSnippet.command}
                  >
                    <div className="truncate font-medium text-violet-100">{selectedSnippet.name}</div>
                    <div className="truncate font-mono text-[10px] text-violet-300/75">
                      {formatSnippetPreview(selectedSnippet.command)}
                    </div>
                  </button>
                  <button
                    type="button"
                    title="Clear startup snippet"
                    onClick={() => {
                      setSelectedSnippetId(null);
                      setShowSnippetPicker(false);
                    }}
                    className="rounded p-0.5 text-violet-300/80 hover:bg-white/10 hover:text-white transition"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  disabled={snippets.length === 0}
                  onClick={() => setShowSnippetPicker((v) => !v)}
                  className="flex w-full items-center justify-between rounded-lg border border-white/10 bg-white/[0.03] px-2.5 py-1.5 text-left text-xs text-slate-300 hover:bg-white/[0.07] hover:text-white transition disabled:opacity-45"
                >
                  <span className="flex items-center gap-1.5 truncate">
                    <Code2 className="h-3.5 w-3.5 shrink-0 text-violet-300/80" />
                    <span className="truncate text-[11px]">
                      {snippets.length === 0 ? 'No saved snippets yet' : 'None (empty shell)'}
                    </span>
                  </span>
                  {snippets.length > 0 && (
                    <ChevronDown
                      className={cn(
                        'h-3.5 w-3.5 shrink-0 text-slate-400 transition-transform',
                        showSnippetPicker && 'rotate-180'
                      )}
                    />
                  )}
                </button>
              )}

              {showSnippetPicker && snippets.length > 0 && (
                <div className="rounded-lg border border-white/10 bg-black/40 p-1.5 space-y-1">
                  <div className="relative">
                    <Search className="pointer-events-none absolute left-2 top-1/2 h-3 w-3 -translate-y-1/2 text-slate-500" />
                    <input
                      type="text"
                      value={snippetQuery}
                      onChange={(e) => setSnippetQuery(e.target.value)}
                      placeholder="Filter snippets…"
                      autoFocus
                      className="w-full rounded-md border border-white/10 bg-black/30 py-1 pl-6 pr-2 text-[11px] text-slate-100 placeholder:text-slate-500 focus:border-violet-400/50 focus:outline-none"
                    />
                  </div>
                  <div className="max-h-32 overflow-y-auto space-y-0.5 pr-0.5">
                    {selectedSnippet && (
                      <button
                        type="button"
                        onClick={() => {
                          setSelectedSnippetId(null);
                          setShowSnippetPicker(false);
                          setSnippetQuery('');
                        }}
                        className="flex w-full items-center gap-2 rounded-md px-2 py-1 text-left text-[11px] text-slate-400 hover:bg-white/10 hover:text-white transition"
                      >
                        <X className="h-3 w-3 shrink-0" />
                        <span>None (empty shell)</span>
                      </button>
                    )}
                    {rankedSnippetGroups.length === 0 ? (
                      <div className="px-2 py-1.5 text-[11px] text-slate-500 italic">No matching snippets</div>
                    ) : (
                      rankedSnippetGroups.map(([folder, list]) => (
                        <div key={folder}>
                          <div className="px-1.5 pt-1 pb-0.5 text-[9px] font-semibold uppercase tracking-wider text-slate-500">
                            {folder}
                          </div>
                          {list.map((s) => (
                            <button
                              key={s.id}
                              type="button"
                              onClick={() => {
                                setSelectedSnippetId(s.id);
                                setShowSnippetPicker(false);
                                setSnippetQuery('');
                              }}
                              className={cn(
                                'flex w-full items-center gap-2 rounded-md px-2 py-1 text-left transition',
                                s.id === selectedSnippetId
                                  ? 'bg-violet-500/20 text-violet-100'
                                  : 'text-slate-200 hover:bg-white/10 hover:text-white'
                              )}
                            >
                              <Code2 className="h-3 w-3 shrink-0 text-violet-300" />
                              <div className="min-w-0 flex-1">
                                <div className="truncate text-[11px] font-medium">{s.name}</div>
                                <div className="truncate font-mono text-[9.5px] text-slate-400">
                                  {formatSnippetPreview(s.command)}
                                </div>
                              </div>
                            </button>
                          ))}
                        </div>
                      ))
                    )}
                  </div>
                </div>
              )}
            </div>

            <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-400 px-1 pt-1 border-t border-white/5 truncate">
              {selectedSnippet ? `Split & Run “${selectedSnippet.name}” on` : 'Split with Host'}
            </div>

            <div className="space-y-0.5 max-h-48 overflow-y-auto pr-0.5">
              {/* Option 1: Current host (Duplicate) */}
              {activePane && hostMap.get(activePane.hostId) && (
                <button
                  type="button"
                  onClick={() => {
                    const h = hostMap.get(activePane.hostId);
                    if (h) onSplitPaneInDirection(splitMenu.direction, h, undefined, startupOption);
                    setSplitMenu(null);
                  }}
                  className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-xs text-slate-200 hover:bg-white/10 hover:text-white transition group"
                >
                  <Zap className="h-4 w-4 shrink-0" style={{ color: theme.accent }} />
                  <div className="min-w-0 flex-1">
                    <div className="font-medium text-white flex items-center gap-1.5">
                      <span className="truncate">{hostMap.get(activePane.hostId)?.label}</span>
                      <span
                        className="text-[9px] rounded border px-1 py-0 font-mono shrink-0"
                        style={{
                          backgroundColor: `${theme.accent}18`,
                          borderColor: `${theme.accent}35`,
                          color: theme.accent,
                        }}
                      >
                        Current
                      </span>
                    </div>
                    <div className="text-[10px] text-slate-400 truncate">
                      {selectedSnippet
                        ? `Open pane on this host & run ${selectedSnippet.name}`
                        : 'Duplicate session on this host'}
                    </div>
                  </div>
                </button>
              )}

              {/* Option 2: Local Terminal */}
              {(!activePane || !activePane.isLocal) && (
                <button
                  type="button"
                  onClick={() => {
                    onSplitPaneInDirection(splitMenu.direction, LOCAL_HOST, undefined, startupOption);
                    setSplitMenu(null);
                  }}
                  className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-xs text-slate-200 hover:bg-white/10 hover:text-white transition group"
                >
                  <TerminalIcon className="h-4 w-4 text-emerald-400 shrink-0" />
                  <div className="min-w-0 flex-1">
                    <div className="font-medium text-white">Local Terminal</div>
                    <div className="text-[10px] text-slate-400 truncate">
                      {selectedSnippet ? `Open local pane & run ${selectedSnippet.name}` : 'Open local shell split'}
                    </div>
                  </div>
                </button>
              )}

              {/* Other saved hosts */}
              {hosts
                .filter((h) => h.id !== activePane?.hostId)
                .map((h) => (
                  <button
                    key={h.id}
                    type="button"
                    onClick={() => {
                      onSplitPaneInDirection(splitMenu.direction, h, undefined, startupOption);
                      setSplitMenu(null);
                    }}
                    className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-xs text-slate-200 hover:bg-white/10 hover:text-white transition group"
                  >
                    <OsIcon os={h.os} color={h.color} size={16} />
                    <div className="min-w-0 flex-1 truncate">
                      <div className="font-medium text-white truncate">{h.label}</div>
                      <div className="text-[10px] text-slate-400 font-mono truncate">
                        {h.username}@{h.hostname}
                      </div>
                    </div>
                  </button>
                ))}
            </div>
          </div>
        )}

        {/* Tab 2: Layout Switcher */}
        {splitMenu.tab === 'layout' && (
          <div className="relative z-10 py-1 space-y-1.5">
            <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-400 px-1">
              Active Tab Layout ({activeTab?.panes.length ?? 0} panes)
            </div>
            {!activeTab || activeTab.panes.length < 2 ? (
              <div className="p-3 text-center text-xs text-slate-400 bg-white/[0.02] rounded-lg border border-white/5">
                Split the current tab into 2+ panes to switch between multi-pane geometries.
              </div>
            ) : (
              <>
                <div className="grid grid-cols-2 gap-1.5 max-h-56 overflow-y-auto pr-0.5">
                  {(() => {
                    const n = activeTab.panes.length;
                    const items: Array<{ layout: Layout; label: string; desc: string; icon: typeof Columns3 }> = [
                      { layout: 'columns', label: 'Columns', desc: `${n} side by side`, icon: Columns3 },
                      { layout: 'rows', label: 'Rows', desc: `${n} stacked`, icon: Rows2 },
                      ...(n >= 3
                        ? [
                            { layout: 'grid' as Layout, label: 'Grid', desc: 'As square as possible', icon: Grid2x2 },
                            { layout: 'main-left' as Layout, label: 'Main Left', desc: 'Large left, rest stacked', icon: PanelLeft },
                            { layout: 'main-right' as Layout, label: 'Main Right', desc: 'Rest stacked, large right', icon: PanelLeft },
                            { layout: 'main-top' as Layout, label: 'Main Top', desc: 'Wide top, rest below', icon: PanelTop },
                            { layout: 'main-bottom' as Layout, label: 'Main Bottom', desc: 'Rest above, wide bottom', icon: PanelTop },
                          ]
                        : []),
                    ];
                    return items.map((item) => {
                      const isCurrent = activeTab.layout === item.layout;
                      const IconComponent = item.icon;
                      return (
                        <button
                          key={item.layout}
                          type="button"
                          onClick={() => {
                            onChangeActiveTabLayout(item.layout);
                            setSplitMenu(null);
                          }}
                          className={cn(
                            'flex flex-col items-start p-2 rounded-lg border text-left transition',
                            isCurrent
                              ? 'bg-white/10 text-white'
                              : 'bg-white/[0.03] text-slate-300 hover:bg-white/[0.07] border-white/5'
                          )}
                          style={
                            isCurrent
                              ? {
                                  backgroundColor: `${theme.accent}20`,
                                  borderColor: `${theme.accent}60`,
                                  boxShadow: `0 0 10px ${theme.accent}20`,
                                }
                              : undefined
                          }
                        >
                          <div className="flex items-center gap-1.5 w-full">
                            <IconComponent className="h-3.5 w-3.5" style={{ color: isCurrent ? theme.accent : undefined }} />
                            <span className="text-xs font-semibold">{item.label}</span>
                          </div>
                          <span className="text-[10px] text-slate-400 mt-0.5">{item.desc}</span>
                        </button>
                      );
                    });
                  })()}
                </div>
                <button
                  type="button"
                  onClick={() => {
                    onEqualizeActiveTab();
                    setSplitMenu(null);
                  }}
                  className="flex w-full items-center justify-between rounded-lg border border-white/5 bg-white/[0.03] px-2.5 py-1.5 text-left text-xs text-slate-200 transition hover:bg-white/[0.07]"
                >
                  <span className="font-semibold">Equalize splits</span>
                  <span className="font-mono text-[10px] text-slate-500">Ctrl+Shift+N</span>
                </button>
                <div className="px-1 text-[10px] leading-snug text-slate-500">
                  Drag the dividers between panes to resize; double-click one to split evenly.
                </div>
              </>
            )}
          </div>
        )}

        {/* Tab 3: Presets & Templates */}
        {splitMenu.tab === 'presets' && (
          <div className="relative z-10 py-1 space-y-2">
            <button
              type="button"
              disabled={!canSavePreset}
              onClick={() => {
                onOpenSavePresetModal(activeTab?.title || `Workspace ${userPresets.length + 1}`);
                setSplitMenu(null);
              }}
              className="flex w-full items-center justify-center gap-1.5 rounded-lg py-1.5 text-xs font-medium border transition disabled:opacity-40"
              style={{
                backgroundColor: `${theme.accent}20`,
                borderColor: `${theme.accent}50`,
                color: theme.accent,
              }}
            >
              <Bookmark className="h-3.5 w-3.5" />
              <span>Save Current Tab Layout Preset</span>
            </button>

            {/* User Presets */}
            <div>
              <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-400 px-1 mb-1">
                My Saved Presets ({userPresets.length})
              </div>
              {userPresets.length === 0 ? (
                <div className="px-2 py-1 text-[11px] text-slate-400 italic">No custom presets saved yet.</div>
              ) : (
                <div className="space-y-1 max-h-44 overflow-y-auto pr-0.5">
                  {userPresets.map((p) => {
                    const allPresetPanes = [...p.panes, ...(p.popoutPanes ?? [])];
                    const startupBadges = allPresetPanes
                      .map((pp) => {
                        if (pp.snippetId) {
                          const live = snippetMap.get(pp.snippetId);
                          return {
                            label: live?.name || pp.snippetName || 'Deleted snippet',
                            missing: !live,
                          };
                        }
                        if (pp.startupCommand?.trim()) {
                          return { label: formatSnippetPreview(pp.startupCommand), missing: false };
                        }
                        return null;
                      })
                      .filter((x): x is { label: string; missing: boolean } => x !== null);
                    const hasMissing = startupBadges.some((b) => b.missing);

                    return (
                      <div
                        key={p.id}
                        className="group flex items-center justify-between gap-1 rounded-lg px-2 py-1.5 bg-white/[0.03] hover:bg-white/[0.08] border border-white/5 transition"
                      >
                        <button
                          type="button"
                          onClick={() => {
                            onApplyLayoutPreset(p);
                            setSplitMenu(null);
                          }}
                          className="flex-1 text-left min-w-0"
                        >
                          <div className="text-xs font-medium text-white truncate flex items-center gap-1.5">
                            <span className="truncate">{p.name}</span>
                            <span className="text-[9px] px-1 py-0 rounded bg-white/10 text-slate-300 font-mono shrink-0">
                              {p.layout}
                            </span>
                            {p.popoutPanes && p.popoutPanes.length > 0 && (
                              <span className="text-[9px] px-1 py-0 rounded bg-cyan-500/20 text-cyan-300 font-mono shrink-0">
                                +{p.popoutPanes.length} pop-out
                              </span>
                            )}
                            {hasMissing && (
                              <span
                                title="One or more snippets referenced by this preset are no longer in the vault"
                                className="text-amber-400 shrink-0"
                              >
                                <AlertTriangle className="h-3 w-3" />
                              </span>
                            )}
                          </div>
                          <div className="text-[10px] text-slate-400 truncate">
                            {p.panes.length} {p.panes.length === 1 ? 'pane' : 'panes'}:{' '}
                            {p.panes
                              .map((pp: LayoutPresetPane) => {
                                const hostLbl = pp.hostLabel || pp.label || (pp.isLocal ? 'Local' : 'Host');
                                const liveSnip = pp.snippetId ? snippetMap.get(pp.snippetId)?.name || pp.snippetName : null;
                                const cmdLbl = liveSnip || (pp.startupCommand?.trim() ? formatSnippetPreview(pp.startupCommand) : null);
                                return cmdLbl ? `${hostLbl} · ${cmdLbl}` : hostLbl;
                              })
                              .join(', ')}
                          </div>
                          {startupBadges.length > 0 && (
                            <div className="mt-1 flex flex-wrap items-center gap-1">
                              {startupBadges.slice(0, 3).map((b, i) => (
                                <span
                                  key={`${p.id}_b_${i}`}
                                  className={cn(
                                    'inline-flex max-w-[110px] items-center gap-1 rounded px-1 py-0.2 text-[9px] font-medium border',
                                    b.missing
                                      ? 'border-amber-400/30 bg-amber-500/15 text-amber-300'
                                      : 'border-violet-400/30 bg-violet-500/15 text-violet-300'
                                  )}
                                >
                                  <Code2 className="h-2.5 w-2.5 shrink-0" />
                                  <span className="truncate">{b.label}</span>
                                </span>
                              ))}
                              {startupBadges.length > 3 && (
                                <span className="text-[9px] font-mono text-slate-500">
                                  +{startupBadges.length - 3}
                                </span>
                              )}
                            </div>
                          )}
                        </button>
                        <div className="nx-snippet-actions flex shrink-0 items-center gap-0.5 opacity-0 group-hover:opacity-100 transition">
                          <button
                            type="button"
                            title="Edit preset panes & startup snippets"
                            onClick={() => {
                              onEditPreset(p);
                              setSplitMenu(null);
                            }}
                            className="p-1 text-slate-400 hover:text-cyan-300 transition"
                          >
                            <Pencil className="h-3 w-3" />
                          </button>
                          <button
                            type="button"
                            title="Delete preset"
                            onClick={() => onDeletePreset(p.id, p.name)}
                            className="p-1 text-slate-400 hover:text-rose-400 transition"
                          >
                            <Trash2 className="h-3 w-3" />
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Builtin Templates */}
            <div className="pt-1 border-t border-white/5">
              <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-400 px-1 mb-1">
                Built-in Templates
              </div>
              <div className="space-y-1 max-h-36 overflow-y-auto pr-0.5">
                {BUILTIN_LAYOUT_PRESETS.map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    onClick={() => {
                      onApplyLayoutPreset(p);
                      setSplitMenu(null);
                    }}
                    className="w-full flex items-center justify-between rounded-lg px-2 py-1.5 bg-white/[0.03] hover:bg-white/[0.08] border border-white/5 transition text-left"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="text-xs font-medium text-white truncate flex items-center gap-1.5">
                        <span>{p.name}</span>
                        <span className="text-[9px] px-1 py-0 rounded bg-white/10 text-slate-300 font-mono">
                          {p.layout}
                        </span>
                      </div>
                      <div className="text-[10px] text-slate-400 truncate">{p.description}</div>
                    </div>
                    <span className="text-[10px] font-mono shrink-0 ml-1" style={{ color: theme.accent }}>
                      Launch →
                    </span>
                  </button>
                ))}
              </div>
            </div>
          </div>
        )}
      </div>
    </>
  );
}

export interface SaveLayoutPresetModalProps {
  mode: 'create' | 'edit';
  theme: DrexiusTheme;
  layoutDescription: string;
  hosts: Host[];
  hostMap: Map<string, Host>;
  snippets: Snippet[];
  paneDrafts: LayoutPresetPane[];
  setPaneDrafts: Dispatch<SetStateAction<LayoutPresetPane[]>>;
  popoutDrafts: LayoutPresetPane[];
  setPopoutDrafts: Dispatch<SetStateAction<LayoutPresetPane[]>>;
  presetNameInput: string;
  setPresetNameInput: (v: string) => void;
  presetTabNameInput: string;
  setPresetTabNameInput: (v: string) => void;
  onClose: () => void;
  onSave: () => void;
}

const CUSTOM_CMD_VALUE = '__custom__';
const SNIPPET_VALUE_PREFIX = 'snippet:';

export function SaveLayoutPresetModal({
  mode,
  theme,
  layoutDescription,
  hosts,
  hostMap,
  snippets,
  paneDrafts,
  setPaneDrafts,
  popoutDrafts,
  setPopoutDrafts,
  presetNameInput,
  setPresetNameInput,
  presetTabNameInput,
  setPresetTabNameInput,
  onClose,
  onSave,
}: SaveLayoutPresetModalProps) {
  useBackHandler(true, onClose, BackPriority.MODAL);

  // Track rows explicitly switched to "Custom command" even while their input is still empty.
  const [customModeRows, setCustomModeRows] = useState<Set<string>>(() => {
    const initial = new Set<string>();
    paneDrafts.forEach((pp, i) => {
      if (!pp.snippetId && pp.startupCommand?.trim()) initial.add(`pane:${i}`);
    });
    popoutDrafts.forEach((pp, i) => {
      if (!pp.snippetId && pp.startupCommand?.trim()) initial.add(`pop:${i}`);
    });
    return initial;
  });

  const snippetMap = useMemo(() => new Map(snippets.map((s) => [s.id, s])), [snippets]);

  const rankedSnippets = useMemo(
    () => groupAndRankSnippets(snippets, '', 'usage').flatMap(([, list]) => list),
    [snippets],
  );

  const hostOptions = useMemo<SelectOption<string>[]>(() => {
    const opts: SelectOption<string>[] = [
      {
        value: LOCAL_HOST.id,
        label: 'Local Terminal',
        sublabel: 'Native local shell',
        icon: <TerminalIcon className="h-3.5 w-3.5 text-emerald-400" />,
      },
    ];
    for (const h of hosts) {
      if (h.id === LOCAL_HOST.id) continue;
      opts.push({
        value: h.id,
        label: h.label,
        sublabel: `${h.username}@${h.hostname}`,
        icon: <OsIcon os={h.os} color={h.color} size={14} />,
      });
    }
    return opts;
  }, [hosts]);

  const baseStartupOptions = useMemo<SelectOption<string>[]>(() => {
    const opts: SelectOption<string>[] = [
      {
        value: '',
        label: 'None (empty shell)',
        sublabel: 'Open shell without auto-running a command',
      },
      {
        value: CUSTOM_CMD_VALUE,
        label: 'Custom command…',
        sublabel: 'Type an ad-hoc CLI app or command',
        icon: <TerminalIcon className="h-3.5 w-3.5 text-cyan-300" />,
      },
    ];
    for (const s of rankedSnippets) {
      opts.push({
        value: `${SNIPPET_VALUE_PREFIX}${s.id}`,
        label: s.name,
        sublabel: formatSnippetPreview(s.command),
        icon: <Code2 className="h-3.5 w-3.5 text-violet-300" />,
      });
    }
    return opts;
  }, [rankedSnippets]);

  const renderPaneRow = (
    draft: LayoutPresetPane,
    idx: number,
    isPopout: boolean,
    updateList: Dispatch<SetStateAction<LayoutPresetPane[]>>,
  ) => {
    const rowKey = `${isPopout ? 'pop' : 'pane'}:${idx}`;
    const isCustomMode = !draft.snippetId && (customModeRows.has(rowKey) || Boolean(draft.startupCommand));
    const startupValue = draft.snippetId
      ? `${SNIPPET_VALUE_PREFIX}${draft.snippetId}`
      : isCustomMode
        ? CUSTOM_CMD_VALUE
        : '';
    const isMissingSnippet = Boolean(draft.snippetId && !snippetMap.has(draft.snippetId));

    const startupOptions: SelectOption<string>[] = isMissingSnippet
      ? [
          {
            value: `${SNIPPET_VALUE_PREFIX}${draft.snippetId}`,
            label: `Missing: ${draft.snippetName || 'Deleted snippet'}`,
            sublabel: 'Snippet was deleted or is in another vault',
            icon: <AlertTriangle className="h-3.5 w-3.5 text-amber-400" />,
          },
          ...baseStartupOptions,
        ]
      : baseStartupOptions;

    const isMissingHost = draft.hostId !== LOCAL_HOST.id && !hostMap.has(draft.hostId);
    const effectiveHostId = draft.hostId;
    const rowHostOptions: SelectOption<string>[] = isMissingHost
      ? [
          {
            value: draft.hostId,
            label: `Missing: ${draft.hostLabel || draft.label || 'Removed host'}`,
            sublabel: 'Host was removed (falls back to Local Terminal)',
            icon: <AlertTriangle className="h-3.5 w-3.5 text-amber-400" />,
          },
          ...hostOptions,
        ]
      : hostOptions;

    const patchRow = (patch: Partial<LayoutPresetPane>) => {
      updateList((prev) => prev.map((item, i) => (i === idx ? { ...item, ...patch } : item)));
    };

    return (
      <div
        key={rowKey}
        className="rounded-xl border border-white/10 bg-white/[0.025] p-2.5 space-y-2"
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 text-[11px] font-semibold text-slate-300">
            <span
              className="inline-flex h-4 min-w-4 items-center justify-center rounded px-1 font-mono text-[10px]"
              style={{
                backgroundColor: isPopout ? 'rgba(34,211,238,0.18)' : `${theme.accent}22`,
                color: isPopout ? '#67e8f9' : theme.accent,
              }}
            >
              {isPopout ? `P${idx + 1}` : idx + 1}
            </span>
            <span>{isPopout ? `Pop-out Pane ${idx + 1}` : `Pane ${idx + 1}`}</span>
          </div>
          {isMissingSnippet && (
            <span className="inline-flex items-center gap-1 rounded border border-amber-400/30 bg-amber-500/10 px-1.5 py-0.5 text-[10px] text-amber-300">
              <AlertTriangle className="h-3 w-3" />
              Snippet missing
            </span>
          )}
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
          <div>
            <label className="block text-[10px] font-medium uppercase tracking-wider text-slate-400 mb-1">
              Target Host
            </label>
            <CustomSelect
              value={effectiveHostId}
              options={rowHostOptions}
              theme={theme}
              className="py-1.5 px-2.5 text-[11px] rounded-lg"
              onChange={(nextHostId) => {
                const h = hostMap.get(nextHostId);
                const isLocal = nextHostId === LOCAL_HOST.id;
                const lbl = h?.label || (isLocal ? 'Local Terminal' : 'Remote Session');
                patchRow({
                  hostId: nextHostId,
                  isLocal,
                  label: lbl,
                  hostLabel: lbl,
                  color: h?.color ?? undefined,
                });
              }}
            />
          </div>

          <div>
            <label className="block text-[10px] font-medium uppercase tracking-wider text-slate-400 mb-1">
              Run on Open
            </label>
            <CustomSelect
              value={startupValue}
              options={startupOptions}
              theme={theme}
              className="py-1.5 px-2.5 text-[11px] rounded-lg"
              onChange={(val) => {
                if (!val) {
                  setCustomModeRows((prev) => {
                    const next = new Set(prev);
                    next.delete(rowKey);
                    return next;
                  });
                  patchRow({
                    snippetId: undefined,
                    snippetName: undefined,
                    startupCommand: undefined,
                  });
                } else if (val === CUSTOM_CMD_VALUE) {
                  setCustomModeRows((prev) => new Set(prev).add(rowKey));
                  patchRow({
                    snippetId: undefined,
                    snippetName: undefined,
                    startupCommand: draft.startupCommand ?? '',
                  });
                } else if (val.startsWith(SNIPPET_VALUE_PREFIX)) {
                  const id = val.slice(SNIPPET_VALUE_PREFIX.length);
                  const snip = snippetMap.get(id);
                  setCustomModeRows((prev) => {
                    const next = new Set(prev);
                    next.delete(rowKey);
                    return next;
                  });
                  patchRow({
                    snippetId: id,
                    snippetName: snip?.name || draft.snippetName,
                    startupCommand: undefined,
                  });
                }
              }}
            />
          </div>
        </div>

        {isCustomMode && (
          <div className="space-y-1">
            <input
              type="text"
              value={draft.startupCommand ?? ''}
              onChange={(e) => patchRow({ startupCommand: e.target.value })}
              placeholder="e.g. opencode, btop, lazygit"
              className="w-full rounded-lg border border-white/10 bg-black/30 px-2.5 py-1.5 font-mono text-[11px] text-slate-100 placeholder:text-slate-500 focus:border-cyan-400/50 focus:outline-none"
            />
            <div className="text-[10px] text-slate-500">
              Stored locally in this layout preset. Use a vault snippet for commands containing secrets.
            </div>
          </div>
        )}

        <div className="flex items-center gap-1.5">
          <div className="relative flex-1">
            <FolderOpen className="pointer-events-none absolute left-2.5 top-1/2 h-3 w-3 -translate-y-1/2 text-slate-500" />
            <input
              type="text"
              value={draft.initialCwd ?? ''}
              onChange={(e) => patchRow({ initialCwd: e.target.value })}
              placeholder="Working directory (optional, e.g. ~/projects/app)"
              className="w-full rounded-lg border border-white/10 bg-black/25 py-1 pl-7 pr-7 font-mono text-[11px] text-slate-200 placeholder:text-slate-500 focus:border-white/25 focus:outline-none"
            />
            {draft.initialCwd && (
              <button
                type="button"
                title="Clear working directory"
                onClick={() => patchRow({ initialCwd: undefined })}
                className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-0.5 text-slate-500 hover:bg-white/10 hover:text-slate-200 transition"
              >
                <X className="h-3 w-3" />
              </button>
            )}
          </div>
        </div>
      </div>
    );
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm animate-in fade-in duration-150"
      onClick={onClose}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="flex max-h-[85vh] w-full max-w-xl flex-col rounded-2xl border p-5 shadow-2xl backdrop-blur-xl ring-1 ring-white/10 text-slate-200"
        style={{
          backgroundColor: theme.xterm.background || '#0e131d',
          borderColor: `${theme.accent}30`,
          boxShadow: `0 20px 50px rgba(0,0,0,0.8), 0 0 30px ${theme.accent}20`,
        }}
      >
        <div className="flex shrink-0 items-center justify-between pb-3 border-b border-white/10">
          <div className="flex items-center gap-2">
            <Bookmark className="h-4 w-4" style={{ color: theme.accent }} />
            <h3 className="font-semibold text-white text-sm">
              {mode === 'edit' ? 'Edit Layout Preset' : 'Save Layout Preset'}
            </h3>
            <span className="rounded bg-white/10 px-1.5 py-0.5 font-mono text-[10px] text-slate-300">
              {layoutDescription}
            </span>
          </div>
          <button type="button" onClick={onClose} className="text-slate-400 hover:text-white transition">
            <X className="h-4 w-4" />
          </button>
        </div>

        <div
          className={cn(
            'min-h-0 flex-1 py-4 pr-1 space-y-4',
            paneDrafts.length + popoutDrafts.length > 2 ? 'overflow-y-auto' : 'overflow-visible',
          )}
        >
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-medium text-slate-300 mb-1.5">Preset Name</label>
              <input
                type="text"
                autoFocus
                value={presetNameInput}
                onChange={(e) => setPresetNameInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') onSave();
                  if (e.key === 'Escape') onClose();
                }}
                placeholder="e.g. Dev Cockpit, Full Stack"
                className="w-full rounded-xl border border-white/10 bg-white/5 px-3 py-2 text-xs text-white placeholder-slate-500 focus:outline-none focus:ring-1"
                style={{ borderColor: `${theme.accent}60` }}
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-300 mb-1.5">
                Tab Name <span className="text-slate-500 font-normal">(optional)</span>
              </label>
              <input
                type="text"
                value={presetTabNameInput}
                onChange={(e) => setPresetTabNameInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') onSave();
                  if (e.key === 'Escape') onClose();
                }}
                placeholder="Defaults to preset name"
                className="w-full rounded-xl border border-white/10 bg-white/5 px-3 py-2 text-xs text-white placeholder-slate-500 focus:outline-none focus:ring-1"
                style={{ borderColor: `${theme.accent}60` }}
              />
            </div>
          </div>

          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                Panes ({paneDrafts.length})
              </span>
              <span className="text-[10px] text-slate-500">
                Assign a vault snippet or command to auto-run on pane creation
              </span>
            </div>
            <div className="space-y-2">
              {paneDrafts.map((draft, idx) => renderPaneRow(draft, idx, false, setPaneDrafts))}
            </div>
          </div>

          {popoutDrafts.length > 0 && (
            <div className="space-y-2 pt-2 border-t border-white/10">
              <div className="text-[11px] font-semibold uppercase tracking-wider text-cyan-300">
                Popped-Out Panes ({popoutDrafts.length})
              </div>
              <div className="space-y-2">
                {popoutDrafts.map((draft, idx) => renderPaneRow(draft, idx, true, setPopoutDrafts))}
              </div>
            </div>
          )}
        </div>

        <div className="flex shrink-0 items-center justify-end gap-2 pt-3 border-t border-white/10">
          <button
            type="button"
            onClick={onClose}
            className="px-3 py-1.5 text-xs rounded-lg text-slate-400 hover:text-white hover:bg-white/5 transition"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={onSave}
            className="px-4 py-1.5 text-xs font-semibold rounded-lg text-white transition shadow-sm"
            style={{
              backgroundColor: theme.accent,
              color: 'var(--nx-accent-fg, #050810)',
            }}
          >
            {mode === 'edit' ? 'Save Changes' : 'Save Preset'}
          </button>
        </div>
      </div>
    </div>
  );
}

export interface PresetVarsModalProps {
  title: string;
  requiredVars: PresetRequiredVar[];
  theme: DrexiusTheme;
  onCancel: () => void;
  onSubmit: (values: Record<string, Record<string, string>>) => void;
}

export function PresetVarsModal({
  title,
  requiredVars,
  theme,
  onCancel,
  onSubmit,
}: PresetVarsModalProps) {
  useBackHandler(true, onCancel, BackPriority.MODAL);

  const [values, setValues] = useState<Record<string, Record<string, string>>>(() => {
    const init: Record<string, Record<string, string>> = {};
    for (const v of requiredVars) {
      if (!init[v.scopeId]) init[v.scopeId] = {};
      init[v.scopeId][v.key] = '';
    }
    return init;
  });

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm animate-in fade-in duration-150"
      onClick={onCancel}
    >
      <form
        onClick={(e) => e.stopPropagation()}
        onSubmit={(e) => {
          e.preventDefault();
          onSubmit(values);
        }}
        className="w-full max-w-md rounded-2xl border p-5 shadow-2xl backdrop-blur-xl ring-1 ring-white/10 text-slate-200"
        style={{
          backgroundColor: theme.xterm.background || '#0e131d',
          borderColor: `${theme.accent}35`,
          boxShadow: `0 20px 50px rgba(0,0,0,0.8), 0 0 30px ${theme.accent}20`,
        }}
      >
        <div className="flex items-center justify-between pb-3 border-b border-white/10">
          <div className="flex items-center gap-2 min-w-0">
            <Code2 className="h-4 w-4 shrink-0 text-violet-300" />
            <h3 className="font-semibold text-white text-sm truncate">Fill Snippet Variables</h3>
          </div>
          <button type="button" onClick={onCancel} className="text-slate-400 hover:text-white transition">
            <X className="h-4 w-4" />
          </button>
        </div>

        <p className="mt-3 text-xs text-slate-400">
          Enter values for <span className="text-slate-200 font-medium">{title}</span> before opening panes:
        </p>

        <div className="mt-3 max-h-64 overflow-y-auto space-y-2.5 pr-1">
          {requiredVars.map((item, idx) => (
            <div key={`${item.scopeId}::${item.key}`} className="space-y-1">
              <div className="flex items-center justify-between gap-2 text-[11px]">
                <label className="font-mono text-cyan-300">{`{{${item.key}}}`}</label>
                <span className="truncate text-[10px] text-slate-500">{item.scopeLabel}</span>
              </div>
              <input
                type="text"
                autoFocus={idx === 0}
                value={values[item.scopeId]?.[item.key] ?? ''}
                onChange={(e) =>
                  setValues((prev) => ({
                    ...prev,
                    [item.scopeId]: {
                      ...(prev[item.scopeId] ?? {}),
                      [item.key]: e.target.value,
                    },
                  }))
                }
                placeholder={item.key}
                className="w-full rounded-lg border border-white/10 bg-black/30 px-2.5 py-1.5 font-mono text-xs text-slate-100 placeholder:text-slate-500 focus:border-cyan-400/50 focus:outline-none"
              />
            </div>
          ))}
        </div>

        <div className="mt-4 flex items-center justify-end gap-2 pt-3 border-t border-white/10">
          <button
            type="button"
            onClick={onCancel}
            className="px-3 py-1.5 text-xs rounded-lg text-slate-400 hover:text-white hover:bg-white/5 transition"
          >
            Cancel
          </button>
          <button
            type="submit"
            className="flex items-center gap-1.5 px-4 py-1.5 text-xs font-semibold rounded-lg transition shadow-sm"
            style={{
              backgroundColor: theme.accent,
              color: 'var(--nx-accent-fg, #050810)',
            }}
          >
            <Play className="h-3 w-3" />
            Launch
          </button>
        </div>
      </form>
    </div>
  );
}
