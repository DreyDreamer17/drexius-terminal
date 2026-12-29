import { useMobile } from '../hooks/useMobile';
import { useTerminalTouch, type TerminalTouchGesture } from '../hooks/useTerminalTouch';
import { TerminalSelection } from './TerminalSelection';
import {
  isTerminalModifierKey,
  modifiedTerminalInput,
  resolveDropdownSuggestionKeyAction,
  computeSuggestionDropdownPlacement,
  resolveGhostAccessoryAction,
  resolveGhostSuggestionKeyAction,
  deduplicateMobileInput,
  type MobileInputTracker,
  TERMINAL_FONT_MIN,
  TERMINAL_FONT_MAX,
  TERMINAL_MODE_RESET,
  SmartTerminalWriter,
  type TerminalModifiers,
} from '../lib/mobileTerminal';
import { TerminalAccessory } from './TerminalAccessory';
import { encodeStartupCommand, encodeTerminalCommand, prepareSnippetCommand } from '../lib/snippetCommand';
import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { SearchAddon } from '@xterm/addon-search';
import { Unicode11Addon } from '@xterm/addon-unicode11';
import { ImageAddon } from '@xterm/addon-image';
import { WebglAddon } from '@xterm/addon-webgl';
import '@xterm/xterm/css/xterm.css';
import {
  ShieldAlert,
  ShieldCheck,
  KeyRound,
  RotateCw,
  X,
  WifiOff,
  Loader2,
  Unplug,
  FolderOpen,
  History,
  Search,
  ChevronUp,
  ChevronDown,
  Terminal as TerminalIcon,
  Clipboard,
  Keyboard,
  KeyboardOff,
  ChevronLeft,
  Plus,
  HardDrive,
  Server,
  Boxes,
  Radio,
  ArrowLeftRight,
  ExternalLink,
  Copy,
  CheckSquare,
  Eraser,
  Square,
  Zap,
  Maximize2,
  Minimize2,
  Columns2,
  Rows2,
  GripVertical,
  ZoomIn,
  ZoomOut,
  RotateCcw,
  Code2,
} from 'lucide-react';
import { bridge, isBridgeError, isTauri } from '../lib/bridge';
import { parseOsFromBanner } from '../lib/os';
import { PortStreamDetector, type DetectedPort } from '../lib/portDetector';
import { registry } from '../lib/sessions';
import { resolveTerminalFontFamily } from '../lib/settings';
import {
  canAutoFocusTerminal,
  forceTerminalRenderSync,
  getTerminalMinimumContrastRatio,
  loadWebglAddonWithBlendFix,
} from '../lib/terminalRenderer';
import {
  resolveAltMetaSequence,
  shouldSwallowAltKeypress,
  updateAltSidesFromKeyEvent,
  type AltSidesState,
  type OptionAsMetaMode,
} from '../lib/terminalInput';
import {
  Osc52Deduplicator,
  formatDa1Response,
  installWrappedLineFeedGuard,
  normalizePasteLineEndings,
  parseOsc52Clipboard,
} from '../lib/terminalClipboard';
import {
  COMMON_SHELL_COMMANDS,
  commandHistoryStore,
  extractBracketedPastePayload,
  extractNextSuggestionWord,
  looksSensitiveCommand,
  rankGhostSuggestion,
  rankGhostSuggestions,
  stripShellPrompt,
  type GhostSuggestionCandidate,
} from '../lib/commandHistory';
import { ClipboardModal } from './ClipboardModal';
import { CommandSearchModal } from './CommandSearchModal';
import { BackPriority } from '../lib/backNavigation';
import { useBackHandler } from '../hooks/useBackHandler';
import {
  IDENTITY_VIEW_TRANSFORM,
  MOBILE_VIEW_ZOOM_MAX,
  MOBILE_VIEW_ZOOM_MIN,
  MOBILE_VIEW_ZOOM_SNAP_THRESHOLD,
  MOBILE_VIEW_ZOOM_STEP,
  clampMobileViewTransform,
  finalizeMobileViewTransform,
  panMobileViewTransform,
  stepMobileViewZoom,
  zoomMobileViewAroundCenter,
  type MobilePinchMode,
  type MobileViewTransform,
} from '../lib/terminalMagnifier';
import {
  formatOsc11BackgroundResponse,
  getTerminalWallpaperStyles,
  hexToRgba,
  isLightTheme,
  type DrexiusTheme,
} from '../lib/themes';
import type { Host, Pane, PaneStatus, SessionEvent, TunnelConfig } from '../lib/types';
import { cn } from '../utils/cn';
import { safeUid } from '../utils/uuid';

/** How many times an interrupted *auto-resume* is retried with backoff before the
 *  failure is surfaced as an error dialog. Chosen for phone reality: after an
 *  unlock the radio can need a few attempts before DNS/TCP works again. */
const MAX_RESUME_ATTEMPTS = 6;

/**
 * Extracts a working directory path from a terminal window title (OSC 0 / OSC 2).
 * Handles Unix shells (bash, zsh on Ubuntu/Debian/macOS/etc.) and Windows PowerShell/cmd titles.
 */
function extractPathFromTitle(title: string): string | null {
  if (!title) return null;
  const t = title.trim();
  // Strip trailing shell/process name if present, e.g. "user@host: ~/foo - bash" or "... - cmd.exe"
  const stripped = t.replace(/\s+[-—]\s+\w+(?:\.exe)?$/, '').trim();

  // 1. PowerShell title: "PS C:\Users\..." or "PS C:\Users\...>"
  const psMatch = stripped.match(/^PS\s+([a-zA-Z]:[/\\][^\r\n>]*)(?:>)?$/i);
  if (psMatch && psMatch[1]) {
    const candidate = psMatch[1].trim();
    if (!candidate.includes('\0') && candidate.length <= 4096) return candidate;
  }

  // 2. Direct Windows path: "C:\Users\..." or "D:/Source/..."
  if (/^[a-zA-Z]:[/\\]/.test(stripped)) {
    if (!stripped.includes('\0') && !/[\r\n]/.test(stripped) && stripped.length <= 4096) {
      return stripped;
    }
  }

  // 3. user@host: <path> or host: <path> (excluding Windows drive letters)
  const colonMatch = stripped.match(/^(?:[^@:\s]+@[^:\s]+|[^:\s]{2,}):\s*([~/\\].*)$/);
  if (colonMatch && colonMatch[1]) {
    const candidate = colonMatch[1].trim();
    if (candidate && !candidate.includes('\0') && !/[\r\n]/.test(candidate) && candidate.length <= 4096) {
      return candidate;
    }
  }

  // 4. Direct Unix path: ~/foo or /foo/bar
  if (/^[~/\\].*$/.test(stripped)) {
    if (!stripped.includes('\0') && !/[\r\n]/.test(stripped) && stripped.length <= 4096) {
      return stripped;
    }
  }

  return null;
}

/** Appends an alpha suffix to a 6-digit hex color; returns other formats unchanged. */
function withAlpha(hex: string, alpha: string): string {
  return /^#[0-9a-f]{6}$/i.test(hex) ? `${hex}${alpha}` : hex;
}

/**
 * Resolves provisional directory changes from user input like `cd /var/log`, `cd ..`, `cd ~/docs`, `cd C:\foo`.
 */
function resolvePathChange(current: string, arg?: string): string | null {
  if (!arg || !arg.trim()) return '~';
  let target = arg.trim();
  // Strip trailing chained commands like &&, ;, or ||
  const chainIdx = target.search(/[;&|]/);
  if (chainIdx !== -1) {
    target = target.slice(0, chainIdx).trim();
  }
  // Strip enclosing quotes if present
  if ((target.startsWith('"') && target.endsWith('"')) || (target.startsWith("'") && target.endsWith("'"))) {
    target = target.slice(1, -1).trim();
  }
  if (!target || target === '~') return '~';
  if (target === '-') return null; // Previous directory can't be safely resolved without shell history
  if (target.startsWith('~/')) return target;

  // Windows absolute path: e.g. C:\... or C:/...
  if (/^[a-zA-Z]:[/\\]/.test(target)) {
    return target.replace(/\//g, '\\');
  }

  if (target.startsWith('/')) {
    const parts = target.split('/').filter(Boolean);
    const stack: string[] = [];
    for (const p of parts) {
      if (p === '.') continue;
      if (p === '..') stack.pop();
      else stack.push(p);
    }
    return '/' + stack.join('/');
  }

  // Relative path against current directory
  const base = (!current || current === '~') ? '~' : current;

  // If base is a Windows drive path:
  if (/^[a-zA-Z]:[/\\]/.test(base)) {
    const drive = base.slice(0, 2);
    const parts = base.slice(2).split(/[/\\]/).filter(Boolean);
    const addParts = target.split(/[/\\]/).filter(Boolean);
    for (const p of addParts) {
      if (p === '.') continue;
      if (p === '..') {
        if (parts.length > 0) parts.pop();
      } else {
        parts.push(p);
      }
    }
    return drive + '\\' + parts.join('\\');
  }

  const isTilde = base.startsWith('~');
  const baseParts = (isTilde ? base.slice(1) : base).split('/').filter(Boolean);
  const addParts = target.split('/').filter(Boolean);
  for (const p of addParts) {
    if (p === '.') continue;
    if (p === '..') {
      if (baseParts.length > 0) baseParts.pop();
    } else {
      baseParts.push(p);
    }
  }
  if (isTilde) {
    return baseParts.length > 0 ? `~/${baseParts.join('/')}` : '~';
  }
  return '/' + baseParts.join('/');
}

interface Props {
  pane: Pane;
  host: Host;
  theme: DrexiusTheme;
  fontSize: number;
  fontFamily?: string;
  customFontFamily?: string;
  fontWeight?: string;
  letterSpacing?: number;
  cursorStyle?: 'block' | 'underline' | 'bar';
  cursorBlink?: boolean;
  scrollback?: number;
  ghostSuggestions?: boolean;
  /** Desktop-only Termius-style suggestion dropdown; mutually exclusive with ghostSuggestions. */
  dropdownSuggestions?: boolean;
  copyOnSelect?: boolean;
  rightClickPaste?: boolean;
  optionAsMeta?: OptionAsMetaMode;
  terminalPadding?: number;
  terminalOpacity?: number;
  terminalBlur?: number;
  terminalWallpaper?: string;
  wallpaperOpacity?: number;
  /** Phone pinch-to-zoom commits the new size here (the app owns and persists the setting). */
  onFontSizeChange?: (size: number) => void;
  /** Mobile only: what 2-finger pinch does when not already optically zoomed (3-finger pinch always optically zooms). */
  mobilePinchMode?: MobilePinchMode;
  /** Invoked whenever the terminal working directory is resolved or updated. */
  onCwdChange?: (cwd: string) => void;
  lineHeight?: number;
  active: boolean;
  /** True while the fullscreen LaunchSplash overlay covers the window; defers WebGL2 init until visible. */
  splashVisible?: boolean;
  showHeader: boolean;
  isSplit?: boolean;
  isMaximized?: boolean;
  onToggleMaximize?: () => void;
  onSplitPane?: (direction: 'right' | 'down') => void;
  onPopOut?: () => void;
  onDragStart?: (paneId: string) => void;
  onDragEnd?: () => void;
  hidden?: boolean;
  mobileHidden?: boolean;
  broadcast?: boolean;
  onOpenDocker?: () => void;
  onTunnelChange?: () => void;
  onFocus: () => void;
  onClose: () => void;
  onChange: () => void;
  onData?: (data: string) => void;
  toast?: (msg: string) => void;
  /** Mobile only: wiring for the session bar that sits under the terminal (back, switcher, new connection). */
  mobileBar?: MobileSessionBarActions;
  /** Mobile only: fraction of the pane height covered by a half-open drawer; the terminal gives up that space. */
  drawerInset?: number;
}

interface PortPromptItem {
  port: number;
  localPort: number;
  protocol: 'http' | 'https' | 'tcp';
  sourceText: string;
  state: 'detected' | 'forwarding' | 'active' | 'local-ready';
  tunnelId?: string;
  error?: string;
}

/** What the phone session bar can do; the pane itself owns close + keyboard. */
export interface MobileSessionBarActions {
  sessionCount: number;
  onBack: () => void;
  onOpenSessions: () => void;
  onConnectHost: () => void;
  onLocalTerminal: () => void;
  onTermuxPreset?: () => void;
  onSftp: () => void;
  onDocker?: () => void;
  onSerial: () => void;
  onAssistant: () => void;
  onSnippets: () => void;
  onKeypad: () => void;
  onHistory: () => void;
}

export const TerminalPane = memo(function TerminalPane({
  pane,
  host,
  theme,
  fontSize,
  fontFamily = 'JetBrains Mono',
  customFontFamily = '',
  fontWeight = '400',
  letterSpacing = 0,
  cursorStyle = 'bar',
  cursorBlink = true,
  scrollback = 10000,
  ghostSuggestions = true,
  dropdownSuggestions = false,
  copyOnSelect = false,
  rightClickPaste = false,
  optionAsMeta = 'both',
  terminalPadding = 10,
  terminalOpacity = 1.0,
  terminalBlur = 0,
  terminalWallpaper = '',
  wallpaperOpacity = 0.25,
  onFontSizeChange,
  mobilePinchMode = 'font',
  lineHeight = 1.0,
  active,
  splashVisible = false,
  showHeader,
  isSplit = false,
  isMaximized = false,
  onToggleMaximize,
  onSplitPane,
  onPopOut,
  onDragStart,
  onDragEnd,
  hidden = false,
  broadcast = false,
  onOpenDocker,
  onTunnelChange,
  mobileHidden = false,
  onFocus,
  onClose,
  onChange,
  onData,
  toast = () => {},
  mobileBar,
  drawerInset = 0,
  onCwdChange,
}: Props) {
  const elRef = useRef<HTMLDivElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const paneRootRef = useRef<HTMLDivElement>(null);
  const [ghostPos, setGhostPos] = useState<{ x: number; y: number; cellHeight: number; containerHeight: number } | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const searchRef = useRef<SearchAddon | null>(null);
  const webglRef = useRef<WebglAddon | null>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const sessionRef = useRef<string | null>(null);
  const lineRef = useRef('');
  /** Last command submitted in this pane (ghost sequence context); filtered for secrets at record time. */
  const lastExecutedRef = useRef<string | null>(null);
  const retryRef = useRef(0);
  const genRef = useRef(0);
  const onDataRef = useRef(onData);
  const onFocusRef = useRef(onFocus);
  onFocusRef.current = onFocus;
  const toastRef = useRef(toast);
  toastRef.current = toast;
  const updateRef = useRef<(patch: Parameters<typeof registry.patch>[1]) => void>(() => {});
  const onChangeRef = useRef(onChange);
  const pendingSize = useRef<{ cols: number; rows: number } | null>(null);
  const lastSentSize = useRef<{ cols: number; rows: number }>({ cols: 0, rows: 0 });
  const resizeScheduled = useRef(false);
  const activeRef = useRef(active);
  activeRef.current = active;
  const splashVisibleRef = useRef(splashVisible);
  splashVisibleRef.current = splashVisible;
  const themeRef = useRef(theme);
  themeRef.current = theme;
  const fontFamilyRef = useRef(fontFamily);
  fontFamilyRef.current = fontFamily;
  const customFontFamilyRef = useRef(customFontFamily);
  customFontFamilyRef.current = customFontFamily;
  const fontWeightRef = useRef(fontWeight);
  fontWeightRef.current = fontWeight;
  const letterSpacingRef = useRef(letterSpacing);
  letterSpacingRef.current = letterSpacing;
  const terminalWallpaperRef = useRef(terminalWallpaper);
  terminalWallpaperRef.current = terminalWallpaper;
  const wallpaperOpacityRef = useRef(wallpaperOpacity);
  wallpaperOpacityRef.current = wallpaperOpacity;
  const terminalOpacityRef = useRef(terminalOpacity);
  terminalOpacityRef.current = terminalOpacity;
  const terminalBlurRef = useRef(terminalBlur);
  terminalBlurRef.current = terminalBlur;
  const isTranslucentRef = useRef(!!terminalWallpaper || (terminalOpacity !== undefined && terminalOpacity < 1));
  isTranslucentRef.current = !!terminalWallpaper || (terminalOpacity !== undefined && terminalOpacity < 1);
  const mobileRef = useRef(false);
  const hiddenRef = useRef(hidden);
  hiddenRef.current = hidden;
  const syncRafRef = useRef<number | null>(null);
  const syncTimerRef = useRef<number | null>(null);
  const pendingSyncRef = useRef<{ clearAtlas: boolean; forceResize: boolean; focusIfActive: boolean }>({
    clearAtlas: false,
    forceResize: false,
    focusIfActive: false,
  });
  const needsPostConnectSyncRef = useRef(false);
  const copyOnSelectRef = useRef(copyOnSelect);
  copyOnSelectRef.current = copyOnSelect;
  const rightClickPasteRef = useRef(rightClickPaste);
  rightClickPasteRef.current = rightClickPaste;
  const optionAsMetaRef = useRef<OptionAsMetaMode>(optionAsMeta);
  optionAsMetaRef.current = optionAsMeta;
  const isSplitRef = useRef(isSplit);
  isSplitRef.current = isSplit;
  const isMaximizedRef = useRef(isMaximized);
  isMaximizedRef.current = isMaximized;
  const altSidesRef = useRef<AltSidesState>({ left: false, right: false });
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number } | null>(null);

  useEffect(() => {
    if (!contextMenu) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setContextMenu(null);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [contextMenu]);

  const detachLostWebgl = useCallback(() => {
    const webgl = webglRef.current;
    if (!webgl) return;
    console.warn('WebGL context lost; terminal switched to the DOM renderer');
    webglRef.current = null;
    window.setTimeout(() => {
      try {
        webgl.dispose();
      } catch {
        /* already disposed */
      }
      if (!hiddenRef.current && termRef.current) {
        try {
          forceTerminalRenderSync({
            term: termRef.current,
            fit: fitRef.current,
            el: elRef.current,
            hidden: hiddenRef.current,
            clearAtlas: false,
            forceResize: true,
            isWebglActive: false,
          });
        } catch {}
      }
    }, 0);
  }, []);

  const attachWebglAddon = useCallback(
    (term: Terminal) => {
      if (webglRef.current) return true;
      try {
        const webgl = new WebglAddon();
        webglRef.current = webgl;
        webgl.onContextLoss(detachLostWebgl);
        loadWebglAddonWithBlendFix(term, webgl);
        return true;
      } catch (err) {
        console.warn('WebGL renderer unavailable, using DOM renderer:', err);
        webglRef.current = null;
        return false;
      }
    },
    [detachLostWebgl]
  );

  const refreshTerminal = useCallback(
    (opts?: { clearAtlas?: boolean; forceResize?: boolean; focusIfActive?: boolean }) => {
      const clearAtlas = opts?.clearAtlas ?? false;
      const forceResize = opts?.forceResize ?? true;
      const result = forceTerminalRenderSync({
        term: termRef.current,
        fit: fitRef.current,
        el: elRef.current,
        hidden: hiddenRef.current,
        clearAtlas,
        forceResize,
        isWebglActive: Boolean(webglRef.current),
        onWebglContextLost: detachLostWebgl,
      });
      const term = termRef.current;
      if (
        opts?.focusIfActive &&
        result.synced &&
        term &&
        activeRef.current &&
        !mobileRef.current &&
        !hiddenRef.current &&
        canAutoFocusTerminal(document.activeElement as HTMLElement | null, term.textarea)
      ) {
        try {
          term.focus();
        } catch {}
      }
      return result;
    },
    [detachLostWebgl]
  );

  const scheduleRenderSync = useCallback(
    (opts?: { clearAtlas?: boolean; forceResize?: boolean; focusIfActive?: boolean; settledMs?: number }) => {
      if (opts?.clearAtlas) pendingSyncRef.current.clearAtlas = true;
      if (opts?.forceResize ?? true) pendingSyncRef.current.forceResize = true;
      if (opts?.focusIfActive) pendingSyncRef.current.focusIfActive = true;

      if (syncRafRef.current === null) {
        syncRafRef.current = requestAnimationFrame(() => {
          syncRafRef.current = null;
          const pending = pendingSyncRef.current;
          pendingSyncRef.current = { clearAtlas: false, forceResize: false, focusIfActive: false };
          refreshTerminal(pending);
        });
      }

      if (opts?.settledMs && opts.settledMs > 0) {
        if (syncTimerRef.current !== null) window.clearTimeout(syncTimerRef.current);
        const clearAtlas = Boolean(opts.clearAtlas);
        const focusIfActive = Boolean(opts.focusIfActive);
        syncTimerRef.current = window.setTimeout(() => {
          syncTimerRef.current = null;
          refreshTerminal({
            clearAtlas,
            forceResize: true,
            focusIfActive,
          });
        }, opts.settledMs);
      }
    },
    [refreshTerminal]
  );

  const refreshTerminalRef = useRef(refreshTerminal);
  refreshTerminalRef.current = refreshTerminal;
  const scheduleRenderSyncRef = useRef(scheduleRenderSync);
  scheduleRenderSyncRef.current = scheduleRenderSync;

  // Command & Clipboard history + Autosuggestion states
  const inBracketedPasteRef = useRef(false);
  const [showCmdSearch, setShowCmdSearch] = useState(false);
  const [showClipboard, setShowClipboard] = useState(false);
  const pasteLockRef = useRef(false);
  const smartWriterRef = useRef<SmartTerminalWriter | null>(null);
  const cursorStyleRef = useRef(cursorStyle);
  cursorStyleRef.current = cursorStyle;
  const cursorBlinkRef = useRef(cursorBlink);
  cursorBlinkRef.current = cursorBlink;
  const [suggestion, setSuggestion] = useState<{ full: string; suffix: string; hint?: string } | null>(null);
  const suggestionRef = useRef<{ full: string; suffix: string; hint?: string } | null>(null);
  suggestionRef.current = suggestion;
  const ghostSuggestionsRef = useRef(ghostSuggestions);
  ghostSuggestionsRef.current = ghostSuggestions;
  // Desktop suggestion dropdown (Termius-style ranked list). Selection -1 = nothing navigated to yet.
  const [dropdownItems, setDropdownItems] = useState<GhostSuggestionCandidate[]>([]);
  const [dropdownSel, setDropdownSel] = useState(-1);
  const [dropdownQuery, setDropdownQuery] = useState('');
  const dropdownRef = useRef<{ items: GhostSuggestionCandidate[]; sel: number }>({ items: [], sel: -1 });
  /** Exact line text the dropdown was Esc-dismissed/filled for; recomputes as soon as the text changes. */
  const dropdownSuppressedForRef = useRef<string | null>(null);
  const dropdownSuggestionsRef = useRef(dropdownSuggestions);
  dropdownSuggestionsRef.current = dropdownSuggestions;
  const dropdownListRef = useRef<HTMLDivElement | null>(null);
  const multilineBufferRef = useRef<string[]>([]);

  const [status, setStatus] = useState<PaneStatus>('connecting');
  const [cwd, setCwd] = useState(pane.initialCwd || '~');
  const cwdRef = useRef(cwd);
  cwdRef.current = cwd;
  /** False while cwd is still the '~' placeholder (no OSC 7 / title / cd / local sync yet). */
  const cwdKnownRef = useRef(!!pane.initialCwd);
  const onCwdChangeRef = useRef(onCwdChange);
  onCwdChangeRef.current = onCwdChange;
  const localCwdTimerRef = useRef<number | null>(null);
  const paneStartupCommandRef = useRef(pane.startupCommand);
  paneStartupCommandRef.current = pane.startupCommand;
  const paneStartupRanRef = useRef(false);
  const startupTimerRef = useRef<number | null>(null);
  const [fingerprint, setFingerprint] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [countdown, setCountdown] = useState<number | null>(null);

  // Search state
  const [showSearch, setShowSearch] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [matchCase, setMatchCase] = useState(false);
  const [matchRegex, setMatchRegex] = useState(false);
  const [matchWholeWord, setMatchWholeWord] = useState(false);
  const [isAlternateBuffer, setIsAlternateBuffer] = useState(false);

  const isSerial = pane.kind === 'serial';
  const isLocal = (!isSerial) && (pane.isLocal || host.id === '__local__' || host.id.startsWith('local'));
  const isLoopbackHost =
    host.hostname.trim() === '127.0.0.1' ||
    host.hostname.trim().toLowerCase() === 'localhost' ||
    host.hostname.trim() === '::1';

  // Auto-Detected Port Forwarding state
  const portDetectorRef = useRef<PortStreamDetector>(new PortStreamDetector(host.port ? [host.port] : []));
  const [portBanner, setPortBanner] = useState<PortPromptItem | null>(null);

  const handleDetectedPorts = useCallback(
    (items: DetectedPort[]) => {
      if (!items.length) return;
      const latest = items[items.length - 1];
      if (isLocal || isLoopbackHost) {
        setPortBanner({
          port: latest.port,
          localPort: latest.port,
          protocol: latest.protocol,
          sourceText: latest.sourceText,
          state: 'local-ready',
        });
        return;
      }
      Promise.all([bridge.listTunnels(), bridge.activeTunnels()])
        .then(([saved, activeList]) => {
          const existing = saved.find(
            (t) => t.hostId === host.id && t.forwardType === 'local' && t.remotePort === latest.port
          );
          const runningInfo = existing ? activeList.find((a) => a.id === existing.id && a.running) : undefined;
          if (existing && runningInfo) {
            setPortBanner({
              port: latest.port,
              localPort: runningInfo.boundPort || existing.localPort,
              protocol: latest.protocol,
              sourceText: latest.sourceText,
              state: 'active',
              tunnelId: existing.id,
            });
          } else {
            setPortBanner({
              port: latest.port,
              localPort: existing?.localPort || latest.port,
              protocol: latest.protocol,
              sourceText: latest.sourceText,
              state: 'detected',
              tunnelId: existing?.id,
            });
          }
        })
        .catch(() => {
          setPortBanner({
            port: latest.port,
            localPort: latest.port,
            protocol: latest.protocol,
            sourceText: latest.sourceText,
            state: 'detected',
          });
        });
    },
    [host.id, isLocal, isLoopbackHost]
  );

  const handleAutoForward = useCallback(
    async (banner: PortPromptItem, openInBrowser: boolean) => {
      setPortBanner((prev) =>
        prev && prev.port === banner.port ? { ...prev, state: 'forwarding', error: undefined } : prev
      );
      try {
        const existingList = await bridge.listTunnels();
        const existing = existingList.find(
          (t) => t.hostId === host.id && t.forwardType === 'local' && t.remotePort === banner.port
        );
        let tunnelId = existing?.id || banner.tunnelId || '';
        let chosenLocalPort = existing?.localPort || banner.port;

        const baseConfig: TunnelConfig = existing ?? {
          id: tunnelId,
          label: `Auto: ${host.label} :${banner.port}`,
          hostId: host.id,
          forwardType: 'local',
          localHost: '127.0.0.1',
          localPort: chosenLocalPort,
          remoteHost: '127.0.0.1',
          remotePort: banner.port,
          vaultId: host.vaultId || 'personal',
        };

        if (!tunnelId) {
          tunnelId = await bridge.saveTunnel(baseConfig);
        }

        let startedInfo = null;
        let lastErr: unknown = null;
        for (let offset = 0; offset <= 10; offset++) {
          const candidatePort = offset === 0 ? chosenLocalPort : banner.port + offset;
          if (candidatePort > 65535) break;
          if (offset > 0) {
            await bridge.saveTunnel({
              ...baseConfig,
              id: tunnelId,
              localPort: candidatePort,
            });
          }
          try {
            startedInfo = await bridge.startTunnel(tunnelId);
            chosenLocalPort = startedInfo.boundPort || candidatePort;
            lastErr = null;
            break;
          } catch (err) {
            lastErr = err;
            const msg = isBridgeError(err) ? err.message : String(err);
            if (!/failed to bind|address already in use|eaddrinuse/i.test(msg)) {
              throw err;
            }
          }
        }

        if (lastErr) throw lastErr;

        onTunnelChange?.();
        onChangeRef.current();
        setPortBanner({
          ...banner,
          localPort: chosenLocalPort,
          state: 'active',
          tunnelId,
          error: undefined,
        });
        const url = `${banner.protocol === 'https' ? 'https' : 'http'}://127.0.0.1:${chosenLocalPort}`;
        toast(
          chosenLocalPort === banner.port
            ? `⚡ Port :${banner.port} forwarded → ${url}`
            : `⚡ Port :${banner.port} forwarded → ${url} (:${banner.port} was busy)`
        );
        if (openInBrowser) {
          void bridge.openExternalUrl(url).catch((err) => {
            const msg = isBridgeError(err) ? err.message : String(err);
            toast(`Port forwarded, but the browser could not be opened (${msg}) — use Copy to grab the URL`);
          });
        }
      } catch (err) {
        const msg = isBridgeError(err) ? err.message : String(err);
        setPortBanner((prev) =>
          prev && prev.port === banner.port ? { ...prev, state: 'detected', error: msg } : prev
        );
        toast(`Port forward failed: ${msg}`);
      }
    },
    [host.id, host.label, host.vaultId, onTunnelChange, toast]
  );

  const handleStopAutoForward = useCallback(
    async (banner: PortPromptItem) => {
      if (!banner.tunnelId) {
        setPortBanner(null);
        return;
      }
      try {
        await bridge.stopTunnel(banner.tunnelId);
        onTunnelChange?.();
        onChangeRef.current();
        toast(`Stopped port forward :${banner.port}`);
      } catch (err) {
        toast(`Failed to stop tunnel: ${String(err)}`);
      } finally {
        setPortBanner(null);
      }
    },
    [onTunnelChange, toast]
  );

  const update = useCallback(
    (patch: Parameters<typeof registry.patch>[1]) => {
      registry.patch(pane.id, patch);
      onChange();
    },
    [pane.id, onChange]
  );

  useEffect(() => {
    onDataRef.current = onData;
    updateRef.current = update;
    onChangeRef.current = onChange;
  }, [onData, update, onChange]);

  const applyCwd = useCallback(
    (newCwd: string) => {
      if (!newCwd) return;
      const clean = newCwd.trim();
      if (!clean || clean === cwdRef.current || clean.includes('\0') || /[\r\n]/.test(clean)) return;
      cwdKnownRef.current = true;
      cwdRef.current = clean;
      setCwd(clean);
      updateRef.current({ cwd: clean });
      onCwdChangeRef.current?.(clean);
      if (sessionRef.current && !isLocal) {
        bridge.recordSnapshot(host.id, sessionRef.current, { cwd: clean }).catch(() => {});
      }
    },
    [host.id, isLocal]
  );

  const syncLocalCwd = useCallback(async () => {
    if (!isLocal || !sessionRef.current) return;
    try {
      const realCwd = await bridge.localPtyCwd(sessionRef.current);
      if (realCwd) {
        applyCwd(realCwd);
      }
    } catch {
      // Ignore errors when session terminates
    }
  }, [isLocal, applyCwd]);

  // Synchronize local PTY CWD whenever the pane is focused or activated
  useEffect(() => {
    if (active && isLocal && sessionRef.current) {
      syncLocalCwd();
    }
  }, [active, isLocal, syncLocalCwd]);

  // Periodic polling for local shells: ensures CWD stays in sync even if shell prompts don't emit output
  useEffect(() => {
    if (!isLocal || hidden) return;
    const interval = window.setInterval(syncLocalCwd, 2000);
    return () => window.clearInterval(interval);
  }, [isLocal, hidden, syncLocalCwd]);

  const scheduleResize = useCallback((cols: number, rows: number) => {
    if (cols < 10 || rows < 3 || hiddenRef.current) return;
    pendingSize.current = { cols, rows };
    if (resizeScheduled.current) return;

    resizeScheduled.current = true;
    requestAnimationFrame(() => {
      resizeScheduled.current = false;
      if (hiddenRef.current) return;
      const size = pendingSize.current;
      const sid = sessionRef.current;
      if (size && size.cols >= 10 && size.rows >= 3 && sid && !isSerial) {
        if (
          size.cols === lastSentSize.current.cols &&
          size.rows === lastSentSize.current.rows
        ) {
          return;
        }
        lastSentSize.current = { cols: size.cols, rows: size.rows };
        if (isLocal) {
          const t = termRef.current as any;
          const cw = Math.round(t?._core?._renderService?.dimensions?.css?.cell?.width || 9);
          const ch = Math.round(t?._core?._renderService?.dimensions?.css?.cell?.height || 18);
          void bridge.resizeLocalPty(sid, size.cols, size.rows, cw, ch).catch(() => {});
        } else {
          void bridge.resize(sid, size.cols, size.rows).catch(() => {});
        }
      }
    });
  }, [isSerial, isLocal]);

  useEffect(() => {
    refreshTerminal();
    if (termRef.current?.cols && termRef.current?.rows) {
      scheduleResize(termRef.current.cols, termRef.current.rows);
    }
  }, [isAlternateBuffer, refreshTerminal, scheduleResize]);

  const performSearch = useCallback(
    (query: string, reverse = false) => {
      if (!searchRef.current || !query) return;
      const opts = {
        regex: matchRegex,
        wholeWord: matchWholeWord,
        caseSensitive: matchCase,
        incremental: true,
      };
      if (reverse) {
        searchRef.current.findPrevious(query, opts);
      } else {
        searchRef.current.findNext(query, opts);
      }
    },
    [matchRegex, matchWholeWord, matchCase]
  );

  /**
   * True when the cursor sits after a password-style prompt ("Password:", "[sudo] password for x:", "Enter passphrase:").
   * Keystrokes typed there are secrets, so they must never reach history or snapshots.
   * Checked at Enter, before the shell's echo arrives, so the prompt is still on the cursor line.
   */
  const isPasswordPromptActive = useCallback((): boolean => {
    const term = termRef.current;
    if (!term) return false;
    try {
      const buffer = term.buffer.active;
      if (buffer.type === 'alternate') return false;
      const lineObj = buffer.getLine(buffer.cursorY + buffer.baseY);
      if (!lineObj) return false;
      const upToCursor = lineObj.translateToString(false, 0, buffer.cursorX);
      return /(pass(word|phrase|code)?|passcode|otp|token|secret|pin)\b[^:：\n]{0,80}[:：]\s*$/i.test(upToCursor);
    } catch {
      return false;
    }
  }, []);

  /**
   * Reads the logical command line the cursor is on (across wrapped rows) from the screen.
   * `text` is the whole command (including anything to the right of the cursor), `atEnd`
   * is false when the cursor has been moved back into the middle of the command — in that
   * case no autosuggestion may be shown or accepted, since the "suffix" is already typed.
   */
  const readCommandLine = useCallback((): { text: string | null; atEnd: boolean } | null => {
    const term = termRef.current;
    if (!term) return null;

    try {
      const buffer = term.buffer.active;
      if (buffer.type === 'alternate') return { text: '', atEnd: false };

      const lineIndex = buffer.cursorY + buffer.baseY;
      const cursorRow = buffer.getLine(lineIndex);
      if (!cursorRow) return null;

      // Logical line = first row (walk back while rows are wrapped) .. last wrapped continuation row
      let startY = lineIndex;
      while (startY > 0 && buffer.getLine(startY)?.isWrapped) startY--;
      let endY = lineIndex;
      while (endY + 1 < buffer.length && buffer.getLine(endY + 1)?.isWrapped) endY++;

      let before = '';
      for (let y = startY; y < lineIndex; y++) before += buffer.getLine(y)?.translateToString(false) ?? '';
      before += cursorRow.translateToString(false, 0, buffer.cursorX);

      let after = cursorRow.translateToString(false, buffer.cursorX);
      for (let y = lineIndex + 1; y <= endY; y++) after += buffer.getLine(y)?.translateToString(false) ?? '';

      let atEnd = after.trim() === '';
      // zsh RPROMPT (e.g. a clock) sits right-aligned on the cursor row behind a wide gap: not part of the command.
      if (
        !atEnd &&
        endY === lineIndex &&
        /^\s{2,}\S/.test(after) &&
        cursorRow.translateToString(true).length >= term.cols - 2
      ) {
        atEnd = true;
      }

      // At the end, keep text exactly up to the cursor (preserves a typed trailing space).
      const logical = atEnd ? before : (before + after).trimEnd();
      return { text: stripShellPrompt(logical), atEnd };
    } catch {
      return null;
    }
  }, []);

  const getCurrentCommandLine = useCallback((): string => {
    return readCommandLine()?.text ?? lineRef.current;
  }, [readCommandLine]);

  /** True when the cursor sits at the end of the command being edited (nothing typed to its right). */
  const isCursorAtCommandEnd = useCallback((): boolean => {
    return readCommandLine()?.atEnd ?? true;
  }, [readCommandLine]);

  // Set when the line was changed by something we can't see in keystrokes
  // (Tab completion, history navigation, paste, cursor movement...).
  const dirtyRef = useRef(false);
  const resyncTimerRef = useRef<number | null>(null);

  const setDropdown = useCallback((items: GhostSuggestionCandidate[], sel: number, query: string) => {
    dropdownRef.current = { items, sel };
    setDropdownItems(items);
    setDropdownSel(sel);
    setDropdownQuery(query);
  }, []);

  const clearSuggestion = useCallback(() => {
    suggestionRef.current = null;
    setSuggestion(null);
    setGhostPos(null);
    if (dropdownRef.current.items.length > 0) {
      dropdownRef.current = { items: [], sel: -1 };
      setDropdownItems([]);
      setDropdownSel(-1);
    }
  }, []);

  const recordExecutedCommand = useCallback(
    (rawCmd: string) => {
      const cmd = rawCmd.trim();
      if (!cmd || cmd.length > 2000) return;
      // Sequence context updates even for secret-looking lines, but a secret is never persisted as prevCommand.
      const prevCmd =
        lastExecutedRef.current && !looksSensitiveCommand(lastExecutedRef.current)
          ? lastExecutedRef.current
          : null;
      lastExecutedRef.current = cmd;
      if (looksSensitiveCommand(cmd)) return;

      const sid = sessionRef.current;
      const targetHost = hostRef.current;
      const hostId = isLocal ? null : targetHost.id;
      const hostLabel = isLocal ? 'Local Terminal' : targetHost.label;
      const currentCwd = cwdKnownRef.current ? cwdRef.current : null;

      update({ lastCommand: cmd });
      if (!isLocal && sid) {
        bridge.recordSnapshot(targetHost.id, sid, { lastCommand: cmd });
      }
      commandHistoryStore.record({
        hostId,
        hostLabel,
        command: cmd,
        cwd: currentCwd,
        prevCommand: prevCmd,
      });
      bridge.addCommandHistory({
        hostId,
        hostLabel,
        command: cmd,
        cwd: currentCwd,
        prevCommand: prevCmd,
      }).catch(() => {});
    },
    [isLocal, update],
  );
  const recordExecutedCommandRef = useRef(recordExecutedCommand);
  recordExecutedCommandRef.current = recordExecutedCommand;

  const updateSuggestion = useCallback((overrideText?: string) => {
    const ghostOn = ghostSuggestionsRef.current !== false;
    const dropdownOn = dropdownSuggestionsRef.current && !mobileRef.current;
    if (!ghostOn && !dropdownOn) {
      if (suggestionRef.current || dropdownRef.current.items.length > 0) {
        clearSuggestion();
      }
      return;
    }

    if (termRef.current?.buffer.active.type === 'alternate') {
      if (suggestionRef.current || dropdownRef.current.items.length > 0) {
        clearSuggestion();
      }
      return;
    }

    // The keystroke-tracked line is the source of truth. The screen buffer lags
    // behind keystrokes (server echo), so it must never overwrite it while typing.
    const prefix = (overrideText !== undefined ? overrideText : lineRef.current) || '';

    if (prefix.trim().length < 2) {
      dropdownSuppressedForRef.current = null;
      clearSuggestion();
      return;
    }
    // Cursor moved back into the command (←, Home, Ctrl+A...): the text to its right is
    // already typed, so a ghost/dropdown accept would duplicate or clobber it.
    if (!isCursorAtCommandEnd()) {
      clearSuggestion();
      return;
    }

    const entries = commandHistoryStore.getEntries();
    const rankContext = {
      hostId: isLocal ? null : hostRef.current.id,
      cwd: cwdKnownRef.current ? cwdRef.current : null,
      prevCommand: lastExecutedRef.current,
      dismissals: commandHistoryStore.getDismissals(),
    };

    // Ghost: single best prefix completion (unchanged semantics).
    if (ghostOn) {
      const match = rankGhostSuggestion(prefix, entries, rankContext);
      if (match) {
        const next = { full: match.full, suffix: match.suffix, hint: match.hint };
        suggestionRef.current = next;
        setSuggestion(next);
      } else if (suggestionRef.current) {
        suggestionRef.current = null;
        setSuggestion(null);
      }
    } else if (suggestionRef.current) {
      suggestionRef.current = null;
      setSuggestion(null);
    }

    // Dropdown (desktop only): same ranking, substring matches included, top 6.
    // Never at password prompts — accepting there would type a command into a secret field.
    if (
      dropdownOn &&
      dropdownSuppressedForRef.current !== prefix &&
      !isPasswordPromptActive()
    ) {
      const items = rankGhostSuggestions(prefix, entries, rankContext, COMMON_SHELL_COMMANDS, {
        limit: 30,
        includeSubstring: true,
      });
      setDropdown(items, -1, prefix);
    } else if (dropdownRef.current.items.length > 0) {
      setDropdown([], -1, prefix);
    }
  }, [isLocal, isCursorAtCommandEnd, clearSuggestion, setDropdown, isPasswordPromptActive]);

  // After Tab / history navigation / mid-line paste / cursor movement, the real line only
  // exists on screen. Wait for the server echo to land, then re-read it once.
  const scheduleResync = useCallback(() => {
    dirtyRef.current = true;
    clearSuggestion();
    if (resyncTimerRef.current !== null) window.clearTimeout(resyncTimerRef.current);
    resyncTimerRef.current = window.setTimeout(() => {
      resyncTimerRef.current = null;
      lineRef.current = getCurrentCommandLine();
      dirtyRef.current = false;
      updateSuggestion(lineRef.current);
    }, 120);
  }, [getCurrentCommandLine, updateSuggestion, clearSuggestion]);

  /** Types the ghost suffix. Returns false (and drops the ghost) when it can't apply, so the key reaches the shell. */
  const acceptSuggestion = useCallback((): boolean => {
    if (ghostSuggestionsRef.current === false) return false;
    const s = suggestionRef.current;
    const sid = sessionRef.current;
    if (!s || !s.suffix || !sid) return false;
    if (!isCursorAtCommandEnd()) {
      clearSuggestion();
      return false;
    }

    smartWriterRef.current?.notifyUserInput(s.suffix, true);
    if (isSerial) {
      bridge.writeSerial(sid, s.suffix);
    } else if (isLocal) {
      bridge.writeLocalPty(sid, s.suffix);
    } else {
      bridge.write(sid, s.suffix);
    }
    lineRef.current += s.suffix;
    clearSuggestion();
    termRef.current?.focus();
    return true;
  }, [isSerial, isLocal, isCursorAtCommandEnd, clearSuggestion]);

  /** Types just the next word/path segment of the ghost suffix (`Ctrl+ArrowRight`). */
  const acceptSuggestionWord = useCallback((): boolean => {
    if (ghostSuggestionsRef.current === false) return false;
    const s = suggestionRef.current;
    const sid = sessionRef.current;
    if (!s || !s.suffix || !sid) return false;
    if (!isCursorAtCommandEnd()) {
      clearSuggestion();
      return false;
    }

    const chunk = extractNextSuggestionWord(s.suffix);
    if (!chunk) return false;

    smartWriterRef.current?.notifyUserInput(chunk, true);
    if (isSerial) {
      bridge.writeSerial(sid, chunk);
    } else if (isLocal) {
      bridge.writeLocalPty(sid, chunk);
    } else {
      bridge.write(sid, chunk);
    }
    lineRef.current += chunk;
    const remaining = s.suffix.slice(chunk.length);
    if (!remaining) {
      clearSuggestion();
    } else {
      const next = { full: s.full, suffix: remaining, hint: s.hint };
      suggestionRef.current = next;
      setSuggestion(next);
    }
    termRef.current?.focus();
    return true;
  }, [isSerial, isLocal, isCursorAtCommandEnd, clearSuggestion]);

  const acceptSuggestionRef = useRef(acceptSuggestion);
  acceptSuggestionRef.current = acceptSuggestion;
  const acceptSuggestionWordRef = useRef(acceptSuggestionWord);
  acceptSuggestionWordRef.current = acceptSuggestionWord;
  const updateSuggestionRef = useRef(updateSuggestion);
  updateSuggestionRef.current = updateSuggestion;

  /** Writes raw bytes to the PTY (dropdown accept paths bypass xterm input, like ghost accept). */
  const writeDropdownData = useCallback((data: string) => {
    const sid = sessionRef.current;
    if (!sid) return;
    smartWriterRef.current?.notifyUserInput(data, true);
    if (isSerial) {
      bridge.writeSerial(sid, data);
    } else if (isLocal) {
      bridge.writeLocalPty(sid, data);
    } else {
      bridge.write(sid, data);
    }
  }, [isSerial, isLocal]);

  /** Replaces the current line with `command` (Ctrl+U clears the readline line first) without executing. */
  const fillDropdownCommand = useCallback((command: string) => {
    if (!sessionRef.current) return;
    dropdownSuppressedForRef.current = command;
    writeDropdownData(`\x15${command}`);
    lineRef.current = command;
    setDropdown([], -1, command);
    updateSuggestionRef.current(command);
    termRef.current?.focus();
  }, [writeDropdownData, setDropdown]);

  /**
   * Replaces the line with `command` and executes it (dropdown Enter). Mirrors the
   * keystroke Enter path bookkeeping — cd parsing / local cwd sync / history record —
   * because bridge writes bypass the onData tracker. At a password prompt it only fills.
   */
  const executeDropdownCommand = useCallback((command: string) => {
    if (!sessionRef.current) return;
    if (isPasswordPromptActive()) {
      fillDropdownCommand(command);
      return;
    }
    dropdownSuppressedForRef.current = null;
    writeDropdownData(`\x15${command}\r`);
    lineRef.current = '';
    if (isLocal) {
      window.setTimeout(syncLocalCwd, 150);
      window.setTimeout(syncLocalCwd, 600);
    } else {
      const cdMatch = command.match(/^cd(?:\s+(.*))?$/);
      if (cdMatch) {
        const nextPath = resolvePathChange(cwdRef.current, cdMatch[1]);
        if (nextPath) applyCwd(nextPath);
      }
    }
    recordExecutedCommandRef.current(command);
    clearSuggestion();
    termRef.current?.focus();
  }, [isLocal, writeDropdownData, fillDropdownCommand, clearSuggestion, syncLocalCwd, applyCwd, isPasswordPromptActive]);

  const fillDropdownCommandRef = useRef(fillDropdownCommand);
  fillDropdownCommandRef.current = fillDropdownCommand;
  const executeDropdownCommandRef = useRef(executeDropdownCommand);
  executeDropdownCommandRef.current = executeDropdownCommand;

  // Keep ghost suggestions synced across all open panes when history changes (new command, star, delete, clear).
  useEffect(() => {
    void commandHistoryStore.hydrate((limit) => bridge.listCommandHistory(limit));
    return commandHistoryStore.subscribe(() => {
      if (suggestionRef.current || lineRef.current.trim().length >= 2) {
        updateSuggestionRef.current(lineRef.current);
      }
    });
  }, []);

  useEffect(() => {
    if (ghostSuggestions === false && suggestion) {
      clearSuggestion();
    }
  }, [ghostSuggestions, suggestion, clearSuggestion]);

  const updateGhostPos = useCallback(() => {
    // If no suggestion is active, skip measuring and avoid re-renders (fixes H4 render storm)
    if (!suggestionRef.current && dropdownRef.current.items.length === 0) {
      setGhostPos((prev) => (prev !== null ? null : prev));
      return;
    }

    // Cursor left the end of the command (moved back with ←, Home...): drop the ghost.
    if (!isCursorAtCommandEnd()) {
      clearSuggestion();
      return;
    }

    const term = termRef.current;
    const container = containerRef.current;
    const el = elRef.current;
    if (!term || !container || !el) {
      setGhostPos(null);
      return;
    }

    // Don't show in alternate screen buffer (e.g. vim, htop, nano)
    if (term.buffer.active.type === 'alternate') {
      setGhostPos(null);
      return;
    }

    // Don't show if user scrolled up into history
    if (term.buffer.active.viewportY !== term.buffer.active.baseY) {
      setGhostPos(null);
      return;
    }

    const screen = el.querySelector('.xterm-screen') as HTMLElement | null;
    const core = (term as any)._core;
    const dims = core?._renderService?.dimensions;

    const cellWidth =
      dims?.css?.cell?.width ||
      dims?.actualCellWidth ||
      (screen && term.cols ? screen.clientWidth / term.cols : 9);
    const cellHeight =
      dims?.css?.cell?.height ||
      dims?.actualCellHeight ||
      (screen && term.rows ? screen.clientHeight / term.rows : 17);

    const containerRect = container.getBoundingClientRect();
    const screenRect = screen ? screen.getBoundingClientRect() : containerRect;

    const cursorX = term.buffer.active.cursorX;
    const cursorY = term.buffer.active.cursorY;

    if (cursorY < 0 || cursorY >= term.rows || cursorX >= term.cols) {
      setGhostPos(null);
      return;
    }

    const x = Math.round(screenRect.left - containerRect.left + cursorX * cellWidth);
    const y = Math.round(screenRect.top - containerRect.top + cursorY * cellHeight);
    // The dropdown needs the container's full height to decide whether it can
    // open below the cursor line or must flip above it (bottom-edge prompts).
    const containerHeight = Math.round(containerRect.height);

    // Only set new state if coordinates, cellHeight or container height changed
    setGhostPos((prev) => {
      if (prev && prev.x === x && prev.y === y && prev.cellHeight === cellHeight && prev.containerHeight === containerHeight) {
        return prev;
      }
      return { x, y, cellHeight, containerHeight };
    });
  }, [isCursorAtCommandEnd]);

  // Keep the keyboard-selected dropdown row visible inside the scrollable list.
  useEffect(() => {
    if (dropdownSel < 0) return;
    dropdownListRef.current
      ?.querySelector(`[data-dropdown-index="${dropdownSel}"]`)
      ?.scrollIntoView({ block: 'nearest' });
  }, [dropdownSel]);

  useEffect(() => {
    if (suggestion || dropdownItems.length > 0) {
      updateGhostPos();
      const raf = requestAnimationFrame(updateGhostPos);
      return () => cancelAnimationFrame(raf);
    } else {
      setGhostPos(null);
    }
  }, [suggestion, dropdownItems, updateGhostPos]);


  const handlePasteClipboard = useCallback(
    (text: string) => {
      const term = termRef.current;
      if (term && text) {
        smartWriterRef.current?.notifyUserInput(text, true);
        term.paste(text);
        term.focus();
      } else {
        const sid = sessionRef.current;
        if (sid && text) {
          const normalized = normalizePasteLineEndings(text);
          smartWriterRef.current?.notifyUserInput(normalized, true);
          if (isSerial) bridge.writeSerial(sid, normalized);
          else if (isLocal) bridge.writeLocalPty(sid, normalized);
          else bridge.write(sid, normalized);
          scheduleResync();
        }
      }
    },
    [isSerial, isLocal, scheduleResync]
  );

  const handleSelectCommand = useCallback(
    (cmd: string, executeImmediately = false) => {
      const sid = sessionRef.current;
      if (!sid || !cmd) return;
      const prepared = prepareSnippetCommand(cmd);
      if (!prepared) return;
      const bracketedPaste = Boolean(termRef.current?.modes.bracketedPasteMode);
      const payload = encodeTerminalCommand(prepared, {
        execute: executeImmediately,
        bracketedPaste,
      });
      smartWriterRef.current?.notifyUserInput(
        payload,
        !executeImmediately || payload.startsWith('\x1b[200~')
      );
      if (isSerial) bridge.writeSerial(sid, payload);
      else if (isLocal) bridge.writeLocalPty(sid, payload);
      else bridge.write(sid, payload);
      termRef.current?.focus();
      if (executeImmediately) {
        recordExecutedCommand(prepared);
        lineRef.current = '';
        dirtyRef.current = false;
        clearSuggestion();
      } else {
        scheduleResync();
      }
    },
    [isSerial, isLocal, scheduleResync, recordExecutedCommand, clearSuggestion]
  );

  const hostRef = useRef(host);
  hostRef.current = host;

  const mobile = useMobile();
  mobileRef.current = mobile;
  const [modifiers, setModifiers] = useState<TerminalModifiers>({ ctrl: false, alt: false });
  const modifiersRef = useRef(modifiers);

  /**
   * Clears stale TUI terminal modes, incomplete escape/UTF-8/Kitty stream state, user cursor
   * option overrides (`?12l`), and partial command-line tracking when a session drops or before
   * spawning a fresh shell. Idempotent across repeated disconnect -> reconnect cycles.
   */
  const resetTerminalModes = useCallback(() => {
    const term = termRef.current;
    if (!term) return;
    const writer = smartWriterRef.current;
    if (writer) {
      writer.resetModes();
    } else {
      const altExit = term.buffer.active.type === 'alternate' ? '\x1b[?1049l' : '';
      term.write('\x18' + altExit + TERMINAL_MODE_RESET);
    }
    term.options.cursorBlink = cursorBlinkRef.current;
    term.options.cursorStyle = cursorStyleRef.current;
    lineRef.current = '';
    multilineBufferRef.current = [];
    dirtyRef.current = false;
    inBracketedPasteRef.current = false;
    if (resyncTimerRef.current !== null) {
      window.clearTimeout(resyncTimerRef.current);
      resyncTimerRef.current = null;
    }
    setSuggestion((prev) => (prev !== null ? null : prev));
    setGhostPos((prev) => (prev !== null ? null : prev));
    if (modifiersRef.current.ctrl || modifiersRef.current.alt) {
      modifiersRef.current = { ctrl: false, alt: false };
      setModifiers(modifiersRef.current);
    }
  }, []);

  const connect = useCallback(
    async (resume: boolean) => {
      const term = termRef.current;
      if (!term) return;
      const attempt = ++genRef.current;
      const dead = () => genRef.current !== attempt;
      if (startupTimerRef.current !== null) {
        window.clearTimeout(startupTimerRef.current);
        startupTimerRef.current = null;
      }
      let sawShellOutput = false;
      let onShellOutputForStartup: (() => void) | null = null;
      const scheduleStartupDispatch = (
        sid: string,
        writeFn: (sessionId: string, data: string) => void,
        fallbackDelayMs: number,
      ) => {
        const paneCmd = !paneStartupRanRef.current ? paneStartupCommandRef.current?.trim() : '';
        const hostCmd = hostRef.current.startupCommand?.trim() || '';
        const rawCmd = paneCmd || hostCmd;
        if (!rawCmd) return;
        const isPaneStartup = Boolean(paneCmd);
        const fire = () => {
          startupTimerRef.current = null;
          onShellOutputForStartup = null;
          if (dead() || sessionRef.current !== sid) return;
          const payload = encodeStartupCommand(rawCmd, Boolean(term.modes.bracketedPasteMode));
          if (!payload) return;
          if (isPaneStartup) paneStartupRanRef.current = true;
          writeFn(sid, payload);
        };
        if (sawShellOutput) {
          startupTimerRef.current = window.setTimeout(fire, 140);
        } else {
          startupTimerRef.current = window.setTimeout(fire, fallbackDelayMs);
          onShellOutputForStartup = () => {
            onShellOutputForStartup = null;
            if (startupTimerRef.current !== null) {
              window.clearTimeout(startupTimerRef.current);
            }
            startupTimerRef.current = window.setTimeout(fire, 140);
          };
        }
      };
      setStatus('connecting');
      setError(null);
      setCountdown(null);
      update({ status: 'connecting' });
      needsPostConnectSyncRef.current = true;

      const syncConnectedPane = (resizeFn?: () => void) => {
        needsPostConnectSyncRef.current = true;
        if (splashVisibleRef.current) {
          resizeFn?.();
          return;
        }
        refreshTerminalRef.current({ forceResize: true, focusIfActive: true });
        resizeFn?.();
        scheduleRenderSyncRef.current({ forceResize: true, focusIfActive: true, settledMs: 140 });
      };

      const handlePostConnectOutput = () => {
        if (!needsPostConnectSyncRef.current || splashVisibleRef.current) return;
        needsPostConnectSyncRef.current = false;
        scheduleRenderSyncRef.current({ forceResize: true, settledMs: 120 });
      };

      // Native Serial Port connection
      if (isSerial) {
        const opts = pane.serialOptions!;
        const summary = `${opts.dataBits}/${(opts.parity ?? 'N')[0].toUpperCase()}/${opts.stopBits}`;
        resetTerminalModes();
        term.write(`
[90m→ Opening ${opts.portName} @ ${opts.baudRate} baud ${summary} (${opts.flowControl})…[0m
`);
        try {
          const sid = await bridge.openSerial(opts, (ev) => {
            if (dead()) return;
            switch (ev.type) {
              case 'output':
                smartWriterRef.current ? smartWriterRef.current.write(ev.data) : term.write(ev.data);
                handlePostConnectOutput();
                break;
              case 'cwd':
                setCwd(ev.path);
                update({ cwd: ev.path });
                break;
              case 'connected':
                term.write(`[32m✔ Serial port ${opts.portName} open[0m
`);
                break;
              case 'disconnected':
                sessionRef.current = null;
                resetTerminalModes();
                term.write(`
[90m[Serial port closed: ${ev.reason}][0m
`);
                setStatus('disconnected');
                update({ status: 'disconnected', sessionId: null });
                break;
            }
          });
          if (dead()) {
            bridge.closeSerial(sid);
            return;
          }
          sessionRef.current = sid;
          retryRef.current = 0;
          setStatus('connected');
          update({ status: 'connected', sessionId: sid });
          syncConnectedPane();
          // Serial ports have no terminal resize — skip resize()
        } catch (e) {
          if (dead()) return;
          const msg = isBridgeError(e) ? e.message : String(e);
          setError(msg);
          setStatus('error');
          update({ status: 'error' });
          term.write(`[31m✖ Serial error: ${msg}[0m
`);
        }
        return;
      }

      // Local PTY shell connection
      if (isLocal) {
        const initCols = term.cols || 80;
        const initRows = term.rows || 24;
        let suppressLocalBanner = false;
        const onLocalEvent = (ev: SessionEvent) => {
          if (dead()) return;
          switch (ev.type) {
            case 'output':
              smartWriterRef.current ? smartWriterRef.current.write(ev.data) : term.write(ev.data);
              handlePostConnectOutput();
              if (!suppressLocalBanner) {
                sawShellOutput = true;
                onShellOutputForStartup?.();
                const found = portDetectorRef.current.feed(ev.data);
                if (found.length > 0) handleDetectedPorts(found);
              }
              if (localCwdTimerRef.current !== null) {
                window.clearTimeout(localCwdTimerRef.current);
              }
              localCwdTimerRef.current = window.setTimeout(syncLocalCwd, 300);
              break;
            case 'cwd':
              applyCwd(ev.path);
              break;
            case 'connected':
              if (!suppressLocalBanner) {
                term.write(`\x1b[32m✔ Local shell session started\x1b[0m\r\n`);
              }
              window.setTimeout(syncLocalCwd, 100);
              scheduleRenderSyncRef.current({ forceResize: true, focusIfActive: true });
              break;
            case 'disconnected':
              sessionRef.current = null;
              try { localStorage.removeItem('drx.pane.sid.' + pane.id); } catch {}
              resetTerminalModes();
              term.write(`\r\n\x1b[90m[Process completed: ${ev.reason}]\x1b[0m\r\n`);
              setStatus('disconnected');
              update({ status: 'disconnected', sessionId: null });
              break;
          }
        };

        const existingLocalSid =
          sessionRef.current ||
          pane.sessionId ||
          (() => {
            try { return localStorage.getItem('drx.pane.sid.' + pane.id); } catch { return null; }
          })();
        if (existingLocalSid) {
          suppressLocalBanner = true;
          const t = term as any;
          const cw = Math.round(t?._core?._renderService?.dimensions?.css?.cell?.width || 9);
          const ch = Math.round(t?._core?._renderService?.dimensions?.css?.cell?.height || 18);
          const attached = await bridge.attachLocalPty(existingLocalSid, initCols, initRows, onLocalEvent, cw, ch);
          suppressLocalBanner = false;
          if (attached) {
            if (dead()) return;
            paneStartupRanRef.current = true;
            sessionRef.current = existingLocalSid;
            try { localStorage.setItem('drx.pane.sid.' + pane.id, existingLocalSid); } catch {}
            lastSentSize.current = { cols: 0, rows: 0 };
            retryRef.current = 0;
            setStatus('connected');
            update({ status: 'connected', sessionId: existingLocalSid });
            window.setTimeout(syncLocalCwd, 100);
            syncConnectedPane(() => {
              if (term.cols && term.rows) {
                scheduleResize(term.cols, term.rows);
              }
            });
            return;
          }
          try { localStorage.removeItem('drx.pane.sid.' + pane.id); } catch {}
        }

        resetTerminalModes();
        term.write(`\r\n\x1b[90m→ Spawning ${pane.customShell ? 'custom session' : 'local PTY shell'}…\x1b[0m\r\n`);
        try {
          const t = term as any;
          const cw = Math.round(t?._core?._renderService?.dimensions?.css?.cell?.width || 9);
          const ch = Math.round(t?._core?._renderService?.dimensions?.css?.cell?.height || 18);
          // A copied pane starts in the original's directory via the spawn itself, so nothing is typed.
          const sid = await bridge.spawnLocalPty(initCols, initRows, pane.customShell, pane.initialCwd, onLocalEvent, cw, ch);
          if (dead()) {
            bridge.closeLocalPty(sid);
            return;
          }
          sessionRef.current = sid;
          try { localStorage.setItem('drx.pane.sid.' + pane.id, sid); } catch {}
          retryRef.current = 0;
          setStatus('connected');
          update({ status: 'connected', sessionId: sid });
          window.setTimeout(syncLocalCwd, 100);
          syncConnectedPane(() => {
            if (term.cols && term.rows) {
              bridge.resizeLocalPty(sid, term.cols, term.rows, cw, ch);
            }
          });
          scheduleStartupDispatch(sid, (id, data) => bridge.writeLocalPty(id, data), 600);
        } catch (e) {
          if (dead()) return;
          const msg = isBridgeError(e) ? e.message : String(e);
          setError(msg);
          setStatus('error');
          update({ status: 'error' });
          term.write(`\x1b[31m✖ Local PTY error: ${msg}\x1b[0m\r\n`);
        }
        return;
      }

      // Remote SSH connection
      try {
        const initCols = term.cols || 80;
        const initRows = term.rows || 24;
        let suppressConnectBanner = false;
        const onSshEvent = (ev: SessionEvent) => {
          if (dead()) return;
          switch (ev.type) {
            case 'output':
              smartWriterRef.current ? smartWriterRef.current.write(ev.data) : term.write(ev.data);
              handlePostConnectOutput();
              if (!suppressConnectBanner) {
                sawShellOutput = true;
                onShellOutputForStartup?.();
                const found = portDetectorRef.current.feed(ev.data);
                if (found.length > 0) handleDetectedPorts(found);
              }
              break;
            case 'cwd':
              applyCwd(ev.path);
              break;
            case 'connected': {
              if (!suppressConnectBanner) {
                term.write(
                  `\x1b[32m✔ Authenticated\x1b[90m · host key SHA256:${ev.fingerprint.slice(0, 22)}…\x1b[0m\r\n`
                );
              }
              const currentHost = hostRef.current;
              const detected = ev.os ?? parseOsFromBanner(ev.banner);
              if (
                !suppressConnectBanner &&
                detected &&
                detected !== currentHost.os &&
                currentHost.port > 0 &&
                currentHost.id !== '__local__' &&
                !(currentHost.hostname === 'localhost' && currentHost.username === 'local')
              ) {
                bridge.saveHost({ ...currentHost, os: detected }).then(() => onChange()).catch(() => {});
              }
              scheduleRenderSyncRef.current({ forceResize: true, focusIfActive: true });
              break;
            }
            case 'disconnected':
              sessionRef.current = null;
              try { localStorage.removeItem('drx.pane.sid.' + pane.id); } catch {}
              lastSentSize.current = { cols: 0, rows: 0 };
              resetTerminalModes();
              term.write(`\r\n\x1b[31m✖ ${ev.reason}\x1b[0m\r\n`);
              setStatus('disconnected');
              update({ status: 'disconnected', sessionId: null });
              if (ev.resumable) {
                retryRef.current += 1;
                setCountdown(Math.min(30, 3 * 2 ** (retryRef.current - 1)));
              }
              break;
          }
        };

        let existingSshSid =
          sessionRef.current ||
          (() => {
            try { return localStorage.getItem('drx.pane.sid.' + pane.id); } catch { return null; }
          })() ||
          pane.sessionId;
        if (existingSshSid) {
          suppressConnectBanner = true;
          let attached = await bridge.attach(existingSshSid, initCols, initRows, onSshEvent);
          if (!attached) {
            const fallbackSid =
              (() => {
                try { return localStorage.getItem('drx.pane.sid.' + pane.id); } catch { return null; }
              })() || pane.sessionId;
            if (fallbackSid && fallbackSid !== existingSshSid) {
              existingSshSid = fallbackSid;
              attached = await bridge.attach(existingSshSid, initCols, initRows, onSshEvent);
            }
          }
          suppressConnectBanner = false;
          if (attached) {
            if (dead()) return;
            paneStartupRanRef.current = true;
            sessionRef.current = existingSshSid;
            try { localStorage.setItem('drx.pane.sid.' + pane.id, existingSshSid); } catch {}
            lastSentSize.current = { cols: 0, rows: 0 };
            retryRef.current = 0;
            setStatus('connected');
            update({ status: 'connected', sessionId: existingSshSid });
            syncConnectedPane(() => {
              if (term.cols && term.rows) {
                scheduleResize(term.cols, term.rows);
              }
            });
            return;
          }
          try {
            if (localStorage.getItem('drx.pane.sid.' + pane.id) === existingSshSid) {
              localStorage.removeItem('drx.pane.sid.' + pane.id);
            }
          } catch {}
        }

        // Fresh remote shell: any modes the previous session's TUI left on are now stale.
        resetTerminalModes();
        const currentHost = hostRef.current;
        term.write(
          `\r\n\x1b[90m${resume ? '⟲ Resuming' : '→ Connecting to'} \x1b[36m${currentHost.username}@${currentHost.hostname}:${
            currentHost.port
          }\x1b[90m via ${currentHost.keychainId ? 'keychain identity' : currentHost.authMethod === 'key' ? 'public key' : currentHost.authMethod}…\x1b[0m\r\n`
        );
        const sid = await bridge.connect(currentHost.id, initCols, initRows, resume, onSshEvent, pane.initialCwd);
        if (dead()) {
          bridge.disconnect(sid);
          return;
        }
        sessionRef.current = sid;
        try { localStorage.setItem('drx.pane.sid.' + pane.id, sid); } catch {}
        lastSentSize.current = { cols: initCols, rows: initRows };
        retryRef.current = 0;
        setStatus('connected');
        update({ status: 'connected', sessionId: sid });
        syncConnectedPane(() => {
          if (term.cols && term.rows && (term.cols !== initCols || term.rows !== initRows)) {
            lastSentSize.current = { cols: term.cols, rows: term.rows };
            bridge.resize(sid, term.cols, term.rows);
          }
        });
        scheduleStartupDispatch(sid, (id, data) => bridge.write(id, data), 750);
      } catch (e) {
        if (dead()) return;
        if (isBridgeError(e) && e.kind === 'unknownHostKey') {
          setFingerprint(e.fingerprint ?? '');
          setStatus('hostkey');
          update({ status: 'hostkey' });
          term.write(`\x1b[33m⚠ Unknown host key — awaiting your verification.\x1b[0m\r\n`);
        } else {
          const msg = isBridgeError(e) ? e.message : String(e);
          setError(msg);
          if (resume && retryRef.current < MAX_RESUME_ATTEMPTS) {
            retryRef.current += 1;
            const wait = Math.min(30, 3 * 2 ** (retryRef.current - 1));
            setStatus('disconnected');
            update({ status: 'disconnected' });
            setCountdown(wait);
            term.write(
              `\x1b[90m↻ ${msg} — retry ${retryRef.current}/${MAX_RESUME_ATTEMPTS} in ${wait}s\x1b[0m\r\n`
            );
          } else {
            setStatus('error');
            update({ status: 'error' });
            term.write(`\x1b[31m✖ ${msg}\x1b[0m\r\n`);
          }
        }
      }
    },
    [host, isLocal, isSerial, pane.id, pane.sessionId, pane.customShell, update, onChange, handleDetectedPorts, resetTerminalModes]
  );

  const swallowRef = useRef<{ char: string; until: number } | null>(null);
  const handledInputRef = useRef(false);
  const lastEnterRef = useRef(0);
  const lastBackspaceRef = useRef(0);
  const mobileTrackerRef = useRef<MobileInputTracker>({ fullText: '', time: 0 });

  /** Key-row / keypad input: honours application cursor mode and the one-shot CTRL/ALT latches. */
  const sendAccessoryKey = useCallback((data: string) => {
    const ghostAction = resolveGhostAccessoryAction(data, !!suggestionRef.current, modifiersRef.current);
    if (ghostAction === 'accept' && acceptSuggestion()) {
      return;
    }
    if (ghostAction === 'dismiss-passthrough') {
      clearSuggestion();
    }

    const term = termRef.current;
    if (term?.modes.applicationCursorKeysMode && /^\x1b\[[ABCD]$/.test(data)) data = data.replace('[', 'O');
    if (data === '\x03') {
      modifiersRef.current = { ctrl: false, alt: false };
      setModifiers(modifiersRef.current);
      swallowRef.current = { char: 'c', until: Date.now() + 1200 };
      if (term?.textarea) {
        term.textarea.value = mobile ? ' ' : '';
        if (mobile) {
          try { term.textarea.setSelectionRange(1, 1); } catch {}
        }
      }
    } else if (modifiersRef.current.ctrl || modifiersRef.current.alt) {
      modifiersRef.current = { ctrl: false, alt: false };
      setModifiers(modifiersRef.current);
    }
    mobileTrackerRef.current = { fullText: '', time: Date.now() };
    term?.input(data, true);
    term?.focus();
  }, [mobile, acceptSuggestion, clearSuggestion]);

  // Latest callbacks for the registry entry (created once in the mount effect) — the phone's
  // keypad and history drawers live in App and reach the pane through these.
  const accessoryKeyRef = useRef(sendAccessoryKey); accessoryKeyRef.current = sendAccessoryKey;
  const insertRef = useRef(handleSelectCommand); insertRef.current = handleSelectCommand;
  const toggleSearchRef = useRef(() => setShowSearch((v) => !v));
  toggleSearchRef.current = () => {
    setShowSearch((v) => {
      const next = !v;
      if (next) setTimeout(() => searchInputRef.current?.select(), 50);
      return next;
    });
  };
  const openHistoryRef = useRef(() => setShowCmdSearch(true));
  openHistoryRef.current = () => setShowCmdSearch(true);
  const openClipboardRef = useRef(() => setShowClipboard(true));
  openClipboardRef.current = () => setShowClipboard(true);

  // Phone selection UI: the long-press paste menu (no selection) and the live terminal for the overlay.
  const [touchMenu, setTouchMenu] = useState<{ x: number; y: number } | null>(null);
  const [termInstance, setTermInstance] = useState<Terminal | null>(null);
  const [connectMenu, setConnectMenu] = useState(false);

  useBackHandler(active && connectMenu, () => setConnectMenu(false), BackPriority.POPOVER);
  useBackHandler(active && contextMenu !== null, () => setContextMenu(null), BackPriority.POPOVER);
  useBackHandler(
    active && showSearch && (!mobile || drawerInset <= 0),
    () => {
      setShowSearch(false);
    },
    BackPriority.SUBVIEW,
  );
  // Mobile optical viewport zoom & pan (3-finger pinch, or 2-finger pinch when zoomed/enabled):
  // scales & pans the terminal visually via GPU-composited CSS transform without changing font size
  // or reflowing cols/rows, so wide tables and TUIs stay completely intact.
  const viewZoomRef = useRef<MobileViewTransform>(IDENTITY_VIEW_TRANSFORM);
  const viewZoomGestureRef = useRef<{
    startTransform: MobileViewTransform;
    startSpread: number;
    startCentroid: { x: number; y: number };
    resetTimer: number;
    hudTimer: number;
  }>({
    startTransform: IDENTITY_VIEW_TRANSFORM,
    startSpread: 1,
    startCentroid: { x: 0, y: 0 },
    resetTimer: 0,
    hudTimer: 0,
  });
  const [viewZoomScale, setViewZoomScale] = useState(1);
  const [viewZoomMode, setViewZoomMode] = useState(false);
  const [viewZoomHud, setViewZoomHud] = useState<{ scale: number; leaving: boolean } | null>(null);
  const [selectionTransformVersion, setSelectionTransformVersion] = useState(0);

  const applyViewTransform = useCallback((next: MobileViewTransform, animate = false) => {
    const el = elRef.current;
    const g = viewZoomGestureRef.current;
    window.clearTimeout(g.resetTimer);
    viewZoomRef.current = next;

    const roundedScale = next.scale <= 1.001 ? 1 : Math.round(next.scale * 100) / 100;
    setViewZoomScale((prev) => (prev === roundedScale ? prev : roundedScale));

    if (el) {
      if (next.scale <= 1.001) {
        if (animate && el.style.transform) {
          el.style.transition = 'transform 160ms cubic-bezier(.2,.8,.2,1)';
          el.style.transformOrigin = '0 0';
          el.style.transform = 'translate3d(0px, 0px, 0) scale(1)';
          g.resetTimer = window.setTimeout(() => {
            if (viewZoomRef.current.scale <= 1.001 && elRef.current) {
              elRef.current.style.transition = '';
              elRef.current.style.transform = '';
              elRef.current.style.transformOrigin = '';
              elRef.current.style.willChange = '';
            }
          }, 170);
        } else {
          el.style.transition = '';
          el.style.transform = '';
          el.style.transformOrigin = '';
          el.style.willChange = '';
        }
      } else {
        el.style.transition = animate ? 'transform 160ms cubic-bezier(.2,.8,.2,1)' : 'none';
        el.style.transformOrigin = '0 0';
        el.style.willChange = 'transform';
        el.style.transform = `translate3d(${next.panX}px, ${next.panY}px, 0) scale(${next.scale})`;
      }
    }

    if (termRef.current?.hasSelection()) {
      setSelectionTransformVersion((v) => v + 1);
    }
  }, []);

  const resetViewZoom = useCallback(
    (animate = true) => {
      const g = viewZoomGestureRef.current;
      window.clearTimeout(g.hudTimer);
      setViewZoomMode(false);
      applyViewTransform(IDENTITY_VIEW_TRANSFORM, animate);
      setViewZoomHud((h) => (h ? { ...h, leaving: true } : null));
      g.hudTimer = window.setTimeout(() => setViewZoomHud(null), 220);
    },
    [applyViewTransform],
  );

  const stepMobileViewZoomBy = useCallback(
    (direction: 1 | -1) => {
      const box = containerRef.current;
      if (!box) return;
      const rect = box.getBoundingClientRect();
      const targetScale =
        direction > 0
          ? Math.min(MOBILE_VIEW_ZOOM_MAX, Math.round((viewZoomRef.current.scale + MOBILE_VIEW_ZOOM_STEP) * 100) / 100)
          : Math.max(MOBILE_VIEW_ZOOM_MIN, Math.round((viewZoomRef.current.scale - MOBILE_VIEW_ZOOM_STEP) * 100) / 100);
      if (targetScale < MOBILE_VIEW_ZOOM_SNAP_THRESHOLD) {
        resetViewZoom(true);
        return;
      }
      const next = zoomMobileViewAroundCenter(viewZoomRef.current, targetScale, rect.width, rect.height);
      applyViewTransform(next, true);
    },
    [applyViewTransform, resetViewZoom],
  );

  const toggleMobileViewZoom = useCallback(() => {
    if (viewZoomRef.current.scale > 1.01 || viewZoomMode) {
      resetViewZoom(true);
      return;
    }
    const box = containerRef.current;
    if (!box) return;
    const rect = box.getBoundingClientRect();
    setViewZoomMode(true);
    const next = zoomMobileViewAroundCenter(IDENTITY_VIEW_TRANSFORM, 1.6, rect.width, rect.height);
    applyViewTransform(next, true);
  }, [viewZoomMode, applyViewTransform, resetViewZoom]);

  const onViewZoom = useCallback(
    (phase: 'start' | 'move' | 'end', spread: number, x: number, y: number) => {
      const box = containerRef.current;
      if (!box) return;
      const rect = box.getBoundingClientRect();
      const g = viewZoomGestureRef.current;

      if (phase === 'start') {
        window.clearTimeout(g.resetTimer);
        window.clearTimeout(g.hudTimer);
        g.startTransform = { ...viewZoomRef.current };
        g.startSpread = Math.max(12, spread);
        g.startCentroid = { x, y };
        const scale = Math.round(g.startTransform.scale * 10) / 10;
        setViewZoomHud({ scale, leaving: false });
        return;
      }

      if (phase === 'move') {
        const next = stepMobileViewZoom({
          startTransform: g.startTransform,
          startSpread: g.startSpread,
          startCentroid: g.startCentroid,
          currentSpread: spread,
          currentCentroid: { x, y },
          viewportLeft: rect.left,
          viewportTop: rect.top,
          viewportWidth: rect.width,
          viewportHeight: rect.height,
        });
        applyViewTransform(next, false);
        const rounded = Math.round(next.scale * 10) / 10;
        setViewZoomHud((h) => (h && h.scale === rounded && !h.leaving ? h : { scale: rounded, leaving: false }));
        return;
      }

      const finalized = finalizeMobileViewTransform(viewZoomRef.current, rect.width, rect.height);
      if (finalized.scale <= 1.001) {
        setViewZoomMode(false);
        applyViewTransform(IDENTITY_VIEW_TRANSFORM, true);
        setViewZoomHud({ scale: 1, leaving: false });
      } else {
        applyViewTransform(finalized, false);
        setViewZoomHud({ scale: Math.round(finalized.scale * 10) / 10, leaving: false });
      }
      g.hudTimer = window.setTimeout(() => {
        setViewZoomHud((h) => (h ? { ...h, leaving: true } : null));
        g.hudTimer = window.setTimeout(() => setViewZoomHud(null), 220);
      }, 180);
    },
    [applyViewTransform],
  );

  const onPanView = useCallback(
    (dx: number, dy: number): number => {
      const box = containerRef.current;
      if (!box || viewZoomRef.current.scale <= 1.001) return dy;
      const rect = box.getBoundingClientRect();
      const { transform, overflowY } = panMobileViewTransform(
        viewZoomRef.current,
        dx,
        dy,
        rect.width,
        rect.height,
      );
      applyViewTransform(transform, false);
      return overflowY;
    },
    [applyViewTransform],
  );

  const isViewZoomed = useCallback(() => viewZoomRef.current.scale > 1.001, []);

  useBackHandler(
    mobile && active && (viewZoomScale > 1.01 || viewZoomMode),
    () => resetViewZoom(true),
    BackPriority.SUBVIEW,
  );

  useEffect(() => {
    return () => {
      window.clearTimeout(viewZoomGestureRef.current.resetTimer);
      window.clearTimeout(viewZoomGestureRef.current.hudTimer);
    };
  }, []);

  // Pinch-to-zoom. While the fingers move the terminal is only *transformed* (a composited CSS
  // scale anchored bottom-left, so the prompt stays put and nothing reflows mid-gesture); on
  // release the preview eases onto the nearest whole font size, which is then committed and the
  // transform dropped in the same frame xterm repaints at the real size.
  const [zoomHud, setZoomHud] = useState<{ size: number; leaving: boolean } | null>(null);
  const pinch = useRef<{ base: number; preview: number; timer: number; hud: number }>({ base: fontSize, preview: 1, timer: 0, hud: 0 });
  const fontSizeRef = useRef(fontSize); fontSizeRef.current = fontSize;
  const onFontSizeChangeRef = useRef(onFontSizeChange); onFontSizeChangeRef.current = onFontSizeChange;
  const pinchAwaitingCommit = useRef(false);
  const onPinch = useCallback((phase: 'start' | 'move' | 'end' | 'cancel', scale: number) => {
    const el = elRef.current, box = containerRef.current, p = pinch.current;
    if (!el) return;
    if (phase === 'cancel') {
      window.clearTimeout(p.timer); window.clearTimeout(p.hud);
      el.style.transition = ''; el.style.transform = ''; el.style.transformOrigin = ''; el.style.willChange = '';
      if (box) box.style.overflow = '';
      pinchAwaitingCommit.current = false;
      setZoomHud(null);
      return;
    }
    const clampScale = (s: number) => Math.max(TERMINAL_FONT_MIN / p.base, Math.min(TERMINAL_FONT_MAX / p.base, s));
    if (phase === 'start') {
      window.clearTimeout(p.timer); window.clearTimeout(p.hud);
      p.base = fontSizeRef.current; p.preview = 1; pinchAwaitingCommit.current = false;
      el.style.transition = 'none'; el.style.transformOrigin = '0 100%'; el.style.willChange = 'transform';
      if (box) box.style.overflow = 'hidden';
      setZoomHud({ size: p.base, leaving: false });
      return;
    }
    if (phase === 'move') {
      p.preview = clampScale(scale);
      el.style.transform = `scale(${p.preview})`;
      const size = Math.round(p.base * p.preview);
      setZoomHud((h) => (h && h.size === size && !h.leaving ? h : { size, leaving: false }));
      return;
    }
    const next = Math.max(TERMINAL_FONT_MIN, Math.min(TERMINAL_FONT_MAX, Math.round(p.base * clampScale(scale))));
    const settle = () => {
      el.style.transition = ''; el.style.transform = ''; el.style.transformOrigin = ''; el.style.willChange = '';
      if (box) box.style.overflow = '';
      pinchAwaitingCommit.current = false;
      setZoomHud((h) => (h ? { ...h, leaving: true } : h));
      p.hud = window.setTimeout(() => setZoomHud(null), 260);
    };
    // Ease the live preview onto the exact scale of the chosen size, then swap the real font in.
    el.style.transition = 'transform 110ms cubic-bezier(.2,.8,.2,1)';
    el.style.transform = `scale(${next / p.base})`;
    setZoomHud({ size: next, leaving: false });
    p.timer = window.setTimeout(() => {
      if (next === fontSizeRef.current || !onFontSizeChangeRef.current) { settle(); return; }
      pinchAwaitingCommit.current = true;
      pinchSettleRef.current = settle;
      onFontSizeChangeRef.current(next);
    }, 130);
  }, []);
  const pinchSettleRef = useRef<(() => void) | null>(null);
  const onTouchGesture = useCallback((g: TerminalTouchGesture) => {
    if (g.kind === 'pinch') { onPinch(g.phase, g.scale); return; }
    if (g.kind === 'viewZoom') { onViewZoom(g.phase, g.spread, g.x, g.y); return; }
    setTouchMenu(g.kind === 'menu' ? { x: g.x, y: g.y } : null);
  }, [onPinch, onViewZoom]);
  // On phones the virtual keyboard is opened only by the explicit keyboard button:
  // xterm focuses its textarea on every tap, so the textarea carries inputmode="none"
  // (focusable, hardware keys work, no on-screen keyboard) until that button flips it.
  const showKeyboard = useCallback(() => {
    const term = termRef.current;
    if (!term) return;
    if (term.textarea) { term.textarea.inputMode = 'text'; term.textarea.blur(); }
    term.focus();
  }, []);
  const hideKeyboard = useCallback(() => {
    const term = termRef.current;
    if (term?.textarea) {
      term.textarea.inputMode = 'none';
      if (mobile) term.textarea.value = '';
    }
    term?.blur();
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
  }, [mobile]);
  const toggleModifier = (key: keyof TerminalModifiers) => {
    const next = { ...modifiersRef.current, [key]: !modifiersRef.current[key] };
    modifiersRef.current = next; setModifiers(next);
  };
  useEffect(() => {
    if (!active || !mobile) {
      modifiersRef.current = { ctrl: false, alt: false };
      setModifiers(modifiersRef.current); setTouchMenu(null); setConnectMenu(false);
    }
    if (!mobile && (viewZoomRef.current.scale > 1.001 || viewZoomMode)) {
      resetViewZoom(false);
    }
  }, [active, mobile, viewZoomMode, resetViewZoom]);

  // Timer for the Ctrl/Cmd+wheel zoom HUD (shared with the pinch readout).
  const wheelHudTimer = useRef<number | null>(null);

  // Mount xterm once
  useEffect(() => {
    const isTranslucent = !!terminalWallpaper || (terminalOpacity !== undefined && terminalOpacity < 1);
    const term = new Terminal({
      fontFamily: resolveTerminalFontFamily(fontFamily, customFontFamily),
      fontSize,
      fontWeight: (fontWeight || '400') as any,
      fontWeightBold: (Number(fontWeight) >= 600 ? 'bold' : '700') as any,
      lineHeight,
      letterSpacing,
      cursorBlink,
      cursorStyle,
      scrollback,
      macOptionIsMeta: optionAsMetaRef.current === 'both',
      macOptionClickForcesSelection: true,
      // OSC 8 hyperlinks: xterm core's default activation shows a confirm()
      // dialog and calls window.open() — both dead ends in the Tauri WebView
      // on Linux. Route through the opener bridge (http/https allowlisted).
      linkHandler: {
        activate: (_event, uri) => {
          void bridge.openExternalUrl(uri).catch((err) => console.warn('Failed to open link:', err));
        },
      },
      allowProposedApi: true,
      allowTransparency: isTranslucent,
      customGlyphs: true,
      rescaleOverlappingGlyphs: true,
      minimumContrastRatio: getTerminalMinimumContrastRatio({
        isLight: isLightTheme(theme),
        isTranslucent,
      }),
      theme: {
        ...theme.xterm,
        background: isTranslucent
          ? '#00000000'
          : (theme.xterm.background || '#0a0d14'),
      },
    });
    const disposeWrappedLineFeedGuard = installWrappedLineFeedGuard(term);
    const fit = new FitAddon();
    // NexusTerminal uses a zero-width overlay scrollbar (and no scrollbar in alternate buffer mode),
    // so we override proposeDimensions to avoid subtracting FitAddon's hardcoded 14px scrollbar reservation.
    fit.proposeDimensions = () => {
      if (!term.element || !term.element.parentElement) return undefined;
      const core = (term as any)._core;
      const dims = core?._renderService?.dimensions;
      if (!dims || dims.css.cell.width === 0 || dims.css.cell.height === 0) return undefined;

      const parent = term.element.parentElement;
      const parentStyle = window.getComputedStyle(parent);
      const parentHeight = parseInt(parentStyle.getPropertyValue('height')) || parent.clientHeight;
      const parentWidth = Math.max(0, parseInt(parentStyle.getPropertyValue('width')) || parent.clientWidth);

      const elemStyle = window.getComputedStyle(term.element);
      const padTop = parseInt(elemStyle.getPropertyValue('padding-top')) || 0;
      const padBottom = parseInt(elemStyle.getPropertyValue('padding-bottom')) || 0;
      const padLeft = parseInt(elemStyle.getPropertyValue('padding-left')) || 0;
      const padRight = parseInt(elemStyle.getPropertyValue('padding-right')) || 0;

      const availHeight = parentHeight - (padTop + padBottom);
      const availWidth = parentWidth - (padLeft + padRight);

      return {
        cols: Math.max(2, Math.floor(availWidth / dims.css.cell.width)),
        rows: Math.max(1, Math.floor(availHeight / dims.css.cell.height)),
      };
    };
    const search = new SearchAddon();
    term.loadAddon(fit);
    term.loadAddon(search);
    // The addon's default handler uses window.open(), a no-op in the Tauri WebView.
    term.loadAddon(new WebLinksAddon((_event, uri) => {
      void bridge.openExternalUrl(uri).catch((err) => console.warn('Failed to open link:', err));
    }));

    // Enable Unicode 11 character widths for modern emojis and TUI glyphs
    try {
      const unicode11 = new Unicode11Addon();
      term.loadAddon(unicode11);
      term.unicode.activeVersion = '11';
    } catch (e) {
      console.warn('Unicode11 addon failed to load:', e);
    }

    // Inline image rendering (SIXEL & iTerm2 IIP graphics protocol)
    // Configured with a strict 32MB FIFO storage limit and pixel safety cap to avoid memory hogging
    let imageAddonLoaded = false;
    try {
      const imageAddon = new ImageAddon({
        enableSizeReports: true,
        pixelLimit: 16777216,
        storageLimit: 64,
        showPlaceholder: true,
        sixelSupport: true,
        sixelScrolling: true,
        iipSupport: true,
      });
      term.loadAddon(imageAddon);
      imageAddonLoaded = true;
    } catch (e) {
      console.warn('Image addon failed to load:', e);
    }

    // Advertise OSC 52 clipboard support (`52`) in Primary Device Attributes (DA1)
    // alongside ImageAddon's SIXEL/charset/color flags so remote TUIs & multiplexers
    // (OpenCode, tmux, Neovim, Helix, Zellij) know OSC 52 clipboard writes work.
    try {
      term.parser?.registerCsiHandler?.({ final: 'c' }, (params) => {
        if (params.length > 0 && params[0] !== 0) return true;
        const coreService = (term as any)._core?.coreService;
        if (typeof coreService?.triggerDataEvent !== 'function') return false;
        coreService.triggerDataEvent(formatDa1Response(imageAddonLoaded));
        return true;
      });
    } catch {
      /* ignore unsupported parser API in mocks */
    }

    // OSC 52 — TUI clipboard write support (essential for remote SSH TUIs like OpenCode,
    // Neovim, tmux, Zellij, Claude Code where remote `wl-copy`/`xclip`/`pbcopy` cannot reach
    // the local clipboard). Clipboard read queries (`?`) are strictly blocked for security.
    const osc52Dedup = new Osc52Deduplicator(250);
    try {
      term.parser?.registerOscHandler?.(52, (data: string) => {
        const parsed = parseOsc52Clipboard(data);
        if (parsed.kind !== 'write') {
          return true;
        }
        if (!osc52Dedup.shouldAccept(parsed.text)) {
          return true;
        }
        const sourceLabel = `Terminal (${isLocal ? 'Local' : hostRef.current.label})`;
        bridge
          .writeClipboard(parsed.text)
          .then(() => {
            toastRef.current('Copied to clipboard');
          })
          .catch(() => {});
        bridge.addClipboardHistory(parsed.text, sourceLabel).catch(() => {});
        return true;
      });
    } catch {
      /* ignore unsupported parser API in mocks */
    }

    term.open(elRef.current!);

    // Ctrl/Cmd+Scroll wheel zooms the terminal font (VS Code / Windows Terminal convention).
    // xterm 6's Viewport handles plain wheel scrolling in its SmoothScrollableElement during
    // the target/bubble phase, before xterm's own element-level wheel listener runs
    // attachCustomWheelEventHandler — so on Ctrl+Wheel-Up the buffer scrolled before the
    // font changed. Intercepting in the capture phase stops the scrollable viewport first;
    // preventDefault also suppresses browser/WebView page zoom, and stopping propagation
    // keeps xterm from scrolling/forwarding the event. Plain wheel events pass through.
    const handleWheelZoomCapture = (e: WheelEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.deltaY === 0 || !onFontSizeChangeRef.current) return;
      const step = e.deltaY < 0 ? 1 : -1;
      const next = Math.max(TERMINAL_FONT_MIN, Math.min(TERMINAL_FONT_MAX, fontSizeRef.current + step));
      if (next !== fontSizeRef.current) {
        onFontSizeChangeRef.current(next);
        setZoomHud({ size: next, leaving: false });
        if (wheelHudTimer.current !== null) window.clearTimeout(wheelHudTimer.current);
        wheelHudTimer.current = window.setTimeout(() => {
          setZoomHud((h) => (h ? { ...h, leaving: true } : h));
          wheelHudTimer.current = window.setTimeout(() => setZoomHud(null), 260);
        }, 750);
      }
    };
    const wheelZoomTarget = elRef.current!;
    wheelZoomTarget.addEventListener('wheel', handleWheelZoomCapture, { capture: true, passive: false });
    term.attachCustomWheelEventHandler((e: WheelEvent) => {
      if (!(e.ctrlKey || e.metaKey)) return true;
      handleWheelZoomCapture(e);
      return false;
    });

    // Prefer the hardware-accelerated WebGL renderer for gapless box/block drawing and 120 FPS rendering.
    // If WebGL2 is unavailable, or the context is lost later (common on phones when
    // the app is backgrounded or under memory pressure), xterm 6 falls back to its
    // built-in DOM renderer: disposing the addon restores it automatically.
    // Note: @xterm/addon-canvas only supports xterm 5 and crashes on dispose under
    // xterm 6, so it must not be used as a fallback here.
    // When LaunchSplash is currently covering the window, keep xterm on its lightweight
    // DOM renderer until splashVisible flips false so the initial WebGL2 + DMA-BUF
    // surface is created on an un-occluded, layout-settled pane.
    if (!splashVisibleRef.current) {
      attachWebglAddon(term);
    }

    // When wallpaper translucency uses `#00000000` for canvas compositing, reply to OSC 11;?
    // queries with the theme's true RGB background instead of `#000000` so CLI tools don't assume
    // a pitch-black background.
    try {
      term.parser?.registerOscHandler?.(11, (data: string) => {
        if (data.trim() !== '?' || !isTranslucentRef.current) return false;
        const reply = formatOsc11BackgroundResponse(themeRef.current.xterm.background || '#0a0d14');
        if (!reply) return false;
        const coreService = (term as any)._core?.coreService;
        if (typeof coreService?.triggerDataEvent !== 'function') return false;
        coreService.triggerDataEvent(reply);
        return true;
      });
    } catch {
      /* ignore unsupported parser API in mocks */
    }

    const helperTextarea = term.textarea;

    const resetHelperValue = () => {
      if (!mobile || !helperTextarea) return;
      helperTextarea.value = ' ';
      try {
        helperTextarea.setSelectionRange(1, 1);
      } catch {
        /* ignore */
      }
    };

    const handleBeforeInput = (e: InputEvent) => {
      if (!mobile) {
        if (!modifiersRef.current.ctrl && !modifiersRef.current.alt) return;
        const char = e.data;
        if (char && char.length === 1) {
          e.preventDefault();
          e.stopPropagation();
          const activeMod = { ...modifiersRef.current };
          modifiersRef.current = { ctrl: false, alt: false };
          setModifiers(modifiersRef.current);
          const lower = char.toLowerCase();
          swallowRef.current = { char: lower, until: Date.now() + 1200 };
          if (helperTextarea) {
            helperTextarea.value = '';
          }
          const modified = modifiedTerminalInput(char, activeMod);
          term.input(modified, true);
        }
        return;
      }

      // Mobile soft keyboard handling:
      const inputType = e.inputType;
      const data = e.data;

      // Handle Ctrl/Alt one-shot latch from the mobile accessory bar
      if (modifiersRef.current.ctrl || modifiersRef.current.alt) {
        if (data && data.length === 1) {
          e.preventDefault();
          e.stopPropagation();
          const activeMod = { ...modifiersRef.current };
          modifiersRef.current = { ctrl: false, alt: false };
          setModifiers(modifiersRef.current);
          const modified = modifiedTerminalInput(data, activeMod);
          mobileTrackerRef.current = { fullText: '', time: Date.now() };
          term.input(modified, true);
          resetHelperValue();
          handledInputRef.current = true;
          return;
        }
      }

      if (inputType === 'insertFromPaste') {
        e.preventDefault();
        e.stopPropagation();
        if (data) {
          mobileTrackerRef.current = { fullText: '', time: Date.now() };
          smartWriterRef.current?.notifyUserInput(data, true);
          term.paste(data);
        }
        resetHelperValue();
        handledInputRef.current = true;
        return;
      }

      if (
        inputType === 'insertText' ||
        inputType === 'insertCompositionText' ||
        inputType === 'insertReplacementText'
      ) {
        e.preventDefault();
        e.stopPropagation();
        if (data) {
          const { toSend, updatedTracker } = deduplicateMobileInput(data, mobileTrackerRef.current);
          mobileTrackerRef.current = updatedTracker;
          if (toSend) {
            term.input(toSend, true);
          }
        }
        resetHelperValue();
        handledInputRef.current = true;
        return;
      }

      if (inputType === 'deleteContentBackward') {
        e.preventDefault();
        e.stopPropagation();
        if (Date.now() - lastBackspaceRef.current > 120) {
          lastBackspaceRef.current = Date.now();
          mobileTrackerRef.current = {
            fullText: mobileTrackerRef.current.fullText.slice(0, -1),
            time: Date.now(),
          };
          term.input('\x7f', true);
        }
        resetHelperValue();
        handledInputRef.current = true;
        return;
      }

      if (inputType === 'deleteContentForward') {
        e.preventDefault();
        e.stopPropagation();
        mobileTrackerRef.current = { fullText: '', time: Date.now() };
        term.input('\x1b[3~', true);
        resetHelperValue();
        handledInputRef.current = true;
        return;
      }

      if (inputType === 'deleteWordBackward') {
        e.preventDefault();
        e.stopPropagation();
        mobileTrackerRef.current = { fullText: '', time: Date.now() };
        term.input('\x17', true); // ^W in readline
        resetHelperValue();
        handledInputRef.current = true;
        return;
      }

      if (inputType === 'insertLineBreak' || inputType === 'insertParagraph') {
        e.preventDefault();
        e.stopPropagation();
        mobileTrackerRef.current = { fullText: '', time: Date.now() };
        if (Date.now() - lastEnterRef.current > 200) {
          lastEnterRef.current = Date.now();
          term.input('\r', true);
        }
        resetHelperValue();
        handledInputRef.current = true;
        return;
      }
    };

    const handleCompositionStart = (e: CompositionEvent) => {
      if (!mobile) return;
      e.stopImmediatePropagation();
    };

    const handleCompositionUpdate = (e: CompositionEvent) => {
      if (!mobile) return;
      e.stopImmediatePropagation();
    };

    const handleCompositionEnd = (e: CompositionEvent) => {
      if (!mobile) {
        const sw = swallowRef.current;
        if (sw && Date.now() < sw.until) {
          const text = (e.data || helperTextarea?.value || '').toLowerCase();
          if (text === sw.char || text.includes(sw.char)) {
            e.preventDefault();
            e.stopImmediatePropagation();
            if (helperTextarea) helperTextarea.value = '';
            return;
          }
        }
        return;
      }

      e.stopImmediatePropagation();
      resetHelperValue();
    };

    const handleInput = (e: Event) => {
      if (!mobile) {
        const sw = swallowRef.current;
        if (sw && Date.now() < sw.until) {
          const val = (helperTextarea?.value || '').toLowerCase();
          if (val === sw.char || val.includes(sw.char)) {
            e.preventDefault();
            e.stopImmediatePropagation();
            if (helperTextarea) helperTextarea.value = '';
            return;
          }
        }
        return;
      }

      e.stopPropagation();

      if (handledInputRef.current) {
        handledInputRef.current = false;
        if (helperTextarea && helperTextarea.value !== ' ') {
          resetHelperValue();
        }
        return;
      }

      // Fallback if beforeinput didn't handle the keystroke
      if (helperTextarea) {
        const val = helperTextarea.value;
        if (val === '') {
          if (Date.now() - lastBackspaceRef.current > 120) {
            lastBackspaceRef.current = Date.now();
            mobileTrackerRef.current = {
              fullText: mobileTrackerRef.current.fullText.slice(0, -1),
              time: Date.now(),
            };
            term.input('\x7f', true);
          }
        } else if (val !== ' ') {
          let text = val;
          if (text.startsWith(' ')) text = text.slice(1);
          if (text.endsWith(' ')) text = text.slice(0, -1);
          if (text) {
            const { toSend, updatedTracker } = deduplicateMobileInput(text, mobileTrackerRef.current);
            mobileTrackerRef.current = updatedTracker;
            if (toSend) {
              term.input(toSend, true);
            }
          }
        }
        resetHelperValue();
      }
    };

    const handleFocus = () => {
      if (mobile) resetHelperValue();
    };

    const handleBlur = () => {
      if (mobile && helperTextarea) helperTextarea.value = '';
    };

    const handleHelperPaste = (e: ClipboardEvent) => {
      const text = e.clipboardData?.getData('text/plain');
      if (text) {
        mobileTrackerRef.current = { fullText: '', time: Date.now() };
        smartWriterRef.current?.notifyUserInput(text, true);
        bridge.addClipboardHistory(text, 'System Clipboard').catch(() => {});
      }
    };

    if (helperTextarea) {
      helperTextarea.setAttribute('autocapitalize', 'none');
      helperTextarea.setAttribute('autocomplete', 'off');
      helperTextarea.setAttribute('autocorrect', 'off');
      helperTextarea.setAttribute('spellcheck', 'false');
      if (mobile) {
        helperTextarea.setAttribute('enterkeyhint', 'send');
        resetHelperValue();
      }
      helperTextarea.addEventListener('beforeinput', handleBeforeInput as EventListener, true);
      helperTextarea.addEventListener('compositionstart', handleCompositionStart as EventListener, true);
      helperTextarea.addEventListener('compositionupdate', handleCompositionUpdate as EventListener, true);
      helperTextarea.addEventListener('compositionend', handleCompositionEnd as EventListener, true);
      helperTextarea.addEventListener('input', handleInput as EventListener, true);
      helperTextarea.addEventListener('paste', handleHelperPaste as EventListener);
      helperTextarea.addEventListener('focus', handleFocus);
      helperTextarea.addEventListener('blur', handleBlur);
    }

    termRef.current = term;
    const smartWriter = new SmartTerminalWriter(term);
    smartWriter.kittyProcessor.onDirectFile = (filePath, ctrl) => {
      // SECURITY: Direct local file reading (t=f) is only permitted for local shell sessions.
      // Remote SSH hosts must not be able to trigger client-side filesystem reads.
      if (!pane.isLocal && host.id !== '__local__') {
        return;
      }
      bridge.readFileBase64(filePath).then((b64) => {
        if (!b64) return;
        const byteLen = Math.floor((b64.length * 3) / 4);
        const cols = ctrl.c || 'auto';
        const rows = ctrl.r || 'auto';
        term.write(`\x1b]1337;File=inline=1;size=${byteLen};width=${cols};height=${rows}:${b64}\x07`);
      }).catch((e) => console.warn('Direct image file read failed:', e));
    };
    smartWriterRef.current = smartWriter;
    fitRef.current = fit;
    searchRef.current = search;
    setTermInstance(term);

    // Synchronous immediate fit so cols/rows are initialized before connect()
    try {
      if (elRef.current?.clientWidth && elRef.current.clientHeight) fit.fit();
    } catch {
      /* hidden */
    }

    requestAnimationFrame(() => {
      try {
        const { synced } = refreshTerminalRef.current({ forceResize: true, focusIfActive: true });
        if (synced && term.cols && term.rows) {
          scheduleResize(term.cols, term.rows);
        }
      } catch {
        /* hidden */
      }
    });

    const handleFontsLoaded = () => {
      if (splashVisibleRef.current) return;
      try {
        const { synced } = refreshTerminalRef.current({ clearAtlas: true, forceResize: true });
        if (synced) {
          for (const live of registry.all()) {
            if (live.paneId !== pane.id) live.refresh?.();
          }
          if (term.cols && term.rows) {
            scheduleResize(term.cols, term.rows);
          }
        }
      } catch {
        /* hidden */
      }
    };
    if (document.fonts?.ready) {
      const fontsWereLoading = document.fonts.status !== 'loaded';
      document.fonts.ready.then(() => {
        if (splashVisibleRef.current) return;
        try {
          const { synced } = refreshTerminalRef.current({ clearAtlas: fontsWereLoading, forceResize: true });
          if (synced && fontsWereLoading) {
            for (const live of registry.all()) {
              if (live.paneId !== pane.id) live.refresh?.();
            }
          }
          if (synced && term.cols && term.rows) {
            scheduleResize(term.cols, term.rows);
          }
        } catch {
          /* hidden */
        }
      });
    }
    document.fonts?.addEventListener?.('loadingdone', handleFontsLoaded);

    // Keep PTY dimensions in sync on any terminal resize event (coalesced)
    term.onResize(({ cols, rows }) => {
      scheduleResize(cols, rows);
    });

    // OSC 7 — working directory reporting
    term.parser.registerOscHandler(7, (data) => {
      const match = data.match(/^file:\/\/[^/]*(\/.{0,4096})$/);
      if (match) {
        try {
          const p = decodeURI(match[1]);
          if (!p.includes('\0') && !/[\r\n]/.test(p)) {
            applyCwd(p);
          }
        } catch {
          // Ignore malformed terminal-controlled OSC-7 escapes
        }
      }
      return true;
    });

    // Window Title (OSC 0 / OSC 2) — common shells report working directory in window title
    const dTitle = term.onTitleChange((title) => {
      const p = extractPathFromTitle(title);
      if (p) {
        applyCwd(p);
      }
    });

    // Hydrate shared command history store for instant cross-pane autosuggestions
    void commandHistoryStore.hydrate((limit) => bridge.listCommandHistory(limit));

    // Track cursor and viewport changes to update ghost text alignment
    const dCursor = term.onCursorMove(updateGhostPos);
    const dRender = term.onRender(updateGhostPos);
    const dScroll = term.onScroll(() => {
      updateGhostPos();
      setContextMenu(null);
    });
    const dBuffer = term.buffer.onBufferChange((buf) => {
      const isAlt = buf.type === 'alternate';
      setIsAlternateBuffer(isAlt);
      if (isAlt) {
        setGhostPos(null);
      }
    });
    if (term.buffer.active.type === 'alternate') {
      setIsAlternateBuffer(true);
    }

    const isMacPlatform =
      typeof navigator !== 'undefined' &&
      (/Macintosh|Mac OS X|MacIntel|MacPPC|Mac68K/i.test(navigator.userAgent) ||
        /Mac/i.test(navigator.platform || ''));

    const handleAltSideTrack = (ev: KeyboardEvent) => {
      altSidesRef.current = updateAltSidesFromKeyEvent(altSidesRef.current, ev);
    };
    const resetAltSides = () => {
      altSidesRef.current = { left: false, right: false };
    };
    window.addEventListener('keydown', handleAltSideTrack, true);
    window.addEventListener('keyup', handleAltSideTrack, true);
    window.addEventListener('blur', resetAltSides);

    term.attachCustomKeyEventHandler((e) => {
      if (mobile) {
        if (e.keyCode === 13 || e.key === 'Enter') {
          lastEnterRef.current = Date.now();
        } else if (e.keyCode === 8 || e.key === 'Backspace') {
          lastBackspaceRef.current = Date.now();
        } else if (e.keyCode === 229) {
          // On mobile Android, keyCode 229 triggers xterm's broken CompositionHelper._handleAnyTextareaChanges()
          // which diffs the textarea value and causes exponential text duplication/echo lag.
          // Returning false silences xterm's internal diffing; we handle mobile typing cleanly in handleBeforeInput/handleInput.
          return false;
        }
      }

      // Terminal Find is handled by the scoped window keydown listener below;
      // do not also send ^F to the remote shell.
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 'f') {
        return false;
      }
      // NOTE: ^T / ^K / ^R belong to the shell (readline transpose & kill-line,
      // nano/history-search) — never swallow plain Ctrl combos here. App-level
      // bindings use the Ctrl/Cmd+Shift+* family.

      // The Command History overlay (default Ctrl/Cmd+Shift+R) is a rebindable workspace shortcut
      // handled in App.tsx through `registry.get(id).openHistory`, so it is not hardcoded here.

      // Allow directional split shortcuts (Alt+ArrowLeft/Right/Up/Down) to bubble to window listener
      // only when multiple panes are actually visible in this tab; on a single or zoomed pane, let
      // Alt+ArrowLeft/Right reach the shell for word-by-word navigation.
      if (
        isSplitRef.current &&
        !isMaximizedRef.current &&
        e.altKey &&
        ['arrowleft', 'arrowright', 'arrowup', 'arrowdown'].includes(e.key.toLowerCase()) &&
        e.type === 'keydown'
      ) {
        return false;
      }

      // Allow Ctrl/Cmd+, (Settings) to bubble to window listener
      if ((e.ctrlKey || e.metaKey) && e.key === ',' && e.type === 'keydown') {
        return false;
      }

      // Font-size zoom (default Ctrl/Cmd+=, Ctrl++ (shifted), Ctrl/Cmd+-, Ctrl/Cmd+0).
      // Handled by the App-level shortcut handler; swallow here so xterm sends nothing to the
      // shell. Mirrors the hardcoded default-combo convention of the workspace swallow list below.
      if ((e.ctrlKey || e.metaKey) && !e.altKey && ['=', '+', '-', '0'].includes(e.key) && e.type === 'keydown') {
        e.preventDefault();
        e.stopPropagation();
        return false;
      }

      // Allow tab-switching shortcuts (Ctrl+Tab / Ctrl+Shift+Tab / Ctrl+PageUp/PageDown / Ctrl+1..9)
      // to bubble to the workspace handler without leaking escape/tab chars into the shell.
      if (
        (e.ctrlKey || e.metaKey) &&
        !e.altKey &&
        e.type === 'keydown' &&
        (e.key === 'Tab' ||
          e.key === 'ISO_Left_Tab' ||
          e.code === 'Tab' ||
          (!e.shiftKey &&
            (['PageUp', 'PageDown'].includes(e.key) ||
              ['PageUp', 'PageDown'].includes(e.code) ||
              /^Digit[1-9]$/.test(e.code) ||
              /^[1-9]$/.test(e.key))))
      ) {
        return false;
      }

      // Prevent xterm from sending control sequences on workspace shift shortcuts
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && ['i', 'd', 'e', 'a', 'f', 'g', 'z', 'b', 'k', '/', 'w', 'p', 'm', 'l', 's', 'n', 'o', 't'].includes(e.key.toLowerCase()) && e.type === 'keydown') {
        return false;
      }

      // Allow macOS Cmd+W (close pane/tab) and Cmd+T (duplicate/new tab) to bubble to window listener
      if (e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey && ['w', 't'].includes(e.key.toLowerCase()) && e.type === 'keydown') {
        return false;
      }

      // Ctrl+Shift+C (Linux/Win) or Cmd+C (macOS) -> Copy selection to clipboard
      if (e.type === 'keydown' && (((e.ctrlKey && e.shiftKey) || (e.metaKey && !e.shiftKey)) && e.key.toLowerCase() === 'c')) {
        e.preventDefault();
        e.stopPropagation();
        if (term.hasSelection()) {
          const sel = term.getSelection();
          if (sel) {
            bridge
              .writeClipboard(sel)
              .then(() => toastRef.current('Copied to clipboard'))
              .catch(() => {});
            bridge.addClipboardHistory(sel, `Terminal (${isLocal ? 'Local' : hostRef.current.label})`).catch(() => {});
          }
        }
        return false;
      }

      // Ctrl+Shift+V (Linux/Win) or Cmd+V (macOS) -> Paste directly from system clipboard into terminal
      if (e.type === 'keydown' && (((e.ctrlKey && e.shiftKey) || (e.metaKey && !e.shiftKey)) && e.key.toLowerCase() === 'v')) {
        e.preventDefault();
        e.stopPropagation();
        if (e.repeat || pasteLockRef.current) return false;
        pasteLockRef.current = true;
        bridge.readClipboard().then((txt) => {
          if (txt) {
            smartWriterRef.current?.notifyUserInput(txt, true);
            term.paste(txt);
            bridge.addClipboardHistory(txt, 'System Clipboard').catch(() => {});
          }
        }).catch((err) => {
          console.warn('Terminal paste failed:', err);
        }).finally(() => {
          setTimeout(() => {
            pasteLockRef.current = false;
          }, 150);
        });
        return false;
      }

      // Ctrl+Shift+H / Cmd+Shift+H or Ctrl+Alt+V / Cmd+Option+V -> Clipboard History modal
      if (e.type === 'keydown' && (e.ctrlKey || e.metaKey) && ((e.shiftKey && e.key.toLowerCase() === 'h') || (e.altKey && e.key.toLowerCase() === 'v'))) {
        e.preventDefault();
        e.stopPropagation();
        setShowClipboard(true);
        return false;
      }


      // Desktop suggestion dropdown (when open it owns ↑/↓/Enter/Tab/Esc; without an explicit
      // selection Enter/Tab fall through untouched so the typed line and native completion keep working).
      const dd = dropdownRef.current;
      if (dd.items.length > 0 && dropdownSuggestionsRef.current && !mobileRef.current) {
        const ddAction = resolveDropdownSuggestionKeyAction(e, { open: true, hasSelection: dd.sel >= 0 });
        if (ddAction === 'navigate-down' || ddAction === 'navigate-up') {
          e.preventDefault();
          e.stopPropagation();
          const nextSel =
            ddAction === 'navigate-down'
              ? Math.min(dd.sel + 1, dd.items.length - 1)
              : dd.sel < 0
                ? dd.items.length - 1
                : Math.max(dd.sel - 1, 0);
          dropdownRef.current = { items: dd.items, sel: nextSel };
          setDropdownSel(nextSel);
          return false;
        }
        if (ddAction === 'accept-execute' || ddAction === 'accept-fill') {
          const item = dd.items[dd.sel];
          e.preventDefault();
          e.stopPropagation();
          if (item) {
            if (ddAction === 'accept-execute') executeDropdownCommandRef.current(item.full);
            else fillDropdownCommandRef.current(item.full);
          }
          return false;
        }
        if (ddAction === 'dismiss') {
          e.preventDefault();
          e.stopPropagation();
          dropdownSuppressedForRef.current = lineRef.current;
          // Dismissal learning: the ghost target when present, otherwise the highlighted
          // (or top) dropdown row — in dropdown-only mode there is no ghost to record.
          const dismissed =
            suggestionRef.current?.full ??
            (dd.sel >= 0 ? dd.items[dd.sel]?.full : dd.items[0]?.full);
          if (dismissed) {
            commandHistoryStore.recordDismissal(dismissed, isLocal ? null : hostRef.current.id);
          }
          clearSuggestion();
          return false;
        }
        if (e.key === 'ArrowRight' && e.type === 'keydown') {
          // While the dropdown is open → belongs to the shell (it also breaks the cursor-end
          // gate, hiding ghost + dropdown) instead of accepting the now-hidden ghost.
          return true;
        }
      }

      // Inline ghost autosuggestion key handling:
      // - Unmodified ArrowRight accepts the full suggestion (preventDefault keeps focus in xterm)
      // - Ctrl+ArrowRight accepts just the next word/path segment
      // - Unmodified Escape dismisses the suggestion without sending ESC to the shell
      // - Tab and navigation keys dismiss the suggestion and pass through to xterm so native
      //   shell Tab completion works and never causes browser Tab focus traversal (#42)
      const ghostAction = resolveGhostSuggestionKeyAction(e, !!suggestionRef.current);
      if (ghostAction === 'accept') {
        if (acceptSuggestionRef.current()) {
          e.preventDefault();
          e.stopPropagation();
          return false;
        }
        return true;
      }
      if (ghostAction === 'accept-word') {
        if (acceptSuggestionWordRef.current()) {
          e.preventDefault();
          e.stopPropagation();
          return false;
        }
        return true;
      }
      if (ghostAction === 'dismiss-consume') {
        e.preventDefault();
        e.stopPropagation();
        // Explicit rejection teaches the ranker to sink this suggestion (decaying, session-scoped).
        if (suggestionRef.current) {
          commandHistoryStore.recordDismissal(
            suggestionRef.current.full,
            isLocal ? null : hostRef.current.id,
          );
        }
        clearSuggestion();
        return false;
      }
      if (ghostAction === 'dismiss-passthrough') {
        clearSuggestion();
        return true;
      }

      // Cross-platform Alt / macOS Option-as-Meta handling (e.g. Alt+. yank-last-arg,
      // Alt+B/F word motion, Alt+D/Backspace word kill, Alt+0..9, non-US layouts, Left/Right Option).
      const altCtx = {
        isMac: isMacPlatform,
        optionAsMeta: optionAsMetaRef.current,
        altSides: altSidesRef.current,
      };
      if (shouldSwallowAltKeypress(e, altCtx)) {
        e.preventDefault();
        e.stopPropagation();
        return false;
      }
      const altMetaSeq = resolveAltMetaSequence(e, altCtx);
      if (altMetaSeq !== null) {
        e.preventDefault();
        e.stopPropagation();
        clearSuggestion();
        term.input(altMetaSeq, true);
        return false;
      }

      return true;
    });

    term.onData((data) => {
      // If a software keyboard / IME emits duplicate character right after modifier sequence, swallow it
      const sw = swallowRef.current;
      if (sw && Date.now() < sw.until) {
        if (data.toLowerCase() === sw.char) {
          swallowRef.current = null;
          return;
        }
        if (data.toLowerCase().startsWith(sw.char)) {
          data = data.slice(sw.char.length);
          swallowRef.current = null;
          if (!data) return;
        }
      }

      // onData also receives software-keyboard input/IME, unlike keydown.
      if ((modifiersRef.current.ctrl || modifiersRef.current.alt) && isTerminalModifierKey(data)) {
        data = modifiedTerminalInput(data, modifiersRef.current);
        modifiersRef.current = { ctrl: false, alt: false };
        setModifiers(modifiersRef.current);
      }
      smartWriterRef.current?.notifyUserInput(data, data.startsWith('\x1b[200~'));
      const sid = sessionRef.current;
      if (!sid) return;
      if (isSerial) {
        bridge.writeSerial(sid, data).catch((err) => console.error('Serial write failed:', err));
      } else if (isLocal) {
        bridge.writeLocalPty(sid, data).catch((err) => console.error('Local PTY write failed:', err));
      } else {
        bridge.write(sid, data).catch((err) => console.error('SSH write failed:', err));
      }

      // Unwrap xterm Bracketed Paste (\x1b[200~ ... \x1b[201~) BEFORE generic escape handling
      // so pasted single-line and multi-line commands are tracked and saved to command history.
      const pasteRes = extractBracketedPastePayload(data, inBracketedPasteRef.current);
      inBracketedPasteRef.current = pasteRes.inPaste;

      // Non-paste escape sequences (arrows, Home/End, Delete, Alt+keys...) change the
      // line in ways we can't track from keystrokes -> re-read it from the screen.
      if (!pasteRes.handled && data.startsWith('\x1b')) {
        mobileTrackerRef.current = { fullText: '', time: Date.now() };
        scheduleResync();
        onDataRef.current?.(data);
        return;
      }

      const trackedData = pasteRes.handled ? pasteRes.text : data;

      // Never record command history or show ghost suggestions inside alternate-screen TUIs
      // (vim, nano, htop, less, etc.).
      if (term.buffer.active.type === 'alternate') {
        lineRef.current = '';
        multilineBufferRef.current = [];
        dirtyRef.current = false;
        clearSuggestion();
        onDataRef.current?.(data);
        return;
      }

      // Guard against flooding history when someone pastes a huge multi-line file dump.
      if (trackedData.length > 4096 || (trackedData.length > 64 && (trackedData.match(/[\r\n]/g) || []).length > 15)) {
        lineRef.current = '';
        multilineBufferRef.current = [];
        scheduleResync();
        onDataRef.current?.(data);
        return;
      }

      if (/[\x00-\x1f]/.test(trackedData)) {
        mobileTrackerRef.current = { fullText: '', time: Date.now() };
      }

      // Track submitted lines for snapshot, command history, and autosuggestion
      // (sampled before the shell echoes this input, i.e. where the cursor was when the key was pressed)
      let editingMidLine = !isCursorAtCommandEnd();
      for (const ch of trackedData) {
        if (ch === '\r' || ch === '\n') {
          editingMidLine = false;
          // Keystrokes (and unwrapped pastes) are the truth. Only fall back to the screen if the
          // line was modified by Tab / history navigation and hasn't been re-synced yet.
          const screenCmd = dirtyRef.current ? getCurrentCommandLine() : '';
          const lineCmd = (screenCmd.trim() || lineRef.current).trim();
          if (resyncTimerRef.current !== null) {
            window.clearTimeout(resyncTimerRef.current);
            resyncTimerRef.current = null;
          }
          dirtyRef.current = false;

          // Check if this line ends with a backslash continuation (\)
          const isContinuation = /(^|[^\\])\\$/.test(lineCmd);
          if (isContinuation) {
            multilineBufferRef.current.push(lineCmd.slice(0, -1).trimEnd());
            lineRef.current = '';
            clearSuggestion();
            continue;
          }

          const cmd = multilineBufferRef.current.length > 0
            ? [...multilineBufferRef.current, lineCmd].join(' ')
            : lineCmd;
          multilineBufferRef.current = [];

          if (isLocal) {
            window.setTimeout(syncLocalCwd, 150);
            window.setTimeout(syncLocalCwd, 600);
          } else if (cmd) {
            const cdMatch = cmd.match(/^cd(?:\s+(.*))?$/);
            if (cdMatch) {
              const nextPath = resolvePathChange(cwdRef.current, cdMatch[1]);
              if (nextPath) {
                applyCwd(nextPath);
              }
            }
          }

          // Lines typed or pasted at a password prompt are secrets: skip them everywhere.
          const typedSecret = !!cmd && isPasswordPromptActive();
          if (cmd && !typedSecret) {
            recordExecutedCommandRef.current(cmd);
          }
          lineRef.current = '';
          clearSuggestion();
        } else if (ch === '\t') {
          scheduleResync();
        } else if (ch === '\x01' || ch === '\x02' || ch === '\x05' || ch === '\x06') {
          // Readline/zle cursor movement (Ctrl+A/B/E/F): the line didn't change but the cursor did.
          scheduleResync();
        } else if (editingMidLine && (ch === '\x7f' || ch === '\x08' || ch === '\x17' || ch >= ' ')) {
          // Typing/deleting/pasting in the middle of the command: appending to lineRef would be wrong.
          scheduleResync();
        } else if (ch === '\x7f' || ch === '\x08') {
          lineRef.current = lineRef.current.slice(0, -1);
          if (trackedData.length === 1) updateSuggestion(lineRef.current);
        } else if (ch === '\x03' || ch === '\x15' || ch === '\x0c') {
          multilineBufferRef.current = [];
          lineRef.current = '';
          dirtyRef.current = false;
          clearSuggestion();
        } else if (ch === '\x17') {
          const parts = lineRef.current.trimEnd().split(/\s+/);
          parts.pop();
          lineRef.current = parts.join(' ');
          if (trackedData.length === 1) updateSuggestion(lineRef.current);
        } else if (ch >= ' ') {
          lineRef.current += ch;
          if (trackedData.length === 1) updateSuggestion(lineRef.current);
        }
      }
      if (trackedData.length > 1) {
        updateSuggestion(lineRef.current);
      }
      onDataRef.current?.(data);
    });

    const dBinary = term.onBinary((data) => {
      const sid = sessionRef.current;
      if (!sid) return;
      if (isSerial) {
        bridge.writeSerial(sid, data).catch((err) => console.error('Serial write failed:', err));
      } else if (isLocal) {
        bridge.writeLocalPty(sid, data).catch((err) => console.error('Local PTY write failed:', err));
      } else {
        bridge.write(sid, data).catch((err) => console.error('SSH write failed:', err));
      }
    });

    // Copy on selection mouseup (Termius convenience & Clipboard history)
    // Track primary-button drag start inside the pane and copy on window mouseup so releasing
    // a Shift/Option+Drag TUI selection slightly past the pane edge still copies reliably,
    // and always runs after xterm's document mouseup listener finalizes the selection (fixes H8).
    let selectionDragActive = false;
    const handleMouseDownTrack = (e: MouseEvent) => {
      if (e.button === 0) {
        selectionDragActive = true;
      } else if (e.button === 2 && term.hasSelection() && term.modes.mouseTrackingMode !== 'none') {
        // When a user force-selected text in a mouse-tracking TUI (Shift/Option+Drag) and
        // right-clicks to copy/open the context menu, prevent forwarding a stray right-click to the TUI.
        e.stopPropagation();
      }
    };
    const handleMouseUpCopy = () => {
      if (!selectionDragActive) return;
      selectionDragActive = false;
      if (!copyOnSelectRef.current) return;
      if (term.hasSelection()) {
        const sel = term.getSelection();
        if (sel && sel.trim().length > 0) {
          bridge.writeClipboard(sel).catch(() => {});
          bridge.addClipboardHistory(sel, `Terminal (${isLocal ? 'Local' : hostRef.current.label})`).catch(() => {});
        }
      }
    };
    const elContainer = elRef.current;
    elContainer?.addEventListener('mousedown', handleMouseDownTrack, true);
    window.addEventListener('mouseup', handleMouseUpCopy);

    registry.set({
      paneId: pane.id,
      hostId: host.id,
      sessionId: null,
      status: 'connecting',
      cwd: pane.initialCwd || '~',
      lastCommand: null,
      term,
      send: (d) => {
        if (sessionRef.current) {
          smartWriterRef.current?.notifyUserInput(d);
          if (isSerial) bridge.writeSerial(sessionRef.current, d);
          else if (isLocal) bridge.writeLocalPty(sessionRef.current, d);
          else bridge.write(sessionRef.current, d);
          term.focus();
        }
      },
      key: (d) => accessoryKeyRef.current(d),
      insert: (c, execute) => insertRef.current(c, execute),
      toggleSearch: () => toggleSearchRef.current(),
      openHistory: () => openHistoryRef.current(),
      openClipboard: () => openClipboardRef.current(),
      refresh: () => {
        refreshTerminalRef.current({ forceResize: true });
      },
      getMagnifierSource: () => {
        const t = termRef.current;
        const screenEl = elRef.current?.querySelector('.xterm-screen') as HTMLElement | null;
        if (!t || !screenEl) return null;
        const paneEl = paneRootRef.current;
        const wallpaperEl =
          (paneEl?.querySelector('[data-terminal-wallpaper-layer="image"]') as HTMLElement | null) ??
          paneEl;
        return {
          paneId: pane.id,
          term: t,
          screenEl,
          paneEl,
          wallpaperEl,
          terminalWallpaper: terminalWallpaperRef.current || '',
          wallpaperOpacity: wallpaperOpacityRef.current ?? 0.25,
          terminalOpacity: terminalOpacityRef.current ?? 1,
          terminalBlur: terminalBlurRef.current ?? 0,
          fontSize: fontSizeRef.current,
          fontFamily: resolveTerminalFontFamily(fontFamilyRef.current, customFontFamilyRef.current),
          fontWeight: fontWeightRef.current || '400',
          letterSpacing: letterSpacingRef.current || 0,
          cursorStyle: cursorStyleRef.current || 'bar',
          theme: themeRef.current,
          hostLabel: isLocal ? 'Local' : hostRef.current.label,
          focusPane: () => onFocusRef.current?.(),
        };
      },
    });

    let roFrame: number | null = null;
    const fitAndScheduleResize = () => {
      if (roFrame !== null) cancelAnimationFrame(roFrame);
      roFrame = requestAnimationFrame(() => {
        roFrame = null;
        if (hiddenRef.current || document.visibilityState === 'hidden') return;
        const { synced } = refreshTerminalRef.current({ clearAtlas: false, forceResize: true });
        if (!synced) return;
        try {
          updateGhostPos();
          if (term.cols && term.rows) {
            scheduleResize(term.cols, term.rows);
          }
        } catch {
          /* not visible */
        }
      });
    };

    const ro = new ResizeObserver(fitAndScheduleResize);
    ro.observe(elRef.current!);
    const handleSurfaceRestore = () => {
      if (document.visibilityState === 'visible') {
        fitAndScheduleResize();
        scheduleRenderSyncRef.current({ forceResize: true, focusIfActive: true, settledMs: 120 });
      }
    };
    const handleWindowFocus = () => {
      if (document.visibilityState === 'visible' && !hiddenRef.current) {
        refreshTerminalRef.current({ clearAtlas: false, forceResize: false });
      }
    };
    const handleVisibilityFit = () => {
      if (document.visibilityState === 'visible') {
        handleSurfaceRestore();
        if (!isLocal && !isSerial && sessionRef.current) {
          const currentSid = sessionRef.current;
          bridge.listSshSessions().then((sessions) => {
            if (sessionRef.current === currentSid && !sessions.some((s) => s.sessionId === currentSid)) {
              sessionRef.current = null;
              try { localStorage.removeItem('drx.pane.sid.' + pane.id); } catch {}
              lastSentSize.current = { cols: 0, rows: 0 };
              resetTerminalModes();
              setStatus('disconnected');
              update({ status: 'disconnected', sessionId: null });
              connect(true);
            }
          }).catch(() => {});
        }
      }
    };
    document.addEventListener('visibilitychange', handleVisibilityFit);
    window.addEventListener('pageshow', handleSurfaceRestore);
    window.addEventListener('focus', handleWindowFocus);

    connect(!!pane.resume);

    return () => {
      genRef.current += 1;
      needsPostConnectSyncRef.current = false;
      if (syncRafRef.current !== null) {
        cancelAnimationFrame(syncRafRef.current);
        syncRafRef.current = null;
      }
      if (syncTimerRef.current !== null) {
        window.clearTimeout(syncTimerRef.current);
        syncTimerRef.current = null;
      }
      if (wheelHudTimer.current !== null) window.clearTimeout(wheelHudTimer.current);
      document.removeEventListener('visibilitychange', handleVisibilityFit);
      document.fonts?.removeEventListener?.('loadingdone', handleFontsLoaded);
      window.removeEventListener('pageshow', handleSurfaceRestore);
      window.removeEventListener('focus', handleWindowFocus);
      window.removeEventListener('keydown', handleAltSideTrack, true);
      window.removeEventListener('keyup', handleAltSideTrack, true);
      window.removeEventListener('blur', resetAltSides);
      wheelZoomTarget.removeEventListener('wheel', handleWheelZoomCapture, true);
      elContainer?.removeEventListener('mousedown', handleMouseDownTrack, true);
      window.removeEventListener('mouseup', handleMouseUpCopy);
      helperTextarea?.removeEventListener('beforeinput', handleBeforeInput as EventListener, true);
      helperTextarea?.removeEventListener('compositionstart', handleCompositionStart as EventListener, true);
      helperTextarea?.removeEventListener('compositionupdate', handleCompositionUpdate as EventListener, true);
      helperTextarea?.removeEventListener('compositionend', handleCompositionEnd as EventListener, true);
      helperTextarea?.removeEventListener('input', handleInput as EventListener, true);
      helperTextarea?.removeEventListener('paste', handleHelperPaste as EventListener);
      helperTextarea?.removeEventListener('focus', handleFocus);
      helperTextarea?.removeEventListener('blur', handleBlur);
      if (roFrame !== null) {
        cancelAnimationFrame(roFrame);
        roFrame = null;
      }
      ro.disconnect();
      dCursor.dispose();
      dRender.dispose();
      dScroll.dispose();
      dBuffer.dispose();
      dBinary.dispose();
      dTitle.dispose();
      if (localCwdTimerRef.current !== null) {
        window.clearTimeout(localCwdTimerRef.current);
        localCwdTimerRef.current = null;
      }
      if (startupTimerRef.current !== null) {
        window.clearTimeout(startupTimerRef.current);
        startupTimerRef.current = null;
      }
      // Only close serial ports on component unmount; SSH and local PTY sessions
      // stay alive in the Rust backend across WebView/layout remounts and are
      // explicitly closed when the user closes the pane/tab or locks the vault.
      if (isSerial && sessionRef.current) {
        bridge.closeSerial(sessionRef.current);
      }
      sessionRef.current = null;
      webglRef.current = null;
      registry.delete(pane.id);
      smartWriterRef.current?.dispose();
      smartWriterRef.current = null;
      disposeWrappedLineFeedGuard();
      term.dispose();
      setTermInstance(null);
      onChangeRef.current?.();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useTerminalTouch(elRef, termRef, mobile && active, onTouchGesture, {
    twoFingerViewZoom: mobilePinchMode === 'view' || viewZoomMode,
    isViewZoomed,
    onPanView,
  });

  // Re-clamp mobile optical view pan if orientation, keyboard, or drawer inset changes the box size.
  const isOpticallyZoomed = viewZoomScale > 1.001;
  useEffect(() => {
    if (!mobile || !isOpticallyZoomed) return;
    const reclamp = () => {
      const box = containerRef.current;
      if (!box || viewZoomRef.current.scale <= 1.001) return;
      const rect = box.getBoundingClientRect();
      applyViewTransform(clampMobileViewTransform(viewZoomRef.current, rect.width, rect.height), false);
    };
    reclamp();
    window.visualViewport?.addEventListener('resize', reclamp);
    window.addEventListener('resize', reclamp);
    return () => {
      window.visualViewport?.removeEventListener('resize', reclamp);
      window.removeEventListener('resize', reclamp);
    };
  }, [mobile, isOpticallyZoomed, drawerInset, applyViewTransform]);

  // Fit once the keyboard animation/viewport resize has settled; ResizeObserver
  // handles intermediate frames. Hidden sessions keep their last valid dimensions.
  useEffect(() => {
    if (!mobile || !active) return;
    let timer = 0;
    const fit = () => {
      if (document.visibilityState === 'hidden') return;
      clearTimeout(timer);
      timer = window.setTimeout(() => {
        if (document.visibilityState === 'hidden') return;
        try {
          if (elRef.current?.clientWidth && elRef.current.clientHeight) fitRef.current?.fit();
        } catch {
          /* hidden */
        }
      }, 100);
    };
    fit();
    window.visualViewport?.addEventListener('resize', fit);
    window.addEventListener('resize', fit);
    return () => { clearTimeout(timer); window.visualViewport?.removeEventListener('resize', fit); window.removeEventListener('resize', fit); };
  }, [mobile, active]);

  useEffect(() => {
    if (termRef.current) {
      const isTranslucent = !!terminalWallpaper || (terminalOpacity !== undefined && terminalOpacity < 1);
      const effectiveBg = isTranslucent ? '#00000000' : (theme.xterm.background || '#0a0d14');
      termRef.current.options.allowTransparency = isTranslucent;
      termRef.current.options.minimumContrastRatio = getTerminalMinimumContrastRatio({
        isLight: isLightTheme(theme),
        isTranslucent,
      });
      termRef.current.options.theme = {
        ...theme.xterm,
        background: effectiveBg,
      };

      // Ensure WebGL renderer is active for both solid and translucent wallpaper modes
      // once the launch splash is no longer covering the surface.
      if (!splashVisibleRef.current) {
        if (!webglRef.current) {
          attachWebglAddon(termRef.current);
        }
        scheduleRenderSync({ forceResize: true });
      }
    }
  }, [theme, terminalOpacity, terminalWallpaper, attachWebglAddon, scheduleRenderSync]);

  // Attach WebGL2 once LaunchSplash closes so the initial WebGL2 context and DMA-BUF
  // surface initialize on a live, visible, layout-settled pane with loaded fonts.
  useEffect(() => {
    if (splashVisible || !termRef.current) return;
    const newlyAttached = !webglRef.current;
    if (newlyAttached) {
      attachWebglAddon(termRef.current);
    }
    if (!hiddenRef.current) {
      scheduleRenderSync({
        clearAtlas: false,
        forceResize: true,
        focusIfActive: true,
        settledMs: newlyAttached ? 140 : 80,
      });
    }
  }, [splashVisible, attachWebglAddon, scheduleRenderSync]);

  useEffect(() => {
    try {
      if (elRef.current?.clientWidth && elRef.current.clientHeight) fitRef.current?.fit();
    } catch {}
  }, [terminalPadding]);

  useEffect(() => {
    if (!termRef.current) return;
    termRef.current.options.fontSize = fontSize;
    termRef.current.options.cursorStyle = cursorStyle;
    termRef.current.options.cursorBlink = cursorBlink;
    try {
      if (elRef.current?.clientWidth && elRef.current.clientHeight) fitRef.current?.fit();
    } catch {
      /* */
    }
    if (pinchAwaitingCommit.current) {
      // xterm repaints at the new size in the animation frame it queued just now; our callback is
      // queued after it, so the preview transform disappears in the very same painted frame.
      const settle = pinchSettleRef.current;
      requestAnimationFrame(() => settle?.());
    }
  }, [fontSize, cursorStyle, cursorBlink]);

  useEffect(() => {
    if (!termRef.current) return;
    termRef.current.options.fontFamily = resolveTerminalFontFamily(fontFamily, customFontFamily);
    termRef.current.options.fontWeight = (fontWeight || '400') as any;
    termRef.current.options.fontWeightBold = (Number(fontWeight) >= 600 ? 'bold' : '700') as any;
    termRef.current.options.letterSpacing = letterSpacing;
    try {
      if (elRef.current?.clientWidth && elRef.current.clientHeight) fitRef.current?.fit();
    } catch {
      /* */
    }
  }, [fontFamily, customFontFamily, fontWeight, letterSpacing]);

  useEffect(() => {
    if (!termRef.current) return;
    termRef.current.options.lineHeight = lineHeight;
    try {
      if (elRef.current?.clientWidth && elRef.current.clientHeight) fitRef.current?.fit();
    } catch {
      /* */
    }
  }, [lineHeight]);

  useEffect(() => {
    if (!termRef.current) return;
    termRef.current.options.macOptionIsMeta = optionAsMeta === 'both';
  }, [optionAsMeta]);

  useEffect(() => {
    if (
      active &&
      !mobile &&
      termRef.current &&
      canAutoFocusTerminal(document.activeElement as HTMLElement | null, termRef.current.textarea)
    ) {
      termRef.current.focus();
    }
    if (active && !hiddenRef.current) {
      scheduleRenderSync({ forceResize: true, focusIfActive: true, settledMs: 120 });
    }
  }, [active, mobile, scheduleRenderSync]);

  const prevHiddenRef = useRef(hidden);
  useEffect(() => {
    if (prevHiddenRef.current && !hidden) {
      scheduleRenderSync({ forceResize: true, focusIfActive: true, settledMs: 80 });
    }
    prevHiddenRef.current = hidden;
  }, [hidden, scheduleRenderSync]);

  // Handle Ctrl+F / Cmd+F for search inside active terminal
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (!active || e.shiftKey || !(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== 'f') return;
      // Only take the shortcut while focus is actually in this terminal.
      // Ctrl/Cmd+Shift+F belongs to the workspace's SFTP shortcut; inputs
      // elsewhere (including the SFTP editor) keep their own Find behavior.
      const target = e.target;
      if (!(target instanceof Node) || !elRef.current?.contains(target)) return;
      e.preventDefault();
      setShowSearch(true);
      setTimeout(() => searchInputRef.current?.select(), 0);
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [active, mobile]);

  // Phones freeze JS timers along with the app, so the countdown above stalls
  // while backgrounded and only resumes after a return. When the tab becomes
  // visible again with a dropped, resumable link, retry now: re-arm to 1s and
  // let the existing countdown effect perform the connect, so a reconnect that
  // is already in flight (status 'connecting') can never be doubled up.
  // Deliberately scoped to 'disconnected' — never 'error' — so a wrong password
  // or an auth refusal can't be re-attempted (and hammer the server) every time
  // the user glances at the app. Local/serial panes report resumable: false and
  // are excluded for the same reason they have no retry path.
  useEffect(() => {
    if (isLocal || isSerial || status !== 'disconnected') return;
    const onVisible = () => {
      if (document.visibilityState !== 'visible') return;
      if (sessionRef.current) return;
      setCountdown(1);
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [status, isLocal, isSerial]);

  // Auto-reconnect countdown with exponential backoff
  useEffect(() => {
    if (countdown === null) return;
    if (countdown <= 0) {
      connect(true);
      return;
    }
    const t = setTimeout(() => setCountdown((c) => (c === null ? null : c - 1)), 1000);
    return () => clearTimeout(t);
  }, [countdown, connect]);

  // Keep the textarea's inputmode in step with the phone layout and with the keyboard
  // actually being up: once the system dismisses it, a later tap must not bring it back.
  useEffect(() => {
    const ta = termRef.current?.textarea;
    if (!ta) return;
    if (!mobile) { ta.inputMode = ''; return; }
    ta.inputMode = 'none';
    const root = document.documentElement;
    const observer = new MutationObserver((records) => {
      // Only a real open -> closed transition counts; the flag is rewritten on every viewport event.
      if (records.some((r) => r.oldValue === 'true') && root.dataset.keyboard !== 'true') ta.inputMode = 'none';
    });
    observer.observe(root, { attributes: true, attributeFilter: ['data-keyboard'], attributeOldValue: true });
    return () => observer.disconnect();
  }, [mobile]);

  // Phones: the Search key both shows the bar and raises the keyboard. Layout effect = still inside the
  // tap (iOS only opens the keyboard for focus() during a user gesture); keyed on the toggle, not on
  // mount, so the bar re-appearing after a drawer closes does not pop the keyboard again.
  useLayoutEffect(() => {
    if (mobile && showSearch) searchInputRef.current?.focus();
  }, [mobile, showSearch]);

  const searchAccent = theme.accent || '#22d3ee';
  const searchToggle = (on: boolean) => (on
    ? { backgroundColor: `${searchAccent}26`, color: searchAccent, borderColor: `${searchAccent}60` }
    : undefined);
  const searchControls = (
    <>
      <div className="nx-terminal-search-field flex items-center gap-1.5">
        <Search className="h-3.5 w-3.5 shrink-0" style={{ color: searchAccent }} aria-hidden="true" />
        <input
          ref={searchInputRef}
          type="text"
          value={searchQuery}
          enterKeyHint="search"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          onChange={(e) => {
            setSearchQuery(e.target.value);
            performSearch(e.target.value);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              performSearch(searchQuery, e.shiftKey);
            } else if (e.key === 'Escape') {
              setShowSearch(false);
              termRef.current?.focus();
            }
          }}
          placeholder="Find in terminal…"
          aria-label="Find in terminal"
          className="w-44 rounded-lg border border-white/10 bg-black/40 px-2.5 py-1 text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none transition-colors"
          style={{
            borderColor: searchQuery ? `${searchAccent}50` : undefined,
          }}
          onFocus={(e) => {
            e.currentTarget.style.borderColor = `${searchAccent}70`;
            e.currentTarget.style.boxShadow = `0 0 0 2px ${searchAccent}20`;
          }}
          onBlur={(e) => {
            e.currentTarget.style.borderColor = searchQuery ? `${searchAccent}50` : 'rgba(255,255,255,0.1)';
            e.currentTarget.style.boxShadow = 'none';
          }}
        />
      </div>
      <button
        type="button"
        onClick={() => performSearch(searchQuery, true)}
        onMouseDown={(e) => e.preventDefault()}
        title="Previous match (Shift+Enter)"
        aria-label="Previous match"
        className="nx-terminal-search-btn rounded p-1 text-slate-400 hover:bg-white/10 hover:text-white"
      >
        <ChevronUp className="h-3.5 w-3.5" />
      </button>
      <button
        type="button"
        onClick={() => performSearch(searchQuery, false)}
        onMouseDown={(e) => e.preventDefault()}
        title="Next match (Enter)"
        aria-label="Next match"
        className="nx-terminal-search-btn rounded p-1 text-slate-400 hover:bg-white/10 hover:text-white"
      >
        <ChevronDown className="h-3.5 w-3.5" />
      </button>
      <div className="nx-terminal-search-sep h-3.5 w-[1px] bg-white/10" />
      <button
        type="button"
        onClick={() => setMatchCase(!matchCase)}
        onMouseDown={(e) => e.preventDefault()}
        title="Match Case"
        aria-label="Match case"
        aria-pressed={matchCase}
        style={searchToggle(matchCase)}
        className={cn(
          'nx-terminal-search-toggle rounded px-1.5 py-0.5 text-[10px] font-mono font-bold transition border border-transparent',
          matchCase ? '' : 'text-slate-400 hover:text-slate-200 hover:bg-white/5'
        )}
      >
        Aa
      </button>
      <button
        type="button"
        onClick={() => setMatchWholeWord(!matchWholeWord)}
        onMouseDown={(e) => e.preventDefault()}
        title="Match Whole Word"
        aria-label="Match whole word"
        aria-pressed={matchWholeWord}
        style={searchToggle(matchWholeWord)}
        className={cn(
          'nx-terminal-search-toggle rounded px-1.5 py-0.5 text-[10px] font-mono font-bold transition border border-transparent',
          matchWholeWord ? '' : 'text-slate-400 hover:text-slate-200 hover:bg-white/5'
        )}
      >
        \b
      </button>
      <button
        type="button"
        onClick={() => setMatchRegex(!matchRegex)}
        onMouseDown={(e) => e.preventDefault()}
        title="Use Regular Expression"
        aria-label="Use regular expression"
        aria-pressed={matchRegex}
        style={searchToggle(matchRegex)}
        className={cn(
          'nx-terminal-search-toggle rounded px-1.5 py-0.5 text-[10px] font-mono font-bold transition border border-transparent',
          matchRegex ? '' : 'text-slate-400 hover:text-slate-200 hover:bg-white/5'
        )}
      >
        .*
      </button>
      <button
        type="button"
        onClick={() => {
          setShowSearch(false);
          termRef.current?.focus();
        }}
        onMouseDown={(e) => e.preventDefault()}
        className="nx-terminal-search-btn nx-terminal-search-close rounded p-1 text-slate-400 hover:bg-white/10 hover:text-white"
        title="Close (Esc)"
        aria-label="Close search"
      >
        <X className="h-3.5 w-3.5" />
      </button>
    </>
  );

  const statusColor = {
    connecting: 'bg-amber-400',
    connected: 'bg-emerald-400',
    disconnected: 'bg-rose-500',
    hostkey: 'bg-amber-400',
    error: 'bg-rose-500',
  }[status];

  const wallpaperLayers = getTerminalWallpaperStyles({
    terminalWallpaper,
    wallpaperOpacity,
    terminalOpacity,
    terminalBlur,
    background: theme.xterm.background,
    overlayZIndex: 0,
  });

  // The suggestion dropdown flips above the cursor line when the list would
  // be clipped by the container's bottom edge (prompt on the last row).
  const dropdownPlacement = ghostPos && dropdownItems.length > 0
    ? computeSuggestionDropdownPlacement({
        cursorY: ghostPos.y,
        cellHeight: ghostPos.cellHeight,
        containerHeight: ghostPos.containerHeight,
        itemCount: dropdownItems.length,
      })
    : null;

  return (
    <div
      ref={paneRootRef}
      onMouseDown={onFocus}
      onMouseMove={(e) => {
        const near = e.clientX > e.currentTarget.getBoundingClientRect().right - 30;
        e.currentTarget.classList.toggle('nx-scroll-near', near);
      }}
      onMouseLeave={(e) => e.currentTarget.classList.remove('nx-scroll-near')}
      onContextMenu={async (e) => {
        if (mobile) { e.preventDefault(); return; }
        e.preventDefault();

        if (rightClickPasteRef.current) {
          if (termRef.current?.hasSelection() && !copyOnSelectRef.current) {
            const sel = termRef.current.getSelection();
            if (sel) {
              await bridge.writeClipboard(sel).catch(() => {});
              bridge.addClipboardHistory(sel, `Terminal (${isLocal ? 'Local' : host.label})`).catch(() => {});
              termRef.current.clearSelection();
            }
            return;
          }
          try {
            const text = await bridge.readClipboard();
            if (text) {
              handlePasteClipboard(text);
              bridge.addClipboardHistory(text, 'System Clipboard').catch(() => {});
            }
          } catch {
            // clipboard permission not granted
          }
          return;
        }

        // Context menu mode
        setContextMenu({ x: e.clientX, y: e.clientY });
      }}
      className={cn(
        'flex min-h-0 min-w-0 flex-col overflow-hidden',
        'relative h-full w-full',
        mobileHidden && 'max-md:hidden',
        isSplit && !isMaximized
          ? cn(
              'rounded-xl border',
              broadcast
                ? 'border-rose-500/50 shadow-[0_0_16px_rgba(244,63,94,0.3)]'
                : active
                ? 'border-white/15 shadow-[0_0_0_1px_rgba(34,211,238,0.15),0_10px_40px_-10px_rgba(34,211,238,0.25)]'
                : 'border-white/5'
            )
          : 'rounded-none border-0'
      )}
      style={{
        backgroundColor: (terminalWallpaper || (terminalOpacity !== undefined && terminalOpacity < 1))
          ? 'transparent'
          : (theme.xterm.background || '#0a0d14'),
      }}
    >
      {/* Layer 0: Full-bleed wallpaper background (with overscan bleed when blurred) */}
      {terminalWallpaper && (
        <div
          data-terminal-wallpaper-layer="image"
          className="absolute pointer-events-none bg-cover bg-center transition-[opacity,filter] duration-300"
          style={wallpaperLayers.layer0Style}
        />
      )}

      {/* Layer 1: Tinted translucent scrim (uses backdrop-filter only when no wallpaper image is active) */}
      {wallpaperLayers.showOverlay && (
        <div
          data-terminal-wallpaper-layer="overlay"
          className="absolute inset-0 pointer-events-none transition-[background-color,backdrop-filter] duration-200"
          style={wallpaperLayers.layer1Style}
        />
      )}

      {showHeader && !mobile && (
        <div className="relative z-10 flex h-8 shrink-0 items-center gap-2 border-b border-white/5 bg-black/20 px-3 text-[11px]">
          {isSplit && (
            <div
              draggable
              onDragStart={(e) => {
                e.dataTransfer.setData('text/plain', pane.id);
                e.dataTransfer.setData('application/x-drexius-pane', pane.id);
                e.dataTransfer.effectAllowed = 'move';
                onDragStart?.(pane.id);
              }}
              onDragEnd={() => onDragEnd?.()}
              title="Drag to swap position with another pane (or use Alt+Shift+Arrows)"
              className="cursor-grab active:cursor-grabbing text-slate-500 hover:text-cyan-300 transition -ml-1 mr-0.5 p-0.5 rounded hover:bg-white/10 shrink-0 select-none"
            >
              <GripVertical className="h-3.5 w-3.5" />
            </div>
          )}
          <span className={cn('h-1.5 w-1.5 rounded-full', statusColor, status === 'connecting' && 'animate-pulse')} />
          {isSerial ? (
            <span className="flex items-center gap-1 font-medium text-amber-300">
              <Unplug className="h-3.5 w-3.5" />
              <span>{host.label}</span>
            </span>
          ) : isLocal ? (
            <span className="flex items-center gap-1 font-medium text-cyan-300">
              <TerminalIcon className="h-3.5 w-3.5" />
              <span>Local Terminal</span>
            </span>
          ) : (
            <span className="font-medium text-slate-200" style={{ color: host.color ?? undefined }}>
              {host.label}
            </span>
          )}
          {pane.snippetName && (
            <span
              title={`Started from snippet: ${pane.snippetName}`}
              className="flex items-center gap-1 rounded bg-violet-500/15 border border-violet-400/30 px-1.5 py-0.2 text-[10px] font-medium text-violet-300 shrink-0 max-w-[140px]"
            >
              <Code2 className="h-2.5 w-2.5 shrink-0" />
              <span className="truncate">{pane.snippetName}</span>
            </span>
          )}
          {broadcast && (
            <span className="flex items-center gap-1 rounded bg-rose-500/20 border border-rose-500/40 px-1.5 py-0.2 text-[9px] font-bold text-rose-300 animate-pulse shrink-0">
              <Radio className="h-2.5 w-2.5" />
              BROADCAST
            </span>
          )}
          {isMaximized && (
            <span className="flex items-center gap-1 rounded bg-cyan-500/20 border border-cyan-500/40 px-1.5 py-0.2 text-[9px] font-bold text-cyan-300 shrink-0">
              <Maximize2 className="h-2.5 w-2.5" />
              MAXIMIZED
            </span>
          )}
          <span className="flex min-w-0 items-center gap-1 truncate font-mono text-slate-500">
            <FolderOpen className="h-3 w-3 shrink-0" />
            {isSerial ? (pane.serialOptions?.portName ?? 'Serial') : cwd}
          </span>
          <div className="ml-auto flex items-center gap-1">
            {!isSerial && onOpenDocker && (
              <button
                title="Inspect Docker containers on this host"
                onClick={(e) => {
                  e.stopPropagation();
                  onOpenDocker();
                }}
                className="rounded p-1 text-slate-500 hover:bg-white/5 hover:text-white transition"
              >
                <Boxes className="h-3 w-3" />
              </button>
            )}
            <button
              title="Search buffer (⌘F / Ctrl+F)"
              onClick={() => {
                setShowSearch((v) => !v);
                if (!showSearch) setTimeout(() => searchInputRef.current?.select(), 50);
              }}
              className={cn(
                'rounded p-1 transition border border-transparent',
                showSearch ? '' : 'text-slate-500 hover:bg-white/5 hover:text-white'
              )}
              style={
                showSearch
                  ? {
                      backgroundColor: `${searchAccent}26`,
                      color: searchAccent,
                      borderColor: `${searchAccent}50`,
                    }
                  : undefined
              }
            >
              <Search className="h-3 w-3" />
            </button>
            <button
              title="Command History & Reverse Search (Ctrl+Shift+R)"
              onClick={() => setShowCmdSearch(true)}
              className="rounded p-1 text-slate-500 hover:bg-white/5 hover:text-emerald-300 transition"
            >
              <History className="h-3 w-3" />
            </button>
            <button
              title="Clipboard History (Ctrl+Shift+H / ⌘⇧H / ⌃⌥V)"
              onClick={() => setShowClipboard(true)}
              className="rounded p-1 text-slate-500 hover:bg-white/5 hover:text-cyan-300 transition"
            >
              <Clipboard className="h-3 w-3" />
            </button>

            {!isTauri && status === 'connected' && !isLocal && (
              <button
                title="Simulate network drop (tests snapshot resume)"
                onClick={() => sessionRef.current && bridge.simulateDrop(sessionRef.current)}
                className="rounded p-1 text-slate-500 hover:bg-white/5 hover:text-amber-300"
              >
                <Unplug className="h-3 w-3" />
              </button>
            )}
            {onSplitPane && (
              <div className="flex items-center gap-0.5">
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onSplitPane('right');
                  }}
                  title="Split pane vertically (right) - Ctrl+Shift+D"
                  className="rounded p-1 text-slate-500 hover:bg-white/5 hover:text-cyan-300 transition cursor-pointer"
                >
                  <Columns2 className="h-3 w-3" />
                </button>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onSplitPane('down');
                  }}
                  title="Split pane horizontally (down) - Ctrl+Shift+E"
                  className="rounded p-1 text-slate-500 hover:bg-white/5 hover:text-cyan-300 transition cursor-pointer"
                >
                  <Rows2 className="h-3 w-3" />
                </button>
              </div>
            )}
            {isSplit && onToggleMaximize && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onToggleMaximize();
                }}
                title={isMaximized ? "Restore split layout (Ctrl+Shift+M)" : "Maximize pane (Ctrl+Shift+M)"}
                className={cn(
                  "rounded p-1 transition cursor-pointer",
                  isMaximized
                    ? "text-cyan-300 bg-cyan-500/20 hover:bg-cyan-500/30 shadow-[0_0_8px_rgba(34,211,238,0.2)]"
                    : "text-slate-500 hover:bg-white/5 hover:text-cyan-300"
                )}
              >
                {isMaximized ? <Minimize2 className="h-3 w-3" /> : <Maximize2 className="h-3 w-3" />}
              </button>
            )}
            {onPopOut && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onPopOut();
                }}
                title="Pop out pane into standalone window (Ctrl+Shift+P)"
                className="rounded p-1 text-slate-500 hover:bg-white/5 hover:text-cyan-300 transition cursor-pointer"
              >
                <ExternalLink className="h-3 w-3" />
              </button>
            )}
            {isSplit && (
              <button
                type="button"
                onClick={onClose}
                title="Close split pane"
                className="rounded p-1 text-slate-500 hover:bg-white/5 hover:text-rose-300 transition cursor-pointer"
              >
                <X className="h-3 w-3" />
              </button>
            )}
          </div>
        </div>
      )}

      {/* Desktop: floating in-terminal search widget (top-right). Phones get the docked bar under the terminal. */}
      {showSearch && !mobile && (
        <div
          className={cn(
            'nx-terminal-search absolute right-3 z-30 flex items-center gap-1.5 rounded-xl border p-1.5 shadow-2xl backdrop-blur-xl overflow-hidden',
            showHeader ? 'top-10' : 'top-2'
          )}
          style={{
            backgroundColor: theme.xterm.background || '#0e131d',
            borderColor: `${searchAccent}35`,
            boxShadow: `0 12px 32px rgba(0,0,0,0.5), 0 0 16px ${searchAccent}15`,
            '--nx-accent': searchAccent,
          } as React.CSSProperties}
        >
          <div
            className="pointer-events-none absolute inset-x-0 top-0 h-10 opacity-20"
            style={{ background: `radial-gradient(ellipse at top, ${searchAccent} 0%, transparent 70%)` }}
          />
          {searchControls}
        </div>
      )}

      {/* Auto-Detected Listening Port Banner (1-Tap SSH Port Forward & Preview) */}
      {portBanner && status === 'connected' && (
        <div
          role="region"
          aria-label="Detected listening port"
          onMouseDown={(e) => e.stopPropagation()}
          onClick={(e) => e.stopPropagation()}
          style={{
            backgroundColor: theme.xterm.background || '#0e131d',
            borderColor:
              portBanner.state === 'active'
                ? 'rgba(52, 211, 153, 0.4)'
                : `${theme.accent || '#22d3ee'}45`,
            boxShadow:
              portBanner.state === 'active'
                ? '0 12px 32px rgba(0,0,0,0.55), 0 0 20px rgba(16, 185, 129, 0.18)'
                : `0 12px 32px rgba(0,0,0,0.55), 0 0 20px ${theme.accent || '#22d3ee'}20`,
          }}
          className={cn(
            'nx-rise absolute z-20 flex flex-wrap items-center justify-between gap-2 rounded-xl border px-3 py-2 text-xs shadow-2xl backdrop-blur-xl',
            mobile
              ? 'inset-x-2.5 top-2'
              : cn(
                  'right-3 max-w-md',
                  showSearch ? (showHeader ? 'top-22' : 'top-14') : showHeader ? 'top-10' : 'top-2.5'
                )
          )}
        >
          <div className="flex min-w-0 items-center gap-2">
            <span
              className={cn(
                'grid h-6 w-6 shrink-0 place-items-center rounded-lg border',
                portBanner.state === 'active'
                  ? 'border-emerald-400/35 bg-emerald-400/15 text-emerald-300'
                  : 'border-cyan-400/35 bg-cyan-400/15 text-cyan-300'
              )}
            >
              {portBanner.state === 'forwarding' ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : portBanner.state === 'active' ? (
                <ArrowLeftRight className="h-3.5 w-3.5" />
              ) : (
                <Zap className="h-3.5 w-3.5" />
              )}
            </span>
            <div className="min-w-0">
              {portBanner.state === 'active' ? (
                <div className="flex items-center gap-1.5 font-medium text-emerald-200">
                  <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />
                  <span className="font-mono text-[11.5px]">
                    127.0.0.1:{portBanner.localPort} ⇄ :{portBanner.port}
                  </span>
                </div>
              ) : portBanner.state === 'local-ready' ? (
                <div className="font-medium text-slate-100">
                  Local server on <span className="font-mono font-semibold text-cyan-300">:{portBanner.port}</span>
                </div>
              ) : (
                <div className="font-medium text-slate-100">
                  Port <span className="font-mono font-semibold text-cyan-300">:{portBanner.port}</span> listening
                </div>
              )}
              <div className="truncate font-mono text-[10px] text-slate-400 max-w-[200px]">
                {portBanner.state === 'active'
                  ? `${portBanner.protocol === 'https' ? 'https' : 'http'}://127.0.0.1:${portBanner.localPort}`
                  : portBanner.sourceText}
              </div>
            </div>
          </div>

          <div className="flex items-center gap-1.5">
            {portBanner.state === 'detected' && (
              <>
                <button
                  type="button"
                  onClick={() => handleAutoForward(portBanner, false)}
                  className="flex items-center gap-1 rounded-lg border border-cyan-400/35 bg-cyan-400/15 px-2.5 py-1 text-[11px] font-semibold text-cyan-200 hover:bg-cyan-400/25 transition cursor-pointer"
                >
                  <ArrowLeftRight className="h-3 w-3" />
                  <span>Forward</span>
                </button>
                {portBanner.protocol !== 'tcp' && (
                  <button
                    type="button"
                    onClick={() => handleAutoForward(portBanner, true)}
                    className="flex items-center gap-1 rounded-lg bg-cyan-400 px-2.5 py-1 text-[11px] font-semibold text-slate-950 hover:brightness-110 transition cursor-pointer"
                  >
                    <span>Forward &amp; Open</span>
                    <ExternalLink className="h-3 w-3" />
                  </button>
                )}
              </>
            )}

            {portBanner.state === 'forwarding' && (
              <span className="px-2 text-[11px] text-slate-400">Binding tunnel…</span>
            )}

            {(portBanner.state === 'active' || portBanner.state === 'local-ready') && (
              <>
                {portBanner.protocol !== 'tcp' && (
                  <button
                    type="button"
                    onClick={() => {
                      const url = `${portBanner.protocol === 'https' ? 'https' : 'http'}://127.0.0.1:${portBanner.localPort}`;
                      void bridge.openExternalUrl(url).catch((err) => {
                        const msg = isBridgeError(err) ? err.message : String(err);
                        toast(`Could not open ${url} in the browser: ${msg}`);
                      });
                    }}
                    className="flex items-center gap-1 rounded-lg border border-emerald-400/35 bg-emerald-400/15 px-2.5 py-1 text-[11px] font-semibold text-emerald-200 hover:bg-emerald-400/25 transition cursor-pointer"
                  >
                    <span>Open</span>
                    <ExternalLink className="h-3 w-3" />
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => {
                    const url =
                      portBanner.protocol === 'tcp'
                        ? `127.0.0.1:${portBanner.localPort}`
                        : `${portBanner.protocol === 'https' ? 'https' : 'http'}://127.0.0.1:${portBanner.localPort}`;
                    bridge.writeClipboard(url).then(() => toast(`Copied ${url}`)).catch(() => {});
                  }}
                  title="Copy local address"
                  className="flex items-center gap-1 rounded-lg border border-white/10 bg-white/5 px-2 py-1 text-[11px] text-slate-300 hover:bg-white/10 hover:text-white transition cursor-pointer"
                >
                  <Copy className="h-3 w-3" />
                  <span>Copy</span>
                </button>
                {portBanner.state === 'active' && (
                  <button
                    type="button"
                    onClick={() => handleStopAutoForward(portBanner)}
                    title="Stop port forward"
                    className="flex items-center gap-1 rounded-lg border border-rose-500/30 bg-rose-500/10 px-2 py-1 text-[11px] text-rose-300 hover:bg-rose-500/20 transition cursor-pointer"
                  >
                    <Square className="h-2.5 w-2.5 fill-current" />
                    <span>Stop</span>
                  </button>
                )}
              </>
            )}

            <button
              type="button"
              onClick={() => {
                portDetectorRef.current.ignorePort(portBanner.port);
                setPortBanner(null);
              }}
              title="Dismiss"
              aria-label="Dismiss port banner"
              className="rounded-lg p-1 text-slate-400 hover:bg-white/10 hover:text-white transition cursor-pointer"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      )}

      <div
        ref={containerRef}
        className={cn(
          'relative z-10 min-h-0 flex-1 overflow-hidden',
          isAlternateBuffer ? 'p-0 nx-alternate-screen' : ''
        )}
        // A half-open drawer takes the bottom of the pane; the rows refit to what is left so the prompt stays in view.
        // Mirrors the drawer's settled min-height (min(320px, 70%)) so the terminal never runs under it.
        style={{
          ...(mobile && active && drawerInset > 0 ? { flex: `0 0 ${(1 - drawerInset) * 100}%`, maxHeight: 'max(calc(100% - 320px), 30%)' } : {}),
          padding: isAlternateBuffer ? 0 : `${terminalPadding}px`,
        }}>
        <div ref={elRef} className="h-full w-full" />
        {mobile && active && (
          <TerminalSelection
            term={termInstance}
            host={containerRef.current}
            accent={theme.accent || '#22d3ee'}
            background={theme.xterm.background || '#0e131d'}
            menuAt={touchMenu}
            transformVersion={selectionTransformVersion}
            onCopy={async (text) => {
              try { await bridge.writeClipboard(text); toast('Copied'); }
              catch { toast('Clipboard access denied'); }
              bridge.addClipboardHistory(text, `Terminal (${isLocal ? 'Local' : host.label})`).catch(() => {});
            }}
            onPaste={async () => {
              setTouchMenu(null);
              try { const text = await bridge.readClipboard(); if (text) handlePasteClipboard(text); else toast('Clipboard is empty'); }
              catch { toast('Clipboard access denied — use your keyboard’s Paste action'); }
            }}
            onClips={() => { setTouchMenu(null); setShowClipboard(true); }}
            onDismiss={() => setTouchMenu(null)}
          />
        )}
        {zoomHud && (
          <div className={cn('nx-zoom-hud', zoomHud.leaving && 'nx-zoom-hud-out')} role="status" aria-live="polite"
            style={{ background: theme.xterm.background || '#0e131d', '--nx-accent': theme.accent || '#22d3ee' } as React.CSSProperties}>
            <span className="nx-zoom-hud-glyph">Aa</span>
            <span className="nx-zoom-hud-size">{zoomHud.size}</span>
            <span className="nx-zoom-hud-unit">px</span>
          </div>
        )}
        {viewZoomHud && !zoomHud && (
          <div className={cn('nx-zoom-hud', viewZoomHud.leaving && 'nx-zoom-hud-out')} role="status" aria-live="polite"
            style={{ background: theme.xterm.background || '#0e131d', '--nx-accent': theme.accent || '#22d3ee' } as React.CSSProperties}>
            <ZoomIn className="h-4 w-4 shrink-0 self-center" style={{ color: theme.accent || '#22d3ee' }} />
            <span className="nx-zoom-hud-size">{viewZoomHud.scale.toFixed(1)}</span>
            <span className="nx-zoom-hud-unit">× view</span>
          </div>
        )}
        {mobile && active && viewZoomScale > 1.01 && !viewZoomHud && (
          <div
            className="nx-view-zoom-pill md:hidden"
            role="toolbar"
            aria-label="Optical view zoom controls"
            onClick={(e) => e.stopPropagation()}
            onTouchStart={(e) => e.stopPropagation()}
            style={{
              backgroundColor: hexToRgba(theme.xterm.background || '#0e131d', 0.9),
              borderColor: `${theme.accent || '#22d3ee'}55`,
              '--nx-accent': theme.accent || '#22d3ee',
            } as React.CSSProperties}
          >
            <button
              type="button"
              aria-label="Zoom out view"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => stepMobileViewZoomBy(-1)}
              className="nx-view-zoom-btn"
            >
              <ZoomOut className="h-3.5 w-3.5" />
            </button>
            <span className="nx-view-zoom-readout">{viewZoomScale.toFixed(1)}×</span>
            <button
              type="button"
              aria-label="Zoom in view"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => stepMobileViewZoomBy(1)}
              className="nx-view-zoom-btn"
            >
              <ZoomIn className="h-3.5 w-3.5" />
            </button>
            <span className="h-4 w-px bg-white/15" aria-hidden="true" />
            <button
              type="button"
              aria-label="Reset view zoom"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => resetViewZoom(true)}
              className="nx-view-zoom-reset"
            >
              <RotateCcw className="h-3 w-3" />
              <span>1×</span>
            </button>
          </div>
        )}

        {/* Real-time Inline Ghost Text Autosuggestion (Fish / Zsh / Copilot style) */}
        {ghostSuggestions !== false && suggestion && ghostPos && dropdownItems.length === 0 && (
          <div
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              acceptSuggestion();
            }}
            onTouchEnd={(e) => {
              e.preventDefault();
              e.stopPropagation();
              acceptSuggestion();
            }}
            style={{
              position: 'absolute',
              left: `${ghostPos.x}px`,
              top: `${ghostPos.y}px`,
              height: `${ghostPos.cellHeight}px`,
              lineHeight: `${ghostPos.cellHeight}px`,
              maxWidth: `calc(100% - ${ghostPos.x}px)`,
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              fontFamily: resolveTerminalFontFamily(fontFamily, customFontFamily),
              fontSize: `${fontSize}px`,
              fontWeight: fontWeight,
              letterSpacing: `${letterSpacing}px`,
              pointerEvents: 'auto',
              cursor: 'pointer',
              zIndex: 20,
              whiteSpace: 'pre',
            }}
            className="select-none text-slate-400/50 hover:text-cyan-400/90 active:text-cyan-300 transition-colors"
            title={suggestion.hint ? `${suggestion.hint} — tap to complete (→ full · Ctrl+→ word)` : 'Tap to complete (→ full · Ctrl+→ word)'}
          >
            {suggestion.suffix.replace(/ /g, '\u00A0')}
          </div>
        )}

        {/* Desktop suggestion dropdown (Termius-style ranked list; same engine as the ghost) */}
        {dropdownSuggestions && !mobile && dropdownItems.length > 0 && ghostPos && dropdownPlacement && (
          <div
            ref={dropdownListRef}
            onWheel={(e) => e.stopPropagation()}
            style={{
              position: 'absolute',
              left: `max(8px, min(${ghostPos.x}px, calc(100% - 488px)))`,
              top: `${dropdownPlacement.top}px`,
              width: '480px',
              maxWidth: 'calc(100% - 16px)',
              maxHeight: `${dropdownPlacement.maxHeight}px`,
              overflowY: 'auto',
              zIndex: 30,
              fontFamily: resolveTerminalFontFamily(fontFamily, customFontFamily),
              fontSize: `${fontSize}px`,
              background: withAlpha(theme.xterm.background || '#0b1220', 'E6'),
              borderColor: withAlpha(theme.accent || '#22d3ee', '33'),
              color: theme.xterm.foreground,
            }}
            className="select-none overflow-x-hidden rounded-lg border py-1 shadow-2xl shadow-black/60 backdrop-blur-sm"
            title="↑↓ navigate · Enter run selected · Tab fill line · Esc dismiss"
          >
            {dropdownItems.map((item, idx) => {
              const matchEnd = item.matchIndex + dropdownQuery.length;
              const selected = idx === dropdownSel;
              return (
                <button
                  key={`${item.full}\0${idx}`}
                  type="button"
                  data-dropdown-index={idx}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    fillDropdownCommand(item.full);
                  }}
                  onMouseEnter={() => {
                    dropdownRef.current = { items: dropdownItems, sel: idx };
                    setDropdownSel(idx);
                  }}
                  style={selected ? { background: withAlpha(theme.accent || '#22d3ee', '26') } : undefined}
                  className="flex h-7 w-full items-center gap-2 px-2.5 text-left transition-colors"
                >
                  {item.source === 'history' ? (
                    <History
                      className="h-3.5 w-3.5 shrink-0"
                      style={{ color: theme.xterm.foreground, opacity: 0.45 }}
                    />
                  ) : (
                    <Zap
                      className="h-3.5 w-3.5 shrink-0"
                      style={{ color: theme.accent || '#22d3ee', opacity: 0.8 }}
                    />
                  )}
                  <span className="min-w-0 flex-1 truncate" style={{ whiteSpace: 'pre' }}>
                    {item.full.slice(0, item.matchIndex)}
                    <span className="font-semibold" style={{ color: theme.accent || '#22d3ee' }}>
                      {item.full.slice(item.matchIndex, matchEnd)}
                    </span>
                    {item.full.slice(matchEnd)}
                  </span>
                  <span
                    className="max-w-[170px] shrink-0 truncate text-[10px]"
                    style={{ color: theme.xterm.foreground, opacity: 0.45 }}
                  >
                    {item.hint}
                  </span>
                </button>
              );
            })}
          </div>
        )}
      </div>
      {showSearch && mobile && active && drawerInset <= 0 && (
        <div
          className="nx-terminal-search nx-terminal-search-docked md:hidden"
          role="search"
          aria-label="Find in terminal"
          style={{ background: theme.xterm.background, '--nx-accent': theme.accent || '#22d3ee' } as React.CSSProperties}
          onClick={(e) => e.stopPropagation()}
        >
          <div className="pointer-events-none absolute inset-x-0 top-0 h-16 opacity-20" style={{ background: `radial-gradient(ellipse at top, ${theme.accent || '#22d3ee'} 0%, transparent 70%)` }} />
          {searchControls}
        </div>
      )}
      {mobile && active && drawerInset <= 0 && mobileBar && (() => {
        const accent = theme.accent || '#22d3ee';
        const sessionName = isSerial ? host.label : isLocal ? 'Local Terminal' : `${host.username}@${host.hostname}${host.port && host.port !== 22 ? `:${host.port}` : ''}`;
        const count = mobileBar?.sessionCount ?? 1;
        const pick = (fn?: () => void) => () => { setConnectMenu(false); fn?.(); };
        const isTranslucent = !!terminalWallpaper || (terminalOpacity !== undefined && terminalOpacity < 1);
        return (
          // Clicks must not bubble to the workspace, whose click handler closes the side panel
          // (that would undo the "back to hosts" navigation this bar triggers).
          <div
            className="nx-session-bar md:hidden relative z-20 shrink-0"
            role="toolbar"
            aria-label="Session"
            style={{
              backgroundColor: isTranslucent ? hexToRgba(theme.xterm.background || '#0a0d14', 0.82) : undefined,
              backdropFilter: isTranslucent ? 'blur(16px)' : undefined,
              WebkitBackdropFilter: isTranslucent ? 'blur(16px)' : undefined,
              borderTop: isTranslucent ? '1px solid rgba(255, 255, 255, 0.08)' : undefined,
            }}
            onClick={e => e.stopPropagation()}
          >
            <button type="button" className="nx-bar-button" aria-label="Back to hosts" onClick={mobileBar?.onBack}><ChevronLeft size={22} /></button>
            <div
              className="nx-session-pill"
              style={{
                borderColor: isTranslucent ? `${accent}60` : `${accent}45`,
                background: isTranslucent ? `${accent}20` : `${accent}12`,
                color: accent,
              }}
            >
              <button type="button" className="nx-session-pill-main" aria-label={`Sessions · ${count} open`} onClick={mobileBar?.onOpenSessions}>
                <span className={cn('h-2 w-2 shrink-0 rounded-full', statusColor, status === 'connecting' && 'animate-pulse')} />
                <span className="min-w-0 truncate font-mono text-[12.5px] font-medium">{sessionName}</span>
                {count > 1 && <span className="nx-session-count" style={{ background: `${accent}22`, color: accent }}>{count}</span>}
              </button>
              <button type="button" className="nx-session-pill-close" aria-label="Close session" onClick={onClose}><X size={17} /></button>
            </div>
            <div className="relative shrink-0">
              <button type="button" className="nx-bar-button" aria-label="New connection" aria-haspopup="menu" aria-expanded={connectMenu} onClick={() => setConnectMenu(v => !v)}><Plus size={22} /></button>
              {connectMenu && (
                <>
                  <div className="fixed inset-0 z-50" onClick={() => setConnectMenu(false)} />
                  <div role="menu" aria-label="New connection" className="nx-connect-menu" onKeyDown={e => { if (e.key === 'Escape') setConnectMenu(false); }}>
                    <button type="button" role="menuitem" onClick={pick(mobileBar?.onConnectHost)}><Server size={18} style={{ color: accent }} /> Connect to host</button>
                    <button type="button" role="menuitem" onClick={pick(mobileBar?.onLocalTerminal)}><TerminalIcon size={18} style={{ color: accent }} /> Local terminal</button>
                    {mobileBar?.onTermuxPreset && (
                      <button type="button" role="menuitem" onClick={pick(mobileBar.onTermuxPreset)}><TerminalIcon size={18} className="text-emerald-400" /> Termux (Local :8022)</button>
                    )}
                    <button type="button" role="menuitem" onClick={pick(mobileBar?.onSftp)}><HardDrive size={18} style={{ color: accent }} /> Connect via SFTP</button>
                    <button type="button" role="menuitem" onClick={pick(mobileBar?.onSerial)}><Unplug size={18} style={{ color: accent }} /> Connect via Serial</button>
                  </div>
                </>
              )}
            </div>
            {/* Both rendered; CSS picks one from the keyboard state so no extra listeners are needed. */}
            <button type="button" className="nx-bar-button nx-kbd-show" aria-label="Show terminal keyboard" onClick={showKeyboard}><Keyboard size={20} /></button>
            <button type="button" className="nx-bar-button nx-kbd-hide" aria-label="Hide terminal keyboard" onMouseDown={e => e.preventDefault()} onClick={hideKeyboard}><KeyboardOff size={20} /></button>
          </div>
        );
      })()}
      {mobile && active && drawerInset <= 0 && mobileBar && (
        <TerminalAccessory
          modifiers={modifiers}
          onModifier={toggleModifier}
          theme={theme}
          isTranslucent={!!terminalWallpaper || (terminalOpacity !== undefined && terminalOpacity < 1)}
          hasSuggestion={ghostSuggestions !== false && !!suggestion}
          tools={{
            onKeypad: mobileBar.onKeypad,
            onSearch: () => setShowSearch(v => !v),
            onHistory: mobileBar.onHistory,
            onAssistant: mobileBar.onAssistant,
            onSnippets: mobileBar.onSnippets,
            onToggleViewZoom: toggleMobileViewZoom,
            viewZoomActive: viewZoomScale > 1.01 || viewZoomMode,
          }}
          onKey={sendAccessoryKey}
        />
      )}


      {status === 'connecting' && (
        <div
          className={cn(
            'pointer-events-none absolute right-3 flex items-center gap-2 rounded-full border border-white/10 bg-black/60 px-3 py-1 text-[11px] text-slate-300 backdrop-blur',
            showHeader ? 'top-10' : 'top-3'
          )}
        >
          <Loader2 className="h-3 w-3 animate-spin text-cyan-300" />
          {isSerial ? 'Opening serial port…' : isLocal ? 'Initializing shell…' : 'Handshaking…'}
        </div>
      )}

      {status === 'hostkey' && (
        <Overlay>
          <div
            className="relative w-full max-w-md rounded-2xl border border-white/10 p-6 shadow-2xl backdrop-blur-2xl overflow-hidden animate-in fade-in zoom-in-95 duration-200"
            style={{
              background: theme.xterm.background || '#0e131d',
              boxShadow: '0 0 40px rgba(245, 158, 11, 0.2), 0 20px 50px rgba(0, 0, 0, 0.8)',
            }}
          >
            {/* Top ambient radial glow */}
            <div
              className="pointer-events-none absolute inset-x-0 top-0 h-40 opacity-30"
              style={{ background: 'radial-gradient(ellipse at top, #f59e0b 0%, transparent 70%)' }}
            />
            {/* Glowing top line */}
            <div
              className="pointer-events-none absolute inset-x-0 top-0 h-[1.5px] opacity-80"
              style={{ background: 'linear-gradient(90deg, transparent, #f59e0b, transparent)' }}
            />

            <div className="relative flex flex-col items-center text-center">
              <div
                className="grid h-12 w-12 place-items-center rounded-2xl border shadow-lg"
                style={{
                  backgroundColor: 'rgba(245, 158, 11, 0.15)',
                  borderColor: 'rgba(245, 158, 11, 0.4)',
                  color: '#f59e0b',
                  boxShadow: '0 0 24px rgba(245, 158, 11, 0.3)',
                }}
              >
                <ShieldAlert className="h-6 w-6" />
              </div>

              <h3 className="mt-4 text-base font-bold text-white tracking-tight">Verify Host Identity</h3>
              <p className="mt-1 text-xs text-slate-400 max-w-sm">
                First connection to <span className="font-semibold text-slate-200 font-mono">{host.hostname}:{host.port}</span>.
                Compare this cryptographic fingerprint before trusting the host key.
              </p>

              <div className="mt-4 w-full rounded-xl border border-amber-400/30 bg-amber-400/[0.06] p-3 text-left">
                <div className="text-[10px] font-bold uppercase tracking-wider text-amber-400/90 mb-1 flex items-center gap-1.5">
                  <KeyRound className="h-3 w-3" />
                  <span>SHA-256 Fingerprint (Trust On First Use)</span>
                </div>
                <code className="block break-all font-mono text-xs font-semibold text-amber-200 select-all bg-black/40 p-2 rounded-lg border border-amber-400/20">
                  SHA256:{fingerprint}
                </code>
              </div>

              <div className="mt-6 flex w-full items-center justify-end gap-2.5">
                <button
                  type="button"
                  onClick={onClose}
                  className="rounded-xl border border-white/10 px-4 py-2 text-xs font-medium text-slate-300 hover:bg-white/10 hover:text-white transition cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={async () => {
                    await bridge.trustHostKey(host, fingerprint ?? '');
                    connect(false);
                  }}
                  className="flex items-center gap-1.5 rounded-xl px-5 py-2 text-xs font-bold transition hover:brightness-110 active:scale-95 shadow-lg cursor-pointer"
                  style={{
                    backgroundColor: '#f59e0b',
                    color: '#000000',
                    boxShadow: '0 0 20px rgba(245, 158, 11, 0.35)',
                  }}
                >
                  <ShieldCheck className="h-3.5 w-3.5" />
                  Trust & connect
                </button>
              </div>
            </div>
          </div>
        </Overlay>
      )}

      {status === 'error' && (
        <Overlay>
          <div
            className="relative w-full max-w-sm rounded-2xl border border-rose-500/20 p-6 shadow-2xl backdrop-blur-2xl overflow-hidden animate-in fade-in zoom-in-95 duration-200"
            style={{
              background: theme.xterm.background || '#0e131d',
              boxShadow: '0 0 40px rgba(244, 63, 94, 0.2), 0 20px 50px rgba(0, 0, 0, 0.8)',
            }}
          >
            {/* Top ambient radial glow */}
            <div
              className="pointer-events-none absolute inset-x-0 top-0 h-36 opacity-30"
              style={{ background: 'radial-gradient(ellipse at top, #f43f5e 0%, transparent 70%)' }}
            />
            {/* Glowing top line */}
            <div
              className="pointer-events-none absolute inset-x-0 top-0 h-[1.5px] opacity-80"
              style={{ background: 'linear-gradient(90deg, transparent, #f43f5e, transparent)' }}
            />

            <div className="relative flex flex-col items-center text-center">
              <div
                className="grid h-12 w-12 place-items-center rounded-2xl border shadow-lg"
                style={{
                  backgroundColor: 'rgba(244, 63, 94, 0.15)',
                  borderColor: 'rgba(244, 63, 94, 0.4)',
                  color: '#f43f5e',
                  boxShadow: '0 0 24px rgba(244, 63, 94, 0.3)',
                }}
              >
                <WifiOff className="h-6 w-6" />
              </div>

              <h3 className="mt-4 text-base font-bold text-white tracking-tight">Connection Failed</h3>
              <p className="mt-2 w-full break-all rounded-xl border border-rose-500/20 bg-rose-500/10 p-3 font-mono text-xs text-rose-300">
                {error}
              </p>

              {host?.port === 8022 && error && /connection refused|os error 111/i.test(error) && (
                <div className="mt-3 w-full rounded-xl border border-emerald-500/25 bg-emerald-950/30 p-3 text-left space-y-2">
                  <div className="flex items-center gap-1.5 text-xs font-semibold text-emerald-300">
                    <TerminalIcon className="h-3.5 w-3.5 shrink-0" />
                    <span>Termux SSH daemon (`sshd`) is stopped</span>
                  </div>
                  <p className="text-[11px] leading-relaxed text-slate-300">
                    Open the <strong>Termux</strong> app so <code className="font-mono text-emerald-300">sshd</code> starts. To make <code className="font-mono text-emerald-300">sshd</code> start automatically every time Termux opens, paste this once in Termux:
                  </p>
                  <button
                    type="button"
                    onClick={() => {
                      bridge.writeClipboard("grep -qxF 'pgrep -x sshd >/dev/null || sshd' ~/.bashrc 2>/dev/null || echo 'pgrep -x sshd >/dev/null || sshd' >> ~/.bashrc && sshd").catch(() => {});
                    }}
                    className="flex w-full items-center justify-between gap-2 rounded-lg border border-emerald-400/30 bg-black/50 px-2.5 py-1.5 font-mono text-[10.5px] text-emerald-200 hover:bg-emerald-500/15 transition cursor-pointer"
                  >
                    <span className="truncate">echo &apos;pgrep -x sshd &gt;/dev/null || sshd&apos; &gt;&gt; ~/.bashrc &amp;&amp; sshd</span>
                    <span className="flex shrink-0 items-center gap-1 rounded bg-emerald-500/20 px-2 py-0.5 font-sans text-[10px] font-semibold text-emerald-300">
                      <Copy className="h-3 w-3" />
                      Copy
                    </span>
                  </button>
                </div>
              )}

              <div className="mt-6 flex w-full items-center justify-end gap-2.5">
                <button
                  type="button"
                  onClick={onClose}
                  className="rounded-xl border border-white/10 px-4 py-2 text-xs font-medium text-slate-300 hover:bg-white/10 hover:text-white transition cursor-pointer"
                >
                  Close
                </button>
                <button
                  type="button"
                  onClick={() => connect(false)}
                  className="flex items-center gap-1.5 rounded-xl px-5 py-2 text-xs font-bold transition hover:brightness-110 active:scale-95 shadow-lg cursor-pointer bg-white/10 text-white hover:bg-white/15"
                >
                  <RotateCw className="h-3.5 w-3.5" />
                  Retry
                </button>
              </div>
            </div>
          </div>
        </Overlay>
      )}

      {status === 'disconnected' && !isLocal && (
        <div className="absolute inset-x-3 bottom-3 z-30 flex items-center gap-3 rounded-xl border border-rose-400/20 bg-[#1a0d14]/90 px-4 py-3 shadow-2xl backdrop-blur">
          <History className="h-5 w-5 shrink-0 text-fuchsia-300" />
          <div className="min-w-0 flex-1">
            <div className="text-xs font-semibold text-white">Link dropped — session snapshot saved</div>
            <div className="truncate font-mono text-[11px] text-slate-400">
              cwd {cwd}
              {registry.get(pane.id)?.lastCommand ? ` · last: ${registry.get(pane.id)?.lastCommand}` : ''}
            </div>
          </div>
          {countdown !== null && <span className="text-[11px] text-slate-400">auto-resume in {countdown}s</span>}
          <button
            type="button"
            onClick={() => connect(true)}
            className="flex items-center gap-1.5 rounded-lg bg-gradient-to-r from-cyan-400 to-fuchsia-400 px-3 py-1.5 text-xs font-semibold text-black hover:brightness-110 active:scale-95 transition cursor-pointer"
          >
            <RotateCw className="h-3 w-3" />
            Resume
          </button>
          {countdown !== null && (
            <button type="button" onClick={() => setCountdown(null)} className="text-[11px] text-slate-500 hover:text-slate-300 cursor-pointer">
              cancel
            </button>
          )}
        </div>
      )}


      {/* Ctrl+Shift+R Command Search Modal */}
      {showCmdSearch && (
        <CommandSearchModal
          initialHostLabel={isLocal ? 'Local Terminal' : host.label}
          onClose={() => {
            setShowCmdSearch(false);
            termRef.current?.focus();
          }}
          onSelect={handleSelectCommand}
          onSaveSnippet={(cmd) => {
            bridge.saveSnippet({
              id: safeUid(),
              name: cmd.slice(0, 32),
              command: cmd,
              tags: [isLocal ? 'local' : host.label],
            }).then(() => toast('Saved to snippets')).catch(() => {});
          }}
          toast={toast}
          theme={theme}
        />
      )}

      {/* ⌘⇧V / Ctrl+Shift+V Clipboard History Modal */}
      {showClipboard && (
        <ClipboardModal
          onClose={() => {
            setShowClipboard(false);
            termRef.current?.focus();
          }}
          onPaste={handlePasteClipboard}
          toast={toast}
          theme={theme}
        />
      )}

      {/* Desktop Terminal Right-Click Context Menu */}
      {!mobile && contextMenu && (() => {
        const hasSelection = !!termRef.current?.hasSelection();
        const tuiMouseActive = (termRef.current?.modes.mouseTrackingMode ?? 'none') !== 'none';
        const isMac = typeof navigator !== 'undefined' && /Macintosh|Mac OS X/i.test(navigator.userAgent);
        const menuWidth = 224;
        const menuHeight = (onSplitPane || onPopOut ? 252 : 160) + (tuiMouseActive && !hasSelection ? 22 : 0);
        const clampedX = typeof window !== 'undefined'
          ? Math.max(8, Math.min(contextMenu.x, window.innerWidth - menuWidth - 8))
          : contextMenu.x;
        const clampedY = typeof window !== 'undefined'
          ? Math.max(8, Math.min(contextMenu.y, window.innerHeight - menuHeight - 8))
          : contextMenu.y;

        return (
          <div
            className="fixed inset-0 z-50 cursor-default"
            onClick={() => setContextMenu(null)}
            onContextMenu={(e) => {
              e.preventDefault();
              setContextMenu(null);
            }}
          >
            <div
              onClick={(e) => e.stopPropagation()}
              onContextMenu={(e) => e.preventDefault()}
              style={{
                left: clampedX,
                top: clampedY,
                width: menuWidth,
                backgroundColor: 'var(--nx-surface, #0e131d)',
                boxShadow: `0 0 30px ${theme.accent || '#22d3ee'}15, 0 16px 36px rgba(0, 0, 0, 0.75)`,
              }}
              className="fixed rounded-xl border border-white/15 p-1.5 text-xs text-slate-200 backdrop-blur-xl animate-in fade-in zoom-in-95 duration-100 select-none shadow-2xl"
            >
              {/* Header */}
              <div className="flex items-center justify-between gap-2 px-2.5 py-1 mb-1 border-b border-white/[0.08]">
                <span className="font-semibold text-[10px] uppercase tracking-wider text-slate-400 truncate">
                  {isLocal ? 'Local Terminal' : host.label}
                </span>
                <span className="text-[9px] font-mono rounded px-1.5 py-0.5 bg-white/[0.06] text-slate-400 shrink-0">
                  PTY
                </span>
              </div>

              {/* Copy */}
              <button
                type="button"
                disabled={!hasSelection}
                title={!hasSelection && tuiMouseActive ? (isMac ? 'Hold ⌥+Drag to select text inside a TUI' : 'Hold Shift+Drag to select text inside a TUI') : undefined}
                onClick={async () => {
                  setContextMenu(null);
                  const sel = termRef.current?.getSelection();
                  if (sel && sel.trim().length > 0) {
                    try {
                      await bridge.writeClipboard(sel);
                      toast('Copied to clipboard');
                    } catch {
                      toast('Clipboard access denied');
                    }
                    bridge.addClipboardHistory(sel, `Terminal (${isLocal ? 'Local' : host.label})`).catch(() => {});
                    termRef.current?.clearSelection();
                  }
                  termRef.current?.focus();
                }}
                className={cn(
                  'flex items-center gap-2.5 w-full px-2.5 py-1.5 rounded-lg text-left text-xs font-medium transition cursor-pointer',
                  hasSelection
                    ? 'hover:bg-white/10 hover:text-white text-slate-200'
                    : 'opacity-40 cursor-not-allowed text-slate-400'
                )}
              >
                <Copy className="h-3.5 w-3.5 text-slate-400" />
                <span>Copy</span>
                <kbd className="ml-auto text-[10px] text-slate-500 font-mono">
                  {isMac ? '⌘C' : 'Ctrl+Shift+C'}
                </kbd>
              </button>
              {tuiMouseActive && !hasSelection && (
                <div className="px-2.5 pb-1 text-[10px] text-slate-500">
                  Tip: hold <span className="font-mono text-slate-400">{isMac ? '⌥' : 'Shift'}+Drag</span> to select in TUI
                </div>
              )}

              {/* Paste */}
              <button
                type="button"
                onClick={async () => {
                  setContextMenu(null);
                  try {
                    const text = await bridge.readClipboard();
                    if (text) {
                      handlePasteClipboard(text);
                      bridge.addClipboardHistory(text, 'System Clipboard').catch(() => {});
                    } else {
                      toast('Clipboard is empty');
                    }
                  } catch {
                    toast('Clipboard access denied');
                  }
                  termRef.current?.focus();
                }}
                className="flex items-center gap-2.5 w-full px-2.5 py-1.5 rounded-lg text-left text-xs font-medium text-slate-200 hover:bg-white/10 hover:text-white transition cursor-pointer"
              >
                <Clipboard className="h-3.5 w-3.5 text-slate-400" />
                <span>Paste</span>
                <kbd className="ml-auto text-[10px] text-slate-500 font-mono">
                  {isMac ? '⌘V' : 'Ctrl+Shift+V'}
                </kbd>
              </button>

              {/* Select All */}
              <button
                type="button"
                onClick={() => {
                  setContextMenu(null);
                  termRef.current?.selectAll();
                  termRef.current?.focus();
                }}
                className="flex items-center gap-2.5 w-full px-2.5 py-1.5 rounded-lg text-left text-xs font-medium text-slate-200 hover:bg-white/10 hover:text-white transition cursor-pointer"
              >
                <CheckSquare className="h-3.5 w-3.5 text-slate-400" />
                <span>Select All</span>
              </button>

              {/* Separator */}
              <div className="my-1 border-t border-white/[0.08]" />

              {/* Clear Buffer */}
              <button
                type="button"
                onClick={() => {
                  setContextMenu(null);
                  termRef.current?.clear();
                  termRef.current?.focus();
                }}
                className="flex items-center gap-2.5 w-full px-2.5 py-1.5 rounded-lg text-left text-xs font-medium text-slate-200 hover:bg-white/10 hover:text-white transition cursor-pointer"
              >
                <Eraser className="h-3.5 w-3.5 text-slate-400" />
                <span>Clear Buffer</span>
                <kbd className="ml-auto text-[10px] text-slate-500 font-mono">
                  {isMac ? '⌘K' : 'Ctrl+L'}
                </kbd>
              </button>

              {/* Split & Pop-Out Actions */}
              {(onSplitPane || onPopOut) && (
                <>
                  <div className="my-1 border-t border-white/[0.08]" />
                  {onSplitPane && (
                    <>
                      <button
                        type="button"
                        onClick={() => {
                          setContextMenu(null);
                          onSplitPane('right');
                        }}
                        className="flex items-center gap-2.5 w-full px-2.5 py-1.5 rounded-lg text-left text-xs font-medium text-slate-200 hover:bg-white/10 hover:text-white transition cursor-pointer"
                      >
                        <Columns2 className="h-3.5 w-3.5 text-slate-400" />
                        <span>Split Right</span>
                        <kbd className="ml-auto text-[10px] text-slate-500 font-mono">Ctrl+Shift+D</kbd>
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setContextMenu(null);
                          onSplitPane('down');
                        }}
                        className="flex items-center gap-2.5 w-full px-2.5 py-1.5 rounded-lg text-left text-xs font-medium text-slate-200 hover:bg-white/10 hover:text-white transition cursor-pointer"
                      >
                        <Rows2 className="h-3.5 w-3.5 text-slate-400" />
                        <span>Split Down</span>
                        <kbd className="ml-auto text-[10px] text-slate-500 font-mono">Ctrl+Shift+E</kbd>
                      </button>
                    </>
                  )}
                  {onPopOut && (
                    <button
                      type="button"
                      onClick={() => {
                        setContextMenu(null);
                        onPopOut();
                      }}
                      className="flex items-center gap-2.5 w-full px-2.5 py-1.5 rounded-lg text-left text-xs font-medium text-slate-200 hover:bg-white/10 hover:text-white transition cursor-pointer"
                    >
                      <ExternalLink className="h-3.5 w-3.5 text-slate-400" />
                      <span>Pop Out Pane</span>
                      <kbd className="ml-auto text-[10px] text-slate-500 font-mono">Ctrl+Shift+P</kbd>
                    </button>
                  )}
                </>
              )}
            </div>
          </div>
        );
      })()}
    </div>
  );
});

function Overlay({ children }: { children: React.ReactNode }) {
  return (
    <div
      onMouseDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
      className="absolute inset-0 z-50 flex flex-col items-center justify-center bg-black/80 p-6 backdrop-blur-md cursor-default select-none pointer-events-auto"
    >
      {children}
    </div>
  );
}
