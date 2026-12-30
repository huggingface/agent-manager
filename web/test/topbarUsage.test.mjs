// Active harness usage strip in the unified top bar:
// 1. Pure selection & formatting rules (7d activity filter, quota vs 1d/7d cost, greyed-out missing 5h).
// 2. Real Chromium render of TopBarUsage inside .board-tabs-bar.am-topbar (desktop light/dark + phone).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { chromiumLaunchOptions } from '../../scripts/test-chromium.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(here, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'am-topbar-usage-test-'));
const shotsDir = process.env.AM_TOPBAR_USAGE_SHOTS || '';

let browser;
let server;

try {
  // ---- 1. Pure module unit tests ----
  const libOut = path.join(tmp, 'topbarUsage.mjs');
  const storeOut = path.join(tmp, 'usageStore.mjs');
  await build({
    entryPoints: [path.join(webDir, 'src/lib/topbarUsage.ts')],
    outfile: libOut,
    bundle: true,
    format: 'esm',
    platform: 'neutral',
  });
  await build({
    entryPoints: [path.join(webDir, 'src/lib/usageStore.ts')],
    outfile: storeOut,
    bundle: true,
    format: 'esm',
    platform: 'neutral',
  });
  const { buildTopBarUsage, fmtBarCost, fmtResetCompact } = await import(pathToFileURL(libOut).href);
  const {
    beginUsageRequest,
    getCachedUsage,
    isUsageCacheFresh,
    mergeProviderUsage,
    resetUsageCache,
    setCachedUsage,
  } = await import(pathToFileURL(storeOut).href);

  // Cost formatting
  assert.equal(fmtBarCost(0), '$0');
  assert.equal(fmtBarCost(0.004), '<$0.01');
  assert.equal(fmtBarCost(3.22), '$3.22');
  assert.equal(fmtBarCost(28.14), '$28.1');
  assert.equal(fmtBarCost(50.0), '$50');
  assert.equal(fmtBarCost(188.45), '$188');
  assert.equal(fmtBarCost(1420), '$1.4k');
  assert.equal(fmtBarCost(null), '–');

  // Reset countdown formatting
  const now = 1_798_000_000_000;
  assert.equal(fmtResetCompact(now / 1000 - 60, now), 'resetting');
  assert.equal(fmtResetCompact(now / 1000 + 45 * 60, now), '45m');
  assert.equal(fmtResetCompact(now / 1000 + (2 * 60 + 10) * 60, now), '2h 10m');
  assert.equal(fmtResetCompact(now / 1000 + 50 * 3600, now), '2d 2h');

  // Active 7d filter, quota vs cost classification, greyed-out 5h, compact worst severity
  const sample = {
    claude: {
      tokensToday: 12_000_000, costToday: 50.22,
      tokensWeek: 782_000_000, costWeek: 917.36,
      quota: {
        fiveHour: { usedPercent: 6, resetsAt: Math.floor(now / 1000) + 7800 },
        weekly: { usedPercent: 58, resetsAt: Math.floor(now / 1000) + 144000 },
      },
    },
    codex: {
      tokensToday: 50_000_000, costToday: 28.14,
      tokensWeek: 972_000_000, costWeek: 321.0,
      quota: {
        fiveHour: undefined,
        weekly: { usedPercent: 20, resetsAt: Math.floor(now / 1000) + 420000 },
      },
    },
    antigravity: {
      tokensToday: 18_000_000, costToday: 3.22,
      tokensWeek: 646_000_000, costWeek: 188.45,
      // A fresh /api/usage response can contain a much older last-good balance.
      quota: { updatedAt: Date.now() - 3 * 60 * 60_000, groups: [{
        name: 'Gemini Models',
        buckets: [
          { id: 'gemini-weekly', name: 'Weekly Limit Remaining', remainingFraction: 0.9975, resetsAt: Date.now() / 1000 + 518_400 },
          { id: 'gemini-5h', name: 'Five Hour Limit Remaining', remainingFraction: 0.625, resetsAt: Date.now() / 1000 + 7_200 },
        ],
      }] },
    },
    opencode: { tokensToday: 0, costToday: 0, tokensWeek: 0, costWeek: 0, quota: null },
    pi: { tokensToday: 0, costToday: 0, tokensWeek: 0, costWeek: 0, quota: null },
    hermes: { tokensToday: 0, costToday: 0, tokensWeek: 0, costWeek: 0, quota: null },
    openclaw: { tokensToday: 0, costToday: 0, tokensWeek: 0, costWeek: 0, quota: null },
  };

  const model = buildTopBarUsage(sample);
  assert.deepEqual(model.items.map((x) => x.id), ['claude', 'codex', 'antigravity']);
  assert.equal(model.hiddenCount, 4);

  const [claude, codex, agy] = model.items;
  assert.equal(claude.kind, 'quota');
  assert.equal(claude.fiveHour.available, true);
  assert.equal(claude.fiveHour.pct, 6);
  assert.equal(claude.weekly.pct, 58);

  assert.equal(codex.kind, 'quota');
  assert.equal(codex.fiveHour.available, false);
  assert.equal(codex.fiveHour.pct, null);
  assert.equal(codex.weekly.available, true);
  assert.equal(codex.weekly.pct, 20);

  assert.equal(agy.kind, 'quota');
  assert.equal(agy.fiveHour.pct, 38, 'remaining fractions must become percent used');
  assert.equal(agy.weekly.pct, 0);
  assert.equal(agy.fiveHour.resetsAt, sample.antigravity.quota.groups[0].buckets[1].resetsAt);
  assert.equal(agy.weekly.resetsAt, sample.antigravity.quota.groups[0].buckets[0].resetsAt);
  assert.equal(agy.costToday, 3.22);
  assert.equal(agy.costWeek, 188.45);

  assert.deepEqual(model.compact, { label: '58%', color: '#d97757', severity: 'normal' });

  // Severity escalation (>=75 warn, >=90 danger)
  const hotModel = buildTopBarUsage({
    claude: {
      tokensWeek: 100, costWeek: 10,
      quota: { fiveHour: { usedPercent: 94 }, weekly: { usedPercent: 81 } },
    },
  });
  assert.equal(hotModel.items[0].fiveHour.severity, 'danger');
  assert.equal(hotModel.items[0].weekly.severity, 'warn');
  assert.deepEqual(hotModel.compact, { label: '94%', color: '#d97757', severity: 'danger' });

  // Cost-only active set falls back to weekly spend on compact chip
  const costOnly = buildTopBarUsage({
    antigravity: { tokensWeek: 1000, costToday: 3.22, costWeek: 188.45, quota: null },
  });
  assert.deepEqual(costOnly.compact, { label: '$188', color: '#3186ff', severity: 'normal' });

  // Provider identity does not imply a subscription: Claude/Codex without quota show estimates too.
  const missingQuota = buildTopBarUsage({
    claude: { tokensWeek: 5000, costToday: 4.5, costWeek: 100.0, quota: null },
    codex: { tokensWeek: 9000, costToday: 1.2, costWeek: 60.0, quota: {} },
  });
  assert.equal(missingQuota.items.length, 2);
  assert.equal(missingQuota.items[0].kind, 'cost');
  assert.equal(missingQuota.items[0].fiveHour.available, false);
  assert.equal(missingQuota.items[0].weekly.available, false);
  assert.equal(missingQuota.items[1].kind, 'cost');
  assert.equal(missingQuota.items[1].fiveHour.available, false);
  assert.equal(missingQuota.items[1].weekly.available, false);
  assert.equal(missingQuota.compact.label, '$160');

  const missingQuotaPlusSpend = buildTopBarUsage({
    claude: { tokensWeek: 5000, costToday: 4.5, costWeek: 160.0, quota: null },
    antigravity: { tokensWeek: 1000, costToday: 1.0, costWeek: 4.0, quota: null },
  });
  assert.equal(missingQuotaPlusSpend.compact.label, '$164');

  const exhausted = buildTopBarUsage({ antigravity: {
    tokensWeek: 1, quota: { groups: [{ name: 'Gemini', buckets: [
      { id: 'gemini-5h', name: '5h', remainingFraction: 0 },
      { id: 'gemini-weekly', name: 'Weekly', remainingFraction: 1 },
    ] }] },
  } });
  assert.equal(exhausted.items[0].fiveHour.pct, 100);
  assert.equal(exhausted.items[0].weekly.pct, 0);
  assert.equal(exhausted.compact.severity, 'danger');

  const partial = buildTopBarUsage({ antigravity: {
    tokensWeek: 1, quota: { groups: [{ name: 'Gemini', buckets: [
      { id: 'gemini-weekly', name: 'Weekly', remainingFraction: 0.8 },
      { id: 'gemini-5h', name: '5h', remainingFraction: 1.1 },
    ] }] },
  } });
  assert.equal(partial.items[0].kind, 'quota');
  assert.equal(partial.items[0].weekly.pct, 20);
  assert.equal(partial.items[0].fiveHour.available, false);
  const invalid = buildTopBarUsage({ antigravity: {
    tokensWeek: 1, costWeek: 2, quota: { groups: [{ name: 'Gemini', buckets: [
      { id: 'gemini-5h', name: '5h', remainingFraction: Number.NaN },
    ] }] },
  } });
  assert.equal(invalid.items[0].kind, 'cost');

  // The same selection rule applies to providers without a historically hard-coded plan flag.
  const otherPlan = buildTopBarUsage({ opencode: {
    tokensWeek: 1, costWeek: 2, quota: { fiveHour: { usedPercent: 27 } },
  } });
  assert.equal(otherPlan.items[0].kind, 'quota');
  assert.equal(otherPlan.items[0].fiveHour.pct, 27);
  assert.equal(otherPlan.items[0].weekly.available, false);

  // usageStore: monotonic sequence prevents same-ms overwrite, partial merge is not fresh,
  // and a fully rejected aggregate does not advance freshness
  resetUsageCache();
  const aggSeq = beginUsageRequest();
  const panelSeq = beginUsageRequest();
  assert.ok(panelSeq > aggSeq);
  mergeProviderUsage('claude', { tokensWeek: 100, quota: { weekly: { usedPercent: 91 } } }, panelSeq, 2000);
  assert.equal(isUsageCacheFresh(300_000, 2000), false, 'partial 1/7 merge must not mark full cache fresh');
  // Delayed aggregate started earlier (aggSeq < panelSeq) at identical timestamp must not overwrite Claude 91%
  const merged = setCachedUsage(
    {
      providers: {
        claude: { tokensWeek: 100, quota: { weekly: { usedPercent: 5 } } },
        codex: { tokensWeek: 200, quota: { weekly: { usedPercent: 20 } } },
      },
      generatedAt: new Date(2000).toISOString(),
    },
    aggSeq,
    2000,
  );
  assert.equal(merged.providers.claude.quota.weekly.usedPercent, 91);
  assert.equal(merged.providers.codex.quota.weekly.usedPercent, 20);
  assert.equal(isUsageCacheFresh(300_000, 2000), true);
  // Fully rejected older aggregate at a later timestamp must not extend freshness past TTL
  const staleSeq = aggSeq - 1;
  setCachedUsage({ providers: { claude: { tokensWeek: 1 } }, generatedAt: new Date(400_000).toISOString() }, staleSeq, 400_000);
  assert.equal(isUsageCacheFresh(300_000, 400_000), false, 'fully rejected aggregate must not advance freshness');
  resetUsageCache();

  // Empty / inactive set
  assert.equal(buildTopBarUsage({}).items.length, 0);
  assert.equal(buildTopBarUsage({}).compact, null);

  // ---- 2. Real Chromium browser verification ----
  const appBundle = path.join(tmp, 'app.js');
  await build({
    stdin: {
      contents: `
        import React, { useState } from 'react';
        import { flushSync } from 'react-dom';
        import { createRoot } from 'react-dom/client';
        import TopBarUsage, { _resetTopBarUsageCache } from './src/components/TopBarUsage';
        import { AmMark, PlusGlyph, SlidersGlyph, SunGlyph, MoonGlyph } from './src/components/icons';

        function Harness() {
          const [opened, setOpened] = useState(0);
          const [popoverOpen, setPopoverOpen] = useState(false);
          const [theme, setTheme] = useState(() => document.documentElement.dataset.theme || 'light');
          const [mode, setMode] = useState('live');
          const [run, setRun] = useState(0);
          window.__setScenario = (nextTheme, nextMode) => {
            document.documentElement.dataset.theme = nextTheme;
            _resetTopBarUsageCache();
            flushSync(() => {
              setTheme(nextTheme);
              setMode(nextMode);
              setRun((n) => n + 1);
            });
          };
          const fetchUsage = () => fetch('/api/usage?mode=' + mode).then((r) => r.json());
          return (
            <div>
              <div className="board-tabs-bar am-topbar" role="tablist" aria-label="Agent Manager and boards">
                <button type="button" role="tab" aria-selected="true" className="board-tab board-tab-am on">
                  <AmMark className="board-tab-ico" />
                </button>
                <div className="board-tabs-list">
                  <button type="button" role="tab" className="board-tab"><span>Personal</span></button>
                  <button type="button" role="tab" className="board-tab"><span>Team</span><span className="board-tab-badge">3</span></button>
                  <button type="button" role="tab" className="board-tab board-tab-add"><PlusGlyph className="board-tab-ico" /></button>
                </div>
                <TopBarUsage
                  key={mode + '-' + run}
                  onOpenUsage={() => setOpened((n) => n + 1)}
                  onPopoverOpenChange={setPopoverOpen}
                  fetchUsage={fetchUsage}
                  initialDelayMs={0}
                />
                <div className="board-tabs-right">
                  <button type="button" className="board-tab board-tab-action"><SlidersGlyph className="board-tab-ico" /></button>
                  <button type="button" className="board-tab board-tab-action">
                    {theme === 'dark' ? <MoonGlyph className="board-tab-ico" /> : <SunGlyph className="board-tab-ico" />}
                  </button>
                </div>
              </div>
              <div className={popoverOpen ? 'board-frame covered' : 'board-frame'} style={{ top: 48, height: 120 }} data-testid="frame-probe">
                opened-usage-count:<span data-testid="opened">{opened}</span>
              </div>
            </div>
          );
        }

        createRoot(document.getElementById('root')).render(<Harness />);
      `,
      resolveDir: webDir,
      loader: 'tsx',
    },
    bundle: true,
    outfile: appBundle,
    jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"' },
    logLevel: 'silent',
  });

  const hotSample = {
    claude: {
      tokensToday: 24_000_000, costToday: 112.4,
      tokensWeek: 890_000_000, costWeek: 980.0,
      quota: {
        fiveHour: { usedPercent: 94, resetsAt: Math.floor(Date.now() / 1000) + 2300 },
        weekly: { usedPercent: 81, resetsAt: Math.floor(Date.now() / 1000) + 100800 },
      },
    },
    codex: {
      tokensToday: 50_000_000, costToday: 46.0,
      tokensWeek: 990_000_000, costWeek: 368.0,
      quota: {
        fiveHour: undefined,
        weekly: { usedPercent: 78, resetsAt: Math.floor(Date.now() / 1000) + 320000 },
      },
    },
    antigravity: {
      tokensToday: 30_000_000, costToday: 18.5,
      tokensWeek: 710_000_000, costWeek: 206.0,
      quota: null,
    },
  };

  const stylesCss = fs.readFileSync(path.join(webDir, 'src/styles.css'));
  const bundleJs = fs.readFileSync(appBundle);
  const logosDir = path.join(webDir, 'public/logos');

  server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><head><link rel="stylesheet" href="/styles.css"></head><body><div id="root"></div><script src="/app.js"></script></body></html>');
      return;
    }
    if (url.pathname === '/styles.css') {
      res.writeHead(200, { 'content-type': 'text/css; charset=utf-8' });
      res.end(stylesCss);
      return;
    }
    if (url.pathname === '/app.js') {
      res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' });
      res.end(bundleJs);
      return;
    }
    if (url.pathname.startsWith('/logos/')) {
      const f = path.join(logosDir, path.basename(url.pathname));
      if (fs.existsSync(f)) {
        res.writeHead(200, { 'content-type': 'image/png' });
        res.end(fs.readFileSync(f));
        return;
      }
    }
    if (url.pathname === '/api/usage') {
      const mode = url.searchParams.get('mode') || 'live';
      const allSeven = {
        ...hotSample,
        pi: { tokensToday: 1e6, costToday: 1.5, tokensWeek: 2e7, costWeek: 12.0, quota: null },
        opencode: { tokensToday: 2e6, costToday: 2.5, tokensWeek: 3e7, costWeek: 24.0, quota: null },
        hermes: { tokensToday: 3e6, costToday: 3.5, tokensWeek: 4e7, costWeek: 36.0, quota: null },
        openclaw: { tokensToday: 4e6, costToday: 4.5, tokensWeek: 5e7, costWeek: 48.0, quota: null },
      };
      const estimatesOnly = Object.fromEntries(Object.entries(sample)
        .map(([id, usage]) => [id, { ...usage, quota: null }]));
      const providers = mode === 'hot' ? hotSample : mode === 'seven' ? allSeven
        : mode === 'estimates' ? estimatesOnly : mode === 'empty' ? {} : sample;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ providers, generatedAt: new Date().toISOString() }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  browser = await chromium.launch(chromiumLaunchOptions());
  const context = await browser.newContext({ viewport: { width: 1180, height: 420 }, deviceScaleFactor: 2 });
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(String(e)));

  await page.goto(baseUrl, { waitUntil: 'networkidle' });
  await page.locator('.tu-item[data-provider="claude"]').waitFor();

  // Verify Claude & Codex have NO monetary values in the bar, Codex 5h is greyed out (.is-off)
  const claudeText = await page.locator('.tu-item[data-provider="claude"]').innerText();
  assert.ok(!claudeText.includes('$'), `Claude bar item must not show $: ${claudeText}`);
  assert.ok(claudeText.includes('5h') && claudeText.includes('6%') && claudeText.includes('7d') && claudeText.includes('58%'));

  const codexText = await page.locator('.tu-item[data-provider="codex"]').innerText();
  assert.ok(!codexText.includes('$'), `Codex bar item must not show $: ${codexText}`);
  assert.equal(await page.locator('.tu-item[data-provider="codex"] .tu-row.is-off').count(), 1);
  assert.ok(codexText.includes('20%'));

  // Grouped account windows render as quota bars, with estimates available only in details.
  const pctStyle = await page.locator('.tu-item[data-provider="claude"] .tu-val').first().evaluate((el) => {
    const cs = getComputedStyle(el);
    return { weight: cs.fontWeight, size: cs.fontSize, color: cs.color };
  });
  const agyItem = page.locator('.tu-item[data-provider="antigravity"]');
  assert.ok(!(await agyItem.innerText()).includes('$'));
  assert.equal(await agyItem.locator('.tu-val-cost').count(), 0);
  assert.match(await agyItem.innerText(), /5h\s*38%\s*7d\s*0%/);
  const agyStyles = await agyItem.locator('.tu-val').evaluateAll((els) =>
    els.map((el) => {
      const cs = getComputedStyle(el);
      return { text: el.textContent, weight: cs.fontWeight, size: cs.fontSize, color: cs.color };
    }),
  );
  assert.equal(agyStyles.length, 2);
  assert.equal(agyStyles[0].text, '38%');
  assert.equal(agyStyles[1].text, '0%');
  assert.equal(agyStyles[0].weight, agyStyles[1].weight);
  assert.equal(agyStyles[0].size, agyStyles[1].size);
  assert.equal(agyStyles[0].color, agyStyles[1].color);
  assert.equal(agyStyles[0].weight, pctStyle.weight);
  assert.equal(agyStyles[0].size, pctStyle.size);
  assert.equal(agyStyles[0].color, pctStyle.color);

  // Verify micro-bar fills are visible (>= 3px tall) and inside the 31px topbar
  const fillHeights = await page.locator('.tu-strip-full .tu-fill').evaluateAll((els) =>
    els.map((el) => el.getBoundingClientRect().height),
  );
  assert.ok(fillHeights.length >= 3 && fillHeights.every((h) => h >= 3), `Unexpected fill heights: ${fillHeights}`);

  if (shotsDir) {
    fs.mkdirSync(shotsDir, { recursive: true });
    await page.screenshot({ path: path.join(shotsDir, 'live-light.png'), clip: { x: 0, y: 0, width: 1180, height: 110 } });
  }

  // Click opens popover, covers board frame, moves focus into dialog, and Full Usage works
  await page.locator('.tu-item[data-provider="claude"]').click();
  await page.locator('.tu-popover').waitFor();
  assert.equal(await page.getByTestId('frame-probe').evaluate((el) => el.classList.contains('covered')), true);
  assert.equal(await page.evaluate(() => document.activeElement?.classList.contains('tu-popover')), true);
  const popText = await page.locator('.tu-popover').innerText();
  assert.ok(popText.includes('Claude Code') && popText.includes('Codex') && popText.includes('Antigravity CLI'));
  assert.ok(popText.includes('4 unused hidden'));
  const agyDetail = await page.locator('.tu-pop-item[data-provider="antigravity"]').innerText();
  assert.match(agyDetail, /est\. \$.*Account quota · Checked 3h ago.*Gemini Models/s);
  assert.match(agyDetail, /signed-in account.*billed separately via the API/s);
  assert.match(agyDetail, /Weekly: 99\.75% left · resets in 6d/);
  assert.match(agyDetail, /5-hour: 62\.5% left · resets in 2h/);

  if (shotsDir) {
    await page.setViewportSize({ width: 1180, height: 520 });
    await page.screenshot({ path: path.join(shotsDir, 'live-light-popover.png') });
    await page.setViewportSize({ width: 1180, height: 420 });
  }

  // Clicking Full Usage invokes onOpenUsage, uncovers frame, and closes popover
  await page.getByRole('button', { name: 'Full Usage →' }).click();
  assert.equal(await page.locator('.tu-popover').count(), 0);
  assert.equal(await page.getByTestId('frame-probe').evaluate((el) => el.classList.contains('covered')), false);
  assert.equal(await page.getByTestId('opened').innerText(), '1');

  // Reopen, verify Tab focus trap stays inside dialog, press Escape -> closes popover and restores focus to trigger
  await page.locator('.tu-item[data-provider="codex"]').click();
  await page.locator('.tu-popover').waitFor();
  for (let i = 0; i < 6; i++) {
    await page.keyboard.press('Tab');
    assert.equal(
      await page.evaluate(() => !!document.activeElement?.closest('.tu-popover')),
      true,
      `Tab #${i + 1} escaped dialog`,
    );
  }
  await page.keyboard.press('Shift+Tab');
  assert.equal(await page.evaluate(() => !!document.activeElement?.closest('.tu-popover')), true);
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('.tu-popover').count(), 0);
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('data-provider')), 'codex');

  // Open at 921px, resize to 920px (hiding .tu-item), press Escape -> restores focus to visible compact trigger
  await page.setViewportSize({ width: 921, height: 420 });
  await page.locator('.tu-item[data-provider="claude"]').click();
  await page.locator('.tu-popover').waitFor();
  await page.setViewportSize({ width: 920, height: 420 });
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('.tu-popover').count(), 0);
  assert.equal(await page.evaluate(() => document.activeElement?.classList.contains('tu-compact-btn')), true);
  await page.setViewportSize({ width: 1180, height: 420 });

  // Refresh returning zero active harnesses releases the covered frame cleanly
  await page.locator('.tu-item[data-provider="claude"]').click();
  await page.locator('.tu-popover').waitFor();
  assert.equal(await page.getByTestId('frame-probe').evaluate((el) => el.classList.contains('covered')), true);
  await page.route('**/api/usage*', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ providers: {}, generatedAt: new Date().toISOString() }) }));
  await page.getByRole('button', { name: 'Refresh' }).click();
  await page.locator('.topbar-usage').waitFor({ state: 'detached' });
  assert.equal(await page.getByTestId('frame-probe').evaluate((el) => el.classList.contains('covered')), false);
  await page.unroute('**/api/usage*');
  await page.evaluate(() => window.__setScenario('light', 'live'));
  await page.locator('.tu-item[data-provider="claude"]').waitFor();

  // Short viewport (921x360) with all 7 active harnesses: popover stays within viewport and Full Usage is reachable
  await page.setViewportSize({ width: 921, height: 360 });
  await page.evaluate(() => window.__setScenario('light', 'seven'));
  await page.locator('.tu-item[data-provider="openclaw"]').waitFor();
  await page.locator('.tu-item[data-provider="claude"]').click();
  await page.locator('.tu-popover').waitFor();
  const shortPopBox = await page.locator('.tu-popover').boundingBox();
  const fullBtnBox = await page.getByRole('button', { name: 'Full Usage →' }).boundingBox();
  assert.ok(shortPopBox && shortPopBox.y + shortPopBox.height <= 360, `Short viewport popover overflowed: ${JSON.stringify(shortPopBox)}`);
  assert.ok(fullBtnBox && fullBtnBox.y + fullBtnBox.height <= 360, `Full Usage unreachable at 360px height: ${JSON.stringify(fullBtnBox)}`);
  await page.keyboard.press('Escape');
  await page.setViewportSize({ width: 1180, height: 420 });

  // No usable plan data means estimates for every provider, including Claude/Codex.
  await page.evaluate(() => window.__setScenario('light', 'estimates'));
  await page.locator('.tu-item[data-provider="claude"] .tu-val-cost').first().waitFor();
  for (const id of ['claude', 'codex', 'antigravity']) {
    const item = page.locator(`.tu-item[data-provider="${id}"]`);
    assert.equal(await item.locator('.tu-val-cost').count(), 2);
    assert.equal(await item.locator('.tu-fill').count(), 0);
    assert.match(await item.getAttribute('title'), /Estimated 1d/);
  }
  if (shotsDir) {
    await page.screenshot({ path: path.join(shotsDir, 'estimates-light.png'), clip: { x: 0, y: 0, width: 1180, height: 110 } });
  }
  await page.evaluate(() => window.__setScenario('light', 'live'));
  await page.locator('.tu-item[data-provider="antigravity"] .tu-fill').first().waitFor();

  // Light-theme warning text contrast >= 4.5:1 against white panel
  await page.evaluate(() => window.__setScenario('light', 'hot'));
  await page.locator('.tu-item[data-provider="codex"] .tu-val.is-warn').waitFor();
  const warnContrast = await page.locator('.tu-item[data-provider="codex"] .tu-val.is-warn').evaluate((el) => {
    const rgb = getComputedStyle(el).color.match(/\d+/g).map(Number);
    const lum = (c) => {
      const s = c / 255;
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    };
    const L = 0.2126 * lum(rgb[0]) + 0.7152 * lum(rgb[1]) + 0.0722 * lum(rgb[2]);
    return (1 + 0.05) / (L + 0.05);
  });
  assert.ok(warnContrast >= 4.5, `Light warning text contrast too low: ${warnContrast.toFixed(2)}`);

  // Dark + near-limit check
  await page.evaluate(() => window.__setScenario('dark', 'hot'));
  await page.locator('.tu-item[data-provider="claude"] .tu-val.is-danger').waitFor();
  await page.locator('.tu-item[data-provider="codex"] .tu-val.is-warn').waitFor();

  if (shotsDir) {
    await page.screenshot({ path: path.join(shotsDir, 'hot-dark.png'), clip: { x: 0, y: 0, width: 1180, height: 110 } });
  }

  // Narrow / tablet viewport (820x640): compact trigger visible, full strip hidden, popover fits inside viewport
  const tabletCtx = await browser.newContext({ viewport: { width: 820, height: 640 }, deviceScaleFactor: 2 });
  const tabletPage = await tabletCtx.newPage();
  await tabletPage.goto(baseUrl, { waitUntil: 'networkidle' });
  await tabletPage.locator('.tu-compact-btn').waitFor({ state: 'visible' });
  assert.equal(await tabletPage.locator('.tu-strip-full').isVisible(), false);
  assert.equal(await tabletPage.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false);
  await tabletPage.locator('.tu-compact-btn').click();
  await tabletPage.locator('.tu-popover').waitFor({ state: 'visible' });
  const popBox = await tabletPage.locator('.tu-popover').boundingBox();
  assert.ok(popBox && popBox.x >= 0 && popBox.x + popBox.width <= 820, `Popover overflows tablet viewport: ${JSON.stringify(popBox)}`);
  if (shotsDir) {
    await tabletPage.screenshot({ path: path.join(shotsDir, 'tablet-popover.png'), clip: { x: 0, y: 0, width: 820, height: 400 } });
  }
  await tabletCtx.close();

  // Phone viewport (390x640): topbar usage is hidden (<= 720px) so mobile keeps full width for board tabs, and skips /api/usage
  let phoneUsageHits = 0;
  const phoneCtx = await browser.newContext({ viewport: { width: 390, height: 640 }, deviceScaleFactor: 2 });
  const phonePage = await phoneCtx.newPage();
  phonePage.on('request', (r) => { if (r.url().includes('/api/usage')) phoneUsageHits++; });
  await phonePage.goto(baseUrl, { waitUntil: 'networkidle' });
  await phonePage.waitForTimeout(150);
  assert.equal(await phonePage.locator('.topbar-usage').count(), 0);
  assert.equal(phoneUsageHits, 0);
  assert.equal(await phonePage.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false);
  await phoneCtx.close();

  assert.deepEqual(pageErrors, []);
  console.log('topbarUsage.test.mjs: all unit & Chromium checks passed');
} finally {
  if (browser) await browser.close();
  if (server) server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}
