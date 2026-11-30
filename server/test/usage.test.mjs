import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'am-usage-'));
const CALLS = path.join(TMP, 'calls.txt');
const BIN = path.join(TMP, 'ccusage');
const LOCAL = path.join(TMP, 'local');
const HERMES = path.join(LOCAL, 'hermes');
const OPENCLAW = path.join(LOCAL, 'openclaw');
const ANTIGRAVITY = path.join(LOCAL, 'antigravity-home', 'antigravity-cli');
fs.mkdirSync(HERMES, { recursive: true });
fs.mkdirSync(OPENCLAW, { recursive: true });
fs.mkdirSync(ANTIGRAVITY, { recursive: true });
fs.writeFileSync(path.join(HERMES, 'state.db'), 'fixture');

const today = new Date().toISOString().slice(0, 10);
const payload = JSON.stringify({
  daily: [{ date: today, totalTokens: 12345, totalCost: 0.4567 }],
  totals: { totalTokens: 12345, totalCost: 0.4567 },
});
fs.writeFileSync(BIN, `#!/bin/sh\nprintf '%s\\t%s\\t' "$HOME" "\${ANTIGRAVITY_DATA_DIR:--}" >> ${JSON.stringify(CALLS)}\nprintf '%s\\t' "$@" >> ${JSON.stringify(CALLS)}\nprintf '\\n' >> ${JSON.stringify(CALLS)}\nprintf '%s' '${payload}'\n`);
fs.chmodSync(BIN, 0o755);
process.env.PATH = TMP;
process.env.AM_LOCAL = LOCAL;
delete process.env.ANTIGRAVITY_LIVE;
delete process.env.ANTIGRAVITY_DATA_DIR;
process.env.OPENCLAW_STATE_DIR = OPENCLAW;
process.env.PI_CODING_AGENT_DIR = path.join(LOCAL, 'pi');
// Own the HOME the shim decides against, so the decision is about the fixtures
// and not about whatever ~/.hermes the machine running the test happens to have.
const HOME_BLIND = path.join(TMP, 'home-blind');
fs.mkdirSync(HOME_BLIND, { recursive: true });
process.env.HOME = HOME_BLIND;

const { buildUsage } = await import('../src/usage.js');
const { createValidator } = await import('../src/api-validation.js');

let pass = 0;
let fail = 0;
const check = (name, ok, detail = '') => {
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
  ok ? pass++ : fail++;
};

try {
  const antigravityRes = await buildUsage(false, 'antigravity');
  const antigravity = antigravityRes.providers.antigravity;
  const opencode = (await buildUsage(false, 'opencode')).providers.opencode;
  const hermes = (await buildUsage(false, 'hermes')).providers.hermes;
  const openclaw = (await buildUsage(false, 'openclaw')).providers.openclaw;
  const pi = (await buildUsage(false, 'pi')).providers.pi;
  const calls = fs.readFileSync(CALLS, 'utf8').trim().split('\n').map((line) => line.split('\t').filter(Boolean));
  const call = (provider) => calls.find((row) => row[2] === provider) || [];
  const antigravityCall = call('antigravity');
  const opencodeCall = call('opencode');
  const hermesCall = call('hermes');
  const openclawCall = call('openclaw');
  const piCall = call('pi');
  check('pi receives its explicit agent directory', piCall[piCall.indexOf('--pi-agent-dir') + 1] === process.env.PI_CODING_AGENT_DIR);

  check('Antigravity uses its ccusage provider command', antigravityCall[3] === 'daily');
  check('Antigravity single-provider query returns only antigravity',
    Object.keys(antigravityRes.providers).join(',') === 'antigravity');
  check('Antigravity falls back to ANTIGRAVITY_DATA_DIR when ~/.gemini/antigravity-cli is absent',
    antigravityCall[1] === ANTIGRAVITY, antigravityCall[1]);
  check('OpenCode uses its ccusage provider command', opencodeCall[3] === 'daily');
  check('Hermes uses its ccusage provider command', hermesCall[3] === 'daily');
  check('OpenClaw uses its ccusage provider command', openclawCall[3] === 'daily');
  check('the bounded/offline scan flags are retained for every provider',
    [antigravityCall, opencodeCall, hermesCall, openclawCall].every((args) => args.includes('--offline') && args.includes('--single-thread') && args.includes('--since')));

  check('Hermes receives a HOME shim for its local SQLite state',
    hermesCall[0] !== process.env.HOME
      && fs.realpathSync(path.join(hermesCall[0], '.hermes')) === fs.realpathSync(HERMES), hermesCall[0]);
  const clawPath = openclawCall.indexOf('--open-claw-path');
  check('OpenClaw receives its explicit local state path', clawPath >= 0 && openclawCall[clawPath + 1] === OPENCLAW);

  for (const [name, got] of [['Antigravity', antigravity], ['OpenCode', opencode], ['Hermes', hermes], ['OpenClaw', openclaw], ['pi', pi]]) {
    check(`${name} exposes today/week tokens`, got.tokensToday === 12345 && got.tokensWeek === 12345);
    check(`${name} exposes today/week estimated cost`, got.costToday === 0.4567 && got.costWeek === 0.4567);
    check(`${name} does not invent a subscription quota`, got.quota === null);
  }

  const debugRes = await buildUsage(true, 'antigravity');
  check('debug info includes raw antigravity usage',
    debugRes._debug?.raw?.antigravity?.tokensWeek === 12345 && debugRes._debug?.raw?.antigravity?.costWeek === 0.4567);

  const validate = createValidator({ cliExists: () => true, sessionExists: () => true, groupExists: () => true });
  const runValidate = (query) => {
    try {
      validate({ method: 'GET', query, params: {}, body: {} }, '/api/usage');
      return null;
    } catch (e) {
      return e;
    }
  };
  check('/api/usage validator accepts provider=antigravity', runValidate({ provider: 'antigravity' }) === null);
  check('/api/usage validator rejects unknown provider', runValidate({ provider: 'unknown' })?.statusCode === 400);

  // The deployment's actual layout: entrypoint.sh points $HOME/.hermes and
  // $HOME/.gemini/antigravity-cli at the live local directories, so ccusage's
  // own discovery already works and the fallbacks must stand down rather than
  // overriding HOME / ANTIGRAVITY_DATA_DIR. Fresh module instance because
  // usage.js caches each provider's answer for 5 minutes.
  const HOME_LINKED = path.join(TMP, 'home-linked');
  fs.mkdirSync(path.join(HOME_LINKED, '.gemini'), { recursive: true });
  fs.symlinkSync(HERMES, path.join(HOME_LINKED, '.hermes'), 'dir');
  fs.symlinkSync(ANTIGRAVITY, path.join(HOME_LINKED, '.gemini', 'antigravity-cli'), 'dir');
  process.env.HOME = HOME_LINKED;
  const { buildUsage: buildUsageLinked } = await import('../src/usage.js?home=linked');
  await buildUsageLinked(false, 'hermes');
  await buildUsageLinked(false, 'antigravity');
  const linkedRows = fs.readFileSync(CALLS, 'utf8').trim().split('\n').map((line) => line.split('\t').filter(Boolean));
  const linkedCall = linkedRows.filter((row) => row[2] === 'hermes').pop() || [];
  const linkedAgyCall = linkedRows.filter((row) => row[2] === 'antigravity').pop() || [];
  check('Hermes keeps the normal HOME when ccusage can already find its state', linkedCall[0] === HOME_LINKED, linkedCall[0]);
  check('Antigravity leaves ANTIGRAVITY_DATA_DIR unset when ~/.gemini/antigravity-cli exists',
    linkedAgyCall[0] === HOME_LINKED && linkedAgyCall[1] === '-', linkedAgyCall[1]);
} finally {
  fs.rmSync(TMP, { recursive: true, force: true });
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
