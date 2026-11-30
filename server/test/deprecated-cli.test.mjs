// Generic CLI deprecation mechanism (assertCreatable + cli-deprecated):
//
// Uses the env-gated test-only `test-deprecated` CLI (`AM_TEST_DEPRECATED_CLI=1`)
// so the reusable deprecation path stays tested even after Gemini CLI is removed:
//   - GET /api/clis exposes `deprecated: true`, `replacement`, `deprecationNote`
//   - GET /api/agents omits the deprecated CLI from `clis[]`
//   - POST /api/sessions, POST /api/agents spawn, POST /api/crons, PUT /api/crons/:id
//     switching TO it, and cron firing for a new session all refuse with `cli-deprecated`
//   - Existing sessions still launch, revive, and take prompts; existing crons
//     targeting them still fire and can be edited without changing CLI.
// Run with: node test/deprecated-cli.test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { nativeFetch as fetch } from './native-client.mjs';
import { freePort } from './free-port.mjs';

let pass = 0; let fail = 0;
const check = (name, ok, detail = '') => {
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `  ${detail}`}`);
  ok ? pass++ : fail++;
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---- in-process: launch command & revive work for a deprecated CLI ----
const UNIT = fs.mkdtempSync(path.join(os.tmpdir(), 'am-deprecated-unit-'));
process.env.DATA_DIR = UNIT;
process.env.AM_TEST_DEPRECATED_CLI = '1';
const sessions = await import('../src/sessions.js');
const runner = await import('../src/runner.js');
const { selectRevivable } = await import('../src/runstate.js');
sessions.init();

const fresh = sessions.create({ name: 'dep-1', cli: 'test-deprecated', path: 'd' });
sessions.update(fresh.id, { pendingPrompt: 'hi there' });
check('deprecated CLI first launch rides queued prompt',
  runner.commandFor(sessions.get(fresh.id)) === "exec test-deprecated -i 'hi there'",
  runner.commandFor(sessions.get(fresh.id)));
sessions.update(fresh.id, { everStarted: true });
check('deprecated CLI relaunch runs binary',
  runner.commandFor(sessions.get(fresh.id)) === 'exec test-deprecated',
  runner.commandFor(sessions.get(fresh.id)));

const now = Date.now();
const plan = selectRevivable({
  snapshot: { at: new Date(now - 60_000).toISOString(), sessions: { [fresh.id]: { running: true } } },
  sessions: [{ ...sessions.get(fresh.id), lastInputAt: now - 3600_000 }],
  digests: new Map(), alive: new Set(), days: 3, now,
});
check('deprecated CLI existing session is still revived', plan.some((p) => p.id === fresh.id), JSON.stringify(plan));

// ---- over HTTP with AM_TEST_DEPRECATED_CLI=1 ----
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'am-deprecated-http-'));
const bin = path.join(DATA_DIR, 'bin');
fs.mkdirSync(bin, { recursive: true });
const fakeTui = (name) => `#!${process.execPath}
const fs = require('fs');
const log = process.env.DATA_DIR + '/fake-${name}.log';
if (process.argv.includes('--version')) { console.log('${name} 1.0.0'); process.exit(0); }
fs.appendFileSync(log, 'argv: ' + process.argv.slice(2).join(' ') + '\\n');
process.stdout.write('\\x1b[H\\x1b[J> ');
process.stdin.setRawMode && process.stdin.setRawMode(true);
process.stdin.resume();
setTimeout(() => process.exit(0), 60000);
`;
for (const name of ['test-deprecated', 'claude']) fs.writeFileSync(path.join(bin, name), fakeTui(name), { mode: 0o755 });
fs.mkdirSync(path.join(DATA_DIR, 'home'), { recursive: true });
for (const folder of ['dep', 'peer']) fs.mkdirSync(path.join(DATA_DIR, 'workspaces', folder), { recursive: true });

fs.writeFileSync(path.join(DATA_DIR, 'sessions.json'), JSON.stringify([
  { id: 'old-dep', name: 'old-dep', cli: 'test-deprecated', path: 'dep', sessionUuid: '00000000-0000-4000-8000-000000000001', createdAt: '2026-10-01T00:00:00.000Z', everStarted: true },
  { id: 'peer', name: 'peer', cli: 'claude', path: 'peer', sessionUuid: '00000000-0000-4000-8000-000000000002', createdAt: '2026-10-01T00:00:00.000Z', everStarted: true },
]));
fs.writeFileSync(path.join(DATA_DIR, 'crons.json'), JSON.stringify([
  { id: 'cron_existing', name: 'existing', agent: { name: 'old-dep', cli: 'test-deprecated' }, prompt: 'Run.', schedule: { cron: '0 0 1 1 *', tz: 'UTC' }, runOnRestart: false, state: 'stopped', createdAt: '2026-10-01T00:00:00.000Z', updatedAt: '2026-10-01T00:00:00.000Z' },
  { id: 'cron_new', name: 'brand-new', agent: { name: 'new-dep', cli: 'test-deprecated' }, prompt: 'Run.', schedule: { cron: '0 0 1 1 *', tz: 'UTC' }, runOnRestart: false, state: 'stopped', createdAt: '2026-10-01T00:00:00.000Z', updatedAt: '2026-10-01T00:00:00.000Z' },
  { id: 'cron_claude', name: 'claude-job', agent: { name: 'peer', cli: 'claude' }, prompt: 'Run.', schedule: { cron: '0 0 1 1 *', tz: 'UTC' }, runOnRestart: false, state: 'stopped', createdAt: '2026-10-01T00:00:00.000Z', updatedAt: '2026-10-01T00:00:00.000Z' },
]));

const PORT = await freePort();
const API = `http://127.0.0.1:${PORT}`;
const { SPACE_ID, AM_DISTRIBUTE_SKILLS, ...BASE_ENV } = process.env;
const server = spawn('node', ['src/index.js'], {
  env: {
    ...BASE_ENV,
    PATH: `${bin}:${BASE_ENV.PATH || ''}`,
    PORT: String(PORT), DATA_DIR, HOME: path.join(DATA_DIR, 'home'),
    AM_TEST_DEPRECATED_CLI: '1', AM_BASHRC: '/nonexistent',
    AM_ALLOW_MISSING_ORIGIN: '1', AM_CLAUDE_MODEL_PROBE: '0',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let log = '';
server.stdout.on('data', (c) => { log += c; });
server.stderr.on('data', (c) => { log += c; });

const api = async (route, init = {}) => {
  const headers = new Headers(init.headers || {});
  headers.set('x-am-request', '1');
  if (init.body && !headers.has('content-type')) headers.set('content-type', 'application/json');
  if (init.method && init.method !== 'GET' && !route.includes('from=')) headers.set('x-am-origin', 'operator');
  const res = await fetch(`${API}${route}`, { ...init, headers });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, json, text };
};

try {
  let ready = false;
  for (let i = 0; i < 120; i++) {
    try { if ((await fetch(`${API}/api/health`)).ok) { ready = true; break; } } catch {}
    await sleep(100);
  }
  if (!ready) throw new Error(`server did not start:\n${log}`);

  const clis = (await api('/api/clis')).json;
  const dep = clis.find((c) => c.id === 'test-deprecated');
  check('GET /api/clis reports deprecated metadata',
    dep?.deprecated === true && dep?.replacement === 'antigravity' && /deprecated/i.test(dep?.deprecationNote || ''),
    JSON.stringify(dep));

  const agents = (await api('/api/agents')).json;
  check('GET /api/agents omits deprecated CLI from spawnable clis[]',
    !agents.clis.some((c) => c.id === 'test-deprecated'));

  const createSess = await api('/api/sessions', { method: 'POST', body: JSON.stringify({ name: 'nope', cli: 'test-deprecated', path: 'w' }) });
  check('POST /api/sessions refuses deprecated CLI with 400 cli-deprecated',
    createSess.status === 400 && createSess.json?.code === 'cli-deprecated', `${createSess.status} ${createSess.text}`);

  const spawnRes = await api('/api/agents?cli=test-deprecated&from=peer', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: 'hi' });
  check('POST /api/agents spawn refuses deprecated CLI with 400 cli-deprecated',
    spawnRes.status === 400 && spawnRes.json?.code === 'cli-deprecated', `${spawnRes.status} ${spawnRes.text}`);

  const createCron = await api('/api/crons', {
    method: 'POST',
    body: JSON.stringify({ name: 'bad', agent: { name: 'x', cli: 'test-deprecated' }, prompt: 'hi', schedule: { cron: '0 9 * * *', tz: 'UTC' } }),
  });
  check('POST /api/crons refuses deprecated CLI with 400 cli-deprecated',
    createCron.status === 400 && createCron.json?.code === 'cli-deprecated', `${createCron.status} ${createCron.text}`);

  const switchCron = await api('/api/crons/cron_claude', {
    method: 'PUT',
    body: JSON.stringify({ agent: { name: 'peer', cli: 'test-deprecated' } }),
  });
  check('PUT /api/crons/:id switching TO a deprecated CLI refuses with 400 cli-deprecated',
    switchCron.status === 400 && switchCron.json?.code === 'cli-deprecated', `${switchCron.status} ${switchCron.text}`);

  const editExistingCron = await api('/api/crons/cron_existing', {
    method: 'PUT',
    body: JSON.stringify({ name: 'existing-renamed', agent: { name: 'old-dep', cli: 'test-deprecated' } }),
  });
  check('PUT /api/crons/:id editing a cron that already names the deprecated CLI succeeds',
    editExistingCron.status === 200 && editExistingCron.json?.agent?.cli === 'test-deprecated',
    `${editExistingCron.status} ${editExistingCron.text}`);

  const fireNewCron = await api('/api/crons/cron_new/run', { method: 'POST' });
  check('firing a cron that would create a deprecated CLI session refuses with 400 cli-deprecated',
    fireNewCron.status === 400 && fireNewCron.json?.code === 'cli-deprecated', `${fireNewCron.status} ${fireNewCron.text}`);
} finally {
  server.kill('SIGTERM');
  await Promise.race([new Promise((r) => server.once('exit', r)), sleep(3000)]);
  if (server.exitCode === null) server.kill('SIGKILL');
  fs.rmSync(UNIT, { recursive: true, force: true });
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
