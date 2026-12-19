import type { BoardInfo } from '../types';
import { boardEmbedUrl, boardOrigin, normalizedBoardUrl, type BoardSignInRequest } from './boardLink';
import { randomUUID } from './durableIntent';

// Never render free text sent by a board.
const boardErrors = ['expired', 'invalid', 'agent', 'already_signed_in', 'cancelled', 'unavailable'] as const;
type BoardError = typeof boardErrors[number];
export type SignInNotice = 'waiting' | 'join_required' | 'legacy' | 'unconfirmed'
  | 'interrupted' | 'unsupported' | 'failed' | 'ended' | BoardError;
export type SignInNotices = ReadonlyMap<string, SignInNotice>;

type Attempt = {
  id: string;
  url: string;
  code?: string;
  nonce?: string;
  phase: 'ready' | 'sent' | 'navigating' | 'loaded' | 'legacy';
  loads: number;
  timeout?: number;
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

  private finish(boardId: string, notice?: SignInNotice) {
    this.forget(boardId);
    this.show(boardId, notice);
  }

  cancel = (boardId: string) => this.finish(boardId);

  dispose = () => {
    for (const id of this.attempts.keys()) this.forget(id);
  };

  start({ boardId, cleanUrl, code }: BoardSignInRequest) {
    this.forget(boardId);
    this.attempts.set(boardId, {
      id: randomUUID(), url: cleanUrl, code, phase: 'ready', loads: 0,
      expiry: window.setTimeout(() => {
        // A legacy form may still be in use when AM stops tracking it.
        this.finish(boardId, this.notices.get(boardId) === 'legacy' ? 'legacy' : 'ended');
      }, 15 * 60_000),
    });
    this.show(boardId, 'waiting');
  }

  // Challenge only the current attempt. A reload or retry supersedes earlier
  // pings, and a spontaneous boot hello has no challenge to answer.
  ping(boardId: string, frame: Window, origin: string) {
    const a = this.attempts.get(boardId);
    const nonce = randomUUID();
    if (a?.phase === 'ready') a.nonce = nonce;
    frame.postMessage({ type: 'msgboard:ping', nonce }, origin);
  }

  loaded(boardId: string) {
    const a = this.attempts.get(boardId);
    if (!a) return;
    if (a.phase === 'ready') {
      delete a.nonce;
      return;
    }
    // A new document can't complete an in-memory attempt. For legacy navigation
    // only the first load after replace can report a signed-in interface.
    if (a.phase === 'sent') this.finish(boardId, 'interrupted');
    else if (++a.loads === 1) a.phase = 'loaded';
    else this.finish(boardId, 'legacy');
  }

  // Called only by BoardShell after checking both the frame window and its origin.
  receive(board: BoardInfo, frame: Window, data: Record<string, unknown>) {
    const a = this.attempts.get(board.id);
    if (!a || board.personal || normalizedBoardUrl(board) !== a.url) return;
    if (data.type === 'msgboard:hello' && data.version === 1) {
      if (a.phase === 'loaded') a.phase = 'legacy';
      if (a.phase !== 'ready' || !a.nonce) return;
      if (data.signIn !== undefined && data.nonce !== a.nonce) return;
      delete a.nonce;
      const code = a.code;
      delete a.code;
      try {
        if (Number.isSafeInteger(data.signIn) && Number(data.signIn) >= 1) {
          a.phase = 'sent';
          frame.postMessage({ type: 'am:sign-in', v: 1, attempt: a.id, code }, boardOrigin(board)!);
          // Only a dispatched protocol request has a bounded response time.
          a.timeout = window.setTimeout(() => this.show(board.id, 'unconfirmed'), 12_000);
        } else if (data.signIn === undefined) {
          a.phase = 'navigating';
          frame.location.replace(boardEmbedUrl(board, code));
          this.show(board.id, 'legacy');
          return 'navigating';
        } else {
          this.finish(board.id, 'unsupported');
        }
      } catch { this.finish(board.id, 'failed'); }
      return;
    }
    if (a.phase === 'legacy' && data.type === 'am:switch-visible' && data.visible === true) {
      this.cancel(board.id);
      return;
    }
    if (a.phase !== 'sent' || data.type !== 'msgboard:sign-in' || data.v !== 1 || data.attempt !== a.id) return;
    if (data.status === 'signed_in') this.cancel(board.id);
    if (data.status === 'error') {
      const code = (data.error as { code?: unknown } | undefined)?.code;
      this.finish(board.id, boardErrors.find(reason => reason === code) ?? 'failed');
    }
    if (data.status === 'join_required') {
      window.clearTimeout(a.timeout);
      this.show(board.id, 'join_required');
    }
  }
}
