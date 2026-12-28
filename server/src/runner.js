import { assertCodexLaunchAllowed, boundOrUnknown, sharedBinding, bindingIfKnown } from './codex-launch-policy.js';
import { fileURLToPath } from 'node:url';
import { ApiError } from './api-errors.js';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import pty from 'node-pty';
import { dismissCodexUpdatePrompt, trustAgyWorkspace, trustCodexWorkspace, trustWorkspaceDir } from './first-run.js';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { remoteState, setPaused } from './remote.js';
import { fxSessionForPid } from './fx-process.js';
import { cliById, cliVersion, isRemote, launchFlags, INTERNAL_HOST, PORT, STATE_DIR, WORKSPACES_DIR } from './config.js';
import { update, list } from './sessions.js';
import { captureOpencodeSession, opencodeSessionExists, opencodeSessionInfo, readTrace,
  captureFxSession } from './traces.js';
import { AGY_ID, agyConversationForPid, agyWaitingStep, captureAgyConversation } from './antigravity.js';
import {
  buildPaletteIndex, snapshotToRestoreAnsi, styledSnapshotLines, textColumns,
} from './snapshot.js';
import {
  createTerminalHistoryCheckpoint, loadTerminalHistory, TERMINAL_HISTORY_VERSION,
  traceHistoryLines,
} from './history-store.js';
import { createTerminalModeTracker } from './terminal-modes.js';
import { createInputRequiredTracker } from './input-required.js';
import { withCpuHints } from './resources.js';

// libghostty-vt ships prebuilts for linux x64/arm64 and macOS arm64. Loading it
// is guarded so a platform without a prebuilt still boots and says so, rather
// than taking the whole app down.
let ghostty = null;
export let ghosttyError = null;
try {
  ghostty = await import('@coder/libghostty-vt-node');
  buildPaletteIndex(ghostty.createTerminal);
} catch (err) {
  ghosttyError = String(err && err.message ? err.message : err);
  console.error('[runner] libghostty-vt unavailable:', ghosttyError);
}

// AM_CLAUDE_MODEL_PROBE lets this server start the signed-in Claude Code to
// read its model picker (model-catalog.js). A session must not pass that on
// to a test or dev server it starts, so it is not part of a session's env.
const { AM_CLAUDE_MODEL_PROBE: _probe, ...SERVER_ENV } = process.env;
// Every session's env starts from this, so the CPU-count hints for
// quota-limited containers (resources.js) reach every CLI and shell.
export const TERM_ENV = withCpuHints({
  ...SERVER_ENV,
  TERM: 'xterm-256color',
  COLORTERM: 'truecolor',
  LANG: process.env.LANG || 'C.UTF-8',
});

// Resolve app-owned helpers from the checkout rather than assuming the Docker
// layout. In the image this is /app/scripts; in a local install it is the
// repository's scripts directory.
const APP_SCRIPTS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'scripts');
const appScript = (name) => path.join(APP_SCRIPTS_DIR, name);

// Single-quote a value for a shell command line. Hoisted from further down so
// the bash launch below can use it as well.
const shq = (t) => `'${String(t).replace(/'/g, `'\\''`)}'`;
const BASHRC = process.env.AM_BASHRC || '/app/session.bashrc';
const AM_USER = process.env.SPACE_AUTHOR_NAME || process.env.AM_USER || os.userInfo().username || 'user';

// Interactive bash that loads our prompt rcfile (bash ignores a missing rcfile,
// so this is safe in local dev where /app/session.bashrc doesn't exist).
// Quoted: AM_BASHRC can point into a checkout whose path contains a space, and
// an unquoted one splits into extra arguments and the shell exits 127.
const bashLaunch = `exec bash --rcfile ${shq(BASHRC)} -i`;
// Exposed for the local-install regression: this command reaches a shell only
// through a PTY, so unquoted-path breakage is otherwise invisible until a Shell
// pane exits 127.
export const __bashLaunchForTest = bashLaunch;

// ---------- session hosts (what replaced tmux) ----------
//
// Every session is one PTY held by THIS process, with a libghostty-vt terminal
// fed from its output. That terminal is the authoritative screen, so:
//
//   * a browser attaching gets canonical history plus a snapshot repaint,
//     instead of asking tmux to redraw and hoping the agent's TUI cooperates;
//   * several browsers can watch the same session, with one explicit input/size
//     controller instead of a one-device-at-a-time disconnect handover;
//   * agent state is a property read rather than a `tmux capture-pane`
//     subprocess per session per poll.
//
// PTYs still end with this process, but canonical scrollback is checkpointed to
// durable storage below and rejoined with the CLI's resumed screen on relaunch.

// Rendered text unchanged for this long means the agent isn't working.
const BUSY_SECS = 4;
// Re-rendering the grid to text on every chunk during a burst is wasteful.
const SAMPLE_THROTTLE_MS = 250;
// A resize makes a TUI repaint itself at the new size. That is presentation,
// not work, so for this long after one the screen is re-baselined rather than
// counted as changed. Short against BUSY_SECS: an agent that really is working
// keeps changing its screen after the window and never drops out of working.
const REPAINT_QUIET_MS = Number(process.env.AM_REPAINT_QUIET_MS || 1000);
// A prompt sent while a resumed TUI is still replaying its screen can be
// discarded, or accept the text but swallow the Enter. Wait for the canonical
// startup repaint and a genuinely quiet screen instead of guessing a boot
// duration in the API layer.
const INPUT_READY_QUIET_MS = Number(process.env.AM_INPUT_READY_QUIET_MS || BUSY_SECS * 1000);
export const INPUT_READY_TIMEOUT_MS = Number(process.env.AM_INPUT_READY_TIMEOUT_MS || 30000);
const INPUT_ECHO_TIMEOUT_MS = Number(process.env.AM_INPUT_ECHO_TIMEOUT_MS || 20000);
// For a CLI whose composer AM can read back (submitConfirmed): how long the
// prompt gets to show there, how long startup may hold the Enter off, and how
// long an Enter gets to take before AM presses again or reports the send failed.
const PASTE_SHOWN_TIMEOUT_MS = Number(process.env.AM_PASTE_SHOWN_TIMEOUT_MS || 10000);
// The cool-off schedule a delivery that has not gone through yet keeps trying
// on, in ms, comma-separated: each entry is one more retry, this long after the
// previous one. A session just woken on a busy box can take far longer than
// one window to become ready or to paint what was typed (2026-11-30: 15 Claude
// panes resumed at once; 14 sends answered input-not-confirmed and the text
// showed up on the line later, unsent). "" turns the retries off.
//  - input-not-ready (nothing typed yet): readiness is waited for again, up to
//    each entry longer, and the whole delivery then goes ahead (index.js).
//  - input-not-confirmed (typed, not yet seen): nothing is typed again; the
//    composer is re-read until each checkpoint, and Enter is pressed only once
//    THIS prompt is positively in the live composer (submitConfirmed).
// The default adds at most 96 s on top of the first window.
export const PROMPT_RETRY_SCHEDULE_MS = parseRetrySchedule(process.env.AM_PROMPT_RETRY_SCHEDULE_MS);
export function parseRetrySchedule(raw, fallback = [1000, 5000, 10000, 20000, 60000]) {
  if (raw === undefined) return fallback;
  const parts = String(raw).split(',').map((v) => v.trim()).filter(Boolean);
  const ms = parts.map(Number);
  if (ms.some((v) => !Number.isFinite(v) || v < 0)) {
    console.warn(`[input] AM_PROMPT_RETRY_SCHEDULE_MS=${JSON.stringify(raw)} is not a list of ms; using the default`);
    return fallback;
  }
  return ms;
}
// Sessions with a delivery between retries. Another prompt to such a session
// is refused (input-line-busy) rather than queued behind up to a minute and a
// half of cool-off — and never typed onto a line that may yet show the first.
const retryPending = new Map();   // session id -> what is pending, for the message
export function beginDeliveryRetry(id, what) { retryPending.set(id, what); }
export function endDeliveryRetry(id) { retryPending.delete(id); }
function refuseWhileRetrying(id) {
  const what = retryPending.get(id);
  if (what) {
    throw new ApiError(409, 'input-line-busy',
      `an earlier prompt to this session is still being delivered (${what}), and sending now could put both on one line. Try again once that delivery has finished.`);
  }
}
const STARTUP_WAIT_MS = Number(process.env.AM_STARTUP_WAIT_MS || 30000);
const SUBMIT_CONFIRM_TIMEOUT_MS = Number(process.env.AM_SUBMIT_CONFIRM_TIMEOUT_MS || 3000);
// A single-line prompt longer than this goes to such a CLI as a paste, not
// typed (typeAndSubmit).
const LONG_LINE_CHARS = 512;
// Bracketed-paste start/end markers, which must not occur inside a paste.
const PASTE_MARKS = /\x1b\[20[01]~/g;
// Despite the Node wrapper's `scrollbackLimit` name, Ghostty's native option is
// a byte budget. Passing a line count such as 20,000 retains only a small native
// allocation (about 700 ordinary rows). Keep the unit explicit at our boundary.
const DEFAULT_SCROLLBACK_BYTES = 64 * 1024 * 1024;
const configuredScrollback = process.env.AM_SCROLLBACK_BYTES === undefined
  ? Number.NaN
  : Number(process.env.AM_SCROLLBACK_BYTES);
const SCROLLBACK_BYTES = Number.isFinite(configuredScrollback) && configuredScrollback >= 0
  ? configuredScrollback
  : DEFAULT_SCROLLBACK_BYTES;
// A layout resize is only worth acting on once it stops changing. ResizeObserver
// fires per animation frame while a window is dragged; coalescing that burst
// avoids repeatedly reflowing the terminal and repeatedly sending SIGWINCH.
const RESIZE_SETTLE_MS = Number(process.env.AM_RESIZE_SETTLE_MS || 120);
// Primary-screen agent TUIs redraw their whole frame after SIGWINCH. Let that
// burst settle in a scratch emulator, then merge its final frame once; streaming
// the raw redraw would turn every overflow row into duplicate history.
const RESIZE_CAPTURE_IDLE_MS = Number(process.env.AM_RESIZE_CAPTURE_IDLE_MS || 80);
const RESIZE_CAPTURE_MAX_MS = Number(process.env.AM_RESIZE_CAPTURE_MAX_MS || 900);
// A resumed agent paints through the same primary-screen protocol as a resize,
// but may pause for seconds between its welcome frame and replayed transcript.
// Keep that transaction distinct from the deliberately short resize debounce:
// committing its first chunk makes every later chunk look like new history.
const STARTUP_CAPTURE_IDLE_MS = Number(process.env.AM_STARTUP_CAPTURE_IDLE_MS || 5000);
const STARTUP_CAPTURE_MAX_MS = Number(process.env.AM_STARTUP_CAPTURE_MAX_MS || 20000);
// Unlike the PTY process, /data survives a Space rebuild. Checkpoint canonical
// scrollback there so deploys and sleeps do not turn a resumed agent into a
// terminal with only its freshly repainted viewport.
const HISTORY_SAVE_MS = Number(process.env.AM_HISTORY_SAVE_MS || 5000);
const HISTORY_DIR = path.join(STATE_DIR, 'terminal-history');
// Claude's resume stream can pause between its welcome frame and replayed
// conversation. Treat that as one startup transaction; hydrating during the
// pause would seed a turn that Claude is about to print itself.
const TRACE_HYDRATE_IDLE_MS = Number(process.env.AM_TRACE_HYDRATE_IDLE_MS || 5000);
const TRACE_HYDRATE_MIN_MS = Number(process.env.AM_TRACE_HYDRATE_MIN_MS || 3000);
// Bound untrusted WebSocket geometry without imposing the old 400x200 ceiling,
// which left visible dead space on high-DPI displays at low zoom levels.
const MIN_COLS = 20;
const MIN_ROWS = 5;
const MAX_COLS = 1000;
const MAX_ROWS = 500;

const hosts = new Map(); // session id -> host
const stopping = new Set();

function djb2(s) {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  return h;
}

export function isRunning(id) {
  return hosts.has(id) && !stopping.has(id);
}

// Every pane this process has launched, by anyone, including ones that have
// since exited. Boot revival starts sessions on a stagger; one the operator
// opened (and perhaps stopped again) before its slot is theirs, and the slot
// must not start it behind their back.
const launched = new Set();
export function launchedThisBoot(id) {
  return launched.has(id);
}

/** This pane's launch identity (AM_RUN_ID), or null when nothing is running. */
export function runIdOf(id) {
  const host = hosts.get(id);
  return host && !stopping.has(id) ? host.runId : null;
}

export function ghosttyReady() {
  return !!ghostty;
}

/**
 * When this session's process was exec'd, or null if nothing is running.
 * A CLI keeps the binary it was launched with, so this is what says whether a
 * pane predates an upgrade.
 */
export function startedAt(id) {
  return hosts.get(id)?.startedAt ?? null;
}

/**
 * Sample the grid's rendered text and record when it last changed.
 *
 * Selecting an agent whose pane is a different size from its PTY resizes it,
 * and the repaint that follows used to read as activity: the agent showed as
 * working for BUSY_SECS although nothing had happened (#242). Inside a resize's
 * quiet window every sample is taken (no throttle), so the repainted screen
 * becomes the new baseline before the window closes.
 */
function sampleScreen(host) {
  const now = Date.now();
  const repaint = now < (host.repaintQuietUntil || 0);
  if (!repaint && host.lastSampleAt && now - host.lastSampleAt < SAMPLE_THROTTLE_MS) {
    // Throttled, but never dropped: the end of a burst is the screen that stays,
    // and a stale signature makes the next harmless chunk (a cursor blink, the
    // reply to a focus report when a pane is clicked) look like a change.
    if (!host.sampleTimer) {
      host.sampleTimer = setTimeout(() => {
        host.sampleTimer = null;
        if (hosts.get(host.id) === host) sampleScreen(host);
      }, SAMPLE_THROTTLE_MS - (now - host.lastSampleAt));
      if (host.sampleTimer.unref) host.sampleTimer.unref();
    }
    return;
  }
  host.lastSampleAt = now;
  let text = '';
  try { text = host.vt.getVisibleText(); } catch { return; }
  const sig = djb2(text);
  if (host.screenSig !== sig) {
    host.screenSig = sig;
    // Until this launch has been given something to do, a change is the CLI
    // starting up, not work: a Claude opened with no prompt paints its banner,
    // status line and notices in bursts that can sit more than BUSY_SECS apart,
    // and each burst flipped it back to working. The launch itself still reads
    // as working for BUSY_SECS (screenChangedAt starts there).
    if (!repaint && host.inputSeen) host.screenChangedAt = now;
  }
}

/** The next REPAINT_QUIET_MS of screen changes are the resize's, not the agent's. */
function quietRepaint(host) {
  host.repaintQuietUntil = Date.now() + REPAINT_QUIET_MS;
}

/**
 * Activity per session, keyed like the old tmux sweep so callers don't change.
 * No subprocess and no memo: the grid is already current, so this is a map build
 * over held sessions.
 */
export function agentInfo() {
  const map = new Map();
  const now = Date.now();
  for (const [id, host] of hosts) {
    const changedAt = host.screenChangedAt || host.startedAt;
    map.set(id, {
      age: Math.round((now - changedAt) / 1000),
      bells: host.bells || 0,
      inputRequired: host.inputRequired.get(),
    });
  }
  return map;
}

/**
 * Map activity + the session's known CLI into a UI state:
 *   working  — screen text is actively changing (thinking / streaming / a command)
 *   waiting  — agent alive but its screen is static → it's your turn
 *   idle     — a plain shell sitting at its prompt
 *   stopped  — no live session
 */
export function deriveState(session, info) {
  if (session.cli === 'files' || session.cli === 'trace') return 'idle'; // passive panels, not processes
  // A remote agent's liveness comes from its polling, not from a pane we can
  // capture — there is no tmux session here to diff.
  if (isRemote(session.cli)) return remoteState(session);
  if (!info) return isRunning(session.id) ? 'idle' : 'stopped';
  if (info.age <= BUSY_SECS) return 'working';
  return session.cli === 'shell' ? 'idle' : 'waiting';
}

/** The visible screen as text, with no browser attached. */
export function peek(id) {
  const host = hosts.get(id);
  if (!host) return null;
  try { return host.vt.getVisibleText(); } catch { return null; }
}

// ---------- the shared grid ----------
//
// A PTY has exactly one geometry. One attached viewer therefore holds a size
// lease (the controller); every other viewer watches the same grid without
// changing it. A watcher can take the lease through an explicit interaction.
// This prevents a phone or background tab from resizing a desktop session merely
// by connecting.

function effectiveGrid(host) {
  return host.controller?.want || { cols: host.cols, rows: host.rows };
}

function preferredGrid(cols, rows, fallback) {
  const c = Number.isFinite(cols) ? Math.round(cols) : fallback.cols;
  const r = Number.isFinite(rows) ? Math.round(rows) : fallback.rows;
  return {
    cols: Math.max(MIN_COLS, Math.min(MAX_COLS, c)),
    rows: Math.max(MIN_ROWS, Math.min(MAX_ROWS, r)),
  };
}

function notifyGrid(host, reset = false) {
  for (const sub of host.subs) {
    sub.onGrid(host.cols, host.rows, host.controller === sub, host.subs.size, reset);
  }
}

function clearCaptureTimers(txn) {
  if (txn.idleTimer) clearTimeout(txn.idleTimer);
  if (txn.maxTimer) clearTimeout(txn.maxTimer);
  txn.idleTimer = null;
  txn.maxTimer = null;
}

function logicalText(lines, cols) {
  let text = '';
  for (let line = 0; line < lines.length; line++) {
    const row = lines[line].text || '';
    text += row;
    // A full terminal row is a soft wrap. Do not insert whitespace: Claude's
    // words can be split at an arbitrary column between snapshots. A shorter
    // row ended with a real line break, which must remain part of the overlap.
    if (textColumns(row) < cols) {
      text += '\n';
    }
  }
  return text;
}

function logicalHistory(text) {
  if (!text) return [];
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  return lines.map((line) => ({ text: line }));
}

function visibleRows(vt) {
  try { return vt.getVisibleText().split('\n').map((text) => ({ text })); } catch { return []; }
}

function longestPrefixOccurrence(pattern, text) {
  const prefix = new Array(pattern.length).fill(0);
  for (let i = 1, matched = 0; i < pattern.length; i++) {
    while (matched && pattern[i] !== pattern[matched]) matched = prefix[matched - 1];
    if (pattern[i] === pattern[matched]) matched++;
    prefix[i] = matched;
  }
  let matched = 0, best = 0, bestEnd = -1;
  for (let i = 0; i < text.length; i++) {
    while (matched && text[i] !== pattern[matched]) matched = prefix[matched - 1];
    if (text[i] === pattern[matched]) matched++;
    if (matched > best) { best = matched; bestEnd = i; }
    if (matched === pattern.length) matched = prefix[matched - 1];
  }
  return { length: best, end: bestEnd };
}

/**
 * Merge a primary-screen repaint into the fullest transcript seen so far.
 *
 * A growing pane can reveal an archived suffix after a fresh welcome/header,
 * so the overlap may occur inside the repaint rather than at its first byte.
 * Searching the reversed strings finds the longest archive suffix anywhere in
 * the repaint in linear time. The repaint prefix is inserted before that
 * suffix, preserving a header without retaining two copies of the turns.
 */
export function mergeRepaintArchive(base, repaint) {
  if (!base) return repaint;
  if (!repaint) return base;
  if (!base.trim()) return repaint;
  if (!repaint.trim()) return base;
  const reverse = (text) => {
    let result = '';
    for (let i = text.length - 1; i >= 0; i--) result += text[i];
    return result;
  };
  // Shape 1: an archive suffix is revealed after a freshly painted header.
  const suffix = longestPrefixOccurrence(
    reverse(base.slice(-repaint.length)), reverse(repaint),
  );
  // Shape 2: the repaint starts in the archive, then replaces its volatile
  // footer (dimensions, status line, prompt chrome) with the new one.
  const prefix = longestPrefixOccurrence(repaint.slice(0, base.length), base);
  const minimum = Math.min(12, base.trim().length, repaint.trim().length);
  if (Math.max(suffix.length, prefix.length) < minimum) return base + repaint;
  if (prefix.length > suffix.length) {
    const baseOffset = prefix.end - prefix.length + 1;
    return base.slice(0, baseOffset) + repaint;
  }
  const repaintOffset = repaint.length - 1 - suffix.end;
  return repaint.slice(0, repaintOffset) + base
    + repaint.slice(repaintOffset + suffix.length);
}

/**
 * Replace the archive's old visible tail with a new repaint.
 *
 * Resize output is presentation, never appended terminal output. Match the
 * longest prefix of the new visible grid inside the archive; everything before
 * that point is the hidden prefix, and the new grid replaces everything after
 * it (including dimension-dependent status/footer text).
 */
export function repaintArchiveView(archive, visible, fallbackHistory = '') {
  if (!visible) return { archive, history: logicalHistory(archive) };
  const leading = visible.match(/^(?:[ \t]*\n)*/)?.[0].length || 0;
  const candidate = visible.slice(leading);
  let match = candidate ? longestPrefixOccurrence(candidate, archive) : { length: 0, end: -1 };

  // A few shared characters are not a safe repaint boundary in a substantial
  // screen. Claude's randomized status lines, for example, all begin with
  // "Worked for ". Anchoring a fresh screen there can retain the old turn that
  // precedes a later status line, then append that same turn again. Require a
  // meaningful overlap for long screens, while still accepting complete short
  // prompts in small panes.
  const archiveContentLength = archive.trim().length;
  const confidence = (tail) => Math.min(
    64,
    archiveContentLength,
    Math.max(12, Math.floor(tail.trim().length / 2)),
  );
  let minimum = confidence(candidate);

  // A repaint may start with one volatile row before its stable transcript.
  // If the first row offers only a weak match, advance by logical lines until
  // the first substantial overlap is found. The visible grid is bounded to 500
  // rows, and the cap keeps a maliciously fragmented screen from repeatedly
  // scanning a large archive.
  if (match.length < minimum) {
    let offset = 0;
    for (let attempts = 0; attempts < 32;) {
      const newline = candidate.indexOf('\n', offset);
      if (newline < 0) break;
      offset = newline + 1;
      const tail = candidate.slice(offset);
      if (!tail.trim()) break;
      const nextBreak = tail.indexOf('\n');
      const firstLine = tail.slice(0, nextBreak < 0 ? undefined : nextBreak);
      if (firstLine.trim().length < 12) continue;
      attempts++;
      const next = longestPrefixOccurrence(tail, archive);
      const nextMinimum = confidence(tail);
      if (next.length >= nextMinimum) {
        match = next;
        minimum = nextMinimum;
        break;
      }
    }
  }
  let history = fallbackHistory;
  if (match.length >= minimum && minimum > 0) {
    const archiveOffset = match.end - match.length + 1;
    history = archive.slice(0, archiveOffset);
  }
  return { archive: history + visible, history: logicalHistory(history) };
}

function terminalArchive(vt, snap) {
  return logicalText([...(snap.scrollbackLines || []), ...visibleRows(vt)], snap.cols);
}

const MAX_HISTORY_STYLES = 50_000;

function learnHistoryStyles(host, vt, snap) {
  if (!host.historyStyles || typeof vt.formatHtml !== 'function') return;
  const visibleHasStyle = (snap.cells || []).some((cell) => cell.bold || cell.italic
    || cell.underline || cell.foreground || cell.background);
  if (!visibleHasStyle && host.historyStyles.size === 0) return;
  let styled;
  try { styled = styledSnapshotLines(snap, vt.formatHtml()); } catch { return; }
  for (const line of [...styled.rows, ...styled.logical]) {
    if (!line.text || !line.ansi) continue;
    // Refresh insertion order so frequently repainted transcript rows survive
    // the bounded cache while old one-off status lines age out.
    host.historyStyles.delete(line.text);
    host.historyStyles.set(line.text, line.ansi);
  }
  while (host.historyStyles.size > MAX_HISTORY_STYLES) {
    host.historyStyles.delete(host.historyStyles.keys().next().value);
  }
}

function withHistoryStyles(host, lines) {
  return (lines || []).map((line) => {
    const ansi = line.ansi || host.historyStyles?.get(line.text || '');
    return ansi ? { ...line, ansi } : line;
  });
}

function styledSnapshot(host, vt, snap) {
  learnHistoryStyles(host, vt, snap);
  return { ...snap, scrollbackLines: withHistoryStyles(host, snap.scrollbackLines) };
}

// A Ghostty snapshot restores the rendered grid. Append the interaction modes
// observed on the PTY so a newly attached xterm also behaves like the terminal
// that saw the TUI start (mouse reporting, bracketed paste, cursor-key mode…).
function viewerRestoreAnsi(host, vt, snap) {
  return snapshotToRestoreAnsi(styledSnapshot(host, vt, snap))
    + host.terminalModes.restoreAnsi();
}

/**
 * Commit one captured agent repaint without duplicating its overflow rows.
 *
 * The pre-resize scrollback boundary and final repaint are merged once, then
 * both the server terminal and every viewer are restored from that same state.
 * Shell sessions never use this path.
 */
function finishCapturedGrid(host, txn) {
  if (host.resizeCapture !== txn) return;
  host.resizeCapture = null;
  clearCaptureTimers(txn);

  let snap = null;
  let replacement = null;
  let committedArchive = null;
  if (txn.sawData) {
    try { snap = txn.vt.snapshot({ includeCells: true, includeScrollback: true }); } catch {}
    if (snap) {
      try {
        learnHistoryStyles(host, txn.vt, snap);
        const visible = visibleRows(txn.vt);
        const visibleText = logicalText(visible, txn.cols);
        const view = repaintArchiveView(txn.archive, visibleText, txn.fallbackHistory);
        committedArchive = view.archive;
        replacement = ghostty.createTerminal({
          cols: txn.cols,
          rows: txn.rows,
          scrollbackLimit: SCROLLBACK_BYTES,
        });
        replacement.feed(snapshotToRestoreAnsi({
          ...snap, scrollbackLines: withHistoryStyles(host, view.history),
        }));
      } catch (error) {
        console.error('[runner] resize capture commit', error && error.message);
        try { replacement?.dispose(); } catch {}
        replacement = null;
        snap = null;
      }
    }
  }

  try {
    if (!snap) {
      // The foreground process ignored SIGWINCH. Ordinary reflow is the only
      // faithful outcome because no repaint exists to replace the old screen.
      host.vt.resize(txn.cols, txn.rows);
      host.cols = txn.cols;
      host.rows = txn.rows;
      host.repaintArchive = null;
      quietRepaint(host);
      notifyGrid(host, false);
    } else {
      const previous = host.vt;
      host.vt = replacement;
      host.cols = txn.cols;
      host.rows = txn.rows;
      // The archive retains the full transcript even when a wide grid exposes
      // all of it and therefore needs no scrollback. A later narrow repaint can
      // derive the hidden prefix again instead of losing the oldest rows.
      host.repaintArchive = committedArchive;
      // Reset and restore one canonical snapshot. Keeping a browser's old
      // scrollback while painting only the new viewport makes the two models
      // diverge after a narrow zoom, even when the server history is correct.
      notifyGrid(host, true);
      const committed = host.vt.snapshot({ includeCells: true, includeScrollback: true });
      const ansi = viewerRestoreAnsi(host, host.vt, committed);
      for (const sub of host.subs) sub.onData(ansi);
      try { previous.dispose(); } catch {}
      quietRepaint(host);
      sampleScreen(host);
    }
  } finally {
    try { txn.vt.dispose(); } catch {}
  }
  host.historyCheckpoint.schedule();

  // A newer controller preference may have arrived while the repaint settled.
  const next = effectiveGrid(host);
  if (next.cols !== host.cols || next.rows !== host.rows) scheduleGrid(host);
}

function armCapturedGrid(host, txn) {
  if (txn.idleTimer) clearTimeout(txn.idleTimer);
  txn.idleTimer = setTimeout(() => finishCapturedGrid(host, txn), txn.idleMs);
  if (txn.idleTimer.unref) txn.idleTimer.unref();
}

/** Start or supersede the bounded repaint transaction for an agent TUI. */
function startCapturedGrid(host, cols, rows, seed = null, resizePty = true) {
  const previous = host.resizeCapture;
  // A viewer can report its measured geometry before the resumed CLI emits
  // its first byte. That resize is still part of startup, so claim the durable
  // seed here rather than leaving it for a later output chunk.
  const pendingStartup = !seed && !previous ? host.startupHistory : null;
  if (pendingStartup) {
    seed = {
      history: pendingStartup.lines,
      historyCols: pendingStartup.cols,
      logical: true,
    };
  }
  // Resizing during a startup capture supersedes its scratch grid, but must not
  // downgrade its long idle window to the ordinary resize debounce. Otherwise
  // a delayed resume repaint is committed later as duplicate terminal output.
  const startupCapture = !!seed || !!previous?.startupCapture;
  let archive = seed?.history
    ? (seed.logical
      ? `${seed.history.map((line) => line.text || '').join('\n')}\n`
      : logicalText(seed.history, seed.historyCols || host.cols))
    : host.repaintArchive;
  let fallbackHistory = seed?.history ? archive : null;
  if (previous) {
    archive = previous.archive;
    fallbackHistory = previous.fallbackHistory;
    host.resizeCapture = null;
    clearCaptureTimers(previous);
    try { previous.vt.dispose(); } catch {}
  }
  try {
    const source = host.vt.snapshot({ includeScrollback: true });
    if (archive == null) {
      archive = terminalArchive(host.vt, source);
    }
    if (fallbackHistory == null) {
      fallbackHistory = logicalText(source.scrollbackLines || [], source.cols);
    }
  } catch { return false; }

  let scratch;
  try {
    scratch = ghostty.createTerminal({ cols, rows, scrollbackLimit: 4 * 1024 * 1024 });
  } catch (error) {
    console.error('[runner] resize capture setup', error && error.message);
    try { scratch?.dispose(); } catch {}
    return false;
  }

  const txn = {
    vt: scratch,
    cols,
    rows,
    archive: archive || '',
    fallbackHistory: fallbackHistory || '',
    sawData: false,
    startupCapture,
    idleMs: startupCapture ? STARTUP_CAPTURE_IDLE_MS : RESIZE_CAPTURE_IDLE_MS,
    maxMs: startupCapture ? STARTUP_CAPTURE_MAX_MS : RESIZE_CAPTURE_MAX_MS,
    idleTimer: null,
    maxTimer: null,
  };
  host.resizeCapture = txn;
  if (pendingStartup) host.startupHistory = null;
  if (resizePty) { try { host.pty.resize(cols, rows); } catch {} }
  txn.maxTimer = setTimeout(() => finishCapturedGrid(host, txn), txn.maxMs);
  if (txn.maxTimer.unref) txn.maxTimer.unref();
  return true;
}

/**
 * Move the session to the size its viewers imply.
 *
 * Shells use ordinary reflow: every row is real output. Known agent TUIs on the
 * primary screen instead use a bounded scratch transaction because their full
 * SIGWINCH redraw is presentation, not new history. Alternate-screen programs
 * are already isolated from primary scrollback and use ordinary resize.
 */
function applyGrid(host) {
  const { cols, rows } = effectiveGrid(host);
  if (!host.resizeCapture && cols === host.cols && rows === host.rows) return false;
  if (host.captureResize) {
    let alt = false;
    try { alt = !!host.vt.snapshot().isAltScreen; } catch {}
    if (!alt && startCapturedGrid(host, cols, rows)) return true;
  }
  host.cols = cols;
  host.rows = rows;
  try { host.vt.resize(cols, rows); } catch {}
  quietRepaint(host);
  // Put the geometry frame on every viewer's ordered WebSocket stream before
  // SIGWINCH can make the foreground application repaint at the new size.
  // Otherwise those repaint bytes may be interpreted using the old grid and
  // leave duplicated or displaced rows in the browser emulator.
  notifyGrid(host, false);
  try { host.pty.resize(cols, rows); } catch {}
  return true;
}

/**
 * Apply the controller's preferred grid once requests stop arriving. If a
 * pending request clamps back to the current size, report that canonical size.
 */
function scheduleGrid(host) {
  if (host.gridTimer) clearTimeout(host.gridTimer);
  host.gridTimer = setTimeout(() => {
    host.gridTimer = null;
    if (!applyGrid(host)) notifyGrid(host, false);
  }, RESIZE_SETTLE_MS);
  if (host.gridTimer.unref) host.gridTimer.unref();
}

function armTraceHydration(host) {
  if (!host.traceHistoryPage || host.traceHistoryTimer) return;
  const readyAt = Math.max(
    host.startedAt + TRACE_HYDRATE_MIN_MS,
    (host.lastOutputAt || host.startedAt) + TRACE_HYDRATE_IDLE_MS,
    host.resizeCapture ? Date.now() + TRACE_HYDRATE_IDLE_MS : 0,
  );
  host.traceHistoryTimer = setTimeout(() => {
    host.traceHistoryTimer = null;
    if (hosts.get(host.id) !== host || !host.traceHistoryPage) return;
    if (host.resizeCapture || Date.now() < readyAt) { armTraceHydration(host); return; }

    let snap;
    try { snap = host.vt.snapshot({ includeCells: true, includeScrollback: true }); } catch { return; }
    const visible = visibleRows(host.vt);
    const visibleText = logicalText(visible, snap.cols);
    const currentText = visible.map((line) => line.text || '').join('\n');
    const recovered = traceHistoryLines(host.traceHistoryPage, currentText);
    host.traceHistoryPage = null;
    learnHistoryStyles(host, host.vt, snap);

    let replacement = null;
    try {
      // The trace supplies missing older turns while the settled startup grid
      // supplies the welcome and the newest live turn. Merge their overlap
      // into one archive rather than appending either presentation verbatim.
      const startup = terminalArchive(host.vt, snap);
      const archive = mergeRepaintArchive(logicalText(recovered, snap.cols), startup);
      const view = repaintArchiveView(archive, visibleText);
      replacement = ghostty.createTerminal({
        cols: host.cols, rows: host.rows, scrollbackLimit: SCROLLBACK_BYTES,
      });
      replacement.feed(snapshotToRestoreAnsi({
        ...snap,
        scrollbackLines: withHistoryStyles(host, view.history),
      }));
      const previous = host.vt;
      host.vt = replacement;
      host.repaintArchive = view.archive;
      notifyGrid(host, true);
      const committed = host.vt.snapshot({ includeCells: true, includeScrollback: true });
      const ansi = viewerRestoreAnsi(host, host.vt, committed);
      for (const sub of host.subs) sub.onData(ansi);
      try { previous.dispose(); } catch {}
      sampleScreen(host);
      host.historyCheckpoint.schedule();
    } catch (error) {
      console.error('[runner] trace history restore', error && error.message);
      try { replacement?.dispose(); } catch {}
    }
  }, Math.max(0, readyAt - Date.now()));
  if (host.traceHistoryTimer.unref) host.traceHistoryTimer.unref();
}

async function hydrateTraceHistory(session, host) {
  try {
    let page = await readTrace(session, { offset: 0, limit: 500 });
    if (page.total > page.turns.length) {
      page = await readTrace(session, { offset: Math.max(0, page.total - 500), limit: 500 });
    }
    if (hosts.get(host.id) !== host) return;
    host.traceHistoryPage = page;
    armTraceHydration(host);
  } catch {
    // A new/onboarding session may not have a trace yet; live output remains
    // authoritative and its first checkpoint will become the durable seed.
  }
}

// ---------- whose folder is this conversation in? ----------
// Every pin path asks the same question of a candidate conversation: was it
// started by THIS pane? The answer is the folder it was born in — and a pane's
// folder is a tree, not one directory.
//
// This used to be `cwd === workdir`, and that quietly broke every agent that
// works in a git worktree. The PTY starts in the session's folder, the agent
// then enters `.claude/worktrees/<name>` (or just cd's somewhere below), and the
// conversation a later `/clear` starts records that DEEPER cwd. Equality
// rejected it from both directions — the SessionStart crumb as 'cwd mismatch',
// the transcript scan by skipping the file — so the pin stayed on the abandoned
// conversation for the rest of the pane's life. The reader kept showing the
// pre-/clear thread while the terminal showed the new one, and the next launch
// would `--resume` the old id and discard everything since. Observed live:
// session claude-code-4 pinned edbfc11f… while claude wrote b1e23587… in
// /data/workspaces/Agent-manager/.claude/worktrees/session-sharing.
//
// Containment, not prefix matching: `/w/proj-a2` must not count as inside
// `/w/proj-a`. Exported for server/test/repin.test.mjs.
export function cwdUnderWorkdir(cwd, workdir) {
  if (typeof cwd !== 'string' || !cwd || typeof workdir !== 'string' || !workdir) return false;
  const rel = path.relative(path.resolve(workdir), path.resolve(cwd));
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

// Whether two session working directories overlap for folder-scan re-pinning.
// A session running at the workspaces root (`path: ""`) only overlaps another
// session also running at the workspaces root — it must not claim every
// isolated project folder `/data/workspaces/<slug>` across the whole Space.
// Proper subdirectories keep tree containment so a project folder and its
// nested git worktree still count as overlapping.
export function foldersOverlap(a, b, root = WORKSPACES_DIR) {
  if (typeof a !== 'string' || !a || typeof b !== 'string' || !b) return false;
  const ra = path.resolve(a);
  const rb = path.resolve(b);
  const rr = typeof root === 'string' && root ? path.resolve(root) : null;
  if (rr && (ra === rr || rb === rr)) return ra === rb;
  return cwdUnderWorkdir(ra, rb) || cwdUnderWorkdir(rb, ra);
}

// ---------- Codex conversation pinning ----------
// Codex picks its own conversation id at launch and doesn't accept one up
// front. The managed SessionStart hook below is the primary source of its exact
// choice. This rollout discovery remains the fallback: a file named
// rollout-<ts>-<id>.jsonl appears under $CODEX_HOME/sessions with the cwd in
// its first line, so an unshared pane can still recover when hooks are absent.
const codexCapturing = new Map(); // id -> pending re-pin timer

// Every harness's conversation pin is re-checked on this cadence for as long as
// the pane is alive, so a mid-session reset (/clear and friends) can't leave the
// pin describing a conversation the user has moved on from.
const REPIN_MS = 20_000;

function codexSessionsRoot() {
  const home = process.env.CODEX_HOME || path.join(process.env.HOME || os.homedir(), '.codex');
  return path.join(home, 'sessions');
}

// Rollout files touched since `sinceMs`, newest first.
//
// Async for the same reason as claudeTranscriptsSince, and it is the same bug:
// this is a readdir per day-directory plus a stat per rollout, and although
// CODEX_HOME is on local disk, its `sessions` child is a SYMLINK onto the FUSE
// bucket — `stat -f` says fuseblk, and `find` without -L will tell you the
// directory is empty, which is how this hid. A stat there costs ~85ms, so the
// sync version froze every pane in the Space for 400-750ms on the REPIN_MS beat,
// once per codex session. Measured: stalls >250ms at 2.5/min, worst 3.9s.
//
// Sequential rather than Promise.all, exactly as in claudeTranscriptsSince:
// parallel FUSE stats would saturate the 4-thread libuv pool and push every
// other fs operation in the process behind them, and nothing here is waiting on
// the result.
// Exported for server/test/codex-repin.test.mjs.
export async function codexRolloutsSince(sinceMs) {
  const out = [];
  const walk = async (dir, depth) => {
    if (depth > 5) return;
    let ents = [];
    try { ents = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) await walk(p, depth + 1);
      else if (e.name.startsWith('rollout-') && e.name.endsWith('.jsonl')) {
        try { const m = (await fsp.stat(p)).mtimeMs; if (m >= sinceMs) out.push({ p, m }); } catch {}
      }
    }
  };
  await walk(codexSessionsRoot(), 0);
  return out.sort((a, b) => b.m - a.m);
}

// First line of a (potentially large) file without reading all of it. Codex's
// session_meta line carries the full embedded instruction text (~22KB as of
// 0.142), so read in chunks until the newline — a fixed small buffer would
// truncate the JSON and make every capture silently fail.
// The first line of a transcript that records a `cwd`, with its timestamp.
// Bounded on lines AND bytes: a file-history-snapshot line can be megabytes.
// Async, like the rest of the claude scan: every read here is against the FUSE
// bucket, where a cold one costs tens of ms, and this is on the one event loop
// that carries every session's PTY. See claudeTranscriptsSince.
async function transcriptHead(p) {
  // open() INSIDE the try: on the bucket mount a transcript can rotate away
  // between the stat that found it and this open, and the only caller runs in a
  // setTimeout where a throw is unhandled.
  let fh = null;
  try {
    fh = await fsp.open(p, 'r');
    const CHUNK = 65536, MAX_BYTES = 512 * 1024, MAX_LINES = 64;
    let carry = '', pos = 0, lines = 0;
    while (pos < MAX_BYTES && lines < MAX_LINES) {
      const b = Buffer.alloc(Math.min(CHUNK, MAX_BYTES - pos));
      const { bytesRead: n } = await fh.read(b, 0, b.length, pos);
      if (!n) break;
      pos += n;
      carry += b.toString('utf8', 0, n);
      let nl;
      while ((nl = carry.indexOf('\n')) >= 0 && lines < MAX_LINES) {
        const line = carry.slice(0, nl);
        carry = carry.slice(nl + 1);
        lines++;
        if (!line.trim()) continue;
        let j;
        try { j = JSON.parse(line); } catch { continue; }
        if (j && j.cwd) return { cwd: j.cwd, timestamp: j.timestamp || null };
      }
      if (n < b.length) break; // EOF
    }
    return null;
  } catch { return null; } finally { if (fh) { try { await fh.close(); } catch {} } }
}

// Async for the same reason as the walk above: these rollouts are on the bucket,
// and reading up to a megabyte of one synchronously blocked the loop carrying
// every session's PTY. Opened INSIDE the try, like transcriptHead: a rollout can
// rotate away between the stat that found it and this open.
async function firstLine(p) {
  let fh = null;
  try {
    fh = await fsp.open(p, 'r');
    const CHUNK = 65536, MAX = 1024 * 1024;
    let buf = Buffer.alloc(0);
    for (let pos = 0; pos < MAX; pos += CHUNK) {
      const b = Buffer.alloc(CHUNK);
      const { bytesRead: n } = await fh.read(b, 0, CHUNK, pos);
      buf = Buffer.concat([buf, b.subarray(0, n)]);
      const nl = buf.indexOf(0x0a);
      if (nl >= 0) return buf.toString('utf8', 0, nl);
      if (n < CHUNK) break; // EOF
    }
    return buf.toString('utf8');
  } finally { if (fh) { try { await fh.close(); } catch {} } }
}

// Read fresh at every use, never snapshotted: this awaits a bucket walk and then
// a file read per candidate, so a claim or a pin taken before those resolve is a
// stale view of the world by the time it is acted on. Same lesson as the claude
// scan — see the note above the re-pin in scheduleClaudeCapture.
async function tryCaptureCodexId(sessionId, workdir, sinceMs, stillOurs = () => true) {
  const claimedByOthers = () =>
    new Set(list().filter((s) => s.id !== sessionId && s.codexSessionId).map((s) => s.codexSessionId));
  const currentPin = () => (list().find((s) => s.id === sessionId) || {}).codexSessionId;
  for (const c of await codexRolloutsSince(sinceMs)) {
    const m = c.p.match(/rollout-.*-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/);
    if (!m || claimedByOthers().has(m[1])) continue;
    let meta;
    try { meta = JSON.parse(await firstLine(c.p)); } catch { continue; }
    const mp = (meta && meta.payload) || {};
    if (!cwdUnderWorkdir(mp.cwd, workdir)) continue;
    // A sibling's ongoing conversation in the same folder gets fresh writes
    // (mtime) during our capture window — require the rollout to have been
    // CREATED after this launch so we never claim someone else's thread.
    const created = Date.parse(mp.timestamp || meta.timestamp || '') || 0;
    if (created && created < sinceMs - 15_000) continue;
    // Skip Codex's internal guardian/subagent rollouts — they share the cwd but
    // aren't this agent's conversation, so pinning one would break resume and
    // the Overview digest.
    if (mp.thread_source === 'subagent' || (mp.source && mp.source.subagent)) continue;
    // Re-read now that the walk and the head read have both resolved: this
    // rollout may since have been claimed by the session it actually belongs to,
    // and taking it anyway would strand that session on a conversation it cannot
    // reclaim.
    if (claimedByOthers().has(m[1])) continue;
    const pinned = currentPin();
    // The watcher re-runs for the life of the pane, so the usual outcome is
    // "still the same conversation" — don't rewrite sessions.json for that.
    if (m[1] === pinned) return true;
    // Both of these were checked before the walk, and the walk plus the head
    // read above have been awaiting the bucket for ~a second since. In that
    // window a relaunch spawns a new host whose watch owns the pin from then on,
    // and a sibling can go live in this folder — precisely the case
    // folderIsShared refuses to guess at. Writing on the strength of the
    // pre-walk answer lets a disposed chain overwrite a correct pin or claim a
    // sibling's rollout. Same re-check the claude re-pin does before its write.
    if (!stillOurs() || boundOrUnknown(sessionId) || folderIsShared(sessionId, workdir, 'codex')) return false;
    if (pinned) console.warn(`[codex] re-pinning ${sessionId}: ${pinned} -> ${m[1]} (conversation was replaced)`);
    update(sessionId, { codexSessionId: m[1], codexRollout: c.p });
    return true;
  }
  return false;
}

// How long a beat waits for its rollout scan before giving up on it and
// rearming. Generous: a cold walk of a real sessions tree runs ~1s, and timing
// one out early would only add a redundant walk, not fix anything.
const SCAN_TIMEOUT_MS = 30_000;

// Resolves true if `p` is still pending after `ms`, false if it settled first.
// Never rejects and never leaves the process alive on the timer — the caller
// wants to carry on, not to be told about a failure. `p` must already carry its
// own .catch: once the race is lost, nothing else is watching it.
function raceTimeout(p, ms) {
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve(true), ms);
    if (t.unref) t.unref();
    p.then(() => { clearTimeout(t); resolve(false); }, () => { clearTimeout(t); resolve(false); });
  });
}

// A pin captured before subagents were filtered out (or one whose rollout was
// rotated away) may point at a guardian/missing rollout — clear it so we
// re-capture the real conversation on this launch.
async function pinIsStale(session) {
  if (!session.codexSessionId) return false;
  const p = session.codexRollout;
  if (!p) return true;
  try { await fsp.stat(p); } catch { return true; } // gone, or the bucket says so
  try {
    const mp = (JSON.parse(await firstLine(p)) || {}).payload || {};
    return mp.thread_source === 'subagent' || !!(mp.source && mp.source.subagent);
  } catch { return false; }
}

// Same staleness problem as Claude's pin, same remedy: codex starts a fresh
// conversation — and a fresh rollout file — when the thread is reset, so a pin
// captured once at launch stops describing the live conversation. Keep watching
// for as long as the pane is alive and follow the newest rollout this folder
// produces. tryCaptureCodexId only writes when the id actually changes.
function scheduleCodexCapture(session, workdir) {
  const prev = codexCapturing.get(session.id);
  if (prev) clearTimeout(prev);
  const since = Date.now() - 2000;
  // The host this watch belongs to. A relaunch spawns a new host and a new
  // watch, and that one owns the pin from then on — same identity guard the
  // claude watcher uses, and it matters for the same reason now that a tick
  // awaits and a relaunch can land mid-scan.
  const host = hosts.get(session.id);
  const stillOurs = () => hosts.get(session.id) === host;
  let warnedShared = false;
  let checkedStale = false;
  let scanInFlight = false;
  let warnedSlow = false;

  const tick = async () => {
    // Clearing a stale pin used to run inline at schedule time, where its
    // existsSync + whole-first-line read sat on the launch path. Both touch the
    // bucket, so do it on the first beat instead — and read the session fresh,
    // since the one passed in was captured before any of this awaited.
    //
    // Deliberately ABOVE the isRunning gate. Inline it ran once per launch,
    // whatever the pane did next; behind the gate a pane that exits inside the
    // first beat skipped it, and as this is now the only clear site in the tree
    // the bad pin survived to the next launch. Nothing clears this timer on
    // exit — only a relaunch does — so the beat still arrives and this still
    // runs exactly once, with stillOurs() keeping a relaunch's fresh pin safe.
    if (!checkedStale) {
      checkedStale = true;
      const live = list().find((s) => s.id === session.id);
      if (live && live.codexSessionId && await pinIsStale(live) && stillOurs() && !boundOrUnknown(session)) {
        update(session.id, { codexSessionId: undefined, codexRollout: undefined });
      }
    }
    if (!isRunning(session.id)) { codexCapturing.delete(session.id); return false; }
    if (folderIsShared(session.id, workdir, 'codex')) {
      if (!warnedShared) {
        warnedShared = true;
        console.warn(`[codex] ${session.id}: folder shared with another live session — not following thread resets here`);
      }
    } else if (stillOurs()) {
      // A walk that never comes back must not take the watcher with it. On a
      // wedged mount fsp.stat neither resolves nor rejects, so without this the
      // tick never settles, `run`'s .then never fires, rearm never runs, and
      // this pane silently stops following thread resets for good.
      //
      // The timeout only lets the BEAT continue — the walk itself cannot be
      // cancelled and keeps its libuv thread. So scanInFlight makes sure we
      // never stack a second walk on top of a stuck one: with a 4-thread pool,
      // one walk per beat on a hung mount would consume the pool within a
      // minute and wedge every other fs call in the process.
      if (scanInFlight) {
        if (!warnedSlow) {
          warnedSlow = true;
          console.warn(`[codex] ${session.id}: rollout scan still outstanding — skipping this beat`);
        }
      } else {
        scanInFlight = true;
        const scan = tryCaptureCodexId(session.id, workdir, since, stillOurs)
          .catch((e) => { console.warn(`[codex] ${session.id}: rollout scan failed (${e && e.message})`); })
          .finally(() => { scanInFlight = false; });
        if (await raceTimeout(scan, SCAN_TIMEOUT_MS)) {
          console.warn(`[codex] ${session.id}: rollout scan past ${SCAN_TIMEOUT_MS}ms — rearming without it`);
        }
      }
    }
    return true;
  };

  // One rearm per tick, whatever the tick did. A tick that throws logs and keeps
  // the watcher alive: dropping it would stop following thread resets for the
  // rest of the pane's life, which is the failure this mechanism exists for.
  const run = () => tick()
    .catch((e) => {
      console.warn(`[codex] ${session.id}: repin tick failed (${e && e.message}) — retrying next beat`);
      return isRunning(session.id);
    })
    .then((again) => { if (again) rearm(); else codexCapturing.delete(session.id); });

  let armed = null;
  function rearm(ms = REPIN_MS) {
    // Not the pane's watch any more: either a relaunch during an in-flight walk
    // started a fresh one — which already owns the map entry, and arming here
    // would leave BOTH chains beating with only one reachable by clearTimeout —
    // or the pane exited and nothing replaced it.
    if (!stillOurs()) {
      // Drop OUR entry on the way out; a fired Timeout still retains its
      // callback, and with it this closure and the disposed host. Only ours: a
      // newer watch's timer has to survive untouched.
      if (codexCapturing.get(session.id) === armed) codexCapturing.delete(session.id);
      return;
    }
    armed = setTimeout(run, ms);
    if (armed.unref) armed.unref();
    codexCapturing.set(session.id, armed);
  }

  rearm(5000); // rollout appears ~instantly
}

// opencode has no per-conversation handle we can pass on launch, so we can't
// mint an id like Claude's --session-id. Its plugin reports the exact ses_ id;
// this database discovery remains the unshared-folder fallback. A row appears
// only once the conversation has content (the user's first message), so retry
// on a longer, sparser schedule than codex.
// ---------- Claude conversation re-pinning ----------
// We ASK for a conversation id up front (`claude --session-id <uuid>`), which
// normally makes the transcript filename equal session.sessionUuid. But the
// launch line ends in `|| exec claude`, and when the first invocation exits
// non-zero — a fresh install running its onboarding does exactly that — Claude
// starts again and picks an id of its OWN. The pin then matches nothing on disk,
// forever: the Overview shows no digest, `--resume` can't find the transcript so
// the session silently starts fresh every launch, and sharing can't locate it.
//
// So verify the pin after launch — and keep verifying it, see the watcher below —
// re-pinning to the transcript Claude actually wrote. Observed live on a test Space:
// session pinned 4efced14…, transcript on disk cb22b656….
const claudeCapturing = new Map(); // id -> pending re-pin timer

function claudeProjectDirs() {
  const home = process.env.HOME || '';
  return [process.env.CLAUDE_CONFIG_DIR, path.join(home, '.claude'), path.join(home, '.config', 'claude')]
    .filter(Boolean).filter((d, i, a) => a.indexOf(d) === i)
    .map((d) => path.join(d, 'projects'));
}

// Every transcript, newest first, touched since `sinceMs`.
//
// Async, and that is the point rather than a style choice. This is a readdir per
// project dir plus a stat per transcript, and on the Space CLAUDE_CONFIG_DIR is
// on the FUSE bucket. Measured there over 32 transcripts: ~3ms when the mount's
// attribute cache is warm, 1.1-1.3s when it is cold (~37ms per stat round trip).
// The sync version spent all of that ON the one event loop that also carries
// every session's PTY, so a cold scan was a hard freeze of every terminal — at
// the REPIN_MS beat, once per live pane, every ~20 seconds.
//
// The awaited version does the same I/O for the same wall time, but on the
// libuv threadpool: measured over 302 files, 11.6s of wall time for 26ms of
// event-loop block. Sequential rather than Promise.all on purpose — 32 parallel
// FUSE stats would saturate the 4-thread pool and push every other fs
// operation in the process behind them, and nothing here is waiting on the
// result.
async function claudeTranscriptsSince(sinceMs) {
  const out = [];
  for (const proj of claudeProjectDirs()) {
    let dirs = [];
    try { dirs = await fsp.readdir(proj, { withFileTypes: true }); } catch { continue; }
    for (const d of dirs) {
      if (!d.isDirectory()) continue;
      let files = [];
      try { files = await fsp.readdir(path.join(proj, d.name)); } catch { continue; }
      for (const f of files) {
        if (!f.endsWith('.jsonl')) continue;
        const p = path.join(proj, d.name, f);
        try { const st = await fsp.stat(p); if (st.mtimeMs >= sinceMs) out.push({ p, m: st.mtimeMs }); } catch {}
      }
    }
  }
  return out.sort((a, b) => b.m - a.m);
}

// Async for the same reason as claudeTranscriptsSince — plain loops rather than
// .some(), which cannot await a predicate. Only reached when a re-pin is about to
// happen, and only to say which of the two reasons it is.
async function transcriptExists(uuid) {
  if (!uuid) return false;
  for (const proj of claudeProjectDirs()) {
    let dirs = [];
    try { dirs = await fsp.readdir(proj, { withFileTypes: true }); } catch { continue; }
    for (const d of dirs) {
      if (!d.isDirectory()) continue;
      try {
        const files = await fsp.readdir(path.join(proj, d.name));
        if (files.some((f) => f.startsWith(uuid))) return true;
      } catch { /* dir vanished mid-walk */ }
    }
  }
  return false;
}

// A transcript's opening cwd/timestamp never changes once written, and the
// filename IS the conversation id, so a path is never reused for a different
// conversation. That makes the head safe to remember — which matters because the
// watcher rescans for the life of every session, and on the Space these are reads
// against a FUSE mount. Without this, every tick re-read every transcript on disk.
const headMemo = new Map(); // transcript path -> head

async function transcriptHeadCached(p) {
  const hit = headMemo.get(p);
  if (hit) return hit;
  const head = await transcriptHead(p);
  // Only remember a definite answer: null can just mean the file has no cwd line
  // yet (still being written), and caching that would poison it for the process.
  if (head) {
    if (headMemo.size > 500) headMemo.clear();
    headMemo.set(p, head);
  }
  return head;
}

// The newest conversation written in `workdir` that no other session has pinned,
// as { uuid, start }. `start` is the conversation's OWN first timestamp, which is
// what distinguishes a /clear-spawned successor from the thread it replaced —
// both keep receiving mtime updates, only the successor is newly born.
// Exported for server/test/repin.test.mjs.
export async function claudeCandidate(sessionId, workdir, sinceMs) {
  const claimed = new Set(list().filter((s) => s.id !== sessionId && s.sessionUuid).map((s) => s.sessionUuid));
  let best = null;
  for (const c of await claudeTranscriptsSince(sinceMs)) {
    const uuid = path.basename(c.p).replace(/\.jsonl$/, '');
    if (claimed.has(uuid)) continue;
    // The cwd is NOT on the first line: a transcript opens with metadata lines
    // (mode, permission-mode, file-history-snapshot, ai-title, worktree-state)
    // that have no cwd, and only the conversation lines carry one — line 4 or 5
    // in every real transcript measured. Reading line 1 made this check always
    // fail, so the re-pin could never actually claim anything.
    const head = await transcriptHeadCached(c.p);
    // Only claim a conversation started in THIS session's folder — or in a
    // directory below it, which is where an agent in a worktree lives (see
    // cwdUnderWorkdir).
    if (!head || !cwdUnderWorkdir(head.cwd, workdir)) continue;
    const start = Date.parse(head.timestamp || '') || 0;
    // Born in this launch window, or it's an older thread that merely received
    // writes — someone else's, or our own pre-relaunch one.
    if (start && start < sinceMs - 15_000) continue;
    if (!best || start > best.start) best = { uuid, start };
  }
  return best;
}

// Another LIVE session of the same harness whose folder OVERLAPS ours makes a new
// conversation there unattributable: we cannot tell whose /clear produced it.
// Refuse to guess, the way share.js does when a folder has rivals.
//
// Overlap, not equality, because the scan now accepts a conversation born
// anywhere below the folder (see cwdUnderWorkdir): a live sibling running in a
// subdirectory of ours — or in a parent of it, which is what a session on the
// workspaces root is — is exactly as ambiguous as one in the same directory.
// Refusing here costs nothing where it fires: the breadcrumb path is unaffected,
// and it is the mechanism now — the scan is its backstop.
export function folderIsShared(sessionId, workdir, cli) {
  return list().some((s) => {
    if (s.id === sessionId || s.cli !== cli || !isRunning(s.id)) return false;
    const other = path.join(WORKSPACES_DIR, s.path ?? s.id);
    return foldersOverlap(other, workdir, WORKSPACES_DIR);
  });
}

// Re-pinning is NOT a one-shot check, because the pin can go stale mid-session.
// `/clear` ends the conversation and starts a new one with an id of its own,
// exactly like the onboarding fallback above: the transcript we pinned stops
// growing and Claude writes a NEW file. Nothing told the manager, so the pin
// aged out silently — the Overview digest, the trace panel and sharing all kept
// reading the pre-/clear thread, and the next launch ran `--resume <old uuid>`,
// restoring the conversation as it was BEFORE the /clear and discarding
// everything since. That is why a Space restart brought back the old session.
//
// So the watcher keeps looking for as long as the pane is alive and follows the
// session forward onto whatever conversation Claude is actually writing. One
// mechanism now covers both failure modes: the launch-time fallback (pin never
// honoured) and a /clear at any later point.

// ---------- breadcrumbs: the pane tells us, so we don't have to guess ----------
// Folder scans cannot attribute a new conversation when several live panes of
// one harness share a folder. The harness itself does know the exact id, so the
// three harnesses with lifecycle extension points report it directly:
//
//   Claude   SessionStart command hook
//   Codex    managed SessionStart command hook
//   OpenCode global plugin (session.created and chat.message)
//
// Each PTY launch gets a fresh AM_RUN_ID. A breadcrumb must match both AM_ID and
// that nonce, so a delayed event from the pane's previous process can never
// move its replacement — and two panes in one folder can never claim each
// other's conversation. The existing transcript/rollout/database discovery
// stays below as a fallback for installations where an adapter is unavailable.
const REPIN_DIR = process.env.AM_REPIN_DIR || '/tmp/am-repin';
const breadcrumbCapturing = new Map(); // session id -> pending exact-event poll
const BREADCRUMB_MS = 250;
const BREADCRUMB_RETRY_MS = 500;
const BREADCRUMB_RETRIES = 20;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CONVERSATION_ID = { claude: UUID, codex: UUID, pi: UUID, opencode: /^ses_[A-Za-z0-9_-]+$/ };

// Read AND remove the pane's breadcrumb — consumed on read, so a stale crumb
// can never flip a pin backwards after a later, scan-based re-pin.
function takeBreadcrumb(sessionId, cli) {
  const p = path.join(REPIN_DIR, `${sessionId}.${cli}.json`);
  let raw;
  try { raw = fs.readFileSync(p, 'utf8'); } catch { return null; }
  try { fs.unlinkSync(p); } catch {}
  try { return JSON.parse(raw); } catch { return null; }
}

// The pane's root process — the PTY this server spawned for the session. After
// `exec claude` this IS claude; in the `claude --session-id … || exec claude`
// branch claude is its direct child. Trusting ANY descendant is too broad: an
// interactive agent started by the top-level agent's shell tool inherits AM_ID
// too, and its lifecycle event must not move the pane's pin.
//
// This used to ask tmux for `#{pane_pid}`. Replacing tmux with a server-held grid
// left the call behind referencing two identifiers that no longer exist here
// (`tmuxName`, `execFileSync`), so it threw a ReferenceError into its own bare
// `catch` on every tick and returned null. That failed EVERY breadcrumb as 'pid
// not in pane' and silently disabled the whole hook path — observed live: the
// only breadcrumb outcome in the Space logs was `breadcrumb rejected (pid not in
// pane)`. The server owns the PTY now, so the pane root is a property read and
// there is no subprocess per tick either.
// Exported for server/test/repin.test.mjs.
export function paneRootPid(sessionId) {
  const pid = hosts.get(sessionId)?.pty?.pid;
  return Number.isInteger(pid) && pid > 1 ? pid : null;
}

// comm in /proc/<pid>/stat may itself contain spaces and parens, so split after
// the LAST ') '. Tests inject readStat; production reads the live process tree.
function procIdentity(pid, readStat) {
  let stat;
  try { stat = readStat(pid); } catch { return null; }
  const close = stat.lastIndexOf(') ');
  const open = stat.indexOf('(');
  if (open < 0 || close < open) return null;
  const tail = stat.slice(close + 2).split(' ');
  const ppid = parseInt(tail[1], 10); // state ppid …
  return Number.isInteger(ppid) ? { comm: stat.slice(open + 1, close), ppid } : null;
}

export function pidIsPaneRootOrDirectChild(pid, root,
  readStat = (p) => fs.readFileSync(`/proc/${p}/stat`, 'utf8')) {
  if (!Number.isInteger(pid) || !Number.isInteger(root) || pid <= 1 || root <= 1) return false;
  if (pid === root) return true;
  return procIdentity(pid, readStat)?.ppid === root;
}

// Usually the npm launcher replaces the pane root and starts Codex's native
// binary as its direct child. The `resume --last || fresh` compatibility path
// must retain bash, so there the npm launcher is the direct child and native
// Codex is the grandchild. Accept that one known `node` launcher layer. A
// nested Codex has a tool shell above its launcher and cannot pass this check.
//
// Which process that layer is gets decided by its executable, below: Node 24
// names its main thread, so /proc reports a node process's comm as
// `MainThread`, and matching the name rejected every breadcrumb from this
// layout on the runtime we ship — then accepted anything willing to adopt the
// name. The executable answers both.
// What the launcher IS, not what it calls itself. `/proc/<pid>/comm` is a label
// the process writes for itself — any program can `printf MainThread >
// /proc/self/comm` — so matching it let a renamed shell stand in for the npm
// launcher and write a breadcrumb that moves a session's durable pin. The
// executable behind the pid cannot be rewritten that way.
let canonicalNode = null;
const nodeExecutable = () => {
  if (canonicalNode === null) {
    try { canonicalNode = fs.realpathSync(process.execPath); } catch { canonicalNode = process.execPath; }
  }
  return canonicalNode;
};
const isNodeProcess = (pid, readExe) => {
  try { return readExe(pid) === nodeExecutable(); } catch { return false; }
};

export function codexProcessPidTrusted(codexPid, root,
  readStat = (p) => fs.readFileSync(`/proc/${p}/stat`, 'utf8'),
  readExe = (p) => fs.realpathSync(`/proc/${p}/exe`)) {
  for (let p = codexPid, hops = 0; Number.isInteger(p) && p > 1 && hops < 64; hops++) {
    const identity = procIdentity(p, readStat);
    if (!identity) return false;
    if (identity.comm.startsWith('codex')) {
      if (p === root || identity.ppid === root) return true;
      const launcher = procIdentity(identity.ppid, readStat);
      return !!launcher && launcher.ppid === root && isNodeProcess(identity.ppid, readExe);
    }
    p = identity.ppid;
  }
  return false;
}

// Pure verdict on one breadcrumb, exported for server/test/repin.test.mjs.
// `facts` carries everything environmental: { cli, runId, workdir, pinned,
// claimed (ids other sessions pin), pidTrusted }. Returns
// { repin: conversationId } or { repin: null, why }.
export function breadcrumbVerdict(crumb, sessionId, facts) {
  if (!crumb || typeof crumb !== 'object') return { repin: null, why: 'unreadable' };
  if (crumb.amId !== sessionId) return { repin: null, why: 'amId mismatch' };
  if (crumb.cli !== facts.cli) return { repin: null, why: 'cli mismatch' };
  if (!facts.runId || crumb.runId !== facts.runId) return { repin: null, why: 'runId mismatch' };
  const conversationId = crumb.payload?.session_id;
  if (!CONVERSATION_ID[facts.cli]?.test(conversationId || ''))
    return { repin: null, why: 'no session_id' };
  // A crumb written before a pane was moved to another folder must not follow
  // it there — same folder-scoping rule the transcript scan applies, and the
  // same tree (a worktree under the folder is still this pane's work).
  if (!cwdUnderWorkdir(crumb.payload?.cwd, facts.workdir))
    return { repin: null, why: 'cwd outside the session folder' };
  // Every supported adapter inherits the pane markers into child processes.
  // Only the top-level agent process may speak for the pane; nested agents can
  // otherwise re-pin their parent's Overview, trace and next resume target.
  if (!facts.pidTrusted) return { repin: null, why: 'pid not top-level pane agent' };
  if (facts.claimed?.has(conversationId)) return { repin: null, why: 'claimed by another session' };
  if (conversationId === facts.pinned) return { repin: null, why: 'already pinned' };
  return { repin: conversationId };
}

// Codex gives the exact transcript path with SessionStart. Keep only paths that
// are under this CODEX_HOME's sessions tree and whose rollout filename encodes
// the reported id; the hook's payload is data, never an arbitrary resume path.
export function codexRolloutForBreadcrumb(crumb) {
  const id = crumb?.payload?.session_id;
  const raw = crumb?.payload?.transcript_path;
  if (!UUID.test(id || '') || typeof raw !== 'string' || !raw) return null;
  const resolved = path.resolve(raw);
  const roots = [path.resolve(codexSessionsRoot())];
  const targets = [resolved];
  // CODEX_HOME/sessions is commonly a symlink to durable storage. Codex may
  // report either spelling, so compare both lexical and canonical paths while
  // retaining the same containment and exact-id checks.
  try { roots.push(fs.realpathSync(roots[0])); } catch {}
  try { targets.push(fs.realpathSync(resolved)); } catch {}
  const contained = roots.some((root) => targets.some((target) => {
    const rel = path.relative(root, target);
    return !!rel && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
  }));
  return contained && path.basename(resolved).endsWith(`-${id}.jsonl`) ? resolved : null;
}

// SessionStart permits transcript_path=null. Resolve that case by the exact id
// encoded in Codex's rollout filename — deterministic even in a shared folder.
// Async because the walk it uses is: this landed on main while the walk was
// being moved off the event loop, and the two met at the rebase. Keeping it
// synchronous would mean a second sync walk of the whole rollout tree — the
// exact stall this branch exists to remove.
export async function codexRolloutForId(id) {
  if (!UUID.test(id || '')) return null;
  const suffix = `-${id}.jsonl`;
  return (await codexRolloutsSince(0)).find((item) => path.basename(item.p).endsWith(suffix))?.p || null;
}

// Register the SessionStart hook in $CLAUDE_CONFIG_DIR/settings.json. Merge,
// never replace: the file also holds permissions/model/theme. Idempotent — a
// second boot finds the entry and writes nothing. A file that exists but does
// not parse is left alone (clobbering the user's settings to install a hook
// would be a terrible trade), and every failure is non-fatal: without the
// hook the watcher simply keeps today's behaviour.
export function installClaudeRepinHook(
  hookCmd = shq(appScript('am-repin-hook.sh')),
  inputRequiredCmd = shq(appScript('am-input-required-hook.sh')),
) {
  const dir = process.env.CLAUDE_CONFIG_DIR;
  if (!dir) return false;
  const file = path.join(dir, 'settings.json');
  let cfg = {};
  try {
    cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    if (e.code !== 'ENOENT') { console.warn(`[claude] not installing repin hook: ${file} unreadable (${e.message})`); return false; }
  }
  if (typeof cfg !== 'object' || cfg === null || Array.isArray(cfg)) { console.warn(`[claude] not installing repin hook: ${file} is not an object`); return false; }
  if (cfg.hooks !== undefined && (typeof cfg.hooks !== 'object' || cfg.hooks === null || Array.isArray(cfg.hooks))) {
    console.warn(`[claude] not installing lifecycle hooks: ${file} hooks is not an object`);
    return false;
  }
  const entries = Array.isArray(cfg.hooks?.SessionStart) ? cfg.hooks.SessionStart : [];
  const present = entries.some((m) => (m?.hooks || []).some((h) => String(h?.command || '').includes('am-repin-hook.sh')));
  const notifications = Array.isArray(cfg.hooks?.Notification) ? cfg.hooks.Notification : [];
  const inputPresent = notifications.some((m) => (m?.hooks || [])
    .some((h) => String(h?.command || '').includes('am-input-required-hook.sh')));
  const clearEvents = ['PostToolBatch', 'Stop', 'SessionEnd', 'ElicitationResult', 'UserPromptSubmit'];
  const missingClear = clearEvents.some((event) => {
    const eventEntries = Array.isArray(cfg.hooks?.[event]) ? cfg.hooks[event] : [];
    return !eventEntries.some((m) => (m?.hooks || [])
      .some((h) => String(h?.command || '').includes('am-input-required-hook.sh')));
  });
  if (present && inputPresent && !missingClear) return true;
  // No matcher: fire for every source. `startup` replaces the "--session-id
  // not honoured" heuristic with a fact, `resume` is a proven no-op (same id),
  // and `clear` is the case this exists for. Filtering happens server-side.
  cfg.hooks = cfg.hooks || {};
  if (!present) cfg.hooks.SessionStart = [...entries, { hooks: [{ type: 'command', command: hookCmd, timeout: 5 }] }];
  // Notification is deliberately later than PermissionRequest: it fires only
  // after the actual permission/elicitation UI has remained unanswered for
  // about six seconds, and cannot be intercepted by another decision hook.
  if (!inputPresent) cfg.hooks.Notification = [...notifications, {
    matcher: 'permission_prompt|elicitation_dialog|elicitation_url_dialog|agent_needs_input|agent_completed',
    hooks: [{ type: 'command', command: inputRequiredCmd, timeout: 5 }],
  }];
  // These events prove the associated interaction has moved on. They only
  // remove a marker carrying this pane launch's nonce; hook output stays empty.
  for (const event of clearEvents) {
    const eventEntries = Array.isArray(cfg.hooks[event]) ? cfg.hooks[event] : [];
    const clearPresent = eventEntries.some((m) => (m?.hooks || [])
      .some((h) => String(h?.command || '').includes('am-input-required-hook.sh')));
    if (!clearPresent) cfg.hooks[event] = [...eventEntries, {
      hooks: [{ type: 'command', command: inputRequiredCmd, timeout: 5 }],
    }];
  }
  try {
    const tmp = `${file}.am-tmp`;
    fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2) + '\n');
    fs.renameSync(tmp, file);
    console.warn(`[claude] lifecycle hooks installed in ${file}`);
    return true;
  } catch (e) { console.warn(`[claude] repin hook install failed: ${e.message}`); return false; }
}

// OpenCode automatically loads global plugins from this directory. The plugin
// is an app-owned file, so upgrades replace only that one file while all user
// plugins and opencode.json settings remain untouched. This config directory
// can be on the Space's FUSE bucket, whose rename semantics are unreliable;
// install before launching OpenCode and write the app-owned file directly.
export function installOpencodeRepinPlugin(source = appScript('am-opencode-repin.js')) {
  const base = process.env.OPENCODE_CONFIG_DIR
    || path.join(process.env.XDG_CONFIG_HOME || path.join(process.env.HOME || os.homedir(), '.config'), 'opencode');
  const dir = path.join(base, 'plugins');
  const file = path.join(dir, 'am-agent-manager.js');
  let body;
  try { body = fs.readFileSync(source, 'utf8'); }
  catch (e) { console.warn(`[opencode] repin plugin source unavailable: ${e.message}`); return false; }
  try {
    if (fs.readFileSync(file, 'utf8') === body) return true;
  } catch { /* install or upgrade it below */ }
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, body);
    console.warn(`[opencode] repin plugin installed in ${file}`);
    return true;
  } catch (e) { console.warn(`[opencode] repin plugin install failed: ${e.message}`); return false; }
}

function exactPinFacts(session, host, workdir, pinField) {
  return {
    cli: session.cli,
    runId: host.runId,
    workdir,
    pinned: (list().find((s) => s.id === session.id) || session)[pinField],
    claimed: new Set(list().filter((s) => s.id !== session.id && s[pinField]).map((s) => s[pinField])),
  };
}

// Apply one event from the pane's own adapter. This path never asks which file
// or database row is newest: the reported id is the lookup key, and local state
// is used only to validate that exact key before persisting it.
async function applyBreadcrumb(session, host, workdir, crumb) {
  if (session.cli === 'codex' && boundOrUnknown(session)) return { repin: null, why: 'shared binding' };
  let facts;
  let patch;
  if (session.cli === 'claude') {
    facts = exactPinFacts(session, host, workdir, 'sessionUuid');
    const root = paneRootPid(session.id);
    facts.pidTrusted = !!root && (pidIsPaneRootOrDirectChild(crumb.claudePid, root)
      || (Number.isInteger(host.exactAgentPid) && host.exactAgentPid === crumb.claudePid));
    patch = (id) => ({ sessionUuid: id });
  } else if (session.cli === 'codex') {
    facts = exactPinFacts(session, host, workdir, 'codexSessionId');
    const root = paneRootPid(session.id);
    facts.pidTrusted = !!root && (codexProcessPidTrusted(crumb.codexPid, root)
      || (Number.isInteger(host.exactAgentPid) && host.exactAgentPid === crumb.codexPid));
  } else if (session.cli === 'opencode') {
    facts = exactPinFacts(session, host, workdir, 'opencodeSessionId');
    facts.pidTrusted = crumb.pluginPid === paneRootPid(session.id);
  } else {
    return { repin: null, why: 'unsupported cli' };
  }

  const verdict = breadcrumbVerdict(crumb, session.id, facts);
  if (!verdict.repin && verdict.why !== 'already pinned') return verdict;

  if (session.cli === 'codex') {
    const reported = crumb?.payload?.transcript_path;
    const rollout = codexRolloutForBreadcrumb(crumb)
      || (reported == null ? await codexRolloutForId(crumb?.payload?.session_id) : null);
    // That fallback awaits a walk of the rollout tree, and the pane's own exit
    // handler calls in here and then deletes the host on the next line. If a
    // relaunch got a new host in the meantime, this crumb describes a launch
    // that is over and writing it would overwrite the new one's pin — the same
    // re-check tryCaptureCodexId and the claude re-pin both make.
    if (hosts.get(session.id) !== host) return { repin: null, why: 'relaunched during rollout lookup' };
    if (!rollout) return {
      repin: null,
      why: reported == null ? 'rollout not available yet' : 'invalid transcript_path',
      retry: reported == null,
    };
    patch = (id) => ({ codexSessionId: id, codexRollout: rollout });
    // A same-id resume is normally a no-op, but an older pin may lack the path
    // required by commandFor. Exact lifecycle data repairs that incomplete pin.
    if (!verdict.repin && facts.pinned === crumb.payload.session_id) {
      const current = list().find((s) => s.id === session.id) || session;
      if (current.codexRollout !== rollout) update(session.id, patch(facts.pinned));
    }
  } else if (session.cli === 'opencode') {
    const row = opencodeSessionInfo(crumb?.payload?.session_id);
    if (!row) return { repin: null, why: 'session missing from database', retry: true };
    if (row.parentId) return { repin: null, why: 'subagent session' };
    if (!cwdUnderWorkdir(row.directory, workdir))
      return { repin: null, why: 'database cwd outside the session folder' };
    patch = (id) => ({ opencodeSessionId: id });
  }

  // Remember only a process that passed both tree attribution and adapter data
  // validation. onExit runs after node-pty has reaped the process, so /proc may
  // already be gone when it performs the promised final breadcrumb read; a
  // later /clear crumb from this same long-lived agent remains attributable.
  host.exactAgentPid = session.cli === 'claude' ? crumb.claudePid
    : session.cli === 'codex' ? crumb.codexPid : crumb.pluginPid;
  if (verdict.repin || verdict.why === 'already pinned') host.exactRepinProven = true;
  if (verdict.repin) {
    console.warn(`[${session.cli}] re-pinning ${session.id}: ${facts.pinned || '(none)'} -> ${verdict.repin} (exact ${crumb.payload?.source || 'event'})`);
    update(session.id, patch(verdict.repin));
  }
  return verdict;
}

async function consumeBreadcrumb(session, host, workdir, force = false) {
  const fresh = takeBreadcrumb(session.id, session.cli);
  let pending = host.pendingExactBreadcrumb;
  if (fresh) {
    pending = { crumb: fresh, attempts: 0, nextAt: 0 };
    host.pendingExactBreadcrumb = null;
  }
  if (!pending || (!fresh && !force && Date.now() < pending.nextAt)) return;
  try {
    const verdict = await applyBreadcrumb(session, host, workdir, pending.crumb);
    if (verdict.retry && pending.attempts < BREADCRUMB_RETRIES) {
      host.pendingExactBreadcrumb = {
        crumb: pending.crumb,
        attempts: pending.attempts + 1,
        nextAt: Date.now() + BREADCRUMB_RETRY_MS,
      };
      return;
    }
    host.pendingExactBreadcrumb = null;
    if (!verdict.repin && verdict.why !== 'already pinned')
      console.warn(`[${session.cli}] ${session.id}: exact breadcrumb rejected (${verdict.why})`);
  } catch (e) {
    host.pendingExactBreadcrumb = null;
    console.warn(`[${session.cli}] ${session.id}: exact breadcrumb failed (${e && e.message})`);
  }
}

// Poll only a tiny file on local /tmp, frequently enough that a /clear followed
// by an immediate pane exit still persists its new id. Expensive transcript,
// rollout and database discovery retain their existing sparse cadence below.
function scheduleBreadcrumbCapture(session, workdir) {
  if (!CONVERSATION_ID[session.cli]) return;
  const prev = breadcrumbCapturing.get(session.id);
  if (prev) clearTimeout(prev);
  const host = hosts.get(session.id);
  let armed = null;
  // One rearm per tick, after the beat finishes rather than alongside it: the
  // codex fallback inside now awaits a walk of the rollout tree, and arming on
  // a fixed interval regardless would stack beats on a slow mount. Same shape
  // as the codex and claude watchers.
  const tick = async () => {
    if (hosts.get(session.id) !== host) {
      if (breadcrumbCapturing.get(session.id) === armed) breadcrumbCapturing.delete(session.id);
      return;
    }
    try { await consumeBreadcrumb(session, host, workdir); } catch { /* consumeBreadcrumb logs its own */ }
    if (hosts.get(session.id) !== host) {
      if (breadcrumbCapturing.get(session.id) === armed) breadcrumbCapturing.delete(session.id);
      return;
    }
    armed = setTimeout(tick, BREADCRUMB_MS);
    if (armed.unref) armed.unref();
    breadcrumbCapturing.set(session.id, armed);
  };
  tick();
}

// Once the pane's SessionStart hook has proven itself, the transcript scan is a
// backstop rather than the mechanism, so it runs on this cadence instead of
// REPIN_MS. Now that the scan is awaited rather than synchronous this is no longer
// about event-loop block time — it is only about not walking the bucket 3x a
// minute per pane for an answer the breadcrumb already gave. So it can be short:
// this also bounds how long a pin stays stale if a breadcrumb is ever LOST (the
// hook fired but its crumb never reached us), and that staleness costs one late
// Overview digest. Note the bound is this PLUS up to one beat, not exactly this:
// only a tick can scan, ticks come every REPIN_MS, and each one is armed after the
// previous finishes — so the first tick at or past the backstop can be as late as
// SCAN_BACKSTOP_MS + REPIN_MS, plus the new scan's own duration.
const SCAN_BACKSTOP_MS = 60_000;

/**
 * Should this tick run the transcript scan?
 *
 * Before the hook has proven itself the cadence is unchanged, so a pane with no
 * working hook (hook newly installed, crumb lost, a harness with no hook at all)
 * keeps the pre-existing behaviour and nothing regresses. Pure so the cadence is
 * testable without a live pane; exported for server/test/repin.test.mjs.
 */
export function claudeScanDue({ hookProven, lastScanAt }, now = Date.now()) {
  if (!hookProven) return true;
  return now - (lastScanAt || 0) >= SCAN_BACKSTOP_MS;
}

function scheduleClaudeCapture(session, workdir) {
  // A relaunch restarts the watch with a fresh window, so `since` can't drift
  // older and start admitting pre-relaunch threads as candidates.
  const prev = claudeCapturing.get(session.id);
  if (prev) clearTimeout(prev);
  const since = Date.now() - 2000;
  // The host this watch belongs to. Clearing `prev` above only cancels a PENDING
  // beat; now that a tick awaits, one can be mid-scan when a relaunch calls this
  // again, and that tick still has a rearm ahead of it — see rearm.
  const host = hosts.get(session.id);
  let warnedShared = false;
  // Has a breadcrumb from this pane ever named this pane's OWN conversation? That
  // is what demotes the scan to a backstop — see claudeScanDue.
  let hookProven = false;
  let lastScanAt = 0;

  // Read fresh, never captured: the scan awaits, so anything read before it is a
  // stale view of the world by the time it returns.
  const currentPin = () => (list().find((s) => s.id === session.id) || session).sessionUuid;
  const claimedByOthers = () =>
    new Set(list().filter((s) => s.id !== session.id && s.sessionUuid).map((s) => s.sessionUuid));
  // Is this watch still the pane's? A relaunch spawns a new host and a new watch,
  // and that one owns the pin from then on.
  const stillOurs = () => hosts.get(session.id) === host;

  // Returns whether to keep watching. Rearming is the caller's job (see `run`):
  // the scan awaits now, so a throw lands as a rejected promise rather than as an
  // exception in a setTimeout callback, and exactly one place deciding the next
  // beat is what keeps a failed tick from either killing the watcher or arming
  // two timers.
  const tick = async () => {
    if (!isRunning(session.id)) { claudeCapturing.delete(session.id); return false; }
    hookProven ||= !!host.exactRepinProven;
    if (folderIsShared(session.id, workdir, 'claude')) {
      if (!warnedShared) {
        warnedShared = true;
        console.warn(`[claude] ${session.id}: folder shared with another live session — following /clear only via breadcrumbs here`);
      }
    } else if (claudeScanDue({ hookProven, lastScanAt })) {
      const hit = await claudeCandidate(session.id, workdir, since);
      // Stamped AFTER the scan resolves, not before it. Nothing can overlap it —
      // the next beat is armed only once this tick returns — and stamping first
      // meant a scan that threw was not retried on the next beat the way `run`
      // logs, but skipped until the backstop expired.
      lastScanAt = Date.now();
      // Every input that decision rests on was read BEFORE the scan awaited, so
      // re-read them rather than mutating a world that has moved on:
      //   - this pane may have been relaunched, and the new watch owns the pin now
      //     (its `since` is newer, so `hit` may be pre-relaunch and wrong);
      //   - another claude pane may have gone live in this folder, which is
      //     precisely the case folderIsShared refuses to guess at — and it was
      //     false when this tick started;
      //   - `hit` may since have been pinned by the session it belongs to;
      //     claudeCandidate snapshots `claimed` before it walks the disk, so a
      //     conversation that was unclaimed then can be claimed now. Taking it
      //     anyway would make the owner's own breadcrumb bounce off 'claimed by
      //     another session' for good.
      if (hit && stillOurs() && !claimedByOthers().has(hit.uuid)
          && !folderIsShared(session.id, workdir, 'claude')) {
        const pin = currentPin();
        if (hit.uuid !== pin) {
          const why = await transcriptExists(pin) ? 'conversation was replaced (/clear)' : '--session-id was not honoured';
          // transcriptExists awaited too, so confirm ownership once more before
          // the write itself.
          if (stillOurs()) {
            console.warn(`[claude] re-pinning ${session.id}: ${pin} -> ${hit.uuid} (${why})`);
            update(session.id, { sessionUuid: hit.uuid });
          }
        }
      }
    }
    return true;
  };

  // One rearm per tick, whatever the tick did. A tick that throws logs and keeps
  // the watcher alive: dropping it would silently stop following /clear for the
  // rest of the pane's life, which is the failure this whole mechanism exists for.
  const run = () => tick()
    .catch((e) => {
      console.warn(`[claude] ${session.id}: repin tick failed (${e && e.message}) — retrying next beat`);
      return isRunning(session.id);
    })
    .then((again) => { if (again) rearm(); else claudeCapturing.delete(session.id); });

  let armed = null;
  function rearm(ms = REPIN_MS) {
    // This watch is no longer the pane's: either a relaunch during an in-flight
    // scan started a fresh one — which already owns the map entry, and arming here
    // would leave BOTH chains beating with only one reachable by clearTimeout, the
    // orphan keeping its own hookProven/lastScanAt and its own pre-relaunch
    // `since` — or the pane simply exited and nothing replaced it. Same
    // host-identity guard the grid timers use.
    if (!stillOurs()) {
      // Drop OUR entry on the way out. A fired Timeout still holds its callback
      // (node does not release `_onTimeout`), so leaving it in the map retains this
      // closure and the disposed host until the session next starts. Only ours
      // though: a newer watch's timer has to survive untouched.
      if (claudeCapturing.get(session.id) === armed) claudeCapturing.delete(session.id);
      return;
    }
    armed = setTimeout(run, ms);
    if (armed.unref) armed.unref();
    claudeCapturing.set(session.id, armed);
  }

  rearm(5000);
}

const opencodeCapturing = new Map(); // id -> pending re-pin timer

// As with Claude and codex, the pin has to keep up with the live conversation:
// starting a new opencode conversation writes a new `session` row, and a pin
// captured once at launch would keep pointing at the abandoned one.
function scheduleOpencodeCapture(session, workdir) {
  const prev = opencodeCapturing.get(session.id);
  if (prev) clearTimeout(prev);
  const since = Date.now() - 2000;
  let warnedShared = false;

  const tick = () => {
    if (!isRunning(session.id)) { opencodeCapturing.delete(session.id); return; }
    if (folderIsShared(session.id, workdir, 'opencode')) {
      if (!warnedShared) {
        warnedShared = true;
        console.warn(`[opencode] ${session.id}: folder shared with another live session — not following new conversations here`);
      }
    } else {
      const claimed = new Set(list().filter((s) => s.id !== session.id && s.opencodeSessionId).map((s) => s.opencodeSessionId));
      const pinned = (list().find((s) => s.id === session.id) || session).opencodeSessionId;
      const hit = captureOpencodeSession(workdir, since, claimed);
      if (hit && hit.id !== pinned) {
        if (pinned) console.warn(`[opencode] re-pinning ${session.id}: ${pinned} -> ${hit.id} (conversation was replaced)`);
        update(session.id, { opencodeSessionId: hit.id });
      }
    }
    const t = setTimeout(tick, REPIN_MS);
    if (t.unref) t.unref();
    opencodeCapturing.set(session.id, t);
  };

  const t0 = setTimeout(tick, 3000);
  if (t0.unref) t0.unref();
  opencodeCapturing.set(session.id, t0);
}

const agyCapturing = new Map();

// A tool in this pane's pinned conversation is waiting for the operator's
// permission. Only the pinned conversation counts: a pane that holds no pin
// (shared folder, nothing captured yet) shows nothing rather than a guess, and
// a new pin is a new token, so the old one's dialog never carries over.
function agyPermissionPending(id) {
  const pin = list().find((s) => s.id === id)?.antigravityConversationId;
  const step = pin ? agyWaitingStep(pin) : null;
  return step ? { kind: 'permission', source: 'antigravity-step', token: `${pin}:${step.idx}` } : null;
}

// Antigravity names each conversation database by its id, and the running agy
// holds `presence/<id>.lock` open for the conversation it is on, so the pane's
// own process names its conversation exactly (agyConversationForPid), in a
// shared folder too, and follows `/new`. Once agy can be read, nothing else
// moves the pin: a conversation another agy writes in this folder (the
// operator's shell, a tool of another agent) is not this pane's.
// Only when no agy process can be read does the folder story apply, like
// opencode: the conversation written here since launch, adopted while the pane
// holds no pin. A shared folder adopts nothing that way, and remembers it
// (antigravityCaptureSince, like fx) so a rival's conversation is never adopted
// once the folder clears, after a restart included.
function scheduleAgyCapture(session, workdir) {
  const prev = agyCapturing.get(session.id);
  if (prev) clearTimeout(prev);
  let since = (list().find((s) => s.id === session.id) || session).antigravityCaptureSince || Date.now() - 2000;
  let warnedShared = false;

  const tick = () => {
    if (!isRunning(session.id)) { agyCapturing.delete(session.id); return; }
    const current = list().find((s) => s.id === session.id) || session;
    const claimed = new Set(list().filter((s) => s.id !== session.id && s.antigravityConversationId).map((s) => s.antigravityConversationId));
    const pinned = current.antigravityConversationId;
    const owned = agyConversationForPid(paneRootPid(session.id));
    if (owned) {
      if (owned.id && !claimed.has(owned.id) && (owned.id !== pinned || current.antigravityCaptureSince)) {
        if (pinned && owned.id !== pinned) console.warn(`[antigravity] re-pinning ${session.id}: ${pinned} -> ${owned.id} (agy moved to it)`);
        update(session.id, { antigravityConversationId: owned.id, antigravityCaptureSince: undefined });
      }
    } else if (folderIsShared(session.id, workdir, 'antigravity')) {
      if (!warnedShared) {
        warnedShared = true;
        console.warn(`[antigravity] ${session.id}: folder shared with another live session — not following new conversations here`);
      }
      since = Date.now();
      if (!current.antigravityCaptureSince) update(session.id, { antigravityCaptureSince: since });
    } else if (!pinned) {
      const hit = captureAgyConversation(workdir, since, claimed);
      if (hit) update(session.id, { antigravityConversationId: hit.id, antigravityCaptureSince: undefined });
    }
    const t = setTimeout(tick, REPIN_MS);
    if (t.unref) t.unref();
    agyCapturing.set(session.id, t);
  };

  const t0 = setTimeout(tick, 3000);
  if (t0.unref) t0.unref();
  agyCapturing.set(session.id, t0);
}

const fxCapturing = new Map();

// fx names its session directory with the conversation id and records the
// binding in that session's manifest, so the same capture-and-pin story as
// codex/opencode works without asking fx anything.
function scheduleFxCapture(session, workdir) {
  const prev = fxCapturing.get(session.id);
  if (prev) clearTimeout(prev);
  let since = session.fxCaptureSince || Date.now() - 2000;
  let warnedShared = false;

  const tick = () => {
    if (!isRunning(session.id)) { fxCapturing.delete(session.id); return; }
    const current = list().find((s) => s.id === session.id) || session;
    const claimed = new Set(list().filter((s) => s.id !== session.id && s.fxSessionId).map((s) => s.fxSessionId));
    const pinned = current.fxSessionId;
    const owned = fxSessionForPid(paneRootPid(session.id));
    if (owned && !claimed.has(owned.id)) {
      if (owned.id !== pinned || current.fxCaptureSince) {
        update(session.id, { fxSessionId: owned.id, fxCaptureSince: undefined });
      }
    } else if (folderIsShared(session.id, workdir, 'fx')) {
      if (!warnedShared) {
        warnedShared = true;
        console.warn(`[fx] ${session.id}: folder shared with another live session — not following new conversations here`);
      }
      // Skipping is not enough. A conversation a rival started while we were
      // sharing stays on disk, and the moment that rival stops we would be
      // "alone" and adopt the newest one — which is theirs. Advance the floor
      // so only conversations begun after the folder cleared are ever eligible.
      since = Date.now();
      if (!current.fxCaptureSince) update(session.id, { fxCaptureSince: since });
    } else {
      const hit = captureFxSession(workdir, since, claimed);
      if (hit && hit.id !== pinned) {
        if (pinned) console.warn(`[fx] re-pinning ${session.id}: ${pinned} -> ${hit.id} (conversation was replaced)`);
        update(session.id, { fxSessionId: hit.id, fxCaptureSince: undefined });
      }
    }
    const t = setTimeout(tick, REPIN_MS);
    if (t.unref) t.unref();
    fxCapturing.set(session.id, t);
  };

  const t0 = setTimeout(tick, 3000);
  if (t0.unref) t0.unref();
  fxCapturing.set(session.id, t0);
}

// Conversation ids reach the launch line unquoted, and this one comes back out
// of a database rather than from us (Claude's uuid we mint ourselves). Shape-check
// it so nothing but an opencode session id can ever be interpolated.
const SES_ID = /^ses_[A-Za-z0-9_-]+$/;
// fx session ids reach the launch line unquoted too. fx itself accepts ASCII
// alphanumerics, '.', '_' and '-' up to 255 chars (newly minted ids are
// <ms>-<ns>-<16 hex>), and that set is exactly what is safe to interpolate.
const FX_ID = /^[A-Za-z0-9._-]{1,255}$/;

export function commandFor(session) {
  assertCodexLaunchAllowed(session);
  const cli = cliById(session.cli) || cliById('shell');
  if (cli.id === 'shell') return bashLaunch;
  if (cli.id === 'codex') {
    const binding = sharedBinding(session);
    if (!binding && session.codexSharedOnly) throw new ApiError(409, 'codex-import-incomplete', 'Finish adding this shared task before opening its terminal. No standalone session was started.');
    if (binding) {
      const helper = fileURLToPath(new URL('../../scripts/am-codex-context.mjs', import.meta.url));
      // The child verifies endpoint/home/thread via AM before exec. No --last,
      // rollout-existence fallback, prompt replay or standalone writer.
      return `exec ${shq(process.execPath)} ${shq(helper)} --base-url ${shq(`http://${INTERNAL_HOST}:${PORT}`)} tui ${shq(session.id)}`;
    }
  }
  // Quickstart: a prompt queued at creation rides the FIRST launch command
  // (claude 'p', codex 'p', agy -i 'p', opencode --prompt 'p') — the CLI
  // starts already working on it, no typing race against a booting TUI.
  const q0 = !session.everStarted && session.pendingPrompt ? shq(session.pendingPrompt) : '';
  const q0Images = !session.everStarted && Array.isArray(session.pendingImagePaths)
    ? session.pendingImagePaths.map((image) => shq(String(image))) : [];
  // The session's model / effort flags ride every branch below: each registry
  // command takes them, so none of these launches can come up on the CLI's
  // shared default instead (see config.js launchFlags).
  const f = launchFlags(session);
  const run = cli.run?.(f);
  const firstCommand = () => cli.withPrompt(q0, q0Images, f);

  // Claude keys conversations by working directory, so grouped sessions sharing
  // a folder would all `--continue` onto the SAME most-recent conversation. Pin
  // each session to its own conversation id instead: create it with
  // --session-id, resume it with --resume. Decide resume-vs-fresh by whether the
  // transcript exists on disk (NOT via `resume || fresh`: that chain also fired
  // when claude itself exited non-zero, silently respawning a crashed session
  // as a fresh conversation and eating the pane's "done" signal). The fresh
  // branch keeps `|| exec claude` as a last resort for an unsupported flag.
  if (cli.id === 'claude' && session.sessionUuid) {
    const fresh = `${run} --session-id ${session.sessionUuid}${q0 ? ` ${q0}` : ''} || exec ${run}`;
    if (!session.everStarted) return fresh;
    const projects = '"${CLAUDE_CONFIG_DIR:-$HOME/.claude}/projects"';
    const hasTranscript = `[ -n "$(find ${projects} -name '${session.sessionUuid}*' -print -quit 2>/dev/null)" ]`;
    return `if ${hasTranscript}; then exec ${cli.resume(session.sessionUuid, f)}; else ${fresh}; fi`;
  }

  if (cli.id === 'pi') {
    if (!UUID.test(session.sessionUuid || '')) throw new Error('pi session requires a valid session UUID');
    const seed = !session.everStarted ? [...q0Images.map((i) => `@${i}`), q0].filter(Boolean).join(' ') : '';
    return `exec ${cli.resume(session.sessionUuid, f)}${seed ? ` -- ${seed}` : ''}`;
  }

  // OpenClaw: first run needs its onboarding wizard (keys, workspace); once the
  // config exists, go straight to the TUI. Decided by config-file existence —
  // same honest pattern as the Claude transcript check.
  if (cli.id === 'openclaw') {
    // OpenClaw runs with its own HOME on local disk (see entrypoint.sh): its
    // state can't live on the FUSE bucket and it rejects symlinked paths.
    // Locally (no OPENCLAW_HOME) the real HOME is used unchanged.
    return 'HOME="${OPENCLAW_HOME:-$HOME}"; export HOME; '
      + `if [ -s "$HOME/.openclaw/openclaw.json" ]; then exec ${run}; `
      + `else openclaw onboard && exec ${run}; fi`;
  }

  // Codex: resume this agent's pinned conversation (captured from its rollout
  // file after launch — see scheduleCodexCapture). Existence-checked like
  // Claude, so a purged rollout starts fresh honestly and a crash ends the
  // pane instead of respawning. Unpinned sessions fall through to the generic
  // `resume --last` below (correct while the agent has its folder to itself).
  if (cli.id === 'codex' && session.codexSessionId && session.codexRollout) {
    return `if [ -f '${session.codexRollout}' ]; then exec ${cli.resume(session.codexSessionId, f)}; else exec ${run}; fi`;
  }

  // opencode (seen on 1.17.13): at startup it creates a DIRECTORY named
  // opencode.json at its own config path, then every message dies re-reading
  // it (EISDIR → the model silently never responds; the next launch exits
  // instantly). Clear a directory-shaped entry AND occupy the path with a real
  // config file — copied from opencode.jsonc when one exists — so the bug
  // can't re-trigger mid-session. An existing config FILE is left untouched.
  if (cli.id === 'opencode') {
    const guard = 'G="${XDG_CONFIG_HOME:-$HOME/.config}/opencode/opencode.json"; '
      + 'mkdir -p "$(dirname "$G")"; [ -d "$G" ] && rm -rf "$G"; '
      + '[ -e "$G" ] || { [ -f "${G}c" ] && cp "${G}c" "$G" || echo "{}" > "$G"; }; ';
    // Resume the conversation this session is PINNED to, by id. `--continue`
    // (below) takes the most-recent conversation in the CWD instead, which
    // ignores the pin entirely: after a reset a restart came back on whichever
    // conversation the folder touched last, and the pin the watcher maintains —
    // the one the digest, the trace panel and sharing all read — described a
    // different thread than the pane was showing. Existence-checked in JS rather
    // than in the shell, because the db is one file for all conversations (no
    // per-conversation path to test) and a missing row is fatal, not a fallback.
    const pin = session.opencodeSessionId;
    if (session.everStarted && pin && SES_ID.test(pin) && opencodeSessionExists(pin)) {
      return `${guard}exec ${cli.resume(pin, f)}`;
    }
    // Unpinned (or the conversation is gone): `--continue` resumes the
    // most-recent conversation in the CWD, so two opencode agents sharing a
    // folder would resume onto the SAME one (cross-talk) — same hazard as codex
    // `resume --last`. Only continue when this session holds its folder alone;
    // otherwise start fresh, and capture pins the new conversation right away
    // (see scheduleOpencodeCapture).
    const folder = session.path ?? session.id;
    const shared = list().some((o) => o.id !== session.id && o.cli === 'opencode' && (o.path ?? o.id) === folder);
    const base = session.everStarted && cli.cont && !shared
      ? `${cli.cont(f)} || exec ${run}`
      : `exec ${q0 && cli.withPrompt ? firstCommand() : run}`;
    return `${guard}${base}`;
  }

  // fx: `--continue` resumes the latest session for the WORKSPACE, so two fx
  // panes sharing a folder would both land on the same conversation. Resume the
  // PINNED id instead (captured after launch — see scheduleFxCapture), and
  // existence-check it in the shell exactly like Claude/Codex: a purged session
  // then starts fresh honestly, rather than fx exiting 1 with "saved session
  // not found." and killing the pane.
  if (cli.id === 'fx' && session.everStarted && session.fxSessionId && FX_ID.test(session.fxSessionId)) {
    const events = `"$HOME/.fx/sessions/${session.fxSessionId}/events.jsonl"`;
    return `if [ -f ${events} ]; then exec ${cli.resume(session.fxSessionId, f)}; else exec ${run}; fi`;
  }
  // Unpinned fx (first launch, or the pin is gone): remember that this pane has
  // shared its folder. If the sibling is later deleted, its conversation is
  // still on disk and `--continue` would adopt it. Keep starting fresh until
  // this pane acquires an exact pin; the watcher clears the floor then.
  if (cli.id === 'fx' && !session.fxSessionId) {
    const folder = session.path ?? session.id;
    const shared = list().some((o) => o.id !== session.id && o.cli === 'fx' && (o.path ?? o.id) === folder);
    if (shared || session.fxCaptureSince) {
      update(session.id, { fxCaptureSince: Date.now() });
      if (session.everStarted) return `exec ${run}`;
    }
  }

  // Antigravity: resume the PINNED conversation by id (captured after launch —
  // see scheduleAgyCapture), existence-checked in the shell like fx, so a
  // deleted conversation starts fresh rather than failing the launch.
  if (cli.id === 'antigravity' && session.everStarted && AGY_ID.test(session.antigravityConversationId || '')) {
    const db = `"$HOME/.gemini/antigravity-cli/conversations/${session.antigravityConversationId}.db"`;
    return `if [ -f ${db} ]; then exec ${cli.resume(session.antigravityConversationId, f)}; else exec ${run}; fi`;
  }

  // Unpinned Antigravity: `-c` continues the newest conversation in the folder,
  // so a pane that ever shared its folder keeps starting fresh until it holds a
  // pin, exactly like fx above: the sibling's conversation outlives the sibling.
  if (cli.id === 'antigravity' && !session.antigravityConversationId) {
    const folder = session.path ?? session.id;
    const shared = list().some((o) => o.id !== session.id && o.cli === 'antigravity' && (o.path ?? o.id) === folder);
    if (shared || session.antigravityCaptureSince) {
      update(session.id, { antigravityCaptureSince: Date.now() });
      if (session.everStarted) return `exec ${run}`;
    }
  }

  // codex without a pinned conversation: `resume --last` scopes to the cwd,
  // so in a SHARED folder it can resume a SIBLING's conversation (cross-talk).
  // Only resume when this session has the folder to itself; otherwise start
  // fresh — capture pins the new conversation right away.
  if (cli.id === 'codex' && session.everStarted) {
    const folder = session.path ?? session.id;
    const shared = list().some((o) => o.id !== session.id && o.cli === 'codex' && (o.path ?? o.id) === folder);
    if (shared) return `exec ${run}`;
  }

  // Other agents: resume when one likely exists, else a fresh launch. `exec` so
  // the agent is the PTY's foreground process; when it exits the session ends —
  // a clear "done" signal — and the fallback preserves that.
  if (session.everStarted && cli.cont) return `${cli.cont(f)} || exec ${run}`;
  if (q0 && cli.withPrompt) return `exec ${firstCommand()}`;
  return `exec ${run}`;
}

/**
 * Start the session's PTY and its grid, without any browser attached. Returns
 * true if it had to spawn. This is now the ONLY way a session starts, so the
 * Overview reply box waking a stopped agent and a browser opening a pane take
 * exactly the same path.
 */
export function ensureRunning(session, cols = 120, rows = 34) {
  assertCodexLaunchAllowed(session);
  // Nothing to start: a remote agent starts itself, on its own machine. Both
  // callers guard this too; keep the refusal here so no future one can spawn
  // a PTY for a pane that can never use it.
  if (isRemote(session.cli)) throw new ApiError(409, 'remote-agent', 'a remote agent runs on its own machine — nothing to start here');
  if (!cliById(session.cli)) {
    throw new ApiError(409, 'cli-unavailable', `CLI '${session.cli}' is no longer supported on this Space. Inspect its workspace files or archive/delete this session.`);
  }
  const existing = hosts.get(session.id);
  if (existing) return false;
  if (!ghostty) throw new Error(`libghostty-vt unavailable: ${ghosttyError}`);

  // The recorded workspace-relative path ('' = the workspaces root itself).
  // If the folder was deleted or moved, mkdir simply recreates it empty — no
  // tracking, no magic.
  const folder = session.path ?? session.id;
  const workdir = path.join(WORKSPACES_DIR, folder);
  fs.mkdirSync(workdir, { recursive: true });
  // A session runs inside the workspaces root, and `path` is only checked
  // lexically when it is recorded — so a symlink under a workspace can point
  // out of the tree, and an agent can make one. Check the resolved path so
  // the session and its folder trust stay inside the workspace boundary.
  const realRoot = fs.realpathSync(WORKSPACES_DIR);
  const realWork = fs.realpathSync(workdir);
  if (realWork !== realRoot && !realWork.startsWith(`${realRoot}${path.sep}`)) {
    throw new ApiError(409, 'invalid-workspace', 'The folder resolves outside the workspaces root — '
      + 'a session has to run inside it. Point the session at a folder in the tree, '
      + 'or copy what you need into one.');
  }

  // Codex neither inherits nor honours a `-c` override for trust, so its
  // answer is appended to config.toml here.
  //
  // Its update screen is the other thing that can block, and only on a launch
  // with no prompt. The cache behind it is refreshed in the background hours
  // after boot, so it is checked per launch rather than once, as a
  // compare-and-set. See first-run.js.
  if (session.cli === 'codex' && !boundOrUnknown(session)) {
    trustCodexWorkspace(realWork);
    dismissCodexUpdatePrompt(cliVersion('codex'));
  }
  // Antigravity keeps the same kind of exact-path list, but in JSON, so it is
  // a checked rewrite that writes nothing once the folder is listed and backs
  // off if agy touched the file meanwhile. See trustAgyWorkspace.
  if (session.cli === 'antigravity') trustAgyWorkspace(realWork);
  if (session.cli === 'claude' && session.everStarted && session.sessionUuid) {
    recoverClaudeTranscript(session, realWork);
  }
  // The login shell knows its own PTY-root pid before any `exec`. Adapters use
  // this marker to discard nested agent lifecycle events BEFORE they can
  // overwrite the top-level pane's breadcrumb; runner validation repeats the
  // process-tree check before persisting anything.
  const full = `export AM_PANE_PID=$$; ${commandFor(session)}`;
  const captureResize = cliById(session.cli)?.resizeMode === 'repaint';
  const runId = crypto.randomUUID();

  const env = {
    ...TERM_ENV,
    AM_SESSION: folder,
    AM_NAME: session.name,
    AM_ID: session.id,
    AM_RUN_ID: runId,
    AM_CLI: session.cli,
    // The server's own interpreter, for the repin hook's launcher check. The
    // hook runs inside the pane and has no other way to name it.
    AM_NODE_EXE: nodeExecutable(),
    AM_USER,
    AM_ROOT: WORKSPACES_DIR, // prompt shows $PWD relative to this
    // The port the agent API answers on. PORT is configurable, so a session
    // must be able to READ it rather than trust a number baked into a doc when
    // that doc was generated.
    AM_PORT: String(PORT),
    // Same reason, for the address: BIND_HOST is configurable too, and once it
    // names one interface the manager stops answering on localhost.
    AM_HOST: INTERNAL_HOST,
  };
  // Claude Code 2.1.341 can consult the main Git checkout's trust from a
  // worktree. Trust the resolved cwd under Claude's config lock before spawn.
  if (session.cli === 'claude') trustWorkspaceDir(realWork, realRoot);
  const term = pty.spawn('bash', ['-lc', full], {
    name: 'xterm-256color', cols, rows, cwd: workdir, env,
  });
  const vt = ghostty.createTerminal({ cols, rows, scrollbackLimit: SCROLLBACK_BYTES });
  const loadedHistory = loadTerminalHistory(HISTORY_DIR, session.id);
  // Older agent checkpoints may contain startup repaint frames or a turn that
  // trace hydration raced with Claude's own replay. Rebuild those once from
  // the trace. Shell history never used that path and remains safe to restore.
  const persistedHistory = captureResize
    && loadedHistory?.version < TERMINAL_HISTORY_VERSION ? null : loadedHistory;
  if (persistedHistory) {
    try {
      vt.feed(snapshotToRestoreAnsi({
        cols, rows, cursorRow: 0, cursorCol: 0, isAltScreen: false, cells: [],
        scrollbackLines: persistedHistory.lines,
      }));
    } catch (error) {
      console.error('[runner] history restore', error && error.message);
    }
  }
  let resolveExit;
  const exitPromise = new Promise((resolve) => { resolveExit = resolve; });
  const host = {
    id: session.id,
    cli: session.cli,
    runId,
    pty: term,
    vt,
    cols,
    rows,
    captureResize,
    resizeCapture: null,
    repaintArchive: null,
    historyStyles: new Map((persistedHistory?.lines || [])
      .filter((line) => line.text && line.ansi).map((line) => [line.text, line.ansi])),
    terminalModes: createTerminalModeTracker(),
    startupHistory: captureResize ? persistedHistory : null,
    exitPromise,
    resolveExit,
    historyCheckpoint: null,
    traceHistoryPage: null,
    traceHistoryTimer: null,
    subs: new Set(),
    controller: null,
    gridTimer: null,
    startedAt: Date.now(),
    lastOutputAt: Date.now(),
    outputSeq: 0,
    screenChangedAt: Date.now(),
    // A prompt that rides the launch command is work from the first frame.
    inputSeen: !session.everStarted && !!(session.pendingPrompt || session.pendingImagePaths?.length),
    bells: 0,
  };
  host.inputRequired = createInputRequiredTracker({
    id: session.id, runId, cli: session.cli,
    native: session.cli === 'antigravity' ? () => agyPermissionPending(session.id) : null,
  });
  host.historyCheckpoint = createTerminalHistoryCheckpoint({
    directory: HISTORY_DIR,
    id: host.id,
    delayMs: HISTORY_SAVE_MS,
    snapshot: () => {
      const snap = host.vt.snapshot({ includeScrollback: true });
      learnHistoryStyles(host, host.vt, snap);
      if (!captureResize) {
        return { ...snap, scrollbackLines: withHistoryStyles(host, snap.scrollbackLines) };
      }
      const archive = host.repaintArchive ?? terminalArchive(host.vt, snap);
      return {
        cols: host.cols,
        scrollbackLines: withHistoryStyles(host, logicalHistory(archive)),
      };
    },
    blocked: () => !!host.resizeCapture,
    persistedBody: persistedHistory?.body || null,
  });

  term.onData((chunk) => {
    host.lastOutputAt = Date.now();
    host.outputSeq++;
    host.terminalModes.feed(chunk);
    host.inputRequired.observeOutput(chunk);
    if (host.traceHistoryTimer) {
      clearTimeout(host.traceHistoryTimer);
      host.traceHistoryTimer = null;
    }
    if (host.traceHistoryPage) armTraceHydration(host);
    let txn = host.resizeCapture;
    if (!txn && host.startupHistory) {
      startCapturedGrid(host, host.cols, host.rows, null, false);
      txn = host.resizeCapture;
    }
    if (txn) {
      try { txn.vt.feed(chunk); } catch (e) { console.error('[runner] resize capture', e && e.message); }
      txn.sawData = true;
      for (let i = 0; i < chunk.length; i++) {
        if (chunk.charCodeAt(i) === 7) { host.bells++; host.lastBellAt = Date.now(); }
      }
      armCapturedGrid(host, txn);
      return;
    }

    // This is real output outside a resize transaction. It may have advanced
    // scrollback, so the next transaction takes a fresh canonical boundary.
    host.repaintArchive = null;
    try { host.vt.feed(chunk); } catch (e) { console.error('[runner] vt.feed', e && e.message); }
    host.historyCheckpoint.schedule();

    // State detection rides the feed path: the grid is already current, so there
    // is nothing to poll and no subprocess to spawn.
    sampleScreen(host);
    for (let i = 0; i < chunk.length; i++) {
      if (chunk.charCodeAt(i) === 7) { host.bells++; host.lastBellAt = Date.now(); }
    }

    for (const sub of host.subs) sub.onData(chunk);
  });

  term.onExit(() => {
    // Do one final local read before releasing this launch's nonce. In
    // particular, `/clear` followed immediately by quit must still persist the
    // conversation that was on screen when the pane ended.
    // Not awaited — onExit is synchronous and the teardown below must not wait
    // on a bucket walk. The write it may perform re-checks host ownership
    // first, so landing after the hosts.delete below (or after a relaunch) is
    // safe: it either still owns the pin or declines to touch it.
    consumeBreadcrumb(session, host, workdir, true)
      .catch((e) => console.warn(`[${session.cli}] ${session.id}: final breadcrumb read failed (${e && e.message})`));
    hosts.delete(session.id);
    clearPaneInput(session.id);   // a dead pane holds no input line
    host.inputRequired.close();
    stopping.delete(session.id);
    if (host.gridTimer) { clearTimeout(host.gridTimer); host.gridTimer = null; }
    if (host.traceHistoryTimer) { clearTimeout(host.traceHistoryTimer); host.traceHistoryTimer = null; }
    if (host.sampleTimer) { clearTimeout(host.sampleTimer); host.sampleTimer = null; }
    if (host.resizeCapture) {
      clearCaptureTimers(host.resizeCapture);
      try { host.resizeCapture.vt.dispose(); } catch {}
      host.resizeCapture = null;
    }
    host.historyCheckpoint.flush();
    try { host.vt.dispose(); } catch {}
    for (const sub of host.subs) sub.onExit();
    host.subs.clear();
    host.resolveExit();
  });

  hosts.set(session.id, host);
  launched.add(session.id);
  stopping.delete(session.id);
  if (!persistedHistory && captureResize) hydrateTraceHistory(session, host);
  if (!session.everStarted) update(session.id, {
    everStarted: true, pendingPrompt: undefined, pendingImagePaths: undefined,
  });
  if (session.cli !== 'codex' || !boundOrUnknown(session)) scheduleBreadcrumbCapture(session, workdir);
  if (session.cli === 'codex' && !boundOrUnknown(session)) scheduleCodexCapture(session, workdir);
  if (session.cli === 'opencode') scheduleOpencodeCapture(session, workdir);
  if (session.cli === 'fx') scheduleFxCapture(session, workdir);
  if (session.cli === 'antigravity') scheduleAgyCapture(session, workdir);
  if (session.cli === 'claude') scheduleClaudeCapture(session, workdir);
  return true;
}

/**
 * Subscribe a viewer to a session, starting it if needed.
 *
 * Unlike the tmux version this does NOT spawn anything per viewer, and
 * `handle.kill()` only unsubscribes — closing a tab must never stop an agent.
 * `handle.restore()` returns a canonical snapshot: Ghostty's complete plain-text
 * history followed by a styled visible-screen repaint. It never replays an
 * arbitrary suffix of old PTY bytes at a new geometry.
 */
// `watch`: a viewer that only looks (the board's Terminal card). It never starts
// a stopped session, never controls the grid and never types.
export function attach(session, cols, rows, { watch = false } = {}) {
  if (watch) {
    if (!hosts.get(session.id)) throw new ApiError(409, 'not-running', 'the agent is not running');
  } else ensureRunning(session, cols, rows);
  const host = hosts.get(session.id);
  if (!host) throw new ApiError(409, 'input-not-ready', 'session failed to start');

  const sub = {
    onData: () => {},
    onExit: () => {},
    onGrid: () => {},
    want: preferredGrid(cols, rows, host),
    watch,
  };
  host.subs.add(sub);
  if (!host.controller && !watch) host.controller = sub;
  // Existing viewers need to know that the session is now shared. The new
  // viewer receives the same role/count in its restore frame below.
  notifyGrid(host, false);
  if (host.controller === sub && (sub.want.cols !== host.cols || sub.want.rows !== host.rows)) scheduleGrid(host);

  return {
    onData: (cb) => { sub.onData = (d) => { try { cb(d); } catch {} }; },
    onExit: (cb) => { sub.onExit = () => { try { cb(); } catch {} }; },
    onGrid: (cb) => { sub.onGrid = (c, r, controller, viewers, reset) => { try { cb(c, r, controller, viewers, reset); } catch {} }; },
    // Input and terminal-query responses are accepted from one emulator only.
    write: (d, { terminalReply = false } = {}) => {
      if (host.controller !== sub) return;
      // A terminal query answered by the emulator is not someone typing, and
      // must not look like text left on the input line. It also must not be
      // held back: a TUI waiting on a device report would stall.
      if (terminalReply) { try { host.pty.write(d); } catch {} return; }
      host.inputRequired.observeInput();
      // Checking the line, typing the prompt and pressing Enter is one
      // transaction. A keystroke landing inside it would be submitted by our
      // own Enter — the same merge, just later. Held, not dropped: it is
      // replayed after the Enter, where it starts a line of its own.
      if (host.sending) { host.heldInput.push(d); return; }
      notePaneInput(host, d);
      try { host.pty.write(d); } catch {}
    },
    // Every viewer remembers what it can display, but only the current
    // controller's request changes the PTY.
    resize: (c, r) => {
      if (!Number.isFinite(c) || !Number.isFinite(r)) return;
      const want = preferredGrid(c, r, host);
      const had = sub.want;
      sub.want = want;
      if (had && had.cols === want.cols && had.rows === want.rows) return;
      if (host.controller === sub) scheduleGrid(host);
    },
    claim: () => {
      if (watch || !host.subs.has(sub) || host.controller === sub) return;
      host.controller = sub;
      notifyGrid(host, false);
      scheduleGrid(host);
    },
    restore: () => {
      let snap;
      try { snap = host.vt.snapshot({ includeCells: true, includeScrollback: true }); } catch { return null; }
      return {
        ansi: viewerRestoreAnsi(host, host.vt, snap),
        cols: snap.cols,
        rows: snap.rows,
        viewers: host.subs.size,
        controller: host.controller === sub,
      };
    },
    // Detach this viewer only. The session, its grid and its scrollback stay.
    kill: () => {
      const controlled = host.controller === sub;
      host.subs.delete(sub);
      if (controlled) host.controller = [...host.subs].find((x) => !x.watch) || null;
      notifyGrid(host, false);
      if (controlled && host.controller) scheduleGrid(host);
    },
  };
}

/**
 * Is this pane's input line empty?
 *
 * AM sends a prompt by typing it into the TUI and pressing Enter, and it never
 * clears the composer first — clearing would destroy whatever the operator had
 * typed there. So the prompt is glued onto whatever is already on the line and
 * both are submitted as one message (#165).
 *
 * Knowing the line is empty means reading the composer, and the eight CLIs each
 * draw one differently: `❯ `, `› `, `┃ `, a shell's arbitrary PS1, a question
 * from a first-run prompt. None of that can be matched by pattern. But AM does
 * not have to RECOGNISE a composer, only notice a change in one — and it knows
 * exactly when to look. The instant before the first keystroke after a submit,
 * the line is empty by construction, so whatever the grid shows then is this
 * pane's own picture of "empty".
 *
 * So: keep that picture and compare against it. Identical means nothing is on
 * the line. Anything else means something is — including every case a ledger of
 * typed characters cannot model, because they all move the cursor or change the
 * text in front of it: a command recalled with Up, an edit in the middle of a
 * line, a line long enough to wrap onto another row.
 *
 * The comparison is deliberately one-sided. Looking exactly like empty is the
 * only thing that permits a send; everything else refuses. For a guard whose
 * job is to stop two messages becoming one, "I could not tell" has to mean no.
 */
const lineTouched = new Set();      // panes typed into since their last submit
const lineEmpty = new Map();        // id -> what an empty line looks like here

/** The cursor, and the text in front of it. */
// A TUI's prompt is not plain spaces: Claude Code's idle composer is `❯`
// followed by U+00A0. JS `\s` already covers NBSP and the other Unicode
// spaces, so collapsing on it is enough to compare two spellings of the same
// empty line — what the NBSP actually broke was the REPORT, because `trim()`
// removed it and left a refusal quoting the bare "❯" as the unsent text. The
// marker comes off separately, below, so what is quoted is what was typed.
const flatten = (text) => String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
// The decoration a composer opens with, which is not something anyone typed.
const PROMPT_MARKER = /^[\s\u2502\u2503|>\u276f\u203a\u27e9\u25b6]+/;
/** Does this row open the way a composer does? */
// A prompt marker stands alone: `❯ `, `› `, `> `. Codex's banner opens
// `│ >_ OpenAI Codex (v0.154.0) │`, which is a logo, not somewhere to type —
// and taking that box as the composer made a typed line read as an empty one.
const startsWithMarker = (text) => /^[\s\u2502\u2503|]*[>\u276f\u203a\u27e9\u25b6](?:\s|$)/
  .test(String(text || ''));
/** A horizontal rule: the border a TUI draws around its composer. */
const isRule = (text) => {
  const bare = String(text || '').trim();
  return bare.length >= 8 && /^[\u2500-\u257f\s]+$/.test(bare) && /[\u2500-\u257f]/.test(bare);
};

/**
 * What is on this pane's input line.
 *
 * Located by the rules a TUI draws around its composer, NOT by the cursor's
 * row. While the agent is working the cursor is wherever the redraw left it,
 * and Claude Code echoes every submitted prompt into the transcript as its own
 * `❯ <text>` line — so reading the cursor's row reported the operator's own
 * previous message, already delivered and answered, as unsent input. The
 * transcript is above the composer's top rule; nothing up there is input.
 *
 * Inside the box, the text in FRONT of the cursor is what has been typed: the
 * hint an empty composer shows ("Try …") sits after it. With the cursor
 * elsewhere the whole region is compared instead, which is stable because it is
 * located the same way on both sides of the comparison.
 */
export function composerShape(snapshot) {
  if (!snapshot) return null;
  const lines = snapshot.visibleLines || [];
  // The lowest ruled box that holds a prompt. A TUI rules more than one thing:
  // Codex's welcome box lists the model and directory between the same kind of
  // rules, and taking that as the composer made a typed line read as an empty
  // one — the opposite failure, and the one that matters.
  const rules = [];
  for (let i = lines.length - 1; i >= 0; i--) if (isRule(lines[i].text)) rules.push(i);
  let top = -1, bottom = -1;
  for (let r = 0; r + 1 < rules.length && top < 0; r++) {
    const [low, high] = [rules[r], rules[r + 1]];
    if (low <= high + 1) continue;
    if (lines.slice(high + 1, low).some((l) => startsWithMarker(l.text))) { top = high; bottom = low; }
  }
  if (top >= 0) {
    const rows = lines.slice(top + 1, bottom);
    const at = rows.findIndex((l) => l.row === snapshot.cursorRow);
    // EVERY row of the box, not just the cursor's. A line that fills its row
    // exactly leaves the cursor at the start of the wrapped continuation, and
    // reading only that row called a full line of typing an empty one.
    const all = rows.map((l) => l.text).join(' ');
    return {
      alt: !!snapshot.isAltScreen,
      located: true,
      cursorInside: at >= 0,
      // What is in FRONT of the cursor is what was typed; the hint an empty
      // composer shows sits after it.
      typed: at >= 0
        ? flatten(rows.slice(0, at).map((l) => l.text).concat(rows[at].text.slice(0, snapshot.cursorCol)).join(' '))
        : '',
      full: flatten(all),
    };
  }
  // No box to find — a shell, or a TUI that draws none (Codex). The cursor's
  // row, and when that row is the continuation of a wrapped prompt line, the
  // rows above it back to the one the prompt marker opens: a narrow pane wraps
  // `› [Pasted Content 1063 chars]` over two rows, and the cursor's row alone
  // held only its tail. Bounded, and only up to a marker; without one the
  // cursor's row stands alone as before.
  const at = lines.findIndex((l) => l.row === snapshot.cursorRow);
  let from = at;
  if (at >= 0 && !startsWithMarker(lines[at].text)) {
    for (let i = at - 1; i >= Math.max(0, at - WRAP_ROWS); i--) {
      if (isRule(lines[i].text) || !lines[i].text.trim()) break;
      if (startsWithMarker(lines[i].text)) { from = i; break; }
    }
  }
  const before = at < 0 ? ''
    : flatten(lines.slice(from, at).map((l) => l.text).concat(lines[at].text.slice(0, snapshot.cursorCol)).join(' '));
  return {
    alt: !!snapshot.isAltScreen, located: false, cursorInside: false, typed: before, full: before,
    // Whether what was read opens with a prompt marker: a composer, rather
    // than whatever line the cursor happens to be on.
    marked: at >= 0 && startsWithMarker(lines[from].text),
  };
}
// How far up a wrapped prompt line is followed (see composerShape).
const WRAP_ROWS = 8;

/**
 * The composer a prompt was just typed into, for the submit check — or null
 * when it cannot be positively identified.
 *
 * A ruled box (Claude Code) answers for itself, as in composerShape. Codex
 * draws none, and from 0.162 shows a paste under 1000 chars as its text: over
 * as many rows as it takes, a blank row for each blank line in it, the cursor
 * at its end. composerShape's short walk up from the cursor does not reach the
 * marker of such a composer. Walking further is only safe anchored to the
 * LIVE composer, never to "some row with a marker above the cursor": Codex
 * echoes every submitted prompt into the transcript as `› …`, and a dialog
 * drawn below that echo would otherwise read as a composer holding it. So:
 *  - only the bottom-most marker row on the screen opens the composer;
 *  - the cursor sits on it or below it, with no rule in between;
 *  - nothing below the cursor is a numbered option or a dialog's key hints;
 *  - and the block is what the caller compares, in full (promptInComposer).
 * Text alone cannot tell a composer from a dialog that happens to show the
 * same words; that is settled around the Enter instead (submitConfirmed).
 * `scrolled` is Codex's mark on a composer too tall for the screen: the `↑` at
 * the end of its top row, which then shows only the prompt's tail.
 * `notice` is a status drawn on the cursor's row after the text (Codex's
 * "Waiting for startup"), in its exact form; it is not part of the composer.
 */
const MENU_ROW = /^[\s│┃|]*(?:[>❯›⟩▶]\s*)?\d+[.)]\s/;
const DIALOG_HINT = /\b(?:enter to (?:confirm|continue|select|submit)|esc to (?:cancel|skip|close|go back)|enter continue|esc skip|press enter)\b/i;
const SCROLLED = /↑\s*$/;
export function liveComposer(snapshot, { notice = null } = {}) {
  const shape = composerShape(snapshot);
  if (!shape || shape.located) return shape;
  const lines = snapshot.visibleLines || [];
  let from = -1;
  for (let i = lines.length - 1; i >= 0 && from < 0; i--) if (startsWithMarker(lines[i].text)) from = i;
  const at = lines.findIndex((l) => l.row === snapshot.cursorRow);
  if (from < 0 || at < from) return null;
  const block = lines.slice(from, at + 1).map((l) => l.text);
  if (block.some(isRule)) return null;
  if (lines.slice(at + 1).some((l) => MENU_ROW.test(l.text) || DIALOG_HINT.test(l.text))) return null;
  let last = block[block.length - 1].slice(0, snapshot.cursorCol);
  if (notice) last = last.replace(notice, '');
  const scrolled = SCROLLED.test(block[0]);
  const rows = block.slice(0, -1).concat(last);
  if (scrolled) rows[0] = rows[0].replace(SCROLLED, '');
  const typed = flatten(rows.join(' '));
  return { alt: !!snapshot.isAltScreen, located: false, cursorInside: false, typed, full: typed, marked: true, scrolled };
}

/**
 * Is `text` what the composer holds? `{ body, holds }`, body null when no
 * composer could be identified, '' when it is empty.
 *
 * Compared with all whitespace removed: the terminal wraps long lines, and a
 * wrap can fall inside a word — or inside `[Pasted Content 1063 chars]`. In a
 * ruled box the prompt's placeholder or its last characters are enough, since
 * the box holds nothing else. Codex's composer is found by a wider walk, so
 * there the whole block must BE the prompt, from the marker row down: its
 * placeholder exactly, or the prompt itself — or only its tail once Codex has
 * scrolled the composer and marked it so. Anything else in the block (a
 * transcript line, a dialog) and it is not ours.
 */
export function promptInComposer(snapshot, confirm, text) {
  const squash = (v) => String(v || '').replace(/\s+/g, '');
  const shape = liveComposer(snapshot, { notice: confirm.notice });
  if (!shape || !(shape.located || shape.marked)) return { body: null, holds: false };
  const body = squash(composerBody(shape));
  const flat = squash(text);
  if (!body) return { body, holds: false };
  if (shape.located) {
    return { body, holds: confirm.pasted.test(body) || body.includes(flat.slice(-Math.min(24, flat.length))) };
  }
  const placeholder = new RegExp(`^(?:${confirm.pasted.source})$`);
  return { body, holds: placeholder.test(body) || body === flat
    || (shape.scrolled && body.length >= Math.min(24, flat.length) && flat.endsWith(body)) };
}

// ONE prompt marker, not every glyph that could be one: stripping greedily
// turned a typed `❯ >` into nothing at all and let the send through.
const ONE_MARKER = /^[\s\u2502\u2503|]*[>\u276f\u203a\u27e9\u25b6][^\S\r\n]?/;
/** The composer with its decoration taken off: what someone actually typed. */
export const composerBody = (shape) => shape
  ? (shape.cursorInside ? shape.typed : shape.full).replace(ONE_MARKER, '').trim() : '';

/**
 * Does `now` still look like the empty line `empty` was a picture of?
 *
 * Equal text is the ordinary answer. The suffix cases are a redraw of the SAME
 * empty line at a different width: narrowing a pane wraps the prompt, so the
 * cursor's row holds only its tail, and widening puts the whole prompt back on
 * one row. The operator rotating a phone must not read as text appearing on the
 * line. Both directions, because a pane can go either way.
 */
export const sameComposer = (a, b) => {
  if (!a || !b || a.alt !== b.alt) return false;
  if (a.full === b.full) return true;
  if (!a.full || !b.full) return false;
  return a.full.endsWith(b.full) || b.full.endsWith(a.full);
};

/** Wait for the pane to stop painting, bounded. */
async function settled(host, quietMs = 250, maxMs = 3000) {
  const deadline = Date.now() + maxMs;
  let last = host.outputSeq;
  for (;;) {
    await new Promise((r) => setTimeout(r, quietMs));
    if (host.outputSeq === last) return true;
    if (Date.now() >= deadline) return false;   // still busy; take what we have
    last = host.outputSeq;
  }
}

const shapeNow = (host) => {
  try { return composerShape(host.vt.snapshot({ includeCells: false })); } catch { return null; }
};

/**
 * Follow the pane's input well enough to know when the line was last empty.
 * Called with the keystroke still UNWRITTEN, which is what makes the first one
 * after a submit a reliable photograph of an empty composer.
 */
// Reports a terminal sends on its own that could never put text on the line:
// focus in/out, and mouse presses, releases and motion. `isTerminalReply`
// covers the answers to a TUI's queries but not these, so opening a pane or
// clicking in it counted as typing — the guard then photographed a baseline
// with nothing typed and refused the next send on the difference.
const NOT_TYPING = /^(?:\x1b\[[IO]|\x1b\[M[\s\S]{3}|\x1b\[<[0-9;]*[Mm])+$/;
/** Could this input put text on the line? Reports a terminal sends cannot. */
export const isTypedInput = (data) => {
  const text = String(data == null ? '' : data);
  return !!text && !NOT_TYPING.test(text);
};

function notePaneInput(host, data) {
  const id = host.id;
  const text = String(data == null ? '' : data);
  if (!isTypedInput(text)) return;
  host.inputSeen = true;
  // The operator is at the line AM could not confirm (UNSENT_LINE): from now
  // on a line that reads empty is theirs to vouch for (unsubmittedInput).
  if (lineEmpty.get(id) === UNSENT_LINE) unsentSeen.add(id);
  if (!lineTouched.has(id)) {
    const shape = shapeNow(host);
    if (shape) lineEmpty.set(id, shape); else lineEmpty.delete(id);
    lineTouched.add(id);
  }
  // A submit empties the line again, whoever pressed it — but only if nothing
  // was typed after it in the same chunk.
  const lastBreak = Math.max(text.lastIndexOf('\r'), text.lastIndexOf('\n'));
  if (lastBreak === text.length - 1) lineTouched.delete(id);
}

/** Forget the line: it was submitted by us, or the pane is gone. */
function clearPaneInput(id) { lineTouched.delete(id); lineEmpty.delete(id); unsentSeen.delete(id); }

/**
 * What is in the way of sending, or null when the line is clear.
 *
 * A pane nobody has touched since its last submit needs no grid read at all,
 * which is the overwhelmingly common case and costs nothing.
 */
/**
 * The verdict on one reading of the line: null when it is clear, otherwise the
 * text in the way. Exported so the grids in the tests exercise the decision and
 * not only the formatter that feeds it.
 *
 * Nothing here compares against what AM last sent. It did, as a second way to
 * recognise our own prompt echoed back, and that was a hole: pressing Up recalls
 * the exact command we just sent, so a line holding REAL unsent input matched
 * and was called clear — the merge this guard exists to prevent, arrived at by
 * the guard itself. Our echo is excluded by WHERE it is, in the transcript above
 * the composer's rule, which does not care what it says.
 */
export function lineVerdict(now, empty) {
  if (!now) return null;   // no grid to read: say nothing rather than block
  if (now.located && now.cursorInside) {
    // A composer we can see into answers for itself.
    const body = composerBody(now);
    return body || null;
  }
  // The cursor is elsewhere, or there is no box: the only honest question left
  // is whether this looks like the picture taken when the line was empty.
  if (!empty) return composerBody(now) || null;
  if (sameComposer(now, empty)) return null;
  const shown = now.full.startsWith(empty.full)
    ? now.full.slice(empty.full.length).trim() : composerBody(now);
  return shown || null;
}

// The line after a send AM typed but could not confirm (submitConfirmed's
// unsent). Text typed into a woken TUI can be painted long after AM stopped
// watching, so an empty-looking line proves nothing: the mark holds until
// someone submits the line in the pane, the pane restarts, or the operator
// dismisses the failed delivery (clearUnsentLine).
// Lifted too once the operator has typed in the pane and the line then
// reads empty (Ctrl+U, a manual clear): the same operator input that clears the
// red deliveryError mark, so the two never disagree — no red, yet refused.
const UNSENT_LINE = Object.freeze({ alt: false, located: false, typed: '\u0000unsent', full: '\u0000unsent' });
const unsentSeen = new Set();   // panes the operator typed in since an UNSENT_LINE
export function clearUnsentLine(id) {
  if (lineEmpty.get(id) === UNSENT_LINE) clearPaneInput(id);
}

export function unsubmittedInput(id) {
  const host = hosts.get(id);
  if (!host) { clearPaneInput(id); return null; }
  if (!lineTouched.has(id)) return null;
  if (lineEmpty.get(id) === UNSENT_LINE) {
    const shape = shapeNow(host);
    const verdict = lineVerdict(shape, UNSENT_LINE);
    // Positively empty, after the operator worked the line: clear.
    if (!verdict && shape && unsentSeen.has(id)) { clearPaneInput(id); return null; }
    return verdict || 'an earlier prompt AM typed but could not confirm, which may still appear';
  }
  const verdict = lineVerdict(shapeNow(host), lineEmpty.get(id));
  if (!verdict) lineTouched.delete(id);
  return verdict;
}

/** Type a line into the session's terminal (works with no browser attached). */
export async function sendInput(id, text, opts = {}) {
  const host = hosts.get(id);
  if (!host || stopping.has(id)) throw new ApiError(409, 'input-not-ready', 'session is not running');
  // `runId`: this text was meant for one launch of the pane, and a replacement
  // process (a restart, a stop and reopen) must not inherit it.
  const ours = () => !opts.runId || (hosts.get(id) === host && host.runId === opts.runId && !stopping.has(id));
  if (!ours()) throw new ApiError(409, 'input-not-ready', 'session was restarted since this input was meant for it');
  refuseWhileRetrying(id);
  // One delivery at a time per pane: two at once would interleave their text
  // on one line as surely as a keystroke would. A second one is refused at
  // once rather than queued: the first can take its whole cool-off schedule
  // (up to ~106 s) to land or fail, and a caller left waiting that long
  // retries — the duplicate this exists to prevent.
  if (host.sendInFlight) {
    throw new ApiError(409, 'input-line-busy',
      'an earlier prompt to this session is still being delivered, and sending now could put both on one line. Try again once that delivery has finished.');
  }
  host.sendInFlight = true;
  const previous = host.sendChain || Promise.resolve();
  let done;
  host.sendChain = new Promise((resolve) => { done = resolve; });
  try { await previous; } catch {}
  if (!ours()) { host.sendInFlight = false; done(); throw new ApiError(409, 'input-not-ready', 'session was restarted since this input was meant for it'); }
  host.sending = true;
  host.heldInput = [];
  try {
    return await typeAndSubmit(host, id, text, opts);
  } finally {
    const held = host.heldInput || [];
    host.sending = false;
    host.heldInput = [];
    // Let the pane finish repainting before anything is replayed. Our Enter
    // leaves the line empty, but the shell has not drawn its new prompt yet,
    // and whatever is photographed as "empty" for the replayed keystrokes is
    // the picture the operator's next send is judged against. Taken too early
    // it is the command we just submitted, and clearing the replayed text then
    // recovers nothing.
    if (held.length) await settled(host);
    // Replay in order, now that the line is ours no longer.
    for (const chunk of held) {
      notePaneInput(host, chunk);
      try { host.pty.write(chunk); } catch {}
    }
    host.sendInFlight = false;
    done();
  }
}

// Has the TUI painted back the text we just typed into its composer?
//
// The text is matched with the composer's border and line breaks allowed
// between any two characters: a prompt of several rows (pasted lines, or one
// long line wrapped) is painted with the box's border between its rows, so the
// end of the text is not one run on the screen. Where the text has a space the
// screen must have a gap too, so "foo bar" is not found in "foobar".
//
// A paste of three or more lines is not painted at all: OpenCode shows
// `[Pasted ~N lines]` in its place, and that placeholder is the echo. Without
// this a fresh OpenCode session never got its Enter for a multi-line prompt
// (every board message is one), and the prompt sat in the composer unsent.
//
// `before` is the screen from just before the text was typed. The echo must
// be NEW: the same text or the same placeholder already in the history above
// the composer proves nothing, and pressing Enter then would submit an empty
// or half-ready composer. The placeholder must also carry this paste's own
// line count.
const GAP = '[\\s│┃]';
const countMatches = (re, s) => (String(s || '').match(re) || []).length;
function echoPattern(text) {
  const probe = String(text || '').replace(/[\s│┃]+/g, ' ').trim().slice(-48);
  if (!probe) return null;
  const parts = [...probe].map((ch) => (ch === ' ' ? null : ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  let src = '';
  for (let i = 0; i < parts.length; i++) {
    if (parts[i] === null) continue;
    if (src) src += parts[i - 1] === null ? `${GAP}+` : `${GAP}*`;
    src += parts[i];
  }
  return new RegExp(src, 'g');
}
export function inputEchoedOnScreen(text, screen, { paste = false, before = '' } = {}) {
  const re = echoPattern(text);
  if (re && countMatches(re, screen) > countMatches(re, before)) return true;
  if (!paste) return false;
  const lines = String(text || '').split('\n').length;
  if (lines < 3) return false;
  const placeholder = new RegExp(`\\[Pasted ~${lines} lines?\\]`, 'g');
  return countMatches(placeholder, screen) > countMatches(placeholder, before);
}

// The composer's own rows: the cursor's row, and the rows directly above it
// that carry the same left bar (OpenCode draws `┃` down the side of its input
// box). The walk stops at the first row without the bar, so nothing from the
// history above the box is read, however close it is: an old prompt or an old
// `[Pasted ~N lines]` there must not be taken for the echo of what was just
// typed. A cursor row without a bar is read alone. With no readable cursor
// there is nothing to trust, and the answer is empty: no Enter is pressed.
const COMPOSER_BAR = /^\s*[┃│]/;
const COMPOSER_ROWS_MAX = 40;
export function composerRows(snapshot) {
  const lines = snapshot?.visibleLines;
  if (!Array.isArray(lines) || !Number.isInteger(snapshot.cursorRow)) return '';
  const byRow = new Map(lines.map((l) => [l.row, l.text || '']));
  const at = byRow.get(snapshot.cursorRow);
  if (at === undefined) return '';
  if (!COMPOSER_BAR.test(at)) return at;
  const rows = [at];
  for (let r = snapshot.cursorRow - 1; rows.length < COMPOSER_ROWS_MAX; r--) {
    const text = byRow.get(r);
    if (text === undefined || !COMPOSER_BAR.test(text)) break;
    rows.unshift(text);
  }
  return rows.join('\n');
}

async function typeAndSubmit(host, id, text, { confirmEcho = false } = {}) {
  // Typing a prompt onto a line that already holds something submits both as
  // one message. Clearing the line first would destroy what the operator
  // typed, so the send stops here instead and says what is in the way.
  const waiting = unsubmittedInput(id);
  if (waiting) {
    const shown = waiting.length > 60 ? `${waiting.slice(0, 60)}…` : waiting;
    throw new ApiError(409, 'input-line-busy',
      `this session's terminal has unsent text on its input line (${JSON.stringify(shown)}), and sending now would submit both as one message. Send or clear that line in the terminal, then try again.`);
  }
  host.inputRequired.observeInput();
  host.inputSeen = true;
  const confirm = cliById(host.cli)?.confirmSubmit;
  // OpenCode can paint a stable first screen before its input handler works
  // (below). Until one send to THIS launch has been echoed back, every send
  // checks — whoever started the pane. Deriving it from "did this call start
  // it" missed panes started by someone else a moment earlier: boot revival.
  if (host.cli === 'opencode' && !host.inputEchoed) confirmEcho = true;
  // Multi-line prompts go in as a bracketed paste so the CLI's composer treats
  // the inner newlines as soft line breaks instead of submitting early. So do
  // long single lines to a CLI whose composer is read back: typed in one burst,
  // Codex 0.162 can keep only the first 1024 chars, or take the Enter after
  // them as a newline instead of a submit. Pasted, it holds them whole and the
  // Enter submits.
  const paste = text.includes('\n') || (confirm && text.length > LONG_LINE_CHARS);
  // An end-of-paste marker inside the prompt would end the paste early and
  // type the rest — newlines and all — as keystrokes.
  if (paste) text = text.replace(PASTE_MARKS, '');
  const payload = paste ? `\x1b[200~${text}\x1b[201~` : text;
  // The Enter must arrive as its OWN keypress: TUIs (codex) detect rapid input
  // bursts as a paste, and a CR inside the burst becomes a newline in the
  // composer instead of a submit. A short gap breaks the burst.
  if (confirmEcho) {
    // OpenCode can finish its first stable paint several seconds before its
    // input handler is installed. Probe with the real composer text, but do
    // not press Enter until the TUI has painted that text back. Retrying only
    // the unsubmitted composer is safe; Ctrl+U clears a late/partial attempt.
    const deadline = Date.now() + INPUT_ECHO_TIMEOUT_MS;
    let attempt = 0;
    let echoed = false;
    let beforeScreen = '';
    const readScreen = () => { try { return composerRows(host.vt.snapshot({ includeCells: false })); } catch { return ''; } };
    while (Date.now() < deadline && !echoed) {
      if (hosts.get(id) !== host) throw new ApiError(409, 'input-not-ready', 'session stopped while waiting for input acknowledgement', { typed: attempt > 0 });
      if (attempt++) {
        host.pty.write('\x15'); // clear any attempt accepted too late to paint
        await new Promise((r) => setTimeout(r, 100));
      }
      const beforeOutput = host.outputSeq;
      beforeScreen = readScreen();
      host.pty.write(payload);
      const attemptDeadline = Math.min(deadline, Date.now() + 1200);
      while (Date.now() < attemptDeadline) {
        if (hosts.get(id) !== host) throw new ApiError(409, 'input-not-ready', 'session stopped while waiting for input acknowledgement', { typed: true });
        echoed = host.outputSeq > beforeOutput
          && inputEchoedOnScreen(text, readScreen(), { paste, before: beforeScreen });
        if (echoed) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      // Still there a moment later? A repaint that only passed through must
      // not earn the Enter; the next attempt clears the line and types again.
      if (echoed) {
        await new Promise((r) => setTimeout(r, 150));
        echoed = inputEchoedOnScreen(text, readScreen(), { paste, before: beforeScreen });
      }
    }
    // Typed (each attempt cleared with Ctrl+U before the next), never echoed.
    if (!echoed) throw new ApiError(409, 'input-not-ready', 'session did not acknowledge the input before the timeout — prompt was not submitted', { typed: true });
    if (!confirm) {
      // The last look is the one that counts: right before the Enter, the text
      // must still be at the cursor.
      await new Promise((r) => setTimeout(r, 300));
      if (hosts.get(id) !== host || !inputEchoedOnScreen(text, readScreen(), { paste, before: beforeScreen })) {
        throw new ApiError(409, 'input-not-ready', 'the typed prompt was no longer on the input line when it was time to send it — prompt was not submitted', { typed: true });
      }
      host.inputEchoed = true;
      host.pty.write('\r');
      clearPaneInput(id);   // our own Enter emptied it
      return;
    }
    host.inputEchoed = true;
  } else {
    host.pty.write(payload);
  }
  if (confirm) return submitConfirmed(host, id, confirm, text);
  await new Promise((r) => setTimeout(r, 300));
  host.pty.write('\r');
  clearPaneInput(id);   // our own Enter emptied it
}

/**
 * Press Enter and make sure it took (Codex, Claude Code).
 *
 * Delivered prompts have been left sitting in the composer — Codex showing
 * `› [Pasted Content N chars]`, a Claude pane likewise — with the session
 * `waiting`, after AM pressed Enter and answered ok, until the operator pressed
 * Enter by hand. The cause is not established: against a local Codex TUI an
 * idle pane took the Enter every time, at every prompt size and gap tried. The
 * one way it was seen locally is an Enter while Codex shows "Waiting for
 * startup", which does nothing. So this does not bet on a cause. It reads the
 * composer back, with the same locator the input guard uses (composerShape),
 * and answers ok only on positive evidence:
 *
 *  - the prompt must be seen in the composer first — its paste placeholder, or
 *    the end of its text (codex-cli 0.162 shows a paste under 1000 chars as
 *    text, which can fill most of the screen). Not seen within the bound:
 *    the send FAILS, and no Enter is pressed — "not observed" is never
 *    "delivered", and an Enter into an unknown screen answers whatever is there;
 *  - after the Enter, a submit is the prompt gone from the composer AND either
 *    an empty composer or the CLI's busy indicator. Anything else — a dialog,
 *    a screen with no composer on it — is not a submit;
 *  - Enter is pressed once more only if the first visibly did nothing: the
 *    prompt still in the composer AND the screen otherwise as it was just
 *    before that Enter (cursor, a row's spinner glyph and the busy row's
 *    elapsed time aside; see stillScreen). An Enter that
 *    changed the screen opened something — a dialog, a menu, a new layout —
 *    and one that happens to show the prompt's words must not get another;
 *  - otherwise the send fails (input-not-submitted), and the line is marked as
 *    holding something, so the next send is refused rather than glued on.
 */
async function submitConfirmed(host, id, confirm, text) {
  const look = () => {
    let reading = { body: null, holds: false }, screen = '';
    try { reading = promptInComposer(host.vt.snapshot({ includeCells: false }), confirm, text); } catch {}
    try { screen = host.vt.getVisibleText(); } catch {}
    const { body, holds } = reading;
    const busy = confirm.busy.test(screen);
    // The notice in its own place, where one is known: a prompt that merely
    // mentions it must not hold the Enter off.
    const starting = confirm.notice ? screen.split('\n').some((row) => confirm.notice.test(row))
      : !!confirm.starting?.test(screen);
    return { holds, submitted: !holds && (body === '' || busy), starting };
  };
  const until = async (test, ms) => {
    const deadline = Date.now() + ms;
    for (;;) {
      // The text is already in the pty: say so, so the red reason does not read
      // "nothing was typed" (markDeliveryFailed).
      if (hosts.get(id) !== host) throw new ApiError(409, 'input-not-ready', 'session stopped while its prompt was being submitted', { typed: true });
      if (test(look())) return true;
      if (Date.now() >= deadline) return false;
      await new Promise((r) => setTimeout(r, 50));
    }
  };
  const unsent = (code, message, data) => {
    // A picture no screen can match reads as busy until someone submits the line.
    // After input-not-confirmed the text may yet be painted, so the mark
    // holds even over a line that reads empty (UNSENT_LINE). After
    // input-not-submitted it was seen and Enter pressed: a line that later
    // reads empty is clear, as before.
    lineTouched.add(id);
    lineEmpty.set(id, code === 'input-not-confirmed' ? UNSENT_LINE
      : { alt: false, located: false, typed: '\u0000unsent', full: '\u0000unsent' });
    return new ApiError(409, code, message, data);
  };
  const tried = { count: 0 };
  if (!await until((v) => v.holds, PASTE_SHOWN_TIMEOUT_MS) && !await recheckComposer(host, id, confirm, text, until, tried)) {
    throw unsent('input-not-confirmed',
      `the prompt was typed into this session's terminal, but it never showed in the composer${tried.count ? ` (re-checked ${tried.count} time${tried.count === 1 ? '' : 's'})` : ''}, so AM did not press Enter and cannot say it was delivered. Check the terminal: send or clear what is on its input line.`,
      { retries: tried.count });
  }
  if (confirm.starting) await until((v) => !v.starting, STARTUP_WAIT_MS);
  // The Enter still goes as its own keypress, apart from the paste burst.
  await new Promise((r) => setTimeout(r, 300));
  const before = stillScreen(host, confirm);
  host.pty.write('\r');
  let ok = await until((v) => v.submitted, SUBMIT_CONFIRM_TIMEOUT_MS);
  const untouched = !ok && look().holds && stillScreen(host, confirm) === before;
  if (untouched) {
    host.pty.write('\r');
    ok = await until((v) => v.submitted, SUBMIT_CONFIRM_TIMEOUT_MS);
    if (ok) console.warn(`[input] ${id}: the first Enter did not submit the prompt; the second did`);
  }
  if (ok) { clearPaneInput(id); return; }
  throw unsent('input-not-submitted', untouched
    ? 'the prompt was typed into this session\'s composer but pressing Enter did not submit it (tried twice). It is still on the input line: press Enter in the terminal to send it, or clear it.'
    : 'the prompt was typed into this session\'s composer and Enter was pressed, but the screen then showed neither an empty composer nor the session working, so AM cannot say it was delivered. Check the terminal before sending it again.');
}

/**
 * The prompt was typed but has not shown in the composer within the first
 * window: keep reading the composer on the cool-off schedule instead of
 * failing at once (a woken TUI on a busy box can paint it tens of seconds
 * late). Nothing is typed again — the keystrokes are already in the pty, and a
 * second copy is exactly the glued-on prompt this all exists to prevent. True
 * the moment `until` sees THIS prompt in the LIVE composer (promptInComposer,
 * the same positive evidence the first window wants); the caller then presses
 * Enter and confirms the submit as it would have. False when the schedule runs
 * out, or at once when the line positively shows something that is not this
 * prompt — other text, a dialog — since waiting can only end in an Enter into
 * something we did not mean to answer. A screen that is still repainting (no
 * composer to be found, an empty one) is "not yet", not "something else".
 */
async function recheckComposer(host, id, confirm, text, until, tried) {
  const schedule = PROMPT_RETRY_SCHEDULE_MS;
  if (!schedule.length) return false;
  const start = Date.now();
  try {
    for (let n = 0; n < schedule.length; n++) {
      const tag = `re-check ${n + 1}/${schedule.length}`;
      const other = somethingElseOnTheLine(host, confirm, text);
      if (other) {
        console.warn(`[input] ${id}: prompt not in the composer; ${tag} not attempted: ${other} — giving up, no Enter`);
        return false;
      }
      beginDeliveryRetry(id, `waiting for the typed prompt to show in its composer, ${tag}`);
      tried.count = n + 1;
      console.warn(`[input] ${id}: prompt not in the composer yet; ${tag}, watching for ${schedule[n]} ms`);
      if (await until((v) => v.holds, schedule[n])) {
        console.warn(`[input] ${id}: ${tag}: prompt now in the composer after ${Date.now() - start} ms more; pressing Enter`);
        return true;
      }
    }
    const other = somethingElseOnTheLine(host, confirm, text);
    console.warn(`[input] ${id}: prompt never showed in the composer after ${schedule.length} re-checks (${Date.now() - start} ms)${other ? `; ${other}` : ''} — no Enter`);
    return false;
  } finally {
    endDeliveryRetry(id);
  }
}

/**
 * During a re-check: does the line positively show something that is not this
 * prompt? A reason, or null for "ours, partly painted, or nothing readable".
 */
function somethingElseOnTheLine(host, confirm, text) {
  if (host.inputRequired?.get?.()) return 'the session is showing a question or dialog';
  let snap;
  try { snap = host.vt.snapshot({ includeCells: false }); } catch { return null; }
  const shape = liveComposer(snap, { notice: confirm.notice });
  if (!shape) {
    const bottom = (snap.visibleLines || []).map((l) => l.text).filter((t) => t.trim()).slice(-8);
    return bottom.some((row) => MENU_ROW.test(row) || DIALOG_HINT.test(row)) ? 'a dialog is on the screen' : null;
  }
  if (!(shape.located || shape.marked)) return null;
  const squash = (v) => String(v || '').replace(/\s+/g, '');
  const body = squash(composerBody(shape));
  if (!body) return null;
  // Our own prompt still being painted (a prefix of it), or its placeholder.
  if (squash(text).startsWith(body) || confirm.pasted.test(body)) return null;
  // A numbered question can open with a marker row of its own (`› 1. Yes`)
  // and so read as a composer: name it for what it is.
  const rows = (snap.visibleLines || []).filter((l) => l.row >= snap.cursorRow - 8).map((l) => l.text);
  if (rows.some((row) => DIALOG_HINT.test(row)) || rows.filter((row) => MENU_ROW.test(row)).length > 1) return 'a dialog is on the screen';
  return 'the composer holds other text';
}

/**
 * The visible screen, less only what is known to change on its own: the
 * spinner glyph a row opens with (Codex's blinking `•`/`◦`, braille and
 * quarter-circle spinners, Claude Code's `✻`-family), that one cell replaced
 * by a fixed mark; and the elapsed time in the CLI's exact busy form, where it
 * has one (`confirm.elapsed`: Codex's `Working (<duration> • esc to
 * interrupt)`), that token only. The cursor is not in the text. Every other
 * character — digits included, on any row — must match: "Step 1 of 2"
 * becoming "Step 2 of 2" is a change, and a change means no second Enter.
 */
const SPINNER_LEAD = /^(\s*)[⠀-⣿◐-◓•◦·*✢✳✶✻✽](?=\s)/;
function stillScreen(host, confirm) {
  let screen = '';
  try { screen = host.vt.getVisibleText(); } catch {}
  return stillText(screen, confirm);
}
export function stillText(screen, confirm) {
  return String(screen || '').split('\n').map((row) => {
    const still = row.replace(SPINNER_LEAD, '$1◌').replace(/\s+$/, '');
    return confirm.elapsed ? still.replace(confirm.elapsed, '$1#$2') : still;
  }).join('\n');
}

/** Insert text into a running terminal's composer without submitting it. */
export function pasteInput(id, text) {
  const host = hosts.get(id);
  if (!host || stopping.has(id)) throw new ApiError(409, 'input-not-ready', 'session is not running');
  const value = String(text || '');
  if (!value) return;
  host.inputRequired.observeInput();
  notePaneInput(host, value);
  const payload = value.includes('\n') ? `\x1b[200~${value.replace(PASTE_MARKS, '')}\x1b[201~` : value;
  host.pty.write(payload);
}

/**
 * Wait until a newly-started pane can safely receive its first input.
 *
 * Resumed primary-screen TUIs may paint a welcome frame, pause, then replay a
 * large conversation. `resizeCapture` spans that whole transaction when a
 * durable terminal seed exists. The quiet-window check covers fresh panes and
 * older sessions without a terminal seed. On timeout callers get an explicit
 * failure instead of silently losing the operator's prompt.
 */
export async function waitForInputReady(id, timeoutMs = INPUT_READY_TIMEOUT_MS) {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  while (Date.now() < deadline) {
    const host = hosts.get(id);
    if (!host) throw new ApiError(409, 'input-not-ready', 'session stopped while waiting for input readiness');
    if (settledForInput(host)) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
}
function settledForInput(host) {
  const lastActivity = Math.max(host.startedAt || 0, host.lastOutputAt || 0, host.screenChangedAt || 0);
  return !host.startupHistory && !host.resizeCapture && Date.now() - lastActivity >= INPUT_READY_QUIET_MS;
}

/**
 * Is this pane positively sitting at an empty prompt — safe for input nobody
 * is watching arrive? Stricter than waitForInputReady, whose quiet screen is
 * also what a trust, login or update dialog looks like, and an operator's
 * prompt at least has the operator behind it. Here:
 *  - output has settled (waitForInputReady's rule);
 *  - the CLI has not reported an open dialog (input-required);
 *  - a composer is identified the way the submit check finds one (a ruled box
 *    with the cursor in it, or the bottom-most prompt marker with no menu or
 *    dialog hint below), and it is empty;
 *  - and the CLI is not showing a startup notice during which Enter is lost.
 * Anything not recognised is "not ready", never "probably fine".
 */
export function promptReady(id) {
  const host = hosts.get(id);
  if (!host || stopping.has(id) || !hasPromptDetector(host.cli) || !settledForInput(host)) return false;
  if (host.inputRequired.get()) return false;
  let snap, screen = '';
  try { snap = host.vt.snapshot({ includeCells: false }); screen = host.vt.getVisibleText(); } catch { return false; }
  return emptyPrompt(snap, screen, host.cli);
}
// OpenCode's composer is a `┃` bar that runs on below the cursor (the line
// under the input, then the agent/model row) and closes with `╹▀▀▀…`, so the
// generic "bottom-most marker row" rule never finds it. Its own shape: the
// cursor on a `┃` row with nothing typed in front of it, `┃` rows below it,
// then the closing `╹`. Captured from opencode 1.18.31.
function emptyOpencodeComposer(snapshot) {
  const lines = snapshot?.visibleLines || [];
  const at = lines.findIndex((l) => l.row === snapshot.cursorRow);
  if (at < 0 || !/^\s*\u2503/.test(lines[at].text)) return false;
  if (flatten(lines[at].text.slice(0, snapshot.cursorCol)).replace(/^\u2503/, '').trim()) return false;
  let i = at + 1;
  while (i < lines.length && /^\s*\u2503/.test(lines[i].text)) i++;
  if (i >= lines.length || !/^\s*\u2579/.test(lines[i].text)) return false;
  return !lines.slice(i + 1).some((l) => MENU_ROW.test(l.text) || DIALOG_HINT.test(l.text));
}
/** Can promptReady ever answer yes for this CLI? (config.js promptDetector) */
export function hasPromptDetector(cli) {
  return !!cliById(cli)?.promptDetector;
}
/** The screen half of promptReady, pure so captured screens can test it. */
export function emptyPrompt(snapshot, screen, cli) {
  const confirm = cliById(cli)?.confirmSubmit;
  if (confirm?.starting?.test(String(screen || ''))) return false;
  if (cli === 'opencode') return emptyOpencodeComposer(snapshot);
  const shape = liveComposer(snapshot, { notice: confirm?.notice });
  if (!shape || !(shape.located ? shape.cursorInside : shape.marked)) return false;
  if (composerBody(shape) !== '') return false;
  const idle = cliById(cli)?.promptDetector?.idle;
  return !idle || (snapshot?.visibleLines || []).some((l) => l.row > snapshot.cursorRow && idle.test(l.text));
}

/**
 * The session's rendered screen plus `lines` of scrollback above it — what a
 * human would see in the pane. Used by the agent API so one agent can watch
 * another's progress instead of spending a turn asking.
 *
 * Reads the grid we already hold, so it costs no subprocess. snapshot() returns
 * history as plain text, which is exactly what the tmux `capture-pane -p` this
 * replaced produced, so callers see the same shape.
 */
export function capturePane(id, lines = 80) {
  const host = hosts.get(id);
  if (!host) return null; // stopped
  const n = Math.max(0, Math.min(2000, lines));
  let snap;
  try { snap = host.vt.snapshot({ includeScrollback: n > 0 }); } catch { return null; }
  const history = (snap.scrollbackLines || []).slice(-n).map((l) => l.text);
  const visible = (snap.visibleLines || []).map((l) => l.text);
  // Trailing blank rows are padding, not content: a short screen should not
  // arrive as 50 lines of nothing.
  return [...history, ...visible].join('\n').replace(/\s+$/, '');
}

/**
 * Stop a session and bring it straight back up.
 *
 * Why not stop() + ensureRunning(): stop() only sends the kill. The host stays
 * in `hosts` until the PTY's exit event fires, so an immediate ensureRunning()
 * sees a live session and returns false — the pane would stay down. Wait for
 * the exit this launch owns, then start. A process that will not die inside the
 * window is reported, not worked around: the caller said it would restart this
 * pane, and silently leaving it running makes that a lie.
 *
 * The new process resumes the session's pinned conversation like any other
 * launch (claude --resume / codex resume …), so the transcript survives. What
 * does not survive is whatever the agent was in the middle of.
 */
export async function restart(session, timeoutMs = 15_000) {
  // Refuse an impossible shared-host relaunch before stopping its old writer.
  assertCodexLaunchAllowed(session);
  const host = hosts.get(session.id);
  if (host) {
    stop(session.id);
    let timer;
    await Promise.race([
      host.exitPromise,
      new Promise((resolve) => { timer = setTimeout(resolve, timeoutMs); }),
    ]);
    clearTimeout(timer);
    if (hosts.has(session.id)) {
      throw new Error(`did not exit within ${Math.round(timeoutMs / 1000)}s — still running the old binary`);
    }
  }
  ensureRunning(session);
}

/** Stop a session entirely (kills the process; viewers get an exit close code). */
export function stop(id) {
  const stopTarget = list().find((s) => s.id === id);
  if (stopTarget?.cli === 'codex' && bindingIfKnown(stopTarget)) throw new ApiError(409, 'codex-shared-stop-unsupported',
    'This task runs on the shared server. Close the terminal view or use Codex to interrupt the current turn.');
  const host = hosts.get(id);
  if (!host) return;
  stopping.add(id);
  try { host.pty.kill(); } catch {}
}

function findClaudeTranscriptIn(projectsRoot, uuid, preferredSlug) {
  const name = `${uuid}.jsonl`;
  const check = (slug) => {
    if (!slug) return null;
    const file = path.join(projectsRoot, slug, name);
    try {
      const st = fs.statSync(file);
      if (st.isFile() && st.size > 0) return { file, slug, st };
    } catch {}
    return null;
  };
  const direct = check(preferredSlug);
  if (direct) return direct;
  let entries;
  try { entries = fs.readdirSync(projectsRoot, { withFileTypes: true }); } catch { return null; }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === preferredSlug) continue;
    const hit = check(entry.name);
    if (hit) return hit;
  }
  return null;
}

/**
 * If a started Claude session's local `<sessionUuid>.jsonl` is missing (for
 * example after Claude Code's 30-day retention sweep deleted it on an earlier
 * run) while `$CLAUDE_DURABLE/projects` still holds the checkpointed copy,
 * restore that file before launch. Without this, `commandFor()` sees no local
 * transcript and starts `--session-id <uuid>` fresh, whose new empty `.jsonl`
 * overwrites the durable bucket copy on the next `agent-state.sh` checkpoint.
 */
export function recoverClaudeTranscript(
  session,
  workdir = path.join(WORKSPACES_DIR, session?.path ?? session?.id ?? ''),
) {
  const uuid = session?.sessionUuid;
  if (!session || session.cli !== 'claude' || !session.everStarted || !UUID.test(uuid || '')) return null;
  const localBase = process.env.CLAUDE_CONFIG_DIR || path.join(process.env.HOME || os.homedir(), '.claude');
  const durableBase = process.env.CLAUDE_DURABLE || path.join(DATA_DIR, 'state', 'claude');
  const localProjects = path.join(localBase, 'projects');
  const durableProjects = path.join(durableBase, 'projects');
  if (path.resolve(localProjects) === path.resolve(durableProjects)) return null;

  const preferredSlug = String(workdir || '').replace(/[^a-zA-Z0-9-]/g, '-');
  if (findClaudeTranscriptIn(localProjects, uuid, preferredSlug)) return null;

  const durableHit = findClaudeTranscriptIn(durableProjects, uuid, preferredSlug);
  if (!durableHit) return null;

  const dstDir = path.join(localProjects, durableHit.slug);
  const dstFile = path.join(dstDir, `${uuid}.jsonl`);
  const tmpFile = path.join(dstDir, `.${uuid}.jsonl.${process.pid}.${crypto.randomUUID()}.tmp`);
  try {
    fs.mkdirSync(dstDir, { recursive: true });
    fs.copyFileSync(durableHit.file, tmpFile);
    try { fs.utimesSync(tmpFile, durableHit.st.atime, durableHit.st.mtime); } catch {}
    fs.renameSync(tmpFile, dstFile);
    console.log(`[claude] ${session.id}: recovered transcript ${uuid}.jsonl from durable state before launch`);
    return dstFile;
  } catch (e) {
    try { fs.unlinkSync(tmpFile); } catch {}
    console.warn(`[claude] ${session.id}: could not recover ${uuid}.jsonl from durable state: ${e && e.message}`);
    return null;
  }
}

export const DEFAULT_STOP_ALL_TIMEOUT_MS = 8000;

function processGroupAlive(pgid) {
  if (!Number.isInteger(pgid) || pgid <= 1) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

async function waitForHostDrain(host, pgid, deadline) {
  await Promise.allSettled([host.exitPromise]);
  // Non-`exec` launch lines (`claude --session-id … || exec claude`) leave
  // `bash -lc` as the PTY leader (`pid === pgid`). On SIGHUP `bash` can exit
  // immediately while the child CLI in the same process group is still
  // flushing its transcript; wait until the whole process group has exited.
  while (processGroupAlive(pgid) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/**
 * Kill every session. Without tmux nothing outlives this process, so a clean
 * shutdown should not leave orphaned PTYs behind holding the workspace.
 */
export async function stopAll(
  timeoutMs = Number(process.env.AM_STOP_ALL_TIMEOUT_MS) || DEFAULT_STOP_ALL_TIMEOUT_MS,
) {
  const active = [...hosts.values()].map((host) => ({ host, pgid: host.pty?.pid }));
  for (const { host } of active) {
    try { host.pty.kill(); } catch {}
  }
  if (!active.length) return;

  // Give each CLI a bounded chance to handle SIGHUP, close its transcript, and
  // flush final local state before PID 1 takes the shutdown checkpoint.
  const deadline = Date.now() + timeoutMs;
  let timer;
  await Promise.race([
    Promise.allSettled(active.map(({ host, pgid }) => waitForHostDrain(host, pgid, deadline))),
    new Promise((resolve) => { timer = setTimeout(resolve, timeoutMs); }),
  ]);
  if (timer) clearTimeout(timer);

  // `term.onExit` triggers `historyCheckpoint.flush()` without awaiting its
  // async write+rename (and then destroys `host.vt`), whereas any CLI that
  // exceeded `timeoutMs` is still in `hosts` and has not flushed yet. Flush
  // still-live hosts and await in-flight writes on exited hosts before
  // `process.exit(0)` in index.js can tear them down.
  let flushTimer;
  const flushBudgetMs = Math.min(2000, Math.max(250, timeoutMs));
  await Promise.race([
    Promise.allSettled(active.map(({ host }) => {
      try {
        return hosts.has(host.id)
          ? host.historyCheckpoint?.flush()
          : host.historyCheckpoint?.settled();
      } catch {
        return undefined;
      }
    })),
    new Promise((resolve) => { flushTimer = setTimeout(resolve, flushBudgetMs); }),
  ]);
  if (flushTimer) clearTimeout(flushTimer);
}
