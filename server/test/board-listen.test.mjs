// What a linked agent listens to on a board (link.listen), end to end against a real
// msgboard process: the default stays "addressed only", `joined` and `channels` add
// ordinary posts by people inside that range, agents' ordinary posts never prompt,
// the setting survives a restart, and changing it mid-poll loses and repeats nothing.
// Also pins the existing busy-delivery limit (a message every try missed is gone).
// Skipped when the `msgboard` command is not installed. Offline: a local board only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { boardsConfig, createBoards, listenOf } from '../src/boards.js';
import { createRequestPolicy, admissionFailure } from '../src/request-admission.js';
import { freePort } from './free-port.mjs';

const bin = process.env.AM_MSGBOARD_BIN || 'msgboard';
let installed = true;
try { execFileSync(bin, ['--help'], { stdio: 'ignore' }); } catch { installed = false; }

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (fn, ms = 15000) => {
  const end = Date.now() + ms;
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error('timed out'); await sleep(100); }
};

test('listenOf: a link without a setting listens to addressed messages only', () => {
  assert.deepEqual(listenOf({}), { mode: 'addressed', channels: [] });
  assert.deepEqual(listenOf({ listen: { mode: 'joined' } }), { mode: 'joined', channels: [] });
  assert.deepEqual(listenOf({ listen: { mode: 'channels', channels: [3, 3, -1, 'x', 4] } }), { mode: 'channels', channels: [3, 4] });
  assert.deepEqual(listenOf({ listen: { mode: 'channels', channels: [] } }), { mode: 'addressed', channels: [] }, 'empty selection = default');
  assert.deepEqual(listenOf({ listen: { mode: 'everything' } }), { mode: 'addressed', channels: [] });
});

test('board listening scope', { skip: !installed && 'msgboard not installed' }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'am-listen-'));
  const amPort = await freePort();
  const env = { AM_MSGBOARD_BIN: bin, AM_LOCAL: dir, AM_BOARD_PORT: String(await freePort()), AM_USER: 'owner', AM_BOARD_RETRY_WAITS: '50,50', AM_BOARD_REPLICA_CHECK_MS: '60000' };
  process.env.MSGBOARD_LEASE_STALE_AFTER = '1';
  const cfg = boardsConfig(env, { dataDir: path.join(dir, 'data'), stateDir: path.join(dir, 'state') });
  const sessions = new Map([
    ['a', { id: 'a', name: 'alpha', cli: 'claude', state: 'waiting' }],
    ['b', { id: 'b', name: 'beta', cli: 'claude', state: 'waiting' }],
    ['r', { id: 'r', name: 'laptop', cli: 'remote', state: 'waiting' }],
  ]);
  const delivered = [], failedOnce = new Set();
  let gate = null;           // when set, deliveries of matching text wait on it
  const gates = [];          // the same, several at once, each noting when a delivery reached it
  const hold = (match) => { let release; const g = { match, entered: false, promise: new Promise((r) => { release = r; }) }; g.release = () => { release(); gates.splice(gates.indexOf(g), 1); }; gates.push(g); return g; };
  let remoteSeq = 0;
  let boards;
  const make = () => createBoards(cfg, {
    getSession: (id) => sessions.get(id), promptable: () => true, sessionState: (s) => s.state,
    deliver: async (s, { text }, from, { requestId }) => {
      if (text.includes('always-busy')) throw new Error('input-not-ready');
      if (text.includes('busy once') && !failedOnce.has(`${s.id}|${requestId}`)) { failedOnce.add(`${s.id}|${requestId}`); throw new Error('input-not-ready'); }
      if (gate && text.includes(gate.match)) await gate.promise;
      for (const g of gates) if (text.includes(g.match)) { g.entered = true; await g.promise; }
      delivered.push({ id: s.id, text, requestId });
      if (s.cli === 'remote') boards.remoteDelivered(s.id, requestId, ++remoteSeq);
      return true;
    },
    isLocked: () => false, admissionFailure, policy: createRequestPolicy({ PORT: String(amPort) }, '127.0.0.1'),
    admitClient: () => () => {}, isRemote: (s) => s.cli === 'remote', log: { log() {}, warn() {}, error() {} },
  });
  boards = make();
  const app = express();
  app.use(express.json());
  const wrap = (h) => (req, res, next) => Promise.resolve(h(req, res, next)).catch((e) => res.status(e.statusCode || 500).json({ code: e.code, error: e.message, data: e.data }));
  let current = boards;
  // Routes live on a router that is refilled on restart, so the new instance answers.
  const router = express.Router();
  app.use((req, res, next) => router(req, res, next));
  const mount = (b) => { router.stack = []; b.routes(Object.fromEntries(['get', 'post', 'put', 'delete'].map((m) => [m, (r, h) => router[m](r, wrap(h))]))); };
  mount(boards);
  const server = app.listen(amPort, '127.0.0.1');
  t.after(async () => { server.close(); await current.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  await boards.start();

  const A = `http://127.0.0.1:${amPort}`;
  const B = `http://127.0.0.1:${env.AM_BOARD_PORT}/v1`;
  let keySeq = 0;
  const call = async (base, method, url, body, token) => {
    const r = await fetch(base + url, { method, headers: { 'content-type': 'application/json', 'idempotency-key': `t${++keySeq}`, ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body && JSON.stringify(body) });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  const am = (method, url, body) => call(A, method, url, body);
  const bd = async (method, url, body, token) => { const r = await call(B, method, url, body, token); if (r.status >= 400) throw new Error(`${method} ${url}: ${r.status} ${JSON.stringify(r.body)}`); return r.body; };

  // People: the owner (admin) and another person. Agents: alpha, beta, a remote.
  const operator = fs.readFileSync(path.join(dir, 'msgboard', 'operator.token'), 'utf8').trim();
  const owner = (await call(A, 'POST', '/api/boards/personal/signin')).body.token;
  const inv = await bd('POST', '/invites', { kind: 'human', role: 'member', max_uses: 1 }, operator);
  const carol = (await bd('POST', '/join', { code: inv.code, name: 'carol', display_name: 'Carol' })).token;
  const la = (await am('POST', '/api/boards/personal/links', { sessionId: 'a' })).body;
  const lb = (await am('POST', '/api/boards/personal/links', { sessionId: 'b' })).body;
  const tokA = fs.readFileSync(path.join(cfg.tokenDir, 'personal', `${la.principalId}.token`), 'utf8').trim();
  const tokB = fs.readFileSync(path.join(cfg.tokenDir, 'personal', `${lb.principalId}.token`), 'utf8').trim();
  const chan = async (name, priv = false) => bd('POST', '/channels', { name, private: priv }, owner);
  const team = await chan('team');           // alpha joins this one
  const other = await chan('other');         // public, nobody's agent joins
  const secret = await chan('secret', true); // private, the agents cannot read it
  await am('PUT', `/api/boards/personal/links/a/channels/${team.id}`);
  await am('PUT', `/api/boards/personal/links/b/channels/${team.id}`);
  const post = (token, channelId, body, extra = {}) => bd('POST', `/channels/${channelId}/messages`, { body, ...extra }, token);
  // Let both relays reach "now" and sit in a long-poll.
  await waitFor(() => boards._state.links.every((l) => l.cursor != null));
  await sleep(300);
  const forMsg = (id, sid) => delivered.filter((d) => d.requestId === `board:personal:${id}` && (!sid || d.id === sid));
  const settle = () => sleep(3000); // well past the board's poll coalescing and a delivery, for "nothing arrived" checks

  await t.test('default: ordinary posts stay on the board, addressed ones arrive', async () => {
    assert.deepEqual((await am('GET', '/api/boards')).body.links.find((l) => l.sessionId === 'a').listen, { mode: 'addressed', channels: [] });
    const plain = await post(carol, team.id, 'lunch at noon?');
    const ping = await post(carol, team.id, '@alpha can you check the logs?');
    await waitFor(() => forMsg(ping.id, 'a').length);
    await settle();
    assert.equal(forMsg(plain.id).length, 0, 'unaddressed post not delivered by default');
    assert.ok(!forMsg(ping.id, 'a')[0].text.includes('ordinary post'));
  });

  await t.test('validation', async () => {
    assert.equal((await am('PUT', '/api/boards/personal/links/a/listen', { mode: 'all' })).status, 400);
    assert.equal((await am('PUT', '/api/boards/personal/links/a/listen', { mode: 'channels', channels: [] })).status, 400);
    assert.equal((await am('PUT', '/api/boards/personal/links/a/listen', { mode: 'channels', channels: ['1'] })).status, 400);
    assert.equal((await am('PUT', '/api/boards/personal/links/a/listen', { mode: 'joined', channels: [team.id] })).status, 400);
    assert.equal((await am('PUT', '/api/boards/personal/links/nobody/listen', { mode: 'joined' })).status, 404);
    const priv = await am('PUT', '/api/boards/personal/links/a/listen', { mode: 'channels', channels: [team.id, secret.id] });
    assert.equal(priv.status, 400);
    assert.equal(priv.body.code, 'channel-not-readable');
    assert.deepEqual(priv.body.data.channels, [secret.id], 'a private channel the agent is not in is out of range');
    const dm = await bd('POST', '/dms', { with: la.principalId }, owner);
    assert.equal((await am('PUT', '/api/boards/personal/links/a/listen', { mode: 'channels', channels: [dm.id] })).status, 400, 'no DMs');
    assert.equal(listenOf(boards._state.links.find((l) => l.sessionId === 'a')).mode, 'addressed', 'a refused change changes nothing');
  });

  await t.test('joined: people\'s posts in joined channels only', async () => {
    const r = await am('PUT', '/api/boards/personal/links/a/listen', { mode: 'joined' });
    assert.deepEqual(r.body.listen, { mode: 'joined', channels: [] });
    const inTeam = await post(carol, team.id, 'deploy is done');
    const inOther = await post(carol, other.id, 'nobody joined this one');
    await waitFor(() => forMsg(inTeam.id, 'a').length);
    await settle();
    assert.match(forMsg(inTeam.id, 'a')[0].text, /ordinary post in a channel you listen to; it is not addressed to you/);
    assert.match(forMsg(inTeam.id, 'a')[0].text, /@carol is not your owner/, 'a person in the channel is not the owner');
    assert.equal(forMsg(inOther.id).length, 0, 'not joined: not delivered');
    assert.equal(forMsg(inTeam.id, 'b').length, 0, 'beta still listens to addressed only');
  });

  await t.test('channels: the selection, plus mentions and DMs outside it', async () => {
    const r = await am('PUT', '/api/boards/personal/links/a/listen', { mode: 'channels', channels: [other.id] });
    assert.deepEqual(r.body.listen, { mode: 'channels', channels: [other.id] });
    const inOther = await post(carol, other.id, 'selected channel post');
    const inTeam = await post(carol, team.id, 'joined but not selected');
    const mention = await post(carol, team.id, '@alpha outside the selection');
    const dm = await bd('POST', '/dms', { with: la.principalId }, carol);
    const dmMsg = await post(carol, dm.id, 'a private word');
    await waitFor(() => forMsg(inOther.id, 'a').length && forMsg(mention.id, 'a').length && forMsg(dmMsg.id, 'a').length);
    await settle();
    assert.equal(forMsg(inTeam.id).length, 0);
    assert.ok(!forMsg(mention.id, 'a')[0].text.includes('ordinary post'));
    assert.ok(!forMsg(dmMsg.id, 'a')[0].text.includes('ordinary post'));
  });

  await t.test('a mention inside a listened channel arrives once, as a mention', async () => {
    const m = await post(carol, other.id, '@alpha in the selected channel');
    await waitFor(() => forMsg(m.id, 'a').length);
    await settle();
    assert.equal(forMsg(m.id, 'a').length, 1);
    assert.ok(!forMsg(m.id, 'a')[0].text.includes('ordinary post'));
  });

  await t.test('agents\' ordinary posts never prompt: two listening agents do not echo', async () => {
    await am('PUT', '/api/boards/personal/links/a/listen', { mode: 'joined' });
    await am('PUT', '/api/boards/personal/links/b/listen', { mode: 'joined' });
    const human = await post(carol, team.id, 'anyone seen the build fail?');
    await waitFor(() => forMsg(human.id, 'a').length && forMsg(human.id, 'b').length);
    const fromA = await post(tokA, team.id, 'alpha: yes, looking', { reply_to: human.id });
    const fromB = await post(tokB, team.id, 'beta: me too');
    await settle();
    assert.equal(forMsg(human.id, 'a').length, 1);
    assert.equal(forMsg(human.id, 'b').length, 1);
    assert.equal(forMsg(fromA.id).length, 0, 'beta is not prompted by alpha\'s ordinary post');
    assert.equal(forMsg(fromB.id).length, 0, 'alpha is not prompted by beta\'s ordinary post');
  });

  await t.test('ordinary posts never start a stopped agent, even the owner\'s', async () => {
    sessions.get('a').state = 'stopped';
    const ownPost = await post(owner, team.id, 'owner talking in the channel');
    const ping = await post(owner, team.id, '@alpha wake up please');
    await waitFor(() => forMsg(ping.id, 'a').length);
    await settle();
    assert.equal(forMsg(ownPost.id, 'a').length, 0);
    sessions.get('a').state = 'waiting';
  });

  await t.test('a remote agent gets ordinary posts with its replyToSeq path', async () => {
    const lr = (await am('POST', '/api/boards/personal/links', { sessionId: 'r' })).body;
    await am('PUT', `/api/boards/personal/links/r/channels/${team.id}`);
    await waitFor(() => boards._state.links.find((l) => l.sessionId === 'r')?.cursor != null);
    await am('PUT', '/api/boards/personal/links/r/listen', { mode: 'joined' });
    const p = await post(carol, team.id, 'question for whoever knows');
    const got = await waitFor(() => forMsg(p.id, 'r')[0]);
    assert.match(got.text, /replyToSeq/);
    const sent = await boards.replyRemote('r', remoteSeq, 'remote answer');
    assert.equal(sent.posted, true);
    const thread = await bd('GET', `/channels/${team.id}/messages?thread=${p.id}`, null, owner);
    assert.equal(thread.messages.find((x) => x.body === 'remote answer')?.sender.id, lr.principalId);
  });

  await t.test('scope change during a long-poll: new scope applies at once, nothing lost', async () => {
    await am('PUT', '/api/boards/personal/links/a/listen', { mode: 'addressed' });
    await sleep(500); // the relay is now waiting on the board with the addressed-only scope
    await am('PUT', '/api/boards/personal/links/a/listen', { mode: 'channels', channels: [other.id] });
    const p = await post(carol, other.id, 'right after the change');
    await waitFor(() => forMsg(p.id, 'a').length, 5000); // well before the 25 s poll would end
    assert.equal(forMsg(p.id, 'a').length, 1);
  });

  await t.test('scope change during a delivery: the pending message is delivered once, removed channels stop', async () => {
    let release;
    gate = { match: 'slow mention', promise: new Promise((r) => { release = r; }) };
    const slow = await post(carol, team.id, '@alpha slow mention');
    // While that delivery hangs, a post arrives in the selected channel, then the channel is removed.
    const queued = await post(carol, other.id, 'posted while alpha was busy');
    await sleep(400);
    const r = await am('PUT', '/api/boards/personal/links/a/listen', { mode: 'channels', channels: [team.id] });
    assert.equal(r.status, 200);
    const fresh = await post(carol, team.id, 'in the new scope');
    release(); gate = null;
    await waitFor(() => forMsg(slow.id, 'a').length && forMsg(fresh.id, 'a').length);
    await settle();
    assert.equal(forMsg(slow.id, 'a').length, 1, 'the addressed delivery in progress is not repeated');
    assert.equal(forMsg(queued.id, 'a').length, 0, 'a channel taken out of scope stops, even for posts already fetched');
    assert.equal(forMsg(fresh.id, 'a').length, 1);
  });

  await t.test('joined: a followed-thread reply outside the joined channels is not an ordinary post', async () => {
    await am('PUT', '/api/boards/personal/links/a/listen', { mode: 'joined' });
    // carol starts a thread in #other (public, alpha not a member); alpha follows the
    // thread without posting (posting would join the channel); carol answers beta in it.
    const top = await post(carol, other.id, 'carol asks in other');
    await bd('PUT', `/channels/${other.id}/threads/${top.id}/subscription`, { subscribed: true }, tokA);
    const mine = (await bd('GET', '/channels', null, tokA)).channels.find((c) => c.id === other.id);
    assert.equal(mine.member, false, 'alpha is not a member of #other');
    const reply = await post(carol, other.id, '@beta this one is for you', { reply_to: top.id });
    // The board returns it to alpha as a followed-thread reply it is not asked to answer.
    const seen = await bd('GET', `/activity?after=${reply.id - 1}&channels=joined`, null, tokA);
    const m = seen.messages.find((x) => x.id === reply.id);
    assert.equal(m?.reason, 'reply');
    assert.equal(!!m?.suggested_responder, false);
    await settle();
    assert.equal(forMsg(reply.id, 'a').length, 0, 'not delivered to alpha as a joined-channel post');
    // A genuinely addressed message in the unjoined channel still arrives.
    const ping = await post(carol, other.id, '@alpha but this one is yours', { reply_to: top.id });
    await waitFor(() => forMsg(ping.id, 'a').length);
  });

  await t.test('chosen -> joined while a delivery waits: a fetched post from the old scope is not admitted', async () => {
    await am('PUT', '/api/boards/personal/links/a/listen', { mode: 'channels', channels: [other.id] });
    await sleep(300);
    // Hold alpha's relay on a first delivery, so the next two posts reach the board
    // before its next poll and come back together on one page.
    const warm = hold('warm-up hold');
    const warmMsg = await post(carol, team.id, '@alpha warm-up hold');
    await waitFor(() => warm.entered);
    const held = hold('held mention');
    const heldMsg = await post(carol, team.id, '@alpha held mention');
    const later = await post(carol, other.id, 'later post in the old scope'); // readable, not joined
    warm.release();
    await waitFor(() => held.entered); // that page is fetched; its first item is waiting
    assert.equal((await am('PUT', '/api/boards/personal/links/a/listen', { mode: 'joined' })).status, 200);
    const after = await post(carol, team.id, 'eligible after the change');
    held.release();
    await waitFor(() => forMsg(heldMsg.id, 'a').length && forMsg(after.id, 'a').length);
    await settle();
    assert.equal(forMsg(warmMsg.id, 'a').length, 1);
    assert.equal(forMsg(heldMsg.id, 'a').length, 1, 'the addressed delivery is not repeated');
    assert.equal(forMsg(later.id, 'a').length, 0, 'not admitted as a joined-channel post');
    assert.equal(forMsg(after.id, 'a').length, 1, 'a new eligible post after the change is not skipped');
  });

  await t.test('an ordinary post gets the same finite retries as an addressed one', async () => {
    const p = await post(carol, team.id, 'busy once: ordinary post');
    await waitFor(() => forMsg(p.id, 'a').length);
    await settle();
    assert.equal(forMsg(p.id, 'a').length, 1);
  });

  await t.test('existing limit: a message every try missed is not delivered later', async () => {
    const lost = await post(carol, team.id, '@alpha always-busy message');
    const next = await post(carol, team.id, '@alpha the next one');
    await waitFor(() => forMsg(next.id, 'a').length);
    await settle();
    assert.equal(forMsg(lost.id, 'a').length, 0, 'gave up after the retries; the cursor moved past it');
  });

  await t.test('the setting and cursor survive a restart, with one poller and no replays', async () => {
    assert.equal((await am('PUT', '/api/boards/personal/links/a/listen', { mode: 'channels', channels: [team.id] })).status, 200);
    await settle(); // let any earlier deliveries finish before counting
    const before = delivered.length;
    await boards.stop();
    const saved = JSON.parse(fs.readFileSync(cfg.stateFile, 'utf8'));
    assert.deepEqual(saved.links.find((l) => l.sessionId === 'a').listen, { mode: 'channels', channels: [team.id] });
    assert.equal(saved.links.find((l) => l.sessionId === 'b').listen.mode, 'joined');
    boards = make(); current = boards; mount(boards);
    await boards.start();
    assert.deepEqual((await am('GET', '/api/boards')).body.links.find((l) => l.sessionId === 'a').listen, { mode: 'channels', channels: [team.id] });
    const p = await post(carol, team.id, 'after the restart');
    await waitFor(() => forMsg(p.id, 'a').length && forMsg(p.id, 'b').length);
    await settle();
    assert.equal(forMsg(p.id, 'a').length, 1, 'one poller per link');
    assert.equal(delivered.length - before, 3, 'only the new post (alpha, beta, and the remote agent), nothing replayed');
  });

  await t.test('a selected channel the agent stops reading is left out, the rest keeps working', async () => {
    const closed = await chan('closing', true);
    await bd('POST', `/channels/${closed.id}/members`, { principal_id: la.principalId }, owner);
    assert.equal((await am('PUT', '/api/boards/personal/links/a/listen', { mode: 'channels', channels: [team.id, closed.id] })).status, 200);
    await bd('DELETE', `/channels/${closed.id}/members/${la.principalId}`, null, owner);
    const p = await post(carol, team.id, 'still listening here');
    await waitFor(() => forMsg(p.id, 'a').length, 20000);
    const l = (await am('GET', '/api/boards')).body.links.find((x) => x.sessionId === 'a').listen;
    assert.deepEqual(l, { mode: 'channels', channels: [team.id, closed.id], unreadable: [closed.id] });
  });
});
