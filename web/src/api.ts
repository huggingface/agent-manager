import { withDurableIntent } from './lib/durableIntent';
import {withCreationIntent} from './lib/creationIntent';
import type { BoardInfo, BoardLink, Cli, Group, LaunchChoice, MoveTarget, RemoteInfo, RemoteMessage, Session, SessionState, Tree } from './types';
import { ApiError, connectionError, decodeJsonText, decodeResponse } from './apiResponse';
export { ApiError } from './apiResponse';
import { requestHeaders } from './requestIntent';
import { announceLock, type LockStatus } from './lib/lockStatus';
import { EDGE_REFUSED, isEdgeRefusal } from './lib/edgeRefusal';

const HEADERS = { 'content-type': 'application/json' };
// A refused-because-locked answer is the same on every route: 403 with
// {error:'locked', reason}. Any helper that sees one tells the app, so the lock
// screen appears on the next poll that hits it rather than on a dedicated timer.
const noteLockedResponse = (r: Response) => {
  if (r.status !== 403) return;
  r.clone().json().then((b) => {
    if (b && b.error === 'locked') announceLock({ reason: b.reason ?? null, bucket: b.bucket ?? null, seq: typeof b.seq === 'number' ? b.seq : null, boot: typeof b.boot === 'string' ? b.boot : null });
  }).catch(() => {});
};
// The browser is the single human operator. Stamp every state-changing request
// in one place so new API helpers cannot accidentally create unattributed work.
const fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
  const request = input instanceof Request ? input : undefined;
  const method = String(init?.method || request?.method || 'GET').toUpperCase();
  const headers = requestHeaders(init?.headers || request?.headers, method);
  const r = await globalThis.fetch(input, { ...init, headers }).catch((error) => { throw connectionError(error); });
  noteLockedResponse(r);
  return r;
};
const json = (r: Response) => decodeResponse(r);
const jsonOrError = json;

export const getClis = (): Promise<Cli[]> => fetch('/api/clis').then(json);
export const getTree = (signal?: AbortSignal): Promise<Tree> => fetch('/api/tree', { signal }).then(json);

// Hide a group (or one agent) from the Overview. `ref` is a tree ref — `g:<id>`
// or `s:<id>`. Persisted server-side, so it holds on every device.
export const setOverviewHidden = (ref: string, hidden: boolean): Promise<{ hidden: string[] }> =>
  fetch('/api/overview/hidden', { method: 'POST', headers: HEADERS, body: JSON.stringify({ ref, hidden }) }).then(json);

// path: '.' = the workspaces root; anything else is a workspace-relative dir.
const normalizePath = (path?: string) => (path && path.trim() ? path : '.');
// Quickstart: create at the workspaces root, boot the CLI, and type the prompt
// as soon as it's up — all server-side, no waiting in the UI.
export const quickStart = (
  cli: string,
  prompt: string,
  name = '',
  path = '.',
  launch: LaunchChoice = {},
  boards?: { personal?: boolean },
): Promise<Session> =>
  createRequest({
    cli,
    name: name || undefined,
    path: path || '.',
    prompt: prompt || undefined,
    ...(boards ? { boards } : {}),
    ...launch,
  });

// The name this cli would get if created now. Used to prefill the create
// panel; the panel only SENDS a name when the operator edits it, so the server
// still decides for an untouched field.
export const nextName = (cli: string): Promise<{ cli: string; name: string }> =>
  fetch(`/api/next-name?cli=${encodeURIComponent(cli)}`).then(json);

const createRequest = (payload: {
  cli: string;
  name?: string;
  groupId?: string;
  path: string;
  prompt?: string;
  boards?: { personal?: boolean };
} & LaunchChoice): Promise<Session> => {
  const send = (requestId?: string) => fetch('/api/sessions', {method:'POST',headers:HEADERS,body:JSON.stringify({...payload,...(requestId?{requestId}:{})})}).then(json);
  return payload.cli==='codex' ? withCreationIntent(payload,send) : send();
};

export const createSession = (
  name: string,
  cli: string,
  groupId?: string,
  path?: string,
  launch: LaunchChoice = {},
  boards?: { personal?: boolean },
): Promise<Session> =>
  createRequest({ name, cli, groupId, path: normalizePath(path), ...(boards ? { boards } : {}), ...launch });

export const listFolders = (p = ''): Promise<{ path: string; folders: string[] }> =>
  fetch(`/api/folders?path=${encodeURIComponent(p)}`).then(json);

export const reconnectSession = (id: string, recoveryKey: string) => fetch(`/api/sessions/${encodeURIComponent(id)}/reconnect`, {method:'POST',headers:HEADERS,body:JSON.stringify({recoveryKey})}).then(json);
export const interruptSession = (id: string, turnId: string): Promise<{ok: boolean; requested: boolean; turnId: string}> =>
  fetch(`/api/sessions/${encodeURIComponent(id)}/interrupt`, {method:'POST',headers:HEADERS,body:JSON.stringify({turnId})}).then(json);

// Lift a failed delivery's red mark (Session.deliveryError) by hand.
export const dismissDeliveryError = (id: string) =>
  fetch(`/api/sessions/${encodeURIComponent(id)}/delivery-error/dismiss`, { method: 'POST' }).then(json);

export const stopSession = (id: string) =>
  fetch(`/api/sessions/${id}/stop`, { method: 'POST' }).then(json);

// Shared tasks are hidden in AM and continue running. Legacy sessions stop.
export const archiveSession = (id: string) =>
  fetch(`/api/sessions/${id}/archive`, { method: 'POST' }).then(json);

export const unarchiveSession = (id: string) =>
  fetch(`/api/sessions/${id}/unarchive`, { method: 'POST' }).then(json);

// Pinning: keeps a session or a whole group above the sidebar's rule, and out of
// the idle window's reach. One call per direction rather than a toggle, so a
// double click or a stale row cannot flip it to the opposite of what was on
// screen.
export const pinSession = (id: string, pinned: boolean) =>
  fetch(`/api/sessions/${id}/${pinned ? 'pin' : 'unpin'}`, { method: 'POST' }).then(json);

export const pinGroup = (id: string, pinned: boolean) =>
  fetch(`/api/groups/${id}/${pinned ? 'pin' : 'unpin'}`, { method: 'POST' }).then(json);

// Keeps the server's own words: refusing to delete a session that is not
// archived is an ordinary, explainable answer, not a failure.
export const deleteSession = (id: string) =>
  fetch(`/api/sessions/${id}`, { method: 'DELETE' }).then(jsonOrError);

export const renameSession = (id: string, name: string) =>
  fetch(`/api/sessions/${id}`, { method: 'PUT', headers: HEADERS, body: JSON.stringify({ name }) }).then(json);

export const createGroup = (name: string, path?: string): Promise<Group> =>
  fetch('/api/groups', { method: 'POST', headers: HEADERS, body: JSON.stringify(path !== undefined ? { name, path } : { name }) }).then(json);

export const renameGroup = (id: string, name: string) =>
  fetch(`/api/groups/${id}`, { method: 'PUT', headers: HEADERS, body: JSON.stringify({ name }) }).then(json);

// Generic group patch: pane order (sessionIds) and/or tile layout (null = auto).
export const updateGroup = (id: string, patch: { sessionIds?: string[]; layout?: { cols: number; rows: number } | null; path?: string | null }) =>
  fetch(`/api/groups/${id}`, { method: 'PUT', headers: HEADERS, body: JSON.stringify(patch) }).then(json);

export const deleteGroup = (id: string) =>
  fetch(`/api/groups/${id}`, { method: 'DELETE' }).then(json);

export const move = (ref: string, to: MoveTarget) =>
  fetch('/api/move', { method: 'POST', headers: HEADERS, body: JSON.stringify({ ref, to }) }).then(json);

// Agent-state checkpoints that are not getting through; null when all are.
// See server/src/checkpoint-health.js.
export interface CheckpointHealth {
  adapters: {
    adapter: string; failures: number; since: number | null; lastSuccessAt: number | null;
    rc: number | null; pending: number; untested: number; copied: number; reason: string | null; paths: string | null;
  }[];
  stalled: { lastPassAt: number } | null;
  log: string;
}
// Local disk free space / next-boot restore headroom warning; null when healthy.
// See server/src/disk-health.js.
export interface DiskHealth {
  lowDisk: boolean; bootRisk: boolean;
  freeBytes: number; totalBytes: number; warnFreeBytes: number; usedBytes: number;
  stateBytes: number | null; bootPeakBytes: number | null; bootFreeBytes: number | null;
  source: 'space-quota' | 'statfs'; checkedAt: number;
}
/** Will this survive a restart? See server/src/storage.js. */
export interface StorageStatus { persistent: boolean; dataDir: string; reason: string }
export interface Info {
  dataDir?: string;
  storage?: StorageStatus;
  home?: string;
  spaceId: string | null;
  spaceHost: string | null;
  engine?: string;
  ghostty?: boolean;
  locked: boolean;
  lockReason: string | null;
  lockBucket: string | null;
  visibility?: LockStatus;
  canRelaunch?: boolean;
  secrets?: string[];
  bucketUnverified?: boolean;
  checkpoint?: CheckpointHealth | null;
  disk?: DiskHealth | null;
  welcomeSeen?: boolean;
  demoMode?: boolean;
  /** Only on a dev-preview Space (AM_DEV_PREVIEW=1); absent everywhere else. */
  devPreview?: DevPreviewSummary;
}
// The lock status reads tell HF's edge refusing an unsigned request (the Space
// was made private under an open tab) from AM's own answers: lib/edgeRefusal.ts.
const status = (r: Response) => {
  if (isEdgeRefusal(r)) {
    void r.body?.cancel().catch(() => {});
    throw new ApiError('Hugging Face refused this request: the Space may have just been made private.', r.status, EDGE_REFUSED);
  }
  return json(r);
};
export const getInfo = (): Promise<Info> => fetch('/api/info').then(status);
// Public-safe lock status alone; what the locked page polls.
export const getVisibility = (): Promise<LockStatus> => fetch('/api/visibility').then(status);

export const dismissWelcome = () => fetch('/api/welcome/seen', { method: 'POST' }).then(json);

export const setDemo = (active: boolean): Promise<{ ok: boolean; active: boolean }> =>
  fetch('/api/demo', { method: 'POST', headers: HEADERS, body: JSON.stringify({ active }) }).then(json);

// ---- dev preview (only exists when the Space sets AM_DEV_PREVIEW=1) ----
export interface DevPreviewPr {
  number: number; sha: string; title?: string; author?: string; draft?: boolean; url?: string;
  /** The author's current permission on the repo (write, maintain, admin, read…), or null if it could not be read; and the repo the head branch is on. */
  permission?: string | null; headRepo?: string | null; fork?: boolean;
  /** The server's eligibility rule (dev-preview.js ineligible()); refusal says why not. */
  allowed?: boolean; refusal?: string;
}
export interface DevPreviewRunning {
  kind: 'main' | 'prs' | 'unknown'; label: string; id: string; image?: boolean;
  base?: string; prs: DevPreviewPr[]; merged?: string; builtAt?: string;
}
export interface DevPreviewJob {
  id: string; kind: 'switch' | 'rollback'; source: string;
  state: 'running' | 'done' | 'failed' | 'refused'; step: string;
  steps: { name: string; ms: number }[]; startedAt: number; finishedAt: number | null;
  error: string | null; prs: DevPreviewPr[]; restarting: boolean;
  rebuild: { file: string; why: string }[] | null;
  conflict: { pr: number; onto: string; files: string[] } | null;
}
export interface DevPreviewSummary {
  repo: string; supervised: boolean;
  /** The build this server process loaded — the code answering right now. */
  running: DevPreviewRunning;
  /** True between a swap and the restart into it; `next` is that build. */
  restartPending: boolean; next: DevPreviewRunning | null;
  selected: { base?: string; prs: DevPreviewPr[] };
  job: DevPreviewJob | null;
  crashed: { at: string; detail: string } | null;
}
// The calls themselves live in lib/devPreviewApi.ts, a lazy chunk: only a
// dev-preview Space ever makes them, and the entry has no room to spare.
export { fetch as amFetch, json as amJson };

export const relaunchSpace = (): Promise<{ ok: boolean; reason?: string }> =>
  fetch('/api/relaunch', { method: 'POST' }).then(json);

// ---- app self-update from the upstream repo ----
export interface UpdateCheck {
  ok: boolean; reason?: string; source?: string; sourceUrl?: string;
  current?: string | null; latest?: string | null; behind?: boolean; canUpdate?: boolean;
  /** The upstream commit this Space's last tree deploy carried, if any. */
  deployed?: string | null;
}
export const checkUpdate = (): Promise<UpdateCheck> => fetch('/api/update/check').then(json);
export const runUpdate = (): Promise<{ ok: boolean; reason?: string; detail?: string; upToDate?: boolean }> =>
  fetch('/api/update', { method: 'POST' }).then(json);

// ---- installing the latest agent CLIs in place (no Space rebuild) ----
export type CliUpdateState =
  | 'idle' | 'pending' | 'installing' | 'restarting'
  | 'updated' | 'installed' | 'current' | 'failed';
export interface CliUpdatePane { id: string; name: string; state: string }
export interface CliUpdateItem {
  id: string; label: string; bin: string; npm: string;
  state: CliUpdateState;
  /** Version before the install, and after it. */
  from: string | null;
  to: string | null;
  error: string | null;
  installedAt: number | null;
  startedAt: number | null;
  finishedAt: number | null;
  /** Panes updating THIS CLI would restart, live — the warning before pressing. */
  willRestart: CliUpdatePane[];
  /** Panes it did restart, and whether each came back. */
  restarted: { id: string; name: string; was: string; ok: boolean; error: string | null }[];
}
export interface CliUpdateStatus {
  /** The CLI being installed right now, if any. One at a time. */
  runningId: string | null;
  prefix: string | null;
  installScript: string;
  persistSnippet: string;
  /** Agent CLIs that did not arrive through npm, with the reason. */
  excluded: { id: string; label: string; reason: string }[];
  items: CliUpdateItem[];
  /** Panes still on a replaced binary. Normally empty. */
  stale: { id: string; name: string; cli: string; state: string }[];
}
export const getCliUpdate = (): Promise<CliUpdateStatus> => fetch('/api/clis/update').then(json);
export const runCliUpdate = (id: string): Promise<CliUpdateStatus> =>
  fetch('/api/clis/update', { method: 'POST', headers: HEADERS, body: JSON.stringify({ id }) }).then(json);

export interface AmConfig {
  artifacts: { enabled: boolean; space: string; visibility: 'public' | 'private' };
  jobs: { askAboveUsd: number };
  archive: { after: 'week' | 'month' | 'never' };
  // After a restart, sessions that were running come back if you prompted them
  // within `days` (or had work still in flight).
  revive: { enabled: boolean; days: 1 | 3 | 7; continue: boolean };
  // excludeVersion: how many groups of later-shipped defaults `exclude` has been
  // offered; sent back on save so a removed default stays removed.
  defaultArtifactsSpace?: string;
  /** Revision of the committed bytes. Send it back to replace them. */
  rev?: string | null;
  /** Why the saved file could not be read. Nothing may be written over it. */
  readError?: string | null;
  /** The generated environment skill: saving settings and telling the agents
   *  about them are different states, and this is the second one. */
  derived?: DerivedStatus;
}
export interface DerivedStatus { pending: boolean; error: string | null; at: number | null }

// A settings write that was refused because the ground moved: the server says
// which revision is actually stored and what is in it, so the client can show
// the difference instead of guessing — and never force its own copy over it
// without being told to.
export class SettingsConflict extends Error {
  code: 'stale' | 'base-required' | 'unreadable';
  rev: string | null;
  value: unknown;
  constructor(message: string, code: SettingsConflict['code'], rev: string | null, value: unknown) {
    super(message);
    this.name = 'SettingsConflict';
    this.code = code;
    this.rev = rev;
    this.value = value;
  }
}

// Settings writes share one shape: whole-resource replacement, guarded by the
// revision being replaced (`base`), the way the file editor's save is guarded by
// its content tag. A 409 is a conflict to show, not a failure to retry blindly.
const settingsWrite = async (route: string, body: unknown, base: string | null) => {
  const r = await fetch(`${route}${base ? `?base=${encodeURIComponent(base)}` : ''}`, {
    method: 'PUT', headers: HEADERS, body: JSON.stringify(body),
  });
  const payload = await r.json().catch(() => ({} as any));
  if (r.status === 409) {
    throw new SettingsConflict(payload.error || 'these settings changed elsewhere',
      payload.code || 'stale', payload.rev ?? null, payload.value ?? null);
  }
  if (!r.ok) {
    const failedPath = Array.isArray(payload.details)
      ? payload.details.find((detail: any) => detail?.field === 'path' && typeof detail.message === 'string')?.message
      : null;
    // 5xx prose is intentionally generic. The relative filename is its safe,
    // structured diagnostic and tells the operator which settings resource to
    // inspect without exposing an absolute container path.
    throw new Error(failedPath ? `${failedPath} could not be saved.` : (payload.error || `${r.status}`));
  }
  return payload;
};

// The outcome of the work a save sets off, asked for on its own. A save's
// response can only say "started": the derived update runs after it.
export const getDerivedStatus = (): Promise<DerivedStatus> => fetch('/api/settings/derived').then(json);
export const getConfig = (): Promise<AmConfig> => fetch('/api/config').then(json);
export const saveConfig = (c: AmConfig, base: string | null): Promise<AmConfig & { ok: true }> =>
  settingsWrite('/api/config', c, base);

// ---- durable scheduled prompts ----
export type CronState = 'running' | 'stopped';
export interface CronJob {
  id: string;
  name: string;
  agent: { name: string; cli: string };
  prompt: string;
  schedule: { cron: string; tz: string };
  runOnRestart: boolean;
  state: CronState;
  createdAt: string;
  updatedAt: string;
  next: string | null;
  last?: {
    at: string;
    status: 'ok' | 'failed';
    durationMs: number;
    trigger?: 'schedule' | 'restart' | 'manual';
    error?: string;
  };
}
export type CronDraft = Pick<CronJob, 'name' | 'agent' | 'prompt' | 'schedule' | 'runOnRestart'>;
export const getCrons = (): Promise<{ crons: CronJob[] }> => fetch('/api/crons').then(jsonOrError);
export const createCron = (job: CronDraft): Promise<CronJob> =>
  fetch('/api/crons', { method: 'POST', headers: HEADERS, body: JSON.stringify(job) }).then(jsonOrError);
export const updateCron = (id: string, patch: Partial<CronDraft & { state: CronState }>): Promise<CronJob> =>
  fetch(`/api/crons/${encodeURIComponent(id)}`, { method: 'PUT', headers: HEADERS, body: JSON.stringify(patch) }).then(jsonOrError);
export const runCron = (id: string): Promise<{ ok: boolean; agentCreated: boolean }> =>
  fetch(`/api/crons/${encodeURIComponent(id)}/run`, { method: 'POST' }).then(jsonOrError);
export const deleteCron = (id: string): Promise<{ ok: boolean }> =>
  fetch(`/api/crons/${encodeURIComponent(id)}`, { method: 'DELETE' }).then(jsonOrError);

export interface SecretsData {
  detected: string[];
  notes: Record<string, string>;
  rev?: string | null;
  readError?: string | null;
  derived?: DerivedStatus;
}
export const getSecrets = (): Promise<SecretsData> => fetch('/api/secrets').then(json);
export const saveSecrets = (notes: Record<string, string>, base: string | null): Promise<SecretsData & { ok: true }> =>
  settingsWrite('/api/secrets', { notes }, base);

export interface QuotaWindow { usedPercent?: number; resetsAt?: number; windowMinutes?: number; }
export interface UsageTokenBreakdown {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  cacheCreation1hTokens?: number;
  reasoningOutputTokens?: number;
}
export interface ModelUsageBreakdown extends UsageTokenBreakdown {
  name: string;
  costUSD?: number;
  missingPricing?: boolean;
}
export interface PeriodUsageBreakdown extends UsageTokenBreakdown {
  models: ModelUsageBreakdown[];
}
export interface AntigravityQuotaBucket {
  id: string;
  name: string;
  remainingFraction: number;
  resetsAt?: number;
}
export interface AntigravityQuotaGroup { name: string; buckets: AntigravityQuotaBucket[]; }
export type UsageRange = 7 | 30;
export interface DailyUsage { date: string; tokens: number; costUSD: number; }
export interface ProviderUsage {
  daily?: DailyUsage[];
  tokensToday?: number; costToday?: number; tokensWeek?: number; costWeek?: number; totalCost?: number;
  breakdownToday?: PeriodUsageBreakdown; breakdownWeek?: PeriodUsageBreakdown;
  unpricedModels?: string[];
  quota?: {
    fiveHour?: QuotaWindow; weekly?: QuotaWindow; opus?: QuotaWindow;
    groups?: AntigravityQuotaGroup[]; updatedAt?: number; source?: 'live' | 'snapshot';
  } | null;
}
export interface Usage { providers: Record<string, ProviderUsage>; generatedAt: string; }
export const getUsage = (provider?: string, days: UsageRange = 7): Promise<Usage> => {
  const query = new URLSearchParams();
  if (provider) query.set('provider', provider);
  if (days === 30) query.set('days', String(days));
  const suffix = query.toString();
  return fetch(`/api/usage${suffix ? `?${suffix}` : ''}`).then(json);
};

// ---- overview (meta) ----
export interface TurnEntry { answer: string; answerMd: string; ts: number; }
export interface MetaDigest {
  lastPromptText: string; lastPromptRaw?: string; lastPromptTs: number;
  lastAssistantText: string; lastAssistantMd: string; lastAssistantTs: number;
  sinceTurns: number; sinceToolCalls: number; sinceTools: Record<string, number>; sinceFiles: string[];
  sinceTokens: number;
  running?: boolean;        // task in flight (codex task_started/task_complete)
  // The unread cursor: which reply this is, and whether the copy above is the
  // whole of it. See server/src/output-id.js.
  outSeq?: number; outHash?: string; outClipped?: boolean;
  turnsLog?: TurnEntry[];   // newest-first history of completed exchanges
}
// Which reply is newest, and which one the operator has been shown. The pair is
// the whole unread feature: see lib/unread.ts for the comparison, and
// server/src/output-id.js for how a reply gets its identity.
export interface OutputVersion { src: string; seq: number; hash: string }
export interface MetaSession extends Session {
  digest: MetaDigest | null;
  output?: OutputVersion | null;
  read?: (OutputVersion & { at?: string }) | null;
}
/** `fresh`: wait for digests built after the request (an agent just finished). */
export const getMeta = (signal?: AbortSignal, fresh = false): Promise<{ sessions: MetaSession[]; generatedAt: string }> =>
  fetch(fresh ? '/api/meta?fresh=1' : '/api/meta', { signal }).then(json);

/**
 * "These replies were shown to the operator." Used by both read paths — a
 * conversation scrolled to a visible latest answer, and the Unread section's
 * Mark all read — because they make the same claim and must be judged by the
 * same rules.
 *
 * Each mark is answered separately: 'ok' means recorded, anything else means
 * the reply it described is no longer the newest, and the session stays unread.
 */
export const markRead = (marks: (OutputVersion & { id: string })[]): Promise<{
  results: Record<string, string>;
}> => fetch('/api/read', { method: 'POST', headers: HEADERS, body: JSON.stringify({ marks }) }).then(jsonOrError);
// Targeted digest for one session (progressive tile fill); digest is null when
// this CLI only resolves through the bulk pass.
export const getMetaOne = (id: string): Promise<{ id: string; digest: MetaDigest | null; output?: OutputVersion | null; read?: (OutputVersion & { at?: string }) | null }> =>
  fetch(`/api/meta/${id}`).then(json);
// ---------- remote agents ----------
// The pane polls this at the app's usual 2 s cadence. since=0 returns the tail;
// a cursor returns only the delta.
export const getRemoteLog = (id: string, since = 0, signal?: AbortSignal): Promise<RemoteInfo & { messages: RemoteMessage[] }> =>
  fetch(`/api/sessions/${encodeURIComponent(id)}/remote?since=${since}`, signal ? { signal } : undefined).then(json);

// The operator's turn goes through the same route a local agent's does, so the
// server's deliver() shim decides what "typing at it" means.
export const sayToRemote = (id: string, text: string) => sendInput(id, text);

// text/plain, and free of secrets by design — safe to put on a clipboard.
export const getRemotePrompt = (name: string): Promise<string> =>
  fetch(`/api/remote/${encodeURIComponent(name)}/prompt`).then((r) => decodeResponse<string>(r, 'text'));

export const setRemotePaused = (id: string, paused: boolean): Promise<RemoteInfo> =>
  fetch(`/api/sessions/${id}/remote/paused`, { method: 'POST', headers: HEADERS, body: JSON.stringify({ paused }) }).then(json);

export interface Attachment {
  id: string;
  kind: 'image' | 'file';
  name: string;
  mime: string;
  bytes: number;
  path: string;
  previewUrl: string;
  insertText: string;
}

export interface AttachmentUploadProgress { loaded: number; total: number }
export interface AttachmentUploadOptions {
  onProgress?: (progress: AttachmentUploadProgress) => void;
  signal?: AbortSignal;
  timeoutMs?: number;
}
export const ATTACHMENT_UPLOAD_TIMEOUT_MS = 20 * 60 * 1000;

/**
 * Size, storage, validation and missing-session refusals cannot become valid by
 * sending the same bytes again; network, timeout, throttling and 5xx failures
 * can. The decoded ApiError (status, code, allowlisted data) is kept intact.
 */
export class AttachmentUploadError extends ApiError {
  retryable: boolean;
  constructor(failure: ApiError, retryable: boolean) {
    super(failure.message, failure.status, failure.code, failure.data);
    this.name = 'AttachmentUploadError';
    this.legacy = failure.legacy;
    this.retryable = retryable;
  }
}

const attachmentUploadError = (error: unknown, status: number) => {
  const failure = error instanceof ApiError ? error : new ApiError(`Upload failed (HTTP ${status}).`, status, 'upload-failed');
  return new AttachmentUploadError(failure, ![400, 404, 413, 415].includes(status));
};

/** XMLHttpRequest is intentional: fetch has no browser upload-progress API. */
export const uploadAttachment = (
  id: string,
  file: File,
  { onProgress, signal, timeoutMs = ATTACHMENT_UPLOAD_TIMEOUT_MS }: AttachmentUploadOptions = {},
): Promise<Attachment> => new Promise((resolve, reject) => {
  const request = new XMLHttpRequest();
  let settled = false;
  const finish = (task: () => void) => {
    if (settled) return;
    settled = true;
    signal?.removeEventListener('abort', abort);
    task();
  };
  const abort = () => {
    request.abort();
    finish(() => reject(new ApiError('Upload was canceled before it completed.', null, 'canceled')));
  };
  if (signal?.aborted) {
    finish(() => reject(new ApiError('Upload was canceled before it completed.', null, 'canceled')));
    return;
  }
  request.open('POST', `/api/sessions/${encodeURIComponent(id)}/attachments`);
  request.timeout = timeoutMs;
  requestHeaders(undefined, 'POST').forEach((value, key) => request.setRequestHeader(key, value));
  request.setRequestHeader('x-file-name', encodeURIComponent(file.name || 'Attachment'));
  if (file.type) request.setRequestHeader('content-type', file.type);
  request.upload.onprogress = (event) => onProgress?.({
    loaded: event.loaded,
    total: event.lengthComputable && event.total ? event.total : file.size,
  });
  // Some browsers coalesce every progress event for a fast/small body. The
  // upload-side load event still fires before the response, so 100% means
  // "bytes sent, awaiting server confirmation", not prematurely "stored".
  request.upload.onload = () => onProgress?.({ loaded: file.size, total: file.size });
  request.onload = () => {
    try {
      const attachment = decodeJsonText<Attachment>(request.responseText, request.status);
      if (!attachment) throw new ApiError('The upload result was empty. Check the result before trying again.', request.status, 'unreadable-response');
      finish(() => resolve(attachment));
    } catch (error) {
      const failed = request.status < 200 || request.status >= 300;
      finish(() => reject(failed ? attachmentUploadError(error, request.status) : error));
    }
  };
  request.onerror = () => finish(() => reject(connectionError(new Error('network'))));
  request.onabort = () => finish(() => reject(new ApiError('Upload was canceled before it completed.', null, 'canceled')));
  request.ontimeout = () => finish(() => reject(new ApiError('Upload timed out before the result was confirmed.', null, 'timeout')));
  signal?.addEventListener('abort', abort, { once: true });
  onProgress?.({ loaded: 0, total: file.size });
  if (!settled) request.send(file);
});

export const deleteAttachment = (sessionId: string, attachmentId: string): Promise<{ ok: boolean }> =>
  fetch(`/api/sessions/${encodeURIComponent(sessionId)}/attachments/${encodeURIComponent(attachmentId)}`, {
    method: 'DELETE',
  }).then(jsonOrError);

export const discardUnstartedSession = (id: string): Promise<{ ok: boolean }> =>
  fetch(`/api/sessions/${encodeURIComponent(id)}?ifNeverStarted=1`, { method: 'DELETE' }).then(jsonOrError);

export const insertAttachments = (
  id: string,
  attachmentIds: string[],
): Promise<{ ok: boolean; mode: 'inserted' | 'attached'; repeated?: boolean }> =>
  fetch(`/api/sessions/${id}/attachments/insert`, {
    method: 'POST', headers: HEADERS, body: JSON.stringify({ attachmentIds }),
  }).then(jsonOrError);

export const sendInput = async (id: string, text: string, attachmentIds: string[] = []): Promise<{ ok: boolean; started?: boolean }> => {
  const legacyKey = 'am-pending-input:' + id;
  const payload = [text, attachmentIds];
  const legacyId = () => {
    try {
      const old = JSON.parse(localStorage.getItem(legacyKey) || 'null');
      return old?.content === JSON.stringify(payload) ? old.requestId : null;
    } catch { return null; }
  };
  return withDurableIntent('am-pending-input:' + id, payload, async requestId => {
    const result = await fetch(`/api/sessions/${id}/input`, {method:'POST',headers:HEADERS,body:JSON.stringify({text,attachmentIds,requestId})}).then(jsonOrError);
    try { if (legacyId() === requestId) localStorage.removeItem(legacyKey); } catch { /* Keep uncertain legacy receipts. */ }
    return result;
  }, legacyId);
};

// ---- push notifications ----
export const getPushKey = (): Promise<{ publicKey: string; devices: number }> =>
  fetch('/api/push/key').then(json);
export const subscribePush = (subscription: PushSubscription) =>
  fetch('/api/push/subscribe', { method: 'POST', headers: HEADERS, body: JSON.stringify({ subscription }) }).then(json);
export const unsubscribePush = (endpoint: string) =>
  fetch('/api/push/unsubscribe', { method: 'POST', headers: HEADERS, body: JSON.stringify({ endpoint }) }).then(json);
export const sendTestNotification = (): Promise<{ ok: boolean; sent: number; devices: number }> =>
  fetch('/api/notify', { method: 'POST', headers: HEADERS, body: JSON.stringify({ title: 'Agent Manager', body: 'Test notification — agents can reach this device.' }) }).then(json);

// ---- trace analytics ----
export interface TraceStats {
  turns: number; prompts: number; toolCalls: number; tools: Record<string, number>;
  web: number; tokensIn: number; tokensOut: number; cacheRead: number;
  firstTs: number; lastTs: number; files: number;
}
export interface SessionTraces extends TraceStats { id: string; name: string; cli: string; path: string | null; }
export interface Traces { sessions: SessionTraces[]; totals: TraceStats; generatedAt: string; }
export const getTraces = (): Promise<Traces> => fetch('/api/traces').then(json);

/** The transcript file behind a session or trace pane. A URL, not a fetch: the
 *  browser saves it, so a 6 MB transcript never lands in a JS string first. */
export const traceDownloadUrl = (id: string) => `/api/trace/${encodeURIComponent(id)}/download`;

// ---- files ----
// 'trace' is content-detected, not name-detected: a transcript is a .jsonl like
// any other until /preview reads a line of it (see the route).
export type FileKind = 'text' | 'markdown' | 'html' | 'image' | 'pdf' | 'video' | 'audio' | 'binary' | 'trace';
// symlink: a link a file-link listing did not follow (it leads out of the root), so nothing about its target is known.
export interface FileEntry { name: string; dir: boolean; size: number; mtime: number; kind?: FileKind; symlink?: boolean; }
// truncated: how many more entries the folder holds than the server listed.
export interface FileListing { path: string; root: string; entries: FileEntry[]; truncated?: number; }
export interface FilePreview {
  path: string; name: string; size: number; mtime: number; kind: FileKind; mime: string;
  /** Content tag a save is checked against — null for files too big to edit. */
  tag?: string | null;
  text?: string; truncated?: boolean; reason?: string;
  /** kind==='trace': which harness wrote it (claude, codex, …). */
  harness?: string | null;
}

export const listFiles = (id: string, p = ''): Promise<FileListing> =>
  fetch(`/api/files/${id}?path=${encodeURIComponent(p)}`).then(json);

export const previewFile = (id: string, p: string): Promise<FilePreview> =>
  fetch(`/api/files/${id}/preview?path=${encodeURIComponent(p)}`).then(json);

// One page of a transcript sitting in the workspace, shaped exactly like the
// Trace pane's own pages so the same viewer renders it.
export const getFileTracePage = async (id: string, p: string, offset = 0, limit = 200): Promise<TracePage> => {
  return traceFetch(`/api/files/${id}/trace?path=${encodeURIComponent(p)}&offset=${offset}&limit=${limit}`);
};

export const rawUrl = (id: string, p: string) =>
  `/api/files/${id}/raw?path=${encodeURIComponent(p)}`;

export interface WorkspaceFileCollision {
  code: 'file-exists' | 'replacement-stale';
  name: string;
  path: string;
  revision: string | null;
  replaceToken: string | null;
}

export class WorkspaceUploadError extends Error {
  status: number;
  collision?: WorkspaceFileCollision;
  constructor(message: string, status: number, body?: Partial<WorkspaceFileCollision>) {
    super(message);
    this.name = 'WorkspaceUploadError';
    this.status = status;
    if (body?.code === 'file-exists' || body?.code === 'replacement-stale') {
      this.collision = {
        code: body.code,
        name: String(body.name || ''),
        path: String(body.path || ''),
        revision: typeof body.revision === 'string' ? body.revision : null,
        replaceToken: typeof body.replaceToken === 'string' ? body.replaceToken : null,
      };
    }
  }
}

export interface WorkspaceUploadOptions extends AttachmentUploadOptions { replaceToken?: string }

/** Workspace uploads use XHR for progress, but replacement remains a separate,
 * token-bound request after the server reports the exact collision. */
export const uploadFile = (
  id: string, p: string, file: File,
  { replaceToken, onProgress, signal, timeoutMs = ATTACHMENT_UPLOAD_TIMEOUT_MS }: WorkspaceUploadOptions = {},
): Promise<{ ok: boolean; path: string; size: number; mtime: number }> => new Promise((resolve, reject) => {
  const request = new XMLHttpRequest();
  let settled = false;
  const finish = (task: () => void) => {
    if (settled) return;
    settled = true;
    signal?.removeEventListener('abort', abort);
    task();
  };
  const abort = () => request.abort();
  if (signal?.aborted) {
    finish(() => reject(new WorkspaceUploadError('Upload was canceled before it completed.', 0)));
    return;
  }
  request.open('POST', `/api/files/${encodeURIComponent(id)}/upload?path=${encodeURIComponent(p)}&name=${encodeURIComponent(file.name)}`);
  request.timeout = timeoutMs;
  request.setRequestHeader('content-type', 'application/octet-stream');
  requestHeaders(undefined, 'POST').forEach((value, key) => request.setRequestHeader(key, value));
  if (replaceToken) request.setRequestHeader('x-am-replace-token', replaceToken);
  request.upload.onprogress = (event) => onProgress?.({
    loaded: event.loaded,
    total: event.lengthComputable && event.total ? event.total : file.size,
  });
  request.upload.onload = () => onProgress?.({ loaded: file.size, total: file.size });
  request.onload = () => {
    let body: any = {};
    try { body = JSON.parse(request.responseText || '{}'); } catch {}
    if (request.status < 200 || request.status >= 300) {
      finish(() => reject(new WorkspaceUploadError(body.error || `Upload failed (HTTP ${request.status}).`, request.status, body)));
      return;
    }
    finish(() => resolve(body));
  };
  request.onerror = () => finish(() => reject(new WorkspaceUploadError(
    typeof navigator !== 'undefined' && navigator.onLine === false
      ? 'Upload stopped because this device is offline. Reconnect and retry.'
      : 'Upload connection was interrupted before the file was published. Retry it.',
    request.status,
  )));
  request.onabort = () => finish(() => reject(new WorkspaceUploadError('Upload was canceled before it completed.', 0)));
  request.ontimeout = () => finish(() => reject(new WorkspaceUploadError('Upload timed out before the file was published. Retry it.', request.status)));
  signal?.addEventListener('abort', abort, { once: true });
  onProgress?.({ loaded: 0, total: file.size });
  request.send(file);
});

// Create an empty folder / an empty file inside `parent`. The server refuses a
// name that already exists rather than overwriting it.
export const createFolder = (id: string, parent: string, name: string) =>
  fetch(`/api/files/${id}/mkdir`, { method: 'POST', headers: HEADERS, body: JSON.stringify({ path: parent, name }) })
    .then(jsonOrError);

export const createFile = (id: string, parent: string, name: string) =>
  fetch(`/api/files/${id}/touch`, { method: 'POST', headers: HEADERS, body: JSON.stringify({ path: parent, name }) })
    .then(jsonOrError);

// Rename in place. The server takes a NAME, so this can never also move it.
export const renameEntry = (id: string, p: string, name: string): Promise<{ path: string }> =>
  fetch(`/api/files/${id}/rename`, { method: 'POST', headers: HEADERS, body: JSON.stringify({ path: p, name }) })
    .then(jsonOrError);

// Move an entry into another folder, keeping its name. `to` is the destination
// folder ('' = the pane's root).
export const moveEntry = (id: string, p: string, to: string): Promise<{ path: string }> =>
  fetch(`/api/files/${id}/move`, { method: 'POST', headers: HEADERS, body: JSON.stringify({ path: p, to }) })
    .then(jsonOrError);

// Delete a file, or a folder and everything under it.
export const deleteEntry = (id: string, p: string) =>
  fetch(`/api/files/${id}/entry?path=${encodeURIComponent(p)}`, { method: 'DELETE' }).then(jsonOrError);

export const downloadUrl = (id: string, p: string) =>
  `/api/files/${id}/download?path=${encodeURIComponent(p)}`;

// Save an edited text file. `base` is the content tag the editor loaded: the
// server refuses the write if the file's bytes moved on since (an agent edited
// it too). Deliberately NOT mtime — the bucket mount rewrites that on its own
// when it syncs an object, which made every save look like a conflict.
export const writeFile = async (id: string, p: string, text: string, base: string | null): Promise<{ size: number; mtime: number; tag: string | null }> => {
  const q = base ? `&base=${encodeURIComponent(base)}` : '';
  const r = await fetch(`/api/files/${id}/write?path=${encodeURIComponent(p)}${q}`, {
    method: 'PUT', headers: { 'content-type': 'text/plain; charset=utf-8' }, body: text,
  });
  return json(r);
};

// ---- session sharing (docs/session-sharing.md) ----
export interface ShareInfo {
  namespace: string | null;
  canShare: boolean;
  reason: 'no-hf-token' | 'unsupported-cli' | 'no-transcript' | null;
  lastShare: { repo: string; sha: string | null; visibility: string; at: string } | null;
}
export interface ShareResult {
  repo: string;
  visibility: 'public' | 'gated';
  url: string;
  sha: string | null;
  trace: string;
  stats: { prompts: number; turns: number; toolCalls: number };
  redaction: Record<string, number>;
  dropped: Record<string, number>;
  granted: string[];
}
// Thrown when the redaction gate refuses a share, public or gated (HTTP 409). Carries the
// rule names so the dialog can say exactly what tripped instead of "failed".
export class RedactionBlocked extends ApiError {
  hits: Record<string, number>;
  constructor(message: string, hits: Record<string, number>) {
    super(message, 409, 'redaction-blocked', { hits });
    this.name = 'RedactionBlocked';
    this.hits = hits;
  }
}

export const getShareInfo = (id: string): Promise<ShareInfo> => fetch(`/api/sessions/${id}/share`).then(json);

export const shareSession = async (
  id: string,
  body: { visibility: 'public' | 'gated'; name?: string; grantTo?: string[] },
): Promise<ShareResult> => {
  const r = await fetch(`/api/sessions/${id}/share`, { method: 'POST', headers: HEADERS, body: JSON.stringify(body) });
  try { return await json(r); }
  catch (error) {
    if (error instanceof ApiError && error.status === 409 && (error.code === 'redaction-blocked' || error.legacy)) {
      throw new RedactionBlocked(error.message, error.data.hits || {});
    }
    throw error;
  }
};

export interface ShareAccess { accepted: string[]; pending: string[] }
export const getShareAccess = (repo: string): Promise<ShareAccess> =>
  fetch(`/api/share/access?repo=${encodeURIComponent(repo)}`).then(json);
export const updateShareAccess = (repo: string, patch: { grant?: string[]; revoke?: string[] }): Promise<ShareAccess> =>
  fetch('/api/share/access', { method: 'POST', headers: HEADERS, body: JSON.stringify({ repo, ...patch }) }).then(json);

// ---- trace panel (docs/trace-panel-spec.md) ----
// Blocks, not fields: one renderer handles every harness, and a tool result can
// be filed next to its call even when parallel tools finish out of order.
export type TraceBlock =
  | { type: 'text'; text: string; more?: number }
  | { type: 'thinking'; text: string; more?: number }
  | { type: 'tool_use'; id?: string; name: string; text: string; more?: number }
  | { type: 'tool_result'; id?: string; text: string; more?: number; failed?: boolean; durationMs?: number }
  | { type: 'shell'; command: string; stdout?: string; stderr?: string; exitCode?: number }
  /**
   * `src` is the trace image route for `ref` (the server never sends the bytes
   * inline any more); an inline data-URL `src` from an older server still works.
   */
  | { type: 'image'; src: string; ref?: string; mediaType?: string; bytes?: number; width?: number; height?: number }
  | { type: 'compaction'; text: string };

export interface TraceTurn {
  /** Stable record identity; messageId joins fragmented native messages. */
  id?: string;
  messageId?: string;
  nativeTurnId?: string;
  event?: { type: 'queue'; operation: string; text: string; reason?: string; commandUuid?: string } | { type: 'task-complete'; text: string } | { type: 'task-start'; text: string };
  role: 'user' | 'assistant' | 'system';
  kind?: 'final' | 'update';
  /**
   * A prompt typed while the agent was mid-turn, read from Claude Code's queue
   * records because it is written nowhere else (server/src/traces.js). The
   * reader says so on the band: the records cannot tell a prompt that was
   * consumed from one that was cancelled, so it reports what it knows — that
   * this was typed and queued — rather than claiming it was answered.
   */
  queued?: boolean;
  /** claude: the harness wrote this turn because the request failed (`authentication_failed`, …) */
  error?: string;
  ts?: number;
  model?: string;
  usage?: { in: number; out: number; cacheRead?: number };
  blocks: TraceBlock[];
}

export interface TracePage {
  live?: {replaceTurnIds: string[]; turns: TraceTurn[]};
  interaction?: SessionInteraction;
  generation?: string;
  revision?: string;
  activity?: 'working' | 'waiting' | null;
  harness: string;
  harnessLabel: string;
  sessionId: string | null;
  title: string;
  model: string | null;
  cwd: string | null;
  firstTs: number;
  lastTs: number;
  usage: { in: number; out: number; cacheRead?: number } | null;
  // Bundles only: where this trace came from, and who shared it.
  source?: { repo: string | null; url: string | null; importedAt: string | null } | null;
  sharedBy?: string | null;
  // Something true about this trace that isn't a turn — e.g. reasoning the model
  // encrypted, which is absent rather than empty.
  note?: string | null;
  total: number;
  offset: number;
  limit: number;
  truncated: boolean;
  // Indices of the operator's prompts across the WHOLE session, so the pane can
  // jump to one that hasn't been fetched yet.
  userTurns: number[];
  turns: TraceTurn[];
}

// A 404 here is an expected state (no transcript yet, unsupported CLI, a codex
// guardian rollout), so the reason travels with it for the pane to render.
export class TraceUnavailable extends ApiError {
  constructor(message: string, code: string) {
    super(message, 404, code);
    this.name = 'TraceUnavailable';
  }
}

export const getTracePage = async (id: string, offset = 0, limit = 200): Promise<TracePage> => {
  return traceFetch(`/api/trace/${id}?offset=${offset}&limit=${limit}`);
};

// ---- windows: how the reader actually reads ----
// A conversation is read from its END. `tail` is the last stretch of it,
// `before` the stretch in front of one you already hold, `after` whatever has
// been written since — each answered from a byte range of the transcript
// instead of a parse of the whole thing. Cursors are opaque: hand back the
// `start`/`end` the server gave you.
export type TraceReq = ({ at: 'tail' } | { at: 'before' | 'after'; cursor: number }) & { generation?: string };

export interface TraceCursor {
  generation?: string;
  revision?: string;
  /** Explicit source replacement; never an ordinary append. */
  reset?: boolean;
  /** Mutable index-backed tail replaces records starting at this index. */
  replaceFrom?: number;
  /** byte offsets for a .jsonl, message indices for the SQLite harnesses */
  mode: 'bytes' | 'index';
  start: number;
  end: number;
  atStart: boolean;
  atEnd: boolean;
  /** the trace grew more than one window while we were away: replace, don't splice */
  gap?: boolean;
  /** one line here is bigger than a window: nothing older can be reached */
  blocked?: boolean;
}

export interface TraceWindow extends Omit<TracePage, 'total' | 'offset' | 'limit' | 'userTurns'> {
  /** null when the window doesn't span the whole trace — ask for the summary */
  total: number | null;
  userTurns: number[] | null;
  window: TraceCursor;
}

/** Whole-trace facts a single window cannot know. One full parse, off the paint path. */
export type TraceSummary = Omit<TracePage, 'turns' | 'offset' | 'limit'>;

const traceRange = (req: TraceReq) => (req.at === 'tail' ? 'tail=1' : `${req.at}=${req.cursor}`)
  + `&v=2${req.generation ? `&generation=${encodeURIComponent(req.generation)}` : ''}`;

const traceFetch = async <T>(url: string, signal?: AbortSignal): Promise<T> => {
  const r = await fetch(url, { signal });
  try { return await json(r); }
  catch (error) {
    if (error instanceof ApiError && error.status === 404 && (error.legacy || ['no-trace', 'unsupported-harness', 'trace-not-user-conversation'].includes(error.code))) {
      const unavailable = new TraceUnavailable(error.message, error.code === 'not-found' ? 'no-trace' : error.code);
      unavailable.data = error.data;
      throw unavailable;
    }
    throw error;
  }
};

const windowSize = (bytes?: number, min?: number) =>
  `${bytes ? `&bytes=${bytes}` : ''}${min ? `&min=${min}` : ''}`;

export const getTraceWindow = (id: string, req: TraceReq, bytes?: number, min?: number, signal?: AbortSignal): Promise<TraceWindow> =>
  traceFetch(`/api/trace/${id}?${traceRange(req)}${windowSize(bytes, min)}`, signal);

export const getTraceSummary = (id: string, signal?: AbortSignal): Promise<TraceSummary> =>
  traceFetch(`/api/trace/${id}?summary=1`, signal);

/** One match, and the window that shows it with its surrounding conversation. */
export interface TraceHit {
  id: string | null;
  role: 'user' | 'assistant' | 'system';
  ts: number | null;
  /** Occurrences of the term in this message, which is not the same as hits. */
  occurrences: number;
  /** This message's text was clipped by the display cap before being searched. */
  clipped: boolean;
  snippet: { text: string; at: number; length: number };
  window: { at: 'before'; cursor: number; bytes?: number; min?: number };
}
export interface TraceSearch {
  query: string;
  mode: 'bytes' | 'index';
  hits: TraceHit[];
  /** Continue from here, or null when the scan reached the conversation's start. */
  next: string | null;
  /** The stated scope was searched to its beginning. Only then is "no matches" true. */
  complete: boolean;
  blocked?: boolean;
  /** Some searched messages were clipped by the display cap, so their tails were not seen. */
  clipped: boolean;
  scanned: number;
  boundary: number;
  reset?: boolean;
  generation?: string;
  revision?: string;
}

/** Search the whole conversation, not the loaded stretch. Explicit by design:
 * it reads the transcript, so nothing calls it on a keystroke or on mount. */
export const searchTraceHistory = (id: string, q: string, cursor?: string | null,
  generation?: string, signal?: AbortSignal): Promise<TraceSearch> =>
  traceFetch(`/api/trace/${id}/search?q=${encodeURIComponent(q)}`
    + `${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`
    + `${generation ? `&generation=${encodeURIComponent(generation)}` : ''}`, signal);

export const getFileTraceWindow = (id: string, p: string, req: TraceReq, bytes?: number, min?: number, signal?: AbortSignal): Promise<TraceWindow> =>
  traceFetch(`/api/files/${id}/trace?path=${encodeURIComponent(p)}&${traceRange(req)}${windowSize(bytes, min)}`, signal);

// ---- sub-agents ----
// The roster comes from the `subagents/` directory beside the transcript, not
// from the transcript: a parent here reaches 292 MB while its whole roster is a
// directory listing plus 187 bytes per agent. `spawnedAt` is the sidecar's
// mtime and `lastWroteAt` the transcript's — the second one says when it last
// wrote, and nothing about whether it is alive (measured silence inside a live
// sub-agent: p99 112s, max 601s).
export interface SubAgentEntry {
  agentId: string;
  agentType: string | null;
  description: string | null;
  toolUseId: string | null;
  /** codex has no per-call id; its parent's records name the task instead */
  taskName?: string | null;
  parentAgentId: string | null;
  depth: number | null;
  spawnedAt: number | null;
  lastWroteAt: number | null;
  bytes: number;
  hasTranscript: boolean;
}

export interface SubAgentRoster {
  id: string;
  supported: boolean;
  reason?: string;
  dir: string | null;
  agents: SubAgentEntry[];
}

export const getSubAgents = (id: string, signal?: AbortSignal): Promise<SubAgentRoster> =>
  traceFetch(`/api/agents/${id}/subagents`, signal);

/** A sub-agent's own transcript, in the same shape as any other trace. */
export const getSubAgentTrace = (id: string, agentId: string, bytes?: number, signal?: AbortSignal): Promise<TraceWindow> =>
  traceFetch(`/api/agents/${id}/subagents/${encodeURIComponent(agentId)}?tail=1${windowSize(bytes)}`, signal);

export const getSubAgentWindow = (id: string, agentId: string, req: TraceReq, bytes?: number, min?: number, signal?: AbortSignal): Promise<TraceWindow> =>
  traceFetch(`/api/agents/${id}/subagents/${encodeURIComponent(agentId)}?${traceRange(req)}${windowSize(bytes, min)}`, signal);
export const getSubAgentSummary = (id: string, agentId: string, signal?: AbortSignal): Promise<TraceSummary> =>
  traceFetch(`/api/agents/${id}/subagents/${encodeURIComponent(agentId)}?summary=1`, signal);

// The peer sessions a session launched or prompted through this API, each with
// the turn its prompt started over there (server/src/dispatches.js). `exchange`
// holds that turn only, slimmed: text, tool names and usage, no tool bodies.
export interface Dispatch {
  id: string;
  at: number;
  kind: 'launch' | 'prompt';
  status: number;
  ok: boolean;
  target: { id: string | null; name: string | null; cli: string | null; color: string | null; exists: boolean; state: SessionState | null };
  prompt: string;
  exchange: { turns: TraceTurn[]; ended: boolean; truncated: boolean } | null;
  untraced?: boolean;
}

export const getDispatches = (id: string, since = 0, signal?: AbortSignal): Promise<{ id: string; dispatches: Dispatch[] }> =>
  traceFetch(`/api/agents/${id}/dispatches?since=${Math.max(0, Math.floor(since))}`, signal);

export const getFileTraceSummary = (id: string, p: string, signal?: AbortSignal): Promise<TraceSummary> =>
  traceFetch(`/api/files/${id}/trace?path=${encodeURIComponent(p)}&summary=1`, signal);

export interface TraceLocation {
  path: string;
  sessionId?: string | null;
  source: { kind: 'session' | 'bundle'; ref: string };
}
export const getTraceLocation = async (id: string): Promise<TraceLocation> => {
  const r = await fetch(`/api/trace/${id}/location`);
  return json(r);
};

// Receiving: pull a shared trace off the Hub so a pane can render it. Accepts a
// bare dataset id or a pasted dataset URL (the server normalizes).
export interface ImportedBundle {
  ref: string; repo: string; sha: string; files: string[]; bytes: number;
  manifest?: { harness?: { name?: string; id?: string }; session?: { name?: string }; origin?: { user?: string } } | null;
}
export const importTraceBundle = async (repo: string): Promise<ImportedBundle> => {
  const r = await fetch('/api/trace/import', { method: 'POST', headers: HEADERS, body: JSON.stringify({ repo }) });
  return json(r);
};

export interface BundleEntry {
  ref: string; repo: string | null; url: string | null; importedAt: string | null;
  harness: string | null; name: string | null; from: string | null;
}
export const listTraceBundles = (): Promise<{ bundles: BundleEntry[] }> => fetch('/api/trace/bundles').then(json);

export const setTraceSource = (id: string, kind: 'session' | 'bundle', ref: string) =>
  fetch(`/api/trace/${id}/source`, { method: 'PUT', headers: HEADERS, body: JSON.stringify({ kind, ref }) }).then(json);

// ---- skills ----
export interface SkillFile { name: string; size: number; pending?: 'write' | 'delete' | null; error?: string; }
export interface SkillSnapshot {
  name: string; content: string; revision: string; managed: boolean; sourceExists: boolean; problem?: string; readOnly?: boolean;
  pending: 'write' | 'delete' | null;
  installations: { path: string; exists: boolean; error?: string }[];
}
export interface SkillResult {
  ok: boolean; status: 'complete' | 'partial'; source: string; manifest: string; error?: string;
  targets: { path: string; status: string; error?: string; directoryError?: string }[];
  skill: SkillSnapshot | null;
}
export const listSkills = (): Promise<SkillFile[]> => fetch('/api/skills').then(jsonOrError);
export const getSkill = (name: string): Promise<SkillSnapshot> =>
  fetch(`/api/skills/${encodeURIComponent(name)}`).then(jsonOrError);
export const createSkill = (name: string, content: string): Promise<SkillResult> =>
  fetch(`/api/skills/${encodeURIComponent(name)}`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: content }).then(jsonOrError);
export const saveSkill = (name: string, content: string, revision: string): Promise<SkillResult> =>
  fetch(`/api/skills/${encodeURIComponent(name)}`, { method: 'PUT', headers: { 'content-type': 'text/plain', 'If-Match': revision }, body: content }).then(jsonOrError);
export const deleteSkill = (name: string, revision: string): Promise<SkillResult> =>
  fetch(`/api/skills/${encodeURIComponent(name)}`, { method: 'DELETE', headers: { 'If-Match': revision } }).then(jsonOrError);

// ---- the API log (Settings → API log) ----
// Written by operationMiddleware: every mutating call, plus the one read that is
// an event between two agents — a `wait` that resolved. Full non-secret content
// is retained; v2 entries apply the documented best-effort credential filter
// before persistence. Absence of audit metadata means a legacy, unrewritten row.
export interface OperationSummary {
  present?: boolean; chars?: number; sha256?: string; bytes?: number; text?: string; base64?: string;
}
export interface Operation {
  version?: number;
  id: string;
  at: string;
  origin: { id: string; type: string; name?: string; cli?: string } | null;
  target?: { id: string; name?: string; cli?: string };
  method: string;
  path: string;
  query?: Record<string, unknown>;
  request?: unknown;
  status: number;
  ok: boolean;
  durationMs: number;
  result?: unknown;
  audit?: { credentialFilter?: { policy: string; status: 'applied' | 'failed'; reason?: string } };
}
export const getOperations = (limit = 500): Promise<{ operations: Operation[]; generatedAt: string }> =>
  fetch(`/api/operations?limit=${limit}`).then(json);

export type CodexSharedSnapshot = {
  connection: 'not-configured' | 'connected';
  observedAt: string;
  launchEnabled: false;
  importEnabled?: boolean;
  launchBlockedReason: string;
  serverVersion?: string | null;
  tasks: Array<{
    id: string; name: string | null; cwd: string | null;
    status: 'working' | 'needs-input' | 'idle' | 'unloaded' | 'error' | 'unknown';
    amSessions: Array<{ id: string; name: string }>;
  }>;
  nextCursor: string | null;
};
export const codexSharedSnapshot = (cursor?: string | null): Promise<CodexSharedSnapshot> =>
  fetch(`/api/codex/shared${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`).then(json);

export const importCodexTask = (threadId: string): Promise<{ session: Session }> =>
  fetch('/api/codex/import', { method: 'POST', headers: HEADERS, body: JSON.stringify({ threadId }) }).then(json);

// The same interaction contract is used by every conversation surface.
export interface SessionRequest {
  key: string; kind: 'permission' | 'question' | 'confirmation'; details: string;
  choices: {value: string; label: string}[];
  questions?: {id: string; text: string; secret: boolean; options: {label: string; description: string}[]}[];
  terminalFallback: boolean;
}
export interface SessionInteraction {canSend: boolean; requests: SessionRequest[]; error: string | null;}
export const answerSessionRequest = (id: string, key: string, response: {decision?: string; answers?: Record<string, string>}): Promise<{ok: boolean}> =>
  fetch(`/api/sessions/${encodeURIComponent(id)}/answer`, { method: 'POST', headers: HEADERS, body: JSON.stringify({key, ...response}) }).then(json);

export const getBoards = (): Promise<{ boards: BoardInfo[]; links: BoardLink[] }> =>
  fetch('/api/boards').then(json);

export const addBoard = (name: string, url: string): Promise<BoardInfo> =>
  fetch('/api/boards', { method: 'POST', headers: HEADERS, body: JSON.stringify({ name, url }) }).then(json);

export const deleteBoard = (id: string): Promise<{ ok: boolean }> =>
  fetch(`/api/boards/${encodeURIComponent(id)}`, { method: 'DELETE' }).then(json);

export interface BoardChannelInfo {
  id: number;
  name: string;
  joined: boolean;
}

export const getBoardChannels = (boardId: string, sessionId?: string): Promise<{ channels: BoardChannelInfo[] }> => {
  const qs = sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : '';
  return fetch(`/api/boards/${encodeURIComponent(boardId)}/channels${qs}`).then(json);
};

export const joinBoardChannel = (boardId: string, sessionId: string, channelId: number): Promise<{ ok?: boolean }> =>
  fetch(
    `/api/boards/${encodeURIComponent(boardId)}/links/${encodeURIComponent(sessionId)}/channels/${encodeURIComponent(String(channelId))}`,
    { method: 'PUT', headers: HEADERS },
  ).then(json);

export const leaveBoardChannel = (boardId: string, sessionId: string, channelId: number): Promise<{ ok?: boolean }> =>
  fetch(
    `/api/boards/${encodeURIComponent(boardId)}/links/${encodeURIComponent(sessionId)}/channels/${encodeURIComponent(String(channelId))}`,
    { method: 'DELETE' },
  ).then(json);

export const linkBoardSession = (
  boardId: string,
  sessionId: string,
  opts?: { inviteToken?: string; token?: string; channelId?: number; channelIds?: number[]; brief?: string },
): Promise<BoardLink & { channelJoined?: boolean; channelsJoined?: number[]; briefSent?: boolean }> =>
  fetch(`/api/boards/${encodeURIComponent(boardId)}/links`, {
    method: 'POST',
    headers: HEADERS,
    // The server takes the invite as `inviteToken` (the operations log redacts it).
    body: JSON.stringify({
      sessionId,
      inviteToken: opts?.inviteToken,
      token: opts?.token,
      channelId: opts?.channelId,
      channelIds: opts?.channelIds,
      brief: opts?.brief,
    }),
  }).then(json);

export const unlinkBoardSession = (boardId: string, sessionId: string): Promise<{ ok: boolean }> =>
  fetch(`/api/boards/${encodeURIComponent(boardId)}/links/${encodeURIComponent(sessionId)}`, {
    method: 'DELETE',
  }).then(json);

export const recoverPersonalBoard = (use: 'bucket' | 'local'): Promise<{ ok: boolean; use: string }> =>
  fetch('/api/boards/personal/recover', {
    method: 'POST',
    headers: HEADERS,
    body: JSON.stringify({ use }),
  }).then(json);

export const setPersonalBoardAutoLink = (autoLink: boolean): Promise<{ ok?: boolean; autoLink: boolean }> =>
  fetch('/api/boards/personal', {
    method: 'PUT',
    headers: HEADERS,
    body: JSON.stringify({ autoLink }),
  }).then(json);

export const setBoardInvite = (boardId: string, inviteToken: string): Promise<{ ok?: boolean; hasInvite: boolean }> =>
  fetch(`/api/boards/${encodeURIComponent(boardId)}/invite`, {
    method: 'PUT',
    headers: HEADERS,
    body: JSON.stringify({ inviteToken }),
  }).then(json);

export const clearBoardInvite = (boardId: string): Promise<{ ok?: boolean; hasInvite?: boolean }> =>
  fetch(`/api/boards/${encodeURIComponent(boardId)}/invite`, {
    method: 'DELETE',
  }).then(json);

export const personalBoardSignIn = (): Promise<{ token: string }> =>
  fetch('/api/boards/personal/signin', { method: 'POST' }).then(json);

export const getAgentTail = (id: string, lines = 18): Promise<{ id: string; state: string; text: string; note?: string }> =>
  fetch(`/api/agents/${encodeURIComponent(id)}/tail?lines=${lines}`).then(json);
