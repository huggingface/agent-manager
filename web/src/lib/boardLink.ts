import type { BoardInfo } from '../types';

export interface PendingBoardSignIn {
  boardId: string;
  cleanUrl: string;
  code: string | null;
  seq: number;
}

export interface PendingBoardAuthorize {
  boardId: string;
  seq: number;
}

export interface ParsedBoardInput {
  ok: true;
  cleanUrl: string;
  origin: string | null;
  suggestedName: string;
  inviteCode: string | null;
  hasKey: boolean;
}

export interface ParsedBoardInputError {
  ok: false;
  error: string;
}

const isLoopbackHost = (host: string) => host === '127.0.0.1' || host === 'localhost';

const invalidAddress = 'Enter a Space (owner/name) or an HTTPS board URL.';

function parseSpace(id: string, inviteCode: string | null): ParsedBoardInput | ParsedBoardInputError {
  const parts = id.split('/');
  if (parts.length !== 2 || parts.some((part) =>
    !/^[\w.-]{1,96}$/.test(part) || /^[.-]|[.-]$|\.\.|--|\.git$/i.test(part))) {
    return { ok: false, error: invalidAddress };
  }
  return { ok: true, cleanUrl: id, origin: null, suggestedName: parts[1], inviteCode, hasKey: inviteCode !== null };
}

/** Keep invites in the browser. Only send an id or a clean URL for resolution. */
export function parseBoardInput(raw: string): ParsedBoardInput | ParsedBoardInputError {
  const trimmed = String(raw || '').trim();
  if (!trimmed || /[\s\\]/.test(trimmed)) return { ok: false, error: invalidAddress };
  if (!/^https?:\/\//i.test(trimmed)) return parseSpace(trimmed, null);
  if (/^https?:\/\/\//i.test(trimmed) || /^https?:\/\/[^/?#]*@/i.test(trimmed)) {
    return { ok: false, error: invalidAddress };
  }
  let u: URL;
  try {
    u = new URL(trimmed);
  } catch {
    return { ok: false, error: invalidAddress };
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
  if (['huggingface.co', 'www.huggingface.co', 'hf.co'].includes(u.hostname)) {
    const match = /^https:\/\/(?:www\.)?(?:huggingface\.co|hf\.co)\/spaces\/([^/]+\/[^/]+)\/?$/i.exec(trimmed.split(/[?#]/)[0]);
    if (!match) return { ok: false, error: 'Use a Space URL like https://huggingface.co/spaces/owner/name.' };
    return parseSpace(match[1], inviteCode);
  }
  // Strip trailing /embed and trailing slashes; drop query and hash completely.
  let cleanPath = u.pathname.replace(/\/+$/, '');
  if (cleanPath.endsWith('/embed')) cleanPath = cleanPath.slice(0, -'/embed'.length);
  const cleanUrl = `${u.origin}${cleanPath}`;
  return { ok: true, cleanUrl, origin: u.origin, suggestedName: u.hostname, inviteCode, hasKey: inviteCode !== null };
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
