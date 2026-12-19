import assert from 'node:assert/strict';
import { build } from 'esbuild';

const { outputFiles } = await build({
  entryPoints: ['src/lib/boardSignIn.ts'], bundle: true, format: 'esm', write: false,
});
const { BoardSignIns } = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'));

const timers = new Map();
globalThis.window = {
  location: { origin: "https://host.example" },
  setTimeout(fn, delay) { timers.set(fn, delay); return fn; },
  clearTimeout(fn) { timers.delete(fn); },
};
const advance = ms => {
  for (const [fn, delay] of timers) if (delay <= ms) { timers.delete(fn); fn(); }
};
const board = { id: 'team', url: 'https://team.example' };
const request = { boardId: board.id, cleanUrl: board.url, code: 'fixture' };
let notice;
const flow = new BoardSignIns(map => { notice = map.get(board.id); });
const sent = [];
const frame = { postMessage: (message, origin) => sent.push({ message, origin }) };
const hello = { type: 'msgboard:hello', version: 1, signIn: 1 };
const receive = d => flow.receive(board, frame, d);
const status = (attempt, status) => receive({ type: 'msgboard:sign-in', v: 1, attempt, status });

flow.start(request);
flow.receive({ ...board, url: 'https://other.example' }, frame, hello);
flow.receive({ ...board, personal: true }, frame, hello);
assert.equal(sent.length, 0);
receive(hello);
receive(hello);
advance(12_000);
assert.equal(notice, 'unconfirmed');
receive(hello);
assert.equal(sent.length, 1);
assert.equal(sent[0].origin, board.url);
const first = sent[0].message.attempt;
flow.start(request);
receive(hello);
status(first, 'signed_in');
assert.equal(notice, 'waiting');
const attempt = sent[1].message.attempt;
assert.notEqual(attempt, first);
status(attempt, 'join_required');
advance(12_000);
assert.equal(notice, 'join_required');
status(attempt, 'signed_in');
assert.equal(notice, undefined);
assert.equal(timers.size, 0);

flow.start(request);
flow.cancel(board.id);
receive(hello);
assert.equal(sent.length, 2);
flow.start(request);
advance(12_000);
receive(hello);
assert.equal(sent.length, 2);
assert.equal(notice, 'unconfirmed');
flow.start(request);
receive(hello);
status(sent[2].message.attempt, 'join_required');
advance(900_000);
status(sent[2].message.attempt, 'signed_in');
assert.equal(notice, 'unconfirmed');

// A visible switch in the previous document cannot confirm a legacy navigation.
const legacy = { type: 'msgboard:hello', version: 1 };
const visible = { type: 'am:switch-visible', visible: true };
let navigations = 0;
frame.location = { replace() { navigations++; } };
flow.start(request);
receive(legacy);
receive(legacy);
receive(visible);
assert.equal(notice, 'waiting');
flow.loaded(board.id);
receive(visible);
assert.equal(notice, 'waiting');
receive(legacy);
receive(visible);
assert.equal(notice, undefined);
assert.equal(navigations, 1);
flow.start(request);
frame.location.replace = () => { throw new Error('navigation denied'); };
receive(legacy);
assert.equal(notice, 'unconfirmed');
receive(hello);
assert.equal(sent.length, 3);
assert.equal(timers.size, 0);
flow.start(request);
receive({ ...hello, signIn: 2 });
assert.equal(notice, 'unconfirmed');
assert.equal(sent.length, 3);
flow.start(request);
receive(hello);
const last = sent.at(-1).message.attempt;
receive({ type: 'msgboard:sign-in', v: 1, attempt: last, status: 'error', error: { code: 'expired' } });
status(last, 'signed_in');
assert.equal(notice, 'unconfirmed');
assert.equal(timers.size, 0);
console.log('PASS board sign-in lifecycle');
