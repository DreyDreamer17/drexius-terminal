import { useMemo, useState } from 'react';
import {
  Search,
  Plus,
  Play,
  Radio,
  ClipboardPaste,
  Pencil,
  Trash2,
  Code2,
  Columns2,
  Check,
  X,
  Rocket,
  Sparkles,
  Flame,
  ArrowDownAZ,
} from 'lucide-react';
import type { Snippet } from '../lib/types';
import { registry } from '../lib/sessions';
import { classifyRisk } from '../lib/ollama';
import { SNIPPET_STARTER_TEMPLATES } from '../lib/deployPresets';
import {
  countSnippetLines,
  encodeTerminalCommand,
  extractSnippetPlaceholders,
  formatSnippetPreview,
  loadSavedSnippetVars,
  normalizeSnippetText,
  prepareSnippetCommand,
  saveSnippetVars,
  substituteSnippetPlaceholders,
} from '../lib/snippetCommand';
import {
  groupAndRankSnippets,
  loadSnippetSortMode,
  saveSnippetSortMode,
  type SnippetSortMode,
} from '../lib/snippetRanking';
import { BackPriority } from '../lib/backNavigation';
import { useBackHandler } from '../hooks/useBackHandler';
import { cn } from '../utils/cn';

interface Props {
  snippets: Snippet[];
  activePaneId: string | null;
  onSave: (s: Snippet) => void;
  onDelete: (id: string) => void;
  onRecordUse?: (id: string) => void;
  /** Opens a new split pane (or new local tab if none is open) and runs this snippet on open. */
  onOpenInSplit?: (snippet: Snippet, resolvedCommand: string) => void;
  onOpenDeploy?: () => void;
  /** Shows a close (✕) button in the non-drawer header. Drawer mode closes via drawer.onClose. */
  onClose?: () => void;
  toast: (m: string) => void;
  /** Phone drawer: the header is drawn in the modal language (badge, uppercase title, close). */
  drawer?: { accent: string; onClose: () => void };
}

export function SnippetsPanel({
  snippets,
  activePaneId,
  onSave,
  onDelete,
  onRecordUse,
  onOpenInSplit,
  onOpenDeploy,
  onClose,
  toast,
  drawer,
}: Props) {
  const [q, setQ] = useState('');
  const [sortMode, setSortMode] = useState<SnippetSortMode>(() => loadSnippetSortMode());
  const [editing, setEditing] = useState<Snippet | null>(null);
  const [showTemplates, setShowTemplates] = useState(false);
  const [running, setRunning] = useState<{
    s: Snippet;
    vars: Record<string, string>;
    broadcast: boolean;
    insertOnly?: boolean;
    openInSplit?: boolean;
  } | null>(null);

  useBackHandler(running !== null, () => setRunning(null), BackPriority.PANEL_SUBVIEW);
  useBackHandler(showTemplates, () => setShowTemplates(false), BackPriority.PANEL_SUBVIEW);
  useBackHandler(editing !== null, () => setEditing(null), BackPriority.PANEL_SUBVIEW);

  const toggleSortMode = () => {
    setSortMode((prev) => {
      const next: SnippetSortMode = prev === 'usage' ? 'name' : 'usage';
      saveSnippetSortMode(next);
      return next;
    });
  };

  const groups = useMemo(
    () => groupAndRankSnippets(snippets, q, sortMode),
    [snippets, q, sortMode]
  );

  const exec = (cmd: string, broadcast: boolean, snippetId?: string) => {
    const targets = broadcast
      ? registry.all().filter((p) => p.status === 'connected')
      : [registry.get(activePaneId ?? '')].filter((p): p is NonNullable<typeof p> =>
          Boolean(p && p.status === 'connected')
        );
    if (!targets.length) {
      toast('No connected session to run on');
      return;
    }
    targets.forEach((p) => {
      if (p.insert) {
        p.insert(cmd, true);
      } else {
        const prepared = prepareSnippetCommand(cmd);
        if (!prepared) return;
        p.send(
          encodeTerminalCommand(prepared, {
            execute: true,
            bracketedPaste: Boolean(p.term?.modes.bracketedPasteMode),
          })
        );
      }
    });
    if (snippetId) onRecordUse?.(snippetId);
    toast(broadcast ? `Broadcast to ${targets.length} session(s)` : 'Snippet executed');
  };

  /** Type the command into the active pane without pressing Enter, so it can be
   *  reviewed/edited first. Collapses `\` continuations and uses bracketed paste
   *  for true multi-line scripts so nothing executes prematurely. */
  const insertIntoTerminal = (cmd: string, snippetId?: string) => {
    const target = registry.get(activePaneId ?? '');
    if (!target || target.status !== 'connected') {
      toast('No connected session to insert into');
      return;
    }
    if (target.insert) {
      target.insert(cmd, false);
    } else {
      const prepared = prepareSnippetCommand(cmd);
      if (!prepared) return;
      target.send(
        encodeTerminalCommand(prepared, {
          execute: false,
          bracketedPaste: Boolean(target.term?.modes.bracketedPasteMode),
        })
      );
    }
    if (snippetId) onRecordUse?.(snippetId);
    toast('Inserted into terminal');
  };

  const start = (s: Snippet, broadcast: boolean, insertOnly = false, openInSplit = false) => {
    const ph = extractSnippetPlaceholders(s.command);
    if (ph.length) {
      const remembered = loadSavedSnippetVars(s.id);
      setRunning({
        s,
        broadcast,
        vars: Object.fromEntries(ph.map((p) => [p, remembered[p] ?? ''])),
        insertOnly,
        openInSplit,
      });
    } else if (openInSplit && onOpenInSplit) {
      onOpenInSplit(s, s.command);
    } else if (insertOnly) {
      insertIntoTerminal(s.command, s.id);
    } else {
      exec(s.command, broadcast, s.id);
    }
  };

  const input =
    'w-full rounded-md border border-white/10 bg-black/30 px-2.5 py-1.5 text-xs text-slate-100 placeholder:text-slate-600 focus:border-cyan-400/40 focus:outline-none';

  return (
    <div className="flex h-full flex-col">
      {drawer ? (
        <header className="relative flex shrink-0 items-center justify-between gap-3 border-b border-white/10 bg-white/[0.02] px-4 pb-3 pt-1">
          <div className="flex min-w-0 items-center gap-2.5">
            <div
              className="flex h-9 w-9 shrink-0 items-center justify-center rounded-2xl border shadow-lg"
              style={{
                backgroundColor: `${drawer.accent}18`,
                borderColor: `${drawer.accent}35`,
                color: drawer.accent,
                boxShadow: `0 0 20px ${drawer.accent}25`,
              }}
            >
              <Code2 className="h-4 w-4" />
            </div>
            <div className="min-w-0">
              <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-200">
                Snippets
              </h3>
              <p className="truncate text-[11px] text-slate-500">
                Tap to run · {'{{vars}}'} remembered
              </p>
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            {onOpenDeploy && (
              <button
                type="button"
                aria-label="Open Deploy Manager"
                title="1-Click Atomic Application Deploy"
                onClick={() => {
                  drawer.onClose();
                  onOpenDeploy();
                }}
                className="grid h-11 w-11 place-items-center rounded-xl border border-emerald-400/30 bg-emerald-500/15 text-emerald-300 transition active:brightness-125"
              >
                <Rocket className="h-[17px] w-[17px]" />
              </button>
            )}
            <button
              type="button"
              aria-label="Starter templates"
              title="Insert starter template"
              onClick={() => setShowTemplates((v) => !v)}
              className="grid h-11 w-11 place-items-center rounded-xl border border-white/10 bg-white/[0.04] text-slate-300 transition active:brightness-125"
            >
              <Sparkles className="h-[17px] w-[17px]" />
            </button>
            <button
              type="button"
              aria-label="New snippet"
              onClick={() => setEditing({ id: '', name: '', command: '', folder: '', tags: [] })}
              className="grid h-11 w-11 place-items-center rounded-xl border transition active:brightness-125"
              style={{
                backgroundColor: `${drawer.accent}20`,
                borderColor: `${drawer.accent}40`,
                color: drawer.accent,
              }}
            >
              <Plus className="h-[18px] w-[18px]" />
            </button>
            <button
              type="button"
              aria-label="Close snippets drawer"
              onClick={drawer.onClose}
              className="grid h-11 w-11 place-items-center rounded-xl text-slate-400 transition hover:bg-white/10 hover:text-white active:bg-white/10"
            >
              <X className="h-[18px] w-[18px]" />
            </button>
          </div>
        </header>
      ) : (
        <div className="flex items-center justify-between px-4 pb-3 pt-4">
          <div>
            <h2 className="text-sm font-semibold text-white">Snippets</h2>
            <p className="text-[11px] text-slate-500">
              Reusable commands · {'{{vars}}'} supported
            </p>
          </div>
          <div className="flex items-center gap-1.5">
            {onOpenDeploy && (
              <button
                type="button"
                onClick={onOpenDeploy}
                title="Open 1-Click Atomic Application Deploy Manager"
                className="flex items-center gap-1 rounded-lg bg-emerald-500/15 px-2 py-1 text-[11px] font-medium text-emerald-300 ring-1 ring-emerald-400/25 hover:bg-emerald-500/25 transition"
              >
                <Rocket className="h-3.5 w-3.5" />
                <span>Deploy</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => setShowTemplates((v) => !v)}
              title="Starter snippet templates"
              className={cn(
                'grid h-7 w-7 place-items-center rounded-lg ring-1 transition',
                showTemplates
                  ? 'bg-cyan-400/20 text-cyan-300 ring-cyan-400/40'
                  : 'bg-white/[0.04] text-slate-300 ring-white/10 hover:bg-white/10'
              )}
            >
              <Sparkles className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={() => setEditing({ id: '', name: '', command: '', folder: '', tags: [] })}
              className="grid h-7 w-7 place-items-center rounded-lg bg-violet-400/10 text-violet-300 ring-1 ring-violet-400/20 hover:bg-violet-400/20"
            >
              <Plus className="h-4 w-4" />
            </button>
            {onClose && (
              <button
                type="button"
                onClick={onClose}
                title="Close snippets panel"
                aria-label="Close snippets panel"
                className="grid h-7 w-7 place-items-center rounded-lg text-slate-400 hover:bg-white/10 hover:text-white transition"
              >
                <X className="h-4 w-4" />
              </button>
            )}
          </div>
        </div>
      )}
      <div className="flex items-center gap-1.5 px-3 pb-2">
        <div className="flex min-w-0 flex-1 items-center gap-2 rounded-lg border border-white/5 bg-white/[0.03] px-2.5 py-1.5">
          <Search className="h-3.5 w-3.5 shrink-0 text-slate-500" />
          <input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Search snippets…"
            className="w-full bg-transparent text-xs text-slate-200 placeholder:text-slate-600 focus:outline-none"
          />
        </div>
        <button
          type="button"
          onClick={toggleSortMode}
          title={
            sortMode === 'usage'
              ? 'Sorted by most used (frecency) — click to sort A–Z'
              : 'Sorted A–Z — click to sort by most used'
          }
          className={cn(
            'flex shrink-0 items-center gap-1 rounded-lg border px-2 py-1.5 text-[10.5px] font-medium transition',
            sortMode === 'usage'
              ? 'border-cyan-400/25 bg-cyan-400/10 text-cyan-300 hover:bg-cyan-400/15'
              : 'border-white/10 bg-white/[0.03] text-slate-400 hover:bg-white/[0.07] hover:text-slate-200'
          )}
        >
          {sortMode === 'usage' ? (
            <>
              <Flame className="h-3 w-3" />
              <span>Top</span>
            </>
          ) : (
            <>
              <ArrowDownAZ className="h-3 w-3" />
              <span>A–Z</span>
            </>
          )}
        </button>
      </div>

      {showTemplates && (
        <div className="mx-3 mb-2 space-y-1.5 rounded-xl border border-cyan-400/20 bg-cyan-400/[0.04] p-2.5">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-semibold text-cyan-200">
              Starter Snippet Templates
            </span>
            <button
              type="button"
              onClick={() => setShowTemplates(false)}
              className="rounded p-0.5 text-slate-400 hover:bg-white/10 hover:text-white"
            >
              <X className="h-3 w-3" />
            </button>
          </div>
          {SNIPPET_STARTER_TEMPLATES.map((tpl) => (
            <button
              key={tpl.name}
              type="button"
              onClick={() => {
                setEditing({
                  id: '',
                  name: tpl.name,
                  command: tpl.command,
                  folder: tpl.folder,
                  tags: tpl.tags,
                });
                setShowTemplates(false);
              }}
              className="flex w-full items-center justify-between rounded-lg border border-white/10 bg-black/30 px-2.5 py-1.5 text-left text-xs text-slate-200 hover:border-cyan-400/30 hover:bg-white/[0.06] transition"
            >
              <span className="truncate font-medium">{tpl.name}</span>
              <span className="ml-2 shrink-0 rounded bg-cyan-400/15 px-1.5 py-0.5 text-[10px] text-cyan-300">
                Use
              </span>
            </button>
          ))}
        </div>
      )}

      {editing && (
        <div className="mx-3 mb-2 space-y-2 rounded-xl border border-violet-400/20 bg-violet-400/[0.04] p-3">
          <input
            className={input}
            placeholder="Name"
            value={editing.name}
            onChange={(e) => setEditing({ ...editing, name: e.target.value })}
          />
          <textarea
            rows={5}
            spellCheck={false}
            className={cn(
              input,
              'min-h-[96px] max-h-[280px] resize-y overflow-x-auto whitespace-pre font-mono leading-relaxed'
            )}
            placeholder="command --flag {{var}}"
            value={editing.command}
            onChange={(e) => setEditing({ ...editing, name: editing.name, command: e.target.value })}
          />
          <p className="text-[10px] leading-snug text-slate-500">
            Backslash (\) line continuations run as one editable line; multi-line scripts use bracketed paste.
          </p>
          <input
            className={input}
            placeholder="Folder"
            value={editing.folder ?? ''}
            onChange={(e) => setEditing({ ...editing, folder: e.target.value })}
          />
          <div className="flex justify-end gap-1.5">
            <button
              onClick={() => setEditing(null)}
              className="rounded-md px-2.5 py-1 text-[11px] text-slate-400 hover:bg-white/5"
            >
              Cancel
            </button>
            <button
              disabled={!editing.name || !editing.command}
              onClick={() => {
                onSave({ ...editing, command: normalizeSnippetText(editing.command) });
                setEditing(null);
              }}
              className="rounded-md bg-violet-400 px-2.5 py-1 text-[11px] font-semibold text-black disabled:opacity-40"
            >
              Save
            </button>
          </div>
        </div>
      )}

      {running && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            saveSnippetVars(running.s.id, running.vars);
            const filled = substituteSnippetPlaceholders(running.s.command, running.vars);
            if (running.openInSplit && onOpenInSplit) {
              onOpenInSplit(running.s, filled);
            } else if (running.insertOnly) {
              insertIntoTerminal(filled, running.s.id);
            } else {
              exec(filled, running.broadcast, running.s.id);
            }
            setRunning(null);
          }}
          className="mx-3 mb-2 space-y-2 rounded-xl border border-cyan-400/20 bg-cyan-400/[0.04] p-3"
        >
          <div className="text-[11px] font-medium text-cyan-200">
            Fill variables for “{running.s.name}”
          </div>
          {Object.keys(running.vars).map((k, idx) => (
            <div key={k} className="space-y-0.5">
              <label className="block font-mono text-[10px] text-slate-400">{`{{${k}}}`}</label>
              <input
                autoFocus={idx === 0}
                className={input}
                placeholder={k}
                value={running.vars[k]}
                onChange={(e) =>
                  setRunning({ ...running, vars: { ...running.vars, [k]: e.target.value } })
                }
              />
            </div>
          ))}
          <div className="flex justify-end gap-1.5">
            <button
              type="button"
              onClick={() => setRunning(null)}
              className="rounded-md p-1 text-slate-400 hover:bg-white/5"
            >
              <X className="h-3.5 w-3.5" />
            </button>
            <button
              type="submit"
              className="flex items-center gap-1 rounded-md bg-cyan-400 px-2.5 py-1 text-[11px] font-semibold text-black"
            >
              {running.openInSplit ? (
                <Columns2 className="h-3 w-3" />
              ) : running.insertOnly ? (
                <ClipboardPaste className="h-3 w-3" />
              ) : (
                <Check className="h-3 w-3" />
              )}
              {running.openInSplit ? 'Open Split' : running.insertOnly ? 'Insert' : 'Run'}
            </button>
          </div>
        </form>
      )}

      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-4">
        {groups.map(([folder, list]) => (
          <div key={folder} className="mt-3">
            <div className="px-2 pb-1 text-[10px] font-semibold uppercase tracking-wider text-slate-500">
              {folder}
            </div>
            {list.map((s) => {
              const risk = classifyRisk(s.command);
              const lineCount = countSnippetLines(s.command);
              const preview = formatSnippetPreview(s.command);
              const useCount = s.useCount ?? 0;
              return (
                <div
                  key={s.id}
                  className="group mb-1 rounded-lg border border-transparent px-2 py-2 hover:border-white/5 hover:bg-white/[0.03]"
                >
                  <div className="flex items-center gap-2">
                    <Code2 className="h-3.5 w-3.5 shrink-0 text-violet-300" />
                    <span className="truncate text-[13px] text-slate-200">{s.name}</span>
                    {useCount > 0 && (
                      <span
                        title={`Used ${useCount} ${useCount === 1 ? 'time' : 'times'}`}
                        className="shrink-0 rounded bg-cyan-400/10 px-1 py-0.2 font-mono text-[9px] text-cyan-300/80"
                      >
                        {useCount}×
                      </span>
                    )}
                    {lineCount > 1 && (
                      <span className="shrink-0 rounded bg-white/[0.06] px-1 py-0.2 font-mono text-[9px] text-slate-400">
                        {lineCount}L
                      </span>
                    )}
                    {risk.level !== 'safe' && (
                      <span
                        className={cn(
                          'rounded px-1 text-[9px] font-semibold uppercase',
                          risk.level === 'danger'
                            ? 'bg-rose-500/20 text-rose-300'
                            : 'bg-amber-400/15 text-amber-300'
                        )}
                      >
                        {risk.level}
                      </span>
                    )}
                    <div className="nx-snippet-actions ml-auto flex items-center gap-0.5 opacity-0 transition group-hover:opacity-100">
                      <button
                        title="Run in active pane"
                        onClick={() => start(s, false)}
                        className="rounded p-1 text-emerald-300 hover:bg-emerald-400/10"
                      >
                        <Play className="h-3.5 w-3.5" />
                      </button>
                      <button
                        title="Insert into active pane (without running)"
                        onClick={() => start(s, false, true)}
                        className="rounded p-1 text-sky-300 hover:bg-sky-400/10"
                      >
                        <ClipboardPaste className="h-3.5 w-3.5" />
                      </button>
                      {onOpenInSplit && (
                        <button
                          title="Run in new split pane"
                          onClick={() => start(s, false, false, true)}
                          className="rounded p-1 text-violet-300 hover:bg-violet-400/10"
                        >
                          <Columns2 className="h-3.5 w-3.5" />
                        </button>
                      )}
                      <button
                        title="Broadcast to all sessions"
                        onClick={() => start(s, true)}
                        className="rounded p-1 text-cyan-300 hover:bg-cyan-400/10"
                      >
                        <Radio className="h-3.5 w-3.5" />
                      </button>
                      <button
                        onClick={() => setEditing(s)}
                        className="rounded p-1 text-slate-400 hover:bg-white/10"
                      >
                        <Pencil className="h-3.5 w-3.5" />
                      </button>
                      <button
                        onClick={() => onDelete(s.id)}
                        className="rounded p-1 text-slate-400 hover:bg-white/10 hover:text-rose-300"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                  <code
                    title={s.command}
                    className="mt-1 block truncate pl-5 font-mono text-[10.5px] text-slate-500"
                  >
                    {preview}
                  </code>
                </div>
              );
            })}
          </div>
        ))}
      </div>
    </div>
  );
}
