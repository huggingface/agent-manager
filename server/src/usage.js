import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { execFile as execFileCb } from 'node:child_process';
import { promisify } from 'node:util';
import { tracked, PHASE } from './watchdog.js';

const execFile = promisify(execFileCb);

// Cache stores the in-flight/settled PROMISE, so concurrent requests share one
// underlying ccusage run / file scan instead of piling up.
const cache = new Map(); // key -> { ts, val: Promise }
// Usage/cost barely changes minute to minute, and the scan is expensive on a
// large history — refresh at most every 5 min. Combined with the
// stale-while-revalidate below, the operator sees the last value instantly and
// the costly ccusage run happens rarely and in the background.
const TTL = 300_000;
function cached(key, fn) {
  const c = cache.get(key);
  if (c && Date.now() - c.ts < TTL) return c.val;
  // Stale-while-revalidate with last-good fallback: a cold ccusage scan can
  // take tens of seconds, and a timed-out scan used to surface as "0 tok".
  // Serve the previous answer immediately while refreshing, and keep it when
  // the refresh fails or comes back empty.
  const next = (async () => {
    let v = null;
    try { v = await fn(); } catch { /* keep previous */ }
    if (v == null && c) return c.val;
    return v;
  })();
  cache.set(key, { ts: Date.now(), val: next });
  return c ? c.val : next;
}

// Normalize a reset timestamp to unix SECONDS. Providers disagree: some report
// epoch seconds, some epoch millis, Claude's statusline payload uses an ISO
// string. The frontend assumes seconds.
function toEpochSec(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return v > 1e12 ? Math.floor(v / 1000) : v;
  if (typeof v === 'string') {
    const ms = Date.parse(v);
    if (!Number.isNaN(ms)) return Math.floor(ms / 1000);
  }
  return undefined;
}

function dateOf(entry) {
  for (const k of ['date', 'period', 'day']) {
    if (typeof entry[k] === 'string' && /^\d{4}-\d{2}-\d{2}/.test(entry[k])) return entry[k].slice(0, 10);
  }
  for (const v of Object.values(entry)) {
    if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v)) return v;
  }
  return null;
}

// Claude stores conversation transcripts under CLAUDE_CONFIG_DIR/projects, but
// depending on version they can also live in ~/.claude or ~/.config/claude. Give
// ccusage all candidates (it accepts a comma-separated CLAUDE_CONFIG_DIR and
// ignores ones that don't exist) so token/cost aggregation isn't silently empty.
function claudeEnv() {
  const home = process.env.HOME || '';
  const dirs = [process.env.CLAUDE_CONFIG_DIR, path.join(home, '.claude'), path.join(home, '.config', 'claude')]
    .filter(Boolean)
    .filter((d, i, a) => a.indexOf(d) === i);
  return { ...process.env, CLAUDE_CONFIG_DIR: dirs.join(',') };
}

// Hermes' live SQLite database is deliberately kept off the durable FUSE mount
// at $AM_LOCAL/hermes (entrypoint.sh), while ccusage only discovers
// $HOME/.hermes/state.db and has no path flag. Give the child a tiny local HOME
// shim whose .hermes symlink points at the live directory. Never replace an
// unexpected existing path: falling back to the normal HOME is safer.
function hermesEnv() {
  const home = process.env.HOME || '';
  const normal = path.join(home, '.hermes', 'state.db');
  const localRoot = process.env.AM_LOCAL || '';
  const live = localRoot ? path.join(localRoot, 'hermes') : '';
  if (!live || !fs.existsSync(path.join(live, 'state.db')) || fs.existsSync(normal)) return process.env;
  const shim = path.join(localRoot, 'ccusage-hermes-home');
  const link = path.join(shim, '.hermes');
  try {
    fs.mkdirSync(shim, { recursive: true });
    if (!fs.existsSync(link)) fs.symlinkSync(live, link, 'dir');
    if (fs.realpathSync(link) !== fs.realpathSync(live)) return process.env;
    return { ...process.env, HOME: shim };
  } catch { return process.env; }
}

// YYYYMMDD a few days back — the widest window the card shows is "this week",
// so ccusage never needs to aggregate the whole (possibly huge) history.
function sinceArg(days = 9) {
  return new Date(Date.now() - days * 864e5).toISOString().slice(0, 10).replace(/-/g, '');
}

// Tokens + (estimated) cost for a provider, via `ccusage <provider> daily --json`.
// Bounded for a Space with large transcript history: --since limits the window,
// --single-thread caps peak memory (parallel loading of a multi-hundred-MB
// transcript could make the whole container unresponsive), and --offline skips
// the model-pricing network fetch (a real source of multi-second hangs).
function providerUsage(prov, days = 7) {
  return cached(`u:${prov}:${days}`, async () => {
    const env = prov === 'claude' ? claudeEnv() : prov === 'hermes' ? hermesEnv() : process.env;
    const args = [
      prov, 'daily', '--json', '--offline', '--single-thread',
      '--timezone', 'UTC', '--since', sinceArg(days === 30 ? 29 : 9),
    ];
    // OpenClaw also lives on local disk, under an explicit state root rather
    // than ccusage's ~/.openclaw default. Unlike Hermes, ccusage has a path flag.
    if (prov === 'openclaw' && process.env.OPENCLAW_STATE_DIR) {
      args.push('--open-claw-path', process.env.OPENCLAW_STATE_DIR);
    }
    if (prov === 'pi' && process.env.PI_CODING_AGENT_DIR) args.push('--pi-agent-dir', process.env.PI_CODING_AGENT_DIR);
    let out;
    try {
      ({ stdout: out } = await execFile(
        'ccusage', args,
        { encoding: 'utf8', timeout: 60_000, maxBuffer: 16 * 1024 * 1024, env },
      ));
    } catch { return null; }
    let data;
    try { data = JSON.parse(out); } catch { return null; }
    const rows = Array.isArray(data.daily) ? data.daily : [];
    const now = Date.now();
    const today = new Date(now).toISOString().slice(0, 10);
    const weekCut = new Date(now - 6 * 864e5).toISOString().slice(0, 10);
    const firstDay = new Date(now - (days - 1) * 864e5).toISOString().slice(0, 10);
    const history = new Map();
    const todayRows = [], weekRows = [];
    let summedCost = 0;
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue;
      const date = dateOf(row);
      if (!date) continue;
      summedCost += costOf(row) ?? 0;
      if (date === today) todayRows.push(row);
      if (date >= weekCut && date <= today) weekRows.push(row);
      if (date >= firstDay && date <= today) {
        const day = history.get(date) ?? { date, tokens: 0, costUSD: 0 };
        addUsage(day, { tokens: row.totalTokens, costUSD: costOf(row) });
        history.set(date, day);
      }
    }
    const todayUsage = summarizePeriod(todayRows);
    const weekUsage = summarizePeriod(weekRows);
    return {
      tokensToday: todayUsage.totalTokens,
      costToday: todayUsage.costUSD,
      tokensWeek: weekUsage.totalTokens,
      costWeek: weekUsage.costUSD,
      totalCost: costOf(data.totals) ?? summedCost,
      daily: [...history.values()].sort((a, b) => a.date.localeCompare(b.date)),
      breakdownToday: todayUsage.breakdown,
      breakdownWeek: weekUsage.breakdown,
      unpricedModels: Array.isArray(data.totals?.unpricedModels) ? data.totals.unpricedModels : [],
    };
  });
}

function costOf(value) {
  return [value?.totalCost, value?.costUSD, value?.cost].find(Number.isFinite);
}

function usageTokens(row) {
  // Older Codex reports include cache hits in inputTokens and call them
  // cachedInputTokens. The current cacheReadTokens schema reports them separately.
  const legacyCache = !Number.isFinite(row.cacheReadTokens) && Number.isFinite(row.cachedInputTokens);
  const input = Number.isFinite(row.inputTokens) && legacyCache
    ? Math.max(0, row.inputTokens - row.cachedInputTokens)
    : row.inputTokens;
  return {
    inputTokens: input,
    outputTokens: row.outputTokens,
    cacheReadTokens: legacyCache ? row.cachedInputTokens : row.cacheReadTokens,
    cacheCreationTokens: row.cacheCreationTokens,
    cacheCreation1hTokens: row.cacheCreation1hTokens,
    reasoningOutputTokens: row.reasoningOutputTokens,
  };
}

function addUsage(totals, values) {
  for (const [field, value] of Object.entries(values)) {
    if (Number.isFinite(value)) totals[field] = (totals[field] ?? 0) + value;
  }
}

function summarizePeriod(rows) {
  const totals = { totalTokens: 0, costUSD: 0 };
  const tokens = {};
  const models = new Map();
  for (const row of rows) {
    addUsage(totals, { totalTokens: row.totalTokens, costUSD: costOf(row) });
    addUsage(tokens, usageTokens(row));
    // Focused Codex output uses a keyed map. Other providers return modelBreakdowns.
    const breakdowns = Array.isArray(row.modelBreakdowns)
      ? row.modelBreakdowns.map((model) => [model?.modelName, model])
      : Object.entries(row.models ?? {});
    for (const [name, model] of breakdowns) {
      if (typeof name !== 'string' || !name || !model || typeof model !== 'object') continue;
      const total = models.get(name) ?? { name };
      addUsage(total, { ...usageTokens(model), costUSD: costOf(model) });
      if (model.missingPricing) total.missingPricing = true;
      models.set(name, total);
    }
  }
  const modelRows = [...models.values()].sort((a, b) => tokenTotal(b) - tokenTotal(a) || a.name.localeCompare(b.name));
  const breakdown = Object.keys(tokens).length || modelRows.length ? { ...tokens, models: modelRows } : undefined;
  return { ...totals, breakdown };
}

function tokenTotal(usage) {
  return (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0) +
    (usage.cacheReadTokens ?? 0) + (usage.cacheCreationTokens ?? 0);
}

function findRateLimits(obj) {
  let found = null;
  const walk = (o) => {
    if (!o || typeof o !== 'object') return;
    if (o.rate_limits && typeof o.rate_limits === 'object') found = o.rate_limits;
    for (const v of Object.values(o)) if (v && typeof v === 'object') walk(v);
  };
  walk(obj);
  return found;
}

// Codex persists a rate-limit snapshot into its session rollout files. Scan
// rollout files newest-first and return the latest snapshot we can find — NOT
// just the newest file's, because a freshly-started session's rollout has no
// rate_limits yet (it only appears after a request), which would otherwise make
// the quota look "gone" right after a restart until you run something.
async function codexRollouts() {
  const home = process.env.CODEX_HOME || path.join(process.env.HOME || '', '.codex');
  const root = path.join(home, 'sessions');
  const files = [];
  const walk = async (dir, depth) => {
    if (depth > 5) return;
    let ents = [];
    try { ents = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) await walk(p, depth + 1);
      else if (e.name.startsWith('rollout-') && e.name.endsWith('.jsonl')) {
        try { files.push({ p, m: (await fsp.stat(p)).mtimeMs }); } catch {}
      }
    }
  };
  await walk(root, 0);
  return files.sort((a, b) => b.m - a.m);
}

// Just the tail of a file, aligned to a line start. The newest rate-limit
// snapshot rides the most recent token_count event — at the END of the
// rollout. Reading whole multi-hundred-MB rollouts here parsed every line on
// the event loop: the entire app froze whenever the Usage tab opened.
async function tailOf(p, bytes = 262_144) {
  const fh = await fsp.open(p, 'r');
  try {
    const size = (await fh.stat()).size;
    const start = Math.max(0, size - bytes);
    const buf = Buffer.alloc(size - start);
    await fh.read(buf, 0, buf.length, start);
    const s = buf.toString('utf8');
    const nl = s.indexOf('\n');
    return start > 0 && nl >= 0 ? s.slice(nl + 1) : s;
  } finally { await fh.close(); }
}

function codexQuota() {
  return cached('codexq', async () => {
    const win = (w) => (w ? { usedPercent: w.used_percent, windowMinutes: w.window_minutes, resetsAt: toEpochSec(w.resets_at) } : null);
    // Classify each window by its length, NOT by primary/secondary position:
    // codex doesn't always report the 5-hour window first, so trusting the
    // slot mislabeled the weekly as "5-hour" (and hid the real 5-hour). A
    // window <= 6h is the 5-hour bucket; anything longer is the weekly.
    let fiveHour = null, weekly = null;
    for (const f of (await codexRollouts()).slice(0, 20)) {
      let lines;
      try { lines = (await tailOf(f.p)).split('\n'); } catch { continue; }
      for (let i = lines.length - 1; i >= 0 && !(fiveHour && weekly); i--) {
        const ln = lines[i];
        if (!ln) continue;
        let j; try { j = JSON.parse(ln); } catch { continue; }
        const r = findRateLimits(j);
        if (!r) continue;
        for (const w of [r.primary, r.secondary]) {
          if (!w || w.window_minutes == null) continue;
          if (w.window_minutes <= 360) { if (!fiveHour) fiveHour = win(w); }
          else if (!weekly) weekly = win(w);
        }
      }
      if (fiveHour || weekly) return { fiveHour, weekly };
    }
    return null;
  });
}

// Claude quota is written by our statusline hook (see claude-statusline.mjs):
// it captures the rate_limits Claude reports, so it's as fresh as the last time
// a Claude session made a model call on the Space.
async function claudeQuota() {
  try {
    const cfg = process.env.CLAUDE_CONFIG_DIR;
    if (!cfg) return null;
    const p = path.join(cfg, 'usage.json');
    const j = JSON.parse(await fsp.readFile(p, 'utf8'));
    const rl = j.rate_limits;
    if (!rl) return null;
    const w = (x) => (x ? { usedPercent: x.used_percentage ?? x.used_percent, resetsAt: toEpochSec(x.resets_at) } : null);
    return { fiveHour: w(rl.five_hour), weekly: w(rl.seven_day), opus: w(rl.seven_day_opus), updatedAt: j.ts || null };
  } catch { return null; }
}

function antigravityQuota() {
  // Managed sessions with an API key use Gemini API billing. Any saved OAuth
  // account quota would describe a different backend in that configuration.
  if (process.env.GEMINI_API_KEY) return null;
  return cached('agyq', async () => {
    // Antigravity CLI 1.5.22+ reports quota without opening a model turn.
    const { stdout } = await execFile('agy', ['usage', '--json'], {
      encoding: 'utf8', timeout: 8_000, maxBuffer: 256 * 1024,
    });
    const report = JSON.parse(stdout);
    const groups = report.command?.data?.groups;
    if (report.status !== 'SUCCESS' || report.command?.name !== 'usage' || !Array.isArray(groups)) return null;

    const validGroups = [];
    for (const group of groups) {
      if (typeof group?.name !== 'string' || !Array.isArray(group.buckets)) continue;
      const buckets = [];
      for (const bucket of group.buckets) {
        const fraction = bucket?.remaining_fraction;
        if (typeof bucket?.id !== 'string' || typeof bucket?.name !== 'string' ||
            !Number.isFinite(fraction) || fraction < 0 || fraction > 1) continue;
        const reset = toEpochSec(bucket.reset_time);
        buckets.push({
          id: bucket.id, name: bucket.name, remainingFraction: fraction,
          resetsAt: reset > 0 ? reset : undefined,
        });
      }
      if (buckets.length) validGroups.push({ name: group.name, buckets });
    }
    return validGroups.length ? { groups: validGroups, updatedAt: Date.now() } : null;
  });
}

// Diagnostics: where might Claude transcripts live, and does ccusage see them?
function countJsonl(dir, depth = 0) {
  if (depth > 5) return 0;
  let n = 0;
  let ents = [];
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return 0; }
  for (const e of ents) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) n += countJsonl(p, depth + 1);
    else if (e.name.endsWith('.jsonl')) n++;
  }
  return n;
}

async function debugInfo(days) {
  const home = process.env.HOME || '';
  let ccusage = null;
  try { ccusage = (await execFile('ccusage', ['--version'], { encoding: 'utf8', timeout: 10_000 })).stdout.trim(); } catch (e) { ccusage = `MISSING (${e.code || e.message})`; }
  const claudeDirs = [process.env.CLAUDE_CONFIG_DIR, path.join(home, '.claude'), path.join(home, '.config', 'claude')]
    .filter(Boolean)
    .map((d) => {
      const proj = path.join(d, 'projects');
      return { dir: d, projectsExists: fs.existsSync(proj), jsonl: fs.existsSync(proj) ? countJsonl(proj) : 0 };
    });
  const raw = async (prov) => { const u = await providerUsage(prov, days); return u ? { tokensWeek: u.tokensWeek, costWeek: u.costWeek } : null; };
  return {
    env: { HOME: home, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR || null, CODEX_HOME: process.env.CODEX_HOME || null },
    ccusage,
    claudeDirs,
    codexRolloutFiles: (await codexRollouts()).length,
    raw: {
      claude: await raw('claude'),
      codex: await raw('codex'),
      antigravity: await raw('antigravity'),
      opencode: await raw('opencode'),
      pi: await raw('pi'),
      hermes: await raw('hermes'),
      openclaw: await raw('openclaw'),
    },
  };
}

export function buildUsage(debug = false, only = null, days = 7) {
  return tracked(PHASE.buildUsage, () => buildUsageImpl(debug, only, days));
}

async function buildUsageImpl(debug, only, days) {
  // `only` narrows to one provider so the Usage page can fetch each in
  // parallel and render whichever answers first — one slow/hung provider
  // (ccusage has a 20s timeout) no longer blocks the rest.
  const wants = (p) => !only || only === p;
  const [uClaude, uCodex, uAntigravity, uOpencode, uPi, uHermes, uOpenclaw, qClaude, qCodex, qAntigravity] = await Promise.all([
    wants('claude') ? providerUsage('claude', days) : null,
    wants('codex') ? providerUsage('codex', days) : null,
    wants('antigravity') ? providerUsage('antigravity', days) : null,
    wants('opencode') ? providerUsage('opencode', days) : null,
    wants('pi') ? providerUsage('pi', days) : null,
    wants('hermes') ? providerUsage('hermes', days) : null,
    wants('openclaw') ? providerUsage('openclaw', days) : null,
    wants('claude') ? claudeQuota() : null,
    wants('codex') ? codexQuota() : null,
    wants('antigravity') ? antigravityQuota() : null,
  ]);
  const providers = {};
  if (wants('claude')) providers.claude = { ...(uClaude || {}), quota: qClaude };
  if (wants('codex')) providers.codex = { ...(uCodex || {}), quota: qCodex };
  if (wants('antigravity')) providers.antigravity = { ...(uAntigravity || {}), quota: qAntigravity };
  // OpenCode records token and model-cost data that ccusage can aggregate, but
  // it has no single subscription quota: the underlying provider depends on
  // the model selected for each session.
  if (wants('opencode')) providers.opencode = { ...(uOpencode || {}), quota: null };
  if (wants('pi')) providers.pi = { ...(uPi || {}), quota: null };
  if (wants('hermes')) providers.hermes = { ...(uHermes || {}), quota: null };
  if (wants('openclaw')) providers.openclaw = { ...(uOpenclaw || {}), quota: null };
  const out = { providers, generatedAt: new Date().toISOString() };
  if (debug) out._debug = await debugInfo(days);
  return out;
}
