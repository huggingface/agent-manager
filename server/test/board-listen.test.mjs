// What a linked agent listens to on a board (link.listen), end to end against a real
// msgboard process: the default ("Mentions") stays addressed-only, `channels` adds new
// top-level posts in the channels the agent is a member of, and `all_threads` adds every
// reply there too, in threads it never followed,
// people's and agents' posts follow the same rules (own posts never come back), an
// ordinary post never starts a stopped agent, the setting survives a restart, and changing it
// mid-poll or mid-page loses and repeats nothing.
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
  assert.deepEqual(listenOf({}), { mode: 'addressed' });
  assert.deepEqual(listenOf({ listen: { mode: 'channels' } }), { mode: 'channels' });
  assert.deepEqual(listenOf({ listen: { mode: 'all_threads' } }), { mode: 'all_threads' });
  for (const old of ['joined', 'threads']) assert.deepEqual(listenOf({ listen: { mode: old } }), { mode: 'addressed' }, 'earlier draft names are not kept');
  assert.deepEqual(listenOf({ listen: { mode: 'everything' } }), { mode: 'addressed' });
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
  // Alpha's "which channels am I in" request (GET /v1/channels) can be held, to change the
  // mode while the relay waits for it. boards.js uses the global fetch.
  const realFetch = globalThis.fetch;
  let channelsHold = null;
  globalThis.fetch = async (url, opts = {}) => {
    const h = channelsHold;
    if (h && /\/v1\/channels$/.test(String(url)) && (opts.method || 'GET') === 'GET' && opts.headers?.authorization === `Bearer ${h.token}`) { h.entered = true; await h.promise; }
    return realFetch(url, opts);
  };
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
  t.after(async () => { globalThis.fetch = realFetch; server.close(); await current.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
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
  await am('PUT', `/api/boards/personal/links/a/channels/${team.id}`);
  await am('PUT', `/api/boards/personal/links/b/channels/${team.id}`);
  const post = (token, channelId, body, extra = {}) => bd('POST', `/channels/${channelId}/messages`, { body, ...extra }, token);
  // Let both relays reach "now" and sit in a long-poll.
  await waitFor(() => boards._state.links.every((l) => l.cursor != null));
  await sleep(300);
  const forMsg = (id, sid) => delivered.filter((d) => d.requestId === `board:personal:${id}` && (!sid || d.id === sid));
  const settle = () => sleep(3000); // well past the board's poll coalescing and a delivery, for "nothing arrived" checks

  const listen = (sid, mode) => am('PUT', `/api/boards/personal/links/${sid}/listen`, { mode });
  const listenView = async (sid) => (await am('GET', '/api/boards')).body.links.find((l) => l.sessionId === sid).listen;
  // Hold alpha's relay on a first delivery so the posts that follow reach the board before
  // its next poll and come back together on one page.
  const onePage = async (tag) => { const warm = hold(tag); const m = await post(carol, team.id, `@alpha ${tag}`); await waitFor(() => warm.entered); return { warm, m }; };

  await t.test('default (Mentions): ordinary posts stay on the board, addressed ones arrive', async () => {
    assert.deepEqual(await listenView('a'), { mode: 'addressed' });
    const plain = await post(carol, team.id, 'lunch at noon?');
    const ping = await post(carol, team.id, '@alpha can you check the logs?');
    await waitFor(() => forMsg(ping.id, 'a').length);
    await settle();
    assert.equal(forMsg(plain.id).length, 0, 'unaddressed post not delivered by default');
    assert.ok(!forMsg(ping.id, 'a')[0].text.includes('ordinary post'));
  });

  await t.test('validation', async () => {
    assert.equal((await listen('a', 'all')).status, 400);
    for (const old of ['joined', 'threads', 'replies']) assert.equal((await listen('a', old)).status, 400);
    assert.equal((await am('PUT', '/api/boards/personal/links/a/listen', { mode: 'channels', channels: [team.id] })).status, 400, 'no channel list');
    assert.equal((await am('PUT', '/api/boards/personal/links/a/listen', [])).status, 400);
    assert.equal((await listen('nobody', 'channels')).status, 404);
    assert.deepEqual(await listenView('a'), { mode: 'addressed' }, 'a refused change changes nothing');
  });

  await t.test('All threads: new posts and thread replies in joined channels only', async () => {
    const r = await listen('a', 'all_threads');
    assert.deepEqual(r.body, { boardId: 'personal', sessionId: 'a', listen: { mode: 'all_threads' } });
    const inTeam = await post(carol, team.id, 'deploy is done');
    const inOther = await post(carol, other.id, 'nobody joined this one');
    await waitFor(() => forMsg(inTeam.id, 'a').length);
    // A reply in a joined channel's thread alpha never posted in or followed.
    const reply = await post(carol, team.id, 'and the rollback plan is ready', { reply_to: inTeam.id });
    await waitFor(() => forMsg(reply.id, 'a').length);
    await settle();
    assert.match(forMsg(inTeam.id, 'a')[0].text, /ordinary post in a channel you listen to; it is not addressed to you/);
    assert.match(forMsg(inTeam.id, 'a')[0].text, /@carol is not your owner/, 'a person in the channel is not the owner');
    assert.match(forMsg(reply.id, 'a')[0].text, /ordinary post/);
    assert.equal(forMsg(inOther.id).length, 0, 'not joined: not delivered');
    assert.equal(forMsg(inTeam.id, 'b').length, 0, 'beta still listens to mentions only');
  });

  await t.test('All threads keeps mentions and DMs; a mention in a joined channel arrives once, as a mention', async () => {
    const inTeam = await post(carol, team.id, '@alpha in a joined channel');
    const inOther = await post(carol, other.id, '@alpha outside its channels');
    const dm = await bd('POST', '/dms', { with: la.principalId }, carol);
    const dmMsg = await post(carol, dm.id, 'a private word');
    await waitFor(() => forMsg(inTeam.id, 'a').length && forMsg(inOther.id, 'a').length && forMsg(dmMsg.id, 'a').length);
    await settle();
    assert.equal(forMsg(inTeam.id, 'a').length, 1, 'no duplicate addressed delivery');
    for (const m of [inTeam, inOther, dmMsg]) assert.ok(!forMsg(m.id, 'a')[0].text.includes('ordinary post'));
  });

  await t.test('authors alike: agents\' posts follow the same rules as people\'s; own posts never come back', async () => {
    await listen('b', 'all_threads');
    const human = await post(carol, team.id, 'anyone seen the build fail?');
    const agentRoot = await post(tokB, team.id, 'beta: build 42 failed on lint');
    const agentReply = await post(tokA, team.id, 'alpha: looking at it', { reply_to: agentRoot.id });
    const agentMention = await post(tokB, team.id, '@alpha can you take the flaky test?');
    const outside = await post(tokB, other.id, 'beta in #other, where alpha is not a member');
    await waitFor(() => forMsg(human.id, 'a').length && forMsg(human.id, 'b').length && forMsg(agentRoot.id, 'a').length
      && forMsg(agentReply.id, 'b').length && forMsg(agentMention.id, 'a').length);
    await settle();
    for (const m of [human, agentRoot, agentMention]) assert.equal(forMsg(m.id, 'a').length, 1, 'once each');
    assert.equal(forMsg(human.id, 'b').length, 1);
    assert.equal(forMsg(agentReply.id, 'b').length, 1, 'an agent\'s reply reaches another Channels listener');
    assert.equal(forMsg(agentRoot.id, 'b').length, 0, 'own post never comes back');
    assert.equal(forMsg(agentReply.id, 'a').length, 0, 'own post never comes back');
    assert.equal(forMsg(outside.id, 'a').length, 0, 'an agent post outside its channels is not ordinary traffic');
    assert.ok(!forMsg(agentMention.id, 'a')[0].text.includes('ordinary post'), 'mention + channel overlap: once, as addressed');
    const text = forMsg(agentRoot.id, 'a')[0].text;
    assert.match(text, /being told about it is not a request to answer/);
    assert.match(text, /do not continue an exchange of acknowledgements/);
    assert.match(text, /@beta is not your owner/);
  });

  await t.test('ordinary posts never start a stopped agent, even the owner\'s', async () => {
    sessions.get('a').state = 'stopped';
    const ownPost = await post(owner, team.id, 'owner talking in the channel');
    const agentPost = await post(tokB, team.id, 'beta talking in the channel');
    const agentReply = await post(tokB, team.id, 'beta replying in the channel', { reply_to: ownPost.id });
    const ping = await post(owner, team.id, '@alpha wake up please');
    await waitFor(() => forMsg(ping.id, 'a').length);
    await settle();
    assert.equal(forMsg(ownPost.id, 'a').length, 0);
    assert.equal(forMsg(agentPost.id, 'a').length, 0, 'an agent\'s ordinary post does not start it');
    assert.equal(forMsg(agentReply.id, 'a').length, 0);
    sessions.get('a').state = 'waiting';
  });

  await t.test('a remote agent gets ordinary posts with its replyToSeq path', async () => {
    const lr = (await am('POST', '/api/boards/personal/links', { sessionId: 'r' })).body;
    await am('PUT', `/api/boards/personal/links/r/channels/${team.id}`);
    await waitFor(() => boards._state.links.find((l) => l.sessionId === 'r')?.cursor != null);
    await listen('r', 'all_threads');
    const p = await post(carol, team.id, 'question for whoever knows');
    const got = await waitFor(() => forMsg(p.id, 'r')[0]);
    assert.match(got.text, /replyToSeq/);
    const sent = await boards.replyRemote('r', remoteSeq, 'remote answer');
    assert.equal(sent.posted, true);
    const thread = await bd('GET', `/channels/${team.id}/messages?thread=${p.id}`, null, owner);
    assert.equal(thread.messages.find((x) => x.body === 'remote answer')?.sender.id, lr.principalId);
  });

  await t.test('scope change during a long-poll: new scope applies at once, nothing lost', async () => {
    await listen('a', 'addressed');
    await sleep(500); // the relay is now waiting on the board with the mentions-only scope
    await listen('a', 'all_threads');
    const p = await post(carol, team.id, 'right after the change');
    await waitFor(() => forMsg(p.id, 'a').length, 5000); // well before the 25 s poll would end
    assert.equal(forMsg(p.id, 'a').length, 1);
  });

  await t.test('All threads -> Mentions while an addressed delivery on the page is held', async () => {
    const { warm, m: warmMsg } = await onePage('warm-up hold');
    const held = hold('held mention');
    const heldMsg = await post(carol, team.id, '@alpha held mention');
    const later = await post(carol, team.id, 'ordinary post fetched on the same page');
    warm.release();
    await waitFor(() => held.entered); // that page is fetched; its first item is waiting
    assert.equal((await listen('a', 'addressed')).status, 200);
    const plainAfter = await post(carol, team.id, 'ordinary post after the change');
    const pingAfter = await post(carol, team.id, '@alpha mention after the change');
    held.release();
    await waitFor(() => forMsg(heldMsg.id, 'a').length && forMsg(pingAfter.id, 'a').length);
    await settle();
    assert.equal(forMsg(warmMsg.id, 'a').length, 1);
    assert.equal(forMsg(heldMsg.id, 'a').length, 1, 'the addressed delivery in progress is not repeated');
    assert.equal(forMsg(later.id, 'a').length, 0, 'a fetched ordinary post is judged by the new mode');
    assert.equal(forMsg(plainAfter.id, 'a').length, 0);
    assert.equal(forMsg(pingAfter.id, 'a').length, 1, 'a new addressed post after the change is not skipped');
  });

  await t.test('All threads -> Mentions while the relay is reading the agent\'s channels', async () => {
    assert.equal((await listen('a', 'all_threads')).status, 200);
    await sleep(300);
    let release;
    const h = channelsHold = { token: tokA, entered: false, promise: new Promise((r) => { release = r; }) };
    const p = await post(carol, team.id, 'ordinary post while membership is read');
    await waitFor(() => h.entered);
    assert.equal((await listen('a', 'addressed')).status, 200);
    channelsHold = null; release();
    const ping = await post(carol, team.id, '@alpha after the membership read');
    await waitFor(() => forMsg(ping.id, 'a').length);
    await settle();
    assert.equal(forMsg(p.id, 'a').length, 0, 'the mode is checked again after the membership request');
  });

  await t.test('nested modes, authors alike: Channels takes roots, All threads roots and every reply', async () => {
    const posts = async (tag) => {
      const root = await post(carol, team.id, `${tag}: carol root`);
      const agentRoot = await post(tokB, team.id, `${tag}: beta root`);
      // Replies in threads alpha never followed or posted in.
      const reply = await post(carol, team.id, `${tag}: carol reply`, { reply_to: agentRoot.id });
      const agentReply = await post(tokB, team.id, `${tag}: beta reply`, { reply_to: root.id });
      const mentionReply = await post(carol, team.id, `@alpha ${tag}: a reply for you`, { reply_to: root.id });
      const outside = await post(tokB, other.id, `${tag}: beta root outside`);
      const outsideReply = await post(carol, other.id, `${tag}: carol reply outside`, { reply_to: outside.id });
      const own = await post(tokA, team.id, `${tag}: alpha root`);
      return { root, agentRoot, reply, agentReply, mentionReply, outside, outsideReply, own };
    };
    assert.deepEqual((await listen('a', 'channels')).body.listen, { mode: 'channels' });
    await sleep(300);
    const c = await posts('channels');
    // Board shape: a reply carries its root's id in thread_id (a root has null); an
    // unfollowed reply comes back as an ordinary channel message, not reason=reply.
    const seen = (await bd('GET', `/activity?after=${c.root.id - 1}&channels=joined`, null, tokA)).messages;
    assert.equal(seen.find((x) => x.id === c.root.id)?.thread_id, null);
    assert.equal(seen.find((x) => x.id === c.reply.id)?.thread_id, c.agentRoot.id);
    assert.equal(seen.find((x) => x.id === c.reply.id)?.reason, 'channel');
    await waitFor(() => forMsg(c.root.id, 'a').length && forMsg(c.agentRoot.id, 'a').length && forMsg(c.mentionReply.id, 'a').length);
    await settle();
    assert.equal(forMsg(c.root.id, 'a').length, 1, 'Channels: a person\'s root');
    assert.equal(forMsg(c.agentRoot.id, 'a').length, 1, 'Channels: an agent\'s root');
    assert.equal(forMsg(c.reply.id, 'a').length, 0, 'Channels: no unaddressed replies (person)');
    assert.equal(forMsg(c.agentReply.id, 'a').length, 0, 'Channels: no unaddressed replies (agent)');
    assert.equal(forMsg(c.mentionReply.id, 'a').length, 1, 'an addressed reply arrives in every mode, once');
    assert.ok(!forMsg(c.mentionReply.id, 'a')[0].text.includes('ordinary post'));
    for (const k of ['outside', 'outsideReply', 'own']) assert.equal(forMsg(c[k].id, 'a').length, 0, k);

    assert.deepEqual((await listen('a', 'all_threads')).body.listen, { mode: 'all_threads' });
    await sleep(300);
    const t2 = await posts('all');
    await waitFor(() => ['root', 'agentRoot', 'reply', 'agentReply', 'mentionReply'].every((k) => forMsg(t2[k].id, 'a').length));
    await settle();
    for (const k of ['root', 'agentRoot', 'reply', 'agentReply', 'mentionReply']) assert.equal(forMsg(t2[k].id, 'a').length, 1, `All threads: ${k} once`);
    assert.match(forMsg(t2.agentReply.id, 'a')[0].text, /ordinary post/);
    for (const k of ['outside', 'outsideReply', 'own']) assert.equal(forMsg(t2[k].id, 'a').length, 0, k);
  });

  await t.test('All threads -> Channels while an earlier delivery on the page is held', async () => {
    assert.equal((await listen('a', 'all_threads')).status, 200);
    await sleep(300);
    const { warm, m: warmMsg } = await onePage('warm-up nested');
    const held = hold('held nested mention');
    const heldMsg = await post(carol, team.id, '@alpha held nested mention');
    const root = await post(carol, team.id, 'root fetched under All threads');
    const reply = await post(tokB, team.id, 'reply fetched under All threads', { reply_to: root.id });
    warm.release();
    await waitFor(() => held.entered);
    assert.equal((await listen('a', 'channels')).status, 200);
    const rootAfter = await post(tokB, team.id, 'root after the change');
    const replyAfter = await post(carol, team.id, 'reply after the change', { reply_to: rootAfter.id });
    held.release();
    await waitFor(() => forMsg(heldMsg.id, 'a').length && forMsg(root.id, 'a').length && forMsg(rootAfter.id, 'a').length);
    await settle();
    assert.equal(forMsg(warmMsg.id, 'a').length, 1);
    assert.equal(forMsg(heldMsg.id, 'a').length, 1, 'the accepted mention is not repeated');
    assert.equal(forMsg(root.id, 'a').length, 1, 'a fetched root stays eligible');
    assert.equal(forMsg(reply.id, 'a').length, 0, 'a fetched reply is judged by the new mode');
    assert.equal(forMsg(rootAfter.id, 'a').length, 1, 'a new root after the change arrives');
    assert.equal(forMsg(replyAfter.id, 'a').length, 0);
  });

  await t.test('All threads -> Channels while the relay is reading the agent\'s channels', async () => {
    assert.equal((await listen('a', 'all_threads')).status, 200);
    const base = await post(carol, team.id, 'a thread to reply in');
    await waitFor(() => forMsg(base.id, 'a').length);
    await sleep(300);
    let release;
    const h = channelsHold = { token: tokA, entered: false, promise: new Promise((r) => { release = r; }) };
    const reply = await post(carol, team.id, 'reply while membership is read', { reply_to: base.id });
    await waitFor(() => h.entered);
    assert.equal((await listen('a', 'channels')).status, 200);
    channelsHold = null; release();
    const rootAfter = await post(carol, team.id, 'root after the membership read');
    await waitFor(() => forMsg(rootAfter.id, 'a').length);
    await settle();
    assert.equal(forMsg(reply.id, 'a').length, 0, 'the reply is checked against the mode after the read');
  });

  await t.test('All threads: a followed-thread reply outside the joined channels is not an ordinary post', async () => {
    await listen('a', 'all_threads');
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
    // Nor under Channels.
    await listen('a', 'channels');
    const reply2 = await post(carol, other.id, '@beta another one for you', { reply_to: top.id });
    await settle();
    assert.equal(forMsg(reply2.id, 'a').length, 0, 'not delivered to alpha as a Channels post');
    // A genuinely addressed message in the unjoined channel still arrives, once.
    const ping = await post(carol, other.id, '@alpha but this one is yours', { reply_to: top.id });
    await waitFor(() => forMsg(ping.id, 'a').length);
    await settle();
    assert.equal(forMsg(ping.id, 'a').length, 1);
  });

  await t.test('Channels: a channel joined through AM while a poll waits is heard at once (roots); one left is not', async () => {
    assert.equal((await listen('a', 'channels')).status, 200);
    await sleep(500); // the relay is waiting on the board with its old channel list
    const extra = await chan('extra');
    assert.equal((await am('PUT', `/api/boards/personal/links/a/channels/${extra.id}`)).status, 200);
    const inside = await post(carol, extra.id, 'alpha is in extra');
    // The board fixes a long-poll's channel list when it starts; AM cuts the waiting poll
    // short after a join, so the post arrives well before that poll would have ended.
    await waitFor(() => forMsg(inside.id, 'a').length, 5000);
    await am('DELETE', `/api/boards/personal/links/a/channels/${extra.id}`);
    const outside = await post(carol, extra.id, 'alpha left extra');
    const ping = await post(carol, team.id, '@alpha check after leaving');
    await waitFor(() => forMsg(ping.id, 'a').length);
    await settle();
    assert.equal(forMsg(outside.id, 'a').length, 0);
  });

  await t.test('All threads: a channel joined through AM while a poll waits; its roots and replies arrive', async () => {
    assert.equal((await listen('a', 'all_threads')).status, 200);
    const more = await chan('more');
    const root = await post(carol, more.id, 'root before alpha joins');
    await sleep(500); // the relay is waiting on the board with its old channel list
    assert.equal((await am('PUT', `/api/boards/personal/links/a/channels/${more.id}`)).status, 200);
    const root2 = await post(tokB, more.id, 'root after alpha joined');
    const reply = await post(carol, more.id, 'reply in an old thread', { reply_to: root.id });
    await waitFor(() => forMsg(reply.id, 'a').length && forMsg(root2.id, 'a').length, 5000); // well before that poll would have ended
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
    await settle(); // let any earlier deliveries finish before counting
    const before = delivered.length;
    await boards.stop();
    const saved = JSON.parse(fs.readFileSync(cfg.stateFile, 'utf8'));
    assert.deepEqual(saved.links.find((l) => l.sessionId === 'a').listen, { mode: 'all_threads' });
    assert.deepEqual(saved.links.find((l) => l.sessionId === 'b').listen, { mode: 'all_threads' });
    boards = make(); current = boards; mount(boards);
    await boards.start();
    assert.deepEqual(await listenView('a'), { mode: 'all_threads' });
    const p = await post(carol, team.id, 'after the restart');
    await waitFor(() => forMsg(p.id, 'a').length && forMsg(p.id, 'b').length);
    await settle();
    assert.equal(forMsg(p.id, 'a').length, 1, 'one poller per link');
    assert.equal(delivered.length - before, 3, 'only the new post (alpha, beta, and the remote agent), nothing replayed');
  });

  await t.test('back to Mentions: the saved setting is removed', async () => {
    assert.deepEqual((await listen('a', 'addressed')).body.listen, { mode: 'addressed' });
    await sleep(200);
    assert.equal(JSON.parse(fs.readFileSync(cfg.stateFile, 'utf8')).links.find((l) => l.sessionId === 'a').listen, undefined);
  });
});
