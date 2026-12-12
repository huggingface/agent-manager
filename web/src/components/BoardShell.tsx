import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as api from '../api';
import { boardEmbedUrl, boardOrigin, normalizedBoardUrl, type PendingBoardSignIn } from '../lib/boardLink';
import type { BoardInfo, BoardLink, Cli, Session } from '../types';
import { STATE_LABEL } from '../types';
import BoardAgentDrawer from './BoardAgentDrawer';
import StateLogo from './StateLogo';
import { CloseGlyph, PlusGlyph, TerminalGlyph } from './icons';

// Strip ANSI escape sequences so raw terminal tail reads cleanly in the preview card.
const ANSI_RE = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;
function cleanTail(raw: string, maxLines = 12): string {
  const lines = raw.replace(ANSI_RE, '').replace(/\r/g, '').split('\n');
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  return lines.slice(-maxLines).join('\n');
}

export interface PendingOpenDm {
  boardId: string;
  principalId: number;
  seq: number;
}

export default function BoardShell({
  active,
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
  pendingOpenDm,
  onPendingDmHandled,
  pendingSignIn,
  onPendingSignInHandled,
}: {
  active: boolean;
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
  pendingOpenDm: PendingOpenDm | null;
  onPendingDmHandled: () => void;
  pendingSignIn: PendingBoardSignIn | null;
  onPendingSignInHandled: () => void;
}) {
  const [personalSignedIn, setPersonalSignedIn] = useState(false);
  const [personalErr, setPersonalErr] = useState<string | null>(null);
  const signingInRef = useRef(false);

  const [mountedIds, setMountedIds] = useState<string[]>([]);
  const [unreadMap, setUnreadMap] = useState<Record<string, number>>({});
  const [tabsHidden, setTabsHidden] = useState(false);
  // Tracks frames whose own in-board >_ switch button is currently visible (#app shown).
  // Whenever the active frame is loading, errored, signed out, or older, AM shows a single fallback button.
  const [switchVisibleIds, setSwitchVisibleIds] = useState<Set<string>>(() => new Set());

  // AM-owned + Agent drawer over the board stage (V1: zero Msgboard changes).
  const [drawerOpen, setDrawerOpen] = useState(false);

  // AM-owned terminal preview (rendered strictly on AM's own origin; terminal text never leaves AM).
  const [previewSessionId, setPreviewSessionId] = useState<string | null>(null);
  const [previewTail, setPreviewTail] = useState<string>('');
  const [previewNote, setPreviewNote] = useState<string | null>(null);

  const iframeRefs = useRef<Map<string, HTMLIFrameElement>>(new Map());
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
  const pendingDmRef = useRef(pendingOpenDm); pendingDmRef.current = pendingOpenDm;
  const pendingSignInRef = useRef(pendingSignIn); pendingSignInRef.current = pendingSignIn;

  const personalBoard = useMemo(() => boards.find((b) => b.personal) ?? null, [boards]);
  const activeBoard = useMemo(
    () => boards.find((b) => b.id === activeBoardId) ?? boards[0] ?? null,
    [boards, activeBoardId],
  );

  const setFrameSwitchVisible = useCallback((boardId: string, visible: boolean) => {
    setSwitchVisibleIds((prev) => {
      if (prev.has(boardId) === visible) return prev;
      const next = new Set(prev);
      if (visible) next.add(boardId); else next.delete(boardId);
      return next;
    });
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
  useEffect(() => {
    if (!personalBoard || !personalBoard.ready || personalSignedIn || signingInRef.current) return;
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
  }, [personalBoard, personalSignedIn]);

  // Mount active board (once ready) and drop frames for boards that were removed.
  useEffect(() => {
    const valid = new Set(boards.map((b) => b.id));
    setMountedIds((prev) => {
      let next = prev.filter((id) => valid.has(id));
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

  // Clear terminal preview whenever leaving board view or switching boards.
  useEffect(() => {
    setPreviewSessionId(null);
  }, [active, activeBoardId]);

  // Close the + Agent drawer when leaving board view.
  useEffect(() => {
    if (!active) setDrawerOpen(false);
  }, [active]);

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
    frame.contentWindow.postMessage({ type: 'msgboard:tabs', hidden: tabsHiddenRef.current }, origin);
    frame.contentWindow.postMessage({
      type: 'am:host',
      agents: linkedIds,
      label: 'AM',
    }, origin);
  }, []);

  // Re-sync active/host/tabs state whenever view visibility, active tab, or links change.
  useEffect(() => {
    for (const b of boards) sendStateToBoard(b);
  }, [active, activeBoardId, boards, links, tabsHidden, sendStateToBoard]);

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
        setFrameSwitchVisible(senderBoard.id, d.visible);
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

      // Navigation and preview events are accepted ONLY from the currently visible board frame.
      if (!activeRef.current || senderBoard.id !== activeBoardIdRef.current) return;

      if (d.type === 'am:open') {
        setPreviewSessionId(null);
        setDrawerOpen(false);
        onOpenAm();
        return;
      }
      if (d.type === 'am:open-session' && Number.isInteger(d.principalId)) {
        const link = linksRef.current.find((l) => l.boardId === senderBoard!.id && l.principalId === d.principalId);
        if (link && sessionsRef.current.some((s) => s.id === link.sessionId)) {
          setPreviewSessionId(null);
          setDrawerOpen(false);
          onOpenSession(link.sessionId);
        }
        return;
      }
      if (d.type === 'am:profile') {
        if (d.principalId === null) { setPreviewSessionId(null); return; }
        if (Number.isInteger(d.principalId)) {
          const link = linksRef.current.find((l) => l.boardId === senderBoard!.id && l.principalId === d.principalId);
          setPreviewSessionId(link && sessionsRef.current.some((s) => s.id === link.sessionId) ? link.sessionId : null);
        }
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [onOpenAm, onOpenSession, onPendingDmHandled, sendStateToBoard, setFrameSwitchVisible]);

  // Poll live terminal tail directly from AM while a linked agent's preview card is open.
  const previewSession = useMemo(
    () => (active && previewSessionId ? sessions.find((s) => s.id === previewSessionId) ?? null : null),
    [active, previewSessionId, sessions],
  );
  useEffect(() => {
    if (!previewSession) { setPreviewTail(''); setPreviewNote(null); return; }
    let cancelled = false;
    const load = () => {
      api.getAgentTail(previewSession.id, 18).then((res) => {
        if (cancelled) return;
        setPreviewTail(cleanTail(res.text || '', 10));
        setPreviewNote(res.note || null);
      }).catch(() => {});
    };
    load();
    const timer = window.setInterval(load, 2000);
    return () => { cancelled = true; window.clearInterval(timer); };
  }, [previewSession]);

  // Show AM's fallback switch ONLY when the active board isn't currently showing its own >_ switch
  // (e.g. while loading, errored, signed out on login screen, after sign-out, or on an older board).
  const showFallbackAm = !activeBoard || !switchVisibleIds.has(activeBoard.id);

  return (
    <div className={`board-shell${active ? '' : ' board-hidden'}`} aria-hidden={!active}>
      {!tabsHidden && (
        <div className="board-tabs-bar" role="tablist" aria-label="Boards">
          {showFallbackAm && (
            <button
              type="button"
              className="board-tab board-tab-am"
              onClick={onOpenAm}
              title="Switch to Agent Manager"
            >
              <TerminalGlyph className="board-tab-ico" />
              <span>AM</span>
            </button>
          )}
          <div className="board-tabs-list">
            {boards.map((b) => {
              const count = unreadMap[b.id] || 0;
              const isOn = activeBoard?.id === b.id;
              return (
                <button
                  key={b.id}
                  type="button"
                  role="tab"
                  aria-selected={isOn}
                  className={`board-tab${isOn ? ' on' : ''}`}
                  onClick={() => onSelectBoard(b.id)}
                  title={b.personal ? 'Personal board (embedded in this Space)' : b.url}
                >
                  <span>{b.name}</span>
                  {count > 0 && <span className="board-tab-badge">{count > 99 ? '99+' : count}</span>}
                </button>
              );
            })}
            <button
              type="button"
              className="board-tab board-tab-add"
              onClick={onOpenBoardSettings}
              title="Manage boards and linked agents in Settings"
              aria-label="Manage boards in Settings"
            >
              <PlusGlyph className="board-tab-ico" />
            </button>
          </div>
          {activeBoard && (
            <div className="board-tabs-right">
              <button
                type="button"
                className={`board-tab board-tab-action${drawerOpen ? ' on' : ''}`}
                onClick={() => { setPreviewSessionId(null); setDrawerOpen((v) => !v); }}
                title={`Create or link AM agents on ${activeBoard.name}`}
                aria-expanded={drawerOpen}
              >
                <PlusGlyph className="board-tab-ico" />
                <span>Agent</span>
              </button>
            </div>
          )}
        </div>
      )}

      <div className="board-stage">
        {activeBoard?.personal && (!activeBoard.ready || !personalSignedIn) && (
          <div className="board-placeholder">
            {personalErr ? (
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
              className={`board-frame${isShown ? '' : ' hidden'}`}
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
                const origin = boardOrigin(b);
                if (origin) ev.currentTarget.contentWindow?.postMessage({ type: 'msgboard:ping' }, origin);
              }}
            />
          );
        })}

        {drawerOpen && activeBoard && (
          <BoardAgentDrawer
            key={activeBoard.id}
            activeBoard={activeBoard}
            boards={boards}
            links={links}
            sessions={sessions}
            clis={clis}
            cliMap={cliMap}
            defaultPath={defaultPath}
            onClose={() => setDrawerOpen(false)}
            onOpenSession={onOpenSession}
            onOpenBoardSettings={onOpenBoardSettings}
            onRefreshTree={onRefreshTree}
            onBoardsChanged={onBoardsChanged}
          />
        )}

        {previewSession && (
          <div className="am-term-preview" role="region" aria-label={`Terminal preview for ${previewSession.name}`}>
            <div className="am-term-preview-head">
              <StateLogo
                cli={previewSession.cli}
                state={previewSession.state}
                size={15}
                tint={cliMap[previewSession.cli]?.color}
              />
              <span className="am-term-preview-name">{previewSession.name}</span>
              <span className="am-term-preview-state">{STATE_LABEL[previewSession.state]}</span>
              <button
                type="button"
                className="am-term-preview-open"
                onClick={() => { const sid = previewSession.id; setPreviewSessionId(null); onOpenSession(sid); }}
              >
                Open in AM ↗
              </button>
              <button
                type="button"
                className="am-term-preview-close"
                aria-label="Close terminal preview"
                onClick={() => setPreviewSessionId(null)}
              >
                <CloseGlyph />
              </button>
            </div>
            <pre
              className="am-term-preview-body mono"
              onClick={() => { const sid = previewSession.id; setPreviewSessionId(null); onOpenSession(sid); }}
              title="Click to open live terminal in Agent Manager"
            >
              {previewTail || (previewNote ? `(${previewNote})` : '(no terminal output yet)')}
            </pre>
          </div>
        )}
      </div>
    </div>
  );
}
