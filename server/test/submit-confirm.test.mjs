// A prompt AM types into Codex or Claude Code must actually be submitted — or
// the send says it was not.
//
// Delivered prompts were left sitting in the composer (Codex showing
// `› [Pasted Content 1063 chars]`, a Claude pane likewise) with the session
// `waiting`, after AM pressed Enter and answered ok — several times a day,
// each fixed only by the operator pressing Enter. Against a local Codex TUI an
// Enter while it shows "Waiting for startup" does nothing; an idle pane took
// the Enter every time tried, so the cause of the real cases is not known.
//
// So for these CLIs AM reads the composer back off the screen: it waits for
// the prompt to show there and for startup to end, presses Enter, checks the
// composer no longer holds the prompt, presses once more only while it still
// visibly does, and reports a failure if that did not take either. Driven here
// through a real server and a fake TUI (fixtures/fake-submit-tui.mjs) that
// loses Enters on demand; the composer readers are checked on screens captured
// from the real CLIs.
//
// Run with:  node test/submit-confirm.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { composerShape, composerBody, promptInComposer, stillText } from '../src/runner.js';
import { CLIS } from '../src/config.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
let failed = 0;
const check = (what, fn) => {
  try { fn(); console.log(`  ok  ${what}`); } catch (e) {
    failed++; console.log(`  FAIL ${what}\n       ${e.message.split('\n')[0]}`);
  }
};

// ---- reading the composer: the input guard's own locator (composerShape) ----
const SCREENS = JSON.parse(fs.readFileSync(path.join(HERE, 'fixtures/input-lines.json'), 'utf8'));
const body = (snap) => { const shape = composerShape(snap); return shape && (shape.located || shape.marked) ? composerBody(shape) : null; };
const snap = (rows, cursorRow, cursorCol) => ({ cursorRow, cursorCol, isAltScreen: false, visibleLines: rows.map((text, row) => ({ row, text })) });
console.log('\n# composers, read with the input guard\'s locator');
for (const cli of ['claude', 'codex']) {
  check(`${cli} (captured screens): typed text is the composer's body, an empty one has none`, () => {
    assert.equal(body(SCREENS[cli].typed), 'half typed thought');
    assert.equal(body(SCREENS[cli].empty), '');
  });
}
check('a placeholder wrapped over two rows of a narrow pane is read whole', () => {
  // Codex at 20 columns, cursor after the placeholder on the second row.
  const b = body(snap(['  >_ OpenAI Codex', '› [Pasted Content 1', '169 chars]'], 2, 10));
  assert.equal(b.replace(/\s+/g, ''), '[PastedContent1169chars]');
});
check('a cursor on a line that opens with no prompt marker is not a composer', () => {
  assert.equal(body(snap(['  Resuming session…', ''], 0, 19)), null);
});
// codex-cli 0.162.1 shows a paste under 1000 chars as its text, not a
// placeholder: 791 chars over four lines took eleven rows at 100 columns, and
// a blank line in a paste is a blank row. The cursor sits at the end of it.
// Read from the bottom, as the input guard does, neither was a composer, and
// a delivered prompt was never confirmed. Screens captured from the real TUI
// (paths shortened).
const CODEX = CLIS.find((c) => c.id === 'codex').confirmSubmit;
const inComposer = (s, text) => promptInComposer(s, CODEX, text);
const CUT = '[message from carbon-video-lead:] Lead here (carbon-video-lead). First full cut of the Carbon-X film is ready for ONE round of blunt feedback.\n'
  + `Video: /data/workspaces/carbon-video/edit/carbon-x-v2.mp4 (30.4 s). Contact sheet every 0.5 s is next to it. ${'Please look at pacing, the type treatment and whether the ending lands. '.repeat(7)}\n`
  + 'Answer in under 150 words.\nThanks!';
const CUT_ROWS = [
  '› [message from carbon-video-lead:] Lead here (carbon-video-lead). First full cut of the Carbon-X',
  '  film is ready for ONE round of blunt feedback.',
  '  Video: /data/workspaces/carbon-video/edit/carbon-x-v2.mp4 (30.4 s). Contact sheet every 0.5 s is',
  '  next to it. Please look at pacing, the type treatment and whether the ending lands. Please look',
  '  at pacing, the type treatment and whether the ending lands. Please look at pacing, the type',
  '  treatment and whether the ending lands. Please look at pacing, the type treatment and whether the',
  '  ending lands. Please look at pacing, the type treatment and whether the ending lands. Please look',
  '  at pacing, the type treatment and whether the ending lands. Please look at pacing, the type',
  '  treatment and whether the ending lands.',
  '  Answer in under 150 words.',
  '  Thanks!'];
const FOOTER = ['', '  GPT-6.1-Sol default · /data/workspaces/w', '                                                    ⚠ 1 warning · f2 to view'];
const CODEX_TALL = ['  >_ OpenAI Codex (v0.162.1)', '', '', ...CUT_ROWS, ...FOOTER];
const BLANKS = '[message from x:] Para one.\n\nPara two is here.\n\n- a\n- b';
const CODEX_BLANKS = ['  >_ OpenAI Codex (v0.162.1)', '', '', '› [message from x:] Para one.', '', '  Para two is here.', '', '  - a', '  - b', ...FOOTER];
check('codex 0.162: a prompt shown as eleven rows of text is seen in the composer', () => {
  assert.equal(inComposer(snap(CODEX_TALL, 13, 9), CUT).holds, true);
  assert.equal(body(snap(CODEX_TALL, 13, 9)), null, 'the input guard\'s reading changed');
});
check('codex 0.162: blank rows inside a pasted prompt do not end the composer', () => {
  assert.equal(inComposer(snap(CODEX_BLANKS, 8, 5), BLANKS).holds, true);
});
check('codex 0.162: a tall composer scrolled to its tail (↑ on its top row) is seen', () => {
  // 100x14: Codex shows the last rows of the prompt and marks the top one.
  const rows = ['  >_ OpenAI Codex (v0.162.1)', '',
    '› ending lands. Please look at pacing, the type treatment and whether the ending lands. Please look↑',
    '  at pacing, the type treatment and whether the ending lands. Please look at pacing, the type',
    '  treatment and whether the ending lands.', '  Answer in under 150 words.', '  Thanks!', ...FOOTER];
  assert.equal(inComposer(snap(rows, 6, 9), CUT).holds, true);
});
check('codex 0.162: an empty composer after the submit reads as empty', () => {
  const r = inComposer(snap(['  >_ OpenAI Codex (v0.162.1)', '', ...CUT_ROWS, '• Working (0s • esc to interrupt)', '', '› Ask Codex to do anything', ...FOOTER], 15, 2), CUT);
  assert.deepEqual(r, { body: '', holds: false });
});
// Review of #222: walking up past blank rows to "some › row" took the prompt
// echoed in the transcript for the composer, and an Enter went into a dialog.
check('a dialog below the same prompt echoed in the transcript is not a composer holding it', () => {
  const rows = ['  >_ OpenAI Codex (v0.162.1)', '', ...CUT_ROWS, '• Worked for 0s', '',
    '  Choose a directory', '  1. Use session directory', '  2. Use current directory'];
  assert.equal(inComposer(snap(rows, rows.length - 1, 26), CUT).holds, false);
});
check('nor is a stale placeholder in the transcript above a dialog', () => {
  const rows = ['› [Pasted Content 1080 chars]', '• Worked for 0s', '', '  Choose a directory', '  1. Use session directory', '  2. Use current directory'];
  assert.equal(inComposer(snap(rows, 5, 26), 'x'.repeat(1080)).holds, false);
});
check('nor a transcript echo with no composer under it', () => {
  const rows = ['  >_ OpenAI Codex (v0.162.1)', '', ...CUT_ROWS, '', '• Working (3s • esc to interrupt)', '', ''];
  assert.equal(inComposer(snap(rows, rows.length - 1, 0), CUT).holds, false);
});
check('nor a cursor above the bottom-most marker, or a menu below the cursor', () => {
  assert.equal(inComposer(snap(CODEX_TALL, 3, 5), CUT).holds, false);
  const menu = ['  >_ OpenAI Codex (v0.162.1)', '', ...CUT_ROWS, '', '  1. Allow', '  2. Deny'];
  assert.equal(inComposer(snap(menu, 13, 9), CUT).holds, false);
});
// Second review of #222: a tail of the prompt is only enough where Codex has
// marked the composer scrolled, and a prompt that mentions the startup notice
// is not the notice.
const CHOICES = 'Explain these choices:\n1. Use session directory\n2. Use current directory';
check('a numbered dialog matching the prompt\'s last lines is not the composer', () => {
  const rows = ['  >_ OpenAI Codex (v0.162.1)', '', '  Choose a directory', '› 1. Use session directory', '  2. Use current directory'];
  assert.equal(inComposer(snap(rows, 4, 26), CHOICES).holds, false);
  // A prompt that is nothing but those options reads the same as the menu:
  // text cannot tell them apart, so the Enter decides (submitConfirmed).
  assert.equal(inComposer(snap(rows, 4, 26), '1. Use session directory\n2. Use current directory').holds, true);
});
check('a tail of the prompt without Codex\'s ↑ is not enough; the same rows marked ↑ are', () => {
  const rows = ['  >_ OpenAI Codex (v0.162.1)', '', '› at pacing, the type treatment and whether the ending lands. Please look at pacing, the type',
    '  treatment and whether the ending lands.', '  Answer in under 150 words.', '  Thanks!', ...FOOTER];
  assert.equal(inComposer(snap(rows, 5, 9), CUT).holds, false);
  rows[2] += '↑';
  assert.equal(inComposer(snap(rows, 5, 9), CUT).holds, true);
});
check('the startup notice is removed only in its own trailing form, never from the prompt', () => {
  const asked = 'What does Waiting for startup mean?';
  assert.equal(inComposer(snap([`› ${asked}`, ...FOOTER], 0, asked.length + 2), asked).holds, true);
  const row = '› [Pasted Content 1080 chars]   Waiting for startup  · esc cancel';
  assert.equal(inComposer(snap([row, ...FOOTER], 0, row.length), 'x'.repeat(1080)).holds, true);
});
// What the retry Enter compares (stillText): only known noise is ignored.
check('screens compared around an Enter: only the spinner cell and Codex\'s elapsed token are noise', () => {
  const same = (a, b) => stillText(a, CODEX) === stillText(b, CODEX);
  assert.ok(same('• Working (3s • esc to interrupt)\n› hi', '◦ Working (1m 04s • esc to interrupt)\n› hi'));
  assert.ok(same('⠋ Loading\n› hi', '⠙ Loading\n› hi'));
  assert.ok(!same('Step 1 of 2\n› Continue', 'Step 2 of 2\n› Continue'));
  assert.ok(!same('Step 1 of 2 (esc to interrupt)\n› Continue', 'Step 2 of 2 (esc to interrupt)\n› Continue'));
  assert.ok(!same('• Working (3s • esc to interrupt) 1 of 2', '• Working (3s • esc to interrupt) 2 of 2'));
  assert.ok(!same('• Working (3s • esc to interrupt)', '• Thinking (3s • esc to interrupt)'));
});
check('the placeholder must be the whole composer, and other text is not the prompt', () => {
  assert.equal(inComposer(snap(['› [Pasted Content 1080 chars]', ...FOOTER], 0, 30), 'x'.repeat(1080)).holds, true);
  assert.equal(inComposer(snap(['› [Pasted Content 1080 chars] and more', ...FOOTER], 0, 39), 'x'.repeat(1080)).holds, false);
  assert.equal(inComposer(snap(['› something else entirely', ...FOOTER], 0, 25), CUT).holds, false);
});

// ---- and the whole path, through a real server and a fake TUI ----
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'submit-confirm-'));
const DATA_DIR = path.join(root, 'data'); fs.mkdirSync(DATA_DIR, { recursive: true });
const PUBLIC_DIR = path.join(root, 'public'); fs.mkdirSync(PUBLIC_DIR);
fs.writeFileSync(path.join(PUBLIC_DIR, 'index.html'), '<html>fixture</html>');
const FAKE_DIR = path.join(root, 'fake'); fs.mkdirSync(FAKE_DIR);
const read = (f) => { try { return fs.readFileSync(path.join(FAKE_DIR, f), 'utf8').split('\n').filter(Boolean); } catch { return []; } };
const setMode = (m) => {
  fs.writeFileSync(path.join(FAKE_DIR, 'mode'), JSON.stringify(m));
  for (const f of ['enters', 'submitted']) fs.rmSync(path.join(FAKE_DIR, f), { force: true });
};

const freePort = () => new Promise((resolve) => {
  const srv = net.createServer();
  srv.listen(0, '127.0.0.1', () => { const { port } = srv.address(); srv.close(() => resolve(String(port))); });
});
const PORT = await freePort();
const API = `http://127.0.0.1:${PORT}`;
// An allowlist, not process.env: inside a Space the shell exports live agent
// state paths that a child must never inherit.
const inherited = Object.fromEntries(['PATH', 'LANG', 'TZ'].filter((k) => process.env[k] !== undefined).map((k) => [k, process.env[k]]));
const home = path.join(root, 'home'); fs.mkdirSync(home);
const backend = spawn('node', ['src/index.js'], {
  cwd: path.join(HERE, '..'), stdio: ['ignore', 'pipe', 'pipe'],
  env: { ...inherited, HOME: home, PORT, DATA_DIR, PUBLIC_DIR, AM_BASHRC: '/nonexistent', SPACE_HOST: '',
    AM_ALLOW_MISSING_ORIGIN: '1', AM_SUBMIT_CONFIRM_TIMEOUT_MS: '1500', AM_PASTE_SHOWN_TIMEOUT_MS: '3000', AM_STARTUP_WAIT_MS: '8000',
    // The cool-off schedule, short (8 s in all after the 3 s first window),
    // and a first readiness window short enough for a slow boot to miss it.
    AM_PROMPT_RETRY_SCHEDULE_MS: '500,1000,1500,2000,3000', AM_INPUT_READY_TIMEOUT_MS: '3000', AM_INPUT_READY_QUIET_MS: '1000',
    // One command: the pane runs `exec <run>`, and the login shell may drop
    // a fixture's PATH, so the interpreter is named absolutely.
    AM_TEST_SUBMIT_CMD: `env FAKE_DIR=${FAKE_DIR} ${process.execPath} ${path.join(HERE, 'fixtures', 'fake-submit-tui.mjs')}` },
});
let logs = '';
backend.stdout.on('data', (d) => { logs += d; });
backend.stderr.on('data', (d) => { logs += d; });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { try { if (await fn()) return true; } catch {} await sleep(150); }
  return false;
};
const post = (p, body) => fetch(API + p, { method: 'POST',
  headers: { 'content-type': 'application/json', 'x-am-request': '1' },
  body: body === undefined ? undefined : JSON.stringify(body) });
const sessionOf = async (id) => (await (await fetch(`${API}/api/sessions`)).json()).find((x) => x.id === id);
const PROMPT = `[message from manager:] **Review PR #197**\n${'Check the install page and report. '.repeat(30)}`;
const openPane = async (name, cols = 100) => {
  const made = await (await post('/api/sessions', { cli: 'test-submit', name, path: '.' })).json();
  const ws = new WebSocket(`${API.replace('http', 'ws')}/ws?session=${made.id}&cols=${cols}&rows=30`, { headers: { 'x-am-request': '1' } });
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  await sleep(2500);
  return { id: made.id, ws };
};

try {
  if (!await until(() => fetch(`${API}/api/health`).then((r) => r.ok), 60_000)) throw new Error(`server did not start:\n${logs.slice(-1200)}`);
  await post('/api/welcome/seen');
  let pane = await openPane('fake-codex');
  const send = async () => { const r = await post(`/api/sessions/${pane.id}/input`, { text: PROMPT }); return { status: r.status, body: await r.json().catch(() => ({})) }; };

  console.log('\n# a TUI that takes the first Enter');
  setMode({});
  const ok = await send();
  check('the prompt is submitted once, with one Enter', () => {
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(read('submitted').length, 1);
    assert.deepEqual(read('enters'), ['with-text'], 'no second Enter after a submit that took');
  });

  console.log('\n# a TUI that swallows the first Enter');
  setMode({ swallow: 1 });
  const retried = await send();
  check('AM notices the prompt is still in the composer, presses again, and it is submitted', () => {
    assert.equal(retried.status, 200, JSON.stringify(retried.body));
    assert.equal(read('submitted').length, 1, 'submitted exactly once');
    assert.deepEqual(read('enters'), ['with-text', 'with-text']);
  });

  console.log('\n# a TUI that draws the paste late and loses an Enter before that');
  setMode({ paintMs: 900 });
  const late = await send();
  check('AM waits for the paste to show before pressing Enter', () => {
    assert.equal(late.status, 200, JSON.stringify(late.body));
    assert.equal(read('submitted').length, 1);
    assert.deepEqual(read('enters'), ['with-text'], 'Enter pressed before the paste was drawn');
  });

  console.log('\n# a TUI still starting up (Codex "Waiting for startup")');
  setMode({ startMs: 2000 });
  const booting = await send();
  check('AM waits for startup to finish, then submits with one Enter', () => {
    assert.equal(booting.status, 200, JSON.stringify(booting.body));
    assert.equal(read('submitted').length, 1);
    assert.deepEqual(read('enters'), ['with-text'], 'Enter pressed while it was still starting');
  });

  // codex-cli 0.162.1 forms of a delivered prompt (fixtures/fake-submit-tui.mjs).
  // Each on a pane of its own: a case that fails leaves its prompt unsent,
  // and the next send would then be refused for that instead.
  const sendText = async (text) => { const r = await post(`/api/sessions/${pane.id}/input`, { text }); return { status: r.status, body: await r.json().catch(() => ({})) }; };
  const fresh = async (name, cols) => { pane.ws.close(); pane = await openPane(name, cols); };
  const WORDS = 'please look at pacing, the type treatment and whether the ending lands. ';
  const MID = `[message from carbon-video-lead:] Lead here. First full cut is ready.\n${WORDS.repeat(9)}\nAnswer in under 150 words.\nThanks!`;
  console.log('\n# a multi-line prompt under 1000 chars, shown as text over eleven rows');
  await fresh('fake-codex-tall');
  setMode({});
  const tall = await sendText(MID);
  check('is seen in the composer and submitted with one Enter', () => {
    assert.ok(MID.length < 1000);
    assert.equal(tall.status, 200, JSON.stringify(tall.body));
    assert.equal(read('submitted').length, 1);
    assert.deepEqual(read('enters'), ['with-text']);
  });
  await fresh('fake-codex-tall-retry');
  setMode({ swallow: 1 });
  const tallRetry = await sendText(MID);
  check('and when its first Enter is lost, AM still sees it there and presses again', () => {
    assert.equal(tallRetry.status, 200, JSON.stringify(tallRetry.body));
    assert.equal(read('submitted').length, 1);
    assert.deepEqual(read('enters'), ['with-text', 'with-text']);
  });

  console.log('\n# a short prompt with blank lines in it');
  await fresh('fake-codex-blanks');
  setMode({});
  const blanks = await sendText('[message from x:] Para one.\n\nPara two is here.\n\n- a\n- b');
  check('the blank rows do not hide it: submitted with one Enter', () => {
    assert.equal(blanks.status, 200, JSON.stringify(blanks.body));
    assert.equal(read('submitted').length, 1);
    assert.deepEqual(read('enters'), ['with-text']);
  });

  console.log('\n# a single-line prompt over 1000 chars');
  // Wide enough that the typed line fits the rows main's reader could follow:
  // what is tested is the Enter after it, not finding it.
  await fresh('fake-codex-long-line', 200);
  setMode({});
  const LINE = `[message from lead:] ${WORDS.repeat(16)}END`;
  const single = await sendText(LINE);
  check('goes in as a paste, so one Enter submits it instead of becoming a newline', () => {
    assert.ok(LINE.length > 1000 && !LINE.includes('\n'));
    assert.equal(single.status, 200, JSON.stringify(single.body));
    assert.deepEqual(read('enters'), ['with-text'], 'the first Enter did not submit it');
    assert.deepEqual(read('submitted'), [JSON.stringify(`[Pasted Content ${LINE.length} chars]`)]);
  });

  console.log('\n# a prompt with an end-of-paste marker inside it');
  await fresh('fake-codex-paste-mark');
  setMode({});
  const MARKED = `[message from x:] ${WORDS.repeat(16)}\nthe marker \x1b[201~ is in the middle.\nLast line.`;
  const marked = await sendText(MARKED);
  check('it cannot end the paste early: the prompt arrives as one paste, less the marker', () => {
    assert.equal(marked.status, 200, JSON.stringify(marked.body));
    assert.deepEqual(read('submitted'), [JSON.stringify(`[Pasted Content ${MARKED.length - 6} chars]`)]);
    assert.deepEqual(read('enters'), ['with-text']);
  });

  console.log('\n# a prompt whose last lines read like the dialog its Enter opens');
  await fresh('fake-codex-choices');
  setMode({ dialog: true });
  const choices = await sendText(CHOICES);
  check('the dialog is not the composer: the send fails, and no Enter goes into it', () => {
    assert.equal(choices.status, 409, `answered ${choices.status}: ${JSON.stringify(choices.body)}`);
    assert.equal(choices.body.code, 'input-not-submitted');
    assert.deepEqual(read('enters'), ['with-text'], 'an Enter was pressed into the dialog');
  });

  // Third review of #222: an Enter that opens a dialog showing the prompt's own
  // words as its selected option must not get a second one.
  console.log('\n# an Enter that opens a choice whose selected label is the prompt');
  await fresh('fake-codex-select');
  setMode({ dialog: 'select' });
  const selectSend = await sendText('Continue');
  check('the screen changed, so no second Enter: the send fails for the operator to look', () => {
    assert.equal(selectSend.status, 409, `answered ${selectSend.status}: ${JSON.stringify(selectSend.body)}`);
    assert.equal(selectSend.body.code, 'input-not-submitted');
    assert.deepEqual(read('enters'), ['with-text'], 'an Enter was pressed into the dialog');
    assert.match(String(selectSend.body.error || ''), /neither an empty composer nor the session working/);
  });

  // Fourth review: only known noise is ignored when comparing the screens. A
  // digit that changes is a change.
  console.log('\n# an Enter that moves a step counter and keeps the prompt selected');
  await fresh('fake-codex-steps');
  setMode({ dialog: 'steps' });
  const steps = await sendText('Continue');
  check('"Step 1 of 2" becoming "Step 2 of 2" is a change: no second Enter', () => {
    assert.equal(steps.status, 409, `answered ${steps.status}: ${JSON.stringify(steps.body)}`);
    assert.equal(steps.body.code, 'input-not-submitted');
    assert.deepEqual(read('enters'), ['with-text'], 'an Enter was pressed into the confirmation');
  });

  // Fifth review: on a row that says "esc to interrupt", only Codex's exact
  // elapsed token is noise, not every number.
  console.log('\n# the same, with the counter on a row that says "esc to interrupt"');
  await fresh('fake-codex-steps-busy');
  setMode({ dialog: 'steps', stepTail: ' (esc to interrupt)' });
  const stepsBusy = await sendText('Continue');
  check('"Step 1 of 2 (esc to interrupt)" becoming "Step 2 of 2 (…)" is a change: no second Enter', () => {
    assert.equal(stepsBusy.status, 409, `answered ${stepsBusy.status}: ${JSON.stringify(stepsBusy.body)}`);
    assert.equal(stepsBusy.body.code, 'input-not-submitted');
    assert.deepEqual(read('enters'), ['with-text'], 'an Enter was pressed into the confirmation');
  });

  console.log('\n# a prompt that is a numbered list');
  await fresh('fake-codex-numbered');
  setMode({});
  const numbered = await sendText('1. Review code\n2. Run tests');
  check('is a prompt, not a menu: submitted with one Enter', () => {
    assert.equal(numbered.status, 200, JSON.stringify(numbered.body));
    assert.deepEqual(read('enters'), ['with-text']);
    assert.equal(read('submitted').length, 1);
  });

  console.log('\n# a prompt that mentions the startup notice');
  await fresh('fake-codex-mentions-startup');
  setMode({});
  const t0 = Date.now();
  const mention = await sendText('What does Waiting for startup mean?');
  const took = Date.now() - t0;
  check('is the prompt, not the notice: submitted with one Enter, without waiting for a startup', () => {
    assert.equal(mention.status, 200, JSON.stringify(mention.body));
    assert.deepEqual(read('enters'), ['with-text']);
    assert.equal(read('submitted').length, 1);
    assert.ok(took < 5000, `took ${took} ms`);
  });

  console.log('\n# a dialog drawn below the same prompt, already echoed in the conversation');
  for (const [what, text] of [['eleven rows', MID], ['two lines', '[message from x:] Status?\nOne line is enough.']]) {
    await fresh('fake-codex-echo-dialog');
    setMode({});
    const first = await sendText(text);
    setMode({ dialog: 'plain' });
    const again = await sendText(text);
    check(`(${what}) the echo is not the composer: the send fails, and no Enter goes into the dialog`, () => {
      assert.equal(first.status, 200, JSON.stringify(first.body));
      assert.equal(again.status, 409, `answered ${again.status}: ${JSON.stringify(again.body)}`);
      assert.equal(again.body.code, 'input-not-submitted');
      assert.deepEqual(read('enters'), ['with-text'], 'an Enter was pressed into the dialog');
      assert.equal(read('submitted').length, 0);
    });
  }

  console.log('\n# a narrow pane, where the placeholder wraps over two rows');
  pane.ws.close();
  pane = await openPane('fake-codex-narrow', 20);
  setMode({ swallow: 1 });
  const narrow = await send();
  check('the wrapped placeholder is still seen: the swallowed Enter is retried and the prompt submitted', () => {
    assert.equal(narrow.status, 200, JSON.stringify(narrow.body));
    assert.equal(read('submitted').length, 1, 'nothing was submitted');
    assert.deepEqual(read('enters'), ['with-text', 'with-text']);
  });

  console.log('\n# an Enter that opens a dialog over the composer instead of submitting');
  pane.ws.close();
  pane = await openPane('fake-codex-dialog');
  setMode({ dialog: true });
  const modal = await send();
  check('is not a submit: the send fails, and no second Enter goes into the dialog', () => {
    assert.equal(modal.status, 409, `answered ${modal.status}: ${JSON.stringify(modal.body)}`);
    assert.equal(modal.body.code, 'input-not-submitted');
    assert.equal(read('submitted').length, 0);
    assert.deepEqual(read('enters'), ['with-text'], 'an Enter was pressed into the dialog');
  });

  console.log('\n# a paste painted after the first window: re-checked on the cool-off schedule');
  for (const paintMs of [5000, 9000]) {
    await fresh(`fake-codex-late-${paintMs}`);
    setMode({ paintMs });
    const t0 = Date.now();
    const late = await send();
    check(`(${paintMs} ms) AM types once, re-reads the composer, and presses Enter exactly once when it shows`, () => {
      assert.equal(late.status, 200, JSON.stringify(late.body));
      assert.ok(Date.now() - t0 >= paintMs, 'answered before the prompt could have shown');
      assert.equal(read('submitted').length, 1);
      assert.deepEqual(read('enters'), ['with-text'], 'an Enter before the paste showed, or more than one');
    });
  }
  check('each re-check is logged', () => assert.match(logs, /prompt not in the composer yet; re-check 3\/5/));

  console.log('\n# a paste that never shows within the schedule');
  await fresh('fake-codex-late');
  setMode({ paintMs: 60000 });
  const unseen = await send();
  check('is not reported delivered, and AM presses no Enter into a screen it could not read', () => {
    assert.equal(unseen.status, 409, `answered ${unseen.status}: ${JSON.stringify(unseen.body)}`);
    assert.equal(unseen.body.code, 'input-not-confirmed');
    assert.equal(read('submitted').length, 0);
    assert.deepEqual(read('enters'), [], 'an Enter was pressed without the prompt in view');
    assert.match(logs, /never showed in the composer after 5 re-checks/);
  });
  const red = (await sessionOf(pane.id)).deliveryError;
  check('the session is marked red with the reason, who sent it and when', () => {
    assert.equal(red?.code, 'input-not-confirmed');
    assert.equal(red.retries, 5);
    assert.equal(red.from, 'the operator');
    assert.ok(!Number.isNaN(Date.parse(red.at)));
    assert.match(red.summary, /^Prompt from the operator not delivered \(input-not-confirmed, 5 retries\): the text may be on its input line/);
  });
  const behind = await send();
  check('and the line is marked unsent: the next send is refused, not glued on', () => {
    assert.equal(behind.status, 409);
    assert.equal(behind.body.code, 'input-line-busy');
  });
  const stillRed = (await sessionOf(pane.id)).deliveryError?.at;
  check('a refused send leaves the red mark as it was', () => assert.equal(stillRed, red.at));
  pane.ws.send(JSON.stringify({ t: 'i', d: '\x15' }));   // the operator clears the line by hand
  const cleared = await until(async () => !(await sessionOf(pane.id)).deliveryError, 3000);
  check('the operator typing in the pane clears the red mark', () => assert.ok(cleared));
  // Review of #266: the red mark and the unsent-line refusal must agree. The
  // operator cleared the line with Ctrl+U (no Enter): no red, so not refused.
  setMode({});
  await sleep(300);
  const afterClear = await send();
  check('and once the operator has cleared the line by hand, the next send is not refused', () => {
    assert.equal(afterClear.status, 200, JSON.stringify(afterClear.body));
    assert.equal(read('submitted').length, 1);
    assert.deepEqual(read('enters'), ['with-text']);
  });

  console.log('\n# a dialog drawn instead of the typed prompt');
  await fresh('fake-codex-paste-dialog');
  setMode({ pasteDialog: true });
  const t1 = Date.now();
  const asked = await send();
  const askedMs = Date.now() - t1;
  await sleep(1000);
  check('the re-check stops at the dialog: the send fails and no Enter is ever pressed', () => {
    assert.equal(asked.status, 409, `answered ${asked.status}: ${JSON.stringify(asked.body)}`);
    assert.equal(asked.body.code, 'input-not-confirmed');
    assert.deepEqual(read('enters'), [], 'an Enter went into the dialog');
    assert.ok(askedMs < 6000, `kept waiting on a dialog for ${askedMs} ms`);
    assert.match(logs, /a dialog is on the screen — giving up, no Enter/);
  });
  const viewer = await (await post('/api/sessions', { cli: 'test-submit', name: 'board-viewer', path: '.' })).json();
  const listed = (await (await fetch(`${API}/api/agents?from=${viewer.id}`)).json()).agents?.find((a) => a.id === pane.id);
  check('GET /api/agents carries the failed delivery, so a sender can see what to re-deliver', () => {
    assert.equal(listed?.deliveryError?.code, 'input-not-confirmed');
  });
  const dismissed = await post(`/api/sessions/${pane.id}/delivery-error/dismiss`);
  const afterDismiss = (await sessionOf(pane.id)).deliveryError ?? null;
  check('dismissing it clears the red mark', () => { assert.equal(dismissed.status, 200); assert.equal(afterDismiss, null); });

  console.log('\n# a second prompt while the first is between re-checks');
  await fresh('fake-codex-pending');
  setMode({ paintMs: 6000 });
  const firstP = send();
  await sleep(4200);                     // past the 3 s first window, before 6 s
  const second = await sendText('[message from y:] second prompt');
  const first = await firstP;
  check('is refused (input-line-busy), and only the first is typed and submitted', () => {
    assert.equal(second.status, 409, `answered ${second.status}: ${JSON.stringify(second.body)}`);
    assert.equal(second.body.code, 'input-line-busy');
    assert.match(String(second.body.error || ''), /still being delivered/);
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(read('submitted').length, 1);
    assert.deepEqual(read('enters'), ['with-text']);
    assert.ok(!read('submitted')[0].includes('second prompt'), 'the second prompt was glued on');
  });

  console.log('\n# a second prompt during the first window');
  await fresh('fake-codex-first-window');
  setMode({ paintMs: 2000 });
  const inWindowP = send();
  await sleep(600);
  const t2 = Date.now();
  const early = await sendText('[message from y:] too early');
  const earlyMs = Date.now() - t2;
  const inWindow = await inWindowP;
  check('is refused at once (input-line-busy), not held until the first one ends', () => {
    assert.equal(early.status, 409, `answered ${early.status}: ${JSON.stringify(early.body)}`);
    assert.equal(early.body.code, 'input-line-busy');
    assert.ok(earlyMs < 1000, `took ${earlyMs} ms to refuse`);
    assert.equal(inWindow.status, 200, JSON.stringify(inWindow.body));
    assert.equal(read('submitted').length, 1);
  });

  console.log('\n# an agent whose curl gave up sends the same prompt again');
  await fresh('fake-codex-dupe');
  setMode({ paintMs: 5000 });
  const agentSend = (text, extra = {}) => post(`/api/agents/${pane.id}/prompt?from=${viewer.id}`, { text, ...extra })
    .then(async (r) => ({ status: r.status, body: await r.json().catch(() => ({})) }));
  const firstAgentP = agentSend('status, please\nbriefly');
  await sleep(1500);
  const again = await agentSend('status, please\nbriefly');
  const firstAgent = await firstAgentP;
  check('the same text while the first is still pending waits for it, and is not typed again', () => {
    assert.equal(firstAgent.status, 200, JSON.stringify(firstAgent.body));
    assert.equal(again.status, 200, JSON.stringify(again.body));
    assert.equal(again.body.duplicate, 'pending', JSON.stringify(again.body));
    assert.equal(read('submitted').length, 1, 'the prompt was delivered more than once');
    assert.deepEqual(read('enters'), ['with-text']);
  });
  setMode({});
  const repeat = await agentSend('status, please\nbriefly');
  check('the same text after it landed, with no requestId, is a new prompt and is typed', () => {
    assert.equal(repeat.status, 200, JSON.stringify(repeat.body));
    assert.equal(repeat.body.duplicate, undefined, JSON.stringify(repeat.body));
    assert.equal(read('submitted').length, 1);
    assert.deepEqual(read('enters'), ['with-text']);
  });
  setMode({});
  const keyed = await agentSend('yes', { requestId: 'req-1' });
  const keyedAgain = await agentSend('yes', { requestId: 'req-1' });
  const otherKey = await agentSend('yes', { requestId: 'req-2' });
  check('the same requestId after delivery is not typed again; a new requestId is', () => {
    assert.equal(keyed.status, 200, JSON.stringify(keyed.body));
    assert.equal(keyed.body.duplicate, undefined);
    assert.equal(keyedAgain.status, 200, JSON.stringify(keyedAgain.body));
    assert.equal(keyedAgain.body.duplicate, 'delivered', JSON.stringify(keyedAgain.body));
    assert.equal(otherKey.status, 200, JSON.stringify(otherKey.body));
    assert.equal(otherKey.body.duplicate, undefined);
    assert.equal(read('submitted').length, 2, 'req-1 once and req-2 once');
  });

  console.log('\n# the session stops during the re-check, after the text was typed');
  await fresh('fake-codex-stopped-recheck');
  setMode({ paintMs: 60000 });
  const stoppedP = send();
  await sleep(4500);                      // in the re-check
  await post(`/api/sessions/${pane.id}/stop`);
  const stopped = await stoppedP;
  await sleep(300);
  const stoppedMark = (await sessionOf(pane.id)).deliveryError;
  check('the red reason says the text was typed, not "nothing was typed"', () => {
    assert.equal(stopped.status, 409, JSON.stringify(stopped.body));
    assert.equal(stopped.body.code, 'input-not-ready');
    assert.equal(stoppedMark?.typed, true);
    assert.match(stoppedMark.summary, /typed but never confirmed/);
    assert.doesNotMatch(stoppedMark.summary, /nothing was typed/);
  });

  console.log('\n# a stopped session woken by the prompt, busy for longer than the readiness window');
  pane.ws.close();
  setMode({ bootBusyMs: 6000 });
  const asleep = await (await post('/api/sessions', { cli: 'test-submit', name: 'fake-codex-slow-boot', path: '.' })).json();
  const woken = await post(`/api/sessions/${asleep.id}/input`, { text: PROMPT });
  const wokenBody = await woken.json().catch(() => ({}));
  check('the delivery is retried until it is ready, then submitted once', () => {
    assert.equal(woken.status, 200, JSON.stringify(wokenBody));
    assert.equal(wokenBody.started, true);
    assert.match(logs, /not ready for input; retry 1\/5/);
    assert.equal(read('submitted').length, 1);
    assert.deepEqual(read('enters'), ['with-text']);
  });

  console.log('\n# a stopped session that stays busy past every retry');
  setMode({ bootBusyMs: 13000 });
  const stuckBoot = await (await post('/api/sessions', { cli: 'test-submit', name: 'fake-codex-stuck-boot', path: '.' })).json();
  const neverReady = await post(`/api/sessions/${stuckBoot.id}/input`, { text: PROMPT });
  const neverReadyBody = await neverReady.json().catch(() => ({}));
  const notReadyMark = (await sessionOf(stuckBoot.id)).deliveryError;
  check('fails input-not-ready after the schedule, nothing typed, and the session is marked red', () => {
    assert.equal(neverReady.status, 409, JSON.stringify(neverReadyBody));
    assert.equal(neverReadyBody.code, 'input-not-ready');
    assert.deepEqual(read('enters'), []);
    assert.equal(notReadyMark?.code, 'input-not-ready');
    assert.equal(notReadyMark.retries, 5);
  });
  await sleep(4000);                      // the boot finishes
  const later = await post(`/api/sessions/${stuckBoot.id}/input`, { text: PROMPT });
  const laterBody = await later.json().catch(() => ({}));
  const afterLater = (await sessionOf(stuckBoot.id)).deliveryError ?? null;
  check('a later prompt delivered to it clears the red mark', () => {
    assert.equal(later.status, 200, JSON.stringify(laterBody));
    assert.equal(read('submitted').length, 1);
    assert.equal(afterLater, null);
  });
  setMode({});
  pane = await openPane('fake-codex-2');

  console.log('\n# a TUI that swallows every Enter AM sends');
  setMode({ swallow: 5 });
  const stuck = await send();
  check('the send fails instead of answering ok', () => {
    assert.equal(stuck.status, 409, `answered ${stuck.status}: ${JSON.stringify(stuck.body)}`);
    assert.equal(stuck.body.code, 'input-not-submitted');
    assert.equal(read('submitted').length, 0);
    assert.equal(read('enters').length, 2, 'exactly one retry');
    assert.match(String(stuck.body.error || ''), /did not submit it/);
  });
  const next = await send();
  check('and the next send is refused, not glued onto the unsent prompt', () => {
    assert.equal(next.status, 409, `answered ${next.status}: ${JSON.stringify(next.body)}`);
    assert.match(String(next.body.error || ''), /unsent text/);
  });
  pane.ws.close();
} catch (error) {
  failed++; console.log(`  FAIL no unexpected exception\n       ${error.stack}`);
} finally {
  backend.kill('SIGTERM');
  await new Promise((r) => { backend.once('exit', r); setTimeout(r, 2000); });
  fs.rmSync(root, { recursive: true, force: true });
}
if (failed) { console.log(`\n${failed} check(s) failed\n${logs.slice(-1500)}`); process.exit(1); }
console.log('\nsubmit-confirm: all checks passed');
