import { useMemo, useState } from 'react';
import * as api from '../api';
import type { BoardInfo, BoardLink, Cli, Session } from '../types';
import { isPassive, isRemote } from '../types';
import StateLogo from './StateLogo';

export default function BoardsSettings({
  boards,
  links,
  sessions,
  cliMap,
  onChanged,
}: {
  boards: BoardInfo[];
  links: BoardLink[];
  sessions: Session[];
  cliMap: Record<string, Cli>;
  onChanged: () => void;
}) {
  const [inviteByKey, setInviteByKey] = useState<Record<string, string>>({});
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const [addName, setAddName] = useState('');
  const [addUrl, setAddUrl] = useState('');
  const [addBusy, setAddBusy] = useState(false);
  const [addErr, setAddErr] = useState<string | null>(null);

  const promptable = useMemo(
    () => sessions.filter((s) => !isPassive(s.cli) && s.cli !== 'shell' && !isRemote(s.cli) && !s.archivedAt),
    [sessions],
  );

  const handleLink = async (board: BoardInfo, sessionId: string) => {
    const k = `${board.id}:${sessionId}`;
    setErr(null);
    setBusyKey(k);
    try {
      const code = (inviteByKey[k] || '').trim();
      await api.linkBoardSession(board.id, sessionId, board.personal ? undefined : { inviteCode: code });
      setInviteByKey((prev) => ({ ...prev, [k]: '' }));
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
    setAddBusy(true);
    try {
      await api.addBoard(addName.trim(), addUrl.trim());
      setAddName('');
      setAddUrl('');
      onChanged();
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
                <button
                  type="button"
                  className="btn-ghost"
                  disabled={busyKey === `rm:${b.id}`}
                  onClick={() => handleRemoveBoard(b)}
                >
                  Remove
                </button>
              )}
            </div>

            <div className="board-links-list">
              {promptable.length === 0 ? (
                <p className="s-help">No active agent sessions yet. Create an agent in the sidebar first.</p>
              ) : promptable.map((s) => {
                const existing = bLinks.find((l) => l.sessionId === s.id);
                const k = `${b.id}:${s.id}`;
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
                    ) : (
                      <div className="board-link-ext">
                        <input
                          value={inviteByKey[k] || ''}
                          onChange={(e) => setInviteByKey((prev) => ({ ...prev, [k]: e.target.value }))}
                          placeholder="Agent invite code from this board"
                          aria-label={`Invite code for ${s.name} on ${b.name}`}
                        />
                        <button
                          type="button"
                          className="btn-primary"
                          disabled={busyKey === k || !(inviteByKey[k] || '').trim()}
                          onClick={() => handleLink(b, s.id)}
                        >
                          {busyKey === k ? 'Linking…' : 'Connect'}
                        </button>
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
        <p className="s-help">Connect another Msgboard Space as a tab. You sign in to it directly with its own account.</p>
        <form onSubmit={submitAddBoard} className="board-add-inline">
          <input
            value={addName}
            onChange={(e) => setAddName(e.target.value)}
            placeholder="Label (e.g. Team)"
            maxLength={60}
            required
          />
          <input
            type="url"
            value={addUrl}
            onChange={(e) => setAddUrl(e.target.value)}
            placeholder="https://example-msgboard.hf.space"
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
