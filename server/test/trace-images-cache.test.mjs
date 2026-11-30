// Image refs resolve from a per-record index. A Codex script output can carry a
// dozen screenshots in one line of tens of MB, and a reader that opens it asks
// for them all at once or one by one while scrolling: either way the record is
// read ONCE, its index (hash -> where the base64 sits) is what is kept, and
// each image then costs only a read of its own span. At most two records are
// read at a time, and a rewritten file is indexed again rather than trusted.
// Run with:  node test/trace-images-cache.test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { imageBlock, readImageRef, readImageRefWith, __imageStatsForTest, __resetImageStatsForTest } from '../src/trace-images.js';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'am-trace-images-cache-'));
let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
  if (!ok) failures += 1;
};
const reads = () => __imageStatsForTest().reads;

const png = (seed, size) => {
  const b = Buffer.alloc(size);
  let x = seed * 2654435761 >>> 0;
  for (let i = 0; i < size; i++) { x = (x * 1103515245 + 12345) >>> 0; b[i] = x >>> 24; }
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]).copy(b);
  b.writeUInt32BE(100 + seed, 16); b.writeUInt32BE(50 + seed, 20);
  return b;
};
const output = (imgs) => ({ type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: 'c1',
  output: imgs.map((b) => ({ type: 'input_image', image_url: `data:image/png;base64,${b.toString('base64')}` })) } });
const head = JSON.stringify({ type: 'session_meta', payload: { id: 'x', cwd: '/w' } });
const tailLine = JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] } });
// A rollout: a small first record, then `records` (each an array of images).
const rollout = (file, records) => {
  const lines = [head, ...records.map((imgs) => JSON.stringify(output(imgs))), tailLine];
  fs.writeFileSync(file, lines.join('\n') + '\n');
  const offsets = [];
  let at = 0;
  for (const l of lines) { offsets.push(at); at += Buffer.byteLength(l) + 1; }
  return { lines, offsets: offsets.slice(1, -1) };
};
const refOf = (offset, b) => imageBlock(offset, { b64: b.toString('base64'), mediaType: 'image/png' }).ref;
const hashOfRef = (ref) => ref.split('.')[1];

try {
  // ---- a burst: 12 screenshots of 1.5 MB in one 24 MB line ----
  {
    const shots = Array.from({ length: 12 }, (_, i) => png(i + 1, 1_500_000));
    const file = path.join(TMP, 'burst.jsonl');
    const { lines, offsets: [offset] } = rollout(file, [shots]);
    check('the record is large', Buffer.byteLength(lines[1]) > 20_000_000, `${Buffer.byteLength(lines[1])} bytes`);
    const refs = shots.map((b) => refOf(offset, b));
    const r0 = reads();
    const t0 = Date.now();
    const got = await Promise.all(refs.map((ref) => readImageRef(file, ref)));
    check('a burst of 12 lookups in one record reads it once', reads() - r0 === 1, `${reads() - r0} reads`);
    check('and every lookup gets its own exact bytes', got.every((g, i) => g.type === 'image/png' && g.body.equals(shots[i])));
    check('in bounded time', Date.now() - t0 < 10_000, `${Date.now() - t0} ms`);
    const r1 = reads();
    for (const [i, ref] of refs.entries()) if (!(await readImageRef(file, ref)).body.equals(shots[i])) check(`sequential ${i}`, false);
    check('later lookups in that record cost no read of it', reads() - r1 === 0, `${reads() - r1} reads`);
    const unknown = await readImageRef(file, `${offset.toString(36)}.${'0'.repeat(24)}`).catch((e) => e);
    check('an unknown hash is refused from the index', unknown?.code === 'no-image' && reads() - r1 === 0, unknown?.code);
    const r2 = reads();
    const inside = await Promise.all([1, 2].map(() => readImageRef(file, `${(offset + 9).toString(36)}.${hashOfRef(refs[0])}`).catch((e) => e)));
    check('a ref inside a record is refused', inside.every((e) => e?.code === 'no-image'), inside.map((e) => e?.code).join());
    check('and concurrent lookups of it share one read', reads() - r2 === 1, `${reads() - r2} reads`);
  }

  // ---- scrolling through a record larger than any data cache: 12 x 6 MB of base64 ----
  {
    const shots = Array.from({ length: 12 }, (_, i) => png(i + 40, 4_500_000));
    const file = path.join(TMP, 'huge.jsonl');
    const { lines, offsets: [offset] } = rollout(file, [shots]);
    check('the huge record is over 48 MB of base64', Buffer.byteLength(lines[1]) > 70_000_000, `${Buffer.byteLength(lines[1])} bytes`);
    const r0 = reads();
    const t0 = Date.now();
    let ok = true;
    for (const i of [0, 3, 7, 11]) ok = ok && (await readImageRef(file, refOf(offset, shots[i]))).body.equals(shots[i]);
    check('4 images opened one by one in a 72 MB record: one read of it', ok && reads() - r0 === 1, `${reads() - r0} reads, ${Date.now() - t0} ms`);
  }

  // ---- many records at once: at most two are read at a time ----
  {
    const shots = Array.from({ length: 8 }, (_, i) => png(i + 80, 1_000_000));
    const file = path.join(TMP, 'many.jsonl');
    const { offsets } = rollout(file, shots.map((b) => [b]));
    __resetImageStatsForTest();
    const got = await Promise.all(shots.map((b, i) => readImageRef(file, refOf(offsets[i], b))));
    const s = __imageStatsForTest();
    check('8 images in 8 records: each record read once', s.reads === 8 && got.every((g, i) => g.body.equals(shots[i])), `${s.reads} reads`);
    check('with at most 2 record reads in flight', s.maxActive <= 2 && s.maxActive >= 1, `max ${s.maxActive}`);
  }

  // ---- a rewritten file is indexed again, never trusted ----
  {
    const a = png(120, 200_000), b = png(121, 200_000), c = png(122, 200_000);
    const file = path.join(TMP, 'rewritten.jsonl');
    const { offsets: [offset] } = rollout(file, [[a]]);
    const refA = refOf(offset, a);
    check('served before the rewrite', (await readImageRef(file, refA)).body.equals(a));
    // Same inode, same offset, different image (truncate and write).
    rollout(file, [[b]]);
    const goneA = await readImageRef(file, refA).catch((e) => e);
    check('same inode rewritten: the old ref misses', goneA?.code === 'no-image', goneA?.code);
    check('and the new image at that offset is served', (await readImageRef(file, refOf(offset, b))).body.equals(b));
    // A new file renamed over it (a new inode): the entry is dropped on identity.
    const tmp = path.join(TMP, 'rewritten.tmp');
    rollout(tmp, [[c]]);
    fs.renameSync(tmp, file);
    const r0 = reads();
    const goneB = await readImageRef(file, refOf(offset, b)).catch((e) => e);
    check('replaced file: the old ref misses, after indexing the new file', goneB?.code === 'no-image' && reads() - r0 === 1, `${goneB?.code} ${reads() - r0} reads`);
    check('and the new file serves its own image', (await readImageRef(file, refOf(offset, c))).body.equals(c));
    // An append keeps the index: records before the end do not move.
    fs.appendFileSync(file, `${tailLine}\n`);
    const r1 = reads();
    check('an append keeps the index', (await readImageRef(file, refOf(offset, c))).body.equals(c) && reads() - r1 === 0, `${reads() - r1} reads`);
  }

  // ---- a non-line store (Antigravity's steps) ----
  {
    let loads = 0;
    const step = Array.from({ length: 4 }, (_, i) => png(i + 200, 300_000)).map((b) => ({ b64: b.toString('base64'), mediaType: 'image/png' }));
    const load = async (idx) => { loads++; await new Promise((r) => setTimeout(r, 10)); return idx === 3 ? step : null; };
    const stepRefs = step.map((img) => imageBlock(3, img).ref);
    const r0 = reads();
    const fromSteps = await Promise.all([...stepRefs, ...stepRefs].map((ref) => readImageRefWith('agy:test.db', ref, load, 'v1')));
    check('a burst over one step indexes it once', reads() - r0 === 1 && fromSteps.every((g, i) => g.body.toString('base64') === step[i % 4].b64), `${reads() - r0} index reads, ${loads} step loads`);
    const missing = await readImageRefWith('agy:test.db', `2.${hashOfRef(stepRefs[0])}`, load, 'v1').catch((e) => e);
    check('a step without that image is refused', missing?.code === 'no-image', missing?.code);
    // The step was rewritten (an agy rewind): the old image is no longer served.
    const before = stepRefs[0];
    step[0] = { b64: png(299, 300_000).toString('base64'), mediaType: 'image/png' };
    const stale = await readImageRefWith('agy:test.db', before, load, 'v1').catch((e) => e);
    check('a rewritten step misses the old image', stale?.code === 'no-image', stale?.code);
  }
} catch (e) {
  check('no exceptions', false, String(e && e.stack ? e.stack : e));
} finally {
  fs.rmSync(TMP, { recursive: true, force: true });
}

console.log(failures ? `\n${failures} FAILURE(S)` : '\nall checks passed');
process.exit(failures ? 1 : 0);
