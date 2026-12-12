import { useMemo, useState } from 'react';
import * as api from '../api';
import { extractBoardInviteToken, normalizedBoardUrl, parseBoardInput, type PendingBoardSignIn } from '../lib/boardLink';
import type { BoardInfo, BoardLink, Cli, Session } from '../types';
import { isPassive, isRemote } from '../types';
import StateLogo from './StateLogo';

export default function BoardsSettings({
  boards,
  links,
  sessions,
  cliMap,
  onChanged,
  onSignInBoard,
}: {
  boards: BoardInfo[];
  links: BoardLink[];
  sessions: Session[];
  cliMap: Record<string, Cli>;
  onChanged: () => void;
  onSignInBoard: (req: Omit<PendingBoardSignIn, 'seq'>) => void;
}) {
  const [inviteByKey, setInviteByKey] = useState<Record<string, string>>({});
  const [customInviteOpen, setCustomInviteOpen] = useState<Record<string, boolean>>({});
  const [autoLinkPending, setAutoLinkPending] = useState<boolean | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  // Reusable member invite per external board (write-only; never read back from server).
  const [reusableInputByBoard, setReusableInputByBoard] = useState<Record<string, string>>({});
  const [editingReusableBoard, setEditingReusableBoard] = useState<Record<string, boolean>>({});

  // Browser-only L1 sign-in with link for an already-added external board.
  const [signInOpenBoard, setSignInOpenBoard] = useState<string | null>(null);
  const [signInLinkInput, setSignInLinkInput] = useState('');
  const [signInErr, setSignInErr] = useState<string | null>(null);

  const [addName, setAddName] = useState('');
  const [addUrl, setAddUrl] = useState('');
  const [addBusy, setAddBusy] = useState(false);
  const [addErr, setAddErr] = useState<string | null>(null);

  const promptable = useMemo(
    () => sessions.filter((s) => !isPassive(s.cli) && s.cli !== 'shell' && !isRemote(s.cli) && !s.archivedAt),
    [sessions],
  );

  const handleToggleAutoLink = async (next: boolean) => {
    setErr(null);
    setAutoLinkPending(next);
    setBusyKey('personal:autoLink');
    try {
      await api.setPersonalBoardAutoLink(next);
      onChanged();
    } catch (e) {
      setAutoLinkPending(null);
      setErr((e as Error).message || 'Could not update auto-link setting');
    } finally {
      setBusyKey(null);
      window.setTimeout(() => setAutoLinkPending((cur) => (cur === next ? null : cur)), 600);
    }
  };

  const handleSaveReusableInvite = async (board: BoardInfo, e: React.FormEvent) => {
    e.preventDefault();
    const raw = (reusableInputByBoard[board.id] || '').trim();
    if (!raw) return;
    const parsed = extractBoardInviteToken(raw, board);
    if ('error' in parsed) { setErr(parsed.error); return; }
    setErr(null);
    setBusyKey(`inv:${board.id}`);
    try {
      await api.setBoardInvite(board.id, parsed.token);
      setReusableInputByBoard((prev) => ({ ...prev, [board.id]: '' }));
      setEditingReusableBoard((prev) => ({ ...prev, [board.id]: false }));
      onChanged();
    } catch (e2) {
      setErr((e2 as Error).message || 'Could not save reusable invite');
    } finally {
      setBusyKey(null);
    }
  };

  const handleClearReusableInvite = async (board: BoardInfo) => {
    setErr(null);
    setBusyKey(`inv:${board.id}`);
    try {
      await api.clearBoardInvite(board.id);
      setEditingReusableBoard((prev) => ({ ...prev, [board.id]: false }));
      onChanged();
    } catch (e2) {
      setErr((e2 as Error).message || 'Could not remove reusable invite');
    } finally {
      setBusyKey(null);
    }
  };

  const handleExistingBoardSignIn = (board: BoardInfo, e: React.FormEvent) => {
    e.preventDefault();
    setSignInErr(null);
    const parsed = parseBoardInput(signInLinkInput);
    if ('error' in parsed) { setSignInErr(parsed.error); return; }
    if (!parsed.inviteCode) {
      setSignInErr('Paste the full "Sign in on another device" link (with ?invite=…).');
      return;
    }
    const expected = normalizedBoardUrl(board);
    if (!expected || parsed.cleanUrl !== expected) {
      setSignInErr(`That link is for ${parsed.cleanUrl}, not ${board.name} (${expected || board.url}).`);
      return;
    }
    setSignInLinkInput('');
    setSignInOpenBoard(null);
    onSignInBoard({ boardId: board.id, cleanUrl: parsed.cleanUrl, code: parsed.inviteCode });
  };

  const handleLink = async (board: BoardInfo, sessionId: string, useCustom = false) => {
    const k = `${board.id}:${sessionId}`;
    setErr(null);
    let inviteToken = '';
    if (!board.personal && (useCustom || !board.hasInvite)) {
      const parsed = extractBoardInviteToken(inviteByKey[k] || '', board);
      if ('error' in parsed) { setErr(parsed.error); return; }
      inviteToken = parsed.token;
    }
    setBusyKey(k);
    try {
      await api.linkBoardSession(
        board.id,
        sessionId,
        board.personal ? undefined : (inviteToken ? { inviteToken } : undefined),
      );
      setInviteByKey((prev) => ({ ...prev, [k]: '' }));
      setCustomInviteOpen((prev) => ({ ...prev, [k]: false }));
      onChanged();
    } catch (e) {
      setErr((e as Error).message || 'Could not link agent');
    } finally {
      setBusyKey(null);
    }
  };

  const handleUnlink = async (board: BoardInfo, sessionId: string) => {
    const k = `${board.id}:${sessionId}`;
    setErr(null);
    setBusyKey(k);
    try {
      await api.unlinkBoardSession(board.id, sessionId);
      onChanged();
    } catch (e) {
      setErr((e as Error).message || 'Could not unlink agent');
    } finally {
      setBusyKey(null);
    }
  };

  const handleRemoveBoard = async (board: BoardInfo) => {
    if (board.personal) return;
    setErr(null);
    setBusyKey(`rm:${board.id}`);
    try {
      await api.deleteBoard(board.id);
      onChanged();
    } catch (e) {
      setErr((e as Error).message || 'Could not remove board');
    } finally {
      setBusyKey(null);
    }
  };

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
      onChanged();
      if (parsed.inviteCode) {
        onSignInBoard({ boardId: added.id, cleanUrl: parsed.cleanUrl, code: parsed.inviteCode });
      }
    } catch (e2) {
      setAddErr((e2 as Error).message || 'Could not add board');
    } finally {
      setAddBusy(false);
    }
  };

  return (
    <div className="boards-settings">
      {err && <div className="board-err" role="alert">{err}</div>}
      {boards.map((b) => {
        const bLinks = links.filter((l) => l.boardId === b.id);
        const showReusableForm = !b.personal && (!b.hasInvite || !!editingReusableBoard[b.id]);
        const showSignInForm = !b.personal && signInOpenBoard === b.id;
        return (
          <section key={b.id} className="board-settings-card">
            <div className="board-settings-head">
              <div>
                <h3>{b.name}</h3>
                <div className="s-help">
                  {b.personal
                    ? (b.ready ? 'Embedded personal board (same Space, private to you)' : 'Starting personal board…')
                    : b.url}
                </div>
              </div>
              {!b.personal && (
                <div className="board-settings-actions">
                  <button
                    type="button"
                    className="btn-ghost"
                    onClick={() => {
                      setSignInErr(null);
                      setSignInLinkInput('');
                      setSignInOpenBoard((cur) => (cur === b.id ? null : b.id));
                    }}
                  >
                    Sign in with link
                  </button>
                  <button
                    type="button"
                    className="btn-ghost"
                    disabled={busyKey === `rm:${b.id}`}
                    onClick={() => handleRemoveBoard(b)}
                  >
                    Remove
                  </button>
                </div>
              )}
            </div>

            {b.personal && (
              <label className="board-autolink-toggle">
                <input
                  type="checkbox"
                  checked={autoLinkPending ?? (b.autoLink !== false)}
                  disabled={busyKey === 'personal:autoLink'}
                  onChange={(e) => handleToggleAutoLink(e.target.checked)}
                />
                <span>Auto-link new agents to Personal</span>
              </label>
            )}

            {showSignInForm && (
              <form className="board-sub-box" onSubmit={(e) => handleExistingBoardSignIn(b, e)}>
                <div className="s-help">
                  Open <strong>{b.name}</strong> in a normal tab → Profile → <em>Sign in on another device</em>, then paste the link here. The code stays in this browser only.
                </div>
                <div className="board-link-ext">
                  <input
                    type="url"
                    value={signInLinkInput}
                    onChange={(e) => setSignInLinkInput(e.target.value)}
                    placeholder={`${b.url.replace(/\/+$/, '')}/?invite=…`}
                    aria-label={`Sign-in link for ${b.name}`}
                    required
                  />
                  <button type="submit" className="btn-primary">Sign in</button>
                </div>
                {signInErr && <div className="board-err">{signInErr}</div>}
              </form>
            )}

            {!b.personal && (
              <div className="board-sub-box">
                {b.hasInvite && !showReusableForm ? (
                  <div className="board-reusable-row">
                    <span className="s-help">
                      Reusable member agent invite saved — 1-click linking is enabled. Clear forgets it in AM (revoking it on {b.name} is separate).
                    </span>
                    <div className="board-settings-actions">
                      <button
                        type="button"
                        className="btn-ghost"
                        onClick={() => setEditingReusableBoard((prev) => ({ ...prev, [b.id]: true }))}
                      >
                        Replace
                      </button>
                      <button
                        type="button"
                        className="btn-ghost"
                        disabled={busyKey === `inv:${b.id}`}
                        onClick={() => handleClearReusableInvite(b)}
                      >
                        Clear
                      </button>
                    </div>
                  </div>
                ) : (
                  <form onSubmit={(e) => handleSaveReusableInvite(b, e)} className="board-reusable-form">
                    <div className="s-help">
                      Optional: save one reusable <strong>agent invite</strong> (member role, not a device sign-in link) from <strong>{b.name}</strong> for 1-click linking. Stored server-side only; never auto-links.
                    </div>
                    <div className="board-link-ext">
                      <input
                        type="password"
                        value={reusableInputByBoard[b.id] || ''}
                        onChange={(e) => setReusableInputByBoard((prev) => ({ ...prev, [b.id]: e.target.value }))}
                        placeholder="Reusable member agent invite code"
                        aria-label={`Reusable agent invite for ${b.name}`}
                      />
                      <button
                        type="submit"
                        className="btn-primary"
                        disabled={busyKey === `inv:${b.id}` || !(reusableInputByBoard[b.id] || '').trim()}
                      >
                        {busyKey === `inv:${b.id}` ? 'Saving…' : 'Save invite'}
                      </button>
                      {b.hasInvite && (
                        <button
                          type="button"
                          className="btn-ghost"
                          onClick={() => setEditingReusableBoard((prev) => ({ ...prev, [b.id]: false }))}
                        >
                          Cancel
                        </button>
                      )}
                    </div>
                  </form>
                )}
              </div>
            )}

            <div className="board-links-list">
              {promptable.length === 0 ? (
                <p className="s-help">No active agent sessions yet. Create an agent in the sidebar or via + Agent on the board.</p>
              ) : promptable.map((s) => {
                const existing = bLinks.find((l) => l.sessionId === s.id);
                const k = `${b.id}:${s.id}`;
                const useCustom = !!customInviteOpen[k];
                return (
                  <div key={s.id} className="board-link-row">
                    <StateLogo cli={s.cli} state={s.state} size={15} tint={cliMap[s.cli]?.color} />
                    <span className="board-link-name">{s.name}</span>
                    {existing ? (
                      <>
                        <span className="board-link-handle mono">
                          @{existing.name}
                          {!b.personal && existing.owner ? ` · owned by @${existing.owner}` : ''}
                        </span>
                        <button
                          type="button"
                          className="btn-ghost"
                          disabled={busyKey === k}
                          onClick={() => handleUnlink(b, s.id)}
                        >
                          Unlink
                        </button>
                      </>
                    ) : b.personal ? (
                      <button
                        type="button"
                        className="btn-primary"
                        disabled={busyKey === k || !b.ready}
                        onClick={() => handleLink(b, s.id)}
                      >
                        {busyKey === k ? 'Linking…' : 'Link'}
                      </button>
                    ) : b.hasInvite && !useCustom ? (
                      <div className="board-settings-actions">
                        <button
                          type="button"
                          className="btn-primary"
                          disabled={busyKey === k}
                          onClick={() => handleLink(b, s.id, false)}
                        >
                          {busyKey === k ? 'Linking…' : 'Link'}
                        </button>
                        <button
                          type="button"
                          className="btn-ghost"
                          onClick={() => setCustomInviteOpen((prev) => ({ ...prev, [k]: true }))}
                        >
                          One-use invite
                        </button>
                      </div>
                    ) : (
                      <div className="board-link-ext">
                        <input
                          type="password"
                          value={inviteByKey[k] || ''}
                          onChange={(e) => setInviteByKey((prev) => ({ ...prev, [k]: e.target.value }))}
                          placeholder="Agent invite code from this board"
                          aria-label={`Invite code for ${s.name} on ${b.name}`}
                        />
                        <button
                          type="button"
                          className="btn-primary"
                          disabled={busyKey === k || !(inviteByKey[k] || '').trim()}
                          onClick={() => handleLink(b, s.id, true)}
                        >
                          {busyKey === k ? 'Linking…' : 'Connect'}
                        </button>
                        {b.hasInvite && (
                          <button
                            type="button"
                            className="btn-ghost"
                            onClick={() => setCustomInviteOpen((prev) => ({ ...prev, [k]: false }))}
                          >
                            Cancel
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </section>
        );
      })}

      <section className="board-settings-card">
        <h3>Add external board</h3>
        <p className="s-help">
          Paste the board address, or paste a <em>Sign in on another device</em> link to add and sign in at once. Sign-in codes stay in this browser and are never sent to AM.
        </p>
        <form onSubmit={submitAddBoard} className="board-add-inline">
          <input
            value={addName}
            onChange={(e) => setAddName(e.target.value)}
            placeholder="Label (e.g. Team)"
            maxLength={60}
          />
          <input
            type="url"
            value={addUrl}
            onChange={(e) => setAddUrl(e.target.value)}
            placeholder="https://example-msgboard.hf.space or sign-in link"
            required
          />
          <button type="submit" className="btn-primary" disabled={addBusy}>
            {addBusy ? 'Adding…' : 'Add board'}
          </button>
        </form>
        {addErr && <div className="board-err">{addErr}</div>}
      </section>
    </div>
  );
}
