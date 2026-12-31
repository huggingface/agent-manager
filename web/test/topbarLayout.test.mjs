// Unified top bar layout: .app.with-topbar must sit flush below the fixed
// .am-topbar without collapsing a top margin into #root/body and making the
// document vertically scrollable by --topbar-h pixels.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { chromiumLaunchOptions } from '../../scripts/test-chromium.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const css = fs.readFileSync(path.resolve(here, '../src/styles.css'), 'utf8');

const html = `<!doctype html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style></head>
<body><div id="root">
  <div class="board-tabs-bar am-topbar" role="tablist">
    <button class="board-tab board-tab-am on">AM</button>
    <div class="board-tabs-list"><button class="board-tab">Personal</button></div>
    <div class="board-tabs-right"><button class="board-tab board-tab-action">S</button></div>
  </div>
  <div class="board-shell board-hidden under-topbar"><div class="board-stage"></div></div>
  <div class="app with-topbar">
    <aside class="sidebar"><div class="brand brand-slim"><span class="brand-label">AGENTS</span></div><div class="tree"></div></aside>
    <div class="main"><div class="stage"></div><div class="zoombar">footer</div></div>
  </div>
</div></body>
</html>`;

const browser = await chromium.launch(chromiumLaunchOptions());
try {
  // Desktop: no document scroll overflow, sidebar/main start right under 31px topbar and end at viewport bottom.
  const desktop = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await desktop.setContent(html);
  await desktop.evaluate(() => window.scrollTo(0, 200));
  const d = await desktop.evaluate(() => {
    const rect = (sel) => {
      const r = document.querySelector(sel).getBoundingClientRect();
      return { top: Math.round(r.top), bottom: Math.round(r.bottom), height: Math.round(r.height) };
    };
    return {
      docScrollH: document.documentElement.scrollHeight,
      docClientH: document.documentElement.clientHeight,
      scrollY: window.scrollY,
      body: rect('body'),
      root: rect('#root'),
      topbar: rect('.am-topbar'),
      sidebar: rect('.sidebar'),
      main: rect('.main'),
    };
  });
  assert.equal(d.docScrollH, d.docClientH, `desktop document overflows vertically (${d.docScrollH} > ${d.docClientH})`);
  assert.equal(d.scrollY, 0, `desktop window scrolled to ${d.scrollY}`);
  assert.equal(d.body.top, 0);
  assert.equal(d.root.top, 0);
  assert.equal(d.topbar.top, 0);
  assert.equal(d.topbar.bottom, 31);
  assert.equal(d.sidebar.top, 31);
  assert.equal(d.sidebar.bottom, 800);
  assert.equal(d.main.top, 31);
  assert.equal(d.main.bottom, 800);
  await desktop.close();

  // Phone: fixed visual-viewport positioning with 40px topbar and no double padding offset.
  const phone = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await phone.setContent(html);
  await phone.evaluate(() => {
    document.querySelector('.app').classList.add('m-home');
    window.scrollTo(0, 200);
  });
  const p = await phone.evaluate(() => {
    const rect = (sel) => {
      const r = document.querySelector(sel).getBoundingClientRect();
      return { top: Math.round(r.top), bottom: Math.round(r.bottom), height: Math.round(r.height) };
    };
    return {
      docScrollH: document.documentElement.scrollHeight,
      docClientH: document.documentElement.clientHeight,
      scrollY: window.scrollY,
      topbar: rect('.am-topbar'),
      app: rect('.app'),
      sidebar: rect('.sidebar'),
    };
  });
  assert.equal(p.docScrollH, p.docClientH, `phone document overflows vertically (${p.docScrollH} > ${p.docClientH})`);
  assert.equal(p.scrollY, 0);
  assert.equal(p.topbar.bottom, 40);
  assert.equal(p.app.top, 40);
  assert.equal(p.app.bottom, 844);
  assert.equal(p.sidebar.top, 40);
  assert.equal(p.sidebar.bottom, 844);
  // Once provider usage loads, the phone gets a real second row. Both app and
  // embedded board move below it, and removing the strip restores the offset.
  await phone.evaluate(() => {
    const strip = document.createElement('div');
    strip.className = 'topbar-usage';
    strip.innerHTML = '<div class="tu-strip-full"><button class="tu-item">Used 5h 4% / 7d 1%</button></div>';
    document.querySelector('.am-topbar').append(strip);
  });
  const loaded = await phone.evaluate(() => ({
    bar: document.querySelector('.am-topbar').getBoundingClientRect().bottom,
    app: document.querySelector('.app').getBoundingClientRect().top,
    board: document.querySelector('.board-shell').getBoundingClientRect().top,
    scroll: document.documentElement.scrollHeight > document.documentElement.clientHeight,
  }));
  assert.equal(loaded.bar, 74);
  assert.equal(loaded.app, 74);
  assert.equal(loaded.board, 74);
  assert.equal(loaded.scroll, false);
  await phone.locator('.topbar-usage').evaluate((el) => el.remove());
  assert.equal(await phone.locator('.app').evaluate((el) => el.getBoundingClientRect().top), 40);
  await phone.close();

  console.log('PASS topbarLayout');
} finally {
  await browser.close();
}
