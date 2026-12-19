import { useState } from 'react';
import type { BoardInfo } from '../types';
import type { SignInNotice } from '../lib/boardSignIn';
import { normalizedBoardUrl, parseBoardInput, type BoardSignInRequest } from '../lib/boardLink';

const reasons = {
  unconfirmed: 'If you’re still signed out, try a fresh link. The previous one may have been used.',
  interrupted: 'The board reloaded. Check whether you’re signed in before trying a fresh link.',
  unsupported: 'This board advertised an unsupported sign-in method.',
  failed: 'The sign-in attempt failed. Try a fresh link.',
  ended: 'AM stopped waiting after 15 minutes. Check the board before trying a fresh link.',
  expired: 'This link has expired. Get a fresh link.',
  invalid: 'This link is invalid or has already been used.',
  agent: 'This link is for an agent. Use a member invite or device sign-in link.',
  already_signed_in: 'You’re already signed in. Sign out on the board before switching accounts.',
  cancelled: 'Sign-in was cancelled on the board.',
  unavailable: 'The board could not complete sign-in. Check the board before trying again.',
};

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
  const legacy = notice === 'legacy';
  const retry = notice && notice !== 'waiting' && notice !== 'join_required';
  const editing = open && (!notice || retry);
  if (!notice && !settings) return null;

  return (
    <div className={notice ? 'board-signin board-signin-notice' : 'board-signin'}>
      {notice && !editing && (
        <div className="board-signin-text" role="status">
          <strong>{legacy ? 'Finish joining or signing in on the board…'
            : retry ? 'Sign-in not confirmed'
            : notice === 'join_required' ? 'Finish joining on the board' : 'Waiting for the board to confirm sign-in…'}</strong>
          {legacy ? <div>If you only see the sign-in page, try a fresh link.</div>
            : retry && <div>{reasons[notice]}</div>}
        </div>
      )}
      <div className="board-settings-actions">
        {(!notice || retry) && (
          <button type="button" className={legacy ? 'btn-ghost board-retry-secondary' : 'btn-ghost'} aria-expanded={open}
            onClick={() => { setError(''); setOpen(!open); }}>
            {open ? 'Close form' : retry ? 'Paste link again' : 'Join or sign in with link'}
          </button>
        )}
        {retry && !editing && <a className="btn-ghost" target="_blank" rel="noopener noreferrer" href={normalizedBoardUrl(board)!}>Open board separately</a>}
        {notice && !editing && <button type="button" className="btn-ghost" onClick={() => onCancel(board.id)}>{retry ? 'Dismiss' : 'Cancel'}</button>}
      </div>
      {editing && (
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
          {legacy ? <div className="board-link-help">Submitting a new link reloads the board and clears any unfinished join form.</div>
            : retry ? <div className="board-link-help">Paste a fresh invite or device sign-in link.</div> : <BoardLinkHelp />}
          <div className="board-link-ext">
            <input type="url" autoFocus autoComplete="off" spellCheck={false} required
              placeholder="Paste the full link" aria-label={`Join or sign-in link for ${board.name}`} />
            <button type="submit" className="btn-primary">{legacy ? 'Replace link' : 'Continue'}</button>
          </div>
          {error && <div className="board-err" role="alert">{error}</div>}
        </form>
      )}
    </div>
  );
}
