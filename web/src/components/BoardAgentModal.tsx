import { useCallback, useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import * as api from '../api';
import type { BoardChannelInfo } from '../api';
import { extractBoardInviteToken } from '../lib/boardLink';
import type { BoardInfo, BoardLink, Cli, LaunchChoice, Session } from '../types';
import { creatable, isPassive, isRemote } from '../types';
import FolderPicker from './FolderPicker';
import LaunchField from './LaunchField';
import Logo from './Logo';
import StateLogo from './StateLogo';
import ChannelPills from './ChannelPills';
import { CloseGlyph } from './icons';

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');

function nextDefaultName(c: Cli, sessions: Session[]) {
  const base = slug(c.label) || c.id;
  const re = new RegExp(`^${base}-(\\d+)$`);
  let max = 0;
  for (const s of sessions) {
    const m = s.name.match(re);
    if (m) max = Math.max(max, parseInt(m[1], 10));
  }
  return `${base}-${max + 1}`;
}

interface FailedTarget {
  boardId: string;
  boardName: string;
  inviteToken?: string;
  channelIds?: number[];
  brief?: string;
}

export default function BoardAgentModal({
  activeBoard,
  boards,
  links,
  sessions,
  clis,
  cliMap,
  defaultPath,
  channelId,
  canAuthorize = false,
  onAuthorizeBoard,
  authNote = null,
  onClose,
  onOpenSession,
  onOpenBoardInvites,
  onRefreshTree,
  onBoardsChanged,
}: {
  activeBoard: BoardInfo;
  boards: BoardInfo[];
  links: BoardLink[];
  sessions: Session[];
  clis: Cli[];
  cliMap: Record<string, Cli>;
  defaultPath: string;
  channelId: number | null;
  canAuthorize?: boolean;
  onAuthorizeBoard?: () => void;
  authNote?: string | null;
  onClose: () => void;
  onOpenSession: (sessionId: string) => void;
  onOpenBoardInvites: () => void;
  onRefreshTree: () => Promise<unknown>;
  onBoardsChanged: () => void;
}) {
  const agents = useMemo(
    () => creatable(clis).filter((c) => c.available && c.id !== 'shell' && c.id !== 'files' && c.id !== 'trace' && !isRemote(c.id)),
    [clis],
  );
  const promptable = useMemo(
    () => sessions.filter((s) => !isPassive(s.cli) && s.cli !== 'shell' && !s.archivedAt),
    [sessions],
  );
  const personalBoard = useMemo(() => boards.find((b) => b.personal) ?? null, [boards]);
  const personalAutoLink = !!personalBoard && personalBoard.autoLink !== false;

  const [tab, setTab] = useState<'new' | 'existing'>('new');
  const [oneTimeMode, setOneTimeMode] = useState(false);

  // 1-time guided reusable member invite setup for external boards.
  const [setupInvite, setSetupInvite] = useState('');
  const [savingSetup, setSavingSetup] = useState(false);
  const [manualSetupOpen, setManualSetupOpen] = useState(false);

  // New agent form state.
  const [cli, setCli] = useState(() => agents[0]?.id || '');
  const [name, setName] = useState(() => (agents[0] ? nextDefaultName(agents[0], sessions) : ''));
  const [nameDirty, setNameDirty] = useState(false);
  const [loc, setLoc] = useState(defaultPath || '.');
  const [launch, setLaunch] = useState<LaunchChoice>({});
  const [brief, setBrief] = useState('');
  const [createInvite, setCreateInvite] = useState('');

  // Multi-channel picker (fetched from AM server when at least 1 linked agent exists on this board).
  const [boardChannels, setBoardChannels] = useState<BoardChannelInfo[]>([]);
  const [channelsLoaded, setChannelsLoaded] = useState(false);
  const [selectedChannelIds, setSelectedChannelIds] = useState<Set<number>>(
    () => (channelId !== null ? new Set([channelId]) : new Set()),
  );
  const [joinCurrentFallback, setJoinCurrentFallback] = useState(channelId !== null);

  // Boards to link when creating a new agent. Active board is always included;
  // Personal starts checked when auto-link is on, and can be unchecked when creating on another board.
  const [checkedBoardIds, setCheckedBoardIds] = useState<Set<string>>(() => {
    const init = new Set<string>();
    if (personalBoard && (activeBoard.personal || personalAutoLink)) init.add(personalBoard.id);
    if (!activeBoard.personal && activeBoard.hasInvite) init.add(activeBoard.id);
    return init;
  });

  const [creating, setCreating] = useState(false);
  const [createdBanner, setCreatedBanner] = useState<{
    id: string;
    name: string;
    explicitNote: string | null;
    awaitingAutoPersonal: boolean;
  } | null>(null);
  const [failedLinks, setFailedLinks] = useState<{
    sessionId: string;
    sessionName: string;
    targets: FailedTarget[];
  } | null>(null);
  const [retryingLink, setRetryingLink] = useState(false);

  // Existing AM tab state (including per-agent channel add/remove).
  const [inviteBySession, setInviteBySession] = useState<Record<string, string>>({});
  const [expandedChannelsSessionId, setExpandedChannelsSessionId] = useState<string | null>(null);
  const [agentChannelsBySession, setAgentChannelsBySession] = useState<Record<string, BoardChannelInfo[]>>({});
  const [loadingChannelsFor, setLoadingChannelsFor] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const busy = creating || retryingLink || savingSetup;

  const boardLinks = useMemo(
    () => links.filter((l) => l.boardId === activeBoard.id),
    [links, activeBoard.id],
  );
  const linkBySession = useMemo(
    () => Object.fromEntries(boardLinks.map((l) => [l.sessionId, l])),
    [boardLinks],
  );
  const unlinkedSessions = useMemo(
    () => promptable.filter((s) => !linkBySession[s.id]),
    [promptable, linkBySession],
  );
  const linkedSessions = useMemo(
    () => promptable.filter((s) => !!linkBySession[s.id]),
    [promptable, linkBySession],
  );

  // Fetch public non-archived channels from AM's server whenever this board has at least one linked agent.
  useEffect(() => {
    if (boardLinks.length === 0) {
      setBoardChannels([]);
      setChannelsLoaded(false);
      return;
    }
    let cancelled = false;
    api.getBoardChannels(activeBoard.id).then((res) => {
      if (cancelled) return;
      const list = Array.isArray(res?.channels) ? res.channels : [];
      setBoardChannels(list);
      setChannelsLoaded(true);
    }).catch(() => {
      if (!cancelled) {
        setBoardChannels([]);
        setChannelsLoaded(false);
      }
    });
    return () => { cancelled = true; };
  }, [activeBoard.id, boardLinks.length]);

  useEffect(() => {
    if (!cli && agents[0]) {
      setCli(agents[0].id);
      if (!nameDirty) setName(nextDefaultName(agents[0], sessions));
    }
  }, [agents, cli, nameDirty, sessions]);

  useEffect(() => {
    if (activeBoard.hasInvite) setOneTimeMode(false);
  }, [activeBoard.hasInvite]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [busy, onClose]);

  const sel = agents.find((c) => c.id === cli) || agents[0] || null;

  // Reconcile honest status for auto-linked Personal sessions once the server link appears.
  const resolvedBannerNote = useMemo(() => {
    if (!createdBanner) return '';
    if (createdBanner.explicitNote) return createdBanner.explicitNote;
    if (createdBanner.awaitingAutoPersonal && personalBoard) {
      const autoLink = links.find((l) => l.boardId === personalBoard.id && l.sessionId === createdBanner.id);
      if (autoLink) return `Linked to ${personalBoard.name}${autoLink.name === createdBanner.name ? '' : ` as ${autoLink.name}`}.`;
    }
    return 'Created in Agent Manager.';
  }, [createdBanner, links, personalBoard]);

  const needsTeamSetup = !activeBoard.personal && !activeBoard.hasInvite && !oneTimeMode;
  // Once the board's list is known (even empty), the picker replaces the single checkbox.
  const hasChannelPicker = channelsLoaded;

  const pickCli = (c: Cli) => {
    if (c.id !== cli) setLaunch({});
    setCli(c.id);
    if (!nameDirty) setName(nextDefaultName(c, sessions));
  };

  const toggleBoardCheck = (boardId: string) => {
    setCheckedBoardIds((prev) => {
      const next = new Set(prev);
      if (next.has(boardId)) next.delete(boardId); else next.add(boardId);
      return next;
    });
  };

  const setChannelSelected = (id: number, on: boolean) => {
    setSelectedChannelIds((prev) => {
      const next = new Set(prev);
      if (on) next.add(id); else next.delete(id);
      return next;
    });
  };

  const chosenChannelIds = (): number[] | undefined => {
    if (hasChannelPicker) {
      const ids = boardChannels.filter((c) => selectedChannelIds.has(c.id)).map((c) => c.id);
      return ids.length ? ids : undefined;
    }
    return channelId !== null && joinCurrentFallback ? [channelId] : undefined;
  };

  const handleSaveSetupInvite = async (e: React.FormEvent) => {
    e.preventDefault();
    const raw = setupInvite.trim();
    if (!raw || savingSetup) return;
    const parsed = extractBoardInviteToken(raw, activeBoard);
    if ('error' in parsed) { setErr(parsed.error); return; }
    setErr(null);
    setSavingSetup(true);
    try {
      await api.setBoardInvite(activeBoard.id, parsed.token);
      setSetupInvite('');
      setCheckedBoardIds((prev) => {
        const next = new Set(prev);
        next.add(activeBoard.id);
        return next;
      });
      onBoardsChanged();
    } catch (e2) {
      setErr((e2 as Error).message || 'Could not save reusable invite');
    } finally {
      setSavingSetup(false);
    }
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!sel || creating) return;
    setErr(null);
    setCreatedBanner(null);
    setFailedLinks(null);

    const wantChannelIds = chosenChannelIds();
    const trimmedBrief = brief.trim().slice(0, 2000) || undefined;
    const skipPersonalAutoLink = !!(
      personalBoard &&
      !activeBoard.personal &&
      personalAutoLink &&
      !checkedBoardIds.has(personalBoard.id)
    );

    const targets: { board: BoardInfo; inviteToken?: string; channelIds?: number[]; brief?: string }[] = [];
    for (const b of boards) {
      const isActive = b.id === activeBoard.id;
      const activeExtras = isActive ? { channelIds: wantChannelIds, brief: trimmedBrief } : {};
      if (b.personal) {
        if (!personalAutoLink) {
          if (isActive || checkedBoardIds.has(b.id)) targets.push({ board: b, ...activeExtras });
        } else if (isActive && (wantChannelIds !== undefined || trimmedBrief !== undefined)) {
          targets.push({ board: b, ...activeExtras });
        }
      } else if (isActive) {
        const typed = createInvite.trim();
        if (typed) {
          const parsed = extractBoardInviteToken(typed, b);
          if ('error' in parsed) { setErr(parsed.error); return; }
          targets.push({ board: b, inviteToken: parsed.token, ...activeExtras });
        } else if (b.hasInvite) {
          targets.push({ board: b, ...activeExtras });
        } else {
          setErr(`Paste an agent invite link for ${b.name}, or save a reusable member invite first.`);
          return;
        }
      } else if (b.hasInvite && checkedBoardIds.has(b.id)) {
        targets.push({ board: b });
      }
    }

    setCreating(true);
    let created: Session | null = null;
    try {
      created = await api.createSession(
        name.trim() || sel.label,
        sel.id,
        undefined,
        loc || '.',
        launch,
        skipPersonalAutoLink ? { personal: false } : undefined,
      );
      const linkedNames: string[] = [];
      const linkErrors: string[] = [];
      const failedTargets: FailedTarget[] = [];
      const notes: string[] = [];
      for (const t of targets) {
        try {
          const link = await api.linkBoardSession(
            t.board.id,
            created.id,
            {
              inviteToken: t.inviteToken,
              channelIds: t.channelIds,
              brief: t.brief,
            },
          );
          linkedNames.push(`${t.board.name} (@${link.name})`);
          if (t.channelIds?.length) {
            const joinedCount = Array.isArray(link.channelsJoined)
              ? link.channelsJoined.length
              : (link.channelJoined === false ? 0 : t.channelIds.length);
            if (joinedCount < t.channelIds.length) {
              notes.push('Some selected channels could not be joined automatically.');
            }
          }
          if (t.brief && link.briefSent === false) {
            notes.push('Brief could not be delivered automatically.');
          }
        } catch (le) {
          linkErrors.push(`${t.board.name}: ${(le as Error).message || 'could not link'}`);
          failedTargets.push({
            boardId: t.board.id,
            boardName: t.board.name,
            inviteToken: t.inviteToken,
            channelIds: t.channelIds,
            brief: t.brief,
          });
        }
      }
      setCreateInvite('');
      setBrief('');
      setNameDirty(false);
      setName(nextDefaultName(sel, [...sessions, created]));
      await Promise.all([onRefreshTree().catch(() => {}), Promise.resolve(onBoardsChanged())]);
      if (personalAutoLink && !skipPersonalAutoLink) window.setTimeout(() => onBoardsChanged(), 1200);
      const suffix = notes.length ? ` ${notes.join(' ')}` : '';
      const explicitNote = linkedNames.length
        ? `Linked to ${linkedNames.join(', ')}.${suffix}`
        : null;
      setCreatedBanner({
        id: created.id,
        name: created.name,
        explicitNote,
        awaitingAutoPersonal: !linkedNames.length && personalAutoLink && activeBoard.personal,
      });
      if (linkErrors.length) {
        setErr(`Created ${created.name}, but linking failed — ${linkErrors.join('; ')}`);
        setFailedLinks({ sessionId: created.id, sessionName: created.name, targets: failedTargets });
      }
    } catch (ce) {
      setErr((ce as Error).message || 'Could not create agent');
    } finally {
      setCreating(false);
    }
  };

  const handleRetryFailedLinks = async () => {
    if (!failedLinks || retryingLink) return;
    setRetryingLink(true);
    setErr(null);
    const linkedNames: string[] = [];
    const linkErrors: string[] = [];
    const stillFailed: FailedTarget[] = [];
    const notes: string[] = [];
    try {
      for (const t of failedLinks.targets) {
        try {
          const link = await api.linkBoardSession(
            t.boardId,
            failedLinks.sessionId,
            {
              inviteToken: t.inviteToken,
              channelIds: t.channelIds,
              brief: t.brief,
            },
          );
          linkedNames.push(`${t.boardName} (@${link.name})`);
          if (t.brief && link.briefSent === false) {
            notes.push('Brief could not be delivered automatically.');
          }
        } catch (le) {
          linkErrors.push(`${t.boardName}: ${(le as Error).message || 'could not link'}`);
          stillFailed.push(t);
        }
      }
      onBoardsChanged();
      if (stillFailed.length) {
        setErr(`Linking ${failedLinks.sessionName} failed — ${linkErrors.join('; ')}`);
        setFailedLinks({ ...failedLinks, targets: stillFailed });
      } else {
        setFailedLinks(null);
        const suffix = notes.length ? ` ${notes.join(' ')}` : '';
        setCreatedBanner({
          id: failedLinks.sessionId,
          name: failedLinks.sessionName,
          explicitNote: `Linked to ${linkedNames.join(', ')}.${suffix}`,
          awaitingAutoPersonal: false,
        });
      }
    } finally {
      setRetryingLink(false);
    }
  };

  const handleLinkExisting = async (sessionId: string) => {
    const k = `link:${sessionId}`;
    setErr(null);
    let inviteToken: string | undefined;
    if (!activeBoard.personal && !activeBoard.hasInvite) {
      const parsed = extractBoardInviteToken(inviteBySession[sessionId] || '', activeBoard);
      if ('error' in parsed) { setErr(parsed.error); return; }
      inviteToken = parsed.token;
    }
    const wantChannelIds = chosenChannelIds();
    setBusyKey(k);
    try {
      await api.linkBoardSession(
        activeBoard.id,
        sessionId,
        { inviteToken, channelIds: wantChannelIds },
      );
      setInviteBySession((prev) => ({ ...prev, [sessionId]: '' }));
      onBoardsChanged();
    } catch (le) {
      setErr((le as Error).message || 'Could not link agent');
    } finally {
      setBusyKey(null);
    }
  };

  const handleUnlinkExisting = async (sessionId: string) => {
    const k = `unlink:${sessionId}`;
    setErr(null);
    setBusyKey(k);
    try {
      await api.unlinkBoardSession(activeBoard.id, sessionId);
      if (expandedChannelsSessionId === sessionId) setExpandedChannelsSessionId(null);
      onBoardsChanged();
    } catch (ue) {
      setErr((ue as Error).message || 'Could not unlink agent');
    } finally {
      setBusyKey(null);
    }
  };

  const loadAgentChannels = useCallback(async (sessionId: string) => {
    setLoadingChannelsFor(sessionId);
    setErr(null);
    try {
      const res = await api.getBoardChannels(activeBoard.id, sessionId);
      setAgentChannelsBySession((prev) => ({
        ...prev,
        [sessionId]: Array.isArray(res?.channels) ? res.channels : [],
      }));
    } catch (e) {
      setErr((e as Error).message || 'Could not load channels for this agent');
    } finally {
      setLoadingChannelsFor((cur) => (cur === sessionId ? null : cur));
    }
  }, [activeBoard.id]);

  const toggleExpandAgentChannels = (sessionId: string) => {
    if (expandedChannelsSessionId === sessionId) {
      setExpandedChannelsSessionId(null);
      return;
    }
    setExpandedChannelsSessionId(sessionId);
    void loadAgentChannels(sessionId);
  };

  const handleToggleAgentChannel = async (sessionId: string, ch: BoardChannelInfo) => {
    const k = `ch:${sessionId}:${ch.id}`;
    if (busyKey === k) return;
    setErr(null);
    setBusyKey(k);
    try {
      if (ch.joined) await api.leaveBoardChannel(activeBoard.id, sessionId, ch.id);
      else await api.joinBoardChannel(activeBoard.id, sessionId, ch.id);
      setAgentChannelsBySession((prev) => ({
        ...prev,
        [sessionId]: (prev[sessionId] || []).map((c) => (c.id === ch.id ? { ...c, joined: !ch.joined } : c)),
      }));
    } catch (e) {
      setErr((e as Error).message || `Could not ${ch.joined ? 'leave' : 'join'} #${ch.name}`);
    } finally {
      setBusyKey(null);
    }
  };

  const otherExternalWithInvite = boards.filter((b) => !b.personal && b.hasInvite && b.id !== activeBoard.id);

  const renderChannelSelector = (labelText: string) => {
    if (hasChannelPicker) {
      return (
        <div className="w-field">
          <span className="w-label">{labelText}</span>
          <ChannelPills
            label={labelText}
            channels={boardChannels}
            selected={selectedChannelIds}
            onAdd={(c) => setChannelSelected(c.id, true)}
            onRemove={(c) => setChannelSelected(c.id, false)}
          />
        </div>
      );
    }
    if (channelId !== null) {
      return (
        <label className="am-drawer-check">
          <input
            type="checkbox"
            checked={joinCurrentFallback}
            onChange={(e) => setJoinCurrentFallback(e.target.checked)}
          />
          <span>Also join the current channel</span>
        </label>
      );
    }
    return null;
  };

  return createPortal(
    <div
      className="welcome-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={`Add agent to ${activeBoard.name}`}
      onClick={(e) => { if (e.target === e.currentTarget && !busy) onClose(); }}
    >
      <div className="welcome-card am-create-modal am-board-agent-modal">
        <div className="am-create-head">
          <div>
            <h2>Add agent to {activeBoard.name}</h2>
            <div className="s-help">
              {activeBoard.personal
                ? 'Starts in Agent Manager and connects to Personal.'
                : 'Starts in Agent Manager and joins this board.'}
            </div>
          </div>
          <button type="button" className="icon-btn" onClick={onClose} disabled={busy} aria-label="Close" title="Close">
            <CloseGlyph />
          </button>
        </div>

        {err && <div className="board-err" role="alert">{err}</div>}

        {failedLinks && (
          <div className="am-modal-ok">
            <span>{failedLinks.sessionName} was created in AM — retry linking without duplicating it.</span>
            <button
              type="button"
              className="btn-primary"
              disabled={retryingLink}
              onClick={handleRetryFailedLinks}
            >
              {retryingLink ? 'Retrying…' : 'Retry link'}
            </button>
          </div>
        )}

        {createdBanner && !failedLinks && (
          <div className="am-modal-ok">
            <span><span className="am-modal-ok-mark" aria-hidden="true">✓</span><strong>{createdBanner.name}</strong> — {resolvedBannerNote}</span>
            <div className="am-modal-ok-actions">
              <button
                type="button"
                className="btn-ghost"
                onClick={() => { onClose(); onOpenSession(createdBanner.id); }}
              >
                Open in AM ↗
              </button>
            </div>
          </div>
        )}

        {needsTeamSetup ? (
          <form className="am-team-setup" onSubmit={handleSaveSetupInvite}>
            <div className="am-team-setup-title">One-time setup for {activeBoard.name}</div>
            {authNote && <div className="board-key-warn" role="status">{authNote}</div>}
            <p className="s-help">
              {canAuthorize && onAuthorizeBoard
                ? <>Allow Agent Manager to add member agents to <strong>{activeBoard.name}</strong> under your account — one click, no copy-pasting.</>
                : <>Save a reusable member agent invite once so adding AM agents to <strong>{activeBoard.name}</strong> is always one click.</>}
            </p>
            {canAuthorize && onAuthorizeBoard && (
              <div className="am-team-setup-actions">
                <button
                  type="button"
                  className="btn-primary"
                  onClick={onAuthorizeBoard}
                >
                  Allow in {activeBoard.name} (1 click)
                </button>
                <button
                  type="button"
                  className="am-drawer-link-btn"
                  onClick={() => setManualSetupOpen((v) => !v)}
                >
                  {manualSetupOpen ? 'Hide manual paste' : 'Or paste an invite manually'}
                </button>
              </div>
            )}
            {(!canAuthorize || !onAuthorizeBoard || manualSetupOpen) && (
              <>
                <div className="am-team-setup-actions">
                  <button
                    type="button"
                    className="btn-ghost"
                    onClick={onOpenBoardInvites}
                  >
                    Open {activeBoard.name} invites ↗
                  </button>
                </div>
                <div className="board-link-ext">
                  <input
                    type="password"
                    autoComplete="off"
                    value={setupInvite}
                    onChange={(e) => setSetupInvite(e.target.value)}
                    placeholder="Paste reusable member agent invite link or code"
                    aria-label={`Reusable member agent invite for ${activeBoard.name}`}
                    required
                  />
                  <button type="submit" className="btn-primary" disabled={savingSetup}>
                    {savingSetup ? 'Saving…' : 'Save invite'}
                  </button>
                </div>
              </>
            )}
            <button
              type="button"
              className="am-drawer-link-btn"
              onClick={() => { setErr(null); setOneTimeMode(true); }}
            >
              Use a one-use invite for one agent instead
            </button>
          </form>
        ) : (
          <>
            <div className="am-modal-tabs" role="tablist" aria-label="Agent source">
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'new'}
                className={`am-modal-tab${tab === 'new' ? ' on' : ''}`}
                onClick={() => { setTab('new'); setErr(null); }}
              >
                New agent
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'existing'}
                className={`am-modal-tab${tab === 'existing' ? ' on' : ''}`}
                onClick={() => { setTab('existing'); setErr(null); }}
              >
                Existing AM ({promptable.length})
              </button>
            </div>

            {tab === 'new' ? (
              <form className="widget am-board-agent-form" onSubmit={handleCreate}>
                <div className="w-field">
                  <span className="w-label">Agent</span>
                  <div className="am-cli-grid-3">
                    {agents.map((c) => (
                      <button
                        type="button"
                        key={c.id}
                        className={`agent-pick${sel?.id === c.id ? ' on' : ''}`}
                        onClick={() => pickCli(c)}
                      >
                        <Logo cli={c.id} size={14} />
                        <span>{c.label}</span>
                      </button>
                    ))}
                  </div>
                </div>

                <div className="am-modal-row-2">
                  <div className="w-field">
                    <span className="w-label">Name</span>
                    <input
                      autoFocus
                      placeholder="Agent name"
                      value={name}
                      onChange={(e) => { setName(e.target.value); setNameDirty(e.target.value.trim() !== ''); }}
                    />
                  </div>
                  <div className="w-field">
                    <span className="w-label">Folder</span>
                    <FolderPicker value={loc} onChange={setLoc} />
                  </div>
                </div>

                {sel?.launch && (sel.launch.model || sel.launch.effort) && (
                  <div className="w-field">
                    <span className="w-label">Model</span>
                    <LaunchField cli={sel} value={launch} onChange={setLaunch} />
                  </div>
                )}

                {renderChannelSelector('Channels')}

                <div className="w-field">
                  <span className="w-label">Brief / role (optional)</span>
                  <textarea
                    rows={2}
                    maxLength={2000}
                    className="am-brief-input"
                    value={brief}
                    onChange={(e) => setBrief(e.target.value)}
                    placeholder="e.g. Review PRs in this channel and reply in thread"
                  />
                  <div className="s-help">Delivered right away as the agent&apos;s first prompt after it joins.</div>
                </div>

                {oneTimeMode && !activeBoard.personal && !activeBoard.hasInvite && (
                  <div className="am-drawer-invite-row">
                    <input
                      type="password"
                      autoComplete="off"
                      value={createInvite}
                      onChange={(e) => setCreateInvite(e.target.value)}
                      placeholder={`Paste one-use agent invite for ${activeBoard.name}`}
                      aria-label={`Agent invite for ${activeBoard.name}`}
                    />
                    <button
                      type="button"
                      className="am-drawer-link-btn"
                      onClick={() => { setErr(null); setOneTimeMode(false); }}
                    >
                      Save a reusable invite instead
                    </button>
                  </div>
                )}

                {((personalBoard && !activeBoard.personal) || otherExternalWithInvite.length > 0) && (
                  <div className="am-modal-boards-strip">
                    <span className="w-label">Also link to</span>
                    <div className="am-modal-boards-checks">
                      {personalBoard && !activeBoard.personal && (
                        <label className="am-drawer-check">
                          <input
                            type="checkbox"
                            checked={checkedBoardIds.has(personalBoard.id)}
                            onChange={() => toggleBoardCheck(personalBoard.id)}
                          />
                          <span>{personalBoard.name}</span>
                        </label>
                      )}
                      {otherExternalWithInvite.map((b) => (
                        <label key={b.id} className="am-drawer-check">
                          <input
                            type="checkbox"
                            checked={checkedBoardIds.has(b.id)}
                            onChange={() => toggleBoardCheck(b.id)}
                          />
                          <span>{b.name}</span>
                        </label>
                      ))}
                    </div>
                  </div>
                )}

                <div className="widget-actions">
                  <button type="submit" className="btn-primary" disabled={!sel || creating}>
                    {creating
                      ? (brief.trim() ? 'Creating & sending brief…' : 'Creating…')
                      : 'Create'}
                  </button>
                  <button type="button" className="btn-ghost" onClick={onClose} disabled={creating}>
                    Close
                  </button>
                </div>
              </form>
            ) : (
              <div className="am-existing-list">
                {unlinkedSessions.length > 0 && renderChannelSelector('Join channels when adding')}

                {promptable.length === 0 ? (
                  <div className="s-help">No active AM sessions yet. Switch to New agent to create one.</div>
                ) : (
                  <>
                    {unlinkedSessions.length > 0 && (
                      <div className="board-links-list">
                        {unlinkedSessions.map((s) => {
                          const needInvite = !activeBoard.personal && !activeBoard.hasInvite;
                          return (
                            <div key={s.id} className="board-link-row">
                              <StateLogo cli={s.cli} state={s.state} size={13} tint={cliMap[s.cli]?.color} />
                              <span className="board-link-name">{s.name}</span>
                              {needInvite ? (
                                <div className="board-link-ext">
                                  <input
                                    type="password"
                                    autoComplete="off"
                                    placeholder="Invite link or code"
                                    value={inviteBySession[s.id] || ''}
                                    onChange={(e) => setInviteBySession((prev) => ({ ...prev, [s.id]: e.target.value }))}
                                    aria-label={`Invite for ${s.name}`}
                                  />
                                  <button
                                    type="button"
                                    className="btn-primary"
                                    disabled={busyKey === `link:${s.id}`}
                                    onClick={() => handleLinkExisting(s.id)}
                                  >
                                    Add
                                  </button>
                                </div>
                              ) : (
                                <button
                                  type="button"
                                  className="btn-primary"
                                  disabled={busyKey === `link:${s.id}`}
                                  onClick={() => handleLinkExisting(s.id)}
                                >
                                  Add
                                </button>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}

                    {linkedSessions.length > 0 && (
                      <div className="am-linked-group">
                        <div className="w-label">Already on {activeBoard.name}</div>
                        <div className="board-links-list">
                          {linkedSessions.map((s) => {
                            const link = linkBySession[s.id];
                            const isExpanded = expandedChannelsSessionId === s.id;
                            const chList = agentChannelsBySession[s.id];
                            return (
                              <div key={s.id} className="board-link-card">
                                <div className="board-link-row board-link-row-tight">
                                  <StateLogo cli={s.cli} state={s.state} size={13} tint={cliMap[s.cli]?.color} />
                                  <span className="board-link-handle-main" title={s.name}>{link.name}</span>
                                  <button
                                    type="button"
                                    className="btn-ghost"
                                    aria-expanded={isExpanded}
                                    onClick={() => toggleExpandAgentChannels(s.id)}
                                  >
                                    Channels {isExpanded ? '▴' : '▾'}
                                  </button>
                                  <button
                                    type="button"
                                    className="btn-ghost"
                                    onClick={() => { onClose(); onOpenSession(s.id); }}
                                  >
                                    Open
                                  </button>
                                  <button
                                    type="button"
                                    className="btn-ghost"
                                    disabled={busyKey === `unlink:${s.id}`}
                                    onClick={() => handleUnlinkExisting(s.id)}
                                  >
                                    Unlink
                                  </button>
                                </div>
                                {isExpanded && (
                                  <div className="am-agent-channels-box">
                                    {loadingChannelsFor === s.id && !chList ? (
                                      <div className="s-help">Loading channels…</div>
                                    ) : (
                                      <ChannelPills
                                        label={`Channels for ${link.name}`}
                                        channels={chList || []}
                                        selected={new Set((chList || []).filter((c) => c.joined).map((c) => c.id))}
                                        busyIds={busyKey?.startsWith(`ch:${s.id}:`) ? new Set([Number(busyKey.split(':')[2])]) : undefined}
                                        onAdd={(c) => handleToggleAgentChannel(s.id, c)}
                                        onRemove={(c) => handleToggleAgentChannel(s.id, c)}
                                      />
                                    )}
                                  </div>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    )}
                  </>
                )}
              </div>
            )}
          </>
        )}
      </div>
    </div>,
    document.body,
  );
}
