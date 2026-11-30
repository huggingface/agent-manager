// Image refs resolve from a per-record index, read once. A Codex script output
// can carry a dozen screenshots in one multi-MB line, and a reader that opens it
// asks for all of them at once: that burst must cost ONE read of the line, and
// later lookups none. Run with:  node test/trace-images-cache.test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { imageBlock, readImageRef, readImageRefWith, __imageReadsForTest } from '../src/trace-images.js';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'am-trace-images-cache-'));
let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
  if (!ok) failures += 1;
};

const png = (seed, size) => {
  const b = Buffer.alloc(size);
  let x = seed * 2654435761 >>> 0;
  for (let i = 0; i < size; i++) { x = (x * 1103515245 + 12345) >>> 0; b[i] = x >>> 24; }
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]).copy(b);
  b.writeUInt32BE(100 + seed, 16); b.writeUInt32BE(50 + seed, 20);
  return b;
};

try {
  // One Codex script output with 12 screenshots of 1.5 MB: a ~24 MB line,
  // between two small records.
  const shots = Array.from({ length: 12 }, (_, i) => png(i + 1, 1_500_000));
  const lines = [
    { type: 'session_meta', payload: { id: 'x', cwd: '/w' } },
    { type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: 'c1',
      output: shots.map((b) => ({ type: 'input_image', image_url: `data:image/png;base64,${b.toString('base64')}` })) } },
    { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] } },
  ].map((l) => JSON.stringify(l));
  const file = path.join(TMP, 'rollout.jsonl');
  fs.writeFileSync(file, lines.join('\n') + '\n');
  const offset = Buffer.byteLength(lines[0]) + 1;
  check('the record is large', Buffer.byteLength(lines[1]) > 20_000_000, `${Buffer.byteLength(lines[1])} bytes`);
  const refs = shots.map((b) => imageBlock(offset, { b64: b.toString('base64'), mediaType: 'image/png' }).ref);

  // A burst: every image of the record at once.
  const r0 = __imageReadsForTest();
  const t0 = Date.now();
  const got = await Promise.all(refs.map((ref) => readImageRef(file, ref)));
  const burstMs = Date.now() - t0;
  check('a burst of 12 lookups in one record reads it once', __imageReadsForTest() - r0 === 1, `${__imageReadsForTest() - r0} reads`);
  check('and every lookup gets its own exact bytes', got.every((g, i) => g.type === 'image/png' && g.body.equals(shots[i])));
  check('in bounded time', burstMs < 10_000, `${burstMs} ms`);

  // Again, one by one: the index is cached, so no read at all.
  const r1 = __imageReadsForTest();
  const t1 = Date.now();
  for (const [i, ref] of refs.entries()) {
    const g = await readImageRef(file, ref);
    if (!g.body.equals(shots[i])) check(`sequential ${i} bytes`, false);
  }
  check('later lookups in that record cost no read', __imageReadsForTest() - r1 === 0, `${__imageReadsForTest() - r1} reads, ${Date.now() - t1} ms`);

  // An unknown hash in a cached record is answered from the index too.
  const r2 = __imageReadsForTest();
  const unknown = await readImageRef(file, `${offset.toString(36)}.${'0'.repeat(24)}`).catch((e) => e);
  check('an unknown hash is refused without a read', unknown?.code === 'no-image' && __imageReadsForTest() - r2 === 0, unknown?.code);

  // A position that is not a record start: refused, and two bursts at once on
  // that bad offset still cost one read between them.
  const r3 = __imageReadsForTest();
  const inside = await Promise.all([1, 2].map(() => readImageRef(file, `${(offset + 9).toString(36)}.${refs[0].split('.')[1]}`).catch((e) => e)));
  check('a ref inside a record is refused', inside.every((e) => e?.code === 'no-image'), inside.map((e) => e?.code).join());
  check('and concurrent lookups of it share one read', __imageReadsForTest() - r3 === 1, `${__imageReadsForTest() - r3} reads`);

  // A non-line store (Antigravity's steps): the loader runs once per burst.
  let loads = 0;
  const step = shots.slice(0, 4).map((b) => ({ b64: b.toString('base64'), mediaType: 'image/png' }));
  const load = async (idx) => { loads++; await new Promise((r) => setTimeout(r, 20)); return idx === 3 ? step : null; };
  const stepRefs = step.map((img) => imageBlock(3, img).ref);
  const fromSteps = await Promise.all([...stepRefs, ...stepRefs].map((ref) => readImageRefWith('agy:test.db', ref, load)));
  check('a burst over one step loads it once', loads === 1 && fromSteps.every((g, i) => g.body.equals(shots[i % 4])), `${loads} loads`);
  const missing = await readImageRefWith('agy:test.db', `2.${stepRefs[0].split('.')[1]}`, load).catch((e) => e);
  check('a step without that image is refused', missing?.code === 'no-image', missing?.code);
} catch (e) {
  check('no exceptions', false, String(e && e.stack ? e.stack : e));
} finally {
  fs.rmSync(TMP, { recursive: true, force: true });
}

console.log(failures ? `\n${failures} FAILURE(S)` : '\nall checks passed');
process.exit(failures ? 1 : 0);
