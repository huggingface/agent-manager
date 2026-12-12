import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as api from '../api';
import type { BoardInfo, BoardLink, Cli, Session } from '../types';
import { STATE_LABEL, isPassive, isRemote } from '../types';
import StateLogo from './StateLogo';
import { CloseGlyph, PlusGlyph, TerminalGlyph } from './icons';

// Strip ANSI escape sequences so raw terminal tail reads cleanly in the preview card.
const ANSI_RE = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;
function cleanTail(raw: string, maxLines = 12): string {
  const lines = raw.replace(ANSI_RE, '').replace(/\r/g, '').split('\n');
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  return lines.slice(-maxLines).join('\n');
}

function boardOrigin(b: BoardInfo): string | null {
  if (b.personal) return window.location.origin;
  try { return new URL(b.url).origin; } catch { return null; }
}

function boardEmbedSrc(b: BoardInfo): string {
  const embed = encodeURIComponent(window.location.origin);
  if (b.personal) return `/board/embed?embed=${embed}`;
  return `${b.url.replace(/\/+$/, '')}/embed?embed=${embed}`;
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
  cliMap,
  workingCount,
  activeBoardId,
  onSelectBoard,
  onOpenAm,
  onOpenSession,
  onUnreadTotal,
  onBoardsChanged,
  pendingOpenDm,
  onPendingDmHandled,
}: {
  active: boolean;
  boards: BoardInfo[];
  links: BoardLink[];
  sessions: Session[];
  cliMap: Record<string, Cli>;
  workingCount: number;
  activeBoardId: string;
  onSelectBoard: (id: string) => void;
  onOpenAm: () => void;
  onOpenSession: (sessionId: string) => void;
  onUnreadTotal: (n: number) => void;
  onBoardsChanged: () => void;
  pendingOpenDm: PendingOpenDm | null;
  onPendingDmHandled: () => void;
}) {
  const [personalSignedIn, setPersonalSignedIn] = useState(false);
  const [personalErr, setPersonalErr] = useState<string | null>(null);
  const signingInRef = useRef(false);

  const [mountedIds, setMountedIds] = useState<string[]>([]);
  const [unreadMap, setUnreadMap] = useState<Record<string, number>>({});
  const [tabsHidden, setTabsHidden] = useState(false);

  // AM-owned terminal preview (rendered strictly on AM's own origin; terminal text never leaves AM).
  const [previewSessionId, setPreviewSessionId] = useState<string | null>(null);
  const [previewTail, setPreviewTail] = useState<string>('');
  const [previewNote, setPreviewNote] = useState<string | null>(null);

  // Small modals for adding an external board or linking sessions.
  const [addOpen, setAddOpen] = useState(false);
  const [addName, setAddName] = useState('');
  const [addUrl, setAddUrl] = useState('');
  const [addErr, setAddErr] = useState<string | null>(null);
  const [addBusy, setAddBusy] = useState(false);

  const [linksOpen, setLinksOpen] = useState(false);
  const [linkInvite, setLinkInvite] = useState<Record<string, string>>({});
  const [linkBusy, setLinkBusy] = useState<string | null>(null);
  const [linkErr, setLinkErr] = useState<string | null>(null);

  const iframeRefs = useRef<Map<string, HTMLIFrameElement>>(new Map());
  const helloIdsRef = useRef<Set<string>>(new Set());

  // Fresh refs for the window message handler so we never tear down the listener.
  const activeRef = useRef(active); activeRef.current = active;
  const activeBoardIdRef = useRef(activeBoardId); activeBoardIdRef.current = activeBoardId;
  const boardsRef = useRef(boards); boardsRef.current = boards;
  const linksRef = useRef(links); linksRef.current = links;
  const sessionsRef = useRef(sessions); sessionsRef.current = sessions;
  const workingCountRef = useRef(workingCount); workingCountRef.current = workingCount;
  const tabsHiddenRef = useRef(tabsHidden); tabsHiddenRef.current = tabsHidden;
  const pendingDmRef = useRef(pendingOpenDm); pendingDmRef.current = pendingOpenDm;

  const personalBoard = useMemo(() => boards.find((b) => b.personal) ?? null, [boards]);
  const activeBoard = useMemo(
    () => boards.find((b) => b.id === activeBoardId) ?? boards[0] ?? null,
    [boards, activeBoardId],
  );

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
    setUnreadMap((prev) => {
      let changed = false;
      const next: Record<string, number> = {};
      for (const [k, v] of Object.entries(prev)) {
        if (valid.has(k)) next[k] = v; else changed = true;
      }
      return changed ? next : prev;
    });
  }, [boards, activeBoard, personalBoard, personalSignedIn]);

  // Clear terminal preview whenever leaving board view or switching boards.
  useEffect(() => {
    setPreviewSessionId(null);
  }, [active, activeBoardId]);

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
    // Only send workingCount to the personal board so zero AM busyness leaves for external boards.
    frame.contentWindow.postMessage({
      type: 'am:host',
      agents: linkedIds,
      workingCount: b.personal ? workingCountRef.current : 0,
      label: 'AM',
    }, origin);
  }, []);

  // Re-sync active/host/tabs state whenever view visibility, active tab, links, or workingCount changes.
  useEffect(() => {
    for (const b of boards) sendStateToBoard(b);
  }, [active, activeBoardId, boards, links, workingCount, tabsHidden, sendStateToBoard]);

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
        onOpenAm();
        return;
      }
      if (d.type === 'am:open-session' && Number.isInteger(d.principalId)) {
        const link = linksRef.current.find((l) => l.boardId === senderBoard!.id && l.principalId === d.principalId);
        if (link && sessionsRef.current.some((s) => s.id === link.sessionId)) {
          setPreviewSessionId(null);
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
  }, [onOpenAm, onOpenSession, onPendingDmHandled, sendStateToBoard]);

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

  const promptableSessions = useMemo(
    () => sessions.filter((s) => !isPassive(s.cli) && s.cli !== 'shell' && !isRemote(s.cli) && !s.archivedAt),
    [sessions],
  );
  const activeBoardLinks = useMemo(
    () => (activeBoard ? links.filter((l) => l.boardId === activeBoard.id) : []),
    [links, activeBoard],
  );

  const submitAddBoard = async (e: React.FormEvent) => {
    e.preventDefault();
    setAddErr(null);
    setAddBusy(true);
    try {
      const created = await api.addBoard(addName.trim(), addUrl.trim());
      setAddName(''); setAddUrl(''); setAddOpen(false);
      onBoardsChanged();
      onSelectBoard(created.id);
    } catch (err) {
      setAddErr((err as Error).message || 'Could not add board');
    } finally {
      setAddBusy(false);
    }
  };

  const handleLink = async (sessionId: string) => {
    if (!activeBoard) return;
    setLinkErr(null); setLinkBusy(sessionId);
    try {
      const code = (linkInvite[sessionId] || '').trim();
      await api.linkBoardSession(activeBoard.id, sessionId, activeBoard.personal ? undefined : { inviteCode: code });
      setLinkInvite((prev) => ({ ...prev, [sessionId]: '' }));
      onBoardsChanged();
    } catch (err) {
      setLinkErr((err as Error).message || 'Could not link agent');
    } finally {
      setLinkBusy(null);
    }
  };

  const handleUnlink = async (sessionId: string) => {
    if (!activeBoard) return;
    setLinkErr(null); setLinkBusy(sessionId);
    try {
      await api.unlinkBoardSession(activeBoard.id, sessionId);
      onBoardsChanged();
    } catch (err) {
      setLinkErr((err as Error).message || 'Could not unlink agent');
    } finally {
      setLinkBusy(null);
    }
  };

  const handleRemoveBoard = async (b: BoardInfo) => {
    if (b.personal) return;
    try {
      await api.deleteBoard(b.id);
      if (activeBoardId === b.id && personalBoard) onSelectBoard(personalBoard.id);
      onBoardsChanged();
    } catch {}
  };

  return (
    <div className={`board-shell${active ? '' : ' board-hidden'}`} aria-hidden={!active}>
      {!tabsHidden && (
        <div className="board-tabs-bar" role="tablist" aria-label="Boards">
          <button
            type="button"
            className="board-tab board-tab-am"
            onClick={onOpenAm}
            title="Switch to Agent Manager"
          >
            <TerminalGlyph className="board-tab-ico" />
            <span>AM</span>
          </button>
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
              onClick={() => { setAddErr(null); setAddOpen(true); }}
              title="Add external msgboard"
              aria-label="Add external msgboard"
            >
              <PlusGlyph className="board-tab-ico" />
            </button>
          </div>
          <div className="board-tabs-right">
            {activeBoard && (
              <button
                type="button"
                className="board-tab board-tab-action"
                onClick={() => { setLinkErr(null); setLinksOpen(true); }}
                title={`Connect AM agents to ${activeBoard.name}`}
              >
                <span>Agents ({activeBoardLinks.length})</span>
              </button>
            )}
            {activeBoard && !activeBoard.personal && (
              <button
                type="button"
                className="board-tab board-tab-action"
                onClick={() => handleRemoveBoard(activeBoard)}
                title={`Remove ${activeBoard.name}`}
                aria-label={`Remove ${activeBoard.name}`}
              >
                <CloseGlyph className="board-tab-ico" />
              </button>
            )}
          </div>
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
              src={boardEmbedSrc(b)}
              title={b.name}
              allow="clipboard-write"
              onLoad={(ev) => {
                // Re-handshake on every load so external board reloads during sign-in recover cleanly.
                helloIdsRef.current.delete(b.id);
                const origin = boardOrigin(b);
                if (origin) ev.currentTarget.contentWindow?.postMessage({ type: 'msgboard:ping' }, origin);
              }}
            />
          );
        })}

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

      {addOpen && (
        <div className="welcome-backdrop" onClick={() => setAddOpen(false)}>
          <div className="welcome-card board-modal" role="dialog" aria-modal="true" onClick={(e) => e.stopPropagation()}>
            <div className="welcome-head">
              <h2 style={{ margin: 0, fontSize: 16 }}>Add external msgboard</h2>
            </div>
            <form onSubmit={submitAddBoard} className="board-form">
              <label>
                <span>Label</span>
                <input
                  value={addName}
                  onChange={(e) => setAddName(e.target.value)}
                  placeholder="Team"
                  maxLength={60}
                  required
                />
              </label>
              <label>
                <span>Board URL (https://…)</span>
                <input
                  type="url"
                  value={addUrl}
                  onChange={(e) => setAddUrl(e.target.value)}
                  placeholder="https://example-msgboard.hf.space"
                  required
                />
              </label>
              {addErr && <div className="board-err">{addErr}</div>}
              <div className="share-actions">
                <button type="button" className="btn-ghost" onClick={() => setAddOpen(false)}>Cancel</button>
                <button type="submit" className="btn-primary" disabled={addBusy}>
                  {addBusy ? 'Adding…' : 'Add board'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {linksOpen && activeBoard && (
        <div className="welcome-backdrop" onClick={() => setLinksOpen(false)}>
          <div className="welcome-card board-modal" role="dialog" aria-modal="true" onClick={(e) => e.stopPropagation()}>
            <div className="welcome-head">
              <h2 style={{ margin: 0, fontSize: 16 }}>Agents on {activeBoard.name}</h2>
            </div>
            <p className="share-sub" style={{ marginTop: 4 }}>
              {activeBoard.personal
                ? 'Link any local agent session in one click. Mentions and DMs wake it through the built-in relay.'
                : 'Paste an agent invite code from this external board to connect an AM session via the built-in relay.'}
            </p>
            {linkErr && <div className="board-err">{linkErr}</div>}
            <div className="board-links-list">
              {promptableSessions.length === 0 ? (
                <p className="share-sub">No active agent sessions yet. Create one in Agent Manager first.</p>
              ) : promptableSessions.map((s) => {
                const existing = activeBoardLinks.find((l) => l.sessionId === s.id);
                return (
                  <div key={s.id} className="board-link-row">
                    <StateLogo cli={s.cli} state={s.state} size={15} tint={cliMap[s.cli]?.color} />
                    <span className="board-link-name">{s.name}</span>
                    {existing ? (
                      <>
                        <span className="board-link-handle mono">
                          @{existing.name}
                          {!activeBoard.personal && existing.owner ? ` · owned by @${existing.owner}` : ''}
                        </span>
                        <button
                          type="button"
                          className="btn-ghost"
                          disabled={linkBusy === s.id}
                          onClick={() => handleUnlink(s.id)}
                        >
                          Unlink
                        </button>
                      </>
                    ) : activeBoard.personal ? (
                      <button
                        type="button"
                        className="btn-primary"
                        disabled={linkBusy === s.id || !activeBoard.ready}
                        onClick={() => handleLink(s.id)}
                      >
                        {linkBusy === s.id ? 'Linking…' : 'Link'}
                      </button>
                    ) : (
                      <div className="board-link-ext">
                        <input
                          value={linkInvite[s.id] || ''}
                          onChange={(e) => setLinkInvite((prev) => ({ ...prev, [s.id]: e.target.value }))}
                          placeholder="Agent invite code"
                          aria-label={`Invite code for ${s.name}`}
                        />
                        <button
                          type="button"
                          className="btn-primary"
                          disabled={linkBusy === s.id || !(linkInvite[s.id] || '').trim()}
                          onClick={() => handleLink(s.id)}
                        >
                          {linkBusy === s.id ? 'Linking…' : 'Connect'}
                        </button>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
            <div className="share-actions">
              <button type="button" className="btn-ghost" onClick={() => setLinksOpen(false)}>Close</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
