// CPU-count hints for quota-limited containers (server/src/resources.js) and
// their place in every session's env (runner.js TERM_ENV).
// Run with: node test/resources.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CPU_HINT_VARS, cpuHints, detectCpus, withCpuHints } from '../src/resources.js';

const all = (n) => Object.fromEntries(CPU_HINT_VARS.map((k) => [k, String(n)]));

test('quota below the visible CPUs: every hint is the usable count', () => {
  assert.deepEqual(cpuHints({ cpus: 8, visible: 64, env: {} }), all(8));
});

test('no quota (usable == visible) or more usable than visible: nothing added', () => {
  assert.deepEqual(cpuHints({ cpus: 64, visible: 64, env: {} }), {});
  assert.deepEqual(cpuHints({ cpus: 10, visible: 8, env: {} }), {});
});

test('a variable already set wins; an empty one is filled', () => {
  const env = { OMP_NUM_THREADS: '2', PYTHON_CPU_COUNT: '' };
  assert.deepEqual(cpuHints({ cpus: 8, visible: 64, env }),
    { PYTEST_XDIST_AUTO_NUM_WORKERS: '8', PYTHON_CPU_COUNT: '8' });
});

test('AM_CPU_HINTS=0|off|false disables, case-insensitive', () => {
  for (const v of ['0', 'off', 'OFF', 'false', ' False ']) {
    assert.deepEqual(cpuHints({ cpus: 8, visible: 64, env: { AM_CPU_HINTS: v } }), {}, v);
  }
});

test('AM_CPU_HINTS=<n> forces n, even without a quota, and still yields to set vars', () => {
  assert.deepEqual(cpuHints({ cpus: 64, visible: 64, env: { AM_CPU_HINTS: '4' } }), all(4));
  assert.deepEqual(cpuHints({ cpus: 8, visible: 64, env: { AM_CPU_HINTS: '16' } }), all(16));
  assert.deepEqual(cpuHints({ cpus: 64, visible: 64, env: { AM_CPU_HINTS: '2147483647' } }), all(2147483647));
  assert.deepEqual(cpuHints({ cpus: 64, visible: 64, env: { AM_CPU_HINTS: '007' } }), all(7));
  assert.deepEqual(cpuHints({ cpus: 8, visible: 64, env: { AM_CPU_HINTS: '4', OMP_NUM_THREADS: '1' } }),
    { PYTEST_XDIST_AUTO_NUM_WORKERS: '4', PYTHON_CPU_COUNT: '4' });
});

test('an invalid, oversized or blank AM_CPU_HINTS falls back to detection', () => {
  for (const v of ['', '  ', 'abc', '-3', '2.5', 'auto', '2147483648', '1000000000000000000000', '9'.repeat(309)]) {
    assert.deepEqual(cpuHints({ cpus: 8, visible: 64, env: { AM_CPU_HINTS: v } }), all(8), JSON.stringify(v));
    assert.deepEqual(cpuHints({ cpus: 64, visible: 64, env: { AM_CPU_HINTS: v } }), {}, JSON.stringify(v));
  }
});

test('withCpuHints keeps the rest of the env and detectCpus reads this machine', () => {
  const env = { PATH: '/bin', OMP_NUM_THREADS: '3' };
  assert.deepEqual(withCpuHints(env, { cpus: 2, visible: 4 }),
    { PATH: '/bin', OMP_NUM_THREADS: '3', PYTEST_XDIST_AUTO_NUM_WORKERS: '2', PYTHON_CPU_COUNT: '2' });
  assert.deepEqual(env, { PATH: '/bin', OMP_NUM_THREADS: '3' }, 'input not mutated');
  const { cpus, visible } = detectCpus();
  assert.ok(cpus >= 1 && visible >= 1);
});

// runner.js reads the CPU counts at import, so each case imports it in a fresh
// process with its own env and prints the hint vars from TERM_ENV.
const here = path.dirname(fileURLToPath(import.meta.url));
function sessionHints(extra) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'am-resources-'));
  const env = { ...process.env, DATA_DIR: path.join(tmp, 'data'), HOME: path.join(tmp, 'home'), ...extra };
  for (const k of CPU_HINT_VARS) if (!(k in extra)) delete env[k];
  const script = `const { TERM_ENV } = await import(${JSON.stringify(path.join(here, '../src/runner.js'))});
    process.stdout.write('\\n' + JSON.stringify(Object.fromEntries(${JSON.stringify(CPU_HINT_VARS)}
      .filter((k) => k in TERM_ENV).map((k) => [k, TERM_ENV[k]]))));
    process.exit(0);`;
  try {
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], { env, encoding: 'utf8' });
    return JSON.parse(out.trim().split('\n').pop());
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

test('runner TERM_ENV (every session env) carries the hints', () => {
  assert.deepEqual(sessionHints({ AM_CPU_HINTS: '3' }), all(3));
  assert.deepEqual(sessionHints({ AM_CPU_HINTS: '3', OMP_NUM_THREADS: '7' }),
    { ...all(3), OMP_NUM_THREADS: '7' });
  assert.deepEqual(sessionHints({ AM_CPU_HINTS: '0' }), {});
  const { cpus, visible } = detectCpus();
  assert.deepEqual(sessionHints({ AM_CPU_HINTS: '' }), cpus < visible ? all(cpus) : {});
});
