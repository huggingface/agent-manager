// A watch-only viewer (the board's Terminal card) never starts a stopped
// session, never takes control of the grid and never types.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'watch-'));
process.env.DATA_DIR = path.join(TMP, 'data');
fs.mkdirSync(process.env.DATA_DIR, { recursive: true });
const sessions = await import('../src/sessions.js');
const runner = await import('../src/runner.js');
sessions.init();

test('watch-only attach', { skip: !runner.ghosttyReady() && 'libghostty-vt unavailable' }, () => {
  const s = sessions.create({ name: 'w', cli: 'shell', path: 'p' });
  assert.throws(() => runner.attach(s, 60, 20, { watch: true }), { code: 'not-running' });
  assert.equal(runner.isRunning(s.id), false, 'watching did not start it');
  const owner = runner.attach(s, 100, 30);
  const watcher = runner.attach(s, 60, 20, { watch: true });
  try {
    assert.equal(owner.restore().controller, true);
    assert.equal(watcher.restore().controller, false);
    watcher.claim();
    assert.equal(watcher.restore().controller, false, 'a watcher cannot claim');
    owner.kill();
    assert.equal(watcher.restore().controller, false, 'control is not handed to a watcher');
  } finally { watcher.kill(); runner.stop(s.id); fs.rmSync(TMP, { recursive: true, force: true }); }
});
