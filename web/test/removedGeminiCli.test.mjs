// Removed Gemini CLI in the real browser UI:
//
// - Gemini CLI is absent from the quick-start launcher, group cart, contextual
//   group `+` picker, Settings -> Agents, Usage panel, and Cron picker.
// - Antigravity CLI remains available in the launcher, Settings -> Agents, and Cron.
// - A historical `cli: "gemini"` session left in `sessions.json` renders with a
//   distinct unavailable-CLI glyph (no `/logos/gemini.png` 404) and `removed`
//   tag in the sidebar and Overview, and opening its pane shows a non-retriable
//   removal message instead of looping on network retries.
// - Editing a legacy `cli: "gemini"` cron job does not silently switch it to
//   Claude Code: it leaves the type unselected, displays a removal notice, and
//   requires an explicit replacement pick before enabling "Update job".
// Run with:  node test/removedGeminiCli.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { chromium } from 'playwright';
import { chromiumLaunchOptions } from '../../scripts/test-chromium.mjs';
import { startFixtureServer, buildWeb } from './helpers/fixture-server.mjs';

let failed = 0;
const check = async (what, fn) => {
  try { await fn(); console.log(`  ok  ${what}`); } catch (e) {
    failed++;
    console.log(`  FAIL ${what}\n       ${String(e && e.message || e).split('\n').slice(0, 3).join('\n       ')}`);
  }
};

const GEMINI_ID = 'old-gemini-abc123';
const dist = buildWeb(spawnSync, 'am-removed-gemini-dist-');
const server = await startFixtureServer({
  publicDir: dist, tag: 'am-removed-gemini-',
  seed: ({ dataDir, binDir }) => {
    fs.writeFileSync(path.join(binDir, 'agy'), '#!/bin/sh\n[ "$1" = --version ] && echo "agy 1.5.2" && exit 0\nsleep 3600\n', { mode: 0o755 });
    fs.mkdirSync(path.join(dataDir, 'workspaces', 'gem'), { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'sessions.json'), JSON.stringify([{
      id: GEMINI_ID, name: 'old-gemini', cli: 'gemini', path: 'gem',
      sessionUuid: '00000000-0000-4000-8000-0000000ge001', createdAt: new Date().toISOString(), everStarted: true,
    }]));
    fs.writeFileSync(path.join(dataDir, 'crons.json'), JSON.stringify([{
      id: 'cron_legacy_gem', name: 'legacy-gem-job', agent: { name: 'old-gemini', cli: 'gemini' },
      prompt: 'Run legacy job.', schedule: { cron: '0 9 * * *', tz: 'UTC' },
      runOnRestart: false, state: 'stopped',
      createdAt: '2026-10-01T00:00:00.000Z', updatedAt: '2026-10-01T00:00:00.000Z',
    }]));
  },
});
const browser = await chromium.launch(chromiumLaunchOptions());

async function open(restore = 'overview') {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  const errors = [];
  const logo404s = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('response', (res) => {
    if (res.status() === 404 && res.url().includes('/logos/')) logo404s.push(res.url());
  });
  await page.addInitScript((ref) => { localStorage.setItem('am-active-ref', ref); }, restore);
  await page.goto(server.origin + '/');
  await page.locator('.sidebar .row.session').first().waitFor({ timeout: 15_000 });
  return { ctx, page, errors, logo404s };
}

try {
  await check('historical cli: "gemini" session renders cleanly with removed tag and distinct glyph (no 404)', async () => {
    const { ctx, page, errors, logo404s } = await open();
    const row = page.locator('.sidebar .row.session').filter({ has: page.locator('.name', { hasText: /^old-gemini$/ }) });
    await row.waitFor({ timeout: 10_000 });
    assert.equal(await row.locator('.deprecated-tag', { hasText: 'removed' }).count(), 1);
    assert.equal(await row.locator('[aria-label="gemini (unavailable)"]').count(), 1);
    assert.equal(await row.locator('img[src*="shell.png"]').count(), 0);
    const tile = page.locator('.ovt-tile').filter({ has: page.locator('.ovt-name', { hasText: /^old-gemini$/ }) });
    await tile.waitFor({ timeout: 10_000 });
    assert.equal(await tile.locator('.deprecated-tag', { hasText: 'removed' }).count(), 1);
    assert.equal(errors.length, 0, `unexpected page errors: ${errors.join('; ')}`);
    assert.deepEqual(logo404s, [], `unexpected logo 404s: ${logo404s.join(', ')}`);
    await ctx.close();
  });

  await check('opening the legacy cli: "gemini" pane shows non-retriable removal notice (no network pause)', async () => {
    const { ctx, page, errors } = await open(`s:${GEMINI_ID}`);
    // Ensure terminal mode is active so the WS attach refusal path runs.
    const termBtn = page.locator('button[title*="Terminal"], button[aria-label*="Terminal"]').first();
    if (await termBtn.count()) await termBtn.click().catch(() => {});
    const banner = page.locator('.deprecated-banner');
    await banner.waitFor({ timeout: 10_000 });
    assert.match(await banner.innerText(), /no longer supported/i);
    const status = page.locator('.term-exit[role="status"]');
    await status.waitFor({ timeout: 10_000 });
    const statusText = await status.innerText();
    assert.match(statusText, /no longer supported/i);
    assert.doesNotMatch(statusText, /Terminal connection paused/i);
    await page.waitForTimeout(800);
    assert.doesNotMatch(await status.innerText(), /Terminal connection paused/i);
    assert.equal(errors.length, 0, `unexpected page errors: ${errors.join('; ')}`);
    await ctx.close();
  });

  await check('quick-start launcher, group cart, and group + offer Antigravity CLI and no Gemini CLI', async () => {
    const { ctx, page } = await open();
    await page.locator('.icon-btn[title="New agent or group"]').click();
    await page.locator('.quick-cli[title^="Antigravity"]').waitFor({ timeout: 10_000 });
    assert.equal(await page.locator('.quick-cli[title^="Gemini"]').count(), 0);
    await page.locator('.quick-grp').click();
    await page.locator('.cart-row .cart-name', { hasText: 'Antigravity CLI' }).waitFor();
    assert.equal(await page.locator('.cart-row .cart-name', { hasText: 'Gemini' }).count(), 0);
    await page.locator('.g-add').first().click();
    await page.locator('.agent-pick', { hasText: 'Antigravity CLI' }).waitFor({ timeout: 10_000 });
    assert.equal(await page.locator('.agent-pick', { hasText: 'Gemini' }).count(), 0);
    await ctx.close();
  });

  await check('Settings -> Agents lists Antigravity CLI and no Gemini CLI', async () => {
    const { ctx, page } = await open();
    await page.locator('button[title="Settings"]').click();
    await page.locator('.settings-navitem', { hasText: 'Agents' }).click();
    await page.locator('.agent-row .ar-name', { hasText: 'Antigravity CLI' }).waitFor({ timeout: 10_000 });
    assert.equal(await page.locator('.agent-row .ar-name', { hasText: 'Gemini' }).count(), 0);
    await ctx.close();
  });

  await check('Usage panel has Antigravity CLI and no Gemini CLI card', async () => {
    const { ctx, page } = await open();
    await page.route('**/api/usage*', (route) => route.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({ providers: {}, generatedAt: new Date().toISOString() }),
    }));
    await page.locator('button[title="Settings"]').click();
    await page.locator('.settings-navitem', { hasText: 'Usage' }).click();
    await page.locator('.usage-card').first().waitFor({ timeout: 10_000 });
    assert.equal(await page.locator('.usage-card .usage-head', { hasText: 'Antigravity CLI' }).count(), 1);
    assert.equal(await page.locator('.usage-card .usage-head', { hasText: 'Gemini' }).count(), 0);
    await ctx.close();
  });

  await check('editing a legacy cli: "gemini" cron requires an explicit replacement instead of auto-selecting Claude', async () => {
    const { ctx, page } = await open();
    await page.locator('button[title="Settings"]').click();
    await page.locator('.settings-navitem', { hasText: 'Schedules' }).click();
    const row = page.locator('.cron-table tbody tr', { hasText: 'legacy-gem-job' });
    await row.waitFor({ timeout: 10_000 });
    assert.equal(await page.locator('.cron-clis button', { hasText: 'Gemini' }).count(), 0);
    await row.locator('.cron-name').first().click();
    // No agent button may be silently selected (specifically not Claude Code).
    assert.equal(await page.locator('.cron-clis button[aria-pressed="true"]').count(), 0);
    assert.match(await page.locator('.cron-form').innerText(), /Saved agent type "gemini" was removed/);
    const submit = page.locator('.cron-form-actions button[type="submit"]');
    assert.equal(await submit.isDisabled(), true, 'Update job must stay disabled until a replacement is chosen');
    await page.locator('.cron-clis button', { hasText: 'Antigravity CLI' }).click();
    assert.equal(await submit.isDisabled(), false);
    await submit.click();
    await page.locator('.cron-table tbody tr', { hasText: 'legacy-gem-job' }).locator('td.cron-type[title="Antigravity CLI"]').waitFor({ timeout: 10_000 });
    await ctx.close();
  });
} finally {
  await browser.close();
  await server.stop();
  if (!process.env.AM_TEST_DIST) fs.rmSync(dist, { recursive: true, force: true });
}

if (failed > 0) process.exit(1);
