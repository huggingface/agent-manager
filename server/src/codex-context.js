import fs from 'node:fs';
import path from 'node:path';
import { ApiError } from './api-errors.js';
import { CodexBindings, CodexBindingError, endpointIdentity, validThreadId } from './codex-bindings.js';
import { observationConfig, ObservationClient } from './codex-shared.js';
import { DATA_DIR, WORKSPACES_DIR } from './config.js';

export const codexBindings = new CodexBindings(path.join(DATA_DIR, 'codex-bindings.json'));

// The endpoint identity is stable across a daemon restart, unlike its socket
// inode. No request can supply an endpoint; it comes from host configuration.
export function configuredEndpoint(config = observationConfig()) {
  if (!config) throw new ApiError(409, 'codex-not-configured', 'Configure the shared Codex endpoint first.');
  const home = fs.realpathSync(config.home);
  const socket = fs.realpathSync(config.socket);
  return { socket, home, id: endpointIdentity({ socket, home }) };
}
// `display`: the roster's status badge asks with the roster's memory snapshot
// as `bindings` and takes the workspace as it was recorded when the thread was
// bound, because resolving it is a round trip to the bucket on the main thread
// (#235). Every decision asks without it, reads the file and resolves the path.
export function contextForThread(threadId, { sessions, bindings = codexBindings, endpoint, config = observationConfig(), display = false }) {
  if (!validThreadId(threadId)) throw new ApiError(400, 'invalid-input', 'An exact Codex thread UUID is required.');

  const sharedEndpoint = endpoint || (config ? configuredEndpoint(config) : null);
  if (sharedEndpoint) {
    const binding = bindings.resolve(sharedEndpoint.id, threadId);
    if (!binding) throw new ApiError(404, 'codex-unmapped', 'This Codex thread is not associated with an AM session.');
    const session = sessions.find((s) => s.id === binding.amSessionId);
    if (!session || session.cli !== 'codex' || session.sessionUuid !== binding.amSessionUuid
        || session.codexSessionId !== threadId) throw new ApiError(409, 'codex-binding-stale', 'The AM session no longer matches this binding.');
    const cwd = display ? binding.cwd : fs.realpathSync(path.join(WORKSPACES_DIR, session.path ?? session.id));
    if (cwd !== binding.cwd) throw new ApiError(409, 'codex-workspace-changed', 'The workspace no longer matches this binding.');
    return {
      amSessionId: session.id, name: session.name, threadId, endpointId: binding.endpointId,
      revision: binding.revision, workdir: cwd, archivedAt: session.archivedAt || null,
      messaging: session.archivedAt
        ? {allowed:false, code:'codex-sender-archived', action:'Restore this AM session from Archive before sending messages. The native thread and its history are unchanged.'}
        : {allowed:true},
    };
  }

  // Standalone Codex attribution: when no shared endpoint is configured, resolve
  // from exact native AM session pins.
  const matches = sessions.filter((s) => s.cli === 'codex' && s.codexSessionId === threadId);
  if (matches.length === 0) throw new ApiError(404, 'codex-unmapped', 'This Codex thread is not associated with an AM session.');
  if (matches.length > 1) throw new ApiError(409, 'codex-pin-ambiguous', 'More than one AM session claims this thread.');
  const session = matches[0];
  if (session.codexSharedOnly) throw new ApiError(409, 'codex-not-configured', 'Configure the shared Codex endpoint first.');

  // Check durable binding evidence before allowing standalone resolution:
  // legacy sessions associated through bindExistingThread do not have codexSharedOnly,
  // but must never resolve as standalone without their shared endpoint. If binding
  // records cannot be read, fail closed.
  const records = bindings.read();
  const bound = records.find((r) => r.amSessionId === session.id || r.threadId === threadId);
  if (bound) throw new ApiError(409, 'codex-not-configured', 'Configure the shared Codex endpoint first.');

  const root = fs.realpathSync(WORKSPACES_DIR);
  let cwd;
  try {
    cwd = display ? path.resolve(WORKSPACES_DIR, session.path ?? session.id) : fs.realpathSync(path.join(WORKSPACES_DIR, session.path ?? session.id));
  } catch {
    throw new ApiError(409, 'codex-workspace-changed', 'The workspace no longer matches this binding.');
  }
  if (!display && (cwd !== root && !cwd.startsWith(root + path.sep))) {
    throw new ApiError(409, 'codex-workspace-changed', 'The workspace no longer matches this binding.');
  }

  return {
    amSessionId: session.id,
    name: session.name,
    threadId,
    endpointId: null,
    revision: null,
    workdir: cwd,
    archivedAt: session.archivedAt || null,
    messaging: session.archivedAt
      ? {allowed:false, code:'codex-sender-archived', action:'Restore this AM session from Archive before sending messages. The native thread and its history are unchanged.'}
      : {allowed:true},
  };
}

// This first slice completes attribution AFTER a manual handoff. It never
// resumes or closes anything. Only a thread already loaded on the configured
// server can be bound, and its old AM terminal must already be stopped.
export async function bindExistingThread({ sessionId, threadId, expectedRevision }, {
  getSession, sessions, isRunning, bindings = codexBindings,
  config = observationConfig(), connect = ObservationClient.connect, signal, beforeCommit = () => {},
  activeSharedReference = false,
}) {
  if (!validThreadId(threadId) || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
    throw new ApiError(400, 'invalid-input', 'Pass threadId and an integer expectedRevision (0 for a first binding).');
  }
  const endpoint = configuredEndpoint(config);
  const initial = getSession(sessionId);
  if (!initial) throw new ApiError(404, 'not-found', 'AM session not found.');
  const stamp = JSON.stringify([initial.sessionUuid, initial.cli, initial.path, initial.codexSessionId, initial.codexSharedOnly]);
  const validateSession = () => {
    const s = getSession(sessionId);
    if (!s || JSON.stringify([s.sessionUuid, s.cli, s.path, s.codexSessionId, s.codexSharedOnly]) !== stamp) {
      throw new ApiError(409, 'codex-session-changed', 'The AM session changed during verification.');
    }
    if (s.cli !== 'codex' || s.codexSessionId !== threadId) throw new ApiError(409, 'codex-pin-mismatch', 'The exact existing Codex pin must match.');
    if (isRunning(sessionId)) throw new ApiError(409, 'codex-terminal-running', 'Close this session’s old TUI gracefully before binding it.');
    if (s.pendingPrompt || s.pendingImagePaths?.length) throw new ApiError(409, 'codex-pending-input', 'Resolve the queued AM input before binding.');
    if (sessions().some((other) => other.id !== s.id && other.cli === 'codex' && other.codexSessionId === threadId)) {
      throw new ApiError(409, 'codex-pin-ambiguous', 'More than one AM session claims this thread.');
    }
    return s;
  };
  validateSession();
  let client;
  try {
    client = await connect(config, { signal });
    if (client.endpoint.socket !== endpoint.socket || client.endpoint.home !== endpoint.home) throw new ApiError(409, 'codex-endpoint-changed', 'The configured endpoint changed.');
    const result = await client.call('thread/read', { threadId, includeTurns: false });
    const thread = result?.thread;
    if (thread?.id !== threadId) throw new ApiError(409, 'codex-thread-mismatch', 'The server returned a different thread.');
    // Import only associates an already server-owned root task. Unlike a
    // legacy handoff, this metadata-only path can run inside an active turn.
    const activeImport = activeSharedReference && initial.codexSharedOnly === true;
    if (activeImport && (thread.canAcceptDirectInput !== true || thread.parentThreadId || thread.forkedFromId)) {
      throw new ApiError(409, 'codex-handoff-required', 'Choose a directly addressable root task on this server.');
    }
    if (!(activeImport ? ['idle', 'active'].includes(thread.status?.type) : thread.status?.type === 'idle')) throw new ApiError(409, 'codex-handoff-required', 'The thread must already be loaded and idle on this server. No session was released.');
    const s = validateSession();
    const root = fs.realpathSync(WORKSPACES_DIR);
    const cwd = fs.realpathSync(path.join(WORKSPACES_DIR, s.path ?? s.id));
    if ((cwd !== root && !cwd.startsWith(root + path.sep)) || typeof thread.cwd !== 'string' || fs.realpathSync(thread.cwd) !== cwd) {
      throw new ApiError(409, 'codex-workspace-mismatch', 'The server and AM must use the same workspace.');
    }
    if (signal?.aborted || client.closed) throw new ApiError(409, 'codex-verification-lost', 'Connection lost before binding.');
    // Synchronous checks + durable write: no await between revalidation and commit.
    beforeCommit();
    return bindings.bind({ session: s, threadId, expectedRevision, cwd, endpointId: endpoint.id });
  } finally { client?.close(); }
}

export function contextError(error) {
  if (error instanceof ApiError) return error;
  const reason = error instanceof CodexBindingError ? error.code : 'verification-unavailable';
  const conflict = ['binding-conflict', 'bindings-busy'].includes(reason);
  return new ApiError(conflict ? 409 : 503, 'codex-context-unavailable', 'Codex context could not be verified or saved.', { reason });
}

// A new AM view of an existing shared conversation. No prompt, resume, process
// launch, workspace creation or Codex mutation occurs here. A persisted pending
// reference is safe to retry after a binding/fsync/connection failure.
export async function importSharedThread({ threadId }, {
  store, isRunning, bindings = codexBindings, config = observationConfig(),
  connect = ObservationClient.connect, signal, beforeCommit = () => {},
}) {
  if (!validThreadId(threadId)) throw new ApiError(400, 'invalid-input', 'An exact Codex thread UUID is required.');
  const endpoint = configuredEndpoint(config);
  let client;
  try {
    client = await connect(config, { signal });
    if (client.endpoint.socket !== endpoint.socket || client.endpoint.home !== endpoint.home) throw new ApiError(409, 'codex-endpoint-changed', 'The configured endpoint changed.');
    const { thread } = await client.call('thread/read', { threadId, includeTurns: false });
    if (thread?.id !== threadId || !['idle', 'active'].includes(thread.status?.type) || thread.canAcceptDirectInput !== true || thread.parentThreadId || thread.forkedFromId) {
      throw new ApiError(409, 'codex-handoff-required', 'Choose a loaded, directly addressable root task on this shared server.');
    }
    const root = fs.realpathSync(WORKSPACES_DIR);
    const cwd = typeof thread.cwd === 'string' ? fs.realpathSync(thread.cwd) : '';
    if (cwd !== root && !cwd.startsWith(root + path.sep)) throw new ApiError(409, 'codex-workspace-mismatch', 'This task is outside this manager’s configured workspace root.');
    const relative = path.relative(root, cwd);
    if (signal?.aborted || client.closed) throw new ApiError(409, 'codex-verification-lost', 'Connection lost before import.');
    beforeCommit();
    // No await between duplicate checks and creating the protective record.
    const matches = store.list().filter((s) => s.cli === 'codex' && s.codexSessionId === threadId);
    if (matches.length > 1) throw new ApiError(409, 'codex-pin-ambiguous', 'More than one AM session claims this thread.');
    let session = matches[0];
    if (session && !session.codexSharedOnly) throw new ApiError(409, 'codex-existing-session', 'This thread already belongs to an AM session. Use its verified handoff and binding workflow.');
    if (session?.archivedAt) throw new ApiError(409, 'codex-session-archived', 'The existing AM view is archived.');
    if (!session) {
      const name = (thread.name || thread.preview || 'Shared Codex task').replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 160);
      session = store.createCodexReference({ name, path: relative, threadId });
    }
    const existing = bindings.forSession(session.id);
    if (existing) {
      const context = contextForThread(threadId, { sessions: store.list(), bindings, endpoint });
      return { session, binding: existing, context };
    }
    // Reuse the full binding checks, including the stopped AM view, exact pin,
    // workspace, pending inputs and a second live read after persistence.
    const binding = await bindExistingThread({ sessionId: session.id, threadId, expectedRevision: 0 }, {
      getSession: store.get, sessions: store.list, isRunning, bindings, config, connect, signal, beforeCommit, activeSharedReference: true,
    });
    return { session, binding, context: contextForThread(threadId, { sessions: store.list(), bindings, endpoint }) };
  } finally { client?.close(); }
}

export function importOperationOrigin(raw, req) {
  if (req.method !== 'POST' || req.path.toLowerCase().replace(/\/+$/, '') !== '/api/codex/import') return null;
  const threadId = raw?.startsWith('codex-thread:') ? raw.slice('codex-thread:'.length) : null;
  if (!validThreadId(threadId) || req.body?.threadId !== threadId) return null;
  return {id:raw, type:'codex-thread', threadId, name:`Codex thread ${threadId}`};
}
