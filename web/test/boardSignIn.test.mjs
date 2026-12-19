import assert from 'node:assert/strict';
import { build } from 'esbuild';

const { outputFiles } = await build({
  entryPoints: ['src/lib/boardSignIn.ts'], bundle: true, format: 'esm', write: false,
});
const { BoardSignIns } = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'));

let now = 0;
const timers = new Map();
globalThis.window = {
  location: { origin: 'https://host.example' },
  setTimeout(fn, delay) { timers.set(fn, now + delay); return fn; },
  clearTimeout(fn) { timers.delete(fn); },
};
const advance = ms => {
  now += ms;
  for (const [fn, due] of timers) if (due <= now) { timers.delete(fn); fn(); }
};
const board = { id: 'team', url: 'https://team.example' };
const request = { boardId: board.id, cleanUrl: board.url, code: 'fixture' };
let notice, navigations = 0;
const flow = new BoardSignIns(map => { notice = map.get(board.id); });
const sent = [], pings = [];
const countNavigation = () => { navigations++; };
const frame = {
  postMessage(message, origin) {
    if (message.type === 'msgboard:ping') pings.push(message.nonce);
    else sent.push({ message, origin });
  },
  location: { replace: countNavigation },
};
const hello = { type: 'msgboard:hello', version: 1, signIn: 1 };
const ping = () => flow.ping(board.id, frame, board.url);
const start = () => { flow.start(request); ping(); };
const receive = d => flow.receive(board, frame, d.signIn === undefined ? d : { nonce: pings.at(-1), ...d });
const status = (attempt, status, extra = {}) => receive({ type: 'msgboard:sign-in', v: 1, attempt, status, ...extra });

// A cold board has the full lifetime to answer. Only dispatch starts the 12 s clock.
flow.start(request);
receive(hello);
ping();
const firstPing = pings.at(-1);
assert.ok(firstPing);
flow.loaded(board.id);
receive({ ...hello, nonce: firstPing });
ping();
assert.notEqual(pings.at(-1), firstPing);
receive({ ...hello, nonce: firstPing });
receive({ ...hello, nonce: undefined });
const echoed = { ...hello, nonce: pings.at(-1) };
flow.receive({ ...board, url: 'https://other.example' }, frame, echoed);
flow.receive({ ...board, personal: true }, frame, echoed);
receive({ ...hello, version: 2 });
receive({ ...hello, type: 'other' });
advance(30_000);
assert.equal(sent.length, 0);
assert.equal(notice, 'waiting');
receive(hello);
receive(hello);
assert.equal(sent.length, 1);
assert.equal(sent[0].origin, board.url);
assert.ok(sent[0].message.code === request.code);
const first = sent[0].message.attempt;
status(first, 'signed_in', { v: 2 });
status(first, 'signed_in', { type: 'other' });
advance(11_999);
assert.equal(notice, 'waiting');
advance(1);
assert.equal(notice, 'unconfirmed');
receive(hello);
assert.equal(sent.length, 1);
status(first, 'join_required');
assert.equal(notice, 'join_required');
status(first, 'signed_in');
assert.equal(notice, undefined);
assert.equal(timers.size, 0);

start();
flow.cancel(board.id);
receive(hello);
start();
advance(900_000);
receive(hello);
assert.equal(sent.length, 1);
assert.equal(notice, 'ended');

start();
receive(hello);
const old = sent.at(-1).message.attempt;
const previousPing = pings.at(-1);
start();
assert.notEqual(pings.at(-1), previousPing);
receive({ ...hello, nonce: previousPing });
assert.equal(sent.length, 2);
receive(hello);
const current = sent.at(-1).message.attempt;
assert.notEqual(old, current);
status(old, 'signed_in');
assert.equal(notice, 'waiting');
status(current, 'join_required');
advance(899_999);
assert.equal(notice, 'join_required');
advance(1);
status(current, 'signed_in');
assert.equal(notice, 'ended');

start();
receive(hello);
status(sent.at(-1).message.attempt, 'join_required');
flow.loaded(board.id);
receive(hello);
assert.equal(notice, 'interrupted');
assert.equal(sent.length, 4);

// The outgoing document, login page and subsequent reloads cannot confirm a legacy join.
const legacy = { type: 'msgboard:hello', version: 1 };
const visible = { type: 'am:switch-visible', visible: true };
start();
advance(20_000);
receive(legacy);
receive(legacy);
receive(visible);
advance(12_000);
assert.equal(notice, 'legacy');
flow.loaded(board.id);
receive(visible);
assert.equal(notice, 'legacy');
receive(legacy);
receive({ ...visible, visible: false });
advance(120_000);
assert.equal(notice, 'legacy');
receive(visible);
assert.equal(notice, undefined);
assert.equal(navigations, 1);

start();
receive(legacy);
flow.loaded(board.id);
receive(legacy);
flow.loaded(board.id);
receive(legacy);
receive(visible);
assert.equal(notice, 'legacy');
assert.equal(navigations, 2);
start();
frame.location.replace = () => { throw new Error('navigation denied'); };
receive(legacy);
assert.equal(notice, 'failed');
frame.location.replace = countNavigation;

// Future versions include v1. Malformed capabilities must never leak into a URL.
start();
receive({ ...hello, signIn: 2 });
assert.equal(sent.length, 5);
assert.equal(sent.at(-1).message.v, 1);
for (const signIn of [null, '1', true, 0, -1, 1.5, Infinity]) {
  start();
  receive({ ...hello, signIn });
  assert.equal(navigations, 2);
  assert.equal(sent.length, 5);
  assert.equal(notice, 'unsupported');
}
for (const code of ['expired', 'unexpected']) {
  start();
  receive(hello);
  const last = sent.at(-1).message.attempt;
  status(last, 'error', { error: { code } });
  status(last, 'signed_in');
  assert.equal(notice, code === 'expired' ? 'expired' : 'failed');
}
assert.equal(timers.size, 0);
console.log('PASS board sign-in lifecycle');
