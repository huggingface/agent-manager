import { useState } from 'react';
import type { BoardInfo } from '../types';
import type { SignInNotice } from '../lib/boardSignIn';
import { normalizedBoardUrl, parseBoardInput, type BoardSignInRequest } from '../lib/boardLink';

export const linkLabel = 'Join or sign in with link';

export function BoardLinkHelp() {
  return (
    <div className="board-link-help">
      A first-time invite opens the join form. Already a member? Use a <strong>Sign in on another device</strong> link
      from Settings → Personal. It works once within 15 minutes.
      <span className={window.self === window.top ? 'board-phone-tip' : ''}> On mobile or in the Hub, join on the board’s own page first, then paste a fresh sign-in link here.</span>
    </div>
  );
}

export function MissingBoardCode() {
  return (
    <div className="board-key-warn" role="status">
      No invite code found. This address adds the board only. Paste the full link with <code>?invite=</code> to join or sign in.
    </div>
  );
}

export function BoardSignIn({
  board, notice, onSignIn, onCancel, settings = false,
}: {
  board: BoardInfo;
  notice?: SignInNotice;
  onSignIn: (req: BoardSignInRequest) => void;
  onCancel: (id: string) => void;
  settings?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [error, setError] = useState('');
  const retry = notice === 'unconfirmed';
  if (!notice && !settings) return null;

  return (
    <div className={notice ? 'board-signin board-signin-notice' : 'board-signin'}>
      {notice && (
        <div className="board-signin-text" role="status">
          <strong>{retry ? 'Board added — sign-in not confirmed'
            : notice === 'join_required' ? 'Finish joining on the board' : 'Waiting for the board to confirm sign-in…'}</strong>
          {retry && <div>If you’re still signed out, try a fresh link. The previous one may have been used.</div>}
        </div>
      )}
      <div className="board-settings-actions">
        {(!notice || retry) && (
          <button type="button" className="btn-ghost" aria-expanded={open}
            onClick={() => { setError(''); setOpen(!open); }}>
            {open ? 'Close form' : retry ? 'Paste link again' : linkLabel}
          </button>
        )}
        {retry && <a className="btn-ghost" target="_blank" rel="noopener noreferrer" href={normalizedBoardUrl(board)!}>Open board separately</a>}
        {notice && <button type="button" className="btn-ghost" onClick={() => onCancel(board.id)}>{retry ? 'Dismiss' : 'Cancel'}</button>}
      </div>
      {open && (!notice || retry) && (
        <form className="board-sub-box" onSubmit={(e) => {
          e.preventDefault();
          const input = e.currentTarget.querySelector('input')!;
          const parsed = parseBoardInput(input.value);
          if ('error' in parsed) return setError(parsed.error);
          if (!parsed.inviteCode) return setError('Paste the full join or sign-in link with ?invite= and its code.');
          if (parsed.cleanUrl !== normalizedBoardUrl(board)) return setError('This link belongs to a different board.');
          setOpen(false);
          onSignIn({ boardId: board.id, cleanUrl: parsed.cleanUrl, code: parsed.inviteCode });
        }}>
          <BoardLinkHelp />
          <div className="board-link-ext">
            <input type="url" autoFocus autoComplete="off" spellCheck={false} required
              placeholder="Paste the full link" aria-label={`Join or sign-in link for ${board.name}`} />
            <button type="submit" className="btn-primary">Continue</button>
          </div>
          {error && <div className="board-err" role="alert">{error}</div>}
        </form>
      )}
    </div>
  );
}
