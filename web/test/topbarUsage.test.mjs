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
  await build({
    entryPoints: [path.join(webDir, 'src/lib/topbarUsage.ts')],
    outfile: libOut,
    bundle: true,
    format: 'esm',
    platform: 'neutral',
  });
  const { buildTopBarUsage, fmtBarCost, fmtResetCompact } = await import(pathToFileURL(libOut).href);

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
      quota: null,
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

  assert.equal(agy.kind, 'cost');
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

  // Empty / inactive set
  assert.equal(buildTopBarUsage({}).items.length, 0);
  assert.equal(buildTopBarUsage({}).compact, null);

  // ---- 2. Real Chromium browser verification ----
  const appBundle = path.join(tmp, 'app.js');
  await build({
    stdin: {
      contents: `
        import React, { useState } from 'react';
        import { createRoot } from 'react-dom/client';
        import TopBarUsage, { _resetTopBarUsageCache } from './src/components/TopBarUsage';
        import { AmMark, PlusGlyph, SlidersGlyph, SunGlyph, MoonGlyph } from './src/components/icons';

        function Harness() {
          const [opened, setOpened] = useState(0);
          const [theme, setTheme] = useState(() => document.documentElement.dataset.theme || 'light');
          const [mode, setMode] = useState('live');
          window.__setScenario = (nextTheme, nextMode) => {
            document.documentElement.dataset.theme = nextTheme;
            setTheme(nextTheme);
            _resetTopBarUsageCache();
            setMode(nextMode);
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
                  <button type="button" className="board-tab board-tab-add"><PlusGlyph className="board-tab-ico" /></button>
                </div>
                <TopBarUsage key={mode} onOpenUsage={() => setOpened((n) => n + 1)} fetchUsage={fetchUsage} initialDelayMs={0} />
                <div className="board-tabs-right">
                  <button type="button" className="board-tab board-tab-action"><SlidersGlyph className="board-tab-ico" /></button>
                  <button type="button" className="board-tab board-tab-action">
                    {theme === 'dark' ? <MoonGlyph className="board-tab-ico" /> : <SunGlyph className="board-tab-ico" />}
                  </button>
                </div>
              </div>
              <div style={{ marginTop: 48, padding: 16, fontSize: 12, color: 'var(--muted)' }}>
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
      const mode = url.searchParams.get('mode') === 'hot' ? 'hot' : 'live';
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ providers: mode === 'hot' ? hotSample : sample, generatedAt: new Date().toISOString() }));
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

  // Verify Antigravity 1d and 7d have equal visual weight and match quota percentage typography
  const pctStyle = await page.locator('.tu-item[data-provider="claude"] .tu-val').first().evaluate((el) => {
    const cs = getComputedStyle(el);
    return { weight: cs.fontWeight, size: cs.fontSize, color: cs.color };
  });
  const agyStyles = await page.locator('.tu-item[data-provider="antigravity"] .tu-val-cost').evaluateAll((els) =>
    els.map((el) => {
      const cs = getComputedStyle(el);
      return { text: el.textContent, weight: cs.fontWeight, size: cs.fontSize, color: cs.color };
    }),
  );
  assert.equal(agyStyles.length, 2);
  assert.equal(agyStyles[0].text, '$3.22');
  assert.equal(agyStyles[1].text, '$188');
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

  // Click opens popover with details and Full Usage button
  await page.locator('.tu-item[data-provider="claude"]').click();
  await page.locator('.tu-popover').waitFor();
  const popText = await page.locator('.tu-popover').innerText();
  assert.ok(popText.includes('Claude Code') && popText.includes('Codex') && popText.includes('Antigravity CLI'));
  assert.ok(popText.includes('4 unused hidden'));

  if (shotsDir) {
    await page.screenshot({ path: path.join(shotsDir, 'live-light-popover.png'), clip: { x: 0, y: 0, width: 1180, height: 390 } });
  }

  // Clicking Full Usage invokes onOpenUsage and closes popover
  await page.getByRole('button', { name: 'Full Usage →' }).click();
  assert.equal(await page.locator('.tu-popover').count(), 0);
  assert.equal(await page.getByTestId('opened').innerText(), '1');

  // Reopen and close with Escape
  await page.locator('.tu-item[data-provider="codex"]').click();
  await page.locator('.tu-popover').waitFor();
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('.tu-popover').count(), 0);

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
