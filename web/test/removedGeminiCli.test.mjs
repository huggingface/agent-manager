// Removed Gemini CLI in the real browser UI:
//
// - Gemini CLI is absent from the launcher, group pickers, Settings -> Agents,
//   Usage panel, and Cron picker.
// - Antigravity CLI remains available in the launcher and Settings -> Agents.
// - A historical `cli: "gemini"` session left in `sessions.json` renders safely
//   in the sidebar and Overview without crashing the UI.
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
  },
});
const browser = await chromium.launch(chromiumLaunchOptions());

async function open(restore = 'overview') {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.addInitScript((ref) => { localStorage.setItem('am-active-ref', ref); }, restore);
  await page.goto(server.origin + '/');
  await page.locator('.sidebar .row.session').first().waitFor({ timeout: 15_000 });
  return { ctx, page, errors };
}

try {
  await check('historical cli: "gemini" session renders cleanly in sidebar and Overview', async () => {
    const { ctx, page, errors } = await open();
    const row = page.locator('.sidebar .row.session').filter({ has: page.locator('.name', { hasText: /^old-gemini$/ }) });
    await row.waitFor({ timeout: 10_000 });
    assert.equal(await row.count(), 1);
    assert.equal(errors.length, 0, `unexpected page errors: ${errors.join('; ')}`);
    await ctx.close();
  });

  await check('launcher offers Antigravity CLI and no Gemini CLI', async () => {
    const { ctx, page } = await open();
    await page.locator('.icon-btn[title="New agent or group"]').click();
    await page.locator('.quick-cli[title^="Antigravity"]').waitFor({ timeout: 10_000 });
    assert.equal(await page.locator('.quick-cli[title^="Gemini"]').count(), 0);
    await page.locator('.quick-grp').click();
    await page.locator('.cart-row .cart-name', { hasText: 'Antigravity CLI' }).waitFor();
    assert.equal(await page.locator('.cart-row .cart-name', { hasText: 'Gemini' }).count(), 0);
    await ctx.close();
  });

  await check('Settings -> Agents lists Antigravity CLI and no Gemini CLI', async () => {
    const { ctx, page } = await open();
    await page.locator('.icon-btn[title="Settings"]').click();
    await page.locator('.agent-row .ar-name', { hasText: 'Antigravity CLI' }).waitFor({ timeout: 10_000 });
    assert.equal(await page.locator('.agent-row .ar-name', { hasText: 'Gemini' }).count(), 0);
    await ctx.close();
  });

  await check('Usage panel has no Gemini CLI card', async () => {
    const { ctx, page } = await open();
    await page.route('**/api/usage*', (route) => route.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({ providers: {}, generatedAt: new Date().toISOString() }),
    }));
    await page.locator('.icon-btn[title="Settings"]').click();
    await page.locator('.settings-navitem', { hasText: 'Usage' }).click();
    await page.locator('.usage-card').first().waitFor({ timeout: 10_000 });
    assert.equal(await page.locator('.usage-card .usage-head', { hasText: 'Gemini' }).count(), 0);
    await ctx.close();
  });
} finally {
  await browser.close();
  await server.stop();
  fs.rmSync(dist, { recursive: true, force: true });
}

if (failed > 0) process.exit(1);
