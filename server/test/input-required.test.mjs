import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'am-input-required-'));
process.env.AM_INPUT_REQUIRED_DIR = root;
const { createInputRequiredTracker } = await import('../src/input-required.js');

const RUN = '11111111-2222-4333-8444-555555555555';
const marker = (id, cli, value = {}) => fs.writeFileSync(path.join(root, `${id}.json`), JSON.stringify({
  amId: id,
  runId: RUN,
  cli,
  kind: 'permission',
  source: `${cli}-notification`,
  at: Date.now(),
  ...value,
}));

try {
  const quiet = createInputRequiredTracker({ id: 'quiet', runId: RUN, cli: 'claude' });
  assert.equal(quiet.get(), null, 'a quiet/static terminal is not evidence');

  marker('wrong-run', 'claude', { runId: 'old-launch' });
  const wrong = createInputRequiredTracker({ id: 'wrong-run', runId: RUN, cli: 'claude' });
  assert.equal(wrong.get(), null, 'a stale launch marker is ignored');

  marker('wrong-source', 'claude', { source: 'opencode-event' });
  const wrongSource = createInputRequiredTracker({ id: 'wrong-source', runId: RUN, cli: 'claude' });
  assert.equal(wrongSource.get(), null, 'a marker source must belong to the matching CLI adapter');

  marker('claude-pane', 'claude');
  const claude = createInputRequiredTracker({ id: 'claude-pane', runId: RUN, cli: 'claude' });
  assert.equal(claude.get()?.kind, 'permission');
  claude.observeInput();
  assert.equal(claude.get(), null, 'one-shot signals clear conservatively on operator input');
  assert.equal(fs.existsSync(path.join(root, 'claude-pane.json')), false);

  let opencodeNow = Date.now();
  marker('oc-pane', 'opencode', {
    kind: 'question', source: 'opencode-event', requestId: 'que_1', at: opencodeNow,
  });
  const opencode = createInputRequiredTracker({
    id: 'oc-pane', runId: RUN, cli: 'opencode', now: () => opencodeNow,
  });
  assert.equal(opencode.get()?.kind, 'question');
  opencode.observeInput();
  assert.equal(opencode.get()?.kind, 'question', 'menu navigation cannot clear a paired OpenCode request');
  opencodeNow += 30 * 60_000 + 1;
  assert.equal(opencode.get(), null, 'a missing OpenCode close event cannot leave an unbounded marker');
  assert.equal(fs.existsSync(path.join(root, 'oc-pane.json')), false, 'expiry removes the stale paired marker');

  marker('oc-reply', 'opencode', {
    kind: 'permission', source: 'opencode-event', requestId: 'per_1',
  });
  const opencodeReply = createInputRequiredTracker({ id: 'oc-reply', runId: RUN, cli: 'opencode' });
  assert.equal(opencodeReply.get()?.kind, 'permission');
  fs.unlinkSync(path.join(root, 'oc-reply.json'));
  assert.equal(opencodeReply.get(), null, 'the paired reply/removal still clears OpenCode immediately');

  let now = 1_800_000_000_000;
  const codex = createInputRequiredTracker({ id: 'codex-pane', runId: RUN, cli: 'codex', now: () => now });
  codex.observeOutput('\x1b]9;ordinary turn complete\x07');
  assert.equal(codex.get(), null, 'ordinary notifications are ignored');
  codex.observeOutput('\x1b]9;Plan mode');
  codex.observeOutput(' prompt: choose a path\x07');
  assert.equal(codex.get()?.kind, 'question', 'a split native question signal is recognized');
  codex.observeInput();
  assert.equal(codex.get(), null);
  codex.observeOutput('\x1b]9;Approval requested: run tests\x07');
  assert.equal(codex.get()?.kind, 'permission');
  now += 30 * 60_000 + 1;
  assert.equal(codex.get(), null, 'an unpaired signal expires rather than sticking forever');

  const scripts = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'scripts');
  const hook = path.join(scripts, 'am-input-required-hook.sh');
  const baseEnv = {
    ...process.env,
    AM_ID: 'hook-pane',
    AM_RUN_ID: RUN,
    AM_INPUT_REQUIRED_DIR: root,
    AM_PANE_PID: String(process.pid),
  };
  let child = spawnSync('sh', [hook], {
    input: JSON.stringify({ hook_event_name: 'Notification', notification_type: 'permission_prompt' }),
    env: {
      ...baseEnv,
      AM_CLI: 'claude',
      CLAUDE_CODE_ENTRYPOINT: 'cli',
      CLAUDE_PID: String(process.pid),
    },
  });
  assert.equal(child.status, 0, child.stderr?.toString());
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'hook-pane.json'))).kind, 'permission');

  // Nested Claude process outside this pane's process tree is rejected.
  fs.unlinkSync(path.join(root, 'hook-pane.json'));
  child = spawnSync('sh', [hook], {
    input: JSON.stringify({ hook_event_name: 'Notification', notification_type: 'permission_prompt' }),
    env: {
      ...baseEnv,
      AM_CLI: 'claude',
      CLAUDE_CODE_ENTRYPOINT: 'cli',
      CLAUDE_PID: String(process.pid),
      AM_PANE_PID: '1',
    },
  });
  assert.equal(child.status, 0, child.stderr?.toString());
  assert.equal(fs.existsSync(path.join(root, 'hook-pane.json')), false, 'a nested Claude hook outside the pane process tree is ignored');

  console.log('input-required: all assertions passed');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
