// Generic CLI deprecation UI (creatable(), DeprecatedNotice, CronSettings):
//
// Exercises the catalog-driven deprecation flow using the test-only
// `test-deprecated` CLI (`AM_TEST_DEPRECATED_CLI=1`):
//   - No new-session picker (quick-start, group cart, group `+`, new cron) offers it.
//   - Existing sessions show the `deprecated` tag in Sidebar, Overview, and
//     Settings -> Agents, and the deprecation banner in TerminalPane.
//   - Editing a saved cron that already uses the deprecated CLI preserves it.
// Run with:  node test/deprecatedCli.test.mjs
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

const DEP_ID = 'old-dep-abc123';
const prevFlag = process.env.AM_TEST_DEPRECATED_CLI;
process.env.AM_TEST_DEPRECATED_CLI = '1';
const dist = buildWeb(spawnSync, 'am-deprecated-dist-');
const server = await startFixtureServer({
  publicDir: dist, tag: 'am-deprecated-',
  seed: ({ dataDir, binDir }) => {
    fs.writeFileSync(path.join(binDir, 'test-deprecated'), '#!/bin/sh\n[ "$1" = --version ] && echo 1.0.0 && exit 0\necho "deprecated stub"; sleep 3600\n', { mode: 0o755 });
    fs.mkdirSync(path.join(dataDir, 'workspaces', 'dep'), { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'sessions.json'), JSON.stringify([{
      id: DEP_ID, name: 'old-dep', cli: 'test-deprecated', path: 'dep',
      sessionUuid: '00000000-0000-4000-8000-0000000de001', createdAt: new Date().toISOString(), everStarted: true,
    }]));
    fs.writeFileSync(path.join(dataDir, 'crons.json'), JSON.stringify([{
      id: 'cron_dep', name: 'dep-job', agent: { name: 'old-dep', cli: 'test-deprecated' }, prompt: 'Run dep-job.',
      schedule: { cron: '0 0 1 1 *', tz: 'UTC' }, runOnRestart: false, state: 'stopped',
      createdAt: '2026-10-01T00:00:00.000Z', updatedAt: '2026-10-01T00:00:00.000Z',
    }]));
  },
});
if (prevFlag === undefined) delete process.env.AM_TEST_DEPRECATED_CLI;
else process.env.AM_TEST_DEPRECATED_CLI = prevFlag;

const browser = await chromium.launch(chromiumLaunchOptions());

async function open(restore = 'overview') {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await ctx.newPage();
  await page.addInitScript((ref) => { localStorage.setItem('am-active-ref', ref); }, restore);
  await page.goto(server.origin + '/');
  await page.locator('.sidebar .row.session').first().waitFor({ timeout: 15_000 });
  return { ctx, page };
}

try {
  await check('catalog reports test-deprecated as deprecated and available', async () => {
    const dep = (await server.api('/api/clis')).find((c) => c.id === 'test-deprecated');
    assert.equal(dep?.deprecated, true);
    assert.equal(dep?.available, true);
  });

  await check('no new-session picker offers the deprecated CLI', async () => {
    const { ctx, page } = await open();
    await page.locator('.icon-btn[title="New agent or group"]').click();
    await page.locator('.quick-cli[title^="Claude Code"]').waitFor();
    assert.equal(await page.locator('.quick-cli[title^="Deprecated fixture"]').count(), 0);
    await page.locator('.quick-grp').click();
    await page.locator('.cart-row .cart-name', { hasText: 'Claude Code' }).waitFor();
    assert.equal(await page.locator('.cart-row .cart-name', { hasText: 'Deprecated fixture' }).count(), 0);
    await page.locator('.g-add').first().click();
    await page.locator('.agent-pick', { hasText: 'Claude Code' }).waitFor();
    assert.equal(await page.locator('.agent-pick', { hasText: 'Deprecated fixture' }).count(), 0);
    await ctx.close();
  });

  await check('existing session shows deprecated tag in Sidebar, Overview, Settings, and banner in pane', async () => {
    const { ctx, page } = await open();
    const row = page.locator('.sidebar .row.session').filter({ has: page.locator('.name', { hasText: /^old-dep$/ }) });
    await row.waitFor({ timeout: 10_000 });
    assert.equal(await row.locator('.deprecated-tag', { hasText: 'deprecated' }).count(), 1);
    const tile = page.locator('.ovt-tile').filter({ has: page.locator('.ovt-name', { hasText: /^old-dep$/ }) });
    await tile.waitFor({ timeout: 10_000 });
    assert.equal(await tile.locator('.deprecated-tag', { hasText: 'deprecated' }).count(), 1);
    await row.click();
    const banner = page.locator('.deprecated-banner');
    await banner.waitFor({ timeout: 10_000 });
    assert.match(await banner.innerText(), /Deprecated fixture is deprecated/);
    await page.locator('button[title="Settings"]').click();
    await page.locator('.settings-navitem', { hasText: 'Agents' }).click();
    const agentRow = page.locator('.agent-row', { hasText: 'Deprecated fixture' });
    await agentRow.waitFor({ timeout: 10_000 });
    assert.equal(await agentRow.locator('.deprecated-tag', { hasText: 'deprecated' }).count(), 1);
    await ctx.close();
  });

  await check('Cron hides deprecated CLI for new jobs but preserves it when editing an existing one', async () => {
    const { ctx, page } = await open();
    await page.locator('button[title="Settings"]').click();
    await page.locator('.settings-navitem', { hasText: 'Schedules' }).click();
    const row = page.locator('.cron-table tbody tr', { hasText: 'dep-job' });
    await row.waitFor({ timeout: 10_000 });
    assert.equal(await page.locator('.cron-clis button', { hasText: 'Deprecated fixture' }).count(), 0);
    await row.locator('.cron-name').first().click();
    const depBtn = page.locator('.cron-clis button', { hasText: 'Deprecated fixture' });
    await depBtn.waitFor({ timeout: 10_000 });
    assert.equal(await depBtn.getAttribute('aria-pressed'), 'true');
    await ctx.close();
  });
} finally {
  await browser.close();
  await server.stop();
  if (!process.env.AM_TEST_DIST) fs.rmSync(dist, { recursive: true, force: true });
}

if (failed > 0) process.exit(1);
