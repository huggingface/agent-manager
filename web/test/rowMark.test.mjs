// The sidebar's frame vocabulary (#242): which mark a session row gets. Rendering is covered by sidebarMark.render.test.mjs.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const outDir = path.join(HERE, '../node_modules/.test-build');
fs.mkdirSync(outDir, { recursive: true });
const out = path.join(outDir, 'row-mark.mjs');
await build({
  entryPoints: [path.join(HERE, '../src/lib/rowMark.ts')],
  outfile: out, format: 'esm', bundle: true, logLevel: 'error',
});
const { rowMark, leftWorking, deliveryMark, deliveryTitle } = await import(pathToFileURL(out).href);

const ask = { kind: 'permission', cli: 'claude', confidence: 'high', detectedAt: '2026-11-10T00:00:00Z' };

// Each state on its own.
assert.equal(rowMark({ state: 'working' }, false), 'working');
assert.equal(rowMark({ state: 'waiting' }, false), 'read');
assert.equal(rowMark({ state: 'idle' }, false), 'read');
assert.equal(rowMark({ state: 'waiting' }, true), 'unread');
assert.equal(rowMark({ state: 'idle' }, true), 'unread');
assert.equal(rowMark({ state: 'stopped' }, false), 'off');
assert.equal(rowMark({ state: 'waiting', inputRequired: ask }, false), 'blocked');

// Precedence: off > blocked > working > unread > read.
assert.equal(rowMark({ state: 'stopped', inputRequired: ask }, true), 'off', 'a stopped agent cannot be waiting on a dialog');
assert.equal(rowMark({ state: 'working', inputRequired: ask }, true), 'blocked', 'a dialog outranks the spinner');
assert.equal(rowMark({ state: 'working' }, true), 'working', 'busy masks unread while the reply streams');
assert.equal(rowMark({ state: 'idle', inputRequired: null }, true), 'unread');

console.log('row-mark: precedence off > blocked > working > unread > read');

// A prompt that finally failed to land (server deliveryError): red everywhere,
// even over a stopped agent, and its reason names sender and code.
const failedDelivery = { code: 'input-not-confirmed', from: 'board-manager', at: '2026-11-30T10:00:00Z', retries: 5,
  summary: 'Prompt from board-manager not delivered (input-not-confirmed, 5 retries): the text may be on its input line, unsent', message: '' };
assert.equal(rowMark({ state: 'working', deliveryError: failedDelivery }, true), 'blocked');
assert.equal(rowMark({ state: 'stopped', deliveryError: failedDelivery }, false), 'blocked', 'a failed delivery outranks a stopped agent');
assert.equal(rowMark({ state: 'waiting', deliveryError: null }, false), 'read', 'cleared: back to the ordinary mark');
assert.equal(deliveryMark({ state: 'waiting', deliveryError: failedDelivery }), 'blocked');
assert.equal(deliveryMark({ state: 'waiting', deliveryError: null }), 'waiting');
assert.match(deliveryTitle({ deliveryError: failedDelivery }), /^Prompt from board-manager not delivered \(input-not-confirmed, 5 retries\)/);
assert.equal(deliveryTitle({ deliveryError: null }), null);
console.log('row-mark: a failed delivery is red, with its reason');

// Settling: just finished, read tracking not caught up. Holds the spinner so
// working goes straight to done, but never hides a dialog or a stopped agent.
assert.equal(rowMark({ state: 'waiting' }, false, true), 'working');
assert.equal(rowMark({ state: 'idle' }, true, true), 'working');
assert.equal(rowMark({ state: 'waiting', inputRequired: ask }, false, true), 'blocked');
assert.equal(rowMark({ state: 'stopped' }, false, true), 'off');

// leftWorking: only working -> not working counts; new sessions do not.
const prev = new Map([['a', 'working'], ['b', 'working'], ['c', 'waiting'], ['d', 'working']]);
assert.deepEqual(leftWorking(prev, [
  { id: 'a', state: 'waiting' }, { id: 'b', state: 'working' }, { id: 'c', state: 'idle' },
  { id: 'd', state: 'stopped' }, { id: 'e', state: 'waiting' },
]), ['a', 'd']);
assert.deepEqual(leftWorking(new Map(), [{ id: 'a', state: 'waiting' }]), []);
