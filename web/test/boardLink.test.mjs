// External board URL key detection (with/without ?invite=), invite extraction,
// and CSS regression guard for the vertical .board-sub-box .board-link-ext row.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(here, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'am-boardlink-test-'));
const out = path.join(tmp, 'boardLink.mjs');

try {
  await build({
    entryPoints: [path.join(webDir, 'src/lib/boardLink.ts')],
    outfile: out,
    bundle: true,
    format: 'esm',
    platform: 'neutral',
  });
  const { parseBoardInput, boardInputKeyStatus, extractBoardInviteToken } = await import(pathToFileURL(out).href);

  // Space ids stay intact until the server looks up the canonical host.
  for (const input of ['HuggingFaceSwarms/msgboard', 'https://huggingface.co/spaces/HuggingFaceSwarms/msgboard/']) {
    const space = parseBoardInput(input);
    assert.equal(space.ok, true);
    assert.equal(space.cleanUrl, 'HuggingFaceSwarms/msgboard');
    assert.equal(space.suggestedName, 'msgboard');
    assert.equal(space.origin, null);
    assert.equal(space.inviteCode, null);
  }
  const hubInvite = parseBoardInput('https://huggingface.co/spaces/org/team-board?invite=abc123#fragment');
  assert.equal(hubInvite.cleanUrl, 'org/team-board');
  assert.equal(hubInvite.inviteCode, 'abc123');
  const direct = parseBoardInput('https://boards.example.org/team/embed/?invite=abc123');
  assert.equal(direct.cleanUrl, 'https://boards.example.org/team');
  assert.equal(direct.suggestedName, 'boards.example.org');
  assert.equal(direct.inviteCode, 'abc123');
  for (const invalid of ['owner', 'org/x/y', 'a/..', 'a/%2Fb', 'org/team?invite=x',
    'javascript:alert(1)', 'http://huggingface.co/spaces/a/b', 'https://user@huggingface.co/spaces/a/b',
    'https://huggingface.co/spaces/org/board/files', 'https://huggingface.co/models/org/board']) {
    assert.equal(parseBoardInput(invalid).ok, false, invalid);
  }

  // 1. URL with ?invite= key attached
  const withKey = parseBoardInput('https://team-board.hf.space/?invite=abc_123-XY');
  assert.equal(withKey.ok, true);
  assert.equal(withKey.hasKey, true);
  assert.equal(withKey.inviteCode, 'abc_123-XY');
  assert.equal(withKey.cleanUrl, 'https://team-board.hf.space');
  assert.equal(boardInputKeyStatus('https://team-board.hf.space/?invite=abc_123-XY'), 'with-key');

  // 2. Plain board URL without ?invite= key attached
  const noKey = parseBoardInput('https://team-board.hf.space/embed');
  assert.equal(noKey.ok, true);
  assert.equal(noKey.hasKey, false);
  assert.equal(noKey.inviteCode, null);
  assert.equal(noKey.cleanUrl, 'https://team-board.hf.space');
  assert.equal(boardInputKeyStatus('https://team-board.hf.space'), 'no-key');
  assert.equal(boardInputKeyStatus('https://team-board.hf.space/'), 'no-key');

  // 3. Empty, non-HTTPS, credentials, and blank ?invite= cases
  assert.equal(boardInputKeyStatus('   '), 'empty');
  assert.equal(boardInputKeyStatus('http://team-board.hf.space/?invite=abc'), 'invalid');
  assert.equal(parseBoardInput('https://team-board.hf.space/?invite=').ok, false);
  assert.equal(parseBoardInput('https://user:pass@team-board.hf.space').ok, false);

  // 4. extractBoardInviteToken checks board origin and key presence
  const board = { id: 'b-1', name: 'Team', url: 'https://team-board.hf.space', personal: false, ready: true };
  assert.deepEqual(extractBoardInviteToken('inv_987', board), { ok: true, token: 'inv_987' });
  assert.deepEqual(
    extractBoardInviteToken('https://team-board.hf.space/?invite=inv_987', board),
    { ok: true, token: 'inv_987' },
  );
  assert.equal(extractBoardInviteToken('https://team-board.hf.space/', board).ok, false);
  assert.equal(extractBoardInviteToken('https://other-board.hf.space/?invite=inv_987', board).ok, false);

  // 5. CSS regression guard: .board-link-ext inside vertical .board-sub-box must not flex-basis 200px vertically
  const css = fs.readFileSync(path.join(webDir, 'src/styles.css'), 'utf8');
  assert.match(css, /\.board-sub-box\s+\.board-link-ext[\s\S]*?flex:\s*0\s+0\s+auto;/);

  console.log('PASS boardLink.test.mjs');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
