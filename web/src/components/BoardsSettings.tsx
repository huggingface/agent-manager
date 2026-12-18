import { useState } from 'react';
import * as api from '../api';
import {
  boardInputKeyStatus,
  extractBoardInviteToken,
  normalizedBoardUrl,
  parseBoardInput,
  type PendingBoardSignIn,
} from '../lib/boardLink';
import type { BoardInfo, BoardLink, Cli, Session } from '../types';

export default function BoardsSettings({
  boards,
  links,
  onChanged,
  onSignInBoard,
  onAuthorizeBoard,
}: {
  boards: BoardInfo[];
  links: BoardLink[];
  sessions?: Session[];
  cliMap?: Record<string, Cli>;
  onChanged: () => void;
  onSignInBoard: (req: Omit<PendingBoardSignIn, 'seq'>) => void;
  onAuthorizeBoard?: (boardId: string) => void;
}) {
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
        const linkedCount = links.filter((l) => l.boardId === b.id).length;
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
                  Open <strong>{b.name}</strong> in a normal tab → <strong>Settings → Personal</strong> (or click your name in the bottom left) → <em>Sign in on another device</em>, then paste the link here. The code stays in this browser only.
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
                {showReusableForm ? (
                  <form onSubmit={(e) => handleSaveReusableInvite(b, e)} className="board-reusable-form">
                    <div className="s-help">
                      <strong>Manual member agent invite</strong> — fallback for older boards or manual setup. Paste a reusable member agent invite created by your account on {b.name}.
                    </div>
                    <div className="board-link-ext">
                      <input
                        type="password"
                        autoComplete="off"
                        value={reusableInputByBoard[b.id] || ''}
                        onChange={(e) => setReusableInputByBoard((prev) => ({ ...prev, [b.id]: e.target.value }))}
                        placeholder="Paste reusable agent invite link or code"
                        aria-label={`Reusable agent invite for ${b.name}`}
                        required
                      />
                      <button type="submit" className="btn-primary" disabled={busyKey === `inv:${b.id}`}>
                        Save invite
                      </button>
                      <button
                        type="button"
                        className="btn-ghost"
                        onClick={() => setEditingReusableBoard((prev) => ({ ...prev, [b.id]: false }))}
                      >
                        Cancel
                      </button>
                    </div>
                  </form>
                ) : b.hasInvite ? (
                  <div className="board-reusable-row">
                    <span className="s-help">
                      1-click agent linking enabled. Clear forgets the saved invite in AM (revoking it on {b.name} is separate).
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
                  <div className="board-reusable-row">
                    <span className="s-help">
                      1-click agent linking not set up yet — allow it in one click on {b.name}, or click <strong>+ Agents</strong> there.
                    </span>
                    <div className="board-settings-actions">
                      {onAuthorizeBoard && (
                        <button
                          type="button"
                          className="btn-primary"
                          onClick={() => onAuthorizeBoard(b.id)}
                        >
                          Allow in {b.name}
                        </button>
                      )}
                      <button
                        type="button"
                        className="btn-ghost"
                        onClick={() => setEditingReusableBoard((prev) => ({ ...prev, [b.id]: true }))}
                      >
                        Paste invite manually
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}

            <div className="s-help">
              {linkedCount === 0
                ? 'No AM agents linked yet — add or link agents from + Agents on this board.'
                : `${linkedCount} AM agent${linkedCount === 1 ? '' : 's'} linked — manage agents from + Agents on this board.`}
            </div>
          </section>
        );
      })}

      <section className="board-settings-card">
        <h3>Add external board</h3>
        <p className="s-help">
          Paste a board URL — or paste a <em>Sign in on another device</em> link (with <code>?invite=…</code>) to add the board and sign in here in one step. On that board, find it in <strong>Settings → Personal</strong> (or click your name in the bottom left). The sign-in code stays in this browser only and is never sent to AM&apos;s server.
        </p>
        <form className="board-add-inline" onSubmit={submitAddBoard}>
          <input
            type="text"
            placeholder="Label (e.g. Team)"
            value={addName}
            onChange={(e) => setAddName(e.target.value)}
            maxLength={40}
          />
          <input
            type="url"
            placeholder="https://… or https://…/?invite=…"
            value={addUrl}
            onChange={(e) => setAddUrl(e.target.value)}
            required
          />
          <button type="submit" className="btn-primary" disabled={addBusy}>
            {addBusy ? 'Adding…' : 'Add board'}
          </button>
        </form>
        {boardInputKeyStatus(addUrl) === 'no-key' && (
          <div className="board-key-warn" role="status">
            No <code>?invite=</code> sign-in key in this link — the board will be added, and you&apos;ll sign in on its tab (or paste a <em>Sign in on another device</em> link to sign in in one step).
          </div>
        )}
        {addErr && <div className="board-err" role="alert">{addErr}</div>}
      </section>
    </div>
  );
}
