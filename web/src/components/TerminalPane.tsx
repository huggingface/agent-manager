import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import { Terminal, type ITheme } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { ClipboardAddon, Base64 } from '@xterm/addon-clipboard';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { FileLinkScope, useFilePreview } from './FileLinkContent';
import { installTerminalFileLinks, terminalLinkHandler, openTerminalLink } from '../lib/terminalFileLinks';
import '@xterm/xterm/css/xterm.css';
import { touchDebug, installTouchDebug } from '../lib/touchDebug';
import { PROGRAM_COPY_MS, clipboardPreview, clipboardSize } from '../lib/programCopy';
import { isMacPlatform, terminalKeyAction } from '../lib/terminalKeys';
import type { Cli, Session } from '../types';
import { STATE_LABEL, isRemote } from '../types';
import StateLogo from './StateLogo';
import { deliveryMark, deliveryTitle } from '../lib/rowMark';
import TraceInfo from './TraceInfo';
import DeprecatedNotice, { deprecationNote } from './DeprecatedNotice';
import ConversationView, { prewarmConversation } from './conversation/ConversationView';
import type { ConversationSeen } from './conversation/ConversationView';
import { isPassive } from '../types';
import type { PaneMode } from '../lib/paneMode';
import { groupLabel, sessionTitle } from '../lib/sessionTitle';
import { LOCKED_CLOSE_CODE, announceLock, parseCloseReason } from '../lib/lockStatus';
import { BackGlyph, BoardGlyph, CloseGlyph, RefreshGlyph , SearchGlyph, StopGlyph } from './icons';
import * as api from '../api';
import { terminalRetryDelay } from '../terminalRetry';
import { serverReach } from '../lib/serverReach';
import { captureTerminalAnchor, restoreTerminalAnchor, type TerminalScrollAnchor } from '../lib/terminalScrollAnchor';
import type { Attachment } from '../api';
import {
  attachmentFileError, filesFromClipboardItems, filesFromTransfer,
  transferMayContainFile,
} from '../lib/attachments';

export const THEMES: Record<'light' | 'dark', ITheme> = {
  dark: {
    background: '#0e1217', foreground: '#c6d0d8',
    cursor: '#43c98a', cursorAccent: '#0e1217',
    selectionBackground: '#2bb3bd44',
    // ANSI tuned bright enough for the dark background (used by the prompt).
    green: '#43c98a', brightGreen: '#5fe0a0',
    cyan: '#5fd0d8', brightCyan: '#7fe3ea',
    blue: '#6ea8fe', brightBlue: '#8cbcff',
    red: '#e0726a', yellow: '#e0a948',
  },
  light: {
    background: '#ffffff', foreground: '#1b2329',
    cursor: '#0e7c86', cursorAccent: '#ffffff',
    selectionBackground: '#0e7c8633',
    // ANSI darkened for contrast on white (fixes the unreadable prompt in light mode).
    green: '#1c8c57', brightGreen: '#1c8c57',
    cyan: '#0e7c86', brightCyan: '#0e7c86',
    blue: '#2257c4', brightBlue: '#2257c4',
    red: '#c2433a', yellow: '#9a6a00',
  },
};

type ConnState = 'connecting' | 'connected' | 'closed' | 'exited' | 'paused' | 'offline' | 'locked' | 'refused';

// Close code the server uses when the session's process exited for real (vs a
// transient drop). The client must NOT auto-reconnect on this, or it would
// respawn the agent in a loop and trample an in-progress login flow.
const EXIT_CODE = 4000;
// Close code for a deliberate non-retriable refusal (e.g. a removed CLI).
const REFUSED_CLOSE_CODE = 4004;
// The privacy lock refused or revoked this socket. Do not reconnect: the app's
// shared status poll shows the lock page and reopens the pane once it clears.

function workspaceLabel(p: string | null) {
  const rel = (p || '').replace(/^\.\/?/, '').replace(/^\/+|\/+$/g, '');
  return rel ? `workspace/${rel}/` : 'workspace/';
}

// Serialize the current selection the way the agent wrote it, not the way
// the pane drew it. Three kinds of screen layout are removed:
//
//  - Soft wraps: rows xterm flags as wrapped (or whose last cell is filled,
//    for rows painted with cursor movement) are joined, not split by newlines.
//  - A TUI's own wrapping. Antigravity word-wraps long lines itself, ending
//    each row with a real newline and hanging the rest LESS indented than the
//    line it continues (a code line at column 4 continues at column 2). Such a
//    row is joined to the one before when the next word could not have fit
//    there: with nothing between them if the row was cut inside a word (two
//    or more rows end on the same column), with one space if it broke at one.
//  - Margins and padding: odd spaces (NBSP etc.) become plain spaces, trailing
//    whitespace goes, and indentation is kept only relative to the
//    least-indented line, so a code block's margin is not copied.
//
// Rows that are not joined keep their newlines, so a real multi-line block
// still pastes as several lines.
const ODD_SPACE = /[\u00a0\u2000-\u200a\u202f\u205f\u3000]/g;
type SelRow = { text: string; indent: number; end: number; blank: boolean; soft: boolean; padded: boolean };
function selectionText(term: Terminal): string {
  try {
    const pos = term.getSelectionPosition?.();
    if (!pos) return term.getSelection();
    const buf = term.buffer.active;
    const cols = term.cols;
    const rows: SelRow[] = [];
    for (let y = pos.start.y; y <= pos.end.y; y++) {
      const line = buf.getLine(y);
      if (!line) continue;
      const startX = y === pos.start.y ? pos.start.x : 0;
      const endX = y === pos.end.y ? pos.end.x : cols;
      const cells = line.translateToString(false, startX, endX).replace(ODD_SPACE, ' ');
      const raw = cells.replace(/\s+$/, '');
      const lead = /^ */.exec(raw)![0].length;
      const lastChar = line.getCell(cols - 1)?.getChars() ?? '';
      const full = endX >= cols && lastChar !== '' && !/\s/.test(lastChar);
      const soft = y < pos.end.y && ((buf.getLine(y + 1)?.isWrapped ?? false) || full);
      // indent and end are absolute columns, so a selection that starts mid-row
      // still knows how far in its first line sits.
      rows.push({ text: raw.slice(lead), indent: startX + lead, end: startX + raw.length,
        blank: !raw.trim(), soft, padded: cells.length > raw.length });
    }
    if (!rows.length) return term.getSelection();
    const wrapAt = Math.max(...rows.map((r) => r.end));
    const atEdge = rows.filter((r) => r.end === wrapAt).length;
    // The selection's longest row underestimates where the TUI wraps (a short
    // block's longest line says nothing about it), so never assume it wraps
    // further than a few columns short of the pane's edge.
    const width = Math.max(wrapAt, cols - 4);
    const lines: { indent: number; text: string }[] = [];
    let cur = { indent: rows[0].indent, text: rows[0].text };
    for (let i = 0; i < rows.length - 1; i++) {
      const r = rows[i];
      const next = rows[i + 1];
      let join: string | null = null;
      if (r.soft) {
        // A real soft wrap ends in a character; a padded row ends in spaces, and
        // the gap (padding + the next row's margin) was one space of text at most.
        join = r.padded || next.indent > 0 ? ' ' : '';
      } else if (!r.blank && !next.blank && next.indent < cur.indent) {
        const firstWord = /^\S+/.exec(next.text)![0];
        if (r.end === wrapAt && atEdge >= 2) join = '';
        else if (r.end + 1 + firstWord.length > width) join = ' ';
      }
      if (join !== null) cur.text += join + next.text;
      else { lines.push(cur); cur = { indent: next.indent, text: next.text }; }
    }
    lines.push(cur);
    const used = lines.filter((l) => l.text);
    const base = used.length ? Math.min(...used.map((l) => l.indent)) : 0;
    const joined = lines.map((l) => (l.text ? ' '.repeat(l.indent - base) + l.text : '')).join('\n');
    return joined || term.getSelection();
  } catch {
    return term.getSelection();
  }
}

// Copying to the system clipboard has to survive two hostile conditions on the
// Space: the app is usually embedded in Hugging Face's cross-origin iframe
// (which blocks the async Clipboard API entirely), and the tab is often
// unfocused. So explicit user copies layer:
//   1. execCommand('copy') via a hidden textarea — the ONLY path that works
//      inside the iframe, and it works during any user gesture.
//   2. navigator.clipboard.writeText — the modern path (focused, top-level).
//   3. if both fail (a requested copy couldn't write), stash briefly
//      and flush on the user's next click, so the copy lands when they return.
// It must run synchronously inside the triggering event — deferring to a
// setTimeout loses the activation that execCommand needs.
// Server → client control frames (restore, shared-grid size) ride the terminal
// socket with this leading NUL sentinel, which real pty output never begins with.
export const MODE_CTRL = '\x00\x00AM:';

type TerminalPreview = { version: 1; at: number; cols: number; rows: string[] };
const PREVIEW_PREFIX = 'am-terminal-preview:';
const PREVIEW_INDEX = 'am-terminal-preview-index';
const MAX_PREVIEWS = 12;

function loadTerminalPreview(id: string): TerminalPreview | null {
  try {
    const parsed = JSON.parse(localStorage.getItem(`${PREVIEW_PREFIX}${id}`) || 'null');
    if (parsed?.version !== 1 || !Array.isArray(parsed.rows)
        || !parsed.rows.some((line: unknown) => typeof line === 'string' && line.trim())) return null;
    return {
      version: 1,
      at: Number(parsed.at) || 0,
      cols: Math.max(1, Number(parsed.cols) || 80),
      rows: parsed.rows.filter((line: unknown) => typeof line === 'string').slice(0, 80),
    };
  } catch { return null; }
}

// Keep only a compact rendering of the viewport, never the full 20k-line
// scrollback. It is a loading preview, not a second terminal state model.
function saveTerminalPreview(id: string, term: Terminal) {
  try {
    const buffer = term.buffer.active;
    const rowCount = Math.min(term.rows, 80);
    const colCount = Math.min(term.cols, 240);
    const rows: string[] = [];
    for (let y = 0; y < rowCount; y++) {
      const line = buffer.getLine(buffer.viewportY + y);
      rows.push((line?.translateToString(false, 0, colCount) || '').replace(/[ \t]+$/, ''));
    }
    if (!rows.some((line) => line.trim())) return;
    const saved: TerminalPreview = { version: 1, at: Date.now(), cols: term.cols, rows };
    localStorage.setItem(`${PREVIEW_PREFIX}${id}`, JSON.stringify(saved));

    let previous: string[] = [];
    try { previous = JSON.parse(localStorage.getItem(PREVIEW_INDEX) || '[]'); } catch {}
    const next = [id, ...previous].filter((value, i, all) =>
      typeof value === 'string' && all.indexOf(value) === i).slice(0, MAX_PREVIEWS);
    localStorage.setItem(PREVIEW_INDEX, JSON.stringify(next));
    for (const stale of previous) {
      if (typeof stale === 'string' && !next.includes(stale)) {
        localStorage.removeItem(`${PREVIEW_PREFIX}${stale}`);
      }
    }
  } catch { /* storage may be disabled or full; previews are best-effort */ }
}

function legacyCopy(text: string): boolean {
  const prev = document.activeElement as HTMLElement | null;
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.top = '-9999px';
    document.body.appendChild(ta);
    ta.select();
    ta.setSelectionRange(0, text.length);
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    prev?.focus?.(); // don't steal focus from the terminal
    return ok;
  } catch { return false; }
}

let clipStash: { text: string; at: number } | null = null;
function copyText(text: string) {
  if (!text) return;
  if (legacyCopy(text)) { clipStash = null; return; }
  if (navigator.clipboard?.writeText) {
    navigator.clipboard.writeText(text)
      .then(() => { clipStash = null; })
      .catch(() => { clipStash = { text, at: Date.now() }; });
  } else {
    clipStash = { text, at: Date.now() };
  }
}
// A user-requested copy we couldn't complete lands on the next real interaction
// — bounded so a stale copy can't clobber the clipboard much later.
if (typeof window !== 'undefined') {
  window.addEventListener('pointerdown', () => {
    if (clipStash && Date.now() - clipStash.at < 8000) legacyCopy(clipStash.text);
    clipStash = null;
  }, true);
}

// Long enough for the terminal's own attach to go first; short enough to land
// before a person reaches for the toggle.
const READER_PREWARM_MS = 500;
// Output a terminal under the reader holds back before it detaches instead.
const HIDDEN_HOLD_BYTES = 64 * 1024;

// `inert` keeps a hidden surface out of focus, find-in-page and the tab order.
// React 18 does not know the attribute, so it is passed through as a string.
const INERT = { inert: '' } as unknown as Record<string, never>;

export default function TerminalPane({
  session, cli, cliRemoved = false, theme, focused, visible, active, zoom = 100, mode = 'terminal',
  dragId, isMobile, groupName, onBack, onDragActive, onFocus, onRename, onClose,
  onShare, onOpenBoard, seen, warm = false,
}: {
  session: Session;
  cli?: Cli;
  cliRemoved?: boolean;
  // The unread cursor, passed straight to the reader. Only supplied while this
  // pane is the active one, so a pane sitting behind another in a deck cannot
  // acknowledge a reply nobody is looking at.
  seen?: ConversationSeen;
  theme: 'light' | 'dark';
  groupName?: string | null; // the group this pane belongs to, if any
  focused?: boolean;
  visible?: boolean;
  active?: boolean;
  zoom?: number;
  mode?: PaneMode;          // app-wide reading mode, from the bottom bar
  // Keep BOTH views once built: the terminal attached under the reader and the
  // reader mounted (paused) under the terminal, so the toggle is a visibility
  // change. The app grants this to the visible and a few recent panes only;
  // without it a pane keeps just the view it is showing.
  warm?: boolean;
  onShare?: () => void;      // reader info panel: publish this session
  onOpenBoard?: () => void;  // linked board agent: jump to this agent in Msgboard
  dragId?: string;          // set when the pane can be rearranged (group view)
  isMobile?: boolean;       // show the on-screen control-key bar
  onBack?: () => void;      // mobile: leave the pane for the list (see .ph-back)
  onDragActive?: (dragging: boolean) => void;
  onFocus?: () => void;
  onRename?: (name: string) => void;
  onClose: () => void;
}) {
  const openFilePreview = useFilePreview();
  const hostRef = useRef<HTMLDivElement>(null);
  // Focus, unless the conversation is covering the terminal. Several paths grab
  // it — becoming active, the header, the key bar — and some fire after the mode
  // changes, so the guard lives with the call rather than with the switch.
  const modeRef = useRef<PaneMode>('terminal');
  const focusTerm = () => { if (modeRef.current !== 'reader') termRef.current?.focus(); };
  const frameRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const resyncRef = useRef<() => void>(() => {});
  const reconcileScrollRef = useRef<() => void>(() => {});
  const claimRef = useRef<() => void>(() => {});
  const uploadImagesRef = useRef<(files: File[]) => void>(() => {});
  const imagePickerRef = useRef<HTMLInputElement>(null);
  const imageUploadBusyRef = useRef(false);
  const imageUploadAbortRef = useRef<AbortController | null>(null);
  const imageStatusTimerRef = useRef<number | null>(null);
  // Reachable from the mode switch: a flick can still be coasting through the
  // terminal's scrollback when the reader covers it.
  const stopGlideRef = useRef<() => void>(() => {});
  const reconnectRef = useRef<(restart?: boolean) => void>(() => {});
  // Shows the terminal's held output, or reattaches it (see `hold`).
  const revealRef = useRef<() => void>(() => {});
  const controllerRef = useRef(false);
  const previousZoomRef = useRef(zoom);
  const [preview] = useState<TerminalPreview | null>(() => loadTerminalPreview(session.id));
  // The mode is app-wide (the bottom bar owns it, like zoom), but only an agent
  // has a conversation to read: a shell is a shell, and files/trace panels are
  // not this component's business at all.
  const sharedCodex = !!(session.codexSharedOnly || session.codexShared);
  const canRender = session.cli !== 'shell' && !isPassive(session.cli);
  const reading = mode === 'reader' && canRender;
  modeRef.current = reading ? 'reader' : 'terminal';
  // Each surface is built the first time it is shown and then KEPT: switching
  // between them is a visibility change, not a teardown and a reload. The
  // terminal keeps its socket and buffer under the reader (it never attaches,
  // claims or resizes while reading — see requestSize/claimControl), and the
  // reader keeps its rows and scroll position under the terminal. A pane first
  // opened in reader mode still never attaches until the terminal is asked for.
  // Outside the app's warm set the view not being shown is released again.
  const [terminalBuilt, setTerminalBuilt] = useState(!reading);
  if (!reading && !terminalBuilt) setTerminalBuilt(true);
  if (reading && terminalBuilt && !warm) setTerminalBuilt(false);
  const readerShown = reading && visible !== false;
  const [readerBuilt, setReaderBuilt] = useState(readerShown);
  if (readerShown && !readerBuilt) setReaderBuilt(true);
  if (!readerShown && readerBuilt && !warm) setReaderBuilt(false);
  // Send a raw byte string to the PTY (for the mobile key-bar: arrows, Esc…).
  const sendKeyRef = useRef<(d: string) => void>(() => {});
  const [conn, setConn] = useState<ConnState>('connecting');
  const [refusedReason, setRefusedReason] = useState<string | null>(null);
  // "starting…" cover while the CLI boots into an empty pane (starting on the
  // Space can take seconds). Hidden only when the screen actually SHOWS
  // something — byte counts lie because a blank-screen repaint can already be
  // kilobytes of escape sequences.
  const [booting, setBooting] = useState(true);
  // The viewer badge is gone, but file insertion still needs the input lease:
  // a watcher must never upload successfully and then have its terminal paste
  // dropped because another browser owns the PTY.
  const [hasInputControl, setHasInputControl] = useState(false);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(session.name);
  // Fallback paste sheet: shown only when we can't read the clipboard directly.
  const [pasteOpen, setPasteOpen] = useState(false);
  // Text a program in this pane asked to copy (OSC 52), shown over the
  // terminal. `copied` is the brief confirmation after it was used.
  const [programCopy, setProgramCopy] = useState<{ text: string; copied?: boolean } | null>(null);
  // What Cmd+C with no selection may copy. Set only once the notice is on
  // screen (the effect below), so nothing hidden can ever reach the clipboard.
  const programCopyRef = useRef('');
  const programCopyTimerRef = useRef<number | null>(null);
  const [imageDrop, setImageDrop] = useState(false);
  const [imageStatus, setImageStatus] = useState<{ kind: 'uploading' | 'success' | 'error'; text: string } | null>(null);
  const [imageUploadBusy, setImageUploadBusy] = useState(false);
  const [imageUploadCancelable, setImageUploadCancelable] = useState(false);
  // The reader's search bar is hidden until asked for; the header owns the
  // switch because the icon that reveals it lives there.
  const [searchOpen, setSearchOpen] = useState(false);
  // Who the header's paperclip talks to. The reader registers its own opener
  // (its files go into the composer's draft); otherwise it is the terminal's.
  const [readerAttach, setReaderAttach] = useState<{ open: () => void; disabled: boolean; reason?: string } | null>(null);

  // What the reader already knows about this conversation. The header's `i`
  // takes it as a gift when the reader is mounted, and reads the file itself
  // only when it is not (a terminal pane has parsed nothing).
  const [readerFacts, setReaderFacts] = useState<api.TraceSummary | null>(null);
  const [readerLoaded, setReaderLoaded] = useState<number | undefined>(undefined);
  const [pendingInsert, setPendingInsert] = useState<Attachment[]>([]);
  const supportsAttachments = session.cli !== 'shell';
  const canAttachFiles = supportsAttachments && conn === 'connected' && hasInputControl
    && !imageUploadBusy && pendingInsert.length === 0;
  // One paperclip, whichever view is showing. The reader's registration wins
  // while it is mounted: its files land in the composer's draft, which is the
  // thing the button is for.
  const attach = reading
    ? readerAttach
    : (supportsAttachments ? {
      open: () => imagePickerRef.current?.click(),
      disabled: !canAttachFiles,
      reason: conn === 'connected'
        ? (!hasInputControl
          ? 'Interact with the terminal to take control before attaching files'
          : (pendingInsert.length ? 'Retry the saved file first' : 'Attach files'))
        : 'Restart or reconnect the agent to attach files',
    } : null);
  const commitName = () => {
    const v = draft.trim();
    if (v && v !== session.name) onRename?.(v);
    setEditing(false);
  };

  // Hand text to xterm rather than the socket: paste() applies bracketed-paste
  // framing and normalises newlines, so a multi-line paste arrives as one blob
  // instead of a burst of Enters that submit half-typed prompts.
  const commitPaste = (text: string) => {
    if (!text) return;
    setPasteOpen(false);
    termRef.current?.paste(text);
    focusTerm();
  };

  const clearProgramCopy = () => {
    if (programCopyTimerRef.current) window.clearTimeout(programCopyTimerRef.current);
    programCopyTimerRef.current = null;
    programCopyRef.current = '';
    setProgramCopy(null);
  };
  // A newer copy replaces the older one, and an empty one (a program clearing
  // its clipboard) withdraws it.
  const offerProgramCopy = (text: string) => {
    clearProgramCopy();
    if (!text) return;
    setProgramCopy({ text });
    programCopyTimerRef.current = window.setTimeout(clearProgramCopy, PROGRAM_COPY_MS);
  };
  // Must run inside the user's gesture (keydown or click): see copyText.
  const copyProgramText = () => {
    const text = programCopyRef.current;
    if (!text) return;
    copyText(text);
    clearProgramCopy();
    setProgramCopy({ text, copied: true });
    programCopyTimerRef.current = window.setTimeout(clearProgramCopy, 1500);
  };
  const programCopyShown = !!programCopy && !programCopy.copied && !reading && visible !== false;
  useEffect(() => {
    programCopyRef.current = programCopyShown ? programCopy!.text : '';
  }, [programCopyShown, programCopy]);
  useEffect(() => () => {
    if (programCopyTimerRef.current) window.clearTimeout(programCopyTimerRef.current);
  }, []);

  const showImageStatus = (status: { kind: 'uploading' | 'success' | 'error'; text: string }, linger = 0) => {
    if (imageStatusTimerRef.current) window.clearTimeout(imageStatusTimerRef.current);
    setImageStatus(status);
    if (linger) imageStatusTimerRef.current = window.setTimeout(() => setImageStatus(null), linger);
  };

  const insertTerminalAttachments = async (attachments: Attachment[]) => {
    try {
      const result = await api.insertAttachments(session.id, attachments.map((attachment) => attachment.id));
      setPendingInsert([]);
      const count = attachments.length;
      showImageStatus({
        kind: 'success',
        text: result.mode === 'attached'
          ? `${count === 1 ? 'File' : `${count} files`} attached — continue typing`
          : `${count === 1 ? 'File' : `${count} files`} inserted — press Enter when ready`,
      }, 3000);
      termRef.current?.focus();
      return true;
    } catch {
      setPendingInsert(attachments);
      showImageStatus({
        kind: 'error',
        text: `${attachments.length === 1 ? 'File was' : 'Files were'} saved but not inserted`,
      });
      return false;
    }
  };

  const retryTerminalInsert = async () => {
    if (!pendingInsert.length || imageUploadBusyRef.current) return;
    if (conn !== 'connected') {
      showImageStatus({ kind: 'error', text: 'Restart or reconnect the agent before retrying' });
      return;
    }
    if (!hasInputControl) {
      showImageStatus({ kind: 'error', text: 'Interact with the terminal to take control before retrying' });
      return;
    }
    imageUploadBusyRef.current = true;
    setImageUploadBusy(true);
    showImageStatus({ kind: 'uploading', text: 'inserting saved file…' });
    try { await insertTerminalAttachments(pendingInsert); } finally {
      imageUploadBusyRef.current = false;
      setImageUploadBusy(false);
    }
  };

  const discardTerminalInsert = () => {
    const discarded = pendingInsert;
    setPendingInsert([]);
    void Promise.all(discarded.map((attachment) =>
      api.deleteAttachment(session.id, attachment.id).catch(() => undefined)));
    showImageStatus({ kind: 'success', text: `${discarded.length === 1 ? 'File' : 'Files'} removed` }, 2500);
  };

  uploadImagesRef.current = (files: File[]) => {
    if (!supportsAttachments) return;
    if (conn !== 'connected') {
      showImageStatus({ kind: 'error', text: 'Restart or reconnect the agent before attaching files' }, 5000);
      return;
    }
    if (!hasInputControl) {
      showImageStatus({ kind: 'error', text: 'Interact with the terminal to take control before attaching files' }, 5000);
      return;
    }
    if (pendingInsert.length) {
      showImageStatus({ kind: 'error', text: 'Retry the saved file before attaching another' });
      return;
    }
    if (imageUploadBusyRef.current) return;
    const images = files;
    if (!images.length) return;
    const invalid = images.map((file) => attachmentFileError(file)).find(Boolean);
    if (invalid) { showImageStatus({ kind: 'error', text: invalid }, 4000); return; }
    imageUploadBusyRef.current = true;
    setImageUploadBusy(true);
    const uploadController = new AbortController();
    imageUploadAbortRef.current = uploadController;
    setImageUploadCancelable(true);
    void (async () => {
      const attachments: Attachment[] = [];
      try {
        for (let index = 0; index < images.length; index += 1) {
          const fileLabel = `file${images.length > 1 ? ` ${index + 1}/${images.length}` : ''}`;
          showImageStatus({ kind: 'uploading', text: `uploading ${fileLabel} · 0%` });
          const attachment = await api.uploadAttachment(session.id, images[index], {
            signal: uploadController.signal,
            onProgress: ({ loaded, total }) => {
              const progress = total ? Math.min(100, Math.round((loaded / total) * 100)) : 0;
              showImageStatus({ kind: 'uploading', text: `uploading ${fileLabel} · ${progress}%` });
            },
          });
          if (uploadController.signal.aborted) {
            await api.deleteAttachment(session.id, attachment.id).catch(() => undefined);
            throw new Error('Upload was canceled before it completed.');
          }
          attachments.push(attachment);
        }
        imageUploadAbortRef.current = null;
        setImageUploadCancelable(false);
        showImageStatus({ kind: 'uploading', text: `inserting file${images.length === 1 ? '' : 's'}…` });
        await insertTerminalAttachments(attachments);
      } catch (error) {
        if (uploadController.signal.aborted) {
          await Promise.all(attachments.map((attachment) =>
            api.deleteAttachment(session.id, attachment.id).catch(() => undefined)));
          setPendingInsert([]);
          showImageStatus({ kind: 'success', text: 'Upload canceled' }, 2500);
        } else if (attachments.length) {
          const reason = error instanceof Error ? error.message : 'upload failed';
          setPendingInsert(attachments);
          showImageStatus({
            kind: 'error',
            text: `${attachments.length} file${attachments.length === 1 ? '' : 's'} saved; another failed: ${reason}`,
          });
        } else {
          showImageStatus({ kind: 'error', text: error instanceof Error ? error.message : 'file upload failed' }, 5000);
        }
      } finally {
        if (imageUploadAbortRef.current === uploadController) imageUploadAbortRef.current = null;
        imageUploadBusyRef.current = false;
        setImageUploadBusy(false);
        setImageUploadCancelable(false);
      }
    })();
  };

  useEffect(() => () => imageUploadAbortRef.current?.abort(), []);

  // Phones have no Ctrl+V, so the key-bar needs an explicit paste. Two paths,
  // because the direct read is unavailable exactly where this app usually runs:
  //   1. navigator.clipboard.readText() — works top-level (iOS shows its own
  //      "Paste" confirmation). BLOCKED in Hugging Face's cross-origin iframe,
  //      and absent on older mobile browsers.
  //   2. a focused textarea the user pastes into with the OS long-press menu.
  //      A `paste` event's clipboardData is always readable — it's user-driven,
  //      not permissioned — so this works even when (1) is denied.
  // execCommand('paste') is not an option: unlike 'copy' it's disabled for web
  // content in every browser, so there is no synchronous legacy path.
  const requestPaste = async () => {
    try {
      if (navigator.clipboard?.read) {
        const items = await navigator.clipboard.read();
        const files = await filesFromClipboardItems(items);
        if (files.length && supportsAttachments) { uploadImagesRef.current(files); return; }
      }
      const text = await navigator.clipboard?.readText?.();
      if (text) { commitPaste(text); return; }
    } catch { /* cross-origin iframe / denied permission: use DOM paste below */ }
    setPasteOpen(true);
  };

  useEffect(() => {
    // Reading must never attach, start or resize a PTY. The transcript and
    // composer have their own APIs; attach only once the terminal is shown.
    // After that the terminal stays attached under the reader.
    if (!terminalBuilt) return;
    const term = new Terminal({
      fontFamily: "'Geist Mono', ui-monospace, 'SF Mono', Menlo, 'Cascadia Code', monospace",
      // Start at the requested zoom so attachment does not briefly create a
      // 100% grid and then force an avoidable reflow as the session boots.
      fontSize: Math.round((13 * zoom) / 100),
      cursorBlink: true,
      scrollback: 20000,
      theme: THEMES[theme],
      // Let users make a local selection even when an agent TUI has grabbed
      // the mouse: ⌥-drag on macOS, Shift-drag elsewhere.
      macOptionClickForcesSelection: true,
      linkHandler: terminalLinkHandler(session.id, openFilePreview),
    });
    const fit = new FitAddon();
    term.loadAddon(fit);

    let lastSelection = '';

    // OSC 52. A query is answered with an empty clipboard, for every selection:
    // output in a pane must never be able to read the operator's clipboard.
    // Pasting stays an explicit act (Cmd/Ctrl+V, the paste button). A write is
    // not performed either, since browsers reject one no gesture started; it is
    // shown on the pane, and the operator's Cmd+C or a click on it copies it.
    const clipboardProvider = {
      readText: (_sel: string) => '',
      writeText: (sel: string, data: string) => {
        if (sel !== 'p') offerProgramCopy(data);
      },
    };
    // addon-clipboard@0.1.0 has a (base64, provider) runtime constructor but
    // types it as (provider) — construct positionally to match the runtime.
    term.loadAddon(new (ClipboardAddon as unknown as new (b: Base64, p: typeof clipboardProvider) => ClipboardAddon)(new Base64(), clipboardProvider));
    // Make URLs in agent output clickable. An anchor click rather than
    // window.open: with noopener requested window.open returns null whether it
    // succeeded or was blocked, so there is no way to tell, and layering a
    // fallback behind it opens the link twice. noopener/noreferrer keep the
    // opened page from reaching back into the app through window.opener.
    term.loadAddon(new WebLinksAddon((event, uri) => openTerminalLink(event, uri, session.id, openFilePreview)));
    term.open(hostRef.current!);
    installTerminalFileLinks(term, session.id, openFilePreview);
    termRef.current = term;
    const host = hostRef.current!;

    let previewTimer: ReturnType<typeof setTimeout> | null = null;
    const persistPreview = () => {
      if (previewTimer) { clearTimeout(previewTimer); previewTimer = null; }
      saveTerminalPreview(session.id, term);
    };
    const schedulePreview = () => {
      // Preview serialization reads every visible buffer row and writes
      // localStorage synchronously. Debounce until output/scrolling is idle so
      // it never lands in the middle of a mobile drag.
      if (previewTimer) clearTimeout(previewTimer);
      previewTimer = setTimeout(persistPreview, 700);
    };

    // xterm deliberately parks its real textarea far off-screen. That is fine
    // with a hardware keyboard, but a mobile browser (especially a Space inside
    // a cross-origin iframe) has no visible focus target to pan above the OSK.
    // Keep the still-transparent 1px input at the bottom of the terminal so the
    // browser's native focused-element avoidance can cross the iframe boundary.
    const mobileInput = isMobile
      ? host.querySelector<HTMLTextAreaElement>('.xterm-helper-textarea')
      : null;
    const anchorMobileInput = () => {
      if (!mobileInput) return;
      // xterm rewrites left/top whenever its cursor moves. Custom properties
      // survive those writes and feed the mobile !important rules in CSS.
      mobileInput.style.setProperty('--am-input-left', `${Math.max(1, Math.round(host.clientWidth / 2))}px`);
      mobileInput.style.setProperty('--am-input-top', `${Math.max(1, host.clientHeight - 12)}px`);
    };
    anchorMobileInput();

    // Capture scroll intent from the logical buffer at each grid barrier.
    // Native DOM scrolling suppresses xterm's public onScroll notification,
    // so an onScroll-only following latch can incorrectly stay true forever.
    let pendingReset: { anchor?: TerminalScrollAnchor } | null = null;
    let viewportAnchor: TerminalScrollAnchor | null = null;
    // Browser layout changes can clamp DOM scrollTop before the server's new
    // grid arrives. Capture before that clamp, and retain through its repaint.
    const preserveViewportAnchor = () => { viewportAnchor ??= captureTerminalAnchor(term); };
    const userScroll = () => { viewportAnchor = null; };
    window.addEventListener('resize', preserveViewportAnchor);
    window.visualViewport?.addEventListener('resize', preserveViewportAnchor);
    host.addEventListener('wheel', userScroll, { passive: true, capture: true });
    const scrollSub = term.onScroll(() => {
      schedulePreview();
    });

    // Track the committed local xterm selection so Cmd/Ctrl+C can copy it
    // synchronously — deferring (setTimeout) would break execCommand's gesture.
    // The selection we have already put on the clipboard. A copy now leaves the
    // highlight in place, so without this a selection would shadow Ctrl+C's
    // SIGINT for as long as it stayed on screen.
    let copiedSelection = '';
    const selSub = term.onSelectionChange(() => {
      lastSelection = term.hasSelection() ? selectionText(term) : '';
      copiedSelection = ''; // a fresh selection is copyable again
    });
    const copySelection = () => {
      const text = term.hasSelection() ? selectionText(term) : lastSelection;
      if (text) copyText(text);
    };
    const onCopy = (e: ClipboardEvent) => {
      if (modeRef.current === 'reader' || !term.hasSelection()) return;
      const text = selectionText(term);
      if (!text || !e.clipboardData) return;
      e.clipboardData.setData('text/plain', text);
      e.preventDefault();
    };
    document.addEventListener('copy', onCopy, true);

    let ws: WebSocket | null = null;
    const send = (o: unknown) => {
      if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(o));
    };
    const claimControl = () => {
      if (controllerRef.current || modeRef.current === 'reader') return;
      // Activation can precede WebSocket.open when a pane is first mounted.
      // Do not consume that claim locally: onopen will retry it once it can
      // actually reach the server.
      if (!ws || ws.readyState !== WebSocket.OPEN) return;
      // Optimistic locally so the input event following this gesture is not
      // dropped. WebSocket ordering guarantees claim reaches the server first.
      controllerRef.current = true;
      setHasInputControl(true);
      send({ t: 'claim' });
    };
    claimRef.current = claimControl;
    const onPointerDown = (e: PointerEvent) => {
      // A touch may only be inspecting local scrollback. Claim lazily below if
      // the gesture actually needs to drive an application's mouse mode.
      if (e.pointerType !== 'touch') claimControl();
    };
    const onPaste = (event: ClipboardEvent) => {
      const files = event.clipboardData ? filesFromTransfer(event.clipboardData) : [];
      if (supportsAttachments && files.length) {
        event.preventDefault(); event.stopImmediatePropagation();
        uploadImagesRef.current(files);
        return;
      }
      claimControl();
    };
    const onDragEnter = (event: DragEvent) => {
      if (!supportsAttachments || !event.dataTransfer || !transferMayContainFile(event.dataTransfer)) return;
      event.preventDefault(); event.stopPropagation(); setImageDrop(true);
    };
    const onDragOver = (event: DragEvent) => {
      if (!supportsAttachments || !event.dataTransfer || !transferMayContainFile(event.dataTransfer)) return;
      event.preventDefault(); event.stopPropagation(); event.dataTransfer.dropEffect = 'copy';
    };
    const onDragLeave = (event: DragEvent) => {
      if (!host.contains(event.relatedTarget as Node | null)) setImageDrop(false);
    };
    const onDrop = (event: DragEvent) => {
      if (!supportsAttachments || !event.dataTransfer || !transferMayContainFile(event.dataTransfer)) return;
      event.preventDefault(); event.stopPropagation(); setImageDrop(false);
      uploadImagesRef.current(filesFromTransfer(event.dataTransfer));
    };
    host.addEventListener('pointerdown', onPointerDown, true);
    host.addEventListener('paste', onPaste, true);
    host.addEventListener('dragenter', onDragEnter, true);
    host.addEventListener('dragover', onDragOver, true);
    host.addEventListener('dragleave', onDragLeave, true);
    host.addEventListener('drop', onDrop, true);

    // The mobile key-bar sends control sequences the on-screen keyboard can't.
    sendKeyRef.current = (d: string) => {
      claimControl();
      send({ t: 'i', d });
      endBoot();
    };

    const isMac = isMacPlatform();
    // ⌘/Ctrl+C copies a local selection. Without one, Ctrl+C remains SIGINT;
    // Cmd+C copies a program's OSC 52 text, but only while its notice is shown.
    term.attachCustomKeyEventHandler((e) => {
      if (e.type !== 'keydown') return true;
      if ((e.metaKey || e.ctrlKey) && (e.key === 'c' || e.key === 'C') && term.hasSelection()) {
        // The highlight stays after copying — watching it vanish the instant you
        // copy reads as "did that work?", and every other app keeps it. What it
        // must not do is shadow SIGINT forever, so a second Ctrl+C on a
        // selection we already copied goes to the process instead. Cmd+C is
        // never an interrupt, so it just copies again.
        const text = selectionText(term);
        if (e.ctrlKey && !e.metaKey && text && text === copiedSelection) return true;
        copySelection();
        copiedSelection = text;
        return false;
      }
      if (e.metaKey && (e.key === 'c' || e.key === 'C')) {
        copyProgramText();
        return false;
      }
      const action = terminalKeyAction(e, isMac);
      if (action.preventDefault) e.preventDefault();
      claimControl();
      // term.input goes through onData, the one path to the PTY.
      if (action.send) { term.input(action.send, true); endBoot(); }
      // Local only: the server's scrollback is untouched and comes back on reattach.
      if (action.clear) term.clear();
      return action.passToXterm;
    });
    // The only local fit: this terminal is still empty, so there is no buffer to
    // reflow, and it gives the initial size we open the socket with. Every later
    // size change goes through resync() as a REQUEST — see there.
    try { fit.fit(); } catch { /* layout not ready yet */ }
    // Re-measure once the webfont is ready (glyph width changes vs the fallback).
    document.fonts?.ready.then(() => resync());

    let closedByUs = false;
    let retry: ReturnType<typeof setTimeout> | null = null;
    // Reconnect with backoff: a sleeping/unreachable Space shouldn't be hammered
    // every second by every open pane. Reset once a connection succeeds.
    let connectionFailures = 0;
    // Why this pane is not retrying on its own timer: the server did not
    // answer (an outage, waited out through serverReach), or it answered and
    // the refusal budget ran out (paused). Either one resumes by itself: the
    // first when the server is back, the second on the next return to the app.
    let waiting: 'offline' | 'paused' | null = null;

    // Does the visible screen show real text in its UPPER two-thirds? Agent
    // TUIs paint their bottom input bar first and load the actual content
    // (banner, resumed history) seconds later — only the upper region tells us
    // the pane is genuinely ready. Shell prompts paint at the top anyway.
    let restoring = false;  // a restore frame was seen: the next frame is its snapshot
    let restored = false;   // and it carried a screen, so this is a reattachment
    const screenHasContent = (whole = restored) => {
      try {
        const buf = term.buffer.active;
        // The upper-region rule is a rule about a harness BOOTING, and it only
        // applies while we are still waiting to find out what the screen looks
        // like. Once an authoritative snapshot has been written the screen IS
        // the answer, wherever its content sits, so the whole screen counts.
        // Read the upper region after that and a bottom-anchored TUI never
        // qualifies: the cover sat until the 20-second cap on every switch
        // (#127, measured at 20.0s against 13ms of actual paint).
        //
        // A restore FRAME is not that evidence on its own. attach() calls
        // ensureRunning() before restore() (server/src/runner.js), so a session
        // this request just started is sent a restore frame too — carrying an
        // empty snapshot of a terminal that has painted nothing yet. Its
        // content is what tells the two apart, and `restored` is set from that.
        const rows = whole ? term.rows : Math.max(2, Math.floor(term.rows * 2 / 3));
        for (let y = 0; y < rows; y++) {
          const line = buf.getLine(buf.baseY + y);
          if (line && line.translateToString(true).trim().length >= 2) return true;
        }
      } catch { return true; } // never trap the cover on an internal error
      return false;
    };
    let bootLive = false;
    let bootTimer: ReturnType<typeof setTimeout> | null = null;   // safety cap
    const endBoot = () => {
      bootLive = false;
      if (bootTimer) { clearTimeout(bootTimer); bootTimer = null; }
      setBooting(false);
    };
    const connect = () => {
      controllerRef.current = false;
      setHasInputControl(false);
      setConn('connecting');
      // A reconnect keeps the already-rendered xterm visible. On a fresh page,
      // `booting` instead exposes the saved preview until canonical restore has
      // painted real content.
      restoring = false; restored = false;
      const needsCover = !screenHasContent();
      setBooting(needsCover);
      bootLive = needsCover;
      if (bootTimer) clearTimeout(bootTimer);
      bootTimer = needsCover ? setTimeout(endBoot, 20_000) : null;
      const proto = location.protocol === 'https:' ? 'wss' : 'ws';
      const url = `${proto}://${location.host}/ws?session=${encodeURIComponent(session.id)}&cols=${term.cols}&rows=${term.rows}`;
      ws = new WebSocket(url);
      ws.binaryType = 'arraybuffer';
      ws.onopen = () => {
        setConn('connected');
        // Selecting a terminal is an explicit foreground action on mobile.
        // Claim before reporting its fit so an already-open desktop does not
        // leave the phone rendering a clipped desktop-sized canonical grid.
        if (isMobile && !document.hidden) claimControl();
        requestSize();
      };
      const sock = ws;
      ws.onmessage = (e) => {
        if (sock !== ws) return;
        const d = typeof e.data === 'string' ? e.data : new Uint8Array(e.data as ArrayBuffer);
        // Under the reader nothing is parsed: frames wait, in order, for the
        // terminal to be shown (see `hold`).
        if (modeRef.current === 'reader') { hold(d); return; }
        if (held.length) flushHeld();
        handle(d);
      };
      ws.onclose = (e) => {
        if (sock !== ws) return;
        onClose(e);
      };
      ws.onerror = () => { try { sock.close(); } catch { /* ignore */ } };
    };
    const handle = (d: string | Uint8Array) => {
        // Control frame: a leading NUL sentinel that raw pty output never
        // produces — handle it instead of writing to the term.
        if (typeof d === 'string' && d.startsWith(MODE_CTRL)) {
          try {
            const m = JSON.parse(d.slice(MODE_CTRL.length));
            if (m.t === 'grid' || m.t === 'restore') {
              if (m.t === 'restore') restoring = true;
              connectionFailures = 0;
              controllerRef.current = !!m.controller;
              setHasInputControl(!!m.controller);
              const resetState: { anchor?: TerminalScrollAnchor } | null = m.reset ? {} : null;
              if (resetState) pendingReset = resetState;
              const applyGrid = () => {
                try {
                  const anchor = viewportAnchor || captureTerminalAnchor(term);
                  if (resetState) {
                    // The NEXT data frame is the canonical snapshot. Restore
                    // only once it is parsed, never into an empty reset buffer.
                    resetState.anchor = anchor;
                    term.reset();
                    term.clear();
                  }
                  if (m.cols > 0 && m.rows > 0 && (term.cols !== m.cols || term.rows !== m.rows)) {
                    term.resize(m.cols, m.rows);
                  }
                  if (!resetState) {
                    restoreTerminalAnchor(term, anchor);
                  }
                  schedulePreview();
                  if (bootLive && screenHasContent()) endBoot();
                } catch { /* ignore */ }
              };
              // Writes are asynchronous. A queued empty write is a barrier so
              // resize/reset cannot reinterpret bytes from the preceding grid.
              const geometryChanged = m.cols > 0 && m.rows > 0
                && (term.cols !== m.cols || term.rows !== m.rows);
              if (m.reset || geometryChanged) term.write('', applyGrid);
              else applyGrid();
            }
          } catch { /* ignore */ }
          return;
        }
        // The write callback fires when this data has been parsed onto the
        // screen, which is exactly the question the cover is waiting on. The
        // old 150ms probe timer asked it late and kept painted content hidden
        // for that long on every switch.
        // One canonical snapshot follows a restore frame. Everything after it is
        // live output.
        const canonical = restoring;
        const resetState = pendingReset; pendingReset = null;
        restoring = false;
        term.write(d, () => {
          if (resetState?.anchor) {
            const anchor = resetState.anchor;
            restoreTerminalAnchor(term, anchor);
            // …and again once the renderer has sized the viewport element.
            // This callback fires when the snapshot has been PARSED, which is
            // before the element grows to fit it. Scrolling a viewport that is
            // still the old height is undone the moment it does grow — the
            // element keeps scrollTop 0 and xterm follows it back to the top.
            // On a phone that is the keyboard opening and throwing away the
            // whole scrollback.
            const sub = term.onRender(() => { sub.dispose(); restoreTerminalAnchor(term, anchor); });
          }
          viewportAnchor = null;
          schedulePreview();
          // An empty canonical snapshot is a terminal that was just started for
          // this request, not a screen to trust: stay in cold-boot mode and let
          // the upper-region rule wait for the harness to paint something real.
          if (canonical && screenHasContent(true)) restored = true;
          if (bootLive && screenHasContent()) endBoot();
        });
    };
    const onClose = (e: CloseEvent) => {
        // A real process exit requires relaunch. Other closes get a bounded
        // reconnect budget: browsers cannot distinguish admission refusal
        // from a transient drop, so prolonged outages also need manual retry.
        endBoot();
        if (e.code === EXIT_CODE) { setConn('exited'); return; }
        if (e.code === REFUSED_CLOSE_CODE) {
          setRefusedReason(e.reason || `CLI '${session.cli}' is no longer supported on this Space.`);
          setConn('refused');
          return;
        }
        if (e.code === LOCKED_CLOSE_CODE) {
          setConn('locked');
          const parsed = parseCloseReason(e.reason);
          announceLock({ reason: parsed.reason, bucket: null, seq: parsed.seq, boot: parsed.boot });
          return;
        }
        setConn('closed');
        if (closedByUs) return;
        // Nobody is looking: reconnect when the terminal is shown instead.
        if (modeRef.current === 'reader') { parked = true; held = []; heldBytes = 0; return; }
        if (e.code === 1008) { waiting = 'paused'; setConn('paused'); return; }
        // Ask the origin before charging the failure: only a server that
        // answers can have refused this socket. One that does not is
        // restarting or unreachable, and is waited out without a budget.
        void serverReach.answers().then((up) => {
          if (closedByUs) return;
          if (!up) {
            waiting = 'offline'; setConn('offline');
            serverReach.reportOutage();
            return;
          }
          // The reader may have been shown while the server was asked.
          if (modeRef.current === 'reader') { parked = true; held = []; heldBytes = 0; return; }
          const retryDelay = terminalRetryDelay(++connectionFailures, e.code);
          if (retryDelay === null) { waiting = 'paused'; setConn('paused'); return; }
          retry = setTimeout(connect, retryDelay);
        });
    };

    // A terminal kept under the reader must not spend the reader's CPU on an
    // agent's output. Its frames are held, unparsed, and replayed in order when
    // it is shown — a quiet agent's few lines cost nothing either way. Past
    // HIDDEN_HOLD_BYTES the agent is busy enough that a fresh canonical
    // snapshot is cheaper than the backlog, so the socket is closed (no more
    // bandwidth either) and the terminal reattaches when shown. The last screen
    // stays painted until that snapshot replaces it, so the switch is still
    // instant; it is just a few frames stale for one round trip.
    let held: (string | Uint8Array)[] = [];
    let heldBytes = 0;
    let parked = false;
    const flushHeld = () => {
      const backlog = held;
      held = []; heldBytes = 0;
      for (const d of backlog) handle(d);
    };
    const hold = (d: string | Uint8Array) => {
      held.push(d);
      heldBytes += typeof d === 'string' ? d.length : d.byteLength;
      if (heldBytes <= HIDDEN_HOLD_BYTES) return;
      held = []; heldBytes = 0; parked = true;
      const sock = ws;
      ws = null;
      controllerRef.current = false;
      setHasInputControl(false);
      try { sock?.close(); } catch { /* ignore */ }
    };
    revealRef.current = () => {
      if (parked) { parked = false; connectionFailures = 0; waiting = null; connect(); }
      else if (held.length) flushHeld();
    };
    // Manual restart: clear the dead run's screen so the content probe watches
    // the new process paint, not leftovers.
    reconnectRef.current = (restart = false) => {
      if (retry) clearTimeout(retry);
      connectionFailures = 0; waiting = null;
      if (restart) { try { term.reset(); } catch { /* ignore */ } }
      connect();
    };
    // Resume by itself. A pane waiting out an outage reconnects when the
    // server answers again (serverReach spreads that across panes). A paused
    // one was refused by a server that WAS answering, so the server answering
    // says nothing new about it: it gets a fresh budget only when the operator
    // comes back to the app — a retry they would otherwise have had to click,
    // never a background loop.
    const offBack = serverReach.onBack(() => { if (waiting === 'offline' && !closedByUs) reconnectRef.current(); });
    const onComeBack = () => { if (waiting === 'paused' && !closedByUs && !document.hidden) reconnectRef.current(); };
    const onComeBackVisible = () => { if (!document.hidden) onComeBack(); };
    window.addEventListener('online', onComeBack);
    window.addEventListener('focus', onComeBack);
    document.addEventListener('visibilitychange', onComeBackVisible);

    // Report the pane's preferred size without locally fitting its terminal.
    // Only the current controller's preference changes the canonical grid;
    // watchers retain theirs for a future claim.
    let resyncTimer: ReturnType<typeof setTimeout> | null = null;
    const requestSize = () => {
      const box = hostRef.current;
      // A terminal kept under the reader is not what anyone is looking at; its
      // size request is made when it is shown again (the active effect below).
      if (modeRef.current === 'reader') return;
      if (!box || box.clientWidth < 40 || box.clientHeight < 40) return;
      try {
        const d = fit.proposeDimensions();
        const cols = d ? Math.max(1, d.cols) : 0;
        const rows = d ? Math.max(1, d.rows) : 0;
        if (cols > 0 && rows > 0) send({ t: 'r', cols, rows });
      } catch { /* layout not ready */ }
    };
    // ResizeObserver fires every frame while a window is dragged or the sidebar
    // animates. Ask once, when it stops.
    const resync = () => {
      anchorMobileInput();
      if (resyncTimer) clearTimeout(resyncTimer);
      resyncTimer = setTimeout(() => { resyncTimer = null; requestSize(); }, 80);
    };
    resyncRef.current = resync;
    // xterm deliberately ignores DOM scroll events while its viewport is under
    // display:none. Output can still advance its logical viewport in that
    // state, leaving scrollTop behind; the next wheel then calculates a large
    // jump from two contradictory positions. Move away and back through the
    // public scroll API once the pane has layout again. This makes xterm rebuild
    // its scroll area and reconcile scrollTop without changing where the user
    // was reading.
    reconcileScrollRef.current = () => {
      const box = hostRef.current;
      const buffer = term.buffer.active;
      if (!box || box.clientWidth < 40 || box.clientHeight < 40 || buffer.baseY <= 0) return;
      const step = buffer.viewportY > 0 ? -1 : 1;
      term.scrollLines(step);
      term.scrollLines(-step);
    };
    const onReturn = () => resync();
    const onVisible = () => { if (!document.hidden) onReturn(); };
    // Typing means the user sees enough to interact — drop the boot cover.
    // Real keystrokes only (onKey): onData ALSO fires for xterm's automatic
    // replies to the TUI's terminal queries (DA/CPR), which arrive instantly
    // on attach and must not count as "the user typed".
    const keySub = term.onKey(() => { claimControl(); endBoot(); });
    // Watchers render output but do not answer terminal queries. This prevents
    // N browser emulators from injecting N DA/CPR responses into one PTY.
    const dataSub = term.onData((d) => {
      if (controllerRef.current) send({ t: 'i', d });
    });
    // The row height in CSS pixels, measured once per gesture rather than on
    // every touch event. See the touch handlers below for why; invalidated here
    // because a resize is the one thing that changes it, and it is also the one
    // thing that can happen in the middle of a gesture's glide.
    let cellPx = 0;
    const ro = new ResizeObserver(() => { cellPx = 0; resync(); });
    ro.observe(hostRef.current!);
    window.addEventListener('focus', onReturn);
    document.addEventListener('visibilitychange', onVisible);

    // A phone drag always navigates browser-retained terminal history. Passing
    // it to an agent's mouse mode at the live bottom makes Claude consume the
    // gesture without moving xterm's viewport, leaving no reliable way back
    // through history on touch-only devices. xterm 5.5 registers no touch
    // listeners of its own (verified against the bundled lib) and .term-host
    // sets touch-action:none on mobile while the terminal is what you see, so
    // neither xterm nor the browser will pan: this is the only touch scrolling
    // a phone has, in every pane. Reader mode is the exception at both ends —
    // it hands touch-action back (.term-host.reading) and these handlers stand
    // down — because there the scroller you mean to drag is its own.
    //
    // Convert the drag to whole rows and carry the remainder in `residual`.
    // Quantising each event to a fixed notch instead silently drops whatever
    // does not fill one — a 96px drag moved the view 68px — and that shortfall
    // is what reads as lag, because the text trails the finger by design.
    // scrollLines moves ydisp, the authority the viewport follows.
    // The frame, not the inner measurement box: .term-host is what carries the
    // touch-action rule and what the user actually drags, and it stays the
    // gesture target however the box inside it is nested.
    const frame = frameRef.current ?? host;
    const viewport = host.querySelector<HTMLElement>('.xterm-viewport');
    // Which finger owns the gesture, and where it was last seen. The identifier
    // matters: `touches[0]` is whatever the browser lists first, so a second
    // finger landing or lifting silently re-pointed this at a different hand.
    // The node the gesture started on, and the events we have already handled.
    //
    // xterm's DOM renderer repaints a row with `replaceChildren`, which detaches
    // the very span a finger landed on — measured at 66-82ms into an ordinary
    // drag, because our own scrolling is what triggers the repaint. Per the
    // touch-events spec every later touchmove/touchend of that gesture is still
    // dispatched to the ORIGINAL target, so once it leaves the document those
    // events reach neither .term-host nor the document: the drag goes silent
    // with no touchend and no touchcancel, which is exactly what the phone
    // reported. Listening on the target itself keeps receiving them.
    let touchNode: Element | null = null;
    const handled = new WeakSet<Event>();
    // The frame's capture listener and the target's own listener both fire
    // while the node is attached; this keeps a gesture from counting twice.
    const first = (e: Event) => { if (handled.has(e)) return false; handled.add(e); return true; };
    let touchId: number | null = null;
    let touchY: number | null = null;
    const ourTouch = (list: TouchList) => {
      if (touchId == null) return null;
      for (let i = 0; i < list.length; i++) if (list[i].identifier === touchId) return list[i];
      return null;
    };
    const inList = (list: TouchList, id: number) => {
      for (let i = 0; i < list.length; i++) if (list[i].identifier === id) return true;
      return false;
    };
    let residual = 0;        // px of gesture not yet worth a whole row
    let glideFrame = 0;
    // Speed at release, measured on OUR clock over a trailing window.
    //
    // `e.timeStamp` cannot be used for this. WebKit delivers several touchmoves
    // within one frame carrying the SAME timeStamp, so the per-event `dt` was 0
    // and a `dt >= 4` guard rejected every sample: velocity stayed 0, nothing
    // ever coasted, and each gesture stopped dead where the finger stopped.
    // That guard was right to distrust a 2ms gap — dividing a coalesced jump by
    // it would launch the glide through the whole buffer — but the fix is to
    // stop dividing per event at all.
    //
    // Summing the distance over a short window and dividing ONCE by the elapsed
    // time is correct however the stream arrives: coalesced (one event carrying
    // a frame's travel) and batched (several events with no time between them)
    // both put the same distance in the same window. performance.now() is read
    // here rather than taken from the event, so it measures real elapsed time
    // whatever the event reports.
    // 120ms: long enough that a phone dropping to ~30Hz under load still puts
    // three or four samples in the window, short enough that it reports the
    // speed AT release rather than an average of the whole gesture — and short
    // enough that a finger which stops to rest before lifting empties it, which
    // is what stops a deliberate drag from coasting.
    const VELOCITY_WINDOW_MS = 120;
    const MIN_WINDOW_MS = 8;        // below this the elapsed time is noise
    const MAX_TOUCH_SPEED = 4;      // px/ms — a hand tops out around here
    let samples: { at: number; dy: number }[] = [];
    // Distance strictly BETWEEN the first and last sample over the time between
    // them: the first sample's travel happened before its own timestamp, so it
    // contributes the window's start, not its distance.
    const velocityNow = () => {
      // Trim HERE, not only as samples arrive: a finger that stops and rests
      // before lifting sends no further events, so trimming on arrival alone
      // would leave the pre-pause samples standing and coast on speed the hand
      // no longer had.
      const cutoff = performance.now() - VELOCITY_WINDOW_MS;
      while (samples.length && samples[0].at < cutoff) samples.shift();
      if (samples.length < 2) return 0;
      const elapsed = samples[samples.length - 1].at - samples[0].at;
      if (elapsed < MIN_WINDOW_MS) return 0;
      let distance = 0;
      for (let i = 1; i < samples.length; i++) distance += samples[i].dy;
      const v = distance / elapsed;
      // The same ceiling the per-event clamp enforced, so the glide's reach is
      // unchanged: a real flick still cannot be read as faster than a hand moves.
      return Math.max(-MAX_TOUCH_SPEED, Math.min(MAX_TOUCH_SPEED, v));
    };
    // The scroll area spans every line in the buffer, so its height over that
    // line count is the row height under whichever renderer is attached.
    //
    // Measured once per gesture, not per event. `scrollHeight` is a forced
    // synchronous layout read, and doing one on every touchmove AND every glide
    // frame means ~60 reflows per flick, interleaved with the DOM the renderer
    // is already rewriting as output arrives — the hot path of a gesture is the
    // worst place for it. Both operands also move underneath it: the buffer
    // grows while a pane prints, so recomputing mid-gesture is a changing
    // divisor for no benefit.
    //
    // Pinning it cannot go stale: a row's height is a function of font size and
    // zoom, and neither can change while a finger is down — both arrive as a
    // resize, which clears the cache above. That also keeps `residual` honest,
    // since every remainder within one gesture is carried against one scale.
    const measureCell = () => {
      const lines = term.buffer.active.length;
      const measured = viewport && lines ? viewport.scrollHeight / lines : 0;
      // Keep the last good value if a measurement lands mid-relayout.
      if (measured > 0) cellPx = measured;
      return cellPx;
    };
    const scrollByPixels = (px: number) => {
      const cell = cellPx || measureCell();
      if (!cell) return 0;
      residual += px;
      const rows = Math.trunc(residual / cell);
      if (!rows) return 0;
      residual -= rows * cell;
      userScroll();
      term.scrollLines(rows);
      touchDebug.rows(rows);
      return rows;
    };
    const stopGlide = () => { if (glideFrame) { cancelAnimationFrame(glideFrame); glideFrame = 0; } };
    stopGlideRef.current = stopGlide;
    // Reader mode covers this frame with its own scroller. These listeners sit
    // on .term-host in CAPTURE and preventDefault, so without this guard every
    // drag over the conversation was eaten here and spent on the hidden
    // terminal's scrollback: the trace could not be scrolled back at all on a
    // phone, which is the only place this gesture exists.
    const releaseTouchNode = () => {
      if (!touchNode) return;
      touchNode.removeEventListener('touchmove', onTouchMove, true);
      touchNode.removeEventListener('touchend', onTouchEnd, true);
      touchNode.removeEventListener('touchcancel', onTouchCancel, true);
      touchNode = null;
    };
    const onTouchStart = (e: TouchEvent) => {
      if (modeRef.current === 'reader') return;
      if (!first(e)) return;
      // A second finger landing mid-drag does not start a new gesture, and must
      // not reset the residual or the velocity window under the one in progress.
      //
      // `changedTouches` is what separates that from a reused identifier.
      // Touch.identifier is only unique among CURRENTLY ACTIVE contacts, so once
      // this handler has missed an end — the detached-node case this whole file
      // is about — a later single-finger gesture can arrive carrying the very
      // identifier we still think we own. Chromium does exactly that for
      // sequential taps. Owned identifier in `touches` but NOT in
      // `changedTouches` is our finger still down while another lands, so keep
      // ownership; in `changedTouches` it is a new contact that reused the
      // number, and it has to be allowed to replace stale ownership.
      if (touchId != null && ourTouch(e.touches) && !inList(e.changedTouches, touchId)) return;
      const firstTouch = e.changedTouches[0] || e.touches[0];
      if (!firstTouch) return;
      // Taking ownership, so let go of the previous gesture's node first. It
      // often never delivered an end — that is this whole bug — and leaving its
      // listeners attached would let a stray move or end on an obsolete,
      // detached span act on the gesture that replaced it. Placed after the
      // early returns above so a second finger landing releases nothing.
      releaseTouchNode();
      stopGlide();               // a new touch takes over from any coasting
      samples = [];
      residual = 0;
      measureCell();             // one layout read for the whole gesture
      touchId = firstTouch.identifier;
      touchY = firstTouch.clientY;
      const node = e.target instanceof Element ? e.target : null;
      if (node && node !== frame) {
        touchNode = node;
        node.addEventListener('touchmove', onTouchMove, { passive: false, capture: true });
        node.addEventListener('touchend', onTouchEnd, true);
        node.addEventListener('touchcancel', onTouchCancel, true);
      }
    };
    const onTouchMove = (e: TouchEvent) => {
      if (modeRef.current === 'reader') return;
      if (!first(e)) return;
      if (!e.touches.length) return;
      // Reached us only because we are listening on the detached node itself.
      if (touchNode && !touchNode.isConnected) touchDebug.rescued();
      let touch = ourTouch(e.touches);
      if (!touch) {
        // Not our finger. If we still hold an anchor this is somebody else's
        // hand and is none of our business.
        if (touchId != null) { touchDebug.foreign(); return; }
        // Otherwise the anchor was taken away while a finger kept moving — iOS
        // sends touchcancel when the system claims a gesture, and a stray
        // touchend does the same. Re-acquire and carry on: the cost is this one
        // event's travel, where ignoring it cost the whole rest of the drag.
        touch = e.touches[0];
        touchId = touch.identifier;
        touchY = touch.clientY;
        measureCell();
        touchDebug.reacquire();
        if (e.cancelable) e.preventDefault();
        e.stopImmediatePropagation();
        return;
      }
      const y = touch.clientY;
      if (touchY == null) { touchY = y; return; }
      const deltaY = touchY - y;
      touchY = y;
      touchDebug.seen(deltaY);
      if (deltaY === 0) return;
      // Drop what has aged out, so a finger that paused and then released does
      // not coast on speed it had before the pause.
      const at = performance.now();
      samples.push({ at, dy: deltaY });
      while (samples.length && samples[0].at < at - VELOCITY_WINDOW_MS) samples.shift();
      scrollByPixels(deltaY);
      if (e.cancelable) e.preventDefault(); // keep the page from rubber-banding
      // This listener runs in capture before xterm's listener on the same host.
      // stopPropagation alone would still allow that second handler.
      e.stopImmediatePropagation();
    };
    const onTouchEnd = (e: TouchEvent) => {
      if (!first(e)) return;
      // Only the finger that owns the gesture ends it. A thumb resting on the
      // glass and lifting used to null the anchor and kill the rest of the drag.
      // An event that names no touch at all carries no ownership information,
      // so it ends the gesture rather than being ignored — ignoring it would
      // strand the anchor and swallow the next drag.
      if (touchId != null && e.changedTouches.length && !inList(e.changedTouches, touchId)) return;
      touchId = null;
      touchY = null;
      releaseTouchNode();
      touchDebug.ended();
      const v0 = velocityNow();
      samples = [];
      // A drag that began on the terminal and ended after the switch flipped
      // must not launch anything: the mode is broadcast app-wide, so the flip
      // can come from another pane rather than from this hand.
      if (modeRef.current === 'reader') return;
      // Only a flick coasts. A slow, deliberate drag through history must land
      // exactly where the finger left it — drifting past the line someone was
      // reading is worse than having no momentum at all. 0.4px/ms is about
      // 400px/s: far above a careful drag, far below a real flick.
      if (!viewport || Math.abs(v0) < 0.4) return;
      let v = v0;
      let previous = 0;
      const glide = (now: number) => {
        // Clamp the step so a dropped frame does not teleport the viewport.
        const frame = previous ? Math.min(now - previous, 50) : 16;
        previous = now;
        const before = term.buffer.active.viewportY;
        const rows = scrollByPixels(v * frame);
        v *= 0.95 ** (frame / 16);      // ~5% per 60Hz frame, frame-rate neutral
        // Stop at a standstill, or the moment a requested row does not move the
        // view: that is either end of the buffer, and coasting into it drags.
        if (Math.abs(v) < 0.02 || (rows !== 0 && term.buffer.active.viewportY === before)) {
          glideFrame = 0;
          return;
        }
        glideFrame = requestAnimationFrame(glide);
      };
      glideFrame = requestAnimationFrame(glide);
    };
        const onTouchCancel = (e: TouchEvent) => {
      if (touchId != null && e.changedTouches.length && !inList(e.changedTouches, touchId)) return;
      if (!first(e)) return;
      touchDebug.cancel();
      touchId = null; touchY = null; releaseTouchNode(); samples = []; stopGlide();
    };
    installTouchDebug();   // opt-in; a no-op unless ?touchdebug=1
    frame.addEventListener('touchstart', onTouchStart, { passive: true });
    frame.addEventListener('touchmove', onTouchMove, { passive: false, capture: true });
    frame.addEventListener('touchend', onTouchEnd);
    frame.addEventListener('touchcancel', onTouchCancel);

    connect();

    return () => {
      closedByUs = true;
      if (retry) clearTimeout(retry);
      offBack();
      window.removeEventListener('online', onComeBack);
      window.removeEventListener('focus', onComeBack);
      document.removeEventListener('visibilitychange', onComeBackVisible);
      if (bootTimer) clearTimeout(bootTimer);
      if (resyncTimer) clearTimeout(resyncTimer);
      persistPreview();
      ro.disconnect();
      window.removeEventListener('resize', preserveViewportAnchor);
      window.visualViewport?.removeEventListener('resize', preserveViewportAnchor);
      host.removeEventListener('wheel', userScroll, true);
      host.removeEventListener('pointerdown', onPointerDown, true);
      host.removeEventListener('paste', onPaste, true);
      host.removeEventListener('dragenter', onDragEnter, true);
      host.removeEventListener('dragover', onDragOver, true);
      host.removeEventListener('dragleave', onDragLeave, true);
      host.removeEventListener('drop', onDrop, true);
      document.removeEventListener('copy', onCopy, true);
      clearProgramCopy();
      frame.removeEventListener('touchstart', onTouchStart);
      frame.removeEventListener('touchmove', onTouchMove, true);
      frame.removeEventListener('touchend', onTouchEnd);
      frame.removeEventListener('touchcancel', onTouchCancel);
      // The frame's listeners are not the only ones: a gesture in flight holds
      // listeners on its own node, which outlives this effect when the node was
      // already detached. Without this, switching to reader mode or unmounting
      // mid-drag leaves callbacks that would reach a disposed terminal.
      releaseTouchNode();
      stopGlide();
      window.removeEventListener('focus', onReturn);
      document.removeEventListener('visibilitychange', onVisible);
      dataSub.dispose();
      keySub.dispose();
      scrollSub.dispose();
      selSub.dispose();
      try { ws?.close(); } catch { /* ignore */ }
      term.dispose();
      termRef.current = null;
      resyncRef.current = () => {};
      revealRef.current = () => {};
      reconcileScrollRef.current = () => {};
      claimRef.current = () => {};
      uploadImagesRef.current = () => {};
      if (imageStatusTimerRef.current) window.clearTimeout(imageStatusTimerRef.current);
    };
  }, [session.id, terminalBuilt]);

  // Switch theme live without tearing down the terminal / connection.
  useEffect(() => {
    if (termRef.current) termRef.current.options.theme = THEMES[theme];
  }, [theme]);

  // Font size and PTY geometry move together. The controller asks the server
  // for the grid that actually fits this pane; the confirmed grid then resizes
  // every viewer in order with the PTY output stream.
  useEffect(() => {
    const t = termRef.current;
    if (!t) return;
    const changed = previousZoomRef.current !== zoom;
    previousZoomRef.current = zoom;
    // Zoom is an explicit interaction outside the terminal element. If this
    // pane is a watcher, take the geometry lease before reporting its newly
    // fitted size; otherwise only the local glyphs grow and the canonical grid
    // remains too large, clipping the bottom/right of the pane.
    if (changed && active) claimRef.current();
    t.options.fontSize = Math.round((13 * zoom) / 100);
    if (active) resyncRef.current();
  }, [zoom, active]);

  // A retained pane can receive output while display:none. Reconcile xterm's
  // logical and DOM scroll positions as soon as any cached tile becomes visible,
  // including non-focused panes in a group. Coming out from under the reader
  // also re-reports its size: requests are held while reading, and the window
  // may have changed meanwhile (the server ignores a non-controller's report).
  useLayoutEffect(() => {
    if (!reading) revealRef.current();
  }, [reading]);
  useLayoutEffect(() => {
    if (!visible || reading) return;
    reconcileScrollRef.current();
    resyncRef.current();
  }, [visible, reading]);

  // Move keyboard focus into the terminal whenever this pane becomes the active
  // one (e.g. selected from the sidebar, or newly created).
  useEffect(() => {
    if (!active || reading) return;
    // A retained pane may have spent time under display:none. Reclaim and
    // remeasure only after its grid cell has layout again; hidden panes never
    // get to resize the canonical PTY.
    const t = setTimeout(() => {
      claimRef.current();
      resyncRef.current();
      focusTerm();
    }, 0);
    return () => clearTimeout(t);
  }, [active, reading]);

  // The first switch to the reader should paint text, not wait for the network.
  // Once the terminal is up, read the reader's first window into its store —
  // only for an agent pane that is being looked at, and only once (the store
  // keeps it): one bounded tail read, no polling and no history fill.
  useEffect(() => {
    if (!active || reading || readerBuilt || !canRender || isRemote(session.cli)) return;
    const timer = setTimeout(() => prewarmConversation(session.id), READER_PREWARM_MS);
    return () => clearTimeout(timer);
  }, [active, reading, readerBuilt, canRender, session.id, session.cli]);

  // Cancel terminal-only interactions on a surface switch.
  useEffect(() => {
    // The glide too: a flick left coasting under the reader keeps moving a
    // viewport nobody can see, and no touch can catch it — the handler that
    // would stop it now stands down in this mode.
    if (reading) {
      termRef.current?.blur();
      stopGlideRef.current();
      imageUploadAbortRef.current?.abort();
    }
    else if (focused) termRef.current?.focus();
  }, [reading, focused]);

  // Focused panes tint toward THEIR agent's brand color, not the app accent.
  const tint = cli?.color;
  const [interrupting, setInterrupting] = useState(false);
  const [interruptedTurn, setInterruptedTurn] = useState<string | null>(null);
  const [interruptError, setInterruptError] = useState('');
  const sharedTask = !!(session.codexShared || session.codexSharedOnly);
  const [reconnecting, setReconnecting] = useState(false);
  const [reconnectedKey, setReconnectedKey] = useState<string | null>(null);
  const autoRecoveryAttempt = useRef<string | null>(null);
  const recoveryInFlight = useRef(false);
  const reconnectTask = async () => {
    if(!session.recoveryKey || recoveryInFlight.current || reconnectedKey===session.recoveryKey)return;
    recoveryInFlight.current=true;
    setReconnecting(true);setInterruptError('');
    try {await api.reconnectSession(session.id,session.recoveryKey);setReconnectedKey(session.recoveryKey);}
    catch(error){setInterruptError(error instanceof Error ? error.message : 'Could not reconnect. Refresh the task.');}
    finally {recoveryInFlight.current=false;setReconnecting(false);}
  };
  // Opening a saved Reader restores its verified native settings. Hidden panes
  // and archived views stay passive. One attempt per disconnect; an error keeps
  // the explicit retry button instead of creating a background retry loop.
  useEffect(() => {
    if (!session.recoveryKey) {
      autoRecoveryAttempt.current=null;setReconnectedKey(null);return;
    }
    const attempt=session.id+":"+session.recoveryKey;
    if (!sharedTask || !reading || visible===false || !active || session.archivedAt
        || autoRecoveryAttempt.current===attempt || recoveryInFlight.current) return;
    autoRecoveryAttempt.current=attempt;
    void reconnectTask();
  }, [session.id, session.recoveryKey, session.archivedAt, sharedTask, reading, visible, active]);
  const interruptTurn = async () => {
    const turnId = session.interruptTurnId;
    if (!turnId || interrupting || interruptedTurn === turnId) return;
    setInterrupting(true); setInterruptError('');
    try { await api.interruptSession(session.id, turnId); setInterruptedTurn(turnId); }
    catch (error) { setInterruptError(error instanceof Error ? error.message : 'Could not interrupt. Refresh the task.'); }
    finally { setInterrupting(false); }
  };
  useEffect(() => { setInterruptError(''); }, [session.interruptTurnId]);
  const pathLabel = workspaceLabel(session.path);
  const group = groupLabel(groupName);
  return (
    <FileLinkScope session={session.id}>
    <div
      className={`slot${focused ? ' focused' : ''}`}
      style={focused && tint ? { borderColor: `color-mix(in srgb, ${tint} 45%, var(--border))` } : undefined}
      onMouseDown={() => onFocus?.()}
    >
      {/* preventDefault so clicking the (non-focusable) header keeps keyboard
          focus in the terminal instead of the browser blurring it — except when
          the header doubles as a drag handle, where it would block dragstart. */}
      <div
        className={`pane-head${dragId ? ' draggable' : ''}`}
        style={focused && tint ? { background: `color-mix(in srgb, ${tint} 8%, var(--panel))` } : undefined}
        draggable={!!dragId}
        onDragStart={dragId ? (e) => { e.dataTransfer.setData('text/plain', dragId); e.dataTransfer.effectAllowed = 'move'; onDragActive?.(true); } : undefined}
        onDragEnd={dragId ? () => onDragActive?.(false) : undefined}
        onMouseDown={(e) => { if (!dragId) e.preventDefault(); onFocus?.(); focusTerm(); }}
      >
        <div className="ph-left">
          {onBack && (
            // Sits in the header rather than in a bar of its own above it: a
            // phone pays for that bar in the one dimension the terminal needs.
            <button
              className="mini-btn ph-back"
              title="Back to list"
              aria-label="Back to list"
              draggable={false}
              onMouseDown={(e) => e.stopPropagation()}
              onClick={(e) => { e.stopPropagation(); onBack(); }}
            >
              <BackGlyph />
            </button>
          )}
          <StateLogo
            cli={session.cli} state={deliveryMark(session)} size={16} tint={tint}
            title={deliveryTitle(session) || `${STATE_LABEL[session.state]} · ${conn}`}
          />
          {/* Where the agent runs, beside what it is. It was on the right, in
              among the controls; it is not a control. Still hidden on a phone —
              moving it did not create room — where the `i` panel carries it
              instead (see TraceInfo's Folder line). */}
          <span className="ph-path" title={pathLabel}>{pathLabel}</span>
          {(session.model || session.effort) && (
            <span className="ph-model" title="Model and effort chosen when this agent was created">
              {[session.model, session.effort].filter(Boolean).join(' · ')}
            </span>
          )}
        </div>
        {editing ? (
          <input
            className="ph-title-input" autoFocus value={draft}
            onMouseDown={(e) => e.stopPropagation()}
            onChange={(e) => setDraft(e.target.value)}
            onBlur={commitName}
            onKeyDown={(e) => { if (e.key === 'Enter') commitName(); if (e.key === 'Escape') setEditing(false); }}
          />
        ) : (
          // Two spans, not one string: the group is a prefix that must give way
          // before the agent's own name does (see .ph-group in styles.css), and
          // the rename below still edits the name alone.
          <span
            className="ph-title"
            title={`${sessionTitle(session.name, groupName)} · ${pathLabel} · double-click to rename`}
            onDoubleClick={() => { setDraft(session.name); setEditing(true); }}
          >
            {group && <span className="ph-group">[{group}]</span>}
            <span className="ph-name">{session.name}</span>
            {sharedCodex && <span className="s-help" title="Same Codex conversation in Reader, terminal and on your phone.">Shared</span>}
          </span>
        )}
        <div className="ph-right">
          {/* One style for all four: no boxes, one size, even spacing (.ph-btn).
              The attachment picker belongs to whichever view is showing — the
              terminal's insert flow, or the reader's composer, which registers
              its own opener below. */}
          {attach && (
            <button
              className="ph-btn ph-image"
              title={attach.reason || 'Attach files'}
              aria-label="Attach files"
              disabled={attach.disabled}
              draggable={false}
              onMouseDown={(event) => event.stopPropagation()}
              onClick={(event) => { event.stopPropagation(); attach.open(); }}
            >
              <svg viewBox="0 0 18 18" aria-hidden="true">
                <path d="M6.2 9.7 10.8 5a2.5 2.5 0 0 1 3.6 3.5l-6.2 6.3a4 4 0 0 1-5.7-5.7l6-6" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
              </svg>
            </button>
          )}
          {supportsAttachments && !reading && (
            <input
              ref={imagePickerRef}
              className="image-file-input"
              type="file"
              multiple
              disabled={!canAttachFiles}
              onChange={(event) => {
                uploadImagesRef.current(Array.from(event.currentTarget.files || []));
                event.currentTarget.value = '';
              }}
            />
          )}
          {/* Search searches the TRANSCRIPT, so it is offered where there is one
              to search. Closing it clears the query — a search filters the
              reader to matching turns, and leaving that filter in place with no
              visible search box is a reader that looks broken. */}
          {reading && (
            <button
              className={`ph-btn ph-search${searchOpen ? ' on' : ''}`}
              title={searchOpen ? 'Hide search' : 'Search this conversation'}
              aria-label={searchOpen ? 'Hide search' : 'Search this conversation'}
              aria-expanded={searchOpen}
              draggable={false}
              onMouseDown={(event) => event.stopPropagation()}
              onClick={(event) => { event.stopPropagation(); setSearchOpen((open) => !open); }}
            >
              <SearchGlyph />
            </button>
          )}
          {!isRemote(session.cli) && (
            <TraceInfo
              session={session}
              facts={reading ? readerFacts : undefined}
              turnsLoaded={reading ? readerLoaded : undefined}
              folder={pathLabel}
              onShare={onShare}
            />
          )}
          {sharedTask && !session.archivedAt && session.recoveryKey && (
            <button className="ph-btn" title="Reconnect saved task — no message will be resent" aria-label="Reconnect task"
              disabled={reconnecting || reconnectedKey===session.recoveryKey} onMouseDown={e=>e.stopPropagation()}
              onClick={e=>{e.stopPropagation();void reconnectTask();}}><RefreshGlyph /></button>
          )}
          {sharedTask && !session.archivedAt && session.interruptTurnId && (
            <button className="ph-btn ph-interrupt" title="Interrupt current turn — keep the conversation"
              aria-label="Interrupt current turn" disabled={interrupting || interruptedTurn === session.interruptTurnId}
              onMouseDown={e => e.stopPropagation()}
              onClick={e => { e.stopPropagation(); void interruptTurn(); }}><StopGlyph /></button>
          )}
          {onOpenBoard && (
            <button
              className="ph-btn"
              title="Open this agent in Msgboard"
              aria-label="Open in Msgboard"
              draggable={false}
              onMouseDown={(e) => e.stopPropagation()}
              onClick={(e) => { e.stopPropagation(); onOpenBoard(); }}
            >
              <BoardGlyph />
            </button>
          )}
          <button className="ph-btn ph-close" title={sharedTask ? "Close view — work continues" : "Close"} aria-label={sharedTask ? "Close view" : "Close"} onClick={(e) => { e.stopPropagation(); onClose(); }}><CloseGlyph /></button>
        </div>
      </div>
      <DeprecatedNotice
        banner
        note={deprecationNote(cli) || (cliRemoved ? `CLI '${session.cli}' is no longer supported on this Space. Inspect its workspace files or archive/delete this session.` : null)}
      />
      {interruptError && <div className="cxv-note" role="alert">{interruptError}</div>}
      {interruptedTurn && interruptedTurn === session.interruptTurnId && <div className="cxv-note" role="status">Interruption requested…</div>}
      {/* `reading` releases the frame's touch-action: the phone rule pins it to
          `none` so the drag handler above owns terminal panning, and that also
          forbids the browser from panning anything nested inside — including
          the reader's own scroller. */}
      {/* Both surfaces share one grid cell. Whichever is not being read stays
          laid out at full size but invisible and inert, so switching keeps the
          terminal's grid and both scroll positions exactly as they were — no
          refit, no reattach, no refetch (.surface-off in styles.css). */}
      <div className={`term-host${reading ? ' reading' : ''}${imageDrop && !reading ? ' image-drop' : ''}`} ref={frameRef}>
        {terminalBuilt && (
          <div className={`term-fill${reading ? ' surface-off' : ''}`} ref={hostRef}
            aria-hidden={reading || undefined} {...(reading ? INERT : {})} />
        )}
        {readerBuilt && (
          // The zoom is one number for both modes: the terminal spends it on its
          // font size, the reader on --cx-base — the size every type size in the
          // conversation grammar is expressed against (conversation.css). Same
          // 13px at 100%, so the two forms of the same session read alike.
          <div
            className={`pane-reader${readerShown ? '' : ' surface-off'}`}
            style={{ '--cx-base': `${(13 * zoom) / 100}px`, flexDirection: 'column' } as CSSProperties}
            aria-hidden={!readerShown || undefined}
            {...(readerShown ? {} : INERT)}
            onMouseDown={(e) => e.stopPropagation()}
          >
            <ConversationView
              session={session}
              // A kept reader under the terminal does no work: no polling, no
              // history fill, and it cannot acknowledge a reply nobody can see.
              paused={!readerShown}
              isMobile={isMobile}
              searchOpen={searchOpen}
              onCloseSearch={() => setSearchOpen(false)}
              onAttachPicker={setReaderAttach}
              onHead={(head) => { setReaderFacts(head); setReaderLoaded(head?.loaded); }}
              seen={readerShown ? seen : undefined}
            />
          </div>
        )}
      </div>
      {/* The header starts this flow, but xterm has no Agent Manager draft row
          for operational chips. Keep progress and recovery over the terminal
          itself, below the compact attach/search/info/close cluster. */}
      {imageStatus && !reading && (
        <div
          className={`term-image-status ${imageStatus.kind}${pendingInsert.length || imageUploadCancelable ? ' has-action' : ''} mono`}
          role={imageStatus.kind === 'error' ? 'alert' : 'status'}
          aria-live={imageStatus.kind === 'error' ? 'assertive' : 'polite'}
        >
          <span>{imageStatus.text}</span>
          {imageUploadCancelable && (
            <button type="button" onClick={() => imageUploadAbortRef.current?.abort()}>cancel</button>
          )}
          {pendingInsert.length > 0 && (
            <>
              <button type="button" onClick={retryTerminalInsert} disabled={imageUploadBusy || conn !== 'connected' || !hasInputControl}>retry</button>
              <button type="button" onClick={discardTerminalInsert} disabled={imageUploadBusy}>remove</button>
            </>
          )}
        </div>
      )}
      {programCopy && !reading && visible !== false && (
        // Never more than this pane's own notice: the operator sees which
        // session asked, how much, and what, before any of it is copied.
        <div className={`term-program-copy${programCopy.copied ? ' copied' : ''}${isMobile && conn === 'connected' ? ' above-bar' : ''} mono`} role="status" aria-live="polite"
          onPointerDown={(e) => e.stopPropagation()}>
          {programCopy.copied ? <span className="tpc-head">copied</span> : (
            <>
              <button type="button" className="tpc-copy" onClick={() => { copyProgramText(); focusTerm(); }}
                title="Copy this to the clipboard">
                <span className="tpc-head">{session.name} wants to copy {clipboardSize(programCopy.text)} · {isMobile ? 'tap' : '⌘C or click'} to copy</span>
                <span className="tpc-text">{clipboardPreview(programCopy.text)}</span>
              </button>
              <button type="button" className="tpc-x" aria-label="Dismiss copy" onClick={() => { clearProgramCopy(); focusTerm(); }}>
                <CloseGlyph />
              </button>
            </>
          )}
        </div>
      )}
      {isMobile && conn === 'connected' && !reading && (
        // Control keys the phone keyboard lacks — needed for TUI menus (model
        // pickers, etc.). preventDefault keeps terminal focus so the keyboard
        // stays up; the send also refocuses the terminal.
        <div className="term-keybar mono" onPointerDown={(e) => e.preventDefault()}>
          {([
            ['esc', '\x1b'], ['tab', '\t'],
            ['←', '\x1b[D'], ['↑', '\x1b[A'], ['↓', '\x1b[B'], ['→', '\x1b[C'],
            ['⏎', '\r'], ['^C', '\x03'],
          ] as [string, string][]).map(([label, seq]) => (
            <button
              key={label}
              className="tk-btn"
              onPointerDown={(e) => { e.preventDefault(); e.stopPropagation(); sendKeyRef.current(seq); focusTerm(); }}
            >{label}</button>
          ))}
          {/* Unlike the key buttons this must NOT preventDefault: the clipboard
              read needs a real click gesture. stopPropagation keeps the bar's
              own preventDefault (which preserves terminal focus) off this one. */}
          <button
            className="tk-btn tk-paste"
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => { e.stopPropagation(); requestPaste(); }}
          >paste</button>
        </div>
      )}
      {!reading && pasteOpen && (
        // Reached when the clipboard read was blocked (cross-origin iframe) or
        // came back empty. The textarea is the whole point: long-press inside it
        // and the OS offers Paste, which fires a `paste` event we can read.
        <div className="term-paste" onPointerDown={(e) => e.stopPropagation()}>
          <textarea
            className="tp-input mono"
            autoFocus
            rows={1}
            // The instruction lives IN the field, because the field IS the
            // target and a separate hint line only raised the question "below
            // what?". Focusing it makes iOS/Android offer Paste on their own
            // (that callout is what usually gets tapped); long-press is the
            // manual backup when they don't.
            placeholder="tap Paste — or long-press here"
            onPaste={(e) => {
              const files = filesFromTransfer(e.clipboardData);
              if (supportsAttachments && files.length) {
                e.preventDefault(); setPasteOpen(false); uploadImagesRef.current(files);
                return;
              }
              const text = e.clipboardData.getData('text/plain');
              if (text) { e.preventDefault(); commitPaste(text); }
            }}
            // Typed text (or a paste some browsers deliver as plain input) still
            // needs a way out; Enter sends, Shift+Enter keeps the newline.
            onKeyDown={(e) => {
              if (e.key === 'Escape') { setPasteOpen(false); focusTerm(); }
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                commitPaste((e.target as HTMLTextAreaElement).value);
              }
            }}
          />
          <button className="tp-x" onClick={() => { setPasteOpen(false); focusTerm(); }}>cancel</button>
        </div>
      )}
      {/* Terminal connection states belong only to the terminal surface. */}
      {!reading && booting && preview && conn !== 'exited' && (
        <div className="term-preview mono" aria-label="Restoring terminal">
          <pre style={{ fontSize: `${Math.round((13 * zoom) / 100)}px` }}>{preview.rows.join('\n')}</pre>
          <span>restoring last view…</span>
        </div>
      )}
      {!reading && booting && !preview && conn !== 'exited' && conn !== 'refused' && (
        <div className="term-boot mono">
          {conn === 'connecting' ? 'connecting' : `starting ${cli?.label || session.cli}`}<span className="et-cursor" />
        </div>
      )}
      {!reading && conn === 'refused' && (
        <div className="term-exit mono" role="status">
          <div className="tx-row">
            <span>{refusedReason || `CLI '${session.cli}' is no longer supported on this Space.`}</span>
          </div>
        </div>
      )}
      {!reading && conn === 'paused' && (
        <div className="term-exit mono" role="status">
          <div className="tx-row">
            <span>Terminal connection paused. Check your connection and app origin settings.</span>
            <button className="tx-btn" onMouseDown={(e) => e.stopPropagation()}
              onClick={(e) => { e.stopPropagation(); reconnectRef.current(); }}>retry connection</button>
          </div>
        </div>
      )}
      {!reading && conn === 'offline' && (
        <div className="term-exit mono" role="status">
          <div className="tx-row">
            <span>Server unreachable. The terminal reconnects as soon as it answers again.</span>
            <button className="tx-btn" onMouseDown={(e) => e.stopPropagation()}
              onClick={(e) => { e.stopPropagation(); reconnectRef.current(); }}>retry now</button>
          </div>
        </div>
      )}
      {!reading && conn === 'exited' && (
        <div className="term-exit mono">
          <div className="tx-row">
            <span>{cli?.label || session.cli} stopped · output preserved</span>
            <button
              className="tx-btn"
              onMouseDown={(e) => e.stopPropagation()}
              onClick={(e) => { e.stopPropagation(); reconnectRef.current(true); }}
            ><RefreshGlyph /> restart</button>
          </div>
        </div>
      )}
    </div>
    </FileLinkScope>
  );
}
