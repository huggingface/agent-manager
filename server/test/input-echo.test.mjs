// The echo check that decides whether a fresh OpenCode session gets its Enter.
// Screens below are what OpenCode 1.19.6 paints for each kind of input.
// Run with: node test/input-echo.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { inputEchoedOnScreen } from '../src/runner.js';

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
