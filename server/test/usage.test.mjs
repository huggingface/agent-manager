import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'am-usage-'));
const CALLS = path.join(TMP, 'calls.txt');
const BIN = path.join(TMP, 'ccusage');
const AGY = path.join(TMP, 'agy');
const AGY_CALLS = path.join(TMP, 'agy-calls.txt');
const LOCAL = path.join(TMP, 'local');
const HERMES = path.join(LOCAL, 'hermes');
const OPENCLAW = path.join(LOCAL, 'openclaw');
fs.mkdirSync(HERMES, { recursive: true });
fs.mkdirSync(OPENCLAW, { recursive: true });
fs.writeFileSync(path.join(HERMES, 'state.db'), 'fixture');

const today = new Date().toISOString().slice(0, 10);
const payload = JSON.stringify({
  daily: [{ date: today, totalTokens: 12345, totalCost: 0.4567 }],
  totals: { totalTokens: 12345, totalCost: 0.4567 },
});
const yesterday = new Date(Date.now() - 864e5).toISOString().slice(0, 10);
const pricedModel = 'fixture-model';
const pricedToday = { inputTokens: 1000, cacheReadTokens: 11000, cacheCreationTokens: 45, outputTokens: 300 };
const pricedYesterday = { inputTokens: 200, cacheReadTokens: 1700, outputTokens: 100 };
const pricedPayload = JSON.stringify({
  daily: [
    {
      date: today, ...pricedToday, totalTokens: 12345, totalCost: 0.375,
      modelBreakdowns: [{ modelName: pricedModel, ...pricedToday, cost: 0.375 }],
    },
    {
      date: yesterday, ...pricedYesterday, totalTokens: 2000, totalCost: 0.125,
      modelBreakdowns: [{ modelName: pricedModel, ...pricedYesterday, cost: 0.125 }],
    },
  ],
  totals: { totalTokens: 14345, totalCost: 0.5 },
});
const lastWeek = new Date(Date.now() - 7 * 864e5).toISOString().slice(0, 10);
const codexToday = { inputTokens: 100, cacheReadTokens: 900, outputTokens: 50, reasoningOutputTokens: 10, totalTokens: 1050 };
const codexYesterday = { inputTokens: 300, cachedInputTokens: 240, outputTokens: 20, totalTokens: 320 };
const codexPayload = JSON.stringify({
  daily: [
    { date: today, costUSD: 0.25, ...codexToday, models: { 'gpt-6.1-sol': codexToday } },
    { date: yesterday, costUSD: 0.125, ...codexYesterday, models: { 'gpt-6.1-sol': codexYesterday } },
    { date: lastWeek, costUSD: 0.5, inputTokens: 8, totalTokens: 8, models: { 'gpt-5': { inputTokens: 8 } } },
  ],
  totals: { totalTokens: 1378, costUSD: 0.875 },
});
const agyPayload = JSON.stringify({
  daily: [{
    date: today, totalTokens: 12345, totalCost: 0.4567,
    inputTokens: 870, outputTokens: 2375, cacheReadTokens: 9000, cacheCreationTokens: 100, cacheCreation1hTokens: 40,
    modelBreakdowns: [
      { modelName: 'claude-sonnet-4-6', inputTokens: 700, outputTokens: 2000, cacheReadTokens: 9000, cacheCreationTokens: 100, cacheCreation1hTokens: 40, cost: 0.4567 },
      { modelName: 'model_placeholder_m427', inputTokens: 170, outputTokens: 375, cost: 0, missingPricing: true },
    ],
  }],
  totals: { totalTokens: 12345, totalCost: 0.4567, unpricedModels: ['model_placeholder_m427', 'model_placeholder_m467'] },
});
fs.writeFileSync(
  BIN,
  `#!/bin/sh\nprintf '%s\\t' "$HOME" >> ${JSON.stringify(CALLS)}\nprintf '%s\\t' "$@" >> ${JSON.stringify(CALLS)}\nprintf '\\n' >> ${JSON.stringify(CALLS)}\nif [ "$1" = "antigravity" ]; then\n  printf '%s' '${agyPayload}'\nelif [ "$1" = "codex" ]; then\n  printf '%s' '${codexPayload}'\nelif [ "$AM_USAGE_TEST_TOTALS_ONLY" = "1" ]; then\n  printf '%s' '${payload}'\nelse\n  printf '%s' '${pricedPayload}'\nfi\n`,
);
fs.chmodSync(BIN, 0o755);
const weeklyReset = '2026-12-03T00:00:00Z';
const shortReset = '2026-11-27T20:00:00Z';
const quotaPayload = JSON.stringify({
  status: 'SUCCESS',
  command: {
    name: 'usage',
    data: {
      groups: [{
        name: 'Gemini Models',
        description: 'description from agy',
        buckets: [
          { id: 'gemini-weekly', name: 'Weekly Limit Remaining', remaining_fraction: 0.9975, reset_time: weeklyReset, ignored: 'unused' },
          { id: 'gemini-5h', name: 'Five Hour Limit Remaining', remaining_fraction: 0.625, reset_time: shortReset },
          { id: 'claude', name: 'Claude', remaining_fraction: 0, reset_time: 'unavailable' },
          { id: 'invalid', name: 'Invalid', remaining_fraction: 1.5 },
        ],
      }, { name: 'Empty', buckets: [] }],
    },
  },
});
fs.writeFileSync(
  AGY,
  `#!/bin/sh\nprintf '%s\n' "$*" >> ${JSON.stringify(AGY_CALLS)}\nprintf '%s' "$AM_USAGE_TEST_AGY_REPORT"\n`,
  { mode: 0o755 },
);
process.env.AM_USAGE_TEST_AGY_REPORT = quotaPayload;
delete process.env.GEMINI_API_KEY;
process.env.PATH = TMP;
process.env.AM_LOCAL = LOCAL;
process.env.OPENCLAW_STATE_DIR = OPENCLAW;
process.env.PI_CODING_AGENT_DIR = path.join(LOCAL, 'pi');
// Pin Claude/Codex state dirs to scratch paths so debugInfo() never walks the
// caller's real transcripts when this suite runs outside env -i.
process.env.CLAUDE_CONFIG_DIR = path.join(TMP, 'claude');
process.env.CODEX_HOME = path.join(TMP, 'codex');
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
  const allRes = await buildUsage(false);
  const calls = fs.readFileSync(CALLS, 'utf8').trim().split('\n').map((line) => line.split('\t').filter(Boolean));
  const call = (provider) => calls.find((row) => row[1] === provider) || [];
  const antigravityCall = call('antigravity');
  const opencodeCall = call('opencode');
  const hermesCall = call('hermes');
  const openclawCall = call('openclaw');
  const piCall = call('pi');
  check('pi receives its explicit agent directory', piCall[piCall.indexOf('--pi-agent-dir') + 1] === process.env.PI_CODING_AGENT_DIR);

  check('Antigravity uses its ccusage provider command', antigravityCall[2] === 'daily');
  check('Antigravity single-provider query returns only antigravity',
    Object.keys(antigravityRes.providers).join(',') === 'antigravity');
  check('unfiltered buildUsage includes antigravity alongside other providers',
    allRes.providers.antigravity?.tokensToday === 12345 && allRes.providers.antigravity?.quota?.groups.length === 1);
  check('OpenCode uses its ccusage provider command', opencodeCall[2] === 'daily');
  check('Hermes uses its ccusage provider command', hermesCall[2] === 'daily');
  check('OpenClaw uses its ccusage provider command', openclawCall[2] === 'daily');
  check('the offline/window scan flags are retained for every provider',
    [antigravityCall, opencodeCall, hermesCall, openclawCall].every((args) => args.includes('--offline') && args.includes('--single-thread') && args.includes('--since')));

  check('Hermes receives a HOME shim for its local SQLite state',
    hermesCall[0] !== process.env.HOME
      && fs.realpathSync(path.join(hermesCall[0], '.hermes')) === fs.realpathSync(HERMES), hermesCall[0]);
  const clawPath = openclawCall.indexOf('--open-claw-path');
  check('OpenClaw receives its explicit local state path', clawPath >= 0 && openclawCall[clawPath + 1] === OPENCLAW);

  check('Antigravity exposes today/week totals alongside subscription quota',
    antigravity.tokensToday === 12345 && antigravity.tokensWeek === 12345 &&
    antigravity.costToday === 0.4567 && antigravity.costWeek === 0.4567);
  check('Antigravity reuses one quota query across usage reads',
    fs.readFileSync(AGY_CALLS, 'utf8').trim() === 'usage --json');
  check('Antigravity exposes safe quota fields, reset time, and exhausted buckets',
    JSON.stringify(antigravity.quota.groups) === JSON.stringify([{
      name: 'Gemini Models',
      buckets: [
        { id: 'gemini-weekly', name: 'Weekly Limit Remaining', remainingFraction: 0.9975, resetsAt: Date.parse(weeklyReset) / 1000 },
        { id: 'gemini-5h', name: 'Five Hour Limit Remaining', remainingFraction: 0.625, resetsAt: Date.parse(shortReset) / 1000 },
        { id: 'claude', name: 'Claude', remainingFraction: 0 },
      ],
    }]));
  // A fresh cache ensures the keyed server actually queries the CLI.
  process.env.GEMINI_API_KEY = 'test-key';
  const { buildUsage: buildKeyed } = await import('../src/usage.js?agy-key');
  const keyed = (await buildKeyed(false, 'antigravity')).providers.antigravity;
  check('A server API key does not hide signed-in account quota or change local estimates',
    fs.readFileSync(AGY_CALLS, 'utf8').trim() === 'usage --json\nusage --json' &&
    JSON.stringify(keyed.quota?.groups) === JSON.stringify(antigravity.quota.groups) &&
    keyed.tokensWeek === antigravity.tokensWeek && keyed.costWeek === antigravity.costWeek);

  for (const [scenario, report] of [
    ['malformed', '{'],
    ['unsuccessful', quotaPayload.replace('SUCCESS', 'ERROR')],
    ['wrong command', quotaPayload.replace('usage', 'other')],
    ['empty', JSON.stringify({ status: 'SUCCESS', command: { name: 'usage', data: { groups: [] } } })],
    ['unsupported', null],
  ]) {
    if (report === null) fs.writeFileSync(AGY, '#!/bin/sh\nexit 1\n');
    else process.env.AM_USAGE_TEST_AGY_REPORT = report;
    const { buildUsage: buildFresh } = await import(`../src/usage.js?agy=${scenario}`);
    const unavailable = (await buildFresh(false, 'antigravity')).providers.antigravity;
    check(`Antigravity ${scenario} report preserves log-based usage and cost`,
      unavailable.quota === null && unavailable.tokensWeek === 12345 && unavailable.costWeek === 0.4567);
  }
  delete process.env.GEMINI_API_KEY;
  delete process.env.AM_USAGE_TEST_AGY_REPORT;

  for (const [name, got] of [
    ['Claude Code', allRes.providers.claude], ['OpenCode', opencode],
    ['Hermes', hermes], ['OpenClaw', openclaw], ['pi', pi],
  ]) {
    check(`${name} exposes today/week tokens and costs`,
      got.tokensToday === 12345 && got.tokensWeek === 14345 && got.costToday === 0.375 && got.costWeek === 0.5);
    check(`${name} sums model costs and cache reads for the selected period`,
      got.breakdownToday.models[0].costUSD === 0.375 &&
      got.breakdownWeek.models.length === 1 && got.breakdownWeek.models[0].name === pricedModel &&
      got.breakdownWeek.models[0].costUSD === 0.5 && got.breakdownWeek.models[0].cacheReadTokens === 12700);
  }
  check('providers without subscription quota report it as unavailable',
    [opencode, hermes, openclaw, pi].every((provider) => provider.quota === null));
  const codex = allRes.providers.codex;
  const month = (await buildUsage(false, 'codex', 30)).providers.codex;
  const monthArgs = fs.readFileSync(CALLS, 'utf8').trim().split('\n').at(-1).split('\t');
  const monthStart = new Date(Date.now() - 29 * 864e5).toISOString().slice(0, 10).replace(/-/g, '');
  check('30-day history uses a separate scan and the 30-day cutoff',
    monthArgs[1] === 'codex' && monthArgs[monthArgs.indexOf('--since') + 1] === monthStart);
  check('Daily history normalizes dated cost and keeps weekly cards independent of range',
    JSON.stringify(codex.daily) === JSON.stringify([
      { date: yesterday, tokens: 320, costUSD: 0.125 },
      { date: today, tokens: 1050, costUSD: 0.25 },
    ]) && month.daily[0].date === lastWeek && month.daily[0].costUSD === 0.5 &&
    month.costWeek === codex.costWeek && month.tokensWeek === codex.tokensWeek);
  check('Codex uses costUSD for today, week and report total',
    codex.costToday === 0.25 && codex.costWeek === 0.375 && codex.totalCost === 0.875);
  check('Codex limits the token breakdown to the shown period',
    codex.tokensToday === 1050 && codex.tokensWeek === 1370 && codex.breakdownToday.cacheReadTokens === 900 &&
    codex.breakdownWeek.inputTokens === 160 && codex.breakdownWeek.cacheReadTokens === 1140 &&
    codex.breakdownWeek.outputTokens === 70 && codex.breakdownWeek.reasoningOutputTokens === 10);
  check('Codex aggregates the legacy and current model maps without inventing per-model prices',
    codex.breakdownWeek.models.length === 1 &&
    codex.breakdownWeek.models[0].name === 'gpt-6.1-sol' &&
    codex.breakdownWeek.models[0].cacheReadTokens === 1140 &&
    codex.breakdownWeek.models[0].costUSD === undefined);
  check('Antigravity reports model costs, cache writes, and missing pricing',
    antigravity.breakdownWeek.cacheCreation1hTokens === 40 &&
    antigravity.breakdownWeek.models[0].costUSD === 0.4567 &&
    antigravity.breakdownWeek.models[0].cacheCreationTokens === 100 &&
    antigravity.breakdownWeek.models[1].costUSD === 0 &&
    antigravity.breakdownWeek.models[1].missingPricing === true);
  process.env.AM_USAGE_TEST_TOTALS_ONLY = '1';
  const { buildUsage: buildTotalsOnly } = await import('../src/usage.js?totals-only');
  const totalsOnly = (await buildTotalsOnly(false, 'opencode')).providers.opencode;
  delete process.env.AM_USAGE_TEST_TOTALS_ONLY;
  check('a provider with only totals omits detailed breakdowns',
    totalsOnly.breakdownToday === undefined && totalsOnly.breakdownWeek === undefined);
  check('Antigravity preserves unpricedModels from ccusage totals',
    JSON.stringify(antigravity.unpricedModels) === JSON.stringify(['model_placeholder_m427', 'model_placeholder_m467']));
  check('providers without unpricedModels default to an empty array',
    Array.isArray(opencode.unpricedModels) && opencode.unpricedModels.length === 0);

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
  check('/api/usage validator accepts only the chart ranges',
    runValidate({ days: '7' }) === null && runValidate({ days: '30' }) === null &&
    runValidate({ days: '365' })?.statusCode === 400);

  // The deployment's actual layout: entrypoint.sh points $HOME/.hermes at the
  // live local directory, so ccusage's own discovery already works and the shim
  // must stand down rather than redirect HOME a second time. Fresh module
  // instance because usage.js caches each provider's answer for 5 minutes.
  const HOME_LINKED = path.join(TMP, 'home-linked');
  fs.mkdirSync(HOME_LINKED, { recursive: true });
  fs.symlinkSync(HERMES, path.join(HOME_LINKED, '.hermes'), 'dir');
  process.env.HOME = HOME_LINKED;
  const { buildUsage: buildUsageLinked } = await import('../src/usage.js?home=linked');
  await buildUsageLinked(false, 'hermes');
  const linkedCall = fs.readFileSync(CALLS, 'utf8').trim().split('\n')
    .map((line) => line.split('\t').filter(Boolean)).filter((row) => row[1] === 'hermes').pop() || [];
  check('Hermes keeps the normal HOME when ccusage can already find its state', linkedCall[0] === HOME_LINKED, linkedCall[0]);
} finally {
  fs.rmSync(TMP, { recursive: true, force: true });
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
