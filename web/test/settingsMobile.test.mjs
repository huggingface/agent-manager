// The settings page on a phone, in a real browser.
//
// Two things here are invariants rather than taste, and both were reported by
// the operator ("all over the place on mobile"):
//
//   1. ONE horizontal gutter. The header, the section tabs and the page body
//      start on the same rail. This is easy to break by accident because two
//      elements can each contribute padding — `.main` gives every pane 12px and
//      `.settings-page` adds its own — and the result is not a broken layout,
//      just a body sitting 12px inside its own chrome, which is exactly the
//      "not nicely aligned" that was reported.
//   2. In a narrow pane a setting's control sits UNDER its label, and at desktop
//      width it is back beside it. The stacking comes from a container query on
//      the pane, so a change to the pane's width or padding can silently move
//      the breakpoint.
//
// The real SettingsView against a stubbed api module, so the fixture can hold
// the states worth measuring.
// Run with:  node test/settingsMobile.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { chromiumLaunchOptions } from '../../scripts/test-chromium.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB = path.join(HERE, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'settings-mobile-'));
const bundle = path.join(tmp, 'app.js');

// `export *` first, then the overrides: the named exports below win, and
// everything else (whatever SkillsEditor/UsagePanel import) still resolves.
const stub = path.join(tmp, 'api-stub.ts');
fs.writeFileSync(stub, `
export * from ${JSON.stringify(path.join(WEB, 'src/api.ts'))};
const cfg = {
  artifacts: { enabled: true, space: 'me/artifacts', visibility: 'public' },
  jobs: { askAboveUsd: 5 },
  archive: { after: 'month' },
  revive: { enabled: true, days: 3, continue: true },
};
export const getConfig = () => Promise.resolve(structuredClone(cfg));
export const saveConfig = () => Promise.resolve({ ok: true });
export const getSecrets = () => Promise.resolve({ detected: ['HF_TOKEN', 'A_DIFFERENT_AND_MUCH_LONGER_NAME_FOR_A_VARIABLE'], notes: { HF_TOKEN: 'Hub access.' } });
export const saveSecrets = () => Promise.resolve({ ok: true });
export const checkUpdate = () => Promise.resolve({ ok: true, canUpdate: true, behind: true, current: 'abc1234', latest: 'def5678' });
export const runUpdate = () => Promise.resolve({ ok: true });
export const relaunchSpace = () => Promise.resolve({ ok: true });
export const getPushKey = () => Promise.resolve({ publicKey: '' });
export const subscribePush = () => Promise.resolve({ ok: true });
export const unsubscribePush = () => Promise.resolve({ ok: true });
export const sendTestNotification = () => Promise.resolve({ sent: 0 });
`);

await build({
  stdin: {
    resolveDir: WEB,
    loader: 'tsx',
    contents: `
      import React from 'react';
      import { createRoot } from 'react-dom/client';
      import SettingsView from './src/components/SettingsView.tsx';
      import SettingsShell from './src/components/SettingsShell.tsx';

      const clis = [
        { id: 'claude', label: 'Claude Code', color: '#d97757', available: true, ready: true, version: '2.1.232' },
        { id: 'antigravity', label: 'Antigravity CLI', color: '#3186ff', available: true, ready: false, version: '1.5.2', setup: 'Set GEMINI_API_KEY.' },
      ];
      const info = { dataDir: '/data', home: '/data/home', spaceId: 'me/space', ghostty: true, canRelaunch: true };
      // The shell (Back, title, tabs) and the page are two components in the
      // app too: App mounts the shell at once and the page's code on demand.
      function App() {
        const [page, setPage] = React.useState('general');
        const [theme, setTheme] = React.useState('light');
        return (
          <SettingsShell page={page} onPage={setPage} onClose={() => {}} onShowWelcome={() => {}}>
            <SettingsView page={page} onClose={() => {}}
              theme={theme} onTheme={setTheme} clis={clis} info={info}
              demoMode={false} onToggleDemo={() => {}} />
          </SettingsShell>
        );
      }
      createRoot(document.getElementById('root')).render(<App />);
    `,
  },
  outfile: bundle,
  bundle: true,
  format: 'iife',
  platform: 'browser',
  logLevel: 'error',
  plugins: [{
    name: 'stub-api',
    setup(b) { b.onResolve({ filter: /(^|\/)\.\.?\/api$/ }, () => ({ path: stub })); },
  }],
});

const css = fs.readFileSync(path.join(WEB, 'src/styles.css'), 'utf8');
let failed = 0;
const check = (what, fn) => {
  try { fn(); console.log(`  ok  ${what}`); } catch (e) {
    failed++;
    console.log(`  FAIL ${what}\n       ${e.message.split('\n')[0]}`);
  }
};

const browser = await chromium.launch(chromiumLaunchOptions());
const open = async (width) => {
  const page = await browser.newPage({ viewport: { width, height: 900 } });
  await page.setContent(`<style>${css}</style><div id="root"></div>`);
  await page.addScriptTag({ path: bundle });
  await page.waitForFunction(() => !!document.querySelector('.setting-row .cfg-ctl'));   // settings painted
  return page;
};

async function checkUpdates(page) {
  assert.equal(await page.locator('.settings-page > h3').first().innerText(), 'Theme');
  assert.equal(await page.locator('#pref-theme + h3').innerText(), 'Updates');
  for (const [id, action, warning, confirm, status] of [
    ['update-app', 'Update Agent Manager', /overwrite any edits/, 'Replace code and rebuild', /Agent Manager is updating/],
    ['update-clis', 'Update all CLIs', /interrupt all running sessions/, 'Reboot and update CLIs', /reinstalling the CLIs/],
  ]) {
    const row = page.locator('#' + id);
    const button = row.getByRole('button', { name: action, exact: true });
    const box = await button.boundingBox();
    assert.ok(box.y >= 0 && box.y + box.height <= page.viewportSize().height, action + ' visible on open');
    await button.click();
    await row.getByText(warning).waitFor();
    await row.getByRole('button', { name: confirm, exact: true }).waitFor();
    assert.ok(await page.locator('.settings-main').evaluate(m => m.scrollWidth === m.clientWidth));
    await row.getByRole('button', { name: 'Cancel' }).click();
    await button.waitFor();
    // Both endpoints are stubbed. Check that each confirmation runs its own action.
    await button.click();
    await row.getByRole('button', { name: confirm, exact: true }).click();
    await page.getByText(status).waitFor();
  }
}

try {
  for (const width of [320, 390]) {
    const page = await open(width);
    await checkUpdates(page);
    const m = await page.evaluate(() => {
      const left = (sel) => {
        const el = document.querySelector(sel);
        return el ? Math.round(el.getBoundingClientRect().left) : null;
      };
      const main = document.querySelector('.settings-main');
      const row = [...document.querySelectorAll('.setting-row')].find((r) => r.querySelector('.cfg-ctl'));
      const label = row.querySelector('.s-label').getBoundingClientRect();
      const ctl = row.querySelector('.cfg-ctl').getBoundingClientRect();
      return {
        menu: left('.settings-menu'),
        heading: left('.settings-page h2'),
        label: Math.round(label.left),
        control: Math.round(ctl.left),
        scroll: main.scrollWidth,
        client: main.clientWidth,
        stacked: ctl.top >= label.bottom,
      };
    });

    console.log(`a phone at ${width}px`);
    check(`one gutter: menu button, heading, label and control all start at x=${m.menu}`,
      () => assert.deepEqual(
        { heading: m.heading, label: m.label, control: m.control },
        { heading: m.menu, label: m.menu, control: m.menu },
      ));
    check('nothing hangs past the scroller', () => assert.equal(m.scroll, m.client));
    check('a control sits under its label, not beside it', () => assert.ok(m.stacked));
    await page.getByRole('button', { name: 'Settings menu' }).click();
    const rail = await page.locator('.settings-navitem').first().boundingBox();
    check('the menu shares the page gutter', () => assert.equal(rail.x, m.heading));
    await page.getByRole('searchbox').fill('hf_token');
    await page.getByRole('searchbox').press('Enter');
    await page.waitForSelector('#secret-HF_TOKEN:focus');
    const labelsAbove = await page.locator('.secret-desc').evaluateAll(els =>
      els.every(el => el.labels[0]?.getBoundingClientRect().bottom <= el.getBoundingClientRect().top));
    const fields = await page.locator('.secret-desc').evaluateAll(els =>
      els.map(el => [el.offsetLeft, el.offsetWidth, el.offsetHeight]));
    check('names above equal-size description fields', () => {
      assert.ok(labelsAbove);
      assert.equal(fields.length, 2);
      assert.deepEqual(fields[0], fields[1]);
    });
    await page.keyboard.type('/');
    const focused = await page.locator('#secret-HF_TOKEN:focus').count();
    check('typing / in a description leaves focus in the field', () => assert.equal(focused, 1));
    for (const label of ['Agents', 'Artifacts & compute', 'Maintenance']) {
      await page.getByRole('button', { name: 'Settings menu' }).click();
      await page.getByRole('button', { name: label, exact: true }).click();
      const overflow = await page.locator('.settings-main').evaluate(m => m.scrollWidth - m.clientWidth);
      check(label + ' is within the scroller', () => assert.equal(overflow, 0));
    }
    assert.equal(await page.locator('#update-app, #update-clis').count(), 0);
    await page.getByRole('button', { name: 'Settings menu' }).click();
    await page.getByRole('searchbox').fill('updates');
    await page.getByRole('searchbox').press('Enter');
    await page.waitForSelector('#update-app:focus');
    assert.equal(await page.locator('.settings-page h2').innerText(), 'Preferences');
    await page.close();
    console.log('');
  }

  // The stacking is a container query on the pane: at desktop width the two
  // columns must come back, or every row would be twice as tall for nothing.
  const page = await open(1200);
  await checkUpdates(page);
  await page.keyboard.press('/');
  await page.keyboard.type('update clis');
  await page.keyboard.press('Enter');
  await page.waitForSelector('#update-clis:focus');
  await page.getByRole('button', { name: 'System' }).click();
  assert.equal(await page.locator('.theme-options [aria-pressed=true]').innerText(), 'System');
  await page.keyboard.press('/');
  await page.getByRole('searchbox').fill('Hub access');
  await page.getByText('No settings found').waitFor();
  await page.getByRole('searchbox').press('Escape');
  await page.getByRole('button', { name: 'Preferences' }).click();
  const d = await page.evaluate(() => {
    const row = [...document.querySelectorAll('.setting-row')].find((r) => r.querySelector('.cfg-ctl'));
    const label = row.querySelector('.s-label').getBoundingClientRect();
    const ctl = row.querySelector('.cfg-ctl').getBoundingClientRect();
    const main = document.querySelector('.settings-main');
    return { beside: ctl.top < label.bottom, right: Math.round(ctl.right), rowRight: Math.round(row.getBoundingClientRect().right), scroll: main.scrollWidth, client: main.clientWidth };
  });
  console.log('a desktop at 1200px');
  check('the control is beside its label again', () => assert.ok(d.beside));
  check('and still ends on the row\'s right rail', () => assert.ok(Math.abs(d.right - d.rowRight) <= 3, `${d.right} vs ${d.rowRight}`));
  check('nothing hangs past the scroller', () => assert.equal(d.scroll, d.client));
  await page.close();
} finally {
  await browser.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(failed ? `\n${failed} failed` : '\nsettings-mobile: ok');
process.exit(failed ? 1 : 0);
