import { useEffect, useMemo, useState } from 'react';
import * as api from '../api';
import { extractBoardInviteToken } from '../lib/boardLink';
import type { BoardInfo, BoardLink, Cli, LaunchChoice, Session } from '../types';
import { creatable, isPassive, isRemote } from '../types';
import FolderPicker from './FolderPicker';
import LaunchField from './LaunchField';
import Logo from './Logo';
import StateLogo from './StateLogo';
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

export default function BoardAgentDrawer({
  activeBoard,
  boards,
  links,
  sessions,
  clis,
  cliMap,
  defaultPath,
  onClose,
  onOpenSession,
  onOpenBoardSettings,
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
  onClose: () => void;
  onOpenSession: (sessionId: string) => void;
  onOpenBoardSettings: () => void;
  onRefreshTree: () => Promise<unknown>;
  onBoardsChanged: () => void;
}) {
  const agents = useMemo(
    () => creatable(clis).filter((c) => c.available && c.id !== 'shell' && c.id !== 'files' && c.id !== 'trace' && !isRemote(c.id)),
    [clis],
  );
  const promptable = useMemo(
    () => sessions.filter((s) => !isPassive(s.cli) && s.cli !== 'shell' && !isRemote(s.cli) && !s.archivedAt),
    [sessions],
  );
  const personalBoard = useMemo(() => boards.find((b) => b.personal) ?? null, [boards]);
  const personalAutoLink = !!personalBoard && personalBoard.autoLink !== false;

  const [cli, setCli] = useState(() => agents[0]?.id || '');
  const [name, setName] = useState(() => (agents[0] ? nextDefaultName(agents[0], sessions) : ''));
  const [nameDirty, setNameDirty] = useState(false);
  const [loc, setLoc] = useState(defaultPath || '.');
  const [launch, setLaunch] = useState<LaunchChoice>({});

  // Explicit link choices for the new agent. Only the active board (if Personal
  // with autoLink off, or an external board with a saved reusable invite) starts
  // ticked; other external boards always start unticked.
  const [checkedBoardIds, setCheckedBoardIds] = useState<Set<string>>(() => {
    const init = new Set<string>();
    if (activeBoard.personal && !personalAutoLink) init.add(activeBoard.id);
    if (!activeBoard.personal && activeBoard.hasInvite) init.add(activeBoard.id);
    return init;
  });
  const [createInvite, setCreateInvite] = useState('');
  const [creating, setCreating] = useState(false);
  const [createdBanner, setCreatedBanner] = useState<{ id: string; name: string; note: string } | null>(null);
  const [failedLinks, setFailedLinks] = useState<{
    sessionId: string;
    sessionName: string;
    targets: { boardId: string; boardName: string; inviteToken?: string }[];
  } | null>(null);
  const [retryingLink, setRetryingLink] = useState(false);

  const [inviteBySession, setInviteBySession] = useState<Record<string, string>>({});
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  // Sync default selected CLI if clis finish loading after mount.
  useEffect(() => {
    if (!cli && agents[0]) {
      setCli(agents[0].id);
      if (!nameDirty) setName(nextDefaultName(agents[0], sessions));
    }
  }, [agents, cli, nameDirty, sessions]);

  // Reset active-board defaults when switching tabs while drawer is open.
  useEffect(() => {
    const init = new Set<string>();
    if (activeBoard.personal && !personalAutoLink) init.add(activeBoard.id);
    if (!activeBoard.personal && activeBoard.hasInvite) init.add(activeBoard.id);
    setCheckedBoardIds(init);
    setCreateInvite('');
    setErr(null);
  }, [activeBoard.id, activeBoard.personal, activeBoard.hasInvite, personalAutoLink]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const sel = agents.find((c) => c.id === cli) || agents[0] || null;
  const boardLinks = useMemo(
    () => links.filter((l) => l.boardId === activeBoard.id),
    [links, activeBoard.id],
  );
  const linkBySession = useMemo(
    () => Object.fromEntries(boardLinks.map((l) => [l.sessionId, l])),
    [boardLinks],
  );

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

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!sel || creating) return;
    setErr(null);
    setCreatedBanner(null);
    setFailedLinks(null);
    const targets: { board: BoardInfo; inviteToken?: string }[] = [];
    for (const b of boards) {
      if (b.personal) {
        // When personalAutoLink is on, the server already links new promptable sessions.
        if (!personalAutoLink && checkedBoardIds.has(b.id)) targets.push({ board: b });
      } else if (b.id === activeBoard.id) {
        const typed = createInvite.trim();
        if (typed) {
          const parsed = extractBoardInviteToken(typed, b);
          if ('error' in parsed) { setErr(parsed.error); return; }
          targets.push({ board: b, inviteToken: parsed.token });
        } else if (b.hasInvite && checkedBoardIds.has(b.id)) targets.push({ board: b });
      } else if (b.hasInvite && checkedBoardIds.has(b.id)) {
        targets.push({ board: b });
      }
    }
    setCreating(true);
    let created: Session | null = null;
    try {
      created = await api.createSession(name.trim() || sel.label, sel.id, undefined, loc || '.', launch);
      const linkedNames: string[] = [];
      const linkErrors: string[] = [];
      const failedTargets: { boardId: string; boardName: string; inviteToken?: string }[] = [];
      for (const t of targets) {
        try {
          const link = await api.linkBoardSession(
            t.board.id,
            created.id,
            t.inviteToken ? { inviteToken: t.inviteToken } : undefined,
          );
          linkedNames.push(`${t.board.name} (@${link.name})`);
        } catch (le) {
          linkErrors.push(`${t.board.name}: ${(le as Error).message || 'could not link'}`);
          failedTargets.push({ boardId: t.board.id, boardName: t.board.name, inviteToken: t.inviteToken });
        }
      }
      setCreateInvite('');
      setNameDirty(false);
      setName(nextDefaultName(sel, [...sessions, created]));
      await Promise.all([onRefreshTree().catch(() => {}), Promise.resolve(onBoardsChanged())]);
      // Personal auto-link may finish right after session creation; refresh boards once more shortly after.
      if (personalAutoLink) window.setTimeout(() => onBoardsChanged(), 1200);
      const note = linkedNames.length
        ? `Linked to ${linkedNames.join(', ')}.`
        : personalAutoLink
          ? 'Auto-linked to Personal.'
          : 'Created in Agent Manager.';
      setCreatedBanner({ id: created.id, name: created.name, note });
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
    const stillFailed: typeof failedLinks.targets = [];
    try {
      for (const t of failedLinks.targets) {
        try {
          const link = await api.linkBoardSession(
            t.boardId,
            failedLinks.sessionId,
            t.inviteToken ? { inviteToken: t.inviteToken } : undefined,
          );
          linkedNames.push(`${t.boardName} (@${link.name})`);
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
        setCreatedBanner({
          id: failedLinks.sessionId,
          name: failedLinks.sessionName,
          note: `Linked to ${linkedNames.join(', ')}.`,
        });
      }
    } finally {
      setRetryingLink(false);
    }
  };

  const handleLinkExisting = async (sessionId: string) => {
    const k = `link:${sessionId}`;
    setErr(null);
    let inviteToken = '';
    if (!activeBoard.personal && !activeBoard.hasInvite) {
      const parsed = extractBoardInviteToken(inviteBySession[sessionId] || '', activeBoard);
      if ('error' in parsed) { setErr(parsed.error); return; }
      inviteToken = parsed.token;
    }
    setBusyKey(k);
    try {
      await api.linkBoardSession(
        activeBoard.id,
        sessionId,
        activeBoard.personal ? undefined : (inviteToken ? { inviteToken } : undefined),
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
      onBoardsChanged();
    } catch (ue) {
      setErr((ue as Error).message || 'Could not unlink agent');
    } finally {
      setBusyKey(null);
    }
  };

  const externalWithInvite = boards.filter((b) => !b.personal && b.hasInvite && b.id !== activeBoard.id);

  return (
    <div className="am-drawer-backdrop" onClick={onClose}>
      <aside
        className="am-agent-drawer"
        role="dialog"
        aria-label={`Agents for ${activeBoard.name}`}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="am-agent-drawer-head">
          <div>
            <h3>Agents · {activeBoard.name}</h3>
            <div className="s-help">
              {activeBoard.personal
                ? 'Spin up a new agent or link existing sessions to Personal.'
                : 'Create or link AM agents on this external board.'}
            </div>
          </div>
          <button type="button" className="am-term-preview-close" aria-label="Close agents drawer" onClick={onClose}>
            <CloseGlyph />
          </button>
        </div>

        <div className="am-agent-drawer-body">
          {err && (
            <div className="board-err" role="alert">
              <div>{err}</div>
              {failedLinks && (
                <button
                  type="button"
                  className="btn-ghost"
                  style={{ marginTop: 6 }}
                  disabled={retryingLink}
                  onClick={handleRetryFailedLinks}
                >
                  {retryingLink ? 'Retrying…' : 'Retry link'}
                </button>
              )}
            </div>
          )}
          {createdBanner && (
            <div className="am-drawer-ok">
              <div>
                <strong>{createdBanner.name}</strong>
                <div className="s-help">{createdBanner.note}</div>
              </div>
              <button
                type="button"
                className="btn-primary"
                onClick={() => { const sid = createdBanner.id; onClose(); onOpenSession(sid); }}
              >
                Open terminal ↗
              </button>
            </div>
          )}

          <form className="am-drawer-section" onSubmit={handleCreate}>
            <div className="am-drawer-label">Create new agent</div>
            {agents.length === 0 ? (
              <p className="s-help">No available agent CLIs found.</p>
            ) : (
              <>
                <div className="agent-picks">
                  {agents.map((c) => (
                    <button
                      key={c.id}
                      type="button"
                      className={`agent-pick${sel?.id === c.id ? ' on' : ''}`}
                      onClick={() => pickCli(c)}
                    >
                      <Logo cli={c.id} size={13} />
                      <span>{c.label}</span>
                    </button>
                  ))}
                </div>
                <div className="w-field">
                  <span className="w-label">Name</span>
                  <input
                    value={name}
                    onChange={(e) => { setName(e.target.value); setNameDirty(e.target.value.trim() !== ''); }}
                    placeholder="Agent name"
                  />
                </div>
                <div className="w-field">
                  <span className="w-label">Folder</span>
                  <FolderPicker value={loc} onChange={setLoc} />
                </div>
                {sel?.launch && (sel.launch.model || sel.launch.effort) && (
                  <div className="w-field">
                    <span className="w-label">Model</span>
                    <LaunchField cli={sel} value={launch} onChange={setLaunch} />
                  </div>
                )}

                <div className="am-drawer-boards">
                  {personalAutoLink && (
                    <div className="s-help">✓ Will auto-link to Personal</div>
                  )}
                  {personalBoard && !personalAutoLink && (
                    <label className="am-drawer-check">
                      <input
                        type="checkbox"
                        checked={checkedBoardIds.has(personalBoard.id)}
                        onChange={() => toggleBoardCheck(personalBoard.id)}
                      />
                      <span>Link to Personal</span>
                    </label>
                  )}
                  {!activeBoard.personal && activeBoard.hasInvite && (
                    <label className="am-drawer-check">
                      <input
                        type="checkbox"
                        checked={checkedBoardIds.has(activeBoard.id)}
                        onChange={() => toggleBoardCheck(activeBoard.id)}
                      />
                      <span>Link to {activeBoard.name} (uses saved invite)</span>
                    </label>
                  )}
                  {!activeBoard.personal && !activeBoard.hasInvite && (
                    <div className="am-drawer-invite-row">
                      <input
                        type="password"
                        value={createInvite}
                        onChange={(e) => setCreateInvite(e.target.value)}
                        placeholder={`Optional agent invite for ${activeBoard.name}`}
                        aria-label={`Agent invite for ${activeBoard.name}`}
                      />
                      <button
                        type="button"
                        className="am-drawer-link-btn"
                        onClick={() => { onClose(); onOpenBoardSettings(); }}
                      >
                        Save reusable invite in Settings →
                      </button>
                    </div>
                  )}
                  {externalWithInvite.map((b) => (
                    <label key={b.id} className="am-drawer-check">
                      <input
                        type="checkbox"
                        checked={checkedBoardIds.has(b.id)}
                        onChange={() => toggleBoardCheck(b.id)}
                      />
                      <span>Also link to {b.name}</span>
                    </label>
                  ))}
                </div>

                <div className="widget-actions">
                  <button type="submit" className="btn-primary" disabled={!sel || creating}>
                    {creating ? 'Creating…' : 'Create agent'}
                  </button>
                </div>
              </>
            )}
          </form>

          <div className="am-drawer-section">
            <div className="am-drawer-label">Existing AM agents ({promptable.length})</div>
            {promptable.length === 0 ? (
              <p className="s-help">No active agent sessions yet.</p>
            ) : (
              <div className="board-links-list">
                {promptable.map((s) => {
                  const existing = linkBySession[s.id];
                  const linking = busyKey === `link:${s.id}`;
                  const unlinking = busyKey === `unlink:${s.id}`;
                  return (
                    <div key={s.id} className="board-link-row">
                      <StateLogo cli={s.cli} state={s.state} size={14} tint={cliMap[s.cli]?.color} />
                      <span className="board-link-name">{s.name}</span>
                      {existing ? (
                        <>
                          <span className="board-link-handle mono">
                            @{existing.name}
                            {!activeBoard.personal && existing.owner ? ` · @${existing.owner}` : ''}
                          </span>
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
                            disabled={unlinking}
                            onClick={() => handleUnlinkExisting(s.id)}
                          >
                            Unlink
                          </button>
                        </>
                      ) : activeBoard.personal || activeBoard.hasInvite ? (
                        <button
                          type="button"
                          className="btn-primary"
                          disabled={linking || (activeBoard.personal && !activeBoard.ready)}
                          onClick={() => handleLinkExisting(s.id)}
                        >
                          {linking ? 'Linking…' : 'Link'}
                        </button>
                      ) : (
                        <div className="board-link-ext">
                          <input
                            type="password"
                            value={inviteBySession[s.id] || ''}
                            onChange={(e) => setInviteBySession((prev) => ({ ...prev, [s.id]: e.target.value }))}
                            placeholder="Agent invite"
                            aria-label={`Invite for ${s.name} on ${activeBoard.name}`}
                          />
                          <button
                            type="button"
                            className="btn-primary"
                            disabled={linking || !(inviteBySession[s.id] || '').trim()}
                            onClick={() => handleLinkExisting(s.id)}
                          >
                            {linking ? 'Linking…' : 'Connect'}
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      </aside>
    </div>
  );
}
