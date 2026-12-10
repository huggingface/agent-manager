// CPU-count hints for session environments.
//
// A container limited by a CFS quota (HF Spaces, Docker `--cpus`, a Kubernetes
// CPU limit) still shows every host CPU to `os.cpus()`, `/proc/cpuinfo` and
// `sched_getaffinity`. Tools that size worker pools from those, such as
// `pytest -n auto` (pytest-xdist) or Python < 3.13's `os.cpu_count()`, then
// start one worker per host CPU, which can run the container out of memory.
// `os.availableParallelism()` reads the quota, so when it is below the visible
// count the session env gets the variables those tools honour. Where both
// agree (bare metal, macOS, an unlimited container) nothing is added.
//
// AM_CPU_HINTS=0|off|false turns this off; AM_CPU_HINTS=<n> forces <n>.
// A variable already set to a non-empty value is never overridden.
import os from 'node:os';

export const CPU_HINT_VARS = ['PYTEST_XDIST_AUTO_NUM_WORKERS', 'PYTHON_CPU_COUNT', 'OMP_NUM_THREADS'];

const OFF = new Set(['0', 'off', 'false']);

export function detectCpus() {
  return { cpus: os.availableParallelism(), visible: os.cpus().length };
}

// Pure: the variables to add to `env`, given the usable and visible CPU counts.
export function cpuHints({ cpus, visible, env = {} }) {
  const raw = String(env.AM_CPU_HINTS ?? '').trim().toLowerCase();
  if (OFF.has(raw)) return {};
  let target = null;
  if (/^\d+$/.test(raw) && Number(raw) > 0) target = Number(raw);
  else if (Number.isInteger(cpus) && cpus > 0 && cpus < visible) target = cpus;
  if (target == null) return {};
  const hints = {};
  for (const name of CPU_HINT_VARS) {
    if (env[name] == null || env[name] === '') hints[name] = String(target);
  }
  return hints;
}

// `env` with the hints applied, using this machine's CPU counts by default.
export function withCpuHints(env, counts = detectCpus()) {
  return { ...env, ...cpuHints({ ...counts, env }) };
}
