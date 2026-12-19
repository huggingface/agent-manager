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
const link = n => board + '/?invite=' + marker + n;

// Match the dashboard bridge. Boot and ping announce capabilities. Only am:host
// enables visibility, resetting deduplication on each new host handshake.
function dashboard(legacy, visit) {
  return `<h1>Team board</h1><input aria-label="Username"><script>
    const host = new URLSearchParams(location.search).get('embed');
    const send = data => parent.postMessage(data, host);
    window.visit = ${visit};
    window.attempts = [];
    window.pings = 0;
    window.reports = [];
    window.ready = ${legacy};
    let hosted = false, visible = false, last;
    function hello() {
      if (ready) send({ type: 'msgboard:hello', version: 1${legacy ? '' : ', signIn: 1'} });
    }
    function show(value) {
      visible = value;
      if (!hosted || last === value) return;
      last = value;
      reports.push(value);
      send({ type: 'am:switch-visible', visible: value });
    }
    function reply(status) {
      send({ type: 'msgboard:sign-in', v: 1, status, attempt: attempts.at(-1).attempt,
        error: status === 'error' ? { code: 'expired' } : undefined });
    }
    onmessage = e => {
      if (e.origin !== host || e.source !== parent) return;
      if (e.data.type === 'msgboard:ping') { pings++; hello(); }
      if (e.data.type === 'am:host') { hosted = true; last = undefined; show(visible); }
      if (e.data.type === 'am:sign-in') attempts.push(e.data);
    };
    hello();
  </script>`;
}

try {
  for (const legacy of [false, true]) {
    const page = await browser.newPage({ viewport: { width: 320, height: 568 } });
    const requests = [], logs = [], sockets = [], navigations = [];
    page.on('request', r => requests.push({ url: r.url(), body: r.postData() || '' }));
    page.on('console', msg => logs.push(msg.text()));
    page.on('websocket', ws => {
      sockets.push(ws.url());
      ws.on('framesent', f => sockets.push(String(f.payload)));
    });
    let release;
    const loading = new Promise(resolve => { release = resolve; });
    await page.route(board + '/**', async route => {
      const url = new URL(route.request().url());
      if (url.pathname === '/pending.png') {
        await loading;
        return route.fulfill({ status: 204 });
      }
      const code = url.searchParams.get('invite');
      if (code) navigations.push(code);
      const hold = url.pathname === '/starting' ? '<img src="/pending.png">' : '';
      return route.fulfill({ contentType: 'text/html', body: dashboard(legacy, navigations.length) + hold });
    });
    await page.addInitScript(() => localStorage.setItem('am-active-ref', 'overview'));
    const settings = async () => {
      await page.locator('.icon-btn[title="Settings"]').first().click();
      await page.locator('.settings-navitem', { hasText: 'Boards' }).click();
      await page.locator('.boards-settings').waitFor();
    };
    const spoof = async data => {
      await page.evaluate(({ data, board }) => {
        const source = document.querySelector('iframe[title="Team"]').contentWindow;
        dispatchEvent(new MessageEvent('message', { source, data, origin: 'https://unrelated.example' }));
        dispatchEvent(new MessageEvent('message', { source: window, data, origin: board }));
      }, { data, board });
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    };
    await page.goto(server.origin);
    await settings();
    await page.locator('.board-add-inline input[type=text]').fill('Team');
    const input = page.locator('.board-add-inline input[type=url]');
    await input.fill(board);
    await page.locator('.board-key-warn').waitFor();
    await input.fill(link(1));
    await page.locator('.board-add-inline button').click();
    const banner = page.locator('.board-shell .board-signin-notice');
    await banner.waitFor();
    const frame = await page.locator('iframe[title="Team"]').elementHandle().then(el => el.contentFrame());
    const delivered = async n => {
      if (legacy) {
        await frame.waitForFunction(n => window.visit === n && reports.length > 0, n);
        assert.ok(await frame.evaluate(() => reports.every(v => v === false)));
        assert.equal(navigations.length, n);
        assert.ok(navigations[n - 1] === marker + n);
        await banner.getByText('Finish joining or signing in on the board…').waitFor();
      } else {
        await frame.waitForFunction(n => window.attempts?.length === n, n);
        assert.ok(await frame.evaluate(({ n, marker }) => {
          const m = attempts.at(-1);
          return m.code === marker + n && m.v === 1 && typeof m.attempt === 'string'
            && new Set(attempts.map(x => x.attempt)).size === n;
        }, { n, marker }));
      }
    };
    const login = async () => {
      if (!legacy) {
        await frame.evaluate(() => reply('error'));
        await banner.getByText('This link has expired.', { exact: false }).waitFor();
      }
      await banner.getByText('Paste link again').waitFor();
      assert.equal(await banner.getByRole('link').getAttribute('href'), board);
    };
    const submit = async (container, n) => {
      await container.getByRole('textbox').fill(link(n));
      await container.getByRole('button', { name: legacy ? 'Replace link' : 'Continue' }).click();
      await delivered(n);
    };
    const finish = async () => {
      await frame.evaluate(legacy => legacy ? show(true) : reply('signed_in'), legacy);
      await banner.waitFor({ state: 'hidden' });
    };
    if (!legacy) {
      // Hold the valid hello until after a real load and ping.
      await frame.waitForFunction(() => window.pings > 0);
      await spoof({ type: 'msgboard:hello', version: 1, signIn: 1 });
      assert.equal(await frame.evaluate(() => attempts.length), 0);
      await frame.evaluate(() => { window.ready = true; hello(); });
    }
    await delivered(1);
    await login();
    const checkSize = async () => assert.ok(await banner.evaluate(el =>
      el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight
      && Array.from(el.querySelectorAll('button, a')).every(b => b.getBoundingClientRect().height >= 44)));
    await checkSize();
    await banner.getByText('Paste link again').click();
    await banner.getByRole('textbox').fill('https://different.example');
    await banner.locator('button[type=submit]').click();
    await banner.getByRole('alert').waitFor();
    await checkSize();
    await submit(banner, 2);
    if (legacy) {
      // A slow join has exactly the same visibility as a plain login page.
      const username = frame.getByRole('textbox', { name: 'Username' });
      await username.fill('draft');
      await page.waitForTimeout(12_500);
      await banner.getByText('Finish joining or signing in on the board…').waitFor();
      assert.doesNotMatch(await banner.innerText(), /not confirmed|may have been used/i);
      await banner.getByText('Paste link again').click();
      await banner.getByText('Close form').click();
      assert.equal(await username.inputValue(), 'draft');
      assert.equal(navigations.length, 2);
    } else {
      await frame.evaluate(() => reply('join_required'));
      await banner.getByText('Finish joining on the board').waitFor();
      const attempt = await frame.evaluate(() => attempts.at(-1).attempt);
      await spoof({ type: 'msgboard:sign-in', v: 1, attempt, status: 'signed_in' });
      assert.ok(await banner.isVisible());
    }
    await finish();

    // Reuse the mounted frame through both entry points on the Settings card.
    if (legacy) await frame.evaluate(() => send({ type: 'am:open' }));
    else await page.locator('.board-tab-am').click();
    await settings();
    const card = page.locator('.boards-settings .board-signin');
    await card.getByText('Join or sign in with link').click();
    await card.getByRole('textbox').fill(link(3));
    if (legacy) {
      // A new document has replaced a loaded one but hasn't fired load yet.
      // Neither its boot hello nor its answer to an early ping may release a link.
      await frame.evaluate(() => location.replace('/starting?embed=' + encodeURIComponent(host)));
      await frame.waitForFunction(() => location.pathname === '/starting' && window.reports?.length > 0);
    }
    await card.getByRole('button', { name: 'Continue' }).click();
    if (legacy) {
      await frame.waitForFunction(() => window.pings > 0);
      await frame.evaluate(() => show(true));
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      assert.equal(navigations.length, 2);
      assert.ok(await banner.isVisible());
      release();
    }
    await delivered(3);
    await login();
    await page.locator('.board-tab-am').click();
    await settings();
    await card.getByText('Paste link again').click();
    await submit(card, 4);
    await finish();

    const addBoard = page.getByRole('button', { name: 'Add a board' });
    await addBoard.click();
    const draft = page.getByRole('dialog').getByLabel('Board URL or full link');
    await draft.fill(link(5));
    await draft.press('Escape');
    await addBoard.click();
    assert.ok((await draft.inputValue()) === '');
    await draft.press('Escape');

    assert.equal(navigations.length, legacy ? 4 : 0);
    assert.ok(!requests.some(r => r.body.includes(marker)
      || (r.url.includes(marker) && (!legacy || !r.url.startsWith(board + '/embed?')))));
    assert.ok(!logs.join('').includes(marker) && !server.logs().includes(marker));
    assert.ok(!sockets.join('').includes(marker));
    assert.ok(await page.evaluate(m => !JSON.stringify([localStorage, sessionStorage]).includes(m), marker));
    assert.ok(!JSON.stringify(await server.api('/api/boards')).includes(marker));
    await page.close();
  }
  console.log('PASS board sign-in browser handoff');
} finally {
  await browser.close();
  await server.stop();
}
