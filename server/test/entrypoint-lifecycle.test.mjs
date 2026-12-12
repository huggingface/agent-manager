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
import { execFileSync, spawn, spawnSync } from 'node:child_process';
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
    // A loaded test machine must not turn a local write into a "timed out" fallback.
    AM_LIFECYCLE_IO_TIMEOUT: '10',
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

test('boot configures Hub Git credentials and copies the helper to OpenClaw', async (t) => {
  const envToken = 'hf_' + 'A'.repeat(34);
  const fileToken = 'hf_' + 'B'.repeat(34);
  const pathToken = 'hf_' + 'C'.repeat(34);
  const sb = sandbox(t, { env: { HF_TOKEN: envToken } });
  const home = path.join(sb.env.AM_LOCAL, 'home');
  const openClawHome = path.join(sb.env.AM_LOCAL, 'oc-home');
  const hfHome = path.join(sb.data, 'cache/huggingface');
  const tokenPath = path.join(sb.root, 'override-token');
  const defaultTokenPath = path.join(home, '.cache/huggingface/token');
  const credentialStore = path.join(home, '.git-credentials');
  const config = path.join(home, '.gitconfig');
  const key = 'credential.https://huggingface.co.helper';
  const options = {
    cwd: sb.root,
    env: { ...sb.env, HOME: home, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' },
    encoding: 'utf8',
  };
  const git = (args, overrides = {}) => execFileSync('git', args, { ...options, ...overrides });
  fs.mkdirSync(home, { recursive: true });
  for (const [url, helper] of [
    ['https://github.com', '!gh auth git-credential'],
    ['https://example.com', 'cache'],
  ]) {
    git(['config', '--global', '--add', `credential.${url}.helper`, helper]);
  }
  const tokenFile = ` \t${fileToken} `;
  const overrideFile = ` ${pathToken} \r\n`;
  const staleCredential = 'https://hf_user:stale-synthetic-password@huggingface.co\n';
  put(path.join(hfHome, 'token'), tokenFile, 0o600);
  put(tokenPath, overrideFile, 0o600);
  assert.equal((await boot(sb).done).code, 0);

  // Git appends this generic helper after the Hub section on an existing home.
  git(['config', '--global', '--add', 'credential.helper', 'store']);
  put(credentialStore, staleCredential, 0o600);
  const section = '[credential "https://huggingface.co"]';
  const beforeReboot = fs.readFileSync(config, 'utf8');
  assert.ok(beforeReboot.indexOf(section) < beforeReboot.lastIndexOf('helper = store'));
  assert.equal((await boot(sb).done).code, 0);
  const configured = fs.readFileSync(config, 'utf8');
  assert.ok(configured.lastIndexOf('helper = store') < configured.indexOf(section));
  assert.equal((await boot(sb).done).code, 0);
  assert.equal(fs.readFileSync(config, 'utf8'), configured, 'repeated boots are idempotent');
  assert.equal(fs.readFileSync(path.join(openClawHome, '.gitconfig'), 'utf8'), configured);
  for (const token of [envToken, fileToken, pathToken]) assert.ok(!configured.includes(token));
  assert.equal(git(['config', '--global', '--get-all', 'credential.helper']), 'store\n');
  assert.equal(git(['config', '--global', '--get-all', 'credential.https://github.com.helper']), '!gh auth git-credential\n');
  assert.equal(git(['config', '--global', '--get-all', 'credential.https://example.com.helper']), 'cache\n');
  const helpers = git(['config', '--global', '--null', '--get-all', key]).split('\0');
  const [, helper] = helpers;
  assert.match(helper, /^!/);
  assert.doesNotMatch(helper, /[\r\n]/);
  assert.deepEqual(helpers, ['', helper, '']);

  const input = 'protocol=https\nhost=huggingface.co\n\n';
  const fill = (env) => git(['credential', 'fill'], { env: { ...options.env, ...env }, input });
  const credential = (token) => `protocol=https\nhost=huggingface.co\nusername=hf_user\npassword=${token}\n`;
  const aliases = { HUGGING_FACE_HUB_TOKEN: fileToken, HF_API_TOKEN: pathToken, HF_HOME: hfHome };
  assert.equal(fill({ ...aliases, HF_TOKEN: ` \t${envToken}\r\n` }), credential(envToken));
  assert.equal(fill({ ...aliases, HF_TOKEN: ' \t\r\n' }), credential(fileToken));
  assert.equal(fill({ ...aliases, HF_TOKEN: '', HUGGING_FACE_HUB_TOKEN: ' ' }), credential(pathToken));
  assert.equal(fill({ HF_TOKEN: '', HF_HOME: hfHome, HF_TOKEN_PATH: tokenPath }), credential(pathToken));
  assert.equal(fill({ HF_TOKEN: ' \t', HF_HOME: hfHome, HOME: openClawHome }), credential(fileToken));

  const emptyHome = path.join(sb.root, 'empty-hf-home');
  for (const contents of [null, ' \t\r\n']) {
    if (contents !== null) put(path.join(emptyHome, 'token'), contents, 0o600);
    const empty = spawnSync('git', ['credential', 'fill'], {
      ...options, input, env: { ...options.env, HF_TOKEN: '', HF_HOME: emptyHome },
    });
    assert.equal(empty.status, 128);
    assert.equal(empty.stdout, '');
    assert.match(empty.stderr, /terminal prompts disabled/);
  }

  put(defaultTokenPath, fileToken + '\n', 0o600);
  assert.equal(fill({ HF_TOKEN: '' }), credential(fileToken));
  for (const operation of ['approve', 'reject']) {
    assert.equal(git(['credential', operation], { input: credential(envToken) + '\n' }), '');
    assert.equal(fs.readFileSync(credentialStore, 'utf8'), staleCredential);
    assert.equal(fs.readFileSync(path.join(hfHome, 'token'), 'utf8'), tokenFile);
    assert.equal(fs.readFileSync(tokenPath, 'utf8'), overrideFile);
    assert.equal(fs.readFileSync(defaultTokenPath, 'utf8'), fileToken + '\n');
  }
});

test('boot preserves a user-configured Hub Git helper in global Git config', async (t) => {
  const custom = '[credential "https://huggingface.co"]\n\thelper = cache\n';
  for (const [initial, extraConfig] of [
    [custom, null],
    ['[include]\n\tpath = hub.gitconfig\n', 'hub.gitconfig'],
    ['[user]\n\tname = Sandbox\n', '.config/git/config'],
  ]) {
    const sb = sandbox(t);
    const home = path.join(sb.env.AM_LOCAL, 'home');
    const config = path.join(home, '.gitconfig');
    put(config, initial);
    if (extraConfig) put(path.join(home, extraConfig), custom);
    assert.equal((await boot(sb).done).code, 0);
    assert.equal(fs.readFileSync(config, 'utf8'), initial);
    assert.equal(fs.readFileSync(path.join(sb.env.AM_LOCAL, 'oc-home/.gitconfig'), 'utf8'), initial);
  }
});

test('boot appends the managed helper after other Hub credential settings', async (t) => {
  const sb = sandbox(t);
  const config = path.join(sb.env.AM_LOCAL, 'home/.gitconfig');
  const initial = '[credential "https://huggingface.co"]\n\tusername = hf_user\n[credential]\n\thelper = store';
  put(config, initial);
  assert.equal((await boot(sb).done).code, 0);
  const configured = fs.readFileSync(config, 'utf8');
  assert.ok(configured.startsWith(initial + '\n[credential "https://huggingface.co"]\n'));
  assert.equal((await boot(sb).done).code, 0);
  assert.equal(fs.readFileSync(config, 'utf8'), configured);
});

test('boot continues when the Git config is locked', async (t) => {
  const sb = sandbox(t);
  const config = path.join(sb.env.AM_LOCAL, 'home/.gitconfig');
  const initial = '[credential "https://github.com"]\n\thelper = cache\n';
  put(config, initial);
  put(config + '.lock', '');
  const result = await boot(sb).done;
  assert.equal(result.code, 0, `${result.stdout}\n${result.stderr}`);
  assert.ok(fs.existsSync(sb.started));
  assert.equal(fs.readFileSync(config, 'utf8'), initial);
  assert.equal(fs.readFileSync(path.join(sb.env.AM_LOCAL, 'oc-home/.gitconfig'), 'utf8'), initial);
});

test('boot leaves the original Git config in place when adding the helper fails', async (t) => {
  const sb = sandbox(t);
  const home = path.join(sb.env.AM_LOCAL, 'home');
  const config = path.join(home, '.gitconfig');
  const initial = '[credential]\n\thelper = store\n';
  const failed = path.join(sb.root, 'git-config-add-failed');
  put(config, initial);
  put(path.join(sb.root, 'bin/git'), `#!/bin/sh
case "$4:$6" in --add:!*) : > "${failed}"; exit 1 ;; esac
exec "${spawnPath('git')}" "$@"
`, 0o755);
  assert.equal((await boot(sb).done).code, 0);
  assert.ok(fs.existsSync(sb.started));
  assert.ok(fs.existsSync(failed));
  assert.equal(fs.readFileSync(config, 'utf8'), initial);
  assert.deepEqual(fs.readdirSync(home).filter((name) => name.startsWith('.gitconfig')), ['.gitconfig']);
});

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
for a in "$@"; do case "$a" in */state/lifecycle/*) exec sleep 30 ;; esac; done
exec ${realMv} "$@"
`, 0o755);
  const t0 = Date.now();
  const r = await boot(sb).done;
  assert.equal(r.code, 0, `${r.stdout}\n${r.stderr}`);
  const lines = fallbacks(r.stdout);
  assert.deepEqual(lines.map((l) => l.rec.phase),
    ['01-entrypoint-start', '02-restore-done', '03-app-start', '04-teardown', '04-teardown']);
  assert.ok(lines.every((l) => l.why === 'write timed out after 1s'));
  // Five 1 s deadlines plus the boot; five stuck writes would take 150 s.
  assert.ok(Date.now() - t0 < 30 * 1000, `writes were waited for (${Date.now() - t0} ms)`);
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

test('retention never follows a symlink: linked state/, linked lifecycle/ and linked boot entries survive', async (t) => {
  const ids = Array.from({ length: 25 }, (_, i) => `202602${String(i + 1).padStart(2, '0')}T000000Z-${(0xb0 + i).toString(16)}`);
  const outside = (sb) => {
    const dir = path.join(sb.root, 'unrelated');
    for (const id of ids) put(path.join(dir, id, 'precious.txt'), 'keep me\n');
    return dir;
  };
  const allThere = (dir) => ids.every((id) => fs.existsSync(path.join(dir, id, 'precious.txt')));

  // $DATA_DIR/state/lifecycle is a link to a tree that is not the ledger.
  const a = sandbox(t);
  const targetA = outside(a);
  fs.mkdirSync(path.join(a.data, 'state'), { recursive: true });
  fs.symlinkSync(targetA, a.lifecycle);
  // $DATA_DIR/state itself is a link.
  const b = sandbox(t);
  const targetB = path.join(b.root, 'state-elsewhere');
  for (const id of ids) put(path.join(targetB, 'lifecycle', id, 'precious.txt'), 'keep me\n');
  fs.mkdirSync(b.data, { recursive: true });
  fs.symlinkSync(targetB, path.join(b.data, 'state'));
  for (const sb of [a, b]) {
    const r = await boot(sb).done;
    assert.equal(r.code, 0, `${r.stdout}\n${r.stderr}`);
  }
  await pause(1500); // longer than a prune of 25 local directories takes
  assert.ok(allThere(targetA), 'nothing under a linked lifecycle/ was pruned');
  assert.ok(allThere(path.join(targetB, 'lifecycle')), 'nothing under a linked state/ was pruned');

  // A real ledger whose three oldest boot entries are links: the links and
  // their targets stay, the real directories are pruned as usual.
  const c = sandbox(t);
  const targetC = outside(c);
  ids.forEach((id, i) => {
    if (i < 3) {
      fs.mkdirSync(c.lifecycle, { recursive: true });
      fs.symlinkSync(path.join(targetC, id), path.join(c.lifecycle, id));
    } else put(path.join(c.lifecycle, id, '01-entrypoint-start.json'), '{}\n');
  });
  const r = await boot(c).done;
  assert.equal(r.code, 0, `${r.stdout}\n${r.stderr}`);
  // 25 old + this boot; the six oldest are candidates: 3 links kept, 3 dirs removed.
  await until(() => c.boots().length === 23, 10_000, 'the background prune');
  await pause(300);
  assert.equal(c.boots().length, 23);
  for (const id of ids.slice(0, 3)) assert.ok(fs.lstatSync(path.join(c.lifecycle, id)).isSymbolicLink(), id);
  for (const id of ids.slice(3, 6)) assert.equal(fs.existsSync(path.join(c.lifecycle, id)), false, id);
  assert.ok(allThere(targetC), 'link targets untouched');
});

test('AM_LIFECYCLE_IO_TIMEOUT / AM_LIFECYCLE_KEEP: leading zeros and oversized values never abort the boot', async (t) => {
  for (const [timeout, keep, kept] of [
    ['08', '08', 8], // decimal 8, not invalid octal
    ['00', '00', 20], // zero falls back to the defaults
    ['99999999999999999999999', '99999999999999999999999', 20], // overflow falls back
  ]) {
    const sb = sandbox(t, { env: { AM_LIFECYCLE_IO_TIMEOUT: timeout, AM_LIFECYCLE_KEEP: keep } });
    for (let i = 0; i < 24; i++) put(path.join(sb.lifecycle, `202603${String(i + 1).padStart(2, '0')}T000000Z-c${i}`, 'x'), '');
    const r = await boot(sb).done;
    assert.equal(r.code, 0, `${timeout}/${keep}: ${r.stdout}\n${r.stderr}`);
    assert.doesNotMatch(r.stderr, /Illegal number|arithmetic|syntax error/);
    // Every phase is recorded: as a file, or (past the 2 s default deadline on
    // a loaded machine) as a stdout fallback line.
    const current = sb.boots().find((d) => !d.startsWith('202603'));
    const written = new Set(fs.readdirSync(path.join(sb.lifecycle, current)).map((f) => f.replace(/\.json$/, '')));
    for (const l of fallbacks(r.stdout)) written.add(l.rec.phase);
    assert.deepEqual([...written].sort(), ['01-entrypoint-start', '02-restore-done', '03-app-start', '04-teardown']);
    await until(() => sb.boots().length === kept, 10_000, `prune to ${kept} with KEEP=${keep}`);
  }
});

test('backslashes in metadata survive the stdout fallback and the durable file as valid JSON', async (t) => {
  const meta = { COMMIT_SHA: 'a\\q', SPACE_ID: 'a\\b"c' };
  // Durable: the file itself.
  const ok = sandbox(t, { env: meta });
  assert.equal((await boot(ok).done).code, 0);
  for (const rec of Object.values(onlyBoot(ok).rec)) {
    assert.equal(rec.commit_sha, 'a\\q');
    assert.equal(rec.space_id, 'a\\b"c');
  }
  // Fallback: the stdout line under /bin/sh, whose echo would rewrite `\q`/`\b`.
  const sb = sandbox(t, { env: meta });
  put(path.join(sb.data, 'state/lifecycle'), 'a file where the directory should be\n');
  const r = await boot(sb).done;
  assert.equal(r.code, 0, `${r.stdout}\n${r.stderr}`);
  const lines = fallbacks(r.stdout);
  assert.equal(lines.length, 5);
  for (const { rec } of lines) {
    assert.equal(rec.commit_sha, 'a\\q');
    assert.equal(rec.space_id, 'a\\b"c');
  }
});
