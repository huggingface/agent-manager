// The echo check that decides whether a fresh OpenCode session gets its Enter.
// Screens below are what OpenCode 1.19.6 paints for each kind of input.
// Run with: node test/input-echo.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { inputEchoedOnScreen, rowsNearCursor } from '../src/runner.js';

const box = (...rows) => rows.map((r) => `  ┃  ${r}`).join('\n');

test('a single typed line is found on the screen', () => {
  assert.equal(inputEchoedOnScreen('say pong', box('say pong', '', 'Build · Big Pickle'), {}), true);
  assert.equal(inputEchoedOnScreen('say pong', box('Ask anything…', '', 'Build · Big Pickle'), {}), false);
});

test('a paste of several lines is shown as a placeholder, and that counts', () => {
  const prompt = ['[message from board: Personal]', 'From: leandro', 'Channel: dm', '', 'Hi! Reply with one sentence.', 'Reply in the thread.'].join('\n');
  const screen = box('[Pasted ~6 lines]', '', 'Build · Big Pickle');
  assert.equal(inputEchoedOnScreen(prompt, screen, { paste: true }), true);
  // the placeholder says nothing about text that was typed, not pasted
  assert.equal(inputEchoedOnScreen('one typed line that is not on the screen', screen, { paste: false }), false);
});

test('text painted over two rows matches across the composer border', () => {
  const prompt = 'first line of the prompt that is long enough\nsecond line ends here';
  const screen = box('first line of the prompt that is long enough', 'second line ends here', '', 'Build · Big Pickle');
  assert.equal(inputEchoedOnScreen(prompt, screen, { paste: true }), true);
});

test('an empty or unrelated screen is not an echo', () => {
  assert.equal(inputEchoedOnScreen('hello there', '', { paste: true }), false);
  assert.equal(inputEchoedOnScreen('hello there', box('starting opencode'), { paste: true }), false);
});

// Review finding: the echo must be new, and must be this paste's own.
test('a placeholder left in the history is not an echo of a new paste', () => {
  const prompt = ['a', 'b', 'c', 'd', 'e', 'f'].join('\n');
  const history = `  [Pasted ~6 lines]\n  some answer\n${box('Ask anything…', '', 'Build · Big Pickle')}`;
  // only the status line repainted: same placeholder as before, empty composer
  assert.equal(inputEchoedOnScreen(prompt, history.replace('Big Pickle', 'Big Pickle  1.2s'), { paste: true, before: history }), false);
  // the paste lands: a second placeholder appears, in the composer
  const landed = history.replace('Ask anything…', '[Pasted ~6 lines]');
  assert.equal(inputEchoedOnScreen(prompt, landed, { paste: true, before: history }), true);
});

test('a placeholder with another line count is not this paste', () => {
  const prompt = ['a', 'b', 'c', 'd'].join('\n');
  assert.equal(inputEchoedOnScreen(prompt, box('[Pasted ~6 lines]'), { paste: true }), false);
  assert.equal(inputEchoedOnScreen(prompt, box('[Pasted ~4 lines]'), { paste: true }), true);
  // two lines are painted as text, never as a placeholder
  assert.equal(inputEchoedOnScreen('x\ny', box('[Pasted ~2 lines]'), { paste: true }), false);
});

test('text already on the screen before typing is not an echo', () => {
  const before = `  say pong\n  pong\n${box('Ask anything…')}`;
  assert.equal(inputEchoedOnScreen('say pong', before, { before }), false);
  assert.equal(inputEchoedOnScreen('say pong', before.replace('Ask anything…', 'say pong'), { before }), true);
});

test('words must stay apart: "foo bar" is not found in "foobar"', () => {
  assert.equal(inputEchoedOnScreen('foo bar', box('foobar')), false);
  assert.equal(inputEchoedOnScreen('foo bar', box('foo', 'bar')), true);
  // a long word cut by the composer's edge still matches
  assert.equal(inputEchoedOnScreen('abcdefghij', box('abcde', 'fghij')), true);
});

// Second review: history that scrolls into view must not count, and a paste must be seen even when an identical
// placeholder scrolled out at the same moment. Both follow from reading only the rows at the cursor.
const snap = (rows, cursorRow) => ({ cursorRow, visibleLines: rows.map((text, row) => ({ row, text })) });

test('only the rows at the cursor are read', () => {
  const prompt = ['a', 'b', 'c', 'd', 'e', 'f'].join('\n');
  const tail = ['  ┃  Ask anything…', '  ┃', '  ┃  Build · Big Pickle'];
  const filler = Array.from({ length: 14 }, (_, i) => `  answer line ${i}`);
  // before: no placeholder anywhere; after: one scrolled into the history, far above an empty composer
  const before = snap([...filler, ...filler, ...tail], 28);
  const after = snap(['  [Pasted ~6 lines]', ...filler, ...filler.slice(1), ...tail], 28);
  assert.equal(inputEchoedOnScreen(prompt, rowsNearCursor(after), { paste: true, before: rowsNearCursor(before) }), false);
  // an identical placeholder leaves the history while the paste lands in the composer
  const b2 = snap(['  [Pasted ~6 lines]', ...filler, ...filler.slice(1), ...tail], 28);
  const a2 = snap([...filler, ...filler, '  ┃  [Pasted ~6 lines]', ...tail.slice(1)], 28);
  assert.equal(inputEchoedOnScreen(prompt, rowsNearCursor(a2), { paste: true, before: rowsNearCursor(b2) }), true);
});

test('a screen without a readable cursor is read whole', () => {
  assert.equal(rowsNearCursor(null), null);
  assert.equal(rowsNearCursor({ visibleLines: [{ row: 0, text: 'x' }] }), null);
});
