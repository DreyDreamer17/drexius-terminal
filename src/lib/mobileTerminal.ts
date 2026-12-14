import { KittyGraphicsProcessor } from './kittyGraphics.ts';

export interface TerminalModifiers { ctrl: boolean; alt: boolean }

export interface MobileInputTracker {
  fullText: string;
  time: number;
}

/**
 * Deduplicates mobile soft-keyboard (IME) cumulative token re-emissions.
 *
 * On mobile keyboards (such as Samsung Keyboard and Gboard on Android), typing
 * numbers and punctuation emits individual single-character events (e.g. "7" then "7",
 * "5" then "6", or "5" then "-"), and then typing a following letter causes the IME
 * to bundle the preceding token characters together with the new letter into a
 * multi-character composition string (e.g. "77t", "56y", "5-t", or "4-p").
 *
 * Because terminal input is streamed immediately to the PTY as each key is pressed,
 * re-sending the preceding token characters duplicates them (e.g. "77" + "77t" = "777t",
 * "56" + "56y" = "5656y", "mt5-" + "5-t" = "mt5-5-t").
 *
 * Design invariants to prevent keystroke loss:
 * 1. Single-character inputs (`data.length === 1`) are NEVER dropped, regardless of
 *    typing speed (preserving fast repeated digits/flags like `5522`, `777`, `1000`, `ls -ll`).
 * 2. Control characters (`\t`, `\r`, `\n`, `\x1b`, etc.) and whitespace reset the
 *    tracked token buffer so shell completions (`Tab`) or line edits never corrupt
 *    subsequent input.
 * 3. Multi-character IME strings (`data.length > 1`) only strip a strict prefix
 *    (`overlapLen <= data.length - 1`) matching a suffix of `sentBuffer`, so a
 *    printable input event is never swallowed into an empty string.
 */
export function deduplicateMobileInput(
  data: string,
  tracker: MobileInputTracker,
  now: number = Date.now(),
): { toSend: string; updatedTracker: MobileInputTracker } {
  if (!data) {
    return { toSend: '', updatedTracker: tracker };
  }

  const sentBuffer = tracker.fullText;

  // Backspace slices the last character from the tracked token buffer
  if (data === '\x7f' || data === '\x08') {
    return {
      toSend: data,
      updatedTracker: { fullText: sentBuffer.slice(0, -1), time: now },
    };
  }

  // Control characters (Tab, Enter, ESC sequences, Ctrl combos) or single space
  // invalidate the token buffer and pass through untouched
  if (data === ' ' || /[\x00-\x1f\x7f]/.test(data)) {
    return {
      toSend: data,
      updatedTracker: { fullText: '', time: now },
    };
  }

  // Multi-character cumulative IME / token re-emission overlap detection:
  // Find the longest strict prefix of `data` (`1 <= len < data.length`) that matches
  // a suffix of `sentBuffer`
  // (e.g. sentBuffer="77" + data="77t" -> overlap="77" -> toSend="t";
  //  sentBuffer="56" + data="56y" -> overlap="56" -> toSend="y";
  //  sentBuffer="mt5-" + data="5-t" -> overlap="5-" -> toSend="t").
  let toSend = data;
  if (sentBuffer && data.length > 1) {
    const maxOverlap = Math.min(sentBuffer.length, data.length - 1);
    let overlapLen = 0;
    for (let len = maxOverlap; len >= 1; len--) {
      if (sentBuffer.endsWith(data.slice(0, len))) {
        overlapLen = len;
        break;
      }
    }
    if (overlapLen > 0) {
      toSend = data.slice(overlapLen);
    }
  }

  // Append newly sent characters to the current token buffer, resetting past any space
  let nextBuffer = sentBuffer + toSend;
  const lastSpaceIdx = nextBuffer.lastIndexOf(' ');
  if (lastSpaceIdx !== -1) {
    nextBuffer = nextBuffer.slice(lastSpaceIdx + 1);
  }

  return {
    toSend,
    updatedTracker: { fullText: nextBuffer, time: now },
  };
}

export function isTerminalModifierKey(data: string): boolean {
  return data.length === 1 || /^\x1b[\[O][ABCD]$/.test(data);
}

/** One-shot modifiers apply to a single key, never to a multi-character paste. */
export function modifiedTerminalInput(data: string, modifiers: TerminalModifiers): string {
  if (!isTerminalModifierKey(data)) return data;
  if (data.length > 1) {
    const code = 1 + (modifiers.alt ? 2 : 0) + (modifiers.ctrl ? 4 : 0);
    return code === 1 ? data : `\x1b[1;${code}${data[data.length - 1]}`;
  }
  let result = data;
  if (modifiers.ctrl) {
    const code = data.toUpperCase().charCodeAt(0);
    if (code >= 64 && code <= 95) result = String.fromCharCode(code & 31);
    else if (data === ' ') result = '\0';
    else if (data === '?') result = '\x7f';
  }
  return modifiers.alt ? `\x1b${result}` : result;
}

export type GhostSuggestionKeyAction =
  | 'accept'
  | 'accept-word'
  | 'dismiss-consume'
  | 'dismiss-passthrough'
  | 'passthrough';

/**
 * Decides how a desktop keyboard event interacts with an active inline ghost suggestion.
 * - Unmodified `ArrowRight` accepts the full suggestion.
 * - `Ctrl+ArrowRight` (without Alt/Meta/Shift) accepts the next word/path segment.
 * - `Tab` never accepts inline ghost suggestions so native shell Tab completion (such as
 *   `cd <Tab>` on remote Linux shells) always reaches the PTY and never steals terminal focus.
 */
export function resolveGhostSuggestionKeyAction(
  event: Pick<KeyboardEvent, 'key' | 'type' | 'ctrlKey' | 'altKey' | 'metaKey' | 'shiftKey'>,
  hasSuggestion: boolean,
): GhostSuggestionKeyAction {
  if (!hasSuggestion || event.type !== 'keydown') return 'passthrough';

  const hasModifier = event.ctrlKey || event.altKey || event.metaKey || event.shiftKey;

  if (event.key === 'ArrowRight') {
    if (!hasModifier) return 'accept';
    if (event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey) {
      return 'accept-word';
    }
    return 'dismiss-passthrough';
  }

  if (event.key === 'Escape' && !hasModifier) {
    return 'dismiss-consume';
  }

  if (
    event.key === 'Tab' ||
    event.key === 'ArrowUp' ||
    event.key === 'ArrowDown' ||
    event.key === 'ArrowLeft' ||
    event.key === 'Home' ||
    event.key === 'End'
  ) {
    return 'dismiss-passthrough';
  }

  return 'passthrough';
}

/**
 * Decides how a mobile accessory-bar key press interacts with an active inline ghost suggestion.
 * Only unmodified Right Arrow accepts; Tab and navigation keys dismiss the ghost and pass through to the shell.
 */
export function resolveGhostAccessoryAction(
  data: string,
  hasSuggestion: boolean,
  modifiers: TerminalModifiers,
): 'accept' | 'dismiss-passthrough' | 'passthrough' {
  if (!hasSuggestion) return 'passthrough';

  const isRightArrow = data === '\x1b[C' || data === '\x1bOC';
  if (isRightArrow && !modifiers.ctrl && !modifiers.alt) {
    return 'accept';
  }

  if (data === '\t' || data === '\x1b' || /^\x1b(\[|O)[ABCDHF]$/.test(data)) {
    return 'dismiss-passthrough';
  }

  return 'passthrough';
}

export type DropdownSuggestionKeyAction =
  | 'navigate-down'
  | 'navigate-up'
  | 'accept-execute'
  | 'accept-fill'
  | 'dismiss'
  | 'passthrough';

/**
 * Decides how a desktop keyboard event interacts with an open suggestion dropdown.
 * - Unmodified ↑/↓ (and Shift+Tab) navigate; selection starts unset (-1) until navigated.
 * - Enter accepts the selected command and executes it; Tab accepts into the line only.
 *   Without an explicit selection both pass through (Enter runs the typed line, Tab is
 *   native shell completion) so an untouched dropdown never hijacks either key.
 * - Unmodified Escape dismisses (consumed). Everything else passes through.
 */
export function resolveDropdownSuggestionKeyAction(
  event: Pick<KeyboardEvent, 'key' | 'type' | 'ctrlKey' | 'altKey' | 'metaKey' | 'shiftKey'>,
  state: { open: boolean; hasSelection: boolean },
): DropdownSuggestionKeyAction {
  if (!state.open || event.type !== 'keydown') return 'passthrough';

  const plain = !event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey;

  if (event.key === 'ArrowDown' && plain) return 'navigate-down';
  if (event.key === 'ArrowUp' && plain) return 'navigate-up';
  if (event.key === 'Tab' && event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey) {
    return 'navigate-up';
  }
  if (event.key === 'Enter' && plain) return state.hasSelection ? 'accept-execute' : 'passthrough';
  if (event.key === 'Tab' && plain) return state.hasSelection ? 'accept-fill' : 'passthrough';
  if (event.key === 'Escape' && plain) return 'dismiss';

  return 'passthrough';
}

/** Height of one suggestion dropdown row (`h-7` buttons in TerminalPane). */
export const SUGGESTION_DROPDOWN_ROW_HEIGHT_PX = 28;
/** Hard cap on the dropdown height (`maxHeight` in TerminalPane). */
export const SUGGESTION_DROPDOWN_MAX_HEIGHT_PX = 176;
/** Vertical gap kept between the cursor line and the dropdown box. */
export const SUGGESTION_DROPDOWN_GAP_PX = 2;
/** Non-row vertical chrome: `py-1` padding (4px × 2) + 1px top/bottom border. */
const SUGGESTION_DROPDOWN_CHROME_PX = 10;

export interface SuggestionDropdownPlacementInput {
  /** Cursor-line top, relative to the terminal container's top edge. */
  cursorY: number;
  cellHeight: number;
  /** Terminal container height in px (0 = not measured yet). */
  containerHeight: number;
  itemCount: number;
}

export interface SuggestionDropdownPlacement {
  top: number;
  maxHeight: number;
  flipped: boolean;
}

/**
 * Vertical placement for the desktop suggestion dropdown.
 *
 * Opens below the cursor line when the full list fits there. When it would be
 * clipped by the container's bottom edge (cursor on/near the last row), flips
 * above the cursor line instead. If neither side fits the whole list (very
 * short pane), it takes the roomier side and caps `maxHeight` to the space
 * actually available there, so the box is never cut off on either edge.
 */
export function computeSuggestionDropdownPlacement(
  input: SuggestionDropdownPlacementInput,
): SuggestionDropdownPlacement {
  const { cursorY, cellHeight, containerHeight, itemCount } = input;
  const belowTop = Math.round(cursorY + cellHeight + SUGGESTION_DROPDOWN_GAP_PX);
  const desiredHeight = Math.min(
    SUGGESTION_DROPDOWN_MAX_HEIGHT_PX,
    Math.max(0, itemCount) * SUGGESTION_DROPDOWN_ROW_HEIGHT_PX + SUGGESTION_DROPDOWN_CHROME_PX,
  );

  // Container not measured yet: keep the historical below-cursor placement.
  if (!(containerHeight > 0)) {
    return { top: belowTop, maxHeight: SUGGESTION_DROPDOWN_MAX_HEIGHT_PX, flipped: false };
  }

  const spaceBelow = containerHeight - belowTop;
  const spaceAbove = Math.round(cursorY - SUGGESTION_DROPDOWN_GAP_PX);

  if (spaceBelow >= desiredHeight) {
    return { top: belowTop, maxHeight: desiredHeight, flipped: false };
  }
  if (spaceAbove >= desiredHeight) {
    return { top: Math.max(0, spaceAbove - desiredHeight), maxHeight: desiredHeight, flipped: true };
  }
  if (spaceAbove > spaceBelow) {
    // Using every pixel above the cursor puts the box flush with the top edge.
    return { top: 0, maxHeight: Math.max(0, spaceAbove), flipped: true };
  }
  return { top: belowTop, maxHeight: Math.max(0, spaceBelow), flipped: false };
}

export const accessoryKeys = [
  ['ESC', '\x1b'], ['TAB', '\t'], ['↑', '\x1b[A'], ['↓', '\x1b[B'],
  ['←', '\x1b[D'], ['→', '\x1b[C'], ['|', '|'], ['/', '/'], ['~', '~'], ['-', '-'],
] as const;

export const scrollableAccessoryKeys = [
  ['esc', '\x1b'],
  ['tab', '\t'],
  ['^C', '\x03'],
  ['←', '\x1b[D'],
  ['↑', '\x1b[A'],
  ['↓', '\x1b[B'],
  ['→', '\x1b[C'],
  ['/', '/'],
  ['-', '-'],
  ['|', '|'],
  ['~', '~'],
  [':', ':'],
  ['\\', '\\'],
  ['`', '`'],
  ['_', '_'],
  ['$', '$'],
  ['^D', '\x04'],
  ['^Z', '\x1a'],
] as const;

export const keyPaletteGroups = [
  {
    title: 'tmux / screen shortcuts',
    keys: [
      { label: 'ctrl+b, %', data: '\x02%' },
      { label: 'ctrl+b, "', data: '\x02"' },
      { label: 'ctrl+b, o', data: '\x02o' },
      { label: 'ctrl+b, x', data: '\x02x' },
      { label: 'ctrl+b, c', data: '\x02c' },
      { label: 'ctrl+b, n', data: '\x02n' },
      { label: 'ctrl+b, [', data: '\x02[' },
      { label: 'ctrl+b, d', data: '\x02d' },
    ],
  },
  {
    title: 'Navigation & Editing',
    keys: [
      { label: 'home', data: '\x1b[H' },
      { label: 'end', data: '\x1b[F' },
      { label: 'pgUp', data: '\x1b[5~' },
      { label: 'pgDn', data: '\x1b[6~' },
      { label: 'ins', data: '\x1b[2~' },
      { label: 'del', data: '\x1b[3~' },
      { label: 'alt+.', data: '\x1b.' },
      { label: 'alt+⌫', data: '\x1b\x7f' },
      { label: 'alt+b', data: '\x1bb' },
      { label: 'alt+f', data: '\x1bf' },
      { label: 'alt+d', data: '\x1bd' },
      { label: 'ctrl+r', data: '\x12' },
    ],
  },
  {
    title: 'Function Keys',
    keys: [
      { label: 'F1', data: '\x1bOP' },
      { label: 'F2', data: '\x1bOQ' },
      { label: 'F3', data: '\x1bOR' },
      { label: 'F4', data: '\x1bOS' },
      { label: 'F5', data: '\x1b[15~' },
      { label: 'F6', data: '\x1b[17~' },
      { label: 'F7', data: '\x1b[18~' },
      { label: 'F8', data: '\x1b[19~' },
      { label: 'F9', data: '\x1b[20~' },
      { label: 'F10', data: '\x1b[21~' },
      { label: 'F11', data: '\x1b[23~' },
      { label: 'F12', data: '\x1b[24~' },
    ],
  },
  {
    title: 'Brackets & Symbols',
    keys: [
      { label: '{', data: '{' },
      { label: '}', data: '}' },
      { label: '[', data: '[' },
      { label: ']', data: ']' },
      { label: '(', data: '(' },
      { label: ')', data: ')' },
      { label: '<', data: '<' },
      { label: '>', data: '>' },
      { label: '"', data: '"' },
      { label: "'", data: "'" },
      { label: ';', data: ';' },
      { label: ':', data: ':' },
      { label: '?', data: '?' },
      { label: '&', data: '&' },
      { label: '*', data: '*' },
      { label: '+', data: '+' },
      { label: '=', data: '=' },
      { label: '#', data: '#' },
      { label: '@', data: '@' },
      { label: '%', data: '%' },
      { label: '^', data: '^' },
      { label: '!', data: '!' },
    ],
  },
];

/** Terminal font-size bounds shared by the desktop stepper and the phone pinch gesture. */
export const TERMINAL_FONT_MIN = 4;
export const TERMINAL_FONT_MAX = 22;

/** Coerce an arbitrary font-size value into the supported whole-pixel range. */
export function clampTerminalFontSize(size: number): number {
  if (!Number.isFinite(size)) return TERMINAL_FONT_MIN;
  return Math.min(TERMINAL_FONT_MAX, Math.max(TERMINAL_FONT_MIN, Math.round(size)));
}

// ─────────────────────────────────────────────────────────────────────────────
// Mobile Selection Handle Layout (Edge Clamping & Flipping)
// ─────────────────────────────────────────────────────────────────────────────

export const SELECTION_HANDLE_SIZE = 44;
export const SELECTION_KNOB_SIZE = 16;
export const SELECTION_KNOB_OFFSET = 4;

export interface SelectionHandleLayout {
  /** Left/top of the 44x44 touch hit-box in host coordinates (clamped fully inside the terminal container). */
  boxLeft: number;
  boxTop: number;
  /** Left/top of the 16x16 visual teardrop inside the 44x44 hit-box. */
  knobLeft: number;
  knobTop: number;
  /** True when the teardrop flipped horizontally inward so it is not clipped at the left/right screen edge. */
  flippedX: boolean;
  /** True when the handle flipped above the selected row so it is not clipped at the bottom edge. */
  flippedY: boolean;
  /** Original selection boundary coordinates (used for centering the floating action bubble). */
  anchorX: number;
  anchorY: number;
  /** Center of the visible 16x16 knob in host coordinates (used for nearest-handle disambiguation). */
  knobCenterX: number;
  knobCenterY: number;
  /** CSS border-radius pointing the teardrop tip at the selection corner. */
  borderRadius: string;
}

/**
 * Computes the on-screen hit-box and visual teardrop geometry for a mobile selection
 * handle (`start` or `end`) so the full 44x44px touch target and 16x16px knob stay
 * completely inside `[0, hostWidth] x [0, hostHeight]` — never clipped or stuck at
 * column 0, column `cols - 1`, or the bottom row.
 */
export function computeSelectionHandleLayout(params: {
  which: 'start' | 'end';
  anchorX: number;
  rowTop: number;
  rowBottom: number;
  hostWidth: number;
  hostHeight: number;
}): SelectionHandleLayout {
  const { which, anchorX, rowTop, rowBottom, hostWidth, hostHeight } = params;
  const maxBoxLeft = Math.max(0, hostWidth - SELECTION_HANDLE_SIZE);
  const maxKnobLeft = SELECTION_HANDLE_SIZE - SELECTION_KNOB_SIZE;

  const flippedX =
    which === 'start'
      ? anchorX < SELECTION_KNOB_SIZE
      : anchorX > hostWidth - SELECTION_KNOB_SIZE;

  const idealBoxLeft =
    which === 'start'
      ? (flippedX ? anchorX : anchorX - SELECTION_HANDLE_SIZE)
      : (flippedX ? anchorX - SELECTION_HANDLE_SIZE : anchorX);
  const boxLeft = Math.max(0, Math.min(maxBoxLeft, idealBoxLeft));

  const idealKnobLeft =
    (which === 'start' && !flippedX) || (which === 'end' && flippedX)
      ? anchorX - SELECTION_KNOB_SIZE - boxLeft
      : anchorX - boxLeft;
  const knobLeft = Math.max(0, Math.min(maxKnobLeft, idealKnobLeft));

  const maxBoxTop = Math.max(0, hostHeight - SELECTION_HANDLE_SIZE);
  const maxKnobTop = SELECTION_HANDLE_SIZE - SELECTION_KNOB_SIZE;
  const flippedY = rowBottom + SELECTION_KNOB_SIZE > hostHeight && rowTop >= SELECTION_KNOB_SIZE;

  let boxTop: number;
  let knobTop: number;
  if (!flippedY) {
    boxTop = Math.max(0, Math.min(maxBoxTop, rowBottom - SELECTION_KNOB_OFFSET));
    knobTop = Math.max(0, Math.min(maxKnobTop, rowBottom - boxTop));
  } else {
    boxTop = Math.max(0, Math.min(maxBoxTop, rowTop - SELECTION_HANDLE_SIZE + SELECTION_KNOB_OFFSET));
    knobTop = Math.max(0, Math.min(maxKnobTop, rowTop - SELECTION_KNOB_SIZE - boxTop));
  }

  const pointsRight = (which === 'start' && !flippedX) || (which === 'end' && flippedX);
  const borderRadius = flippedY
    ? (pointsRight ? '50% 50% 0 50%' : '50% 50% 50% 0')
    : (pointsRight ? '50% 0 50% 50%' : '0 50% 50% 50%');

  return {
    boxLeft,
    boxTop,
    knobLeft,
    knobTop,
    flippedX,
    flippedY,
    anchorX,
    anchorY: rowBottom,
    knobCenterX: boxLeft + knobLeft + SELECTION_KNOB_SIZE / 2,
    knobCenterY: boxTop + knobTop + SELECTION_KNOB_SIZE / 2,
    borderRadius,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Mobile Touch Scroll Physics (Smooth Frame-Paced TUI Wheel + Inertia)
// ─────────────────────────────────────────────────────────────────────────────

/** Mouse-tracking TUIs typically scroll 3–5 lines per wheel event; scaling each tick
 *  to ~2.2 terminal rows keeps dragging responsive without 3–5x jumpy amplification. */
export const TUI_WHEEL_ROW_MULTIPLIER = 2.2;
export const TUI_WHEEL_MIN_STEP_PX = 32;
/** Minimum gap between emitted TUI wheel ticks (~45 ticks/sec max) so SSH/TUIs render
 *  smooth intermediate frames instead of bursting 5 wheel ticks into one big jump. */
export const TUI_WHEEL_MIN_INTERVAL_MS = 22;
/** Cap queued fractional TUI wheel ticks so fast flicks stay responsive without trailing lag. */
export const TUI_WHEEL_MAX_BACKLOG = 3.5;
/** Non-mouse alternate buffers (less, man) emit Up/Down arrow keys; slightly calmer than 1:1. */
export const ALT_KEY_ROW_MULTIPLIER = 1.4;
/** Decaying inertia time constants (shorter & crisper in TUIs to prevent overshoot). */
export const NORMAL_INERTIA_TAU_MS = 180;
export const TUI_INERTIA_TAU_MS = 115;
/** Maximum launch velocity (px/ms) for inertia coasting. */
export const NORMAL_MAX_COAST_VELOCITY = 4.0;
export const TUI_MAX_COAST_VELOCITY = 1.8;
/** Minimum finger velocity (px/ms) required to start coasting after lift. */
export const NORMAL_COAST_MIN_VELOCITY = 0.08;
export const TUI_COAST_MIN_VELOCITY = 0.22;

/** Returns CSS pixels of vertical finger drag required to emit one TUI mouse-wheel tick. */
export function computeTuiWheelStepPx(rowHeightPx: number): number {
  const safeRow = Number.isFinite(rowHeightPx) && rowHeightPx > 0 ? rowHeightPx : 16;
  return Math.max(TUI_WHEEL_MIN_STEP_PX, safeRow * TUI_WHEEL_ROW_MULTIPLIER);
}

/**
 * Exponentially smooths touch scroll velocity (px/ms) to prevent noisy single-frame
 * touch-release jitter spikes from launching wild inertia bursts, while resetting
 * immediately on direction reversal.
 */
export function smoothTouchVelocity(
  prevVelocity: number,
  deltaPx: number,
  dtMs: number,
): number {
  if (!Number.isFinite(deltaPx) || deltaPx === 0) return prevVelocity;
  const clampedDt = Math.max(8, Number.isFinite(dtMs) ? dtMs : 16);
  const instant = deltaPx / clampedDt;
  if (prevVelocity === 0 || (prevVelocity > 0) !== (instant > 0)) {
    return instant * 0.7;
  }
  return prevVelocity * 0.6 + instant * 0.4;
}

/** Clamps queued TUI wheel backlog while preserving direction and resetting on reversal. */
export function accumulateTuiWheelRemainder(
  prevRemainder: number,
  deltaPx: number,
  stepPx: number,
): number {
  if (!Number.isFinite(deltaPx) || deltaPx === 0 || !Number.isFinite(stepPx) || stepPx <= 0) {
    return prevRemainder;
  }
  const base = prevRemainder !== 0 && (prevRemainder > 0) !== (deltaPx > 0) ? 0 : prevRemainder;
  const next = base + deltaPx / stepPx;
  return Math.max(-TUI_WHEEL_MAX_BACKLOG, Math.min(TUI_WHEEL_MAX_BACKLOG, next));
}

/** Returns clamped initial coast velocity if the swipe exceeds the release deadband, else 0. */
export function resolveTouchCoastVelocity(
  velocity: number,
  isTui: boolean,
  idleMsSinceLastMove: number,
): number {
  if (!Number.isFinite(velocity) || idleMsSinceLastMove > 80) return 0;
  const minVel = isTui ? TUI_COAST_MIN_VELOCITY : NORMAL_COAST_MIN_VELOCITY;
  if (Math.abs(velocity) < minVel) return 0;
  const maxVel = isTui ? TUI_MAX_COAST_VELOCITY : NORMAL_MAX_COAST_VELOCITY;
  return Math.max(-maxVel, Math.min(maxVel, velocity));
}

/** Applies exponential decay over `dtMs` for one coast frame. */
export function decayTouchVelocity(velocity: number, dtMs: number, isTui: boolean): number {
  const tau = isTui ? TUI_INERTIA_TAU_MS : NORMAL_INERTIA_TAU_MS;
  return velocity * Math.exp(-Math.max(0, dtMs) / tau);
}

// ─────────────────────────────────────────────────────────────────────────────
// Mobile TUI-Aware Word Selection Bounds
// ─────────────────────────────────────────────────────────────────────────────

const NON_WORD_CELL_RE = /^[\s│┃─━┌┐└┘╭╮╰╯├┤┬┴┼║═╔╗╚╝╠╣╦╩╬▏▎▍▌▋▊▉█░▒▓]+$/;

/**
 * Finds the `[left, right]` inclusive column range for a long-press at `col`.
 *
 * - Excludes whitespace and TUI box-drawing/border glyphs so selecting text next
 *   to a TUI panel border never grabs the frame.
 * - Forgives a 1-column thumb miss onto an adjacent separator cell by snapping to
 *   the neighboring word, while genuine blank space (>= 2 cells from any word)
 *   still returns `null` so the Paste / Select All menu opens.
 */
export function findSelectionWordBounds(
  getCellChars: (col: number) => string,
  cols: number,
  col: number,
  getCellWidth?: (col: number) => number,
): { left: number; right: number } | null {
  if (cols <= 0) return null;
  const clamped = Math.max(0, Math.min(cols - 1, col));

  const isWordCell = (c: number): boolean => {
    if (c < 0 || c >= cols) return false;
    const ch = getCellChars(c);
    if (!ch) {
      // Only the trailing half of a wide CJK / emoji glyph (width === 0) continues a word;
      // unwritten empty cells after the last char on a line also return "" but have width === 1.
      if (c > 0 && getCellWidth?.(c) === 0) {
        const prev = getCellChars(c - 1);
        return prev.length > 0 && !NON_WORD_CELL_RE.test(prev);
      }
      return false;
    }
    return !NON_WORD_CELL_RE.test(ch);
  };

  let seed = clamped;
  if (!isWordCell(seed)) {
    if (isWordCell(clamped - 1)) {
      seed = clamped - 1;
    } else if (isWordCell(clamped + 1)) {
      seed = clamped + 1;
    } else {
      return null;
    }
  }

  let left = seed;
  let right = seed;
  while (left > 0 && isWordCell(left - 1)) left--;
  while (right < cols - 1 && isWordCell(right + 1)) right++;
  return { left, right };
}

// ─────────────────────────────────────────────────────────────────────────────
// Smart Wrapped Line Progress Bar Rewind
// ─────────────────────────────────────────────────────────────────────────────

export interface TerminalLike {
  cols?: number;
  write(data: string | Uint8Array, callback?: () => void): void;
  buffer: {
    active: {
      type: string;
      cursorX: number;
      cursorY: number;
      baseY: number;
      length: number;
      getLine(y: number): {
        isWrapped: boolean;
        translateToString?(trimRight?: boolean, startColumn?: number, endColumn?: number): string;
      } | undefined;
    };
    normal?: {
      cursorX: number;
      cursorY: number;
    };
  };
}

/**
 * Undo the input/render modes a full-screen TUI (neovim, claude, htop, less, tmux…) leaves enabled
 * when its session dies without sending teardown sequences. Without this, xterm.js keeps reporting
 * mouse moves, focus changes, and app-mode cursor keys into the *next* shell, which echoes them as
 * junk such as `65;133;35M` or `^[[I`.
 *
 * NOTE: Alternate-screen exit (`\x1b[?1049l` / `\x1b[?1047l`) is intentionally omitted here and
 * emitted conditionally by `SmartTerminalWriter.resetModes()` only while the alternate buffer is
 * active: in xterm.js, sending `\x1b[?1049l` while already in the normal buffer unconditionally
 * invokes `restoreCursor()`, jumping the cursor to `savedY` (row 0 after `DECSTR`) and overwriting
 * prior viewport output. Scrollback is preserved (no RIS `\x1bc`).
 */
export const TERMINAL_MODE_RESET =
  '\x1b[?9l\x1b[?1000l\x1b[?1001l\x1b[?1002l\x1b[?1003l' + // mouse tracking protocols
  '\x1b[?1005l\x1b[?1006l\x1b[?1007l\x1b[?1015l\x1b[?1016l' + // mouse coordinate encodings & alt-scroll
  '\x1b[?1004l' + // focus in/out reporting
  '\x1b[?2004l' + // bracketed paste
  '\x1b[?2026l' + // synchronized output (also flushes held row refresh)
  '\x1b[<99u\x1b[=0u' + // kitty keyboard protocol stack pop + flags reset (ignored if unsupported)
  '\x1b[>4;0m\x1b[>4m' + // xterm modifyOtherKeys off (ignored if unsupported)
  '\x1b]8;;\x07' + // close any unterminated OSC 8 hyperlink
  '\x1b[!p' + // DECSTR: cursor/keypad modes, SGR, charsets, scroll region, wraparound, origin, insert
  '\x1b[?25h' + // show cursor
  '\x1b[0 q'; // reset DECSCUSR cursor shape override to user default

/**
 * Strips ANSI escape sequences from a string to measure its printable character width.
 */
function visibleLength(text: string): number {
  const clean = text.replace(/\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\].*?(?:\x07|\x1b\\)|[A-Za-z0-9=<>])/g, '');
  let len = 0;
  for (const _ch of clean) len++;
  return len;
}

/**
 * Strips ANSI escape sequences and OSC escape sequences from a string.
 */
export function stripAnsi(text: string): string {
  if (!text) return '';
  return text
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b(?:\[[0-9;?]*[ -/]*[@-~]|[\(\)][A-Za-z0-9]|M|7|8|[A-Za-z0-9=<>])/g, '');
}

/**
 * Replaces trailing padding spaces on standalone-`\r` progress lines with `\x1b[K`
 * (Erase in Line) so CLI tools that pad lines to 70-80 columns with spaces do not
 * needlessly wrap onto a blank second row on narrow mobile screens.
 */
function replaceTrailingSpacesWithEraseLine(part: string): string {
  if (!part || isCursorNavigationAfterCr(part) || isShellPromptLine(part)) return part;
  if (!part.includes('\n')) {
    if (/^[ ]+$/.test(part)) return '\x1b[K';
    return part.replace(/(?<=\S)[ ]{2,}$/, '\x1b[K');
  }
  return part.replace(/^([^\r\n]*?\S)[ ]{2,}(\r?\n)/, '$1\x1b[K$2');
}

/**
 * Detects whether the root row of a wrapped logical line is an interactive
 * shell prompt (e.g. `user@host:~$ `, `[user@host ~]$ `, `❯ `, `> `).
 * Wrapped commands being edited at a shell prompt must never be rewound/cleared
 * as if they were CLI progress bars.
 */
export function isShellPromptLine(text: string): boolean {
  if (!text) return false;
  const clean = stripAnsi(text).trimStart();
  if (!clean) return false;
  // 1. user@host:path[$#%>] (standard Linux, macOS, bash, zsh)
  if (/^(?:\([^)]+\)\s*)?[a-zA-Z0-9_.\-]+@[a-zA-Z0-9_.\-]+[^$#%>]*[$#%>](?:\s|$)/.test(clean)) return true;
  // 2. Bracketed prompt: [user@host path]$ or (venv) [user@host path]#
  if (/^(?:\([^)]+\)\s*)?\[[^\]]+\]\s*[$#%>](?:\s|$)/.test(clean)) return true;
  // 3. Shell name or path prompt: bash-5.2$, sh-5.1#, ~/dir $, /etc #
  if (/^(?:\([^)]+\)\s*)?(?:(?:ba|z|da|k|c|tc|fi)?sh(?:-[0-9.]+)?|~|\/[a-zA-Z0-9_.\-/]*)[^$#%\r\n]{0,60}[$#%](?:\s|$)/.test(clean)) return true;
  // 4. PowerShell / Windows cmd prompt: PS C:\Users> or C:\Users>
  if (/^(?:PS\s+)?[A-Za-z]:\\[^>]*>\s*/.test(clean)) return true;
  // 5. Multi-line box-drawing prompt (Kali, Arch, Starship): ┌── / └─❯
  if (/^[┌└╭╰─│]/.test(clean)) return true;
  // 6. Modern prompt glyphs: ❯, ➜, λ, »
  if (/^.{0,64}[❯➜λ»](?:\s|$)/.test(clean)) return true;
  // 7. Bare prompt or secondary continuation prompt (PS2): "$ ", "# ", "% ", "> "
  if (/^[$#%>]\s/.test(clean)) return true;
  // 8. General prompt ending with prompt sigil and whitespace (excluding percentages like 89%)
  if (!/\d+%/.test(clean) && /(?:^|[\s)\]:~])[$#%>]\s+$/.test(clean)) return true;
  return false;
}

/**
 * Detects whether text immediately following a standalone `\r` begins with an
 * ANSI/VT100 cursor-positioning sequence (as emitted by GNU Readline when
 * moving across wrapped command lines) rather than a line-overwrite progress update.
 */
export function isCursorNavigationAfterCr(afterCr: string): boolean {
  if (!afterCr) return false;
  return /^\x1b(?:\[\d*(?:;\d+)*[ABCDEFGHfsu]|M|7|8)/.test(afterCr);
}

/**
 * Counts how many rows above the cursor are wrapped continuation lines.
 * Returns 0 if the cursor is on the first row of a logical line, if the terminal
 * is in alternate screen buffer (e.g. htop, vim), or if the wrapped block starts
 * with an interactive shell prompt.
 */
export function getWrappedRowsAbove(term: TerminalLike): number {
  try {
    const buf = term.buffer.active;
    if (buf.type !== 'normal') return 0;
    let count = 0;
    let lineIdx = buf.baseY + buf.cursorY;
    while (lineIdx > 0 && lineIdx < buf.length) {
      const line = buf.getLine(lineIdx);
      if (!line || !line.isWrapped) break;
      count++;
      lineIdx--;
    }
    if (count > 0) {
      const rootLine = buf.getLine(lineIdx);
      const rootText = rootLine?.translateToString?.(true) ?? '';
      if (isShellPromptLine(rootText)) return 0;
    }
    return count;
  } catch {
    return 0;
  }
}

/**
 * Streams terminal output while rewriting standalone Carriage Returns (`\r` without `\n`)
 * so that CLI progress bars (speedtest, curl, wget, npm, pip, docker) that wrap on narrow
 * mobile screens update in place instead of duplicating and scrolling down the terminal,
 * while never interfering with interactive shell command editing, pasting, or arrow navigation.
 */
export class SmartTerminalWriter {
  private term: TerminalLike;
  public kittyProcessor = new KittyGraphicsProcessor();
  private pendingCr = false;
  private decoder: TextDecoder | null = null;
  private alternateScreen = false;
  private alternateSavedCursor = false;
  private cursorSavedInNormal = false;
  private pendingAltExit = false;
  private modeSequenceTail = '';
  private editingPrompt = false;
  private suppressRewindUntil = 0;
  private inFlightWrappedRows: number | null = null;
  private inFlightCol = 0;
  private writeSeq = 0;

  constructor(term: TerminalLike) {
    this.term = term;
  }

  /**
   * Notifies the writer of user input so interactive prompt editing (typing,
   * pasting, arrow-key cursor movement, backspace) never triggers progress-bar
   * line rewinding, while submitting a command with Enter re-enables it.
   */
  notifyUserInput(data: string, isPaste = false) {
    if (!data) return;
    if (isPaste || data.startsWith('\x1b[200~')) {
      this.editingPrompt = true;
      this.suppressRewindUntil = Date.now() + 800;
      this._flushPlainCr();
      return;
    }
    if (data === '\x03' || data === '\x04' || data === '\x1a') {
      this.editingPrompt = true;
      this.suppressRewindUntil = Date.now() + 400;
      this._flushPlainCr();
      return;
    }
    if (data.endsWith('\r') || data.endsWith('\n')) {
      this.editingPrompt = false;
      this.suppressRewindUntil = 0;
      return;
    }
    this.editingPrompt = true;
    this.suppressRewindUntil = Date.now() + 800;
    this._flushPlainCr();
  }

  private _flushPlainCr() {
    if (this.pendingCr) {
      this.pendingCr = false;
      this.term.write('\r');
    }
  }

  /**
   * Track DEC alternate-screen mode switches before xterm parses the chunk. PTY reads
   * are arbitrary byte slices, so keep a short tail to recognize a CSI sequence split
   * across two writes. Rewriting carriage returns inside a full-screen TUI changes its
   * cursor semantics and can leave visual artifacts behind.
   */
  private updateAlternateScreenMode(chunk: string): boolean {
    const combined = this.modeSequenceTail + chunk;
    const modeChanges = /\x1b(?:\[\?([0-9;]+)([hl])|(7)|(\[s)|(\[!p))/g;
    let match: RegExpExecArray | null;
    let sawAlternateSwitch = false;
    while ((match = modeChanges.exec(combined)) !== null) {
      if (match[3] || match[4]) {
        if (!this.alternateScreen) this.cursorSavedInNormal = true;
        continue;
      }
      if (match[5]) {
        this.cursorSavedInNormal = false;
        continue;
      }
      const enabling = match[2] === 'h';
      const modes = match[1].split(';').map(Number);
      for (const mode of modes) {
        if (mode === 1048 && enabling && !this.alternateScreen) {
          this.cursorSavedInNormal = true;
        } else if (mode === 47 || mode === 1047 || mode === 1049) {
          sawAlternateSwitch = true;
          if (enabling) {
            if (!this.alternateScreen) {
              this.alternateSavedCursor = mode === 1049 || this.cursorSavedInNormal;
            }
            this.alternateScreen = true;
            this.pendingAltExit = false;
          } else {
            this.alternateScreen = false;
            this.alternateSavedCursor = false;
            this.pendingAltExit = false;
          }
        }
      }
    }
    // Retain only an unfinished escape / private-mode CSI prefix, not completed commands;
    // otherwise a recent enter/exit sequence would be replayed as a fresh switch
    // on every following PTY chunk while it remained in the rolling tail.
    this.modeSequenceTail = combined.match(/\x1b(?:\[\?[0-9;]*|\[!?|)$/)?.[0].slice(-64) ?? '';
    return sawAlternateSwitch;
  }

  write(data: string | Uint8Array) {
    // Keep incomplete UTF-8 sequences between PTY reads. SSH/local-PTY reads do not
    // align to character boundaries; decoding each byte chunk independently silently
    // replaces split Unicode TUI glyphs (Braille, box drawing, emoji) with U+FFFD.
    let chunk = typeof data === 'string' ? data : (this.decoder ??= new TextDecoder()).decode(data, { stream: true });
    if (!chunk) return;

    // Filter and convert Kitty graphics protocol escape codes before terminal processing
    chunk = this.kittyProcessor.feed(chunk);
    if (!chunk) return;

    if (this.pendingCr) {
      this.pendingCr = false;
      chunk = '\r' + chunk;
    }

    const switchedAlternateScreen = this.updateAlternateScreenMode(chunk);
    const activeBufferIsAlternate = !this.pendingAltExit && this.term.buffer.active.type === 'alternate';
    if (this.alternateScreen || activeBufferIsAlternate || switchedAlternateScreen) {
      // This writer's wrapped-progress-bar workaround is only safe in the normal
      // scrollback buffer. Full-screen TUIs own cursor addressing and CR behavior.
      this.inFlightWrappedRows = null;
      this.inFlightCol = 0;
      this.term.write(chunk);
      return;
    }

    if (this.editingPrompt || Date.now() < this.suppressRewindUntil) {
      this.term.write(chunk);
      return;
    }

    // Replace trailing padding spaces (>= 2 spaces) on non-prompt lines immediately before a standalone \r with \x1b[K
    if (chunk.includes('\r') && !isShellPromptLine(chunk)) {
      chunk = chunk.replace(/(?<=\S)[ ]{2,}(?=\r(?!\n))/g, '\x1b[K');
    }

    while (chunk.endsWith('\r')) {
      this.pendingCr = true;
      chunk = chunk.slice(0, -1);
    }
    if (!chunk) return;

    if (!chunk.includes('\r')) {
      this._writeTracked(chunk, false);
      if (this.term.write.length < 2) this.inFlightWrappedRows = null;
      return;
    }

    const parts = chunk.split(/\r(?!\n)/);
    for (let i = 0; i < parts.length; i++) {
      let part = parts[i];
      if (i > 0) {
        // Collapse consecutive standalone CRs (`\r\r`) so we only rewind once
        if (part.length === 0 && i < parts.length - 1) continue;
        this._emitStandaloneCR(part);
        part = replaceTrailingSpacesWithEraseLine(part);
      }
      if (part.length > 0) {
        this._writeTracked(part, i > 0);
      }
    }
    if (this.term.write.length < 2) {
      this.inFlightWrappedRows = null;
    }
  }

  private _writeTracked(part: string, afterStandaloneCr: boolean) {
    const cols = this.term.cols ?? 0;
    if (cols > 0) {
      if (part.includes('\n')) {
        const afterLastNewline = part.slice(part.lastIndexOf('\n') + 1);
        this.inFlightCol = visibleLength(afterLastNewline);
        this.inFlightWrappedRows = this.inFlightCol > cols ? Math.floor((this.inFlightCol - 1) / cols) : 0;
      } else if (afterStandaloneCr) {
        this.inFlightCol = visibleLength(part);
        this.inFlightWrappedRows = this.inFlightCol > cols ? Math.floor((this.inFlightCol - 1) / cols) : 0;
      } else if (this.inFlightWrappedRows !== null) {
        this.inFlightCol += visibleLength(part);
        this.inFlightWrappedRows = this.inFlightCol > cols ? Math.floor((this.inFlightCol - 1) / cols) : 0;
      }
    }

    if (this.term.write.length >= 2) {
      const seq = ++this.writeSeq;
      this.term.write(part, () => {
        if (this.writeSeq === seq) {
          this.inFlightWrappedRows = null;
        }
      });
    } else {
      this.term.write(part);
    }
  }

  private _emitStandaloneCR(nextText = '') {
    if (isCursorNavigationAfterCr(nextText) || isShellPromptLine(nextText)) {
      this.term.write('\r');
      return;
    }
    const wrapped = this.inFlightWrappedRows !== null
      ? this.inFlightWrappedRows
      : getWrappedRowsAbove(this.term);
    this.inFlightWrappedRows = 0;
    this.inFlightCol = 0;
    if (wrapped > 0) {
      if (this.term.write.length >= 2) {
        const seq = ++this.writeSeq;
        this.term.write(`\x1b[${wrapped}A\r\x1b[J`, () => {
          if (this.writeSeq === seq) {
            this.inFlightWrappedRows = null;
          }
        });
      } else {
        this.term.write(`\x1b[${wrapped}A\r\x1b[J`);
      }
    } else {
      this.term.write('\r');
    }
  }

  flush() {
    if (this.pendingCr) {
      this.pendingCr = false;
      this._emitStandaloneCR();
    }
  }

  /**
   * Resets stale TUI modes (mouse tracking, focus reporting, bracketed paste, synchronized
   * output, keyboard protocols, charsets, SGR, scroll margins, alternate screen) and discards
   * any incomplete mid-stream UTF-8 / Kitty APC / escape state left behind by a dropped link.
   *
   * Idempotent across repeated calls (e.g. disconnect followed by reconnect): `\x1b[?1049l` is
   * emitted only when actually leaving the alternate screen so normal-buffer cursor coordinates
   * and scrollback history are never overwritten.
   */
  resetModes() {
    const wasAltTracked = this.alternateScreen;
    const hadSavedCursor = this.alternateSavedCursor;
    const alreadyExitingAlt = this.pendingAltExit;

    // Discard incomplete stream state from the dead session rather than calling `flush()`,
    // which would treat a split `\r\n` at EOF as a standalone progress-bar CR and `\x1b[J`
    // erase wrapped lines above the cursor.
    this.pendingCr = false;
    this.inFlightWrappedRows = null;
    this.inFlightCol = 0;
    this.editingPrompt = false;
    this.suppressRewindUntil = 0;
    this.alternateScreen = false;
    this.alternateSavedCursor = false;
    this.cursorSavedInNormal = false;
    this.modeSequenceTail = '';
    this.decoder = null;
    this.kittyProcessor.reset();

    const bufIsAlt = !alreadyExitingAlt && this.term.buffer.active.type === 'alternate';
    const shouldExitAlt = wasAltTracked || bufIsAlt;
    let altExit = '';
    if (shouldExitAlt) {
      if (hadSavedCursor || !wasAltTracked) {
        altExit = '\x1b[?1049l';
      } else if (this.term.buffer.active.type === 'alternate' && this.term.buffer.normal) {
        const nx = Math.max(0, this.term.buffer.normal.cursorX) + 1;
        const ny = Math.max(0, this.term.buffer.normal.cursorY) + 1;
        altExit = `\x1b[?6l\x1b[${ny};${nx}H\x1b[?1047l\x1b[?47l`;
      } else {
        altExit = '\x1b[?1047l\x1b[?47l';
      }
    }

    // Prefix `\x18` (CAN) so xterm's VT500 parser aborts any half-transmitted CSI, OSC,
    // DCS/SIXEL, or APC sequence from the dead stream before parsing the mode resets.
    const payload = '\x18' + altExit + TERMINAL_MODE_RESET;
    if (shouldExitAlt && this.term.write.length >= 2) {
      this.pendingAltExit = true;
      this.term.write(payload, () => {
        if (!this.alternateScreen) {
          this.pendingAltExit = false;
        }
      });
    } else {
      this.pendingAltExit = false;
      this.term.write(payload);
    }
  }

  dispose() {
    this.pendingCr = false;
    this.inFlightWrappedRows = null;
    this.inFlightCol = 0;
    this.editingPrompt = false;
    this.suppressRewindUntil = 0;
    this.alternateScreen = false;
    this.alternateSavedCursor = false;
    this.cursorSavedInNormal = false;
    this.pendingAltExit = false;
    this.modeSequenceTail = '';
    this.decoder = null;
    this.kittyProcessor.reset();
  }
}
