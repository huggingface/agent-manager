// The personal board and the built-in relay, end to end against a real msgboard
// process. Skipped when the `msgboard` command is not installed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { boardsConfig, createBoards, boardUrl } from '../src/boards.js';
import { createRequestPolicy, admissionFailure } from '../src/request-admission.js';

const bin = process.env.AM_MSGBOARD_BIN || 'msgboard';
let installed = true;
try { execFileSync(bin, ['--help'], { stdio: 'ignore' }); } catch { installed = false; }

const waitFor = async (fn, ms = 15000) => {
  const end = Date.now() + ms;
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 200)); }
};

test('external board addresses are https only', () => {
  assert.equal(boardUrl('https://team.hf.space/'), 'https://team.hf.space');
  assert.equal(boardUrl('http://team.hf.space'), null);
  assert.equal(boardUrl('https://u:p@team.hf.space'), null);
  assert.equal(boardUrl('javascript:alert(1)'), null);
});

test('personal board: device sign-in, proxy checks, relay delivery', { skip: !installed && 'msgboard not installed' }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'am-boards-'));
  const env = { AM_MSGBOARD_BIN: bin, AM_LOCAL: dir, AM_BOARD_PORT: String(18000 + Math.floor(Math.random() * 1000)), AM_USER: 'owner', AM_BOARD_RETRY_WAITS: '100' };
  const cfg = boardsConfig(env, { dataDir: path.join(dir, 'data'), stateDir: path.join(dir, 'state') });
  const sessions = new Map([['agent-1', { id: 'agent-1', name: 'helper', cli: 'claude', state: 'waiting' }],
                            ['shell-1', { id: 'shell-1', name: 'sh', cli: 'shell', state: 'idle' }]]);
  const delivered = [], failedOnce = new Set();
  const policy = createRequestPolicy({ PORT: '7999' }, '127.0.0.1');
  const boards = createBoards(cfg, {
    getSession: (id) => sessions.get(id), promptable: (s) => s.cli !== 'shell', sessionState: (s) => s.state,
    deliver: async (s, { text }, from, { requestId }) => {
      if (text.includes('busy now') && !failedOnce.has(requestId)) { failedOnce.add(requestId); throw new Error('input-not-ready'); }
      delivered.push({ id: s.id, text, requestId }); return true;
    },
    isLocked: () => false, admissionFailure, policy, admitClient: () => () => {}, log: { log() {}, warn() {}, error() {} },
  });
  const app = express();
  app.use('/board', (req, res) => boards.proxy(req, res));
  app.use(express.json());
  const wrap = (h) => (req, res, next) => Promise.resolve(h(req, res, next)).catch((e) => res.status(e.statusCode || 500).json({ code: e.code, error: e.message }));
  boards.routes(Object.fromEntries(['get', 'post', 'delete'].map((m) => [m, (r, h) => app[m](r, wrap(h))])));
  const server = app.listen(7999, '127.0.0.1');
  t.after(async () => { server.close(); await boards.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  await boards.start();

  const A = 'http://127.0.0.1:7999';
  const json = async (method, url, body, headers = {}) => {
    const r = await fetch(A + url, { method, headers: { 'content-type': 'application/json', ...headers }, body: body && JSON.stringify(body) });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  // A browser gets its own device token; the operator token never leaves the server.
  const { body: { token: owner } } = await json('POST', '/api/boards/personal/signin');
  assert.match(owner, /^fbt_/);
  assert.notEqual(owner, fs.readFileSync(path.join(dir, 'msgboard', 'operator.token'), 'utf8').trim());
  const me = await json('GET', '/board/v1/me', null, { 'X-Msgboard-Token': owner });
  assert.equal(me.body.display_name, 'owner');

  // Writes through the proxy from another site are refused before reaching the board.
  const foreign = await json('POST', '/board/v1/channels', { name: 'x' }, { 'X-Msgboard-Token': owner, Origin: 'https://evil.example' });
  assert.equal(foreign.status, 403);

  // Only agent sessions can be linked.
  assert.equal((await json('POST', '/api/boards/personal/links', { sessionId: 'shell-1' })).status, 404);
  const link = (await json('POST', '/api/boards/personal/links', { sessionId: 'agent-1' })).body;
  assert.equal(link.sessionId, 'agent-1');
  const listed = (await json('GET', '/api/boards')).body;
  assert.ok(!JSON.stringify(listed).includes('fbt_'), 'no token in the board list');
  await waitFor(() => JSON.parse(fs.readFileSync(cfg.stateFile, 'utf8')).links[0].cursor != null);

  // The owner DMs the agent: delivered once, with the reply instructions.
  const B = (method, p, body, tok) => json(method, `/board/v1${p}`, body, { 'X-Msgboard-Token': tok, Origin: A, 'Idempotency-Key': `k${Math.random().toString(36).slice(2)}` });
  const dm = (await B('POST', '/dms', { with: link.principalId }, owner)).body;
  const posted = (await B('POST', `/channels/${dm.id}/messages`, { body: 'hello agent' }, owner)).body;
  const got = await waitFor(() => delivered.find((d) => d.requestId === `board:personal:${posted.id}`));
  assert.equal(got.id, 'agent-1');
  assert.match(got.text, /hello agent/);
  assert.match(got.text, /is your owner\./);

  // A busy agent that misses a prompt gets it again on the next try.
  const busy = (await B('POST', `/channels/${dm.id}/messages`, { body: 'busy now' }, owner)).body;
  await waitFor(() => delivered.find((d) => d.requestId === `board:personal:${busy.id}`));
  assert.ok(failedOnce.has(`board:personal:${busy.id}`));

  // Someone else may not wake a stopped agent.
  const invite = (await B('POST', '/invites', { kind: 'human', role: 'member' }, owner)).body;
  const guest = (await json('POST', '/board/v1/join', { code: invite.code, name: 'guest' }, { Origin: A })).body.token;
  sessions.get('agent-1').state = 'stopped';
  const dm2 = (await B('POST', '/dms', { with: link.principalId }, guest)).body;
  const held = (await B('POST', `/channels/${dm2.id}/messages`, { body: 'wake up' }, guest)).body;
  const after = (await B('POST', `/channels/${dm.id}/messages`, { body: 'owner again' }, owner)).body;
  await waitFor(() => delivered.find((d) => d.requestId === `board:personal:${after.id}`));
  assert.ok(!delivered.some((d) => d.requestId === `board:personal:${held.id}`));
});
