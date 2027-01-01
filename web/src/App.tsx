import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import Sidebar from './components/Sidebar';
import type { BoardCreateChoice, QuickStartAttachmentOptions } from './components/Sidebar';
import BoardShell, { type PendingOpenDm } from './components/BoardShell';
import type { PendingBoardAuthorize, PendingBoardSignIn } from './lib/boardLink';
import TerminalPane from './components/TerminalPane';
import PaneFilePreview from './components/PaneFilePreview';
import { retainFileViewer } from './lib/fileViewer';
import { nextWarmPanes } from './lib/warmPanes';
import type { FileLinkRequest } from './lib/fileLinks';
import RemotePane from './components/RemotePane';
import SettingsShell, { type SettingsPage } from './components/SettingsShell';
import LazyPanel from './components/LazyPanel';
import SettingsSaveAlert from './components/SettingsSaveAlert';
import NewSession from './components/NewSession';
import LayoutPicker from './components/LayoutPicker';
import ShareDialog from './components/ShareDialog';
import StateLogo from './components/StateLogo';
import Overview from './components/Overview';
import Locked from './components/Locked';
import { LOCKED_EVENT, createLockTracker, type LockAnnouncement } from './lib/lockStatus';
import { EDGE_REFUSED, EDGE_STREAK } from './lib/edgeRefusal';
import OverviewSearchBox from './components/OverviewSearchBox';
import Welcome from './components/Welcome';
import BucketPrompt, { NoBucketBanner } from './components/BucketPrompt';
import { configuredCount, keepOffering } from './components/WelcomeSetup';
import * as api from './api';
import { pinnedSessionIds } from './lib/pinned';
import { quietSessionIds } from './lib/idleWindow';
import { leftWorking } from './lib/rowMark';
import { applyAck, furtherMark, isUnread, retireLocal, unreadIds, type ReadMark } from './lib/unread';
// Matches the server's per-request cap; the client splits rather than being cut.
const ACK_CHUNK = 100;
import type { BoardInfo, BoardLink, Cli, GridSpec, LaunchChoice, MoveTarget, OverviewChip, OverviewSort, Session, Tree } from './types';
import { onPaneMode, readPaneMode, writePaneMode } from './lib/paneMode';
import { OPEN_SESSION_EVENT } from './lib/openSession';
import { hiddenSessionIds } from './lib/overviewHidden';
import { paneOwnsBack } from './lib/mobileBack';
import { isPassive, isRemote, isShareable } from './types';
import { BoardGlyph, EyeGlyph, EyeOffGlyph, GridGlyph, ListGlyph, SortGlyph } from './components/icons';
import { createLatestRefresh, observeAppReturns } from './lib/appRefresh';
import { serverReach } from './lib/serverReach';
import { needsBucket } from './lib/storageGate';

// `?vvdebug=1` — a phone has no devtools, and the keyboard layout is a guess
// when the app is embedded cross-origin. Read once: it never changes mid-run,
// and lazily imported so a debug surface is not part of the shipped bundle.
const VV_DEBUG = new URLSearchParams(location.search).has('vvdebug');
const ViewportDebug = lazy(() => import('./components/ViewportDebug'));
// Only dev-preview Spaces render it (AM_DEV_PREVIEW=1), so it stays out of the entry chunk.
const DevPreviewBar = lazy(() => import('./components/DevPreviewBar'));
// Shown only while a checkpoint is failing or the disk is low. If the chunk cannot be
// fetched the app carries on without the line rather than fail with it.
const HealthBanners = lazy(() => import('./components/HealthBanners').catch(() => ({ default: () => null })));

// Panels a visit may never open ship as their own chunks and are fetched when
// first shown (LazyPanel). The terminal/reader pane is the app's reason to
// exist and stays in the entry. These loaders are module-level on purpose: the
// module cache is keyed by the function, and a stable component type is what
// keeps a mounted panel's state through re-renders.
const loadFilesPane = () => import('./components/FilesPane');
const loadTracePane = () => import('./components/TracePane');
const loadSettingsView = () => import('./components/SettingsView');

// Phone-sized viewport: the app becomes two full-screen views (list ⇄ pane).
function useIsMobile() {
  const [m, setM] = useState(() => window.matchMedia('(max-width: 720px)').matches);
  useEffect(() => {
    const mq = window.matchMedia('(max-width: 720px)');
    const h = (e: MediaQueryListEvent) => setM(e.matches);
    mq.addEventListener('change', h);
    return () => mq.removeEventListener('change', h);
  }, []);
  return m;
}

// Auto layout: the grid grows to fit however many agents the group has.
function autoGrid(n: number): GridSpec {
  if (n <= 1) return { cols: 1, rows: 1 };
  if (n === 2) return { cols: 2, rows: 1 };
  if (n <= 4) return { cols: 2, rows: 2 };
  if (n <= 6) return { cols: 3, rows: 2 };
  return { cols: 3, rows: 3 };
}

const ROOT_PATH = '.';
const WARM_TERMINAL_LIMIT = 12;
// Of those retained panes, how many (besides the visible ones) keep BOTH views
// once built — the terminal attached under the reader, the reader mounted under
// the terminal — so the reader <-> terminal toggle is a visibility change. The
// rest keep only the view being shown, as before: a hidden reader holds its
// rendered rows and a hidden terminal its socket, and neither is free. A
// released reader still keeps its cached transcript window (readerStore).
const WARM_BOTH_LIMIT = 3;
const normalizePath = (p?: string | null) => (p && p.trim() ? p : ROOT_PATH);
// The Overview's filter chips. The label IS the chip, so there is no second
// display string that can drift from the value; the tooltips carry the rest.
// `started` is the union of the two before it, not a fifth state of its own —
// see chipBuckets in types.ts.
const OV_CHIPS: { chip: OverviewChip; title: string }[] = [
  { chip: 'all', title: 'Every agent' },
  { chip: 'done', title: 'Answered and waiting on you' },
  { chip: 'running', title: 'Working right now' },
  { chip: 'started', title: 'Anything still up — running or waiting on you' },
  { chip: 'stopped', title: 'Not running' },
];

function initialTheme(): 'light' | 'dark' | 'system' {
  const stored = readStored('am-theme');
  if (stored === 'light' || stored === 'dark') return stored;
  return 'system';
}

// Where you left off. A phone evicts a backgrounded tab, and the Hub embeds the
// Space in an iframe it rebuilds on every visit — so "coming back" is almost
// always a cold mount, not a resume. Without this, the restored app has no
// selection and mobile opens on the sidebar list, however deep in an agent you
// were. The URL can't carry it (the Hub controls the iframe's src), so it has
// to be storage.
//
// Storage can be denied outright — private mode, or a third-party iframe under
// cross-site tracking prevention (the Hub embeds this Space in exactly such an
// iframe). Reading it then THROWS rather than returning null, so every access in
// this file goes through these two: a raw localStorage call in a useState
// initializer took the whole app down to its error boundary — "Something broke in
// the UI" — for a preference as incidental as which zoom you last used. A
// "don't remember" fallback, never a crash, so both sides swallow.
const readStored = (k: string): string | null => {
  try { return localStorage.getItem(k); } catch { return null; }
};
const writeStored = (k: string, v: string | null) => {
  try {
    if (v === null) localStorage.removeItem(k);
    else localStorage.setItem(k, v);
  } catch { /* storage denied — the selection just won't survive a reload */ }
};

export default function App() {
  const [clis, setClis] = useState<Cli[]>([]);
  // Re-read after anything that can change a CLI's version or availability —
  // today, Settings installing the latest ones in place. Without this the
  // Agents list goes on showing the version that was there at page load, right
  // next to a report saying it was replaced.
  const refreshClis = useCallback(() => { api.getClis().then(setClis).catch(() => {}); }, []);
  const [tree, setTree] = useState<Tree>({ order: [], groups: [], sessions: [], hidden: [] });
  // Restored from the last visit, then re-validated against the tree once it
  // loads (the agent may be long gone). focusedId comes back too, so a group
  // reopens on the pane you were actually reading rather than its first.
  const [activeRef, setActiveRef] = useState<string | null>(() => readStored('am-active-ref'));
  const [focusedId, setFocusedId] = useState<string | null>(() => readStored('am-focused-id'));
  const [preference, setPreference] = useState(initialTheme);
  const [systemDark, setSystemDark] = useState(() => window.matchMedia('(prefers-color-scheme: dark)').matches);
  const theme = preference === 'system' ? (systemDark ? 'dark' : 'light') : preference;
  useEffect(() => {
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    const sync = () => setSystemDark(media.matches);
    media.addEventListener('change', sync);
    return () => media.removeEventListener('change', sync);
  }, []);
  const [dropMain, setDropMain] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsPage, setSettingsPage] = useState<SettingsPage>('general');
  // Both pages edit the same versioned config. Return a failed save to the
  // last of the two the operator visited, even after they leave Settings.
  const lastConfigPage = useRef<SettingsPage>('general');
  useEffect(() => {
    if (settingsPage === 'general' || settingsPage === 'compute') lastConfigPage.current = settingsPage;
  }, [settingsPage]);
  // First-run welcome: null until /api/info loads; true when reopened manually.
  const [showWelcome, setShowWelcome] = useState(false);
  // Transient error toast for failed mutations (create/delete/move/…).
  const [toast, setToast] = useState<string | null>(null);
  // Session id whose share dialog is open (null = closed).
  const [shareId, setShareId] = useState<string | null>(null);
  // Imported traces already live on the Hub; sharing them means handing on
  // their original dataset link, not publishing a duplicate dataset.
  const [traceShare, setTraceShare] = useState<{ title: string; url: string } | null>(null);
  const showErr = (msg: string) => (e: unknown) => {
    setToast(e instanceof api.ApiError ? `${msg}: ${e.message}` : msg);
    window.setTimeout(() => setToast(null), 4000);
  };
  // Overview presentation: tiles (default) or the classic list.
  const [ovView, setOvViewRaw] = useState<'tiles' | 'list'>(() =>
    (readStored('am-ov-view') === 'list' ? 'list' : 'tiles'));
  const setOvView = (v: 'tiles' | 'list') => { setOvViewRaw(v); writeStored('am-ov-view', v); };
  // Overview order: the tree's own arrangement (default) or ranked by a
  // timestamp. A view preference like the two above it — per browser, and it
  // survives a reload, because re-picking your order on every visit is the
  // thing that makes a sort control feel like a toy.
  const [ovSort, setOvSortRaw] = useState<OverviewSort>(() => {
    const s = readStored('am-ov-sort');
    return s === 'prompt' || s === 'answer' ? s : 'manual';
  });
  const setOvSort = (v: OverviewSort) => { setOvSortRaw(v); writeStored('am-ov-sort', v); };
  // Archiving takes two roads into the same view, and they are not the same
  // thing. The operator archives a session deliberately (`archivedAt` on the
  // record, server-side, and the agent is stopped); separately, a session quiet
  // for longer than the configured window is hidden the way it always was —
  // derived, so flipping the setting instantly (un)archives it again.
  // Both are hidden unless "archived" is checked. Only the stored one can be
  // deleted, which is why the two sets stay distinguishable below.
  const [showArchived, setShowArchived] = useState(false);
  // A trace pane asking to be continued in a new agent. The prefilled create
  // panel belongs to the sidebar, so the request is passed there and cleared
  // once it has been picked up.
  const [handoverFor, setHandoverFor] = useState<string | null>(null);
  const [archiveAfter, setArchiveAfter] = useState<'week' | 'month' | 'never'>('month');
  // Hiding a group from the Overview is a standing choice and lives on the server
  // (tree.hidden). REVEALING it is a glance, so that half stays here and resets on
  // reload — otherwise "show hidden" becomes a mode you forget you left on, and
  // hiding reads as broken.
  const [showHidden, setShowHidden] = useState(false);
  // How every pane is read — the terminal itself, or reader mode over the same
  // session. App-wide, like zoom, and remembered the same way.
  const [paneMode, setPaneMode] = useState(readPaneMode);
  useEffect(() => onPaneMode(setPaneMode), []);
  const showPaneMode = (m: 'terminal' | 'reader') => { setPaneMode(m); writePaneMode(m); };
  const [zoom, setZoom] = useState<number>(() => {
    const z = parseInt(readStored('am-zoom') || '100', 10);
    return Number.isFinite(z) ? z : 100;
  });
  const [info, setInfo] = useState<Awaited<ReturnType<typeof api.getInfo>> | null>(null);
  // Default location for the next agent = where the last one was created,
  // falling back to the workspaces root.
  const [lastPath, setLastPath] = useState(() => normalizePath(readStored('am-last-path')));
  // Mobile navigation: false = the sidebar is the (full-screen) home view,
  // true = the selected session/group fills the screen. Desktop ignores this.
  const isMobile = useIsMobile();
  const [mobileStage, setMobileStage] = useState(() => readStored('am-mobile-stage') === '1');
  // Which chip the Overview's bottom bar is on. A chip is coarser than a bucket
  // (`started` = waiting or working) — see chipBuckets in types.ts. Not persisted,
  // unlike the sort beside it: "show me only the stopped ones" is a thing you do
  // for a moment, not a standing preference.
  const [ovChip, setOvChip] = useState<OverviewChip>('all');
  // A glance, like the state chip: keep it while switching Overview layouts,
  // but start clean on reload. Filtering reads only the digests already polled.
  const [ovQuery, setOvQuery] = useState('');
  const toggleTheme = () => setPreference(theme === 'dark' ? 'light' : 'dark');
  const rememberPath = (p?: string | null) => {
    const next = normalizePath(p);
    setLastPath(next);
    writeStored('am-last-path', next);
  };

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    writeStored('am-theme', preference);
  }, [theme, preference]);

  // Write the selection through on every change rather than on unload: a phone
  // killing a backgrounded tab does not reliably run unload handlers.
  useEffect(() => { writeStored('am-active-ref', activeRef); }, [activeRef]);
  useEffect(() => { writeStored('am-focused-id', focusedId); }, [focusedId]);
  useEffect(() => { writeStored('am-mobile-stage', mobileStage ? '1' : '0'); }, [mobileStage]);

  // Track the visual viewport so the mobile layout can sit above the on-screen
  // keyboard (which shrinks visualViewport but not the layout viewport on iOS).
  // The CSS variables pin the app to that viewport's exact rectangle.
  //
  // Where there is no signal — the Hub page embeds the app in a cross-origin
  // iframe, and mobile Safari leaves that child viewport unchanged when its
  // keyboard opens — the app reports the viewport it can see and stops there.
  // It does not estimate one. Nothing here knows how tall a keyboard is, and
  // the browser that does already scrolls a focused field into view.
  useEffect(() => {
    const vv = window.visualViewport;
    type VirtualKeyboardLike = EventTarget & { boundingRect?: DOMRectReadOnly };
    const keyboard = (navigator as Navigator & { virtualKeyboard?: VirtualKeyboardLike }).virtualKeyboard;
    type ViewportBaseline = {
      width: number;
      height: number;
      top: number;
      innerHeight: number;
    };
    const root = document.documentElement;
    const keyboardSignalThreshold = 80;
    // The viewport as it was before a field took focus — the only thing left
    // that needs remembering, because a keyboard is detected as the SHRINK from
    // it (hasKeyboardGeometry), not as an absolute height. Since the estimate
    // was deleted this feeds no layout at all: its one consumer is the
    // keyboardLayout label, which only ?vvdebug=1 reads.
    let focusBaseline: ViewportBaseline | null = null;

    const acceptsKeyboardInput = (target: Element | null): target is HTMLElement => {
      if (!(target instanceof HTMLElement)) return false;
      if (target.isContentEditable) return true;
      if (target instanceof HTMLTextAreaElement) return !target.readOnly && !target.disabled;
      if (!(target instanceof HTMLInputElement) || target.readOnly || target.disabled) return false;
      return !['button', 'checkbox', 'color', 'file', 'hidden', 'image', 'radio', 'range', 'reset', 'submit']
        .includes(target.type);
    };
    const captureViewport = (): ViewportBaseline => ({
      width: vv?.width ?? document.documentElement.clientWidth,
      height: vv?.height ?? window.innerHeight,
      top: vv?.offsetTop ?? 0,
      innerHeight: window.innerHeight,
    });
    const hasKeyboardGeometry = () => {
      if (!focusBaseline) return false;
      const keyboardHeight = keyboard?.boundingRect?.height ?? 0;
      const visualHeight = vv?.height ?? window.innerHeight;
      const visualShrink = focusBaseline.height - visualHeight;
      const layoutShrink = focusBaseline.innerHeight - window.innerHeight;
      return keyboardHeight >= keyboardSignalThreshold
        || visualShrink >= keyboardSignalThreshold
        || layoutShrink >= keyboardSignalThreshold;
    };
    const apply = () => {
      const keyboardRect = keyboard?.boundingRect;
      const left = vv?.offsetLeft ?? 0;
      const top = vv?.offsetTop ?? 0;
      const width = vv?.width ?? document.documentElement.clientWidth;
      let height = vv?.height ?? window.innerHeight;
      // Chromium can expose keyboard geometry even when an embedded document's
      // visual viewport is unchanged. Never grow the visual viewport from it;
      // only clip an actually overlapping keyboard.
      if (keyboardRect && keyboardRect.height > 0 && keyboardRect.top > top) {
        height = Math.min(height, keyboardRect.top - top);
      }
      // When the browser reports no keyboard geometry — a cross-origin frame on
      // mobile Safari, which the Hub page is — the app does NOT invent a height.
      // It used to assume a keyboard ate 46% and shrink to fit, and a guess that
      // is wrong in the safe direction is still wrong: the abandoned strip does
      // not stay hidden behind the keyboard, because the browser scroll-reveals
      // a focused field and drags it back into view. That strip is the blank
      // band under the reader's composer.
      //
      // What replaces it is the PARENT page's scroll, not ours: measured at
      // 390x844, every box in this document — html, body, #root, .app, .main,
      // .term-host, .pane-reader, .cxv — has a scroll range of exactly 0, so a
      // scroll-into-view in here moves nothing. The reveal is entirely the
      // embedder's, and this document's job is to not fight it by resizing
      // itself against a keyboard it cannot see.
      //
      // Nothing below sizes anything: with the estimate gone, keyboardLayout is
      // a label for ?vvdebug=1 to read. No CSS matches it.
      if (hasKeyboardGeometry()) root.dataset.keyboardLayout = 'browser-geometry';
      else delete root.dataset.keyboardLayout;
      root.style.setProperty('--vvw', `${Math.round(width)}px`);
      root.style.setProperty('--vvh', `${Math.round(height)}px`);
      root.style.setProperty('--vv-top', `${Math.round(top)}px`);
      root.style.setProperty('--vv-left', `${Math.round(left)}px`);
    };

    // WebKit may dispatch the keyboard viewport event before offsetTop has its
    // final value, then correct the property without another event. Re-read at
    // the end of the event turn and while the focus animation settles.
    const settleTimers = new Set<ReturnType<typeof setTimeout>>();
    const focusTimers = new Set<ReturnType<typeof setTimeout>>();
    const onViewportChange = () => {
      apply();
      for (const timer of settleTimers) clearTimeout(timer);
      settleTimers.clear();
      // One delayed read is still racy: WebKit can update offsetTop immediately
      // after it fires. Sample the short animation tail without depending on a
      // second browser event.
      for (const delay of [50, 150, 300, 500]) {
        const timer = setTimeout(() => { settleTimers.delete(timer); apply(); }, delay);
        settleTimers.add(timer);
      }
    };
    const stabilizeFocus = () => {
      for (const timer of focusTimers) clearTimeout(timer);
      focusTimers.clear();
      for (const delay of [0, 50, 150, 300, 500, 800]) {
        const timer = setTimeout(() => { focusTimers.delete(timer); apply(); }, delay);
        focusTimers.add(timer);
      }
    };
    const onFocusIn = (event: FocusEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      // Only when there is no baseline yet: tapping from one field straight to
      // another keeps the keyboard up, and re-reading here would take the
      // shrunk viewport as the "before" — after which the shrink measures zero
      // and a keyboard that is plainly up reads as absent. focusout clears it
      // when focus really leaves, so this stays fresh without being re-taken.
      if (acceptsKeyboardInput(target) && !focusBaseline) focusBaseline = captureViewport();
      stabilizeFocus();
    };
    const onFocusOut = () => {
      const timer = setTimeout(() => {
        focusTimers.delete(timer);
        if (!acceptsKeyboardInput(document.activeElement)) {
          focusBaseline = null;
          apply();
        }
      }, 0);
      focusTimers.add(timer);
    };
    const onOrientationChange = () => {
      if (acceptsKeyboardInput(document.activeElement)) focusBaseline = captureViewport();
      stabilizeFocus();
    };
    apply();
    vv?.addEventListener('resize', onViewportChange);
    vv?.addEventListener('scroll', onViewportChange);
    vv?.addEventListener('scrollend', onViewportChange);
    keyboard?.addEventListener('geometrychange', onViewportChange);
    window.addEventListener('resize', onViewportChange);
    window.addEventListener('orientationchange', onOrientationChange);
    document.addEventListener('focusin', onFocusIn);
    document.addEventListener('focusout', onFocusOut);
    return () => {
      for (const timer of settleTimers) clearTimeout(timer);
      for (const timer of focusTimers) clearTimeout(timer);
      vv?.removeEventListener('resize', onViewportChange);
      vv?.removeEventListener('scroll', onViewportChange);
      vv?.removeEventListener('scrollend', onViewportChange);
      keyboard?.removeEventListener('geometrychange', onViewportChange);
      window.removeEventListener('resize', onViewportChange);
      window.removeEventListener('orientationchange', onOrientationChange);
      document.removeEventListener('focusin', onFocusIn);
      document.removeEventListener('focusout', onFocusOut);
      root.style.removeProperty('--vvw');
      root.style.removeProperty('--vvh');
      root.style.removeProperty('--vv-top');
      root.style.removeProperty('--vv-left');
      delete root.dataset.keyboardLayout;
    };
  }, []);

  // The privacy lock, as the app sees it (lib/lockStatus.ts). One tracker
  // orders every observation so a slow "unlocked" answer cannot undo a lock
  // that a later 403 or socket close already reported.
  const lockTracker = useRef(createLockTracker());
  const lockedRef = useRef(false);
  lockedRef.current = !!info?.locked;
  // Made private under a locked tab: HF's edge now refuses the tab's unsigned
  // polls with its own page (lib/edgeRefusal.ts). Two in a row while locked
  // switch the locked page to "reload to open it"; any answer of AM's, or an
  // outage, starts the count again.
  const edgeStreak = useRef(0);
  const [nowPrivate, setNowPrivate] = useState(false);
  const loadInfo = useCallback(async () => {
    const began = lockTracker.current.begin();
    try {
      const next = await api.getInfo();
      edgeStreak.current = 0;
      setNowPrivate(false);
      serverReach.noteBoot(next.visibility?.boot);
      if (lockTracker.current.accept(began, { locked: !!next.locked, seq: next.visibility?.seq, boot: next.visibility?.boot })) setInfo(next);
    } catch (e) {
      // Otherwise: offline, or the server is restarting.
      const refused = e instanceof api.ApiError && e.code === EDGE_REFUSED && lockedRef.current;
      edgeStreak.current = refused ? edgeStreak.current + 1 : 0;
      if (edgeStreak.current >= EDGE_STREAK) setNowPrivate(true);
    }
  }, []);
  useEffect(() => {
    loadInfo();
    // Any 403 {error:'locked'} or a terminal socket closed by the lock lands
    // here: apply the lock at once, then fetch the full explanation.
    const onLock = (e: Event) => {
      const d = (e as CustomEvent<LockAnnouncement>).detail || { reason: null, bucket: null };
      // Ordered against what this tab already applied: a refusal older than a
      // reopening is a delayed answer, not news; one from another server
      // generation (a restart) is decided by the status fetch, which carries
      // the generation, rather than by its counter.
      const verdict = lockTracker.current.observeLocked({ seq: d.seq ?? null, boot: d.boot ?? null });
      if (verdict === 'stale') return;
      if (verdict === 'apply') setInfo((i) => (i ? { ...i, locked: true, lockReason: d.reason ?? i.lockReason, lockBucket: d.bucket ?? i.lockBucket, secrets: [] } : i));
      loadInfo();
    };
    // Coming back to a tab (or back online) re-reads the state rather than
    // trusting what was on screen when it was suspended.
    const onReturn = () => { if (!document.hidden) loadInfo(); };
    window.addEventListener(LOCKED_EVENT, onLock);
    document.addEventListener('visibilitychange', onReturn);
    window.addEventListener('online', onReturn);
    return () => {
      window.removeEventListener(LOCKED_EVENT, onLock);
      document.removeEventListener('visibilitychange', onReturn);
      window.removeEventListener('online', onReturn);
    };
  }, [loadInfo]);
  // While locked, the safe status is the only thing polled — every 15 s, so the
  // app reopens by itself within a check cycle of the lock clearing. While
  // unlocked it is re-read every 30 s in a visible tab, so status that changes
  // without a lock transition (the unverified-bucket warning clearing once the
  // bucket verifies, checkpoint health) is accurate without a reload. Cached state
  // on the server: no Hub work per tab.
  useEffect(() => {
    const t = setInterval(() => { if (info?.locked || !document.hidden) loadInfo(); }, info?.locked ? 15_000 : 30_000);
    return () => clearInterval(t);
  }, [info?.locked, loadInfo]);
  useEffect(() => { writeStored('am-zoom', String(zoom)); }, [zoom]);

  // Show the welcome once, when /api/info first loads: on first run (never seen)
  // or whenever demo mode is active (so the Space reads like a fresh install).
  // Fires once so dismissing it during a demo doesn't make it re-pop.
  const welcomeBoot = useRef(false);
  useEffect(() => {
    // Wait for the catalog too: whether anything is configured decides both
    // whether this opens and which step it opens on.
    if (!info || !clis.length || welcomeBoot.current) return;
    welcomeBoot.current = true;
    if (info.locked) return;
    // "Seen once" is the right rule for a tour and the wrong one for setup. An
    // operator who dismisses this before configuring anything would otherwise
    // have no way back except finding it in Settings, so it returns on each
    // load until at least one agent works. It still opens only once per load,
    // so dismissing it does not make it re-pop while they are working.
    if (info.welcomeSeen === false || info.demoMode) setShowWelcome(true);
  }, [info, clis]);
  const dismissWelcome = () => {
    setShowWelcome(false);
    // "Seen once" is the right rule for a tour and the wrong one for setup.
    // Closing it with nothing configured is not a decision to never see it
    // again — there is no working agent yet, so there is nothing else to do
    // here — and recording it would leave no way back but Settings. So the
    // flag is only written once an agent actually works, and until then this
    // opens again on the next load. Within a load it stays closed, so it
    // cannot nag.
    if (keepOffering(clis)) return;
    setInfo((i) => (i ? { ...i, welcomeSeen: true } : i));
    api.dismissWelcome().catch(() => {});
  };
  const openWelcome = () => { setSettingsOpen(false); setShowWelcome(true); };

  // No bucket on a Space: ask about one BEFORE getting started (BucketPrompt).
  // "Continue without a bucket" lets the welcome through for this load and
  // leaves the banner, whose link reopens the question.
  const noBucket = needsBucket(info);
  const [bucketSkipped, setBucketSkipped] = useState(false);
  const [bucketAsked, setBucketAsked] = useState(false);
  const [bucketWaiting, setBucketWaiting] = useState(false);
  const showBucket = noBucket && ((showWelcome && !bucketSkipped) || bucketAsked);
  const skipBucket = () => { setBucketSkipped(true); setBucketAsked(false); setBucketWaiting(false); };
  // "Yes, I've attached it" while the server still sees none: attaching
  // restarts the Space, so wait for the new server to report the bucket, then
  // reload into it. /api/info is re-read every few seconds; while the Space is
  // down the read fails and serverReach's shared poll takes over, and its
  // onBack (above) re-reads /api/info the moment the server answers again.
  useEffect(() => {
    if (!bucketWaiting) return;
    const t = window.setInterval(() => {
      api.getInfo().then((next) => {
        serverReach.noteBoot(next.visibility?.boot);
        if (next.storage?.persistent) location.reload();
      }).catch(() => serverReach.reportOutage());
    }, 3000);
    return () => window.clearInterval(t);
  }, [bucketWaiting]);
  useEffect(() => { if (bucketWaiting && info?.storage?.persistent) location.reload(); }, [bucketWaiting, info?.storage?.persistent]);
  // Demo mode: hide current sessions from view (nothing is deleted). Toggling
  // off restores the full sidebar. Turning it on shows the welcome; off hides it.
  const toggleDemo = async () => {
    const next = !info?.demoMode;
    try {
      const r = await api.setDemo(next);
      setInfo((i) => (i ? { ...i, demoMode: r.active } : i));
      setSettingsOpen(false);
      await refresh();
      setShowWelcome(next);
    } catch (e) { showErr('Couldn’t toggle demo mode')(e); }
  };

  // treeLoaded gates the selection check below: until the first tree actually
  // arrives, "your agent isn't in this tree" only means the tree is still empty.
  const [treeLoaded, setTreeLoaded] = useState(false);

  // Embedded personal + external Msgboard shell state (kept mounted alongside AM for 0ms switching).
  const [boards, setBoards] = useState<BoardInfo[]>([]);
  const [boardLinks, setBoardLinks] = useState<BoardLink[]>([]);
  const [viewMode, setViewMode] = useState<'am' | 'board'>('am');
  const [activeBoardId, setActiveBoardId] = useState<string>('personal');
  const [boardUnread, setBoardUnread] = useState(0);
  const [pendingOpenDm, setPendingOpenDm] = useState<PendingOpenDm | null>(null);
  const dmSeqRef = useRef(0);
  const [pendingBoardSignIn, setPendingBoardSignIn] = useState<PendingBoardSignIn | null>(null);
  const signInSeqRef = useRef(0);
  const [pendingBoardAuthorize, setPendingBoardAuthorize] = useState<PendingBoardAuthorize | null>(null);
  const authSeqRef = useRef(0);
  const boardsReqSeqRef = useRef(0);
  const refreshBoards = useCallback(() => {
    const seq = ++boardsReqSeqRef.current;
    api.getBoards().then((res) => {
      if (seq !== boardsReqSeqRef.current) return;
      setBoards(res.boards || []);
      setBoardLinks(res.links || []);
      setActiveBoardId((cur) => {
        if (res.boards?.some((b) => b.id === cur)) return cur;
        return res.boards?.[0]?.id || 'personal';
      });
    }).catch(() => {});
  }, []);
  useEffect(() => {
    refreshBoards();
    const t = window.setInterval(refreshBoards, 15000);
    return () => window.clearInterval(t);
  }, [refreshBoards]);
  // Poll faster while the embedded personal board sidecar is still booting.
  const personalStarting = boards.some((b) => b.personal && !b.ready);
  useEffect(() => {
    if (!personalStarting) return;
    const t = window.setInterval(refreshBoards, 2500);
    return () => window.clearInterval(t);
  }, [personalStarting, refreshBoards]);
  // One top bar for AM and the boards: AM is its first tab, and the sidebar's logo,
  // settings and light/dark buttons live there. On a phone it gives way while an agent
  // is on screen (the stage has its own back bar and needs the height).
  const unifiedBar = boards.length > 0;
  const openBoardsView = useCallback(() => {
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    setViewMode('board');
  }, []);
  const boardLinkBySession = useMemo(() => {
    const map: Record<string, BoardLink> = {};
    for (const l of boardLinks) {
      if (!map[l.sessionId] || l.boardId === 'personal') map[l.sessionId] = l;
    }
    return map;
  }, [boardLinks]);
  const openAgentInBoard = useCallback((sessionId: string) => {
    const link = boardLinkBySession[sessionId];
    if (!link) return;
    setActiveBoardId(link.boardId);
    setPendingOpenDm({ boardId: link.boardId, principalId: link.principalId, seq: ++dmSeqRef.current });
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    setViewMode('board');
  }, [boardLinkBySession]);
  const startBoardSignIn = useCallback((req: Omit<PendingBoardSignIn, 'seq'>) => {
    setPendingBoardSignIn({ ...req, seq: ++signInSeqRef.current });
    setActiveBoardId(req.boardId);
    setSettingsOpen(false);
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    setViewMode('board');
  }, []);
  const startBoardAuthorize = useCallback((boardId: string) => {
    setPendingBoardAuthorize({ boardId, seq: ++authSeqRef.current });
    setActiveBoardId(boardId);
    setSettingsOpen(false);
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    setViewMode('board');
  }, []);
  const treeRefresh = useRef<ReturnType<typeof createLatestRefresh<Tree>> | null>(null);
  // An agent the tree says has just finished, held on the spinner (rowMark's
  // `settling`) until a fresh meta read has answered for it. Without it the
  // frame drops to a bare logo until meta catches up: up to a poll (8s off the
  // Overview), and a poll answers from the last digest build, which can predate
  // the reply (#242). Keyed to a hold number, so a read releases only the holds
  // made before it started.
  const [settling, setSettling] = useState<Map<string, number>>(() => new Map());
  const holdSeq = useRef(0);
  const releaseSettled = useCallback((upTo: number) => setSettling((prev) => {
    if (![...prev.values()].some((n) => n <= upTo)) return prev;
    return new Map([...prev].filter(([, n]) => n > upTo));
  }), []);
  // Explicit refreshes (refreshMeta) ask for digests built after the request
  // (?fresh=1); polls take the cached build. The newest read is the only one
  // ever published, so which holds it covers is noted at its start (or by a
  // hold that rides it) and read back at publish.
  const metaFresh = useRef(false);
  const metaReadCovers = useRef(0);
  // When reads started (performance.now()): the newest tree read and the one
  // last published, the newest fresh meta read (null when not one) and the
  // fresh one last published. What a hold compares: whether a fresh read began
  // no earlier than the tree that says an agent finished.
  const treeReadAt = useRef(0);
  const treeAnswerAt = useRef(0);
  const metaFreshAt = useRef<number | null>(null);
  const metaFreshAnswerAt = useRef(0);
  const metaFreshRead = useRef<Promise<unknown> | null>(null);
  // Mutations and foreground recovery replace any possibly frozen request.
  // Ordinary polls use the manager directly below and coalesce instead.
  const refresh = useCallback((): Promise<Tree | null> => {
    if (lockedRef.current) return Promise.resolve(null); // protected reads pause while locked
    return treeRefresh.current?.refresh('replace') ?? Promise.resolve(null);
  }, []);
  // Reopening: the first tree after a lock clears should not wait for the poll.
  const wasLocked = useRef(false);
  useEffect(() => {
    if (info?.locked) { wasLocked.current = true; return; }
    if (wasLocked.current) { wasLocked.current = false; refresh(); }
  }, [info?.locked, refresh]);

  // Hide/unhide a group (or one agent) in the Overview. Optimistic, because the
  // tree poll is up to 2.5s away and a control that does nothing for two seconds
  // reads as broken; the server's own list replaces this on the next poll.
  const toggleOverviewHidden = (ref: string, hide: boolean) => {
    setTree((t) => {
      const next = new Set(t.hidden);
      if (hide) next.add(ref); else next.delete(ref);
      return { ...t, hidden: [...next] };
    });
    api.setOverviewHidden(ref, hide).then(refresh).catch(showErr('could not change what the overview shows'));
  };

  useEffect(() => {
    refreshClis();
    const manager = createLatestRefresh(
      // The tree is polled on every view, so it is where an outage is noticed
      // when no terminal is open to notice it (serverReach then announces
      // its end to the reader's dispatch cards and everything else).
      (signal) => { treeReadAt.current = performance.now(); return api.getTree(signal).catch((error) => {
        if (!signal.aborted) void serverReach.answers().then((up) => { if (!up) serverReach.reportOutage(); });
        throw error;
      }); },
      (next) => { treeAnswerAt.current = treeReadAt.current; setTree(next); setTreeLoaded(true); },
    );
    treeRefresh.current = manager;
    if (!lockedRef.current) void manager.refresh('replace');
    // Same cadence and hidden-tab rule as before. Foreground catch-up is shared
    // with metadata below so visibility/focus/pageshow/online cannot drift.
    const t = setInterval(() => { if (!document.hidden && !lockedRef.current) void manager.refresh('poll'); }, 2500);
    return () => {
      clearInterval(t);
      if (treeRefresh.current === manager) treeRefresh.current = null;
      manager.dispose();
    };
  }, []);

  // Live per-session digests, polled CONTINUOUSLY in the background (not only
  // while the Overview is open) so opening it is instant. Faster cadence when
  // the Overview is the active view; slow heartbeat otherwise. `ages` (sidebar
  // clock) is derived from the same fetch. Payload-diffed to avoid needless
  // re-renders.
  const [meta, setMeta] = useState<Record<string, api.MetaSession>>({});
  const [metaReady, setMetaReady] = useState(false);
  const [ages, setAges] = useState<Record<string, number>>({});
  const overviewActiveRef = useRef(false);
  overviewActiveRef.current = activeRef === 'overview';
  const metaRefresh = useRef<ReturnType<typeof createLatestRefresh<Awaited<ReturnType<typeof api.getMeta>>>> | null>(null);
  const refreshMeta = useCallback(() => {
    if (lockedRef.current) return Promise.resolve(null); // protected reads pause while locked
    metaFresh.current = true;
    return metaRefresh.current?.refresh('replace') ?? Promise.resolve(null);
  }, []);
  useEffect(() => {
    let lastPayload = '';
    const manager = createLatestRefresh(
      (signal) => {
        const fresh = metaFresh.current;
        metaFresh.current = false;
        metaReadCovers.current = fresh ? holdSeq.current : 0;
        metaFreshAt.current = fresh ? performance.now() : null;
        const read = api.getMeta(signal, fresh);
        if (fresh) {
          metaFreshRead.current = read;
          const done = () => { if (metaFreshRead.current === read) metaFreshRead.current = null; };
          read.then(done, done);
        }
        return read;
      },
      (r) => {
        if (metaFreshAt.current !== null) metaFreshAnswerAt.current = metaFreshAt.current;
        if (metaReadCovers.current) releaseSettled(metaReadCovers.current);
        setMetaReady(true);
        const payload = JSON.stringify(r.sessions);
        if (payload === lastPayload) return;
        lastPayload = payload;
        setMeta(Object.fromEntries(r.sessions.map((s) => [s.id, s])));
        setAges(Object.fromEntries(r.sessions.map((s) => [
          s.id, Math.max(s.digest?.lastAssistantTs || 0, s.digest?.lastPromptTs || 0),
        ])));
      },
    );
    metaRefresh.current = manager;
    if (!lockedRef.current) void manager.refresh('replace');
    // One self-scheduling timer whose delay adapts to the active view, so we
    // never tear down / recreate the loop when navigating.
    let t: ReturnType<typeof setTimeout>;
    const tick = () => {
      if (!document.hidden && !lockedRef.current) void manager.refresh('poll');
      t = setTimeout(tick, overviewActiveRef.current ? 1500 : 8000);
    };
    t = setTimeout(tick, 1500);
    return () => {
      clearTimeout(t);
      if (metaRefresh.current === manager) metaRefresh.current = null;
      manager.dispose();
    };
  }, []);

  // Browser returns arrive as different (often clustered) event shapes across
  // desktop, mobile and bfcache restoration. Refresh both independent resources
  // once; the reader owns its own equivalent lifecycle and is not touched here.
  useEffect(() => observeAppReturns(() => Promise.allSettled([refresh(), refreshMeta()])), [refresh, refreshMeta]);
  // The end of a server outage is a return too: everything read during it was
  // a failure or a restarting server's view, so re-read now rather than on the
  // next tick. A restart that also shipped a new web build cannot be fixed by
  // re-reading: the page runs the old client, so offer the reload.
  const [updateReady, setUpdateReady] = useState(serverReach.updateReady);
  useEffect(() => serverReach.onBack(() => { void Promise.allSettled([refresh(), refreshMeta(), loadInfo()]); }),
    [refresh, refreshMeta, loadInfo]);
  useEffect(() => serverReach.onUpdateReady(() => setUpdateReady(true)), []);

  // ---- what the operator has read ----
  //
  // The server owns this; these are the acknowledgements sent since the last
  // poll answered, held so a card does not flash back to unread while the
  // request is in flight. Merged with the server's copy by taking whichever has
  // read further, so a poll that overtook an acknowledgement cannot regress it.
  const [readLocal, setReadLocal] = useState<Record<string, ReadMark>>({});
  // Marks already in flight or already landed, so a reader that keeps observing
  // the same visible reply sends one request rather than one per frame. Keyed
  // by the exact version, so genuinely new output is never coalesced away.
  const ackSent = useRef<Set<string>>(new Set());
  const markSeen = useCallback((marks: (api.OutputVersion & { id: string })[]) => {
    const fresh = marks.filter((m) => !ackSent.current.has(`${m.id}:${m.src}:${m.seq}:${m.hash}`));
    if (!fresh.length) return Promise.resolve(true);
    for (const m of fresh) ackSent.current.add(`${m.id}:${m.src}:${m.seq}:${m.hash}`);
    // Bounded: this only exists to stop repeat sends, so old entries are not
    // worth keeping once it has grown past a fleet's worth of replies.
    if (ackSent.current.size > 500) ackSent.current = new Set(fresh.map((m) => `${m.id}:${m.src}:${m.seq}:${m.hash}`));
    // Sent in bounded chunks rather than one request the server would have to
    // cap: a section larger than the cap must be acknowledged in full or report
    // which targets were left, never silently truncated to the first N.
    const chunks: (api.OutputVersion & { id: string })[][] = [];
    for (let i = 0; i < fresh.length; i += ACK_CHUNK) chunks.push(fresh.slice(i, i + ACK_CHUNK));
    return Promise.all(chunks.map((c) => api.markRead(c).then((r) => r.results)))
      .then((all) => {
        const results: Record<string, string> = Object.assign({}, ...all);
        setReadLocal((prev) => applyAck(prev, fresh, results));
        // A rejected mark can be retried later against whatever is newest then;
        // forgetting it here is what makes that possible.
        for (const m of fresh) if (results[m.id] !== 'ok') ackSent.current.delete(`${m.id}:${m.src}:${m.seq}:${m.hash}`);
        // Every mark must come back named. A session missing from the answer is
        // not a success, and reporting it as one is how a target gets dropped.
        return fresh.every((m) => results[m.id] === 'ok');
      })
      .catch(() => {
        // Nothing was written, so nothing is read. Drop the coalescing entries
        // or a failed acknowledgement would never be attempted again.
        for (const m of fresh) ackSent.current.delete(`${m.id}:${m.src}:${m.seq}:${m.hash}`);
        return false;
      });
  }, []);
  // What the Overview and the reader actually compare against.
  const metaRead = useMemo(() => {
    const out: Record<string, api.MetaSession> = {};
    for (const [id, m] of Object.entries(meta)) {
      const merged = furtherMark(m.read, readLocal[id], m.output);
      out[id] = merged === m.read ? m : { ...m, read: merged };
    }
    return out;
  }, [meta, readLocal]);
  // Sessions with a reply not yet read: the sidebar's "done" frame (#242).
  // Cleared through the same read tracking as the Overview and the reader
  // (markSeen -> readLocal), and by selecting the row (openFromSidebar).
  const unread = useMemo(() => unreadIds(metaRead, metaReady), [metaRead, metaReady]);
  // Hold agents that just left working (`settling` above). A layout effect, so
  // the held frame is what paints first; the release rides the fresh answer
  // itself, so the frame and the reply land in one render. A fresh read that
  // began no earlier than this tree's read (a return burst refreshes both) has
  // the reply already, or will: nothing is held, or the hold rides that read
  // rather than costing another. A failed read still releases, and the 10s
  // bound covers a read superseded by one that fails.
  const lastStates = useRef<Map<string, Session['state']>>(new Map());
  useLayoutEffect(() => {
    const left = leftWorking(lastStates.current, tree.sessions);
    lastStates.current = new Map(tree.sessions.map((s) => [s.id, s.state]));
    const at = treeAnswerAt.current;
    if (!left.length || metaFreshAnswerAt.current >= at) return;
    const n = ++holdSeq.current;
    setSettling((prev) => new Map([...prev, ...left.map((id): [string, number] => [id, n])]));
    // Not cleared on re-run: every tree poll re-runs this effect.
    setTimeout(() => releaseSettled(n), 10_000);
    const pending = metaFreshRead.current;
    if (pending && (metaFreshAt.current ?? -1) >= at) {
      metaReadCovers.current = n;
      pending.catch(() => releaseSettled(n));
    } else {
      void refreshMeta().finally(() => releaseSettled(n));
    }
  }, [tree.sessions, refreshMeta, releaseSettled]);
  const settlingIds = useMemo(() => new Set(settling.keys()), [settling]);
  // Once the server's own copy has caught up, the local acknowledgement has
  // nothing left to add — and a local mark for a generation that is gone would
  // otherwise keep overriding the truth forever. Retiring them is what lets
  // polling converge across devices.
  useEffect(() => {
    setReadLocal((prev) => retireLocal(prev, Object.values(meta)));
  }, [meta]);

  // Archive threshold from the operator config; refresh when settings closes
  // (that's where it's edited).
  useEffect(() => {
    if (settingsOpen) return;
    api.getConfig().then((c) => setArchiveAfter(c.archive?.after ?? 'month')).catch(() => {});
  }, [settingsOpen]);
  // Road one: the operator said so. The server holds it, so it survives a
  // reload and means the same thing on every device.
  const retiredIds = useMemo(
    () => new Set(tree.sessions.filter((s) => s.archivedAt).map((s) => s.id)),
    [tree.sessions],
  );
  // Pinned, counting membership — see lib/pinned.ts for why a group's members
  // inherit the exemption.
  const pinnedIds = useMemo(
    () => pinnedSessionIds(tree.sessions, tree.groups),
    [tree.sessions, tree.groups],
  );
  // Road two: quiet for longer than the window — see lib/idleWindow.ts, where
  // the rule and pinning's exemption from it live together.
  const quietIds = useMemo(
    () => quietSessionIds(tree.sessions, ages, archiveAfter, pinnedIds),
    [tree.sessions, ages, archiveAfter, pinnedIds],
  );
  // What the sidebar and overview leave out of the working list.
  const archivedIds = useMemo(
    () => new Set([...retiredIds, ...quietIds]),
    [retiredIds, quietIds],
  );

  // What the operator hid from the Overview, as refs (`g:<id>` / `s:<id>`). The
  // server owns the list; this is just the shape the sidebar wants for a lookup.
  const hiddenRefs = useMemo(() => new Set(tree.hidden), [tree.hidden]);
  // The bar's button counts AGENTS, not refs: "1 hidden" for a six-agent group
  // would understate what is missing from the feed.
  const hiddenCount = useMemo(() => hiddenSessionIds(tree).size, [tree]);

  const cliMap = useMemo(() => Object.fromEntries(clis.map((c) => [c.id, c])), [clis]);
  const sessById = useMemo(() => Object.fromEntries(tree.sessions.map((s) => [s.id, s])), [tree.sessions]);
  const groupById = useMemo(() => Object.fromEntries(tree.groups.map((g) => [g.id, g])), [tree.groups]);
  // Which group an agent belongs to, by name — the one fact a pane header needs
  // to title itself. It rides the tree poll, so renaming a group or dragging an
  // agent into another one retitles its pane on the next refresh, with no
  // reload and nothing to keep in sync by hand.
  const groupNameOf = useMemo(() => {
    const m: Record<string, string> = {};
    for (const g of tree.groups) for (const id of g.sessionIds) m[id] = g.name;
    return m;
  }, [tree.groups]);

  // Keep a valid selection ('overview' is always valid). Waits for the first
  // tree: running against the empty initial one would discard a restored
  // selection as "missing" a beat before the agents arrive.
  useEffect(() => {
    if (!treeLoaded) return;
    const ok = activeRef && (activeRef === 'overview'
      || (activeRef.startsWith('g:') ? groupById[activeRef.slice(2)] : sessById[activeRef.slice(2)]));
    if (!ok) {
      setActiveRef('overview');
      // The remembered agent is gone (deleted, or a different Space). Land on
      // the list rather than full-screening whichever agent happens to be first.
      setMobileStage(false);
    }
  }, [tree.order, groupById, sessById, activeRef, treeLoaded]);

  const activeGroup = activeRef?.startsWith('g:') ? groupById[activeRef.slice(2)] : null;
  const activeSingle = activeRef?.startsWith('s:') ? sessById[activeRef.slice(2)] : null;
  const groupSessions = useMemo(
    () => (activeGroup ? activeGroup.sessionIds.map((id) => sessById[id]).filter(Boolean) as Session[] : []),
    [activeGroup, sessById],
  );

  // A staged agent carries its own way back, in its header left of the logo, and
  // the bar above it goes away with the row it cost. See mobileBack.ts for which
  // surfaces still need the bar and why.
  const ownsBack = paneOwnsBack({
    isMobile, staged: mobileStage, inGroup: !!activeGroup, cli: activeSingle?.cli,
  });

  // Tile grid for the active group: the chosen layout, or auto (fit the count).
  // On mobile it's always a single pane — the chip strip switches between them.
  const grid: GridSpec = activeGroup && !isMobile ? (activeGroup.layout ?? autoGrid(groupSessions.length)) : { cols: 1, rows: 1 };
  const cap = grid.cols * grid.rows;
  const pageCount = Math.max(1, Math.ceil(groupSessions.length / cap));
  // Page resets happen explicitly in the navigation handlers (an effect on
  // activeRef would clobber openSession's "land on this agent's pane").
  const [pageRaw, setPage] = useState(0);
  const page = Math.min(pageRaw, pageCount - 1); // clamp when agents/layout change
  // Restoring a group has to restore its page too: mobile shows one pane per
  // page, so the remembered pane would otherwise sit behind page 0. Fires once,
  // on the first loaded tree — a standing effect would be exactly the activeRef
  // clobber the note above warns about.
  //
  // It reads the remembered pane from a ref, NOT from focusedId, because
  // focusedId does not survive to here: "keep a focused pane within the visible
  // set" below runs on the mount commit, when the tree is still empty and the
  // visible set with it, and nulls focusedId — which the write-through then
  // erases from storage. The ref is out of that effect's reach. Restoring the
  // page puts the remembered pane in the visible set, and that same effect then
  // focuses it (on mobile the page IS the pane, so it lands exactly).
  const restoredFocus = useRef(readStored('am-focused-id'));
  const pageRestored = useRef(false);
  useEffect(() => {
    if (pageRestored.current || !treeLoaded) return;
    pageRestored.current = true;
    const want = restoredFocus.current;
    if (!activeGroup || !want) return;
    const idx = activeGroup.sessionIds.indexOf(want);
    if (idx < 0) return; // remembered a pane this group no longer has
    setPage(Math.floor(idx / cap));
    setFocusedId(want);
  }, [treeLoaded, activeGroup, cap]);
  const pageSessions = activeGroup ? groupSessions.slice(page * cap, (page + 1) * cap) : [];

  const visibleSessions = activeGroup ? pageSessions : activeSingle ? [activeSingle] : [];
  const visibleIds = visibleSessions.map((s) => s.id).join(',');
  const showZoom = visibleSessions.length > 0;

  // Keep a small working set of terminal panes alive across navigation. The
  // backend session already survives a viewer disconnect; retaining xterm and
  // its socket as well makes switching back genuinely instant and preserves the
  // exact local scroll/selection state. This is deliberately bounded: mounting
  // every session would start stopped agents and turn a large sidebar into many
  // live WebSockets and 20k-line browser buffers.
  const visibleTerminalIds = (settingsOpen || (isMobile && !mobileStage) ? [] : visibleSessions)
    .filter((s) => !isPassive(s.cli) && !isRemote(s.cli))
    .map((s) => s.id);
  const visibleTerminalKey = visibleTerminalIds.join(',');
  const sessionIdsKey = tree.sessions.map((s) => s.id).join(',');
  const [warmTerminalIds, setWarmTerminalIds] = useState<string[]>([]);
  useEffect(() => {
    const valid = new Set(tree.sessions
      .filter((s) => !isPassive(s.cli) && !isRemote(s.cli))
      .map((s) => s.id));
    setWarmTerminalIds((previous) => {
      const next = [...visibleTerminalIds, ...previous]
        .filter((id, i, all) => valid.has(id) && all.indexOf(id) === i)
        .slice(0, Math.max(WARM_TERMINAL_LIMIT, visibleTerminalIds.length));
      return next.length === previous.length && next.every((id, i) => id === previous[i])
        ? previous : next;
    });
  // Stable string keys avoid running this state update on every tree poll.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visibleTerminalKey, sessionIdsKey]);
  // Include newly selected panes on the navigation render itself; the effect
  // above retains them for later renders and applies the LRU bound.
  const retainedTerminalIds = [...visibleTerminalIds, ...warmTerminalIds]
    .filter((id, i, all) => !!sessById[id] && all.indexOf(id) === i)
    .slice(0, Math.max(WARM_TERMINAL_LIMIT, visibleTerminalIds.length));
  // The visible panes and the few seen just before them keep both views. The
  // bound applies on every route, including ones that show no pane at all.
  const [recentIds, setRecentIds] = useState<string[]>([]);
  useEffect(() => {
    setRecentIds((previous) => nextWarmPanes(previous, visibleTerminalIds, WARM_BOTH_LIMIT, (id) => !!sessById[id]));
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visibleTerminalKey, sessionIdsKey]);
  // Visible panes count on the render that shows them; the effect above
  // remembers them for later renders and applies the bound.
  const warmBoth = new Set([...visibleTerminalIds, ...recentIds]);

  // Pane rearrangement (drag a pane header onto another tile).
  const [paneDrag, setPaneDrag] = useState(false);
  const [overTile, setOverTile] = useState<number | null>(null);
  // A sidebar row being dragged ("s:<id>" / "g:<id>") — the stage shows
  // per-cell drop targets for sessions instead of one big outline.
  const [sessionDrag, setSessionDrag] = useState<string | null>(null);
  const sessionDragActive = !!sessionDrag?.startsWith('s:');

  // Keep a focused pane within the visible set.
  useEffect(() => {
    const ids = visibleIds ? visibleIds.split(',') : [];
    if (!focusedId || !ids.includes(focusedId)) setFocusedId(ids[0] ?? null);
  }, [visibleIds, focusedId]);

  // actions
  const linkSessionsToBoards = async (targets: { id: string; name: string }[], extraBoardIds?: string[]) => {
    if (!extraBoardIds?.length || !targets.length) return;
    const errs: string[] = [];
    for (const s of targets) {
      for (const boardId of extraBoardIds) {
        const b = boards.find((x) => x.id === boardId);
        try {
          await api.linkBoardSession(boardId, s.id);
        } catch (e) {
          errs.push(`${s.name} → ${b?.name || boardId}: ${(e as Error).message || 'could not link'}`);
        }
      }
    }
    refreshBoards();
    if (errs.length) {
      setToast(`Created, but some board links failed — ${errs.join('; ')}`);
      window.setTimeout(() => setToast(null), 6500);
    }
  };
  const createSession = async (name: string, cli: string, path: string, groupId?: string, launch?: LaunchChoice, boardChoice?: BoardCreateChoice) => {
    try {
      const boardsParam = boardChoice?.skipPersonalAutoLink ? { personal: false } : undefined;
      const s = await api.createSession(name, cli, groupId, path, launch, boardsParam);
      rememberPath(s.path);
      await refresh();
      await linkSessionsToBoards([{ id: s.id, name: s.name }], boardChoice?.extraBoardIds);
      refreshBoards();
      window.setTimeout(refreshBoards, 1200);
      if (groupId) { setActiveRef(`g:${groupId}`); setFocusedId(s.id); }
      else setActiveRef(`s:${s.id}`);
    } catch (e) { showErr('Couldn’t create the agent')(e); }
  };
  // Quickstart: server boots the agent and types the prompt; we jump straight
  // to the new pane so you watch it happen.
  const prepareQuickStart = async (cli: string, name = '', path = '.', launch?: LaunchChoice, boardChoice?: BoardCreateChoice) => {
    const boardsParam = boardChoice?.skipPersonalAutoLink ? { personal: false } : undefined;
    const created = await api.createSession(name, cli, undefined, path, launch, boardsParam);
    rememberPath(created.path);
    await refresh();
    return created;
  };
  const abandonQuickStart = async (id: string) => {
    try {
      await api.discardUnstartedSession(id);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      // A target the operator deliberately opened is no longer placeholder
      // state. The conditional DELETE makes that decision atomically server-side.
      if (detail.includes('session has already started') || detail === 'not found') return;
      console.error('Couldn’t discard the unstarted agent', error);
      setToast(`Couldn’t discard the unstarted agent: ${detail}`);
      window.setTimeout(() => setToast(null), 5000);
      throw error;
    } finally {
      await refresh();
    }
  };
  const quickStart = async (cli: string, prompt: string, name = '', path = '.', attachmentOptions?: QuickStartAttachmentOptions, launch?: LaunchChoice, boardChoice?: BoardCreateChoice) => {
    try {
      let sessionId: string;
      let sessionName = name || cli;
      let sessionPath: string | null = path;
      const boardsParam = boardChoice?.skipPersonalAutoLink ? { personal: false } : undefined;
      if (attachmentOptions && (attachmentOptions.sessionId || attachmentOptions.attachments.length)) {
        if (attachmentOptions.sessionId) {
          sessionId = attachmentOptions.sessionId;
        } else {
          // Defensive fallback for a submit racing the target-creation render.
          // Normal attachment uploads create this stopped target immediately.
          const created = await prepareQuickStart(cli, name, path, launch, boardChoice);
          sessionId = created.id;
          sessionName = created.name;
          sessionPath = created.path;
          attachmentOptions.onSessionCreated(created.id);
        }
        if (attachmentOptions.attachments.some((attachment) => !attachment.attachment)) {
          throw new Error('Wait for every file to finish uploading, or retry/remove the failed file.');
        }
        await api.sendInput(sessionId, prompt,
          attachmentOptions.attachments.map((attachment) => attachment.attachment!.id));
      } else {
        const created = await api.quickStart(cli, prompt, name, path, launch, boardsParam);
        sessionId = created.id;
        sessionName = created.name;
        sessionPath = created.path;
      }
      rememberPath(sessionPath);
      await refresh();
      await linkSessionsToBoards([{ id: sessionId, name: sessionName }], boardChoice?.extraBoardIds);
      refreshBoards();
      window.setTimeout(refreshBoards, 1200);
      setActiveRef(`s:${sessionId}`);
    } catch (e) {
      // Quickstart owns a persistent inline recovery state (including the
      // stopped session created before an upload), so a second generic toast
      // obscures the useful error and makes one failure look like two.
      console.error('Couldn’t quickstart the agent', e);
      throw e;
    }
  };
  // Creations land in an explicitly targeted group (the group's + button),
  // else the group you're currently looking at; loose otherwise.
  const newSession = (name: string, cli: string, path: string, groupId?: string, launch?: LaunchChoice, boardChoice?: BoardCreateChoice) =>
    createSession(name, cli, path, groupId ?? activeGroup?.id, launch, boardChoice);
  const newGroup = async (name: string, cart?: { cli: string; count: number }[], path = ROOT_PATH, boardChoice?: BoardCreateChoice) => {
    let created: string | null = null;
    const createdAgents: { id: string; name: string }[] = [];
    const boardsParam = boardChoice?.skipPersonalAutoLink ? { personal: false } : undefined;
    try {
      const g = await api.createGroup(name, path);
      created = g.id;
      rememberPath(g.path ?? path);
      for (const { cli, count } of cart || []) {
        const base = cliMap[cli]?.label || cli;
        const boardLinkable = cli !== 'shell' && !isPassive(cli);
        for (let i = 0; i < count; i++) {
          // A remote agent's name becomes its fixed address, so let the server pick
          // a free one rather than reusing "Remote agent 1" from an earlier group.
          const s = await api.createSession(
            isRemote(cli) ? '' : count > 1 ? `${base} ${i + 1}` : base,
            cli,
            g.id,
            path,
            undefined,
            boardLinkable ? boardsParam : undefined,
          );
          rememberPath(s.path);
          if (boardLinkable) createdAgents.push({ id: s.id, name: s.name });
        }
      }
      await refresh();
      await linkSessionsToBoards(createdAgents, boardChoice?.extraBoardIds);
      refreshBoards();
      window.setTimeout(refreshBoards, 1200);
      setActiveRef(`g:${g.id}`);
    } catch (e) {
      if (created) {
        void refresh();
        setActiveRef(`g:${created}`);
        throw new api.ApiError('The group was created, but not all agents could be added. Check the group before trying again.',
          e instanceof api.ApiError ? e.status : null, 'group-partially-created');
      }
      throw e;
    }
  };
  // Merging two agents, or dropping one into a group, changes what the pane you
  // are looking at IS — it is now part of a grid. Follow it there rather than
  // leaving you on a single view of a session that has moved.
  const doMove = (ref: string, to: MoveTarget) => api.move(ref, to)
    .then(async () => {
      const next = await refresh();
      // Preserve the old post-move fallback: if its first read fails, make one
      // more ordinary replacement attempt even though there is nothing safe to
      // navigate against yet.
      if (!next) return refresh().then(() => undefined);
      const watching = activeRef?.startsWith('s:') ? activeRef.slice(2) : null;
      if (!watching) return undefined;
      const home = next.groups.find((g) => g.sessionIds.includes(watching));
      if (home) setActiveRef(`g:${home.id}`);
      return undefined;
    })
    .catch(showErr('Couldn’t move that'));
  const renameGroup = (id: string, name: string) => api.renameGroup(id, name).then(refresh).catch(showErr('Couldn’t rename'));
  const renameSession = (id: string, name: string) => { if (name.trim()) api.renameSession(id, name.trim()).then(refresh).catch(showErr('Couldn’t rename')); };
  const deleteGroup = (id: string) => api.deleteGroup(id).then(() => { if (activeRef === `g:${id}`) setActiveRef(null); refresh(); }).catch(showErr('Couldn’t delete the group'));
  // Archive hides shared tasks in AM; legacy agents retain stop-and-archive.
  const archiveSession = (id: string) => api.archiveSession(id)
    .then(() => { if (activeRef === `s:${id}`) setActiveRef(null); closePane(id); refresh(); })
    .catch(showErr('Couldn’t archive that agent'));
  // Pinning changes nothing but where a row sits and whether the idle window
  // reaches it, so a plain refresh is the whole update.
  const pinSession = (id: string, pinned: boolean) => api.pinSession(id, pinned).then(refresh)
    .catch(showErr(pinned ? 'Couldn’t pin that agent' : 'Couldn’t unpin that agent'));
  const pinGroup = (id: string, pinned: boolean) => api.pinGroup(id, pinned).then(refresh)
    .catch(showErr(pinned ? 'Couldn’t pin that group' : 'Couldn’t unpin that group'));
  const unarchiveSession = (id: string) => api.unarchiveSession(id).then(refresh)
    .catch(showErr('Couldn’t restore that agent'));
  // A remote agent has no process: "stopped" is a closed connection, so the
  // sidebar's stop/play pair disconnects and reconnects instead.
  const setRemotePaused = (id: string, paused: boolean) =>
    api.setRemotePaused(id, paused).then(refresh).catch(showErr(paused ? 'Couldn’t disconnect' : 'Couldn’t reconnect'));
  // The server refuses to delete anything that has not been archived, and says
  // so in words worth passing on — a generic toast here would leave the reader
  // guessing at a rule the UI is meant to be teaching.
  const deleteSession = (id: string) => api.deleteSession(id)
    .then(() => { if (activeRef === `s:${id}`) setActiveRef(null); refresh(); refreshBoards(); })
    .catch((e: unknown) => showErr(e instanceof Error && e.message ? e.message : 'Couldn’t delete the agent')(e));
  const shareTrace = async (id: string) => {
    const pane = sessById[id];
    if (!pane || pane.cli !== 'trace') return;
    const source = pane.traceSource;
    // A local trace is only a view over its source session. Publish that source
    // through the normal redaction/access dialog instead of duplicating it.
    if (source?.kind === 'session' && sessById[source.ref]) {
      setShareId(source.ref);
      return;
    }
    try {
      // An imported trace is already a shared Hub dataset. Re-share its
      // provenance URL instead of creating a second, disconnected copy.
      const trace = await api.getTracePage(id, 0, 1);
      const url = trace.source?.url;
      if (!url) throw new Error('this trace has no shareable source link');
      setTraceShare({ title: pane.name, url });
    } catch (e) {
      showErr('Couldn’t share the trace')(e);
    }
  };
  // Clicking a session: nested → open its group with that pane focused; loose → solo view.
  const openSession = (sid: string, groupId?: string, navigationTree = tree) => {
    if (groupId) {
      setActiveRef(`g:${groupId}`);
      setFocusedId(sid);
      // Land on the page that actually contains this agent's pane.
      const g = navigationTree.groups.find((group) => group.id === groupId);
      const idx = g?.sessionIds.indexOf(sid) ?? -1;
      const gg = isMobile ? { cols: 1, rows: 1 } : (g?.layout ?? autoGrid(g?.sessionIds.length ?? 1));
      setPage(idx >= 0 ? Math.floor(idx / (gg.cols * gg.rows)) : 0);
    } else {
      setActiveRef(`s:${sid}`);
      setPage(0);
    }
    if (isMobile) setMobileStage(true);
  };

  // Picking a "done" agent in the sidebar is the operator going to look at its
  // reply, so it counts as reading it (#242), the same acknowledgement the
  // reader and Overview send. A working agent is left alone: what it is saying
  // is not finished, and its finished reply should still show as done.
  const openFromSidebar = (sid: string, groupId?: string) => {
    openSession(sid, groupId);
    const m = metaRead[sid];
    const s = tree.sessions.find((x) => x.id === sid);
    if (m?.output && isUnread(m) && s?.state !== 'working') void markSeen([{ id: sid, ...m.output }]);
  };

  // A dispatched session's icon in the reader asks for its session this way,
  // from deep inside the conversation, without a callback threaded through
  // every pane. (The icon has already pointed the reading position at the end.)
  const openRef = useRef(openSession);
  openRef.current = openSession;
  useEffect(() => {
    const on = (e: Event) => {
      const id = (e as CustomEvent<{ id?: string }>).detail?.id;
      if (!id || !tree.sessions.some((x) => x.id === id)) return;
      const g = tree.groups.find((x) => x.sessionIds.includes(id));
      openRef.current(id, g?.id);
    };
    window.addEventListener(OPEN_SESSION_EVENT, on);
    return () => window.removeEventListener(OPEN_SESSION_EVENT, on);
  }, [tree]);
  const activate = (ref: string) => {
    setActiveRef(ref);
    setPage(0);
    if (isMobile) setMobileStage(true);
  };
  const openInFileViewer = async (request: FileLinkRequest, sourceId: string) => {
    const groupId = tree.groups.find((group) => group.sessionIds.includes(sourceId))?.id;
    const pane = await retainFileViewer(request, tree.sessions, groupId);
    const next = await api.getTree();
    setTree(next);
    const destination = next.groups.find((group) => group.sessionIds.includes(pane.id));
    // Use the refreshed group to find the appended pane, including fixed grids
    // whose new file viewer lands on a later page.
    openSession(pane.id, destination?.id, next);
  };
  // Someone shared a session as a Hub dataset: pull it down, then open a pane on
  // it. Errors propagate so the sidebar can show the server's own reason inline
  // (wrong id, no access, not a share) instead of a generic toast.
  const openSharedTrace = async (repo: string) => {
    const bundle = await api.importTraceBundle(repo);
    const existing = tree.sessions.find((p) => p.cli === 'trace' && p.traceSource?.kind === 'bundle' && p.traceSource.ref === bundle.ref);
    const label = bundle.manifest?.session?.name || bundle.repo.split('/').pop() || 'shared trace';
    const pane = existing || await api.createSession(`Trace: ${label}`, 'trace', undefined, '.');
    if (!existing) await api.setTraceSource(pane.id, 'bundle', bundle.ref);
    // A reused pane may carry a name from a source it no longer points at (the
    // source can be repointed). Correct it — but never overwrite a name the user
    // chose themselves, which is any name we didn't generate.
    else if (pane.name.startsWith('Trace: ') && pane.name !== `Trace: ${label}`) {
      await api.renameSession(pane.id, `Trace: ${label}`);
    }
    await refresh();
    setActiveRef(`s:${pane.id}`);
    setPage(0);
    if (isMobile) setMobileStage(true);
  };
  const closePane = (sid: string) => {
    const detachView = () => setWarmTerminalIds(ids => ids.filter(id => id !== sid));
    detachView();
    // On mobile ✕ just returns to the list — never the desktop ungroup gesture.
    if (isMobile) { setMobileStage(false); return; }
    if (activeGroup) void doMove(`s:${sid}`, { kind: 'after', ref: activeRef! }).then(detachView);
    else setActiveRef(null);
  };
  const setLayout = async (l: GridSpec | null) => {
    if (!activeGroup) return;
    await api.updateGroup(activeGroup.id, { layout: l });
    refresh();
  };
  // Drop pane `paneId` on the tile showing position `targetIdx` (absolute index
  // into the group's order): occupied tile → swap places; empty tile → move to
  // the end.
  const movePane = async (paneId: string, targetIdx: number) => {
    if (!activeGroup) return;
    const ids = activeGroup.sessionIds.slice();
    const from = ids.indexOf(paneId);
    if (from < 0) return;
    const target = groupSessions[targetIdx];
    if (target && target.id !== paneId) {
      const ti = ids.indexOf(target.id);
      ids[from] = ids[ti];
      ids[ti] = paneId;
    } else if (!target) {
      ids.splice(from, 1);
      ids.push(paneId);
    } else return;
    await api.updateGroup(activeGroup.id, { sessionIds: ids });
    refresh();
  };

  const promptUser = info?.spaceId?.split('/')[0] || 'you';
  // Empty states speak the app's native language: a prompt, waiting.
  const EmptyPrompt = ({ path, hints }: { path: string; hints: string[] }) => (
    <div className="empty-term">
      <div className="et-prompt mono">
        <span className="et-user">{promptUser}</span>
        <span className="et-dim">/</span>
        <span className="et-path">{path}</span>
        <span className="et-dim"> $</span>
        <span className="et-cursor" />
      </div>
      {hints.map((h) => <p key={h} className="et-hint">{h}</p>)}
    </div>
  );

  const allowDrop = (e: React.DragEvent) => { if (paneDrag) return; e.preventDefault(); setDropMain(true); };
  const onDropMain = (e: React.DragEvent) => {
    e.preventDefault();
    const ref = e.dataTransfer.getData('text/plain');
    if (ref?.startsWith('s:') && activeGroup) doMove(ref, { kind: 'into', groupId: activeGroup.id });
    setDropMain(false);
  };

  // One grid cell. Empty cells become visible drop targets while a pane drags
  // (rearrange) or a sidebar session drags over the group (join at that spot).
  const tileDnd = (i: number, occupied: boolean) => ({
    onDragOver: (e: React.DragEvent) => {
      if (paneDrag || (sessionDragActive && !occupied)) { e.preventDefault(); e.stopPropagation(); setOverTile(i); }
    },
    onDragLeave: () => setOverTile((t) => (t === i ? null : t)),
    onDrop: (e: React.DragEvent) => {
      const d = e.dataTransfer.getData('text/plain');
      if (d.startsWith('p:')) { e.preventDefault(); e.stopPropagation(); movePane(d.slice(2), page * cap + i); }
      else if (d.startsWith('s:') && activeGroup) { e.preventDefault(); e.stopPropagation(); doMove(d, { kind: 'into', groupId: activeGroup.id }); }
      setOverTile(null);
    },
  });

  const renderTiles = (sessions: Session[], g: GridSpec) => {
    const slotCount = activeGroup ? g.cols * g.rows : sessions.length;
    const slots = Array.from({ length: slotCount }, (_, i) => sessions[i] ?? null);
    const canDrag = !!activeGroup && groupSessions.length > 1;
    const slotStyle = (i: number) => ({
      gridColumn: (i % g.cols) + 1,
      gridRow: Math.floor(i / g.cols) + 1,
    });
    const slotByTerminal = new Map(slots
      .map((s, i) => [s, i] as const)
      .filter(([s]) => s && !isPassive(s.cli) && !isRemote(s.cli))
      .map(([s, i]) => [s!.id, i]));
    const deckVisible = !settingsOpen && sessions.length > 0 && (!isMobile || mobileStage);
    // A sidebar session hovering a full grid still needs somewhere to land:
    // offer a ghost strip appended below the tiles.
    const ghost = sessionDragActive && !!activeGroup;
    return (
      <div
        className={`tiles pane-deck${sessions.length ? '' : ' deck-hidden'}${paneDrag ? ' pane-dragging' : ''}${sessionDragActive && activeGroup ? ' session-dragging' : ''}`}
        style={{ gridTemplateColumns: `repeat(${g.cols}, 1fr)`, gridTemplateRows: `repeat(${g.rows}, minmax(0, 1fr))` }}
        onDragOver={activeGroup ? allowDrop : undefined}
        onDragLeave={() => setDropMain(false)}
        onDrop={activeGroup ? onDropMain : undefined}
      >
        {retainedTerminalIds.map((id) => {
          const s = sessById[id];
          if (!s) return null;
          const slot = slotByTerminal.get(id);
          const shown = slot !== undefined;
          return (
            <div
              key={`terminal-${id}`}
              className={`tile tile-terminal${shown ? '' : ' tile-cached'}`}
              style={shown ? slotStyle(slot) : undefined}
              {...(shown && activeGroup ? tileDnd(slot, true) : {})}
            >
              <PaneFilePreview onOpenInViewer={(request) => openInFileViewer(request, s.id)}>
              <TerminalPane
                session={s}
                onShare={isShareable(s.cli) ? () => setShareId(s.id) : undefined}
                onOpenBoard={boardLinkBySession[s.id] ? () => openAgentInBoard(s.id) : undefined}
                cli={cliMap[s.cli]}
                cliRemoved={clis.length > 0 && !cliMap[s.cli]}
                theme={theme}
                zoom={zoom}
                mode={paneMode}
                warm={warmBoth.has(s.id)}
                groupName={groupNameOf[s.id]}
                focused={shown && sessions.length > 1 && s.id === focusedId}
                visible={shown && deckVisible}
                active={shown && deckVisible && s.id === focusedId}
                // Only the active pane in a visible deck can acknowledge a
                // reply: one sitting behind another is rendered but obscured,
                // and rendering is not reading.
                seen={shown && deckVisible && s.id === focusedId ? {
                  version: metaRead[s.id]?.output ? { id: s.id, ...metaRead[s.id].output! } : null,
                  
                  onSeen: markSeen,
                } : undefined}
                dragId={shown && canDrag ? `p:${s.id}` : undefined}
                isMobile={isMobile}
                onBack={ownsBack ? () => setMobileStage(false) : undefined}
                onDragActive={setPaneDrag}
                onFocus={() => setFocusedId(s.id)}
                onRename={(name) => renameSession(s.id, name)}
                onClose={() => closePane(s.id)}
              />
              </PaneFilePreview>
            </div>
          );
        })}
        {slots.map((s, i) => (s && !isPassive(s.cli) && !isRemote(s.cli) ? null : (
          <div
            key={s ? `passive-${s.id}` : `empty-${i}`}
            className={`tile${s ? '' : ' tile-empty'}${(paneDrag || sessionDragActive) && overTile === i ? ' tile-over' : ''}`}
            style={slotStyle(i)}
            {...(activeGroup ? tileDnd(i, !!s) : {})}
          >
            {s && <PaneFilePreview onOpenInViewer={(request) => openInFileViewer(request, s.id)}>{s.cli === 'files' ? (
              <LazyPanel load={loadFilesPane} what="the file browser" onClose={() => closePane(s.id)} render={(m) => (
                <m.default
                  session={s}
                  zoom={zoom}
                  focused={visibleSessions.length > 1 && s.id === focusedId}
                  dragId={canDrag ? `p:${s.id}` : undefined}
                  onDragActive={setPaneDrag}
                  onFocus={() => setFocusedId(s.id)}
                  onClose={() => closePane(s.id)}
                />
              )} />
            ) : s.cli === 'remote' ? (
              <RemotePane
                session={s}
                zoom={zoom}
                groupName={groupNameOf[s.id]}
                focused={visibleSessions.length > 1 && s.id === focusedId}
                dragId={canDrag ? `p:${s.id}` : undefined}
                onBack={ownsBack ? () => setMobileStage(false) : undefined}
                onDragActive={setPaneDrag}
                onFocus={() => setFocusedId(s.id)}
                onRename={(name) => renameSession(s.id, name)}
                onClose={() => closePane(s.id)}
              />
            ) : (
              <LazyPanel load={loadTracePane} what="the trace viewer" onClose={() => closePane(s.id)} render={(m) => (
                <m.default
                  session={s}
                  // A trace pane follows its SOURCE session: whether that agent is
                  // still writing decides how hard this pane looks for new turns.
                  sourceLive={(() => {
                    const ref = s.traceSource?.kind === 'session' ? s.traceSource.ref : null;
                    return ref ? sessById[ref]?.state === 'working' : false;
                  })()}
                  zoom={zoom}
                  focused={visibleSessions.length > 1 && s.id === focusedId}
                  dragId={canDrag ? `p:${s.id}` : undefined}
                  onDragActive={setPaneDrag}
                  onFocus={() => setFocusedId(s.id)}
                  onShare={() => shareTrace(s.id)}
                  // The prefilled create panel lives in the sidebar, so the
                  // request travels there rather than the panel moving here.
                  onHandover={() => setHandoverFor(s.id)}
                  onClose={() => closePane(s.id)}
                />
              )} />
            )}</PaneFilePreview>}
          </div>
        )))}
        {ghost && (
          <div
            className={`tile tile-ghost${overTile === slots.length ? ' tile-over' : ''}`}
            {...tileDnd(slots.length, false)}
          >
            drop to add to {activeGroup!.name}
          </div>
        )}
      </div>
    );
  };

  if (info?.locked) return <Locked spaceId={info.spaceId} reason={info.lockReason} bucket={info.lockBucket} status={info.visibility}
    nowPrivate={nowPrivate} onCheckNow={loadInfo} />;

  return (
    <>
      {settingsOpen && (
      <SettingsShell mobile={isMobile} page={settingsPage} onPage={setSettingsPage} onShowWelcome={openWelcome} onClose={() => setSettingsOpen(false)}>
        <LazyPanel load={loadSettingsView} what="settings" onClose={() => setSettingsOpen(false)} render={(m) => (
          <m.default
            page={settingsPage}
            onClose={() => setSettingsOpen(false)}
            theme={preference}
            onTheme={setPreference}
            clis={clis}
            onClisChanged={refreshClis}
            info={info}
            onOpenSharedTrace={openSharedTrace}
            demoMode={!!info?.demoMode}
            onToggleDemo={toggleDemo}
            boards={boards}
            boardLinks={boardLinks}
            sessions={tree.sessions}
            onBoardsChanged={refreshBoards}
            onSignInBoard={startBoardSignIn}
            onAuthorizeBoard={startBoardAuthorize}
          />
        )} />
      </SettingsShell>
      )}
    {/* Outside .app: it reports where .app was put. That does not make it
        immune — it is fixed too, so a displaced fixed subtree would carry it
        along — but the history it keeps still shows the displacement happening. */}
    {VV_DEBUG && <Suspense fallback={null}><ViewportDebug /></Suspense>}
    {boards.length > 0 && (
      <BoardShell
        active={viewMode === 'board' && !settingsOpen}
        unified={unifiedBar}
        barHidden={isMobile && mobileStage && viewMode === 'am'}
        amActive={viewMode === 'am'}
        settingsOpen={settingsOpen}
        theme={theme}
        onToggleTheme={toggleTheme}
        onOpenSettings={() => setSettingsOpen(true)}
        onOpenUsage={() => { setSettingsPage('usage'); setSettingsOpen(true); }}
        onOpenBoard={(id) => { setActiveBoardId(id); openBoardsView(); }}
        boards={boards}
        links={boardLinks}
        sessions={tree.sessions}
        clis={clis}
        cliMap={cliMap}
        defaultPath={lastPath}
        activeBoardId={activeBoardId}
        onSelectBoard={setActiveBoardId}
        onOpenAm={() => setViewMode('am')}
        onOpenBoardSettings={() => { setSettingsPage('boards'); setSettingsOpen(true); }}
        onOpenSession={(sid) => {
          setViewMode('am');
          const g = tree.groups.find((x) => x.sessionIds.includes(sid));
          openSession(sid, g?.id);
        }}
        onUnreadTotal={setBoardUnread}
        onRefreshTree={refresh}
        onBoardsChanged={refreshBoards}
        onSignInBoard={startBoardSignIn}
        pendingOpenDm={pendingOpenDm}
        onPendingDmHandled={() => setPendingOpenDm(null)}
        pendingSignIn={pendingBoardSignIn}
        onPendingSignInHandled={() => setPendingBoardSignIn(null)}
        pendingAuthorize={pendingBoardAuthorize}
        onPendingAuthorizeHandled={() => setPendingBoardAuthorize(null)}
      />
    )}
    <div className={`app${unifiedBar && !(isMobile && mobileStage) ? ' with-topbar' : ''}${settingsOpen ? ' app-suspended' : ''}${isMobile ? (mobileStage ? ' m-stage' : ' m-home') : ''}`}>
      {showBucket ? (
        <BucketPrompt waiting={bucketWaiting} onAttached={() => setBucketWaiting(true)} onSkip={skipBucket} />
      ) : showWelcome && (
        <Welcome
          onClose={dismissWelcome}
          clis={clis}
          spaceId={info?.spaceId ?? null}
          presentSecrets={info?.secrets || []}
          bucketUnverified={!!info?.bucketUnverified}
          onStartSession={(cli) => {
            dismissWelcome();
            const label = cliMap[cli]?.label || cli;
            newSession(label, cli, lastPath).catch(() => {});
          }}
        />
      )}
      {toast && <div className="toast mono" role="alert">{toast}</div>}
      {/* A settings save that failed after its panel was closed. The panel's own
          flag says it while it is open, so this is the case the panel cannot
          cover. */}
      <SettingsSaveAlert
        visible={settingsOpen ? (settingsPage === 'secrets' ? 'secrets'
          : settingsPage === 'general' || settingsPage === 'compute' ? 'config' : undefined) : undefined}
        onOpen={kind => { setSettingsPage(kind === 'secrets' ? 'secrets' : lastConfigPage.current); setSettingsOpen(true); }}
      />
      {shareId && sessById[shareId] && (
        <ShareDialog
          session={sessById[shareId]}
          onClose={() => { setShareId(null); refresh(); }}
        />
      )}
      {traceShare && (
        <div className="welcome-backdrop" onClick={() => setTraceShare(null)}>
          <div className="welcome-card share-card" role="dialog" aria-modal="true" onClick={(e) => e.stopPropagation()}>
            <div className="welcome-head">
              <div>
                <h2 style={{ margin: 0, fontSize: 16 }}>Share “{traceShare.title}”</h2>
                <p className="share-sub">This imported trace already has a Hub dataset. Share its original link.</p>
              </div>
            </div>
            <div className="share-linkrow">
              <input readOnly value={traceShare.url} onFocus={(e) => e.currentTarget.select()} />
              <button className="btn-ghost" onClick={() => {
                navigator.clipboard?.writeText(traceShare.url).then(() => {
                  setToast('Trace link copied');
                  window.setTimeout(() => setToast(null), 2400);
                }).catch(() => {});
              }}>Copy</button>
            </div>
            <div className="share-actions">
              <button className="btn-ghost" onClick={() => setTraceShare(null)}>Close</button>
              <a className="btn-primary" href={traceShare.url} target="_blank" rel="noreferrer">Open dataset</a>
            </div>
          </div>
        </div>
      )}
      <Sidebar
        clis={clis}
        tree={tree}
        activeRef={activeRef}
        focusedId={focusedId}
        defaultPath={lastPath}
        ages={ages}
        unread={unread}
        settling={settlingIds}
        onActivate={activate}
        onOpenSession={openFromSidebar}
        onNewSession={newSession}
        onTraceHandover={api.getTraceLocation}
        handoverFor={handoverFor}
        onHandoverHandled={() => setHandoverFor(null)}
        onNewGroup={newGroup}
        onRenameGroup={renameGroup}
        onRenameSession={renameSession}
        onDeleteGroup={deleteGroup}
        onSetRemotePaused={setRemotePaused}
        onArchiveSession={archiveSession}
        onUnarchiveSession={unarchiveSession}
        onDeleteSession={deleteSession}
        onMove={doMove}
        onDragState={setSessionDrag}
        onOpenSettings={() => setSettingsOpen(true)}
        previewBar={info?.devPreview && <Suspense><DevPreviewBar summary={info.devPreview} onOpenSettings={() => { setSettingsPage('maintenance'); setSettingsOpen(true); }} /></Suspense>}
        theme={theme}
        onToggleTheme={toggleTheme}
        onQuickStart={quickStart}
        onPrepareQuickStart={prepareQuickStart}
        onAbandonQuickStart={abandonQuickStart}
        archived={archivedIds}
        retired={retiredIds}
        showArchived={showArchived}
        onToggleArchived={() => setShowArchived((v) => !v)}
        overviewHidden={hiddenRefs}
        onPinSession={pinSession}
        onPinGroup={pinGroup}
        onToggleOverviewHidden={toggleOverviewHidden}
        onOpenBoards={boards.length > 0 ? openBoardsView : undefined}
        boardUnread={boardUnread}
        boards={boards}
        unifiedBar={unifiedBar}
      />

      <div className="main">
        {isMobile && mobileStage && !ownsBack && (
          <div className="mbar">
            <button className="icon-btn mback" onClick={() => setMobileStage(false)} title="Back to list">‹</button>
            {activeGroup ? (
              <div className="mchips">
                {groupSessions.map((s, i) => (
                  <button key={s.id} className={`mchip${i === page ? ' on' : ''}`} title={s.name} onClick={() => setPage(i)}>
                    <StateLogo cli={s.cli} state={s.state} size={13} tint={cliMap[s.cli]?.color} />
                  </button>
                ))}
              </div>
            ) : (
              <span className="mtitle mono">{activeRef === 'overview' ? 'Overview' : activeSingle?.name}</span>
            )}
            {boards.length > 0 && (
              <button
                className="icon-btn board-switch-btn"
                style={{ marginLeft: 'auto' }}
                onClick={openBoardsView}
                title="Switch to Msgboard"
                aria-label="Switch to Msgboard"
              >
                <BoardGlyph />
                {boardUnread > 0 && <span className="brand-badge" aria-hidden="true">{boardUnread > 99 ? '99+' : boardUnread}</span>}
              </button>
            )}
          </div>
        )}
        {/* A restart shipped a new web build (serverReach): offered, never forced,
            so an unsent draft is not lost to an automatic reload. */}
        {updateReady && (
          <div className="bkfail" role="status">
            <span className="bkfail-txt"><b>Agent Manager was updated.</b> Reload to run the new version.</span>
            <button className="bkfail-link" onClick={() => location.reload()}>reload</button>
          </div>
        )}
        {/* Visible where you already are, on every view. Rides on /api/info,
            which is polled every 15s, so no new request for the normal case. */}
        {noBucket && !showBucket && <NoBucketBanner onShow={() => { setSettingsOpen(false); setBucketAsked(true); }} />}
        {(info?.checkpoint || info?.disk) && <Suspense><HealthBanners checkpoint={info.checkpoint} disk={info.disk} /></Suspense>}
        <div className="stage">
          {renderTiles(
            isMobile && !mobileStage
              ? []
              : activeGroup && groupSessions.length > 0
              ? pageSessions
              : activeSingle ? [activeSingle] : [],
            activeGroup && groupSessions.length > 0 ? grid : { cols: 1, rows: 1 },
          )}
          {activeRef === 'overview' ? (
            <Overview
              clis={clis}
              tree={tree}
              chip={ovChip}
              sort={ovSort}
              query={ovQuery}
              view={ovView}
              archived={archivedIds}
              showArchived={showArchived}
              showHidden={showHidden}
              meta={metaRead}
              metaReady={metaReady}
              onSeen={markSeen}
              isMobile={isMobile}
              onOpen={(sid) => {
                const g = tree.groups.find((x) => x.sessionIds.includes(sid));
                openSession(sid, g?.id);
              }}
            />
          ) : activeGroup && groupSessions.length === 0 ? (
              <div
                className={`empty-group${dropMain ? ' drop-over' : ''}`}
                onDragOver={allowDrop}
                onDragLeave={() => setDropMain(false)}
                onDrop={onDropMain}
              >
                <div className="empty-card">
                  <EmptyPrompt path={activeGroup.name} hints={['create an agent here, or drag one in from the sidebar']} />
                  <NewSession clis={clis} sessions={tree.sessions} defaultPath={activeGroup.path !== undefined ? normalizePath(activeGroup.path) : lastPath} onCreate={(n, c, p, l) => newSession(n, c, p, undefined, l)} />
                  <div className="dropline">drop an agent here to add it to this group</div>
                </div>
              </div>
          ) : !activeGroup && !activeSingle ? (
            <div className="empty-group">
              <EmptyPrompt
                path="workspaces"
                hints={['create an agent or a group from the sidebar', 'drag an agent onto another to group them']}
              />
            </div>
          ) : null}
        </div>
        {activeRef === 'overview' && (
          <div className="zoombar ov-bar">
            <OverviewSearchBox value={ovQuery} onChange={setOvQuery} />
            <div className="seg ov-seg">
              {OV_CHIPS.map(({ chip, title }) => (
                <button key={chip} className={ovChip === chip ? 'on' : ''} title={title}
                  onClick={() => setOvChip(chip)}>{chip}</button>
              ))}
            </div>
            {/* Sort, independent of the filter beside it: one says WHICH agents
                you are looking at, the other WHERE each one is in the feed.
                The glyph sits OUTSIDE the segment: inside it read as a fourth,
                permanently-disabled option. */}
            <span className="ov-sortmark" aria-hidden="true" title="Order"><SortGlyph /></span>
            <div className="seg ov-seg ov-sortseg">
              <button className={ovSort === 'manual' ? 'on' : ''} title="Your own order — the sidebar's groups and arrangement"
                onClick={() => setOvSort('manual')}>manual</button>
              <button className={ovSort === 'prompt' ? 'on' : ''} title="Newest message from you first"
                onClick={() => setOvSort('prompt')}>prompt</button>
              <button className={ovSort === 'answer' ? 'on' : ''} title="Newest reply from an agent first"
                onClick={() => setOvSort('answer')}>answer</button>
            </div>
            <div className="seg ov-seg ov-viewseg">
              <button className={ovView === 'tiles' ? 'on' : ''} title="Tiles" onClick={() => setOvView('tiles')}><GridGlyph /></button>
              <button className={ovView === 'list' ? 'on' : ''} title="List" onClick={() => setOvView('list')}><ListGlyph /></button>
            </div>
            {/* The way back. It appears only once something IS hidden, so the bar
                costs nothing until you use the feature — and it counts groups and
                agents, never "1 waiting", because being told about the group you
                hid is the thing you were trying to stop. */}
            {hiddenCount > 0 && (
              <button className={`zbtn ov-hidebtn${showHidden ? ' on' : ''}`}
                title={showHidden ? 'Hide them again' : 'Show what you hid from the overview'}
                onClick={() => setShowHidden((v) => !v)}>
                {showHidden ? <EyeGlyph /> : <EyeOffGlyph />}
                <span className="mono">{hiddenCount} hidden</span>
              </button>
            )}
          </div>
        )}
        {showZoom && (
          <div className="zoombar">
            {!isMobile && activeGroup && groupSessions.length > 0 && (
              <LayoutPicker grid={grid} isAuto={!activeGroup.layout} onPick={setLayout} />
            )}
            {!isMobile && activeGroup && pageCount > 1 && (
              <span className="pager">
                <button className="zbtn" title="Previous panes" disabled={page === 0} onClick={() => setPage(page - 1)}>‹</button>
                <span className="plbl mono">{page + 1}/{pageCount}</span>
                <button className="zbtn" title="Next panes" disabled={page >= pageCount - 1} onClick={() => setPage(page + 1)}>›</button>
              </span>
            )}
            <span className="spacer" />
            {/* Reader mode sits with zoom because it is the same kind of
                setting: how you are looking at everything, not what any one
                pane is. The content is identical either way — this is form. */}
            <span className="seg modebar">
              <button className={paneMode === 'terminal' ? 'on' : ''} title="The terminal itself"
                onClick={() => showPaneMode('terminal')}>terminal</button>
              <button className={paneMode === 'reader' ? 'on' : ''} title="Reader mode — the same session, laid out"
                onClick={() => showPaneMode('reader')}>reader</button>
            </span>
            <button className="zbtn" title="Zoom out" onClick={() => setZoom((z) => Math.max(50, z - 10))}>−</button>
            <button className="zlvl" title="Reset to 100%" onClick={() => setZoom(100)}>{zoom}%</button>
            <button className="zbtn" title="Zoom in" onClick={() => setZoom((z) => Math.min(200, z + 10))}>+</button>
          </div>
        )}
      </div>
    </div>
    </>
  );
}
