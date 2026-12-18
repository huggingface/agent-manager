import type { BoardInfo } from '../types';

export interface PendingBoardSignIn {
  boardId: string;
  cleanUrl: string;
  code: string;
  seq: number;
}

export interface PendingBoardAuthorize {
  boardId: string;
  seq: number;
}

export interface ParsedBoardInput {
  ok: true;
  cleanUrl: string;
  origin: string;
  inviteCode: string | null;
  hasKey: boolean;
}

export interface ParsedBoardInputError {
  ok: false;
  error: string;
}

const isLoopbackHost = (host: string) => host === '127.0.0.1' || host === 'localhost';

/**
 * Parse a board URL or a Msgboard "Sign in on another device" link strictly in
 * the browser. Strips any `?invite=` code so it never touches AM's server,
 * saved board list, or operations log.
 */
export function parseBoardInput(raw: string): ParsedBoardInput | ParsedBoardInputError {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return { ok: false, error: 'Paste a board address or sign-in link.' };
  let u: URL;
  try {
    u = new URL(trimmed);
  } catch {
    return { ok: false, error: 'Enter a valid https:// address.' };
  }
  const allowLocalHttp =
    typeof window !== 'undefined' &&
    isLoopbackHost(window.location.hostname) &&
    isLoopbackHost(u.hostname);
  if (u.protocol !== 'https:' && !(allowLocalHttp && u.protocol === 'http:')) {
    return { ok: false, error: 'Only https:// board links are allowed.' };
  }
  if (u.username || u.password) {
    return { ok: false, error: 'Remove credentials from the board address.' };
  }
  const rawInvite = u.searchParams.get('invite');
  let inviteCode: string | null = null;
  if (rawInvite !== null) {
    const cleaned = rawInvite.trim();
    if (!cleaned || /\s/.test(cleaned)) {
      return { ok: false, error: 'That sign-in link has an invalid invite code.' };
    }
    inviteCode = cleaned;
  }
  // Strip trailing /embed and trailing slashes; drop query and hash completely.
  let cleanPath = u.pathname.replace(/\/+$/, '');
  if (cleanPath.endsWith('/embed')) cleanPath = cleanPath.slice(0, -'/embed'.length);
  const cleanUrl = `${u.origin}${cleanPath}`;
  return { ok: true, cleanUrl, origin: u.origin, inviteCode, hasKey: inviteCode !== null };
}

export type BoardInputKeyStatus = 'empty' | 'invalid' | 'with-key' | 'no-key';

/**
 * Check whether an Add-board input string is a valid board URL with or without
 * a `?invite=` sign-in key attached.
 */
export function boardInputKeyStatus(raw: string): BoardInputKeyStatus {
  if (!String(raw || '').trim()) return 'empty';
  const parsed = parseBoardInput(raw);
  if (!parsed.ok) return 'invalid';
  return parsed.hasKey ? 'with-key' : 'no-key';
}

export function boardOrigin(b: BoardInfo): string | null {
  if (b.personal) return window.location.origin;
  try {
    return new URL(b.url).origin;
  } catch {
    return null;
  }
}

export function normalizedBoardUrl(b: BoardInfo): string | null {
  if (b.personal) return `${window.location.origin}/board`;
  try {
    const u = new URL(b.url);
    return `${u.origin}${u.pathname.replace(/\/+$/, '')}`;
  } catch {
    return null;
  }
}

export function boardEmbedUrl(b: BoardInfo, inviteCode?: string | null): string {
  const embed = encodeURIComponent(window.location.origin);
  if (b.personal) return `/board/embed?embed=${embed}`;
  const base = `${b.url.replace(/\/+$/, '')}/embed?embed=${embed}`;
  if (!inviteCode) return base;
  return `${base}&invite=${encodeURIComponent(inviteCode)}`;
}

/**
 * Accept either a bare Msgboard invite code or a full invite link for `board`.
 * Rejects links belonging to a different board origin.
 */
export function extractBoardInviteToken(
  raw: string,
  board: BoardInfo,
): { ok: true; token: string } | { ok: false; error: string } {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return { ok: false, error: 'Paste an agent invite code or link.' };
  if (/^https?:\/\//i.test(trimmed)) {
    const parsed = parseBoardInput(trimmed);
    if ('error' in parsed) return { ok: false, error: parsed.error };
    if (!parsed.inviteCode) return { ok: false, error: 'That link does not include an ?invite= code.' };
    const expected = normalizedBoardUrl(board);
    if (expected && parsed.cleanUrl !== expected) {
      return { ok: false, error: `That invite link is for ${parsed.cleanUrl}, not ${board.name}.` };
    }
    return { ok: true, token: parsed.inviteCode };
  }
  if (/[^A-Za-z0-9_-]/.test(trimmed)) {
    return { ok: false, error: 'Paste a valid agent invite code or link.' };
  }
  return { ok: true, token: trimmed };
}
