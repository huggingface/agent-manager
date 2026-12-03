import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { CodexBindings } from '../src/codex-bindings.js';
import { run, tuiSpec, localOrigin } from '../../scripts/am-codex-context.mjs';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'am-context-'));
process.env.DATA_DIR = root;
// This fixture includes standalone observation-only hosts.
delete process.env.AM_CODEX_BINDINGS_PILOT;
delete process.env.AM_CODEX_SHARED_CREATE;
const { bindExistingThread, configuredEndpoint, contextForThread, codexBindings, importOperationOrigin } = await import('../src/codex-context.js');
const { commandFor } = await import('../src/runner.js');
const threadId = '11111111-1111-4111-8111-111111111111';
const sessionUuid = '22222222-2222-4222-8222-222222222222';
const work = path.join(root, 'workspaces', 'a'); fs.mkdirSync(work, { recursive: true });
const config = { socket: path.join(root, 's'), home: root };
process.env.AM_CODEX_SHARED_SOCKET = config.socket;
process.env.AM_CODEX_SHARED_HOME = config.home;
fs.writeFileSync(config.socket, 'fixture path');
const endpoint = configuredEndpoint(config);
test.after(() => fs.rmSync(root, { recursive: true, force: true }));
function fixture(t) {
  const session = { id: 'a', name: 'Microduck', cli: 'codex', sessionUuid, codexSessionId: threadId, path: 'a' };
  const bindings = new CodexBindings(path.join(root, `map-${Math.random()}.json`));
  const facts = { running: false, sessions: [session] };
  const calls = [];
  const client = { endpoint, closed: false, close() { this.closed = true; }, async call(method, params) {
    calls.push({ method, params }); return { thread: { id: threadId, cwd: work, status: { type: 'idle' } } };
  } };
  const deps = { getSession: () => facts.sessions[0], sessions: () => facts.sessions, isRunning: () => facts.running,
    bindings, config, connect: async () => client };
  return { session, bindings, facts, calls, client, deps, request: { sessionId: 'a', threadId, expectedRevision: 0 } };
}
test('binds an already shared thread; native lookup survives independent reader restart', async (t) => {
  const f = fixture(t);
  const b = await bindExistingThread(f.request, f.deps);
  const answer = contextForThread(threadId, { sessions: f.facts.sessions, bindings: new CodexBindings(f.bindings.file), endpoint });
  assert.equal(answer.amSessionId, 'a'); assert.equal(answer.threadId, threadId);
  assert.equal(answer.workdir, work); assert.equal(b.revision, 1);
  assert.deepEqual(f.calls, [{ method: 'thread/read', params: { threadId, includeTurns: false } }]);
  assert.equal(f.client.closed, true);
  f.session.name = 'New display name';
  assert.equal(contextForThread(threadId, { sessions: f.facts.sessions, bindings: f.bindings, endpoint }).name, 'New display name');
  f.session.codexSessionId = sessionUuid;
  assert.throws(() => contextForThread(threadId, { sessions: f.facts.sessions, bindings: f.bindings, endpoint }), /no longer matches/);
});
test('running owner, queued input, duplicate pin and wrong pin are refused before contacting server', async (t) => {
  for (const change of [(f) => f.facts.running = true, (f) => f.session.pendingPrompt = 'unsent',
    (f) => f.session.pendingImagePaths = ['/image'], (f) => f.facts.sessions.push({ ...f.session, id: 'other' }),
    (f) => f.session.codexSessionId = sessionUuid]) {
    const f = fixture(t); change(f);
    await assert.rejects(bindExistingThread(f.request, f.deps)); assert.equal(f.calls.length, 0); assert.equal(f.bindings.read().length, 0);
  }
});
test('unloaded, active, unknown, wrong ID and wrong workspace cannot be adopted', async (t) => {
  for (const thread of [
    { id: threadId, cwd: work, status: { type: 'notLoaded' } },
    { id: threadId, cwd: work, status: { type: 'active', activeFlags: [] } },
    { id: threadId, cwd: work }, { id: sessionUuid, cwd: work, status: { type: 'idle' } },
    { id: threadId, cwd: root, status: { type: 'idle' } },
  ]) {
    const f = fixture(t); f.client.call = async () => ({ thread });
    await assert.rejects(bindExistingThread(f.request, f.deps)); assert.equal(f.bindings.read().length, 0); assert.ok(f.client.closed);
  }
});
test('rechecks owner and session after network waits; cancellation does not commit', async (t) => {
  for (const change of [(f) => f.facts.running = true, (f) => f.session.path = '',
    (f) => f.deps.signal = AbortSignal.abort(), (f) => f.client.closed = true]) {
    const f = fixture(t); const call = f.client.call;
    f.client.call = async (...args) => { const result = await call(...args); change(f); return result; };
    // signal is captured on entry, so cancellation fixture supplies its own controller.
    const controller = new AbortController(); f.deps.signal = controller.signal;
    const previous = f.client.call;
    f.client.call = async (...args) => { const result = await previous(...args); if (f.deps.signal !== controller.signal) controller.abort(); return result; };
    await assert.rejects(bindExistingThread(f.request, f.deps)); assert.equal(f.bindings.read().length, 0);
  }
});
test('a durable binding prevents legacy standalone relaunch even without endpoint config', () => {
  codexBindings.bind({ session: { id: 'protected', cli: 'codex', sessionUuid }, endpointId: endpoint.id, cwd: work, threadId, expectedRevision: 0 });
  const session = { id: 'protected', cli: 'codex', codexSessionId: threadId, codexRollout: '/old' };
  const launch = commandFor(session);
  assert.match(launch, /am-codex-context.mjs/);
  assert.match(launch, /tui 'protected'/);
  assert.ok(!launch.includes('--last') && !launch.includes('/old'));
  assert.ok(!commandFor({ id: 'unrelated', cli: 'codex' }).includes('am-codex-context'));
  assert.ok(!commandFor({ id: 'protected', cli: 'claude' }).includes('am-codex-context'));
});
test('helper uses native ID and explicit local AM config; no inherited AM attribution fallback', async () => {
  const file = path.join(root, 'client.json'); fs.writeFileSync(file, JSON.stringify({ baseUrl: 'http://127.0.0.1:1234' }));
  const output = [], requests = [];
  const fetchImpl = async (url, options) => { requests.push({ url, options }); return Response.json({ amSessionId: 'a', threadId }); };
  await run(['--config', file, 'resolve', '--id-only'], { env: { AM_ID: 'wrong', CODEX_THREAD_ID: threadId }, fetchImpl, print: (x) => output.push(x) });
  assert.deepEqual(output, ['a']); assert.ok(requests[0].url.endsWith(threadId));
  assert.equal(requests[0].options.headers['x-am-request'], '1'); assert.equal(requests[0].options.redirect, 'error');
  await assert.rejects(run(['--config', file], { env: { AM_ID: 'wrong' }, fetchImpl }), /CODEX_THREAD_ID/);
  await assert.rejects(run(['--config', file], { env: { CODEX_THREAD_ID: threadId }, fetchImpl: async () => new Response('private', { status: 403 }) }), /HTTP 403/);
  fs.writeFileSync(file, JSON.stringify({ baseUrl: 'https://external.example' }));
  await assert.rejects(run(['--config', file], { env: { CODEX_THREAD_ID: threadId }, fetchImpl }), /local AM/);
});
test('TUI uses exact remote resume and clears inherited AM attribution without a shell', async () => {
  const target = { socket: '/tmp/socket with spaces', codexHome: '/tmp/home', workdir: work, threadId };
  const spec = tuiSpec(target, { PATH: '/bin', AM_ID: 'wrong', AM_PANE_PID: '123', CODEX_THREAD_ID: sessionUuid });
  assert.deepEqual(spec.args, ['--remote', 'unix:///tmp/socket with spaces', 'resume', threadId]);
  assert.deepEqual(spec.options.env, { PATH: '/bin', CODEX_HOME: '/tmp/home' });
  const file = path.join(root, 'tui.json'); fs.writeFileSync(file, '{"baseUrl":"http://localhost:1234"}');
  let launched;
  const code = await run(['--config', file, 'tui', 'Microduck'], { fetchImpl: async () => Response.json(target), launch: (...args) => {
    launched = args; const child = new EventEmitter(); setImmediate(() => child.emit('exit', 0)); return child;
  } });
  assert.equal(code, 0); assert.equal(launched[0], 'codex'); assert.deepEqual(launched[1], spec.args);
});


test('self-import has explicit native attribution and never borrows AM_ID or operator',async()=>{
 const requests=[];
 const fetchImpl=async(url,options)=>{requests.push({url,options});return Response.json({context:{amSessionId:'imported',threadId}});};
 const output=[];
 await run(['--base-url','http://127.0.0.1:1234','import','--id-only'],{env:{CODEX_THREAD_ID:threadId,AM_ID:'neighbor'},fetchImpl,print:v=>output.push(v)});
 assert.deepEqual(output,['imported']);assert.equal(requests.length,1);
 assert.equal(requests[0].options.method,'POST');assert.equal(requests[0].options.headers['x-am-origin'],`codex-thread:${threadId}`);
 assert.deepEqual(JSON.parse(requests[0].options.body),{threadId});
 assert.equal(requests[0].url,'http://127.0.0.1:1234/api/codex/import');
 await assert.rejects(run(['--base-url','http://127.0.0.1:1234','import'],{env:{AM_ID:'neighbor'},fetchImpl}),/CODEX_THREAD_ID/);
 assert.equal(requests.length,1);
 const req={method:'POST',path:'/api/codex/import',body:{threadId}};
 assert.equal(importOperationOrigin(`codex-thread:${threadId}`,req).type,'codex-thread');
 for(const bad of [{...req,method:'GET'},{...req,path:'/api/agents'},{...req,body:{threadId:sessionUuid}}])assert.equal(importOperationOrigin(`codex-thread:${threadId}`,bad),null);
 assert.equal(importOperationOrigin('operator',req),null);
});

test('shared helper supports configured loopback interfaces without allowing remote hosts', () => {
  assert.equal(localOrigin('http://127.0.0.2:7860'), 'http://127.0.0.2:7860');
  assert.equal(localOrigin('http://[::1]:7860'), 'http://[::1]:7860');
  for (const origin of ['http://192.168.0.1:7860', 'http://127.example:7860', 'http://127.0.0.1.example:7860', 'http://user@127.0.0.2:7860']) {
    assert.throws(() => localOrigin(origin));
  }
});
test('archived mapping remains readable but explicitly denies messaging; missing/stale mappings never resolve',async t=>{
 const f=fixture(t);await bindExistingThread(f.request,f.deps);
 const resolve=()=>contextForThread(threadId,{sessions:f.facts.sessions,bindings:f.bindings,endpoint});
 assert.deepEqual(resolve().messaging,{allowed:true});
 f.session.archivedAt='2026-10-18T10:36:08.732Z';
 const archived=resolve();assert.equal(archived.amSessionId,f.session.id);assert.equal(archived.messaging.allowed,false);assert.equal(archived.messaging.code,'codex-sender-archived');assert.match(archived.messaging.action,/Restore/);
 f.facts.sessions=[];assert.throws(resolve,{code:'codex-binding-stale'});
 f.facts.sessions=[{...f.session,sessionUuid:'replacement'}];assert.throws(resolve,{code:'codex-binding-stale'});
});
test('id-only helper cannot silently present an archived mapping as a usable sender',async()=>{
 const args=['--base-url','http://127.0.0.1:7860','resolve','--id-only'];let printed=false;
 const fetchImpl=async()=>Response.json({amSessionId:'a',threadId,messaging:{allowed:false,code:'codex-sender-archived',action:'Restore the same session.'}});
 await assert.rejects(run(args,{env:{CODEX_THREAD_ID:threadId},fetchImpl,print:()=>printed=true}),/codex-sender-archived.*Restore/);
 assert.equal(printed,false);
});

test('contextForThread refuses a workspace that no longer resolves to the bound cwd, unless display is asked', async (t) => {
  const f = fixture(t); await bindExistingThread(f.request, f.deps);
  fs.mkdirSync(path.join(root, 'workspaces', 'b'), { recursive: true }); f.session.path = 'b';
  assert.throws(() => contextForThread(threadId, { sessions: f.facts.sessions, bindings: f.bindings, endpoint }), { code: 'codex-workspace-changed' });
  assert.equal(contextForThread(threadId, { sessions: f.facts.sessions, bindings: f.bindings.snapshot(), endpoint, display: true }).workdir, work,
    'display: the workspace as it was recorded when the thread was bound');
});

test('standalone Codex attribution resolves exact native AM session pins when shared server is unconfigured', () => {
  const standaloneThread = '77777777-7777-4777-8777-777777777777';
  const session = { id: 'standalone-codex', name: 'Standalone Agent', cli: 'codex', sessionUuid, codexSessionId: standaloneThread, path: 'a' };
  const sessions = [session];

  // Standalone resolution with config: null
  const res = contextForThread(standaloneThread, { sessions, config: null });
  assert.equal(res.amSessionId, 'standalone-codex');
  assert.equal(res.name, 'Standalone Agent');
  assert.equal(res.threadId, standaloneThread);
  assert.equal(res.endpointId, null);
  assert.equal(res.revision, null);
  assert.equal(res.workdir, work);
  assert.equal(res.archivedAt, null);
  assert.deepEqual(res.messaging, { allowed: true });

  // Archived standalone session returns messaging.allowed = false
  session.archivedAt = '2026-12-03T12:00:00.000Z';
  const archived = contextForThread(standaloneThread, { sessions, config: null });
  assert.equal(archived.amSessionId, 'standalone-codex');
  assert.equal(archived.messaging.allowed, false);
  assert.equal(archived.messaging.code, 'codex-sender-archived');
  assert.match(archived.messaging.action, /Restore/);
  session.archivedAt = null;

  // Unknown thread throws codex-unmapped
  assert.throws(() => contextForThread('99999999-9999-4999-8999-999999999999', { sessions, config: null }), { code: 'codex-unmapped' });

  // Ambiguous pins (multiple sessions claiming same thread) throws codex-pin-ambiguous
  const duplicate = { id: 'other', name: 'Duplicate', cli: 'codex', sessionUuid: '33333333-3333-4333-8333-333333333333', codexSessionId: standaloneThread, path: 'a' };
  assert.throws(() => contextForThread(standaloneThread, { sessions: [session, duplicate], config: null }), { code: 'codex-pin-ambiguous' });

  // Shared-only session on unconfigured host throws codex-not-configured
  const sharedOnly = { id: 'shared-ref', name: 'Shared Ref', cli: 'codex', sessionUuid: '44444444-4444-4444-8444-444444444444', codexSessionId: standaloneThread, path: 'a', codexSharedOnly: true };
  assert.throws(() => contextForThread(standaloneThread, { sessions: [sharedOnly], config: null }), { code: 'codex-not-configured' });

  // Missing or escaping workspace throws codex-workspace-changed
  const missingWork = { id: 'missing', name: 'Missing', cli: 'codex', sessionUuid: '55555555-5555-4555-8555-555555555555', codexSessionId: standaloneThread, path: 'nonexistent-dir' };
  assert.throws(() => contextForThread(standaloneThread, { sessions: [missingWork], config: null }), { code: 'codex-workspace-changed' });

  // Display mode accepts workspace without requiring disk verification
  const displayRes = contextForThread(standaloneThread, { sessions: [missingWork], config: null, display: true });
  assert.equal(displayRes.amSessionId, 'missing');
  assert.equal(displayRes.workdir, path.resolve(root, 'workspaces', 'nonexistent-dir'));

  // Durably bound thread/session from earlier test (threadId bound to 'protected') throws codex-not-configured without shared endpoint
  const legacyBoundSession = [{ id: 'protected', name: 'Protected', cli: 'codex', sessionUuid, codexSessionId: threadId, path: 'a' }];
  assert.throws(() => contextForThread(threadId, { sessions: legacyBoundSession, config: null }), { code: 'codex-not-configured' });
  // Changing sessionUuid or workspace still refuses without shared endpoint rather than resolving as standalone
  const altered = [{ id: 'protected', name: 'Protected', cli: 'codex', sessionUuid: '99999999-9999-4999-8999-999999999999', codexSessionId: threadId, path: 'b' }];
  assert.throws(() => contextForThread(threadId, { sessions: altered, config: null }), { code: 'codex-not-configured' });

  // Custom durably bound session throws codex-not-configured
  const boundFile = path.join(root, 'bound-test.json');
  const boundBindings = new CodexBindings(boundFile);
  fs.writeFileSync(boundFile, JSON.stringify({
    version: 1,
    bindings: [{
      amSessionId: session.id,
      amSessionUuid: session.sessionUuid,
      threadId: standaloneThread,
      endpointId: endpoint.id,
      cwd: work,
      revision: 1,
      boundAt: new Date().toISOString()
    }]
  }));
  assert.throws(() => contextForThread(standaloneThread, { sessions, bindings: boundBindings, config: null }), { code: 'codex-not-configured' });

  // Unreadable / corrupted bindings file fails closed
  const corruptFile = path.join(root, 'corrupt-test.json');
  const corruptBindings = new CodexBindings(corruptFile);
  fs.writeFileSync(corruptFile, 'not valid json');
  assert.throws(() => contextForThread(standaloneThread, { sessions, bindings: corruptBindings, config: null }), (err) => err.code === 'bindings-unavailable');
});
