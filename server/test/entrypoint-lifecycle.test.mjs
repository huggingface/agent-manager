// entrypoint.sh's lifecycle ledger, run for real: the whole entrypoint boots in
// a temporary sandbox with a stub `node` (the "server") and a stub
// agent-state.sh, so restore and the final checkpoint can be made to fail on
// purpose. Each boot must leave one closed JSON file per phase under
// $DATA_DIR/state/lifecycle/<boot id>/, print the record to stdout when the
// durable sink is missing, read-only or hung, prune old boots, and never change
// an exit code.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const entrypoint = path.resolve(here, '../../entrypoint.sh');
const BOOT_ID = /^\d{8}T\d{6}Z-[0-9a-z]+$/;

const put = (file, body, mode) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body, mode ? { mode } : undefined);
};
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 10_000, what = 'condition') {
  for (const end = Date.now() + ms; Date.now() < end; await pause(50)) if (fn()) return;
  assert.fail(`timed out waiting for ${what}`);
}

const CGROUP = {
  'memory.current': '734003200\n',
  'memory.peak': '2147483648\n',
  'memory.max': '17179869184\n',
  'memory.stat': 'anon 500000000\nfile 200000000\nkernel 30000000\nkernel_stack 1000\n'
    + 'shmem 0\nactive_file 120000000\ninactive_file 80000000\nslab 9000\n',
  'memory.events': 'low 0\nhigh 0\nmax 4\noom 1\noom_kill 1\noom_group_kill 0\n',
};

// server: shell run in place of `node /app/server/src/index.js`.
function sandbox(t, { server = 'exit 0', restoreRc = 0, finalRc = 0, cgroup = CGROUP, env = {} } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'am-lifecycle-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const data = path.join(root, 'durable');
  const bin = path.join(root, 'bin');
  const calls = path.join(root, 'state-calls');
  const started = path.join(root, 'server-started');
  put(path.join(bin, 'node'), `#!/bin/sh
if [ "\${1:-}" = /app/server/src/index.js ]; then
  : > "${started}"
  ${server}
fi
exec "${process.execPath}" "$@"
`, 0o755);
  const stateScript = path.join(root, 'agent-state.sh');
  put(stateScript, `echo "$1" >> "${calls}"
case "$1" in
  restore) exit ${restoreRc} ;;
  checkpoint-final) exit ${finalRc} ;;
esac
exit 0
`);
  const cgroupRoot = path.join(root, 'cgroup');
  fs.mkdirSync(cgroupRoot);
  for (const [name, body] of Object.entries(cgroup || {})) put(path.join(cgroupRoot, name), body);
  const fullEnv = {
    PATH: `${bin}:${process.env.PATH}`,
    LANG: 'C.UTF-8',
    HOME: path.join(root, 'image-home'),
    TMPDIR: path.join(root, 'tmp'),
    DATA_DIR: data,
    AM_LOCAL: path.join(root, 'local'),
    AGENT_STATE_SCRIPT: stateScript,
    AGENT_STATE_CHECKPOINT_SECONDS: '1',
    AM_LIFECYCLE_CGROUP_ROOT: cgroupRoot,
    COMMIT_SHA: '0123456789abcdef0123456789abcdef01234567',
    SPACE_ID: 'someone/agent-manager',
    ...env,
  };
  fs.mkdirSync(fullEnv.HOME, { recursive: true });
  fs.mkdirSync(fullEnv.TMPDIR, { recursive: true });
  const lifecycle = path.join(fullEnv.DATA_DIR, 'state/lifecycle');
  const boots = () => (fs.existsSync(lifecycle) ? fs.readdirSync(lifecycle).filter((d) => BOOT_ID.test(d)).sort() : []);
  const calls_ = () => (fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').split('\n').filter(Boolean) : []);
  return { root, data, lifecycle, env: fullEnv, started, boots, calls: calls_ };
}

function boot(sb) {
  const child = spawn('sh', [entrypoint], { env: sb.env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  child.stdout.on('data', (c) => { stdout += c; });
  child.stderr.on('data', (c) => { stderr += c; });
  const done = new Promise((resolve, reject) => {
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`entrypoint hung:\n${stdout}\n${stderr}`)); }, 60_000);
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      // The pipes may outlive the shell (a checkpoint timer's sleep); keep what arrived.
      setTimeout(() => resolve({ code, signal, stdout, stderr }), 100);
    });
  });
  return { child, done };
}

// The only boot's directory, with every file in it parsed.
function onlyBoot(sb) {
  const [id, ...rest] = sb.boots();
  assert.ok(id, 'a boot directory was written');
  assert.deepEqual(rest, [], 'exactly one boot directory');
  const dir = path.join(sb.lifecycle, id);
  const files = fs.readdirSync(dir).sort();
  return { id, files, rec: Object.fromEntries(files.map((f) => [f, readJson(path.join(dir, f))])) };
}

function assertCommon(rec, id, phase) {
  assert.equal(rec.boot_id, id);
  assert.equal(rec.phase, phase);
  assert.match(rec.ts, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
  assert.ok(Number.isInteger(rec.ts_ms) && Math.abs(rec.ts_ms - Date.now()) < 120_000, `ts_ms ${rec.ts_ms}`);
  assert.ok(Number.isInteger(rec.pid) && rec.pid > 0);
  assert.equal(rec.commit_sha, '0123456789abcdef0123456789abcdef01234567');
  assert.equal(rec.space_id, 'someone/agent-manager');
}

const FULL_CGROUP = {
  memory_current: 734003200,
  memory_peak: 2147483648,
  memory_max: 17179869184,
  stat: { anon: 500000000, file: 200000000, active_file: 120000000, inactive_file: 80000000, kernel: 30000000 },
  events: { max: 4, oom: 1, oom_kill: 1, oom_group_kill: 0 },
};

test('happy path: start, restore, app start, SIGTERM teardown with final checkpoint', async (t) => {
  const sb = sandbox(t, { server: 'exec sleep 60' });
  const run = boot(sb);
  await until(() => fs.existsSync(sb.started), 20_000, 'the server to start');
  // 03 is written before the server is launched.
  const { id } = onlyBoot(sb);
  assert.ok(fs.existsSync(path.join(sb.lifecycle, id, '03-app-start.json')));
  run.child.kill('SIGTERM');
  const r = await run.done;
  assert.equal(r.code, 143, `exit status of a TERM-stopped server is kept\n${r.stdout}\n${r.stderr}`);

  const { files, rec } = onlyBoot(sb);
  assert.deepEqual(files, ['01-entrypoint-start.json', '02-restore-done.json', '03-app-start.json', '04-teardown.json'],
    'four closed files and no temporaries');
  assert.match(r.stdout, new RegExp(`\\[boot\\] boot id ${id}`));
  assert.doesNotMatch(r.stdout, /\[lifecycle\]/, 'nothing falls back to stdout when the sink works');

  const start = rec['01-entrypoint-start.json'];
  assertCommon(start, id, '01-entrypoint-start');
  assert.equal(start.data_dir, sb.data);
  assert.equal(start.durable, true);
  assert.deepEqual(start.cgroup, FULL_CGROUP);

  const restore = rec['02-restore-done.json'];
  assertCommon(restore, id, '02-restore-done');
  assert.equal(restore.restore_exit, 0);
  assert.ok(Number.isInteger(restore.duration_ms) && restore.duration_ms >= 0);
  assert.deepEqual(restore.cgroup, FULL_CGROUP, 'pre-Node snapshot carries peak, max, anon/file and events');

  const app = rec['03-app-start.json'];
  assertCommon(app, id, '03-app-start');
  assert.equal(app.install_exit, 0);
  assert.equal(app.dev_preview, false);
  assert.ok(Number.isInteger(app.boot_s));

  const down = rec['04-teardown.json'];
  assertCommon(down, id, '04-teardown');
  assert.equal(down.signal, 'TERM');
  assert.equal(down.app_started, true);
  assert.equal(down.app_exit, 143);
  assert.equal(down.exit_code, 143);
  assert.equal(down.final_checkpoint, 'ok');
  assert.equal(down.final_checkpoint_exit, 0);
  assert.deepEqual(down.cgroup, FULL_CGROUP);

  assert.ok(start.ts_ms <= restore.ts_ms && restore.ts_ms <= app.ts_ms && app.ts_ms <= down.ts_ms, 'phases in order');
  const calls = sb.calls();
  assert.ok(calls.indexOf('restore') < calls.indexOf('checkpoint-final'));
  assert.equal(calls.at(-1), 'checkpoint-final');
});

test('the app exits on its own: no signal, its status kept, a failed final checkpoint recorded', async (t) => {
  const sb = sandbox(t, {
    server: 'exit 5', finalRc: 3,
    // cgroup v1 or no /sys: every memory field is null, nothing breaks.
    cgroup: null, env: { AM_LIFECYCLE_CGROUP_ROOT: '/nonexistent/cgroup' },
  });
  const r = await boot(sb).done;
  assert.equal(r.code, 5, `${r.stdout}\n${r.stderr}`);
  assert.match(r.stdout, /WARN: final agent-state checkpoint failed/);
  const { rec } = onlyBoot(sb);
  const down = rec['04-teardown.json'];
  assert.equal(down.signal, null);
  assert.equal(down.app_exit, 5);
  assert.equal(down.exit_code, 5);
  assert.equal(down.final_checkpoint, 'failed');
  assert.equal(down.final_checkpoint_exit, 3);
  const nulls = {
    memory_current: null, memory_peak: null, memory_max: null,
    stat: { anon: null, file: null, active_file: null, inactive_file: null, kernel: null },
    events: { max: null, oom: null, oom_kill: null, oom_group_kill: null },
  };
  for (const f of Object.keys(rec)) assert.deepEqual(rec[f].cgroup, nulls, f);
});

test('memory.max of "max" and a partial cgroup are recorded as they are', async (t) => {
  const sb = sandbox(t, { cgroup: { 'memory.max': 'max\n', 'memory.current': '42\n', 'memory.events': 'oom_kill 2\n' } });
  const r = await boot(sb).done;
  assert.equal(r.code, 0, `${r.stdout}\n${r.stderr}`);
  const { rec } = onlyBoot(sb);
  const cg = rec['02-restore-done.json'].cgroup;
  assert.equal(cg.memory_max, 'max');
  assert.equal(cg.memory_current, 42);
  assert.equal(cg.memory_peak, null);
  assert.deepEqual(cg.events, { max: null, oom: null, oom_kill: 2, oom_group_kill: null });
});

test('restore fails before Node: 02-restore-failed and 04 are written, the server never starts, exit stays 1', async (t) => {
  const sb = sandbox(t, { restoreRc: 9 });
  const r = await boot(sb).done;
  assert.equal(r.code, 1, `${r.stdout}\n${r.stderr}`);
  assert.match(r.stderr, /agent-state restore was incomplete/);
  assert.equal(fs.existsSync(sb.started), false, 'the server was never launched');
  const { id, files, rec } = onlyBoot(sb);
  assert.deepEqual(files, ['01-entrypoint-start.json', '02-restore-failed.json', '04-teardown.json']);
  const failed = rec['02-restore-failed.json'];
  assertCommon(failed, id, '02-restore-failed');
  assert.equal(failed.restore_exit, 9);
  assert.ok(Number.isInteger(failed.duration_ms));
  assert.deepEqual(failed.cgroup, FULL_CGROUP);
  const down = rec['04-teardown.json'];
  assert.equal(down.app_started, false);
  assert.equal(down.exit_code, 1);
  assert.equal(down.signal, null);
  assert.equal(down.final_checkpoint, null);
  assert.ok(!sb.calls().includes('checkpoint-final'));
});

// Every `[lifecycle] <why>: {json}` line on stdout, parsed.
const fallbacks = (stdout) => stdout.split('\n').filter((l) => l.startsWith('[lifecycle] '))
  .map((l) => ({ why: l.slice(12, l.indexOf(': {')), rec: JSON.parse(l.slice(l.indexOf(': {') + 2)) }));

test('no durable storage: every record goes to stdout and exit codes are unchanged', async (t) => {
  const blocker = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'am-lifecycle-nodata-')), 'not-a-dir');
  t.after(() => fs.rmSync(path.dirname(blocker), { recursive: true, force: true }));
  fs.writeFileSync(blocker, '');
  // mkdir under a regular file fails even for root, so the entrypoint falls back
  // to its ephemeral $HOME/data, which is not durable.
  for (const [server, restoreRc, expected, phases] of [
    ['exit 4', 0, 4, ['01-entrypoint-start', '02-restore-done', '03-app-start', '04-teardown', '04-teardown']],
    ['exit 0', 6, 1, ['01-entrypoint-start', '02-restore-failed', '04-teardown']],
  ]) {
    const sb = sandbox(t, { server, restoreRc, env: { DATA_DIR: path.join(blocker, 'data') } });
    const r = await boot(sb).done;
    assert.equal(r.code, expected, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stdout, /running EPHEMERAL/);
    const lines = fallbacks(r.stdout);
    assert.deepEqual(lines.map((l) => l.rec.phase), phases);
    assert.ok(lines.every((l) => l.why === 'no durable storage'));
    assert.equal(lines[0].rec.durable, false);
    assert.equal(new Set(lines.map((l) => l.rec.boot_id)).size, 1);
    assert.equal(lines.at(-1).rec.exit_code, expected);
    assert.equal(fs.existsSync(path.join(sb.env.HOME, 'data/state/lifecycle')), false, 'nothing written to the ephemeral fallback');
  }
});

test('an unwritable lifecycle directory: writes fail, records go to stdout, the boot and exit code are unchanged', async (t) => {
  const sb = sandbox(t, { server: 'exit 7' });
  put(path.join(sb.data, 'state/lifecycle'), 'a file where the directory should be\n');
  const r = await boot(sb).done;
  assert.equal(r.code, 7, `${r.stdout}\n${r.stderr}`);
  const lines = fallbacks(r.stdout);
  assert.deepEqual(lines.map((l) => l.rec.phase),
    ['01-entrypoint-start', '02-restore-done', '03-app-start', '04-teardown', '04-teardown']);
  assert.ok(lines.every((l) => l.why === 'write failed'), lines.map((l) => l.why).join());
  assert.equal(lines.at(-1).rec.final_checkpoint, 'ok');
  assert.ok(sb.calls().includes('checkpoint-final'));
});

test('a hung durable mount: each write is abandoned at the deadline and the boot goes on', async (t) => {
  // An `mv` that never returns for lifecycle files, as a stuck FUSE write would.
  const sb = sandbox(t, { server: 'exit 0', env: { AM_LIFECYCLE_IO_TIMEOUT: '1' } });
  const realMv = spawnPath('mv');
  put(path.join(sb.root, 'bin/mv'), `#!/bin/sh
for a in "$@"; do case "$a" in */state/lifecycle/*) exec sleep 8 ;; esac; done
exec ${realMv} "$@"
`, 0o755);
  const t0 = Date.now();
  const r = await boot(sb).done;
  assert.equal(r.code, 0, `${r.stdout}\n${r.stderr}`);
  const lines = fallbacks(r.stdout);
  assert.deepEqual(lines.map((l) => l.rec.phase),
    ['01-entrypoint-start', '02-restore-done', '03-app-start', '04-teardown', '04-teardown']);
  assert.ok(lines.every((l) => l.why === 'write timed out after 1s'));
  assert.ok(Date.now() - t0 < 8 * 1000, `five 1 s deadlines, not five stuck writes (${Date.now() - t0} ms)`);
});

function spawnPath(cmd) {
  for (const dir of process.env.PATH.split(':')) {
    const p = path.join(dir, cmd);
    try { fs.accessSync(p, fs.constants.X_OK); return p; } catch {}
  }
  throw new Error(`${cmd} not on PATH`);
}

test('retention: old boots beyond the newest 20 are pruned, the current boot and other names are kept', async (t) => {
  const sb = sandbox(t);
  const past = Array.from({ length: 22 }, (_, i) => `202601${String(i + 1).padStart(2, '0')}T000000Z-${(0xa0 + i).toString(16)}`);
  // Clock skew: boots that sort after this one must not push it out.
  const future = ['20990101T000000Z-f1', '20990102T000000Z-f2', '20990103T000000Z-f3'];
  for (const id of [...past, ...future]) put(path.join(sb.lifecycle, id, '01-entrypoint-start.json'), '{}\n');
  put(path.join(sb.lifecycle, 'notes.txt'), 'not a boot\n');
  fs.mkdirSync(path.join(sb.lifecycle, 'manual-keep'));

  const r = await boot(sb).done;
  assert.equal(r.code, 0, `${r.stdout}\n${r.stderr}`);
  await until(() => sb.boots().length === 20, 10_000, 'the background prune');
  await pause(300);
  const left = sb.boots();
  assert.equal(left.length, 20);
  const current = left.filter((d) => !past.includes(d) && !future.includes(d));
  assert.equal(current.length, 1, 'this boot survives');
  assert.ok(fs.existsSync(path.join(sb.lifecycle, current[0], '04-teardown.json')));
  for (const f of future) assert.ok(left.includes(f));
  assert.deepEqual(past.filter((d) => left.includes(d)), past.slice(6), 'the six oldest are gone');
  assert.ok(fs.existsSync(path.join(sb.lifecycle, 'notes.txt')));
  assert.ok(fs.existsSync(path.join(sb.lifecycle, 'manual-keep')));
});
