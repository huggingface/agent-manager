// Removed Gemini CLI regression & backward-compatibility checks:
//
// 1. Gemini CLI (`gemini`) is completely removed from the catalog, spawn list,
//    usage endpoint, and creation paths (UI, spawn, crons).
// 2. Historical `cli: 'gemini'` records left behind in `sessions.json`,
//    `runstate.json`, or `crons.json` on an upgraded Space do not crash boot
//    or any read route, are skipped by boot revival (`selectRevivable`), refuse
//    launch/prompt cleanly (`cli-unavailable`), and can still be archived or
//    deleted.
// 3. Antigravity (`antigravity` / `agy`) remains completely intact: catalog
//    entry, `GEMINI_API_KEY` readiness, `agy` launch command, and `$HOME/.agents/skills`.
// Run with: node test/removed-gemini-cli.test.mjs
import assert from 'node:assert/strict';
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

// ---- in-process checks: runstate revival, runner guard, skills, Antigravity ----
const UNIT = fs.mkdtempSync(path.join(os.tmpdir(), 'am-removed-gemini-unit-'));
process.env.DATA_DIR = UNIT;
const config = await import('../src/config.js');
const sessions = await import('../src/sessions.js');
const runner = await import('../src/runner.js');
const { selectRevivable } = await import('../src/runstate.js');
const { skillTargetDirs } = await import('../src/skills.js');
sessions.init();

console.log('\nin-process guards for removed CLI & Antigravity preservation');
check('gemini is absent from CLIS', config.cliById('gemini') === null);
check('antigravity remains in CLIS', config.cliById('antigravity')?.bin === 'agy');

const legacy = sessions.create({ name: 'old-gemini', cli: 'gemini', path: 'gem' });
const agy = sessions.create({ name: 'agy-1', cli: 'antigravity', path: 'agy' });
const now = Date.now();
const plan = selectRevivable({
  snapshot: { at: new Date(now - 60_000).toISOString(), sessions: { [legacy.id]: { running: true }, [agy.id]: { running: true } } },
  sessions: [
    { ...sessions.get(legacy.id), lastInputAt: now - 60_000 },
    { ...sessions.get(agy.id), lastInputAt: now - 60_000 },
  ],
  digests: new Map(), alive: new Set(), days: 3, now,
});
check('selectRevivable skips historical cli: "gemini" sessions', !plan.some((p) => p.id === legacy.id), JSON.stringify(plan));
check('selectRevivable still revives antigravity sessions', plan.some((p) => p.id === agy.id), JSON.stringify(plan));

let launchErr = null;
try { runner.ensureRunning(sessions.get(legacy.id)); } catch (e) { launchErr = e; }
check('ensureRunning refuses historical cli: "gemini" with 409 cli-unavailable',
  launchErr?.statusCode === 409 && launchErr?.code === 'cli-unavailable',
  launchErr ? `${launchErr.statusCode} ${launchErr.code}: ${launchErr.message}` : 'did not throw');

const skillTargets = skillTargetDirs({
  HOME: '/tmp/am-home',
  CLAUDE_CONFIG_DIR: '/tmp/am-claude',
  GEMINI_CLI_HOME: '/tmp/am-gemini-legacy',
  OPENCLAW_HOME: '/tmp/am-oc',
  AM_DISTRIBUTE_SKILLS: '1',
});
check('skillTargetDirs keeps HOME/.agents/skills (used by Antigravity)',
  skillTargets.includes('/tmp/am-home/.agents/skills'), JSON.stringify(skillTargets));
check('skillTargetDirs no longer targets GEMINI_CLI_HOME',
  !skillTargets.some((d) => d.includes('am-gemini-legacy')), JSON.stringify(skillTargets));

// ---- over HTTP against a seeded Space containing historical cli: "gemini" records ----
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'am-removed-gemini-http-'));
const bin = path.join(DATA_DIR, 'bin');
fs.mkdirSync(bin, { recursive: true });
for (const name of ['claude', 'agy']) {
  fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n[ "$1" = --version ] && echo "${name} 1.0.0" && exit 0\nsleep 60\n`, { mode: 0o755 });
}
fs.mkdirSync(path.join(DATA_DIR, 'home'), { recursive: true });
for (const folder of ['gem', 'gem-arch', 'peer']) {
  fs.mkdirSync(path.join(DATA_DIR, 'workspaces', folder), { recursive: true });
}

const seedSession = (id, name, cli, folder, extra = {}) => ({
  id, name, cli, path: folder,
  sessionUuid: `00000000-0000-4000-8000-${id.length.toString().padStart(12, '0')}`,
  createdAt: '2026-10-01T00:00:00.000Z', everStarted: true, ...extra,
});
fs.writeFileSync(path.join(DATA_DIR, 'sessions.json'), JSON.stringify([
  seedSession('old-gemini', 'old-gemini', 'gemini', 'gem'),
  seedSession('arch-gemini', 'arch-gemini', 'gemini', 'gem-arch', { archivedAt: '2026-10-15T00:00:00.000Z' }),
  seedSession('peer', 'peer', 'claude', 'peer'),
]));
fs.writeFileSync(path.join(DATA_DIR, 'runstate.json'), JSON.stringify({
  at: new Date().toISOString(),
  sessions: { 'old-gemini': { running: true, work: false } },
}));
fs.writeFileSync(path.join(DATA_DIR, 'crons.json'), JSON.stringify([
  {
    id: 'cron_legacy_gemini', name: 'legacy-gem', agent: { name: 'brand-new-gemini', cli: 'gemini' },
    prompt: 'Run legacy.', schedule: { cron: '0 0 1 1 *', tz: 'UTC' },
    runOnRestart: false, state: 'stopped',
    createdAt: '2026-10-01T00:00:00.000Z', updatedAt: '2026-10-01T00:00:00.000Z',
  },
]));

const PORT = await freePort();
const API = `http://127.0.0.1:${PORT}`;
const { SPACE_ID, AM_DISTRIBUTE_SKILLS, GEMINI_API_KEY, GOOGLE_API_KEY, ...BASE_ENV } = process.env;
const server = spawn('node', ['src/index.js'], {
  env: {
    ...BASE_ENV,
    PATH: `${bin}:${BASE_ENV.PATH || ''}`,
    PORT: String(PORT), DATA_DIR, HOME: path.join(DATA_DIR, 'home'),
    GEMINI_API_KEY: 'test-placeholder',
    AM_BASHRC: '/nonexistent', AM_ALLOW_MISSING_ORIGIN: '1', AM_CLAUDE_MODEL_PROBE: '0',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let log = '';
server.stdout.on('data', (chunk) => { log += chunk; });
server.stderr.on('data', (chunk) => { log += chunk; });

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

  console.log('\nHTTP API: catalog, reads with historical cli: "gemini", and refusals');
  const clis = await api('/api/clis');
  check('GET /api/clis returns 200', clis.status === 200);
  check('gemini is absent from GET /api/clis', !clis.json.some((c) => c.id === 'gemini'));
  const agyCat = clis.json.find((c) => c.id === 'antigravity');
  check('antigravity is present, available, and ready via GEMINI_API_KEY',
    agyCat?.available === true && agyCat?.ready === true, JSON.stringify(agyCat));

  for (const route of ['/api/sessions', '/api/tree', '/api/agents?include_archived=true', '/api/traces', '/api/crons']) {
    const r = await api(route);
    check(`GET ${route} succeeds with historical cli: "gemini" data`, r.status === 200, `${r.status} ${r.text.slice(0, 120)}`);
  }

  const sessionsList = (await api('/api/sessions')).json;
  const oldRow = sessionsList.find((s) => s.id === 'old-gemini');
  check('historical cli: "gemini" session is listed as stopped (not revived)', oldRow?.state === 'stopped', JSON.stringify(oldRow));

  const agentsRes = await api('/api/agents');
  check('gemini is absent from GET /api/agents clis[]', !agentsRes.json.clis.some((c) => c.id === 'gemini'));
  check('antigravity is present in GET /api/agents clis[]', agentsRes.json.clis.some((c) => c.id === 'antigravity'));

  const usageGemini = await api('/api/usage?provider=gemini');
  check('GET /api/usage?provider=gemini is rejected with 400', usageGemini.status === 400, `${usageGemini.status} ${usageGemini.text}`);

  const createSess = await api('/api/sessions', { method: 'POST', body: JSON.stringify({ name: 'nope', cli: 'gemini', path: 'w' }) });
  check('POST /api/sessions with cli: "gemini" returns 400', createSess.status === 400, `${createSess.status} ${createSess.text}`);

  const spawnAgent = await api('/api/agents?cli=gemini&from=peer', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: 'hi' });
  check('POST /api/agents?cli=gemini returns 400', spawnAgent.status === 400, `${spawnAgent.status} ${spawnAgent.text}`);

  const createCron = await api('/api/crons', {
    method: 'POST',
    body: JSON.stringify({ name: 'bad', agent: { name: 'g', cli: 'gemini' }, prompt: 'hi', schedule: { cron: '0 9 * * *', tz: 'UTC' } }),
  });
  check('POST /api/crons with cli: "gemini" returns 400', createCron.status === 400, `${createCron.status} ${createCron.text}`);

  const promptOld = await api('/api/agents/old-gemini/prompt?from=peer', {
    method: 'POST',
    body: JSON.stringify({ text: 'hello' }),
  });
  check('prompting historical cli: "gemini" fails gracefully with 409 cli-unavailable',
    promptOld.status === 409 && promptOld.json?.code === 'cli-unavailable',
    `${promptOld.status} ${promptOld.text}`);

  const archiveOld = await api('/api/sessions/old-gemini/archive', { method: 'POST', body: JSON.stringify({ archived: true }) });
  check('historical cli: "gemini" session can be archived', archiveOld.status === 200, `${archiveOld.status} ${archiveOld.text}`);

  const deleteOld = await api('/api/sessions/arch-gemini', { method: 'DELETE' });
  check('historical cli: "gemini" session can be deleted', deleteOld.status === 200, `${deleteOld.status} ${deleteOld.text}`);
} finally {
  server.kill('SIGTERM');
  await Promise.race([new Promise((r) => server.once('exit', r)), sleep(3000)]);
  if (server.exitCode === null) server.kill('SIGKILL');
  fs.rmSync(UNIT, { recursive: true, force: true });
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
