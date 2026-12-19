import type { BoardInfo } from '../types';
import { boardEmbedUrl, boardOrigin, normalizedBoardUrl, type BoardSignInRequest } from './boardLink';

export type SignInNotice = 'waiting' | 'join_required' | 'unconfirmed';
export type SignInNotices = ReadonlyMap<string, SignInNotice>;

type Attempt = {
  id: string;
  url: string;
  code?: string;
  phase: 'ready' | 'sent' | 'navigating' | 'loaded' | 'legacy';
  timeout: number;
  expiry: number;
};

// One attempt per board. Only display state goes into React. A late reply can
// resolve an ambiguous timeout, but a reload or repeated hello never resends.
export class BoardSignIns {
  private attempts = new Map<string, Attempt>();
  private notices = new Map<string, SignInNotice>();

  constructor(private publish: (notices: SignInNotices) => void) {}

  private show(boardId: string, notice?: SignInNotice) {
    if (notice) this.notices.set(boardId, notice);
    else this.notices.delete(boardId);
    this.publish(new Map(this.notices));
  }

  private forget(boardId: string) {
    const a = this.attempts.get(boardId);
    if (!a) return;
    window.clearTimeout(a.timeout);
    window.clearTimeout(a.expiry);
    this.attempts.delete(boardId);
  }

  cancel = (boardId: string) => {
    this.forget(boardId);
    this.show(boardId);
  };

  dispose = () => {
    for (const id of this.attempts.keys()) this.forget(id);
  };

  start({ boardId, cleanUrl, code }: BoardSignInRequest) {
    this.forget(boardId);
    this.attempts.set(boardId, {
      id: crypto.randomUUID(), url: cleanUrl, code, phase: 'ready',
      timeout: window.setTimeout(() => {
        const a = this.attempts.get(boardId);
        if (a?.phase === 'ready') this.forget(boardId);
        this.show(boardId, 'unconfirmed');
      }, 12_000),
      expiry: window.setTimeout(() => {
        this.forget(boardId);
        this.show(boardId, 'unconfirmed');
      }, 15 * 60_000),
    });
    this.show(boardId, 'waiting');
  }

  loaded(boardId: string) {
    const a = this.attempts.get(boardId);
    if (a?.phase === 'navigating') a.phase = 'loaded';
  }

  // Called only by BoardShell after checking both the frame window and its origin.
  receive(board: BoardInfo, frame: Window, data: Record<string, unknown>) {
    const a = this.attempts.get(board.id);
    if (!a || board.personal || normalizedBoardUrl(board) !== a.url) return;
    const fail = () => {
      this.forget(board.id);
      this.show(board.id, 'unconfirmed');
    };
    if (data.type === 'msgboard:hello' && data.version === 1) {
      if (a.phase === 'loaded') a.phase = 'legacy';
      if (a.phase !== 'ready') return;
      const code = a.code;
      delete a.code;
      try {
        if (data.signIn === 1) {
          a.phase = 'sent';
          frame.postMessage({ type: 'am:sign-in', v: 1, attempt: a.id, code }, boardOrigin(board)!);
        } else if (data.signIn === undefined) {
          // Only legacy boards require the existing one-use embed navigation.
          a.phase = 'navigating';
          frame.location.replace(boardEmbedUrl(board, code));
        } else {
          // An unknown version must not downgrade to a URL containing the code.
          fail();
        }
      } catch { fail(); }
      return;
    }
    if (a.phase === 'legacy' && data.type === 'am:switch-visible' && data.visible === true) {
      this.cancel(board.id);
      return;
    }
    if (a.phase !== 'sent' || data.type !== 'msgboard:sign-in' || data.v !== 1 || data.attempt !== a.id) return;
    if (data.status === 'signed_in') this.cancel(board.id);
    if (data.status === 'error') fail();
    if (data.status === 'join_required') {
      window.clearTimeout(a.timeout);
      this.show(board.id, 'join_required');
    }
  }
}
