// The personal board and the built-in relay, end to end against a real msgboard
// process. Skipped when the `msgboard` command is not installed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { boardDispatcher, resolveBoard } from '../src/board-address.js';
import { boardsConfig, createBoards, boardUrl } from '../src/boards.js';
import { createRequestPolicy, admissionFailure } from '../src/request-admission.js';
import { summarizePayload } from '../src/operations.js';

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

test('Space ids and Hub URLs resolve using the exact Space host and only the Hub gets credentials', async () => {
  const id = 'HuggingFaceSwarms/msgboard';
  for (const privateSpace of [false, true]) {
    const calls = [];
    const request = async (url, options) => {
      calls.push([url, options]);
      const address = privateSpace ? { subdomain: 'private-other' } : { host: 'https://exact-123.hf.space/' };
      return Response.json({ id, private: privateSpace, ...address });
    };
    const options = { request, token: privateSpace ? 'test-only' : undefined };
    const result = await resolveBoard(privateSpace ? `https://huggingface.co/spaces/${id}/` : id, options);
    assert.deepEqual(result, {
      url: privateSpace ? 'https://private-other.hf.space' : 'https://exact-123.hf.space',
      suggestedName: 'msgboard', spaceId: id, private: privateSpace,
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0][0], `https://huggingface.co/api/spaces/${id}`);
    assert.equal(calls[0][1].redirect, 'error');
    assert.equal(calls[0][1].headers.authorization, privateSpace ? 'Bearer test-only' : undefined);
    assert.deepEqual(await resolveBoard('https://team.example.org/board/', options), {
      url: 'https://team.example.org/board', suggestedName: 'team.example.org', spaceId: null, private: false,
    });
    assert.equal(calls.length, 1, 'direct URLs require no network request');
  }
});

test('invalid board addresses are refused before making any request', async () => {
  let calls = 0;
  const request = async () => { calls++; };
  for (const input of [null, 42, {}, 'name', '/board', 'a/..', 'a/x/y', 'a/board?invite=secret',
    'a//b', 'a/evil%2Fpath', 'a/../b', 'http://a.example.org', 'https://u:p@host.example.org',
    'https://huggingface.co/models/a/b', 'https://huggingface.co/spaces/a/b/tree/main',
    'https://huggingface.co:8000/spaces/a/b', 'https://user@huggingface.co/spaces/a/b',
    'https://example.org/?invite=secret', 'https://localhost', 'https://foo.localhost',
    'https://127.1', 'https://169.254.169.254', 'https://10.0.0.1', 'https://[::1]', 'https://[::ffff:7f00:1]']) {
    await assert.rejects(resolveBoard(input, { request }), { statusCode: 400 });
  }
  assert.equal(calls, 0);
});

test('external board connections reject DNS answers on loopback', async () => {
  await assert.rejects(fetch('https://localhost/', { dispatcher: boardDispatcher }),
    (err) => err.cause?.message === 'A board must have a public address.');
});

test('Hub failures and non-Space origins never turn into board addresses or leak upstream details', async () => {
  const resolve = (request) => resolveBoard('org/board', { token: 'test-only', request });
  for (const host of ['https://a.hf.space.example', 'https://a.hf.space:9443', 'http://a.hf.space',
    'https://u:p@a.hf.space', 'https://a.hf.space/path', 'https://a.hf.space?foo', 'https://a.b.hf.space',
    'https://-bad.hf.space', 'https://a.hf.space/../', 'https://127.0.0.1']) {
    await assert.rejects(resolve(async () => Response.json({ host, subdomain: 'fallback' })), { code: 'invalid-space-host' });
  }
  for (const status of [401, 403, 404, 500]) {
    await assert.rejects(resolve(async () => new Response('test-only', { status })), (e) =>
      e.code === (status === 500 ? 'hub-unavailable' : 'space-not-found') && !e.message.includes('test-only'));
  }
  await assert.rejects(resolve(async () => { throw new Error('test-only'); }),
    (e) => e.code === 'hub-unavailable' && !e.message.includes('test-only'));
});

test('personal board: device sign-in, proxy checks, relay delivery', { skip: !installed && 'msgboard not installed' }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'am-boards-'));
  const env = { AM_MSGBOARD_BIN: bin, AM_LOCAL: dir, AM_BOARD_PORT: String(18000 + Math.floor(Math.random() * 1000)), AM_USER: 'owner', AM_BOARD_RETRY_WAITS: '100', AM_BOARD_REPLICA_CHECK_MS: '300' };
  process.env.MSGBOARD_LEASE_STALE_AFTER = '1'; // the restarted sidecar may take an abandoned lease at once
  const cfg = boardsConfig(env, { dataDir: path.join(dir, 'data'), stateDir: path.join(dir, 'state') });
  const sessions = new Map([['agent-1', { id: 'agent-1', name: 'helper', cli: 'claude', state: 'waiting' }],
                            ['shell-1', { id: 'shell-1', name: 'sh', cli: 'shell', state: 'idle' }]]);
  const delivered = [], failedOnce = new Set(), errors = [];
  let remoteSeq = 0;
  const policy = createRequestPolicy({ PORT: '7999' }, '127.0.0.1');
  const boards = createBoards(cfg, {
    getSession: (id) => sessions.get(id), promptable: (s) => s.cli !== 'shell', sessionState: (s) => s.state,
    deliver: async (s, { text }, from, { requestId }) => {
      if (text.includes('busy now') && !failedOnce.has(requestId)) { failedOnce.add(requestId); throw new Error('input-not-ready'); }
      delivered.push({ id: s.id, text, requestId });
      if (s.cli === 'remote') { const seq = ++remoteSeq; delivered[delivered.length - 1].seq = seq; boards.remoteDelivered(s.id, requestId, seq); }
      return true;
    },
    isLocked: () => false, admissionFailure, policy, admitClient: () => () => {}, isRemote: (s) => s.cli === 'remote', log: { log() {}, warn() {}, error: (m) => errors.push(String(m)) },
  });
  const app = express();
  app.use('/board', (req, res) => boards.proxy(req, res));
  app.use(express.json());
  const wrap = (h) => (req, res, next) => Promise.resolve(h(req, res, next)).catch((e) => res.status(e.statusCode || 500).json({ code: e.code, error: e.message }));
  boards.routes(Object.fromEntries(['get', 'post', 'put', 'delete'].map((m) => [m, (r, h) => app[m](r, wrap(h))])));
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

  // A session outside the browser (the owner's own machine, through a private Space) has no
  // Origin and no X-AM-Request, and its Authorization header belongs to the Space's login.
  // It reaches the board under /board, and the board's guide tells it that address.
  const outside = { Authorization: 'Bearer hf_space_login_not_a_board_token', 'X-Msgboard-Token': owner };
  const guide = await fetch(`${A}/board/v1/guide`, { headers: { ...outside, 'X-Forwarded-Prefix': '/elsewhere', 'X-Forwarded-Host': 'evil.example' } });
  const guideText = await guide.text();
  assert.equal(guide.status, 200);
  assert.ok(guideText.includes(`${A}/board/v1/join`), 'the guide prints the mounted address');
  assert.ok(!guideText.includes('/elsewhere') && !guideText.includes('evil.example') && !guideText.includes(`${A}/v1/join`), 'a client cannot move the address');
  assert.ok(guideText.includes('X-Msgboard-Token'), 'the guide names the second header');
  const join = await json('POST', '/board/v1/join', { code: 'not-a-real-code', name: 'outside' }, { Authorization: outside.Authorization });
  assert.notEqual(join.body?.code, 'request-not-allowed', 'the join call reaches the board');
  assert.ok(join.body?.error?.code, 'and the board itself refuses the made-up code');
  assert.equal((await json('GET', '/board/v1/me', null, outside)).body.display_name, 'owner');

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

  // A remote agent can't reach the board. It answers a board prompt explicitly, by its
  // seq; AM posts that to the thread it recorded for the prompt. Plain messages stay private.
  sessions.set('remote-1', { id: 'remote-1', name: 'laptop', cli: 'remote', state: 'waiting' });
  const rlink = (await json('POST', '/api/boards/personal/links', { sessionId: 'remote-1' })).body;
  const rdm = (await B('POST', '/dms', { with: rlink.principalId }, owner)).body;
  const rch = (await B('POST', '/channels', { name: 'remote-pub' }, owner)).body;
  await json('PUT', `/api/boards/personal/links/remote-1/channels/${rch.id}`);
  const ask = (await B('POST', `/channels/${rdm.id}/messages`, { body: 'private question' }, owner)).body;
  const dmPrompt = await waitFor(() => delivered.find((d) => d.requestId === `board:personal:${ask.id}`));
  const pub = (await B('POST', `/channels/${rch.id}/messages`, { body: `@${rlink.name} public question` }, owner)).body;
  const pubPrompt = await waitFor(() => delivered.find((d) => d.requestId === `board:personal:${pub.id}`));
  assert.match(dmPrompt.text, /replyToSeq/);
  assert.ok(!dmPrompt.text.includes('token file'), 'no token path for a remote agent');
  assert.equal(JSON.parse(fs.readFileSync(cfg.stateFile, 'utf8')).remoteReplies[`remote-1:${dmPrompt.seq}`].channelId, rdm.id, 'saved for restarts');
  // Answering the DM after the public mention arrived goes to the DM, not the channel.
  const r1 = await boards.replyRemote('remote-1', dmPrompt.seq, 'private answer');
  assert.equal(r1.posted, true);
  const dmThread = (await B('GET', `/channels/${rdm.id}/messages`, null, owner)).body.messages;
  assert.equal(dmThread.find((x) => x.body === 'private answer').sender.id, rlink.principalId);
  const pubThread = (await B('GET', `/channels/${rch.id}/messages`, null, owner)).body.messages;
  assert.ok(!pubThread.some((x) => x.body === 'private answer'), 'nothing leaks into the public channel');
  await assert.rejects(boards.replyRemote('remote-1', dmPrompt.seq, 'again'), { code: 'no-board-prompt' });
  await assert.rejects(boards.replyRemote('remote-1', 99999, 'x'), { code: 'no-board-prompt' });
  await assert.rejects(boards.replyRemote('agent-1', pubPrompt.seq, 'x'), { code: 'no-board-prompt' }, 'only its own prompts');
  assert.equal((await boards.replyRemote('remote-1', pubPrompt.seq, 'public answer')).posted, true);
  // Two remote agents mentioned in one post can each answer it.
  sessions.set('remote-2', { id: 'remote-2', name: 'gpu-box', cli: 'remote', state: 'waiting' });
  const rlink2 = (await json('POST', '/api/boards/personal/links', { sessionId: 'remote-2' })).body;
  await json('PUT', `/api/boards/personal/links/remote-2/channels/${rch.id}`);
  const both = (await B('POST', `/channels/${rch.id}/messages`, { body: `@${rlink.name} @${rlink2.name} both of you` }, owner)).body;
  const p1 = await waitFor(() => delivered.find((d) => d.id === 'remote-1' && d.requestId === `board:personal:${both.id}`));
  const p2 = await waitFor(() => delivered.find((d) => d.id === 'remote-2' && d.requestId === `board:personal:${both.id}`));
  assert.equal((await boards.replyRemote('remote-1', p1.seq, 'one')).posted, true);
  assert.equal((await boards.replyRemote('remote-2', p2.seq, 'two')).posted, true);

  // A busy agent that misses a prompt gets it again on the next try.
  const busy = (await B('POST', `/channels/${dm.id}/messages`, { body: 'busy now' }, owner)).body;
  await waitFor(() => delivered.find((d) => d.requestId === `board:personal:${busy.id}`));
  assert.ok(failedOnce.has(`board:personal:${busy.id}`));

  // Joining set the CLI's pattern. Adding a brief and a channel to an existing link:
  // the agent joins a public channel (not a DM), and the brief rides on the next message only.
  const tok1 = fs.readFileSync(path.join(cfg.tokenDir, 'personal', `${link.principalId}.token`), 'utf8').trim();
  assert.equal(typeof (await json('GET', '/board/v1/me', null, { 'X-Msgboard-Token': tok1 })).body.pattern, 'number');
  const ch = (await B('POST', '/channels', { name: 'plans' }, owner)).body;
  const ch2 = (await B('POST', '/channels', { name: 'later' }, owner)).body;
  const extra = (await json('POST', '/api/boards/personal/links', { sessionId: 'agent-1', channelId: ch.id, brief: '  watch the plans  ' })).body;
  assert.equal(extra.channelJoined, true);
  assert.equal(extra.briefSent, true);
  const brief = delivered.find((d) => d.text.includes('Brief: watch the plans'));
  assert.match(brief.text, new RegExp(`as @${link.name}\\.`));
  assert.ok(!JSON.stringify(boards._state).includes('watch the plans'), 'the brief is not stored');
  assert.deepEqual((await json('POST', '/api/boards/personal/links', { sessionId: 'agent-1', channelIds: [dm.id, ch2.id] })).body.channelsJoined, [ch2.id]);
  assert.equal((await json('POST', '/api/boards/personal/links', { sessionId: 'agent-1', channelId: 1.5 })).status, 400);
  // The channel list as the agent sees it, and leaving / rejoining one.
  const mine = (await json('GET', '/api/boards/personal/channels?sessionId=agent-1')).body.channels;
  assert.equal(mine.find((c) => c.id === ch.id).joined, true);
  assert.ok(!mine.some((c) => c.id === dm.id), 'no DMs in the list');
  assert.equal((await json('DELETE', `/api/boards/personal/links/agent-1/channels/${ch.id}`)).status, 200);
  assert.equal((await json('GET', '/api/boards/personal/channels?sessionId=agent-1')).body.channels.find((c) => c.id === ch.id).joined, false);
  assert.equal((await json('PUT', `/api/boards/personal/links/agent-1/channels/${ch.id}`)).status, 200);
  const anyList = (await json('GET', '/api/boards/personal/channels')).body.channels;
  assert.ok(anyList.some((c) => c.id === ch.id) && anyList.every((c) => c.joined === undefined));

  // Someone else may not wake a stopped agent.
  const invite = (await B('POST', '/invites', { kind: 'human', role: 'member' }, owner)).body;
  const guest = (await json('POST', '/board/v1/join', { code: invite.code, name: 'guest' }, { Origin: A })).body.token;
  sessions.get('agent-1').state = 'stopped';
  const dm2 = (await B('POST', '/dms', { with: link.principalId }, guest)).body;
  const held = (await B('POST', `/channels/${dm2.id}/messages`, { body: 'wake up' }, guest)).body;
  const after = (await B('POST', `/channels/${dm.id}/messages`, { body: 'owner again' }, owner)).body;
  await waitFor(() => delivered.find((d) => d.requestId === `board:personal:${after.id}`));
  assert.ok(!delivered.some((d) => d.requestId === `board:personal:${held.id}`));

  // New agent sessions join the personal board on their own, unless turned off.
  assert.equal(listed.boards.find((b) => b.personal).autoLink, true);
  sessions.set('agent-3', { id: 'agent-3', name: 'fresh', cli: 'claude', state: 'waiting' });
  boards.sessionCreated(sessions.get('agent-3'));
  await waitFor(() => boards._state.links.some((l) => l.sessionId === 'agent-3' && l.boardId === 'personal'));
  sessions.set('agent-9', { id: 'agent-9', name: 'private', cli: 'claude', state: 'waiting' });
  boards.sessionCreated(sessions.get('agent-9'), { personal: false });
  // A click racing auto-link gets the same link, not a second board agent.
  sessions.set('agent-6', { id: 'agent-6', name: 'racer', cli: 'claude', state: 'waiting' });
  boards.sessionCreated(sessions.get('agent-6'));
  const raced = (await json('POST', '/api/boards/personal/links', { sessionId: 'agent-6' })).body;
  await waitFor(() => boards._state.links.some((l) => l.sessionId === 'agent-6'));
  assert.equal(boards._state.links.filter((l) => l.sessionId === 'agent-6').length, 1);
  assert.equal(raced.principalId, boards._state.links.find((l) => l.sessionId === 'agent-6').principalId);
  // A second session with the same name gets its own board agent, and the first keeps working.
  sessions.set('agent-7', { id: 'agent-7', name: 'racer', cli: 'claude', state: 'waiting' });
  const r7 = (await json('POST', '/api/boards/personal/links', { sessionId: 'agent-7' })).body;
  assert.notEqual(r7.principalId, raced.principalId);
  // The first gets the plain name on the personal board; the second, whose name is taken, gets a suffix.
  assert.equal(raced.name, 'racer');
  assert.match(r7.name, /^racer-[0-9a-f]{6}$/);
  // A board restored from an old snapshot reuses ids that stale links hold.
  // The next ids are taken by stale links under other names; a new link still works.
  const nextId = Math.max(...boards._state.links.map((l) => l.principalId)) + 1;
  for (let k = 0; k < 4; k++) boards._state.links.push({ boardId: 'personal', principalId: nextId + k, sessionId: `ghost-${k}`, name: `ghost-${k}`, cursor: null });
  sessions.set('agent-10', { id: 'agent-10', name: 'after-restore', cli: 'claude', state: 'waiting' });
  const fresh = await json('POST', '/api/boards/personal/links', { sessionId: 'agent-10' });
  assert.equal(fresh.status, 201, JSON.stringify(fresh.body));
  assert.ok(fs.existsSync(path.join(cfg.tokenDir, 'personal', `${fresh.body.principalId}.token`)), 'the new token is kept');
  assert.equal(boards._state.links.filter((l) => l.principalId === fresh.body.principalId).length, 1, 'the stale link was dropped');
  boards._state.links.splice(0, boards._state.links.length, ...boards._state.links.filter((l) => !l.sessionId.startsWith('ghost-')));
  const tok6 = fs.readFileSync(path.join(cfg.tokenDir, 'personal', `${raced.principalId}.token`), 'utf8').trim();
  assert.equal((await json('GET', '/board/v1/me', null, { 'X-Msgboard-Token': tok6 })).status, 200);
  assert.ok(!boards._state.links.some((l) => l.sessionId === 'agent-9'), 'opted out of personal');
  // A session deleted while its link is being made leaves no link behind.
  sessions.set('agent-8', { id: 'agent-8', name: 'gone', cli: 'claude', state: 'stopped' });
  boards.sessionCreated(sessions.get('agent-8'));
  sessions.delete('agent-8'); boards.sessionRemoved('agent-8');
  await new Promise((r) => setTimeout(r, 1000));
  assert.ok(!boards._state.links.some((l) => l.sessionId === 'agent-8'));
  boards.sessionRemoved('agent-3');
  assert.ok(!boards._state.links.some((l) => l.sessionId === 'agent-3'));
  assert.equal((await json('PUT', '/api/boards/personal', { autoLink: false })).body.autoLink, false);
  sessions.set('agent-4', { id: 'agent-4', name: 'manual', cli: 'claude', state: 'waiting' });
  boards.sessionCreated(sessions.get('agent-4'));
  await new Promise((r) => setTimeout(r, 500));
  assert.ok(!boards._state.links.some((l) => l.sessionId === 'agent-4'));

  // A saved reusable invite for an external board. (The test stands the local board
  // in for a team board; real ones must be https.)
  boards._state.boards.push({ id: 'b-team', name: 'Team', url: cfg.port && `http://127.0.0.1:${cfg.port}` });
  const human = (await B('POST', '/invites', { kind: 'human', role: 'member' }, owner)).body;
  assert.equal((await json('PUT', '/api/boards/b-team/invite', { inviteToken: human.code })).status, 400);
  const reusable = (await B('POST', '/invites', { kind: 'agent', max_uses: null }, owner)).body;
  assert.equal((await json('PUT', '/api/boards/b-team/invite', { inviteToken: reusable.code })).body.hasInvite, true);
  const teamListed = (await json('GET', '/api/boards')).body;
  assert.equal(teamListed.boards.find((b) => b.id === 'b-team').hasInvite, true);
  assert.ok(!JSON.stringify(teamListed).includes(reusable.code), 'the invite is never returned');
  const teamLink = (await json('POST', '/api/boards/b-team/links', { sessionId: 'agent-4' })).body;
  assert.equal(teamLink.owner, me.body.external_id);
  // An out-of-date page's old field is refused, never replaced by the saved invite.
  sessions.set('agent-5', { id: 'agent-5', name: 'old-tab', cli: 'claude', state: 'waiting' });
  assert.equal((await json('POST', '/api/boards/b-team/links', { sessionId: 'agent-5', inviteCode: 'x' })).body.code, 'reload-required');
  assert.equal(summarizePayload({ inviteCode: 'abcdefghij' }).inviteCode, '[redacted]');
  // The field name is what makes the operations log hide the invite.
  assert.equal(summarizePayload({ inviteToken: reusable.code }).inviteToken, '[redacted]');
  assert.equal(summarizePayload({ sessionId: 'agent-4', inviteToken: reusable.code }).inviteToken, '[redacted]');
  assert.equal((await json('DELETE', '/api/boards/b-team/invite')).body.hasInvite, false);
  assert.equal((await json('POST', '/api/boards/b-team/links', { sessionId: 'agent-1' })).status, 400);

  // Another instance takes the replica: the board is fenced and stops saving.
  // AM notices, says so, restarts the sidecar, and the board saves again.
  fs.writeFileSync(path.join(cfg.replicaDir, 'LEASE.json'), JSON.stringify({ instance: 'intruder', heartbeat: Date.now() / 1000 - 5, released: false }));
  await json('PUT', `/api/boards/personal/links/agent-1/channels/${ch.id}`); // a write, so the next push notices
  await json('DELETE', `/api/boards/personal/links/agent-1/channels/${ch.id}`);
  await waitFor(() => errors.some((e) => /fenced/.test(e)), 30000);
  await waitFor(() => JSON.parse(fs.readFileSync(path.join(cfg.replicaDir, 'LEASE.json'), 'utf8')).instance !== 'intruder', 30000);
  await waitFor(async () => (await json('GET', '/api/boards')).body.boards.find((b) => b.id === 'personal').ready, 30000);

  // Now another writer really saves while this board is fenced: the bucket moves on.
  // The restarted sidecar must not push over it: it stays down and AM says why.
  const latestFile = path.join(cfg.replicaDir, 'LATEST.json');
  await json('DELETE', `/api/boards/personal/links/agent-1/channels/${ch.id}`); // a write for the restarted board to save
  await waitFor(() => fs.existsSync(latestFile), 30000);
  const ours = JSON.parse(fs.readFileSync(latestFile, 'utf8'));
  const theirs = { ...ours, snapshot: ours.snapshot.replace(/\.db$/, '-other.db'), instance: 'other' };
  fs.copyFileSync(path.join(cfg.replicaDir, ours.snapshot), path.join(cfg.replicaDir, theirs.snapshot));
  fs.writeFileSync(path.join(cfg.replicaDir, 'LEASE.json'), JSON.stringify({ instance: 'other', heartbeat: Date.now() / 1000 - 5, released: false }));
  fs.writeFileSync(latestFile, JSON.stringify(theirs));
  await json('PUT', `/api/boards/personal/links/agent-1/channels/${ch.id}`);
  await waitFor(() => errors.some((e) => /newer copy/.test(e)), 40000);
  const personal = (await json('GET', '/api/boards')).body.boards.find((b) => b.id === 'personal');
  assert.equal(personal.ready, false);
  assert.equal(personal.error, 'replica-diverged');
  assert.equal(JSON.parse(fs.readFileSync(latestFile, 'utf8')).snapshot, theirs.snapshot, 'the newer copy was not superseded');
  // The operator chooses the bucket's copy: the local database is set aside, not deleted.
  assert.equal((await json('POST', '/api/boards/personal/recover', { use: 'nope' })).status, 400);
  const rec = await json('POST', '/api/boards/personal/recover', { use: 'bucket' });
  assert.equal(rec.status, 200, JSON.stringify(rec.body));
  assert.ok(fs.readdirSync(cfg.keptDir).some((f) => /^local-copy-.*\.db$/.test(f)), 'the local copy is kept, on durable storage');
  const back = (await json('GET', '/api/boards')).body.boards.find((b) => b.id === 'personal');
  assert.equal(back.ready, true);
  assert.equal(back.error, undefined);
  assert.equal((await json('POST', '/api/boards/personal/recover', { use: 'bucket' })).status, 409, 'only while waiting for the choice');

  // A second divergence; this time keep the local copy. The bucket's copy is kept as a file.
  await json('PUT', `/api/boards/personal/links/agent-1/channels/${ch.id}`);
  await waitFor(() => JSON.parse(fs.readFileSync(latestFile, 'utf8')).instance !== 'other', 30000);
  const ours2 = JSON.parse(fs.readFileSync(latestFile, 'utf8'));
  const theirs2 = { ...ours2, snapshot: ours2.snapshot.replace(/\.db$/, '-other2.db'), instance: 'other' };
  fs.copyFileSync(path.join(cfg.replicaDir, ours2.snapshot), path.join(cfg.replicaDir, theirs2.snapshot));
  fs.writeFileSync(path.join(cfg.replicaDir, 'LEASE.json'), JSON.stringify({ instance: 'other', heartbeat: Date.now() / 1000 - 5, released: false }));
  fs.writeFileSync(latestFile, JSON.stringify(theirs2));
  errors.length = 0;
  await json('DELETE', `/api/boards/personal/links/agent-1/channels/${ch.id}`);
  await waitFor(() => errors.some((e) => /newer copy/.test(e)), 40000);
  const keep = await json('POST', '/api/boards/personal/recover', { use: 'local' });
  assert.equal(keep.status, 200, JSON.stringify(keep.body));
  assert.ok(fs.readdirSync(cfg.keptDir).some((f) => /^bucket-copy-.*\.db$/.test(f)), "the bucket's copy is kept, on durable storage");
  assert.equal((await json('GET', '/api/boards')).body.boards.find((b) => b.id === 'personal').ready, true);
});
