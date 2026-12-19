// Production AM, with a second origin standing in for an external board.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chromium } from 'playwright';
import { chromiumLaunchOptions } from '../../scripts/test-chromium.mjs';
import { buildWeb, startFixtureServer } from './helpers/fixture-server.mjs';

const server = await startFixtureServer({ publicDir: buildWeb(spawnSync) });
const browser = await chromium.launch(chromiumLaunchOptions());
const board = 'https://board.example';
const marker = 'inert-test-marker';
const link = board + '/?invite=' + marker;
try {
  for (const legacy of [false, true]) {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    const requests = [], logs = [];
    page.on('request', r => requests.push({ url: r.url(), body: r.postData() || '' }));
    page.on('console', msg => logs.push(msg.text()));
    // Legacy navigation deliberately lands on the signed-out page.
    await page.route(board + '/**', route => route.fulfill({
      contentType: 'text/html',
      body: `<h1>Team board</h1><script>
        const host = new URLSearchParams(location.search).get('embed');
        window.attempts = [];
        window.reply = status => parent.postMessage({
          type: 'msgboard:sign-in', v: 1, status, attempt: attempts[0].attempt
        }, host);
        onmessage = e => {
          if (e.origin !== host) return;
          if (e.data.type === 'msgboard:ping') parent.postMessage({
            type: 'msgboard:hello', version: 1, signIn: ${legacy ? 'undefined' : 1}
          }, host);
          if (e.data.type === 'am:sign-in') attempts.push(e.data);
        };
      </script>`,
    }));
    await page.addInitScript(() => localStorage.setItem('am-active-ref', 'overview'));
    const settings = async () => {
      await page.locator('.icon-btn[title="Settings"]').first().click();
      await page.locator('.settings-navitem', { hasText: 'Boards' }).click();
      await page.locator('.boards-settings').waitFor();
    };
    await page.goto(server.origin);
    await settings();
    await page.locator('.board-add-inline input[type=text]').fill('Team');
    const input = page.locator('.board-add-inline input[type=url]');
    await input.fill(board);
    await page.locator('.board-key-warn').waitFor();
    await input.fill(link);
    await page.locator('.board-add-inline button').click();
    const banner = page.locator('.board-shell .board-signin-notice');
    await banner.waitFor();
    const frame = await page.locator('iframe[title="Team"]').elementHandle().then(el => el.contentFrame());
    if (!legacy) {
      await frame.waitForFunction(() => window.attempts?.length === 1);
      assert.ok(await frame.evaluate(code => attempts[0].code === code && attempts[0].v === 1, marker));
      await frame.evaluate(() => reply('join_required'));
      await banner.getByText('Finish joining on the board').waitFor();
      // Keep the correct source and attempt but substitute an unrelated origin.
      const attempt = await frame.evaluate(() => attempts[0].attempt);
      await page.evaluate(({ attempt, board }) => {
        const data = { type: 'msgboard:sign-in', v: 1, attempt, status: 'signed_in' };
        const source = document.querySelector('iframe[title="Team"]').contentWindow;
        dispatchEvent(new MessageEvent('message', { source, data, origin: 'https://unrelated.example' }));
        dispatchEvent(new MessageEvent('message', { source: window, data, origin: board }));
      }, { attempt, board });
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      assert.ok(await banner.isVisible());
      await frame.evaluate(() => reply('signed_in'));
      await banner.waitFor({ state: 'hidden' });
      assert.equal(await frame.evaluate(() => attempts.length), 1);
      // Closing the add popover must discard a pasted link even though the
      // board shell stays mounted.
      const addBoard = page.getByRole('button', { name: 'Add a board' });
      await addBoard.click();
      const draft = page.getByRole('dialog').getByLabel('Board URL or full link');
      await draft.fill(link);
      await draft.press('Escape');
      await addBoard.click();
      assert.ok((await draft.inputValue()) === '');
      await draft.press('Escape');
      assert.ok(!requests.some(r => r.url.includes(marker)));
    } else {
      await frame.waitForURL(url => url.searchParams.has('invite'));
      await banner.getByText('Board added — sign-in not confirmed').waitFor({ timeout: 25_000 });
      assert.equal(await banner.getByRole('link').getAttribute('href'), board);
      assert.equal(requests.filter(r => r.url.includes(marker)).length, 1);
      await page.locator('.board-tab-am').click();
      await settings();
      const notice = page.locator('.boards-settings .board-signin-notice');
      await notice.getByText('Paste link again').click();
      await notice.getByRole('textbox').waitFor();
      await notice.getByText('Dismiss').click();
      await notice.waitFor({ state: 'hidden' });
      await page.getByRole('button', { name: 'Join or sign in with link' }).click();
      await page.getByRole('textbox', { name: 'Join or sign-in link for Team' }).waitFor();
    }
    assert.ok(!requests.some(r => r.body.includes(marker) || (r.url.startsWith(server.origin) && r.url.includes(marker))));
    assert.ok(!logs.join('').includes(marker) && !server.logs().includes(marker));
    assert.ok(!JSON.stringify(await server.api('/api/boards')).includes(marker));
    await page.close();
  }
  console.log('PASS board sign-in browser handoff');
} finally {
  await browser.close();
  await server.stop();
}
