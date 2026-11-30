// Images in the reader, by reference. A conversation response names each image
// with a small ref ({type:'image', ref, mediaType, bytes, width, height}) and
// never carries its data; GET …/image/:ref serves the bytes, and only bytes
// that sit in the transcript that route resolves. Against the real route
// stack, over a throwaway DATA_DIR. Run with:  node test/trace-images.test.mjs
import { nativeFetch as fetch } from './native-client.mjs';
import { freePort } from './free-port.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(HERE);
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'am-trace-images-'));
const DATA_DIR = path.join(TMP, 'data');
const HOME = path.join(TMP, 'home');
const PORT = String(await freePort());
const API = `http://127.0.0.1:${PORT}`;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
fs.mkdirSync(DATA_DIR, { recursive: true });
const PROJECTS = path.join(HOME, '.claude', 'projects', 'am');
fs.mkdirSync(PROJECTS, { recursive: true });

let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
  if (!ok) failures += 1;
};

// ---- fixture images: real headers, distinct filler, big enough to matter ----
const filler = (n, seed) => {
  const b = Buffer.alloc(n);
  let x = seed * 2654435761 >>> 0;
  for (let i = 0; i < n; i++) { x = (x * 1103515245 + 12345) >>> 0; b[i] = x >>> 24; }
  return b;
};
const png = (w, h, seed) => {
  const ihdr = Buffer.alloc(25);
  ihdr.writeUInt32BE(13, 0); ihdr.write('IHDR', 4, 'latin1');
  ihdr.writeUInt32BE(w, 8); ihdr.writeUInt32BE(h, 12);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), ihdr, filler(150_000, seed)]);
};
const jpeg = (w, h, seed) => {
  const sof = Buffer.from([0xff, 0xc0, 0x00, 0x11, 0x08, h >> 8, h & 255, w >> 8, w & 255, 0x03]);
  const app0 = Buffer.from([0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0, 0, 1, 0, 1, 0, 0]);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app0, sof, filler(120_000, seed)]);
};
const gif = (w, h, seed) => {
  const head = Buffer.from('GIF89a\0\0\0\0', 'latin1');
  head.writeUInt16LE(w, 6); head.writeUInt16LE(h, 8);
  return Buffer.concat([head, filler(40_000, seed)]);
};
const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><script>alert(1)</script><rect width="10" height="10"/></svg>');
const notImage = Buffer.from('#!/bin/sh\necho this is not an image\n'.repeat(50));

const IMG = {
  pasted: png(1920, 1080, 1),
  shotA: png(1280, 720, 2),
  shotB: jpeg(800, 600, 3),
  anim: gif(64, 32, 4),
  vector: svg,
  bogus: notImage,
  other: png(640, 480, 5),
  viewed: png(320, 200, 6),
  piPasted: png(1024, 768, 7),
  piRead: jpeg(400, 300, 8),
  agyA: png(1440, 900, 9),
  agyB: gif(48, 24, 10),
};
const b64 = (k) => IMG[k].toString('base64');
const claudeImage = (k, mediaType = 'image/png') => ({ type: 'image', source: { type: 'base64', media_type: mediaType, data: b64(k) } });

// A Claude session whose transcript holds a pasted screenshot, a tool result
// carrying two screenshots, a GIF, an SVG and a non-image under an image type.
const workdir = (name) => path.join(DATA_DIR, 'workspaces', name);
const at = (i) => new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString();
const claudeTranscript = (cwd, lines) => lines.map((l, i) => JSON.stringify({ cwd, timestamp: at(i), ...l })).join('\n') + '\n';
const shotsLines = (cwd) => claudeTranscript(cwd, [
  { type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'what is wrong with this page?' }, claudeImage('pasted')] } },
  { type: 'assistant', message: { id: 'm1', role: 'assistant', model: 'claude-test', usage: { input_tokens: 1, output_tokens: 1 },
    content: [{ type: 'tool_use', id: 'tu1', name: 'mcp__browser__screenshot', input: { full: true } }] } },
  { type: 'user', toolUseResult: { type: 'image', file: { base64: b64('shotA') } },
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu1', content: [claudeImage('shotA'), claudeImage('shotB', 'image/jpeg'), { type: 'text', text: 'two captures' }] }] } },
  { type: 'assistant', message: { id: 'm2', role: 'assistant', content: [{ type: 'tool_use', id: 'tu2', name: 'Read', input: { file_path: '/w/a.gif' } }] } },
  { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu2', content: [claudeImage('anim', 'image/gif')] }] } },
  { type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'and these' }, claudeImage('vector', 'image/svg+xml'), claudeImage('bogus')] } },
  { type: 'assistant', message: { id: 'm3', role: 'assistant', content: [{ type: 'text', text: 'The header overlaps the nav.' }], stop_reason: 'end_turn' } },
]);

// A classic Codex rollout (in a workspace, opened through the Files pane) whose
// view_image answers with an input_image part.
const rollout = [
  { type: 'session_meta', payload: { id: '01a00000-0000-7000-8000-000000000001', cwd: '/w' } },
  { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'look at it' }] } },
  { type: 'response_item', payload: { type: 'function_call', name: 'view_image', call_id: 'c1', arguments: '{"path":"/w/v.png"}' } },
  { type: 'response_item', payload: { type: 'function_call_output', call_id: 'c1',
    output: [{ type: 'input_image', image_url: `data:image/png;base64,${b64('viewed')}`, detail: 'original' }] } },
  { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Seen.' }] } },
].map((l, i) => JSON.stringify({ timestamp: at(i), ...l })).join('\n') + '\n';

// A pi session: an image pasted with the prompt, and one its read tool returned.
const PI_UUID = 'bbbbbbbb-0000-4000-8000-000000000001';
const piImage = (k, mimeType) => ({ type: 'image', mimeType, data: b64(k) });
const piLines = [
  { type: 'session', version: 3, id: PI_UUID, cwd: '/w' },
  { type: 'message', message: { role: 'user', content: [{ type: 'text', text: 'what is this?' }, piImage('piPasted', 'image/png')] } },
  { type: 'message', message: { role: 'assistant', model: 'pi-test', content: [{ type: 'toolCall', id: 'r1', name: 'read', arguments: { path: '/w/p.jpg' } }] } },
  { type: 'message', message: { role: 'toolResult', toolCallId: 'r1', content: [{ type: 'text', text: 'Read image file' }, piImage('piRead', 'image/jpeg')] } },
  { type: 'message', message: { role: 'assistant', model: 'pi-test', content: [{ type: 'text', text: 'A chart.' }] } },
].map((l, i) => JSON.stringify({ timestamp: at(i), ...l })).join('\n') + '\n';

// An Antigravity conversation: agy's SQLite db, one protobuf per step. The
// operator's prompt carries two images (UserInput field 9: mime type, bytes).
const AGY_ID = 'cccccccc-0000-4000-8000-000000000001';
const pbVarint = (n) => { const o = []; while (n >= 128) { o.push((n % 128) | 128); n = Math.floor(n / 128); } o.push(n); return Buffer.from(o); };
const pb = (tree) => Buffer.concat(tree.flatMap(([f, v]) => {
  if (typeof v === 'number') return [pbVarint(f * 8), pbVarint(v)];
  const body = Buffer.isBuffer(v) ? v : typeof v === 'string' ? Buffer.from(v) : pb(v);
  return [pbVarint(f * 8 + 2), pbVarint(body.length), body];
}));
const writeAgy = async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const dir = path.join(HOME, '.gemini', 'antigravity-cli', 'conversations');
  fs.mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(path.join(dir, `${AGY_ID}.db`));
  db.exec('CREATE TABLE `steps` (`idx` integer,`step_type` integer NOT NULL DEFAULT 0,`status` integer NOT NULL DEFAULT 0,`has_subtrajectory` numeric NOT NULL DEFAULT false,`metadata` blob,`error_details` blob,`permissions` blob,`task_details` blob,`render_info` blob,`step_payload` blob,`step_format` integer NOT NULL DEFAULT 0,PRIMARY KEY (`idx`));');
  const put = db.prepare('insert into steps (idx, step_type, status, step_payload) values (?, ?, ?, ?)');
  const md = (sec) => [5, [[1, [[1, 1767225600 + sec], [2, 0]]]]];
  put.run(0, 14, 3, pb([[1, 14], [4, 3], md(0), [19, [[2, 'compare these'],
    [9, [[1, 'image/png'], [2, IMG.agyA]]], [9, [[1, 'image/gif'], [2, IMG.agyB]]]]]]));
  put.run(1, 15, 3, pb([[1, 15], [4, 3], md(1), [20, [[8, 'The second is smaller.']]]]));
  db.close();
};

const { SPACE_ID, AM_DISTRIBUTE_SKILLS, ...BASE_ENV } = process.env;
// For the locked run: the Space's own visibility check answers "public", which
// is what locks the manager. Nothing else in the process is stubbed.
const preload = path.join(TMP, 'public-space.mjs');
fs.writeFileSync(preload, `globalThis.fetch = async () => new Response(JSON.stringify({ id: process.env.SPACE_ID, private: false, runtime: { volumes: [] } }), { status: 200, headers: { 'content-type': 'application/json' } });\n`);
let logs = '';
let backend = null;
const start = async ({ locked = false } = {}) => {
  backend = spawn('node', [...(locked ? ['--import', preload] : []), 'src/index.js'], {
    cwd: ROOT,
    env: {
      ...BASE_ENV,
      PORT, DATA_DIR, HOME, CLAUDE_CONFIG_DIR: path.join(HOME, '.claude'), CODEX_HOME: path.join(HOME, 'codex'),
      AM_BASHRC: '/nonexistent', AM_ALLOW_MISSING_ORIGIN: '1',
      ...(locked ? { SPACE_ID: 'fixture/test', SPACE_HOST: 'fixture-test.hf.space' } : { SPACE_HOST: '' }),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  backend.stdout.on('data', (d) => { logs += d; });
  backend.stderr.on('data', (d) => { logs += d; });
  for (let i = 0; i < 300; i += 1) {
    if (await fetch(`${API}/api/health`).then((r) => r.ok).catch(() => false)) return;
    await sleep(200);
  }
  throw new Error(`server did not start:\n${logs.slice(-2000)}`);
};
const stop = async () => {
  if (!backend) return;
  const dead = new Promise((r) => backend.on('exit', r));
  backend.kill('SIGTERM');
  await Promise.race([dead, sleep(4_000)]);
  backend = null;
};
const post = (url, body) => fetch(`${API}${url}`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
});
const imagesOf = (page) => page.turns.flatMap((t) => t.blocks.filter((b) => b.type === 'image'));
const getBytes = async (url) => {
  const r = await fetch(`${API}${url}`);
  return { status: r.status, headers: r.headers, body: Buffer.from(await r.arrayBuffer()) };
};

try {
  await start();
  const shots = await (await post('/api/sessions', { cli: 'claude', name: 'shots', path: 'shots' })).json();
  const other = await (await post('/api/sessions', { cli: 'claude', name: 'other', path: 'other' })).json();
  // Made as plain panes, turned into a pi and an Antigravity pane below.
  const piPane = await (await post('/api/sessions', { cli: 'claude', name: 'pi', path: 'pi' })).json();
  const agyPane = await (await post('/api/sessions', { cli: 'claude', name: 'agy', path: 'agy' })).json();
  fs.mkdirSync(path.join(HOME, '.pi', 'agent', 'sessions', '--w--'), { recursive: true });
  fs.writeFileSync(path.join(HOME, '.pi', 'agent', 'sessions', '--w--', `2026-01-01T00-00-00-000Z_${PI_UUID}.jsonl`), piLines);
  await writeAgy();
  fs.writeFileSync(path.join(PROJECTS, 'aaaaaaaa-0000-4000-8000-000000000001.jsonl'), shotsLines(workdir('shots')));
  fs.writeFileSync(path.join(PROJECTS, 'aaaaaaaa-0000-4000-8000-000000000002.jsonl'), claudeTranscript(workdir('other'), [
    { type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'mine' }, claudeImage('other')] } },
  ]));

  // ---- the conversation carries refs, never data ----
  const allB64 = Object.keys(IMG).map(b64);
  for (const [mode, query] of [['window', 'tail=1&v=2'], ['index page', 'offset=0&limit=200']]) {
    const r = await fetch(`${API}/api/trace/${shots.id}?${query}`);
    const text = await r.text();
    const page = JSON.parse(text);
    const imgs = imagesOf(page);
    check(`${mode}: every image is a ref, with the route that serves it`, r.status === 200 && imgs.length === 6
      && imgs.every((b) => /^[0-9a-z]+\.[0-9a-f]{24}$/.test(b.ref) && b.src === `/api/trace/${shots.id}/image/${b.ref}`),
      JSON.stringify(imgs.map((b) => b.src)));
    check(`${mode}: no image data anywhere in the response`,
      !/base64/.test(text) && allB64.every((d) => !text.includes(d.slice(0, 64))) && text.length < 20_000,
      `${text.length} bytes`);
    if (mode === 'window') {
      const [pasted, a, b, anim] = imgs;
      check('size and type come with the ref, for a placeholder',
        pasted.width === 1920 && pasted.height === 1080 && pasted.mediaType === 'image/png' && pasted.bytes === IMG.pasted.length
          && b.width === 800 && b.height === 600 && b.mediaType === 'image/jpeg' && anim.width === 64 && anim.height === 32,
        JSON.stringify([pasted, b, anim]));
      // A tool's screenshots are image blocks after its result, not text in it.
      const blocks = page.turns.flatMap((t) => t.blocks);
      const res = blocks.find((x) => x.type === 'tool_result' && x.id === 'tu1');
      const i = blocks.indexOf(res);
      check('tool-result screenshots follow the result as images', res && res.text === 'two captures'
        && blocks[i + 1]?.ref === a.ref && blocks[i + 2]?.ref === b.ref, JSON.stringify(blocks.map((x) => x.type)));
    }
  }

  // ---- the endpoint returns exactly those bytes ----
  const page = await (await fetch(`${API}/api/trace/${shots.id}?tail=1&v=2`)).json();
  const [pasted, shotA, shotB, anim, vector, bogus] = imagesOf(page);
  const expect = [[pasted, 'pasted', 'image/png'], [shotA, 'shotA', 'image/png'], [shotB, 'shotB', 'image/jpeg'], [anim, 'anim', 'image/gif'], [vector, 'vector', 'image/svg+xml']];
  for (const [block, key, type] of expect) {
    const got = await getBytes(block.src);
    check(`${key}: exact bytes as ${type}`, got.status === 200 && got.body.equals(IMG[key]) && got.headers.get('content-type') === type,
      JSON.stringify({ status: got.status, type: got.headers.get('content-type'), bytes: got.body.length }));
  }
  const svgGot = await getBytes(`/api/trace/${shots.id}/image/${vector.ref}`);
  check('served inert: nosniff, a CSP sandbox, cached as immutable',
    svgGot.headers.get('x-content-type-options') === 'nosniff'
      && /^sandbox\b/.test(svgGot.headers.get('content-security-policy') || '')
      && !/allow-scripts/.test(svgGot.headers.get('content-security-policy') || '')
      && /immutable/.test(svgGot.headers.get('cache-control') || '') && /max-age=\d{6,}/.test(svgGot.headers.get('cache-control') || ''),
    JSON.stringify(Object.fromEntries(svgGot.headers)));
  const bogusGot = await getBytes(`/api/trace/${shots.id}/image/${bogus.ref}`);
  check('data that is not an image is not served, whatever type it claimed', bogusGot.status === 415, String(bogusGot.status));

  // ---- refusals ----
  const otherPage = await (await fetch(`${API}/api/trace/${other.id}?tail=1&v=2`)).json();
  const [otherRef] = imagesOf(otherPage).map((b) => b.ref);
  const ownOther = await getBytes(`/api/trace/${other.id}/image/${otherRef}`);
  check('the other session serves its own image', ownOther.status === 200 && ownOther.body.equals(IMG.other));
  const [off, hash] = pasted.ref.split('.');
  const refused = {
    'another session\'s ref': await getBytes(`/api/trace/${shots.id}/image/${otherRef}`),
    'an unknown hash': await getBytes(`/api/trace/${shots.id}/image/${off}.${'0'.repeat(24)}`),
    'an offset inside a record': await getBytes(`/api/trace/${shots.id}/image/${(parseInt(off, 36) + 7).toString(36)}.${hash}`),
    'an offset past the end': await getBytes(`/api/trace/${shots.id}/image/zzzzzz.${hash}`),
    'not a ref at all': await getBytes(`/api/trace/${shots.id}/image/..%2F..%2Fetc%2Fpasswd`),
    'an unknown session': await getBytes(`/api/trace/nope/image/${pasted.ref}`),
  };
  for (const [what, r] of Object.entries(refused)) {
    check(`refused: ${what}`, r.status === 404 && !allB64.some((d) => r.body.toString('latin1').includes(d.slice(0, 32))) && r.body.length < 1000,
      String(r.status));
  }

  // ---- a Files-pane trace: classic Codex view_image, served through its own route ----
  fs.writeFileSync(path.join(workdir('shots'), 'rollout.jsonl'), rollout);
  const fileTrace = await (await fetch(`${API}/api/files/${shots.id}/trace?path=rollout.jsonl&tail=1&v=2`)).json();
  const fileImgs = imagesOf(fileTrace);
  const viewedResult = fileTrace.turns.flatMap((t) => t.blocks).find((b) => b.type === 'tool_result' && b.id === 'c1');
  check('a classic view_image output is an image block, not base64 text',
    fileImgs.length === 1 && viewedResult && !/base64|data:image/.test(viewedResult.text) && fileImgs[0].width === 320,
    JSON.stringify({ fileImgs, text: viewedResult?.text?.slice(0, 80) }));
  check('a Files trace names its own image route', fileImgs[0]?.src === `/api/files/${shots.id}/trace/image/${fileImgs[0]?.ref}?path=rollout.jsonl`, fileImgs[0]?.src);
  const viewed = await getBytes(fileImgs[0].src);
  check('and the Files route serves it', viewed.status === 200 && viewed.body.equals(IMG.viewed) && viewed.headers.get('content-type') === 'image/png');
  const escaped = await getBytes(`/api/files/${shots.id}/trace/image/${otherRef}?path=${encodeURIComponent('../../../home/.claude/projects/am/aaaaaaaa-0000-4000-8000-000000000002.jsonl')}`);
  check('a path outside the workspace is refused', escaped.status === 404 && !escaped.body.equals(IMG.other), String(escaped.status));

  // ---- a trace pane over an imported bundle, and a Claude sub-agent ----
  const bundleDir = path.join(DATA_DIR, 'traces', 'user__shots');
  fs.mkdirSync(bundleDir, { recursive: true });
  fs.writeFileSync(path.join(bundleDir, 'session.jsonl'), rollout);
  const pane = await (await post('/api/sessions', { cli: 'trace', name: 'Shared', path: '.' })).json();
  await fetch(`${API}/api/trace/${pane.id}/source`, {
    method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ kind: 'bundle', ref: 'user__shots' }),
  });
  const [bundled] = imagesOf(await (await fetch(`${API}/api/trace/${pane.id}?tail=1&v=2`)).json());
  const fromBundle = bundled && await getBytes(bundled.src);
  check('a bundle pane serves the images its bundle holds', fromBundle?.status === 200 && fromBundle.body.equals(IMG.viewed));
  const fromBundleOther = await getBytes(`/api/trace/${pane.id}/image/${pasted.ref}`);
  check('and not the images of the session it is not', fromBundleOther.status === 404, String(fromBundleOther.status));

  const subDir = path.join(PROJECTS, 'aaaaaaaa-0000-4000-8000-000000000001', 'subagents');
  fs.mkdirSync(subDir, { recursive: true });
  fs.writeFileSync(path.join(subDir, 'agent-a1.meta.json'), JSON.stringify({ agentType: 'general-purpose', description: 'look' }));
  fs.writeFileSync(path.join(subDir, 'agent-a1.jsonl'), claudeTranscript(workdir('shots'), [
    { type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'check the gif' }, claudeImage('anim', 'image/gif')] } },
  ]));
  // The roster lives beside a PINNED transcript, so pin it as a running pane would be.
  await stop();
  const sessionsFile = path.join(DATA_DIR, 'sessions.json');
  const stored = JSON.parse(fs.readFileSync(sessionsFile, 'utf8'));
  stored.find((entry) => entry.id === shots.id).sessionUuid = 'aaaaaaaa-0000-4000-8000-000000000001';
  Object.assign(stored.find((entry) => entry.id === piPane.id), { cli: 'pi', sessionUuid: PI_UUID });
  Object.assign(stored.find((entry) => entry.id === agyPane.id), { cli: 'antigravity', antigravityConversationId: AGY_ID });
  fs.writeFileSync(sessionsFile, JSON.stringify(stored, null, 2));
  await start();
  const [subImg] = imagesOf(await (await fetch(`${API}/api/agents/${shots.id}/subagents/a1?tail=1&v=2`)).json());
  check('a sub-agent names its own image route', subImg?.src === `/api/agents/${shots.id}/subagents/a1/image/${subImg?.ref}`, subImg?.src);
  const fromSub = subImg && await getBytes(subImg.src);
  check('a sub-agent serves its own images', fromSub?.status === 200 && fromSub.body.equals(IMG.anim));
  const subOther = await getBytes(`/api/agents/${other.id}/subagents/a1/image/${subImg?.ref}`);
  check('and not through a session that is not its parent', subOther.status === 404, String(subOther.status));

  // ---- every reader on main gives refs: pi (JSONL) and Antigravity (SQLite) ----
  const harnesses = [
    ['pi', piPane, [['piPasted', 'image/png', 1024, 768], ['piRead', 'image/jpeg', 400, 300]]],
    ['Antigravity', agyPane, [['agyA', 'image/png', 1440, 900], ['agyB', 'image/gif', 48, 24]]],
  ];
  const refsBy = {};
  for (const [name, pane, want] of harnesses) {
    for (const [mode, query] of [['window', 'tail=1&v=2'], ['index page', 'offset=0&limit=200']]) {
      const r = await fetch(`${API}/api/trace/${pane.id}?${query}`);
      const text = await r.text();
      const imgs = r.ok ? imagesOf(JSON.parse(text)) : [];
      check(`${name} ${mode}: its images are refs with their route, size and type`, r.status === 200 && imgs.length === want.length
        && imgs.every((b, i) => b.src === `/api/trace/${pane.id}/image/${b.ref}` && b.mediaType === want[i][1]
          && b.width === want[i][2] && b.height === want[i][3] && b.bytes === IMG[want[i][0]].length),
        `${r.status} ${JSON.stringify(imgs)}`.slice(0, 400));
      check(`${name} ${mode}: no image data in the response`,
        !/base64/.test(text) && want.every(([k]) => !text.includes(b64(k).slice(0, 64))) && text.length < 20_000, `${text.length} bytes`);
      if (mode === 'window') refsBy[name] = imgs;
    }
    for (const [i, [k, type]] of want.entries()) {
      const got = refsBy[name][i] && await getBytes(refsBy[name][i].src);
      check(`${name}: ${k} served as its exact bytes (${type})`, got?.status === 200 && got.body.equals(IMG[k]) && got.headers.get('content-type') === type,
        JSON.stringify({ status: got?.status, type: got?.headers.get('content-type') }));
    }
  }
  if (refsBy.pi?.length) {
    const blocks = (await (await fetch(`${API}/api/trace/${piPane.id}?tail=1&v=2`)).json()).turns.flatMap((t) => t.blocks);
    const res = blocks.find((x) => x.type === 'tool_result' && x.id === 'r1');
    check('pi: a tool\'s image follows its result, not base64 in it',
      res && res.text === 'Read image file' && blocks[blocks.indexOf(res) + 1]?.ref === refsBy.pi[1].ref, JSON.stringify(blocks.map((x) => x.type)));
  }
  const crossed = {
    'an Antigravity ref asked of the pi pane': refsBy.Antigravity?.[0] && await getBytes(`/api/trace/${piPane.id}/image/${refsBy.Antigravity[0].ref}`),
    'a pi ref asked of the Antigravity pane': refsBy.pi?.[0] && await getBytes(`/api/trace/${agyPane.id}/image/${refsBy.pi[0].ref}`),
    'a Claude ref asked of the Antigravity pane': await getBytes(`/api/trace/${agyPane.id}/image/${pasted.ref}`),
    'an Antigravity step that holds no image': refsBy.Antigravity?.[0] && await getBytes(`/api/trace/${agyPane.id}/image/1.${refsBy.Antigravity[0].ref.split('.')[1]}`),
  };
  for (const [what, r] of Object.entries(crossed)) check(`refused: ${what}`, r?.status === 404, String(r?.status));

  // ---- a locked manager serves none of it ----
  await stop();
  await start({ locked: true });
  const lockedGet = await fetch(`${API}/api/trace/${shots.id}/image/${pasted.ref}`);
  const lockedBody = await lockedGet.json().catch(() => ({}));
  check('a locked manager refuses the image route', lockedGet.status === 403 && lockedBody.code === 'locked',
    JSON.stringify({ status: lockedGet.status, code: lockedBody.code }));
} catch (e) {
  check('no exceptions', false, String(e && e.stack ? e.stack : e));
  console.log(`--- server log tail ---\n${logs.slice(-1500)}`);
} finally {
  await stop();
  fs.rmSync(TMP, { recursive: true, force: true });
}

console.log(failures ? `\n${failures} FAILURE(S)` : '\nall checks passed');
process.exit(failures ? 1 : 0);
