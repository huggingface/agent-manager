import { Component, lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, ReactNode } from 'react';
import * as api from '../api';
import {
  boardEmbedUrl,
  boardInputKeyStatus,
  boardOrigin,
  normalizedBoardUrl,
  parseBoardInput,
  type PendingBoardAuthorize,
  type PendingBoardSignIn,
} from '../lib/boardLink';
import type { BoardInfo, BoardLink, Cli, Session } from '../types';
import { isRemote, REMOTE_STATE_LABEL, STATE_LABEL } from '../types';
import BoardAgentModal from './BoardAgentModal';
import ConversationView from './conversation/ConversationView';
import WatchRemoteLog from './WatchRemoteLog';
import WatchTerminal from './WatchTerminal';
import StateLogo from './StateLogo';
import { AM_MARK_ICON, AmMark, BarsGlyph, CloseGlyph, InfoGlyph, MoonGlyph, PlusGlyph, SlidersGlyph, SunGlyph } from './icons';

const TopBarUsage = lazy(() => import('./TopBarUsage').catch(() => ({ default: () => null })));

// Isolate any runtime error inside the optional usage strip so it can never
// bring down Agent Manager or the board switcher.
class TopBarUsageBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() { return this.state.failed ? null : this.props.children; }
}


export interface PendingOpenDm {
  boardId: string;
  principalId: number;
  seq: number;
}

// The board's own top buttons, as the board reports them (am:chrome). With the unified top
// bar the board hides its brand row and AM draws these buttons, pressing them by message.
interface BoardChrome {
  welcome: boolean;
  analytics: boolean;
  settings: boolean;
  view: string;
}

interface PreviewTarget {
  boardId: string;
  principalId: number;
  sessionId: string;
}

export default function BoardShell({
  active,
  unified,
  barHidden,
  amActive,
  settingsOpen,
  theme,
  onToggleTheme,
  onOpenSettings,
  onOpenUsage,
  onOpenBoard,
  boards,
  links,
  sessions,
  clis,
  cliMap,
  defaultPath,
  activeBoardId,
  onSelectBoard,
  onOpenAm,
  onOpenBoardSettings,
  onOpenSession,
  onUnreadTotal,
  onRefreshTree,
  onBoardsChanged,
  onSignInBoard,
  pendingOpenDm,
  onPendingDmHandled,
  pendingSignIn,
  onPendingSignInHandled,
  pendingAuthorize = null,
  onPendingAuthorizeHandled,
}: {
  active: boolean;
  /** One top bar for AM and the boards (desktop). Off: the bar is drawn in the board view only. */
  unified: boolean;
  /** Phone, with an agent on screen: the unified bar steps aside. */
  barHidden: boolean;
  amActive: boolean;
  settingsOpen: boolean;
  theme: 'light' | 'dark';
  onToggleTheme: () => void;
  onOpenSettings: () => void;
  onOpenUsage: () => void;
  onOpenBoard: (id: string) => void;
  boards: BoardInfo[];
  links: BoardLink[];
  sessions: Session[];
  clis: Cli[];
  cliMap: Record<string, Cli>;
  defaultPath: string;
  activeBoardId: string;
  onSelectBoard: (id: string) => void;
  onOpenAm: () => void;
  onOpenBoardSettings: () => void;
  onOpenSession: (sessionId: string) => void;
  onUnreadTotal: (n: number) => void;
  onRefreshTree: () => Promise<unknown>;
  onBoardsChanged: () => void;
  onSignInBoard: (req: Omit<PendingBoardSignIn, 'seq'>) => void;
  pendingOpenDm: PendingOpenDm | null;
  onPendingDmHandled: () => void;
  pendingSignIn: PendingBoardSignIn | null;
  onPendingSignInHandled: () => void;
  pendingAuthorize?: PendingBoardAuthorize | null;
  onPendingAuthorizeHandled?: () => void;
}) {
  const [personalSignedIn, setPersonalSignedIn] = useState(false);
  const [personalErr, setPersonalErr] = useState<string | null>(null);
  const signingInRef = useRef(false);

  const [mountedIds, setMountedIds] = useState<string[]>([]);
  const [unreadMap, setUnreadMap] = useState<Record<string, number>>({});
  const [tabsHidden, setTabsHidden] = useState(false);
  // Tracks frames whose own in-board switch button is currently visible (#app shown).
  // Whenever the active frame is loading, errored, signed out, or older, AM shows a single fallback button.
  const [switchVisibleIds, setSwitchVisibleIds] = useState<Set<string>>(() => new Set());
  // Tracks frames whose signed-in user can authorize a 1-click member agent invite (am:request-agent-invite).
  const [authorizeCapableIds, setAuthorizeCapableIds] = useState<Set<string>>(() => new Set());
  const authorizeCapableRef = useRef<Set<string>>(authorizeCapableIds);
  authorizeCapableRef.current = authorizeCapableIds;
  const pendingAuthRef = useRef<{ boardId: string; nonce: string; openModal: boolean; channelId: number | null } | null>(null);
  const [modalAuthNote, setModalAuthNote] = useState<string | null>(null);
  const [chromeMap, setChromeMap] = useState<Record<string, BoardChrome>>({});

  // Inline "+ Add board" popover anchored from the tab bar's + button (M1).
  const [addBoardOpen, setAddBoardOpen] = useState(false);
  const [usagePopoverOpen, setUsagePopoverOpen] = useState(false);
  const [isPhoneBar, setIsPhoneBar] = useState(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(max-width: 720px)').matches
      : false,
  );
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return undefined;
    const mq = window.matchMedia('(max-width: 720px)');
    const onChange = (e: MediaQueryListEvent) => setIsPhoneBar(e.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);
  const [addName, setAddName] = useState('');
  const [addUrl, setAddUrl] = useState('');
  const [addBusy, setAddBusy] = useState(false);
  const [addErr, setAddErr] = useState<string | null>(null);

  // Centered Add-agent modal opened by Msgboard's own + Agents button (M2 / M4).
  const [agentModal, setAgentModal] = useState<{ boardId: string; channelId: number | null } | null>(null);

  // AM-owned manual-open Reader / Tail preview (M5; rendered strictly on AM's own origin).
  const [previewTarget, setPreviewTarget] = useState<PreviewTarget | null>(null);
  const [previewMode, setPreviewMode] = useState<'reader' | 'tail'>('tail');

  const iframeRefs = useRef<Map<string, HTMLIFrameElement>>(new Map());
  const tabsListRef = useRef<HTMLDivElement | null>(null);
  const helloIdsRef = useRef<Set<string>>(new Set());
  const loadedIdsRef = useRef<Set<string>>(new Set());
  const prevBoardIdsRef = useRef<Set<string>>(new Set());
  const consumedSignInSeqRef = useRef<number>(0);

  // Fresh refs for the window message handler & one-shot sign-in so we never tear down listeners.
  const activeRef = useRef(active); activeRef.current = active;
  const activeBoardIdRef = useRef(activeBoardId); activeBoardIdRef.current = activeBoardId;
  const boardsRef = useRef(boards); boardsRef.current = boards;
  const linksRef = useRef(links); linksRef.current = links;
  const sessionsRef = useRef(sessions); sessionsRef.current = sessions;
  const tabsHiddenRef = useRef(tabsHidden); tabsHiddenRef.current = tabsHidden;
  const unifiedRef = useRef(unified); unifiedRef.current = unified;
  const themeRef = useRef(theme); themeRef.current = theme;
  const pendingDmRef = useRef(pendingOpenDm); pendingDmRef.current = pendingOpenDm;
  const pendingSignInRef = useRef(pendingSignIn); pendingSignInRef.current = pendingSignIn;

  const personalBoard = useMemo(() => boards.find((b) => b.personal) ?? null, [boards]);
  const activeBoard = useMemo(
    () => boards.find((b) => b.id === activeBoardId) ?? boards[0] ?? null,
    [boards, activeBoardId],
  );

  const setFrameSwitchVisible = useCallback((boardId: string, visible: boolean, canAuthorizeInvite?: boolean) => {
    setSwitchVisibleIds((prev) => {
      if (prev.has(boardId) === visible) return prev;
      const next = new Set(prev);
      if (visible) next.add(boardId); else next.delete(boardId);
      return next;
    });
    if (typeof canAuthorizeInvite === 'boolean') {
      setAuthorizeCapableIds((prev) => {
        const allow = visible && canAuthorizeInvite;
        if (prev.has(boardId) === allow) return prev;
        const next = new Set(prev);
        if (allow) next.add(boardId); else next.delete(boardId);
        return next;
      });
    } else if (!visible) {
      setAuthorizeCapableIds((prev) => {
        if (!prev.has(boardId)) return prev;
        const next = new Set(prev);
        next.delete(boardId);
        return next;
      });
    }
  }, []);

  const requestBoardAuthorize = useCallback((boardId: string, opts?: { openModal?: boolean; channelId?: number | null }) => {
    const b = boardsRef.current.find((x) => x.id === boardId);
    if (!b || b.personal) return false;
    const frame = iframeRefs.current.get(b.id);
    const origin = boardOrigin(b);
    if (!frame?.contentWindow || !origin || !helloIdsRef.current.has(b.id)) return false;
    const nonce = (typeof crypto !== 'undefined' && crypto.randomUUID)
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    pendingAuthRef.current = {
      boardId: b.id,
      nonce,
      openModal: !!opts?.openModal,
      channelId: opts?.channelId ?? null,
    };
    setAgentModal(null);
    setModalAuthNote(null);
    frame.contentWindow.postMessage({ type: 'am:request-agent-invite', nonce }, origin);
    return true;
  }, []);

  // L1 browser-only one-shot sign-in: keep iframe `src` permanently clean and
  // navigate once via `contentWindow.location.replace(...)` to the exact same board URL.
  const tryRedeemSignIn = useCallback((board: BoardInfo, frame: HTMLIFrameElement): boolean => {
    const p = pendingSignInRef.current;
    if (!p || p.boardId !== board.id || p.seq === consumedSignInSeqRef.current) return false;
    const expectedUrl = normalizedBoardUrl(board);
    if (board.personal || !expectedUrl || expectedUrl !== p.cleanUrl) {
      consumedSignInSeqRef.current = p.seq;
      onPendingSignInHandled();
      return false;
    }
    const win = frame.contentWindow;
    if (!win) return false;
    consumedSignInSeqRef.current = p.seq;
    onPendingSignInHandled();
    helloIdsRef.current.delete(board.id);
    setFrameSwitchVisible(board.id, false);
    try {
      win.location.replace(boardEmbedUrl(board, p.code));
      return true;
    } catch {
      return false;
    }
  }, [onPendingSignInHandled, setFrameSwitchVisible]);

  // Per-device sign-in for the personal board: reuse a valid browser token, or redeem a fresh one-time link.
  const personalBoardReady = !!(personalBoard && personalBoard.ready);
  const [recovering, setRecovering] = useState(false);
  const recover = async (use: 'bucket' | 'local') => {
    if (use === 'local' && !window.confirm('Keep this copy? The board will show this copy, and the messages only the newer saved copy has will not be on the board (that copy is kept as a file on the Space).')) return;
    setRecovering(true); setPersonalErr(null);
    try { await api.recoverPersonalBoard(use); onBoardsChanged(); }
    catch (e) { setPersonalErr((e as Error).message || 'Could not restart the board'); }
    finally { setRecovering(false); }
  };
  useEffect(() => {
    if (!personalBoardReady || personalSignedIn || signingInRef.current) return;
    signingInRef.current = true;
    let cancelled = false;
    (async () => {
      try {
        let tok: string | null = null;
        try { tok = window.localStorage.getItem('msgboard:token'); } catch { tok = null; }
        if (tok) {
          const check = await globalThis.fetch('/board/v1/me', {
            headers: { 'X-Msgboard-Token': tok },
          }).catch(() => null);
          if (!check || !check.ok) tok = null;
        }
        if (!tok) {
          const res = await api.personalBoardSignIn();
          tok = res.token;
        }
        try {
          window.localStorage.setItem('msgboard:token', tok);
        } catch {}
        if (cancelled) return;
        setPersonalErr(null);
        setPersonalSignedIn(true);
      } catch (e) {
        if (!cancelled) setPersonalErr((e as Error).message || 'Could not sign in to personal board');
      } finally {
        signingInRef.current = false;
      }
    })();
    return () => { cancelled = true; };
  }, [personalBoardReady, personalSignedIn]);

  // When the personal board goes down, forget its sign-in and its frame's own switch:
  // the placeholder shows AM's switch, and the browser signs in again when it returns.
  useEffect(() => {
    if (personalBoardReady || !personalBoard) return;
    setPersonalSignedIn(false);
    setFrameSwitchVisible(personalBoard.id, false);
  }, [personalBoardReady, personalBoard, setFrameSwitchVisible]);

  // Mount active board (once ready) and drop frames for boards that were removed.
  useEffect(() => {
    const valid = new Set(boards.map((b) => b.id));
    setMountedIds((prev) => {
      // A personal board that is no longer ready (stopped, restarting) loses its frame:
      // the old page would cover the placeholder and keep showing the previous data.
      const personalDown = !!personalBoard && !personalBoard.ready;
      let next = prev.filter((id) => valid.has(id) && !(personalDown && id === personalBoard?.id));
      const want = activeBoard;
      if (want && (!want.personal || (want.ready && personalSignedIn)) && !next.includes(want.id)) {
        next = [...next, want.id];
      }
      if (personalBoard && personalBoard.ready && personalSignedIn && !next.includes(personalBoard.id)) {
        next = [...next, personalBoard.id];
      }
      return next.length === prev.length && next.every((v, i) => v === prev[i]) ? prev : next;
    });
    for (const id of [...helloIdsRef.current]) {
      if (!valid.has(id)) helloIdsRef.current.delete(id);
    }
    for (const id of [...loadedIdsRef.current]) {
      if (!valid.has(id)) loadedIdsRef.current.delete(id);
    }
    if (
      pendingSignInRef.current
      && prevBoardIdsRef.current.has(pendingSignInRef.current.boardId)
      && !valid.has(pendingSignInRef.current.boardId)
    ) {
      onPendingSignInHandled();
    }
    prevBoardIdsRef.current = valid;
    setSwitchVisibleIds((prev) => {
      let changed = false;
      const next = new Set<string>();
      for (const id of prev) {
        if (valid.has(id)) next.add(id); else changed = true;
      }
      return changed ? next : prev;
    });
    setAuthorizeCapableIds((prev) => {
      let changed = false;
      const next = new Set<string>();
      for (const id of prev) {
        if (valid.has(id)) next.add(id); else changed = true;
      }
      return changed ? next : prev;
    });
    setUnreadMap((prev) => {
      let changed = false;
      const next: Record<string, number> = {};
      for (const [k, v] of Object.entries(prev)) {
        if (valid.has(k)) next[k] = v; else changed = true;
      }
      return changed ? next : prev;
    });
  }, [boards, activeBoard, personalBoard, personalSignedIn, onPendingSignInHandled]);

  // Redeem pending L1 sign-in immediately if the target frame is already mounted and loaded.
  useEffect(() => {
    if (!pendingSignIn) return;
    const b = boards.find((x) => x.id === pendingSignIn.boardId);
    if (!b) return;
    const frame = iframeRefs.current.get(b.id);
    if (frame && loadedIdsRef.current.has(b.id)) {
      tryRedeemSignIn(b, frame);
    }
  }, [pendingSignIn, boards, mountedIds, tryRedeemSignIn]);

  // Clear preview and agent modal whenever leaving board view or switching boards.
  useEffect(() => {
    setPreviewTarget(null);
    setAgentModal(null);
    setModalAuthNote(null);
  }, [active, activeBoardId]);

  // Flush a 1-click authorize request triggered from Settings -> Boards once the frame is ready.
  useEffect(() => {
    if (!pendingAuthorize || !active) return;
    if (activeBoardId !== pendingAuthorize.boardId) return;
    if (!authorizeCapableIds.has(pendingAuthorize.boardId)) return;
    if (requestBoardAuthorize(pendingAuthorize.boardId, { openModal: false })) {
      onPendingAuthorizeHandled?.();
    }
  }, [pendingAuthorize, active, activeBoardId, authorizeCapableIds, requestBoardAuthorize, onPendingAuthorizeHandled]);

  useEffect(() => {
    if (!active) setAddBoardOpen(false);
  }, [active]);

  // Close terminal preview or Add-board popover on Escape (unless typing inside preview composer).
  useEffect(() => {
    if (!active || (!previewTarget && !addBoardOpen)) return undefined;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (addBoardOpen && !addBusy) { setAddBoardOpen(false); return; }
      const ae = document.activeElement;
      if (ae && ae.closest('.am-term-preview') && (ae.tagName === 'TEXTAREA' || ae.tagName === 'INPUT')) {
        return;
      }
      if (previewTarget) setPreviewTarget(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [active, previewTarget, addBoardOpen, addBusy]);

  // Drop preview if the link was removed (unlinked) or session was deleted.
  useEffect(() => {
    if (!previewTarget) return;
    const stillLinked = links.some(
      (l) => l.boardId === previewTarget.boardId
        && l.principalId === previewTarget.principalId
        && l.sessionId === previewTarget.sessionId,
    );
    const stillExists = sessions.some((s) => s.id === previewTarget.sessionId);
    if (!stillLinked || !stillExists) setPreviewTarget(null);
  }, [previewTarget, links, sessions]);

  // Report aggregate unread count to AM sidebar badge.
  useEffect(() => {
    const total = Object.values(unreadMap).reduce((a, b) => a + b, 0);
    onUnreadTotal(total);
  }, [unreadMap, onUnreadTotal]);

  const sendStateToBoard = useCallback((b: BoardInfo) => {
    const frame = iframeRefs.current.get(b.id);
    const origin = boardOrigin(b);
    if (!frame?.contentWindow || !origin || !helloIdsRef.current.has(b.id)) return;
    const isVisible = activeRef.current && activeBoardIdRef.current === b.id;
    const linkedIds = linksRef.current.filter((l) => l.boardId === b.id).map((l) => l.principalId);
    frame.contentWindow.postMessage({ type: 'msgboard:active', active: isVisible }, origin);
    frame.contentWindow.postMessage({ type: 'msgboard:tabs', hidden: !unifiedRef.current && tabsHiddenRef.current }, origin);
    frame.contentWindow.postMessage({
      type: 'am:host',
      agents: linkedIds,
      label: 'AM',
      agentsModal: true,
      icon: AM_MARK_ICON,
      color: '#0e7c86', // AM's accent; the board accepts exactly #rrggbb
      // Unified top bar: the board hides its brand row, reports its own buttons (am:chrome)
      // and follows AM's light/dark. A board that does not know these fields ignores them.
      chrome: unifiedRef.current,
      scheme: themeRef.current,
    }, origin);
  }, []);

  // Re-sync active/host/tabs state whenever view visibility, active tab, or links change.
  useEffect(() => {
    for (const b of boards) sendStateToBoard(b);
  }, [active, activeBoardId, boards, links, tabsHidden, unified, theme, sendStateToBoard]);

  // Flush pending read-only DM/profile navigation into the target board frame once ready.
  useEffect(() => {
    if (!pendingOpenDm || !active) return;
    const b = boards.find((x) => x.id === pendingOpenDm.boardId);
    if (!b) return;
    const frame = iframeRefs.current.get(b.id);
    const origin = boardOrigin(b);
    if (!frame?.contentWindow || !origin || !helloIdsRef.current.has(b.id)) return;
    frame.contentWindow.postMessage({ type: 'am:open-dm', principalId: pendingOpenDm.principalId }, origin);
    onPendingDmHandled();
  }, [pendingOpenDm, active, boards, onPendingDmHandled]);

  // Single origin-verified postMessage bridge for all mounted board frames.
  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      const d = e.data;
      if (!d || typeof d !== 'object' || typeof d.type !== 'string') return;
      let senderBoard: BoardInfo | null = null;
      for (const b of boardsRef.current) {
        const frame = iframeRefs.current.get(b.id);
        const origin = boardOrigin(b);
        if (frame?.contentWindow && e.source === frame.contentWindow && origin && e.origin === origin) {
          senderBoard = b;
          break;
        }
      }
      if (!senderBoard) return;

      if (d.type === 'msgboard:hello') {
        helloIdsRef.current.add(senderBoard.id);
        sendStateToBoard(senderBoard);
        const pending = pendingDmRef.current;
        if (pending && pending.boardId === senderBoard.id && activeRef.current) {
          const origin = boardOrigin(senderBoard);
          if (origin) {
            (e.source as Window).postMessage({ type: 'am:open-dm', principalId: pending.principalId }, origin);
            onPendingDmHandled();
          }
        }
        return;
      }
      if (d.type === 'am:switch-visible' && typeof d.visible === 'boolean') {
        setFrameSwitchVisible(
          senderBoard.id,
          d.visible,
          typeof d.canAuthorizeInvite === 'boolean' ? d.canAuthorizeInvite : undefined,
        );
        return;
      }
      if (d.type === 'am:chrome') {
        const next: BoardChrome = {
          welcome: d.welcome === true,
          analytics: d.analytics === true,
          settings: d.settings === true,
          view: d.view === 'settings' || d.view === 'analytics' ? d.view : '',
        };
        setChromeMap((prev) => {
          const cur = prev[senderBoard!.id];
          if (cur && cur.welcome === next.welcome && cur.analytics === next.analytics
            && cur.settings === next.settings && cur.view === next.view) return prev;
          return { ...prev, [senderBoard!.id]: next };
        });
        return;
      }
      if (d.type === 'msgboard:unread' && Number.isInteger(d.count) && d.count >= 0) {
        setUnreadMap((prev) => (prev[senderBoard!.id] === d.count ? prev : { ...prev, [senderBoard!.id]: d.count }));
        return;
      }
      if (d.type === 'msgboard:show-tabs') {
        if (activeRef.current && senderBoard.id === activeBoardIdRef.current) setTabsHidden(false);
        return;
      }

      // Navigation, modal, and preview events are accepted ONLY from the currently visible board frame.
      if (!activeRef.current || senderBoard.id !== activeBoardIdRef.current) return;

      if (d.type === 'am:open') {
        setPreviewTarget(null);
        setAgentModal(null);
        setAddBoardOpen(false);
        onOpenAm();
        return;
      }
      if (d.type === 'am:open-agents') {
        const chId = Number.isSafeInteger(d.channelId) && d.channelId > 0 ? d.channelId : null;
        setPreviewTarget(null);
        setAddBoardOpen(false);
        setModalAuthNote(null);
        if (!senderBoard.personal && !senderBoard.hasInvite && authorizeCapableRef.current.has(senderBoard.id)) {
          if (requestBoardAuthorize(senderBoard.id, { openModal: true, channelId: chId })) return;
        }
        setAgentModal({ boardId: senderBoard.id, channelId: chId });
        return;
      }
      if (d.type === 'am:agent-invite' && typeof d.code === 'string' && d.code.trim()) {
        const pending = pendingAuthRef.current;
        if (!pending || pending.boardId !== senderBoard.id || (pending.nonce && d.nonce !== pending.nonce)) return;
        pendingAuthRef.current = null;
        const boardId = senderBoard.id;
        api.setBoardInvite(boardId, d.code.trim())
          .then(() => {
            onBoardsChanged();
            if (pending.openModal) {
              setModalAuthNote(null);
              setAgentModal({ boardId, channelId: pending.channelId });
            }
          })
          .catch((err) => {
            setModalAuthNote((err as Error).message || 'Could not save the board invite.');
            setAgentModal({ boardId, channelId: pending.channelId });
          });
        return;
      }
      if (d.type === 'am:agent-invite-denied') {
        const pending = pendingAuthRef.current;
        if (!pending || pending.boardId !== senderBoard.id || (pending.nonce && d.nonce !== pending.nonce)) return;
        pendingAuthRef.current = null;
        if (d.reason === 'not-allowed') {
          setModalAuthNote('Your account on this board cannot create member agent invites (for example, guest or viewer accounts). Paste a member invite below if you have one.');
          setAgentModal({ boardId: senderBoard.id, channelId: pending.channelId });
        } else if (d.reason === 'signed-out') {
          setModalAuthNote('Sign in to this board first, then click + Agents again.');
          setAgentModal({ boardId: senderBoard.id, channelId: pending.channelId });
        }
        return;
      }
      if (d.type === 'am:open-session' && Number.isInteger(d.principalId)) {
        const link = linksRef.current.find((l) => l.boardId === senderBoard!.id && l.principalId === d.principalId);
        if (link && sessionsRef.current.some((s) => s.id === link.sessionId)) {
          setPreviewTarget(null);
          setAgentModal(null);
          setAddBoardOpen(false);
          onOpenSession(link.sessionId);
        }
        return;
      }
      if (d.type === 'am:preview' && Number.isInteger(d.principalId)) {
        const link = linksRef.current.find((l) => l.boardId === senderBoard!.id && l.principalId === d.principalId);
        if (link && sessionsRef.current.some((s) => s.id === link.sessionId)) {
          setAddBoardOpen(false);
          setPreviewMode('tail'); // the card opens on the terminal view
          setPreviewTarget({
            boardId: senderBoard.id,
            principalId: d.principalId,
            sessionId: link.sessionId,
          });
        }
        return;
      }
      if (d.type === 'am:profile') {
        // Preview is strictly manual-open (via am:preview). am:profile ONLY closes it
        // when the profile panel closes (null) or switches to a different principal.
        if (d.principalId === null) {
          setPreviewTarget(null);
        } else if (Number.isInteger(d.principalId)) {
          setPreviewTarget((cur) => (cur && cur.principalId !== d.principalId ? null : cur));
        }
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [onBoardsChanged, onOpenAm, onOpenSession, onPendingDmHandled, requestBoardAuthorize, sendStateToBoard, setFrameSwitchVisible]);

  const previewSession = useMemo(
    () => (active && previewTarget ? sessions.find((s) => s.id === previewTarget.sessionId) ?? null : null),
    [active, previewTarget, sessions],
  );
  // Explicit user-click helper for guided Team setup: navigate active board to its invites view.
  const openActiveBoardInvites = useCallback(() => {
    if (!activeBoard) return;
    const frame = iframeRefs.current.get(activeBoard.id);
    const origin = boardOrigin(activeBoard);
    setAgentModal(null);
    if (frame?.contentWindow && origin) {
      frame.contentWindow.postMessage({ type: 'am:open-invites' }, origin);
    }
  }, [activeBoard]);

  const submitAddBoard = async (e: React.FormEvent) => {
    e.preventDefault();
    setAddErr(null);
    if (/[?&]invite=/i.test(addName)) {
      setAddErr('Paste the sign-in link in the address field, not the label.');
      return;
    }
    const parsed = parseBoardInput(addUrl);
    if ('error' in parsed) { setAddErr(parsed.error); return; }
    setAddBusy(true);
    try {
      // Strictly strip `?invite=` in the browser: AM's server only ever receives the clean board URL.
      const label = addName.trim() || new URL(parsed.cleanUrl).hostname;
      const added = await api.addBoard(label, parsed.cleanUrl);
      setAddName('');
      setAddUrl('');
      setAddBoardOpen(false);
      onBoardsChanged();
      onSelectBoard(added.id);
      if (parsed.inviteCode) {
        onSignInBoard({ boardId: added.id, cleanUrl: parsed.cleanUrl, code: parsed.inviteCode });
      }
    } catch (e2) {
      setAddErr((e2 as Error).message || 'Could not add board');
    } finally {
      setAddBusy(false);
    }
  };

  // Show AM's fallback switch ONLY when the active board isn't currently showing its own switch
  // (e.g. while loading, errored, signed out on login screen, after sign-out, or on an older board).
  const showFallbackAm = !activeBoard || !switchVisibleIds.has(activeBoard.id);
  const modalBoard = agentModal && activeBoard && agentModal.boardId === activeBoard.id ? activeBoard : null;

  // Unified: the bar sits above both AM and the boards, AM is its first tab, and the
  // buttons on the right belong to whichever view is in front.
  // Only while that board's page is really on screen: a stopped Personal board has no frame,
  // and its last report would leave buttons that press nothing.
  const frameLive = !!activeBoard && mountedIds.includes(activeBoard.id)
    && (!activeBoard.personal || (activeBoard.ready && personalSignedIn));
  const chrome = unified && !amActive && activeBoard && frameLive ? chromeMap[activeBoard.id] : undefined;
  const pressBoardButton = (target: 'welcome' | 'analytics' | 'settings') => {
    if (!activeBoard) return;
    const origin = boardOrigin(activeBoard);
    const frame = iframeRefs.current.get(activeBoard.id);
    if (origin && frame?.contentWindow) frame.contentWindow.postMessage({ type: 'am:chrome-open', target }, origin);
  };
  const showBar = unified ? !settingsOpen && !barHidden : !tabsHidden;
  // The tabs scroll in their own strip. Keep the one in front on screen: when it is chosen,
  // and when the strip narrows because the board's buttons appear on the right.
  const chromeKey = chrome ? `${chrome.welcome}${chrome.analytics}${chrome.settings}` : '';
  useEffect(() => {
    if (!unified || !showBar) return;
    const list = tabsListRef.current;
    if (!list) return;
    const reveal = () => list.querySelector('.board-tab.on')?.scrollIntoView({ inline: 'nearest', block: 'nearest' });
    reveal();
    // A width change alone (a phone turned to portrait, a window made narrower) can hide it too.
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(reveal);
    ro.observe(list);
    return () => ro.disconnect();
  }, [unified, showBar, amActive, activeBoardId, boards.length, chromeKey]);
  const barStyle = `${unified ? ' am-topbar' : ''}`;
  const tabsBar = showBar && (
    <div className={`board-tabs-bar${barStyle}`} role="tablist" aria-label={unified ? 'Agent Manager and boards' : 'Boards'}>
      {unified ? (
        <button
          type="button"
          role="tab"
          aria-selected={amActive}
          className={`board-tab board-tab-am${amActive ? ' on' : ''}`}
          onClick={() => { setAddBoardOpen(false); onOpenAm(); }}
          title="Agent Manager"
          aria-label="Agent Manager"
        >
          <AmMark className="board-tab-ico" />
        </button>
      ) : showFallbackAm && (
        <button
          type="button"
          className="board-tab board-tab-am"
          onClick={onOpenAm}
          title="Switch to Agent Manager"
        >
          <AmMark className="board-tab-ico" />
          <span>AM</span>
        </button>
      )}
      <div className="board-tabs-list" ref={tabsListRef}>
        {boards.map((b) => {
          const count = unreadMap[b.id] || 0;
          const isOn = activeBoard?.id === b.id && !(unified && amActive);
          return (
            <button
              key={b.id}
              type="button"
              role="tab"
              aria-selected={isOn}
              className={`board-tab${isOn ? ' on' : ''}`}
              onClick={() => { setAddBoardOpen(false); if (unified) onOpenBoard(b.id); else onSelectBoard(b.id); }}
              title={b.personal ? 'Personal board (embedded in this Space)' : b.url}
            >
              <span>{b.name}</span>
              {count > 0 && <span className="board-tab-badge">{count > 99 ? '99+' : count}</span>}
            </button>
          );
        })}
        <button
          type="button"
          className={`board-tab board-tab-add${addBoardOpen ? ' on' : ''}`}
          onClick={() => {
            setAddErr(null);
            // The add-board form lives in the board view; from AM, go there first.
            if (unified && amActive && activeBoard) { onOpenBoard(activeBoard.id); setAddBoardOpen(true); }
            else setAddBoardOpen((v) => !v);
          }}
          title="Add a board"
          aria-label="Add a board"
          aria-expanded={addBoardOpen}
        >
          <PlusGlyph className="board-tab-ico" />
        </button>
      </div>
      {unified && !isPhoneBar && (
        <TopBarUsageBoundary>
          <Suspense fallback={null}>
            <TopBarUsage onOpenUsage={onOpenUsage} onPopoverOpenChange={setUsagePopoverOpen} />
          </Suspense>
        </TopBarUsageBoundary>
      )}
      {unified && (
        <div className="board-tabs-right">
          {chrome?.welcome && (
            <button type="button" className="board-tab board-tab-action" onClick={() => pressBoardButton('welcome')} title="Welcome guide" aria-label="Welcome guide">
              <InfoGlyph className="board-tab-ico" />
            </button>
          )}
          {chrome?.analytics && (
            <button type="button" className={`board-tab board-tab-action${chrome.view === 'analytics' ? ' on' : ''}`} onClick={() => pressBoardButton('analytics')} title="Analytics" aria-label="Analytics">
              <BarsGlyph className="board-tab-ico" />
            </button>
          )}
          {chrome?.settings ? (
            <button type="button" className={`board-tab board-tab-action${chrome.view === 'settings' ? ' on' : ''}`} onClick={() => pressBoardButton('settings')} title="Board settings" aria-label="Board settings">
              <SlidersGlyph className="board-tab-ico" />
            </button>
          ) : amActive && (
            <button type="button" className="board-tab board-tab-action" onClick={onOpenSettings} title="Settings" aria-label="Settings">
              <SlidersGlyph className="board-tab-ico" />
            </button>
          )}
          <button type="button" className="board-tab board-tab-action" onClick={onToggleTheme} title="Toggle light / dark" aria-label="Toggle light / dark">
            {theme === 'dark' ? <MoonGlyph className="board-tab-ico" /> : <SunGlyph className="board-tab-ico" />}
          </button>
        </div>
      )}
    </div>
  );

  return (
    <>
    {unified && tabsBar}
    <div className={`board-shell${active ? '' : ' board-hidden'}${unified ? ' under-topbar' : ''}`} aria-hidden={!active}>
      {!unified && tabsBar}

      <div className="board-stage">
        {addBoardOpen && (
          <div className="am-popover-backdrop" onClick={() => { if (!addBusy) setAddBoardOpen(false); }}>
            <form
              className="am-add-board-popover"
              role="dialog"
              aria-label="Add external board"
              onClick={(e) => e.stopPropagation()}
              onSubmit={submitAddBoard}
            >
              <div className="am-add-board-head">
                <strong>Add a board</strong>
                <button
                  type="button"
                  className="am-term-preview-close"
                  aria-label="Close"
                  disabled={addBusy}
                  onClick={() => setAddBoardOpen(false)}
                >
                  <CloseGlyph />
                </button>
              </div>
              <div className="s-help">
                Paste a board URL, or a <em>Sign in on another device</em> link (<code>?invite=…</code> stays in this browser) to sign in right away. On that board, find it in <strong>Settings → Personal</strong> (or click your name in the bottom left).
              </div>
              <input
                type="text"
                placeholder="Label (optional, e.g. Team)"
                value={addName}
                onChange={(e) => setAddName(e.target.value)}
                maxLength={40}
              />
              <input
                type="url"
                autoFocus
                placeholder="https://… or https://…/?invite=…"
                value={addUrl}
                onChange={(e) => setAddUrl(e.target.value)}
                required
              />
              {boardInputKeyStatus(addUrl) === 'no-key' && (
                <div className="board-key-warn" role="status">
                  No <code>?invite=</code> sign-in key in this link — you&apos;ll need to sign in on the board tab after adding it, or paste a <em>Sign in on another device</em> link to sign in right away.
                </div>
              )}
              {addErr && <div className="board-err" role="alert">{addErr}</div>}
              <div className="am-add-board-foot">
                <button
                  type="button"
                  className="am-drawer-link-btn"
                  onClick={() => { setAddBoardOpen(false); onOpenBoardSettings(); }}
                >
                  Board settings →
                </button>
                <button type="submit" className="btn-primary" disabled={addBusy}>
                  {addBusy ? 'Adding…' : 'Add board'}
                </button>
              </div>
            </form>
          </div>
        )}

        {activeBoard?.personal && (!activeBoard.ready || !personalSignedIn) && (
          <div className="board-placeholder">
            {activeBoard.error === 'replica-diverged' ? (
              <div className="board-diverged" role="alert">
                <p><strong>Your personal board stopped to protect your messages.</strong></p>
                <p>
                  While this board could not save, another copy of it saved newer messages to this
                  Space&apos;s storage. Saving now would overwrite them, so it waits for you to choose.
                  Nothing is lost either way: the copy you don&apos;t pick is kept as a file in this Space&apos;s storage.
                </p>
                <div className="board-diverged-actions">
                  <button type="button" className="btn-primary" disabled={recovering} onClick={() => recover('bucket')}>
                    Use the saved copy (recommended)
                  </button>
                  <button type="button" className="btn-ghost" disabled={recovering} onClick={() => recover('local')}>
                    Keep this copy
                  </button>
                </div>
                {personalErr && <p className="board-err">{personalErr}</p>}
              </div>
            ) : personalErr ? (
              <>
                <p>{personalErr}</p>
                <button type="button" className="btn-ghost" onClick={() => { setPersonalErr(null); onBoardsChanged(); }}>
                  Retry
                </button>
              </>
            ) : (
              <p>Starting personal msgboard…</p>
            )}
          </div>
        )}
        {boards.filter((b) => mountedIds.includes(b.id)).map((b) => {
          const isShown = activeBoard?.id === b.id;
          return (
            <iframe
              key={b.id}
              ref={(el) => {
                if (el) iframeRefs.current.set(b.id, el);
                else iframeRefs.current.delete(b.id);
              }}
              className={`board-frame${isShown ? '' : ' hidden'}${addBoardOpen || modalBoard || usagePopoverOpen ? ' covered' : ''}`}
              src={boardEmbedUrl(b)}
              title={b.name}
              allow="clipboard-write"
              onLoad={(ev) => {
                loadedIdsRef.current.add(b.id);
                // If a one-time browser-only sign-in link is queued for this board, navigate once now.
                if (tryRedeemSignIn(b, ev.currentTarget)) return;
                // Re-handshake on every load so external board reloads during sign-in recover cleanly.
                helloIdsRef.current.delete(b.id);
                setFrameSwitchVisible(b.id, false);
                // A new document reports its own buttons again, or never does (an older board).
                setChromeMap((prev) => { if (!(b.id in prev)) return prev; const n = { ...prev }; delete n[b.id]; return n; });
                const origin = boardOrigin(b);
                if (origin) ev.currentTarget.contentWindow?.postMessage({ type: 'msgboard:ping' }, origin);
              }}
            />
          );
        })}

        {modalBoard && agentModal && (
          <BoardAgentModal
            key={modalBoard.id}
            activeBoard={modalBoard}
            boards={boards}
            links={links}
            sessions={sessions}
            clis={clis}
            cliMap={cliMap}
            defaultPath={defaultPath}
            channelId={agentModal.channelId}
            canAuthorize={authorizeCapableIds.has(modalBoard.id)}
            onAuthorizeBoard={() => requestBoardAuthorize(modalBoard.id, { openModal: true, channelId: agentModal.channelId })}
            authNote={modalAuthNote}
            onClose={() => { setAgentModal(null); setModalAuthNote(null); }}
            onOpenSession={onOpenSession}
            onOpenBoardInvites={openActiveBoardInvites}
            onRefreshTree={onRefreshTree}
            onBoardsChanged={onBoardsChanged}
          />
        )}

        {previewSession && (() => {
          const previewRemote = isRemote(previewSession.cli);
          return (
          <div className="am-term-preview" role="region" aria-label={`Terminal for ${previewSession.name}`}>
            <div className="am-term-preview-head">
              <StateLogo
                cli={previewSession.cli}
                state={previewSession.state}
                size={15}
                tint={cliMap[previewSession.cli]?.color}
              />
              <span className="am-term-preview-name">{previewSession.name}</span>
              <span className="am-term-preview-state">
                {previewRemote ? REMOTE_STATE_LABEL[previewSession.state] : STATE_LABEL[previewSession.state]}
              </span>
              {!previewRemote && (
                <div className="am-preview-seg" role="tablist" aria-label="Preview mode">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={previewMode === 'tail'}
                    className={previewMode === 'tail' ? 'on' : ''}
                    onClick={() => setPreviewMode('tail')}
                  >
                    Terminal
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={previewMode === 'reader'}
                    className={previewMode === 'reader' ? 'on' : ''}
                    onClick={() => setPreviewMode('reader')}
                  >
                    Reader
                  </button>
                </div>
              )}
              <button
                type="button"
                className="am-term-preview-open"
                onClick={() => { const sid = previewSession.id; setPreviewTarget(null); onOpenSession(sid); }}
              >
                Open in AM ↗
              </button>
              <button
                type="button"
                className="am-term-preview-close"
                aria-label="Close preview"
                onClick={() => setPreviewTarget(null)}
              >
                <CloseGlyph />
              </button>
            </div>
            {previewRemote ? (
              <div className="am-term-preview-live">
                <WatchRemoteLog key={previewSession.id} session={previewSession} />
              </div>
            ) : previewMode === 'reader' ? (
              <div
                className="am-term-preview-reader"
                style={{ '--cx-base': '12px' } as CSSProperties}
              >
                <ConversationView
                  key={previewSession.id}
                  session={previewSession}
                  paused={false}
                  isMobile={false}
                  readOnly
                />
              </div>
            ) : (
              <div className="am-term-preview-live">
                <WatchTerminal key={previewSession.id} sessionId={previewSession.id} />
              </div>
            )}
          </div>
          );
        })()}
      </div>
    </div>
    </>
  );
}
