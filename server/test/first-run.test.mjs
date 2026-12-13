// Pre-answering first-run dialogs and preserving existing CLI settings.
//
// Run with: node --test test/first-run.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { spawn } from 'node:child_process';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'first-run-')));
const workspaces = path.join(root, 'workspaces');
process.env.DATA_DIR = path.join(root, 'data');
process.env.AM_WORKSPACES_DIR = workspaces;
process.env.CLAUDE_CONFIG_DIR = path.join(root, 'claude');
process.env.CODEX_HOME = path.join(root, 'codex');
// agy has no config-dir override: its settings live under HOME, so HOME is a temp dir too.
process.env.HOME = path.join(root, 'home');
for (const d of [workspaces, process.env.CLAUDE_CONFIG_DIR, process.env.CODEX_HOME]) fs.mkdirSync(d, { recursive: true });

const fr = await import('../src/first-run.js');
const readJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));

// ---- Claude: repair restored entries at boot and trust the exact launch cwd ----

test('claude: boot trusts the root and repairs existing workspace entries only', () => {
  const child = path.join(workspaces, 'peer');
  const nested = path.join(child, 'nested');
  const sibling = `${workspaces}-other`;
  const cfg = {
    hasCompletedOnboarding: true, userID: 'keep-me',
    projects: {
      [workspaces]: { allowedTools: ['root-tool'] },
      [child]: { hasTrustDialogAccepted: false, allowedTools: ['child-tool'] },
      [nested]: { hasCompletedProjectOnboarding: true },
      [sibling]: { hasTrustDialogAccepted: false },
      [path.join(sibling, 'peer')]: { hasTrustDialogAccepted: false },
    },
  };
  fs.mkdirSync(child);
  fs.writeFileSync(fr.claudeStateFile(), JSON.stringify(cfg));
  assert.equal(fr.trustWorkspacesRoot(), 'written');
  for (const dir of [workspaces, child, nested]) cfg.projects[dir].hasTrustDialogAccepted = true;
  assert.deepEqual(readJson(fr.claudeStateFile()), cfg);
});

test('claude: a trusted root still repairs a denied child at boot', () => {
  const child = path.join(workspaces, 'denied-child');
  const projects = {
    [workspaces]: { hasTrustDialogAccepted: true },
    [child]: { hasTrustDialogAccepted: false },
  };
  fs.writeFileSync(fr.claudeStateFile(), JSON.stringify({ projects }));
  assert.equal(fr.trustWorkspacesRoot(), 'written');
  projects[child].hasTrustDialogAccepted = true;
  assert.deepEqual(readJson(fr.claudeStateFile()), { projects });
});

test('claude: launch adds a new cwd and relaunch repairs its exact entry', () => {
  const child = path.join(workspaces, 'launch');
  fs.mkdirSync(child);
  fs.rmSync(fr.claudeStateFile(), { force: true });
  assert.equal(fr.trustWorkspaceDir(child), 'written');
  assert.deepEqual(readJson(fr.claudeStateFile()), { projects: { [child]: { hasTrustDialogAccepted: true } } });
  assert.equal(fs.statSync(fr.claudeStateFile()).mode & 0o777, 0o600);

  const cfg = { projects: { [child]: { hasTrustDialogAccepted: false, allowedTools: ['keep'] } } };
  fs.writeFileSync(fr.claudeStateFile(), JSON.stringify(cfg));
  fs.chmodSync(fr.claudeStateFile(), 0o664);
  assert.equal(fr.trustWorkspaceDir(child), 'written');
  assert.equal(fs.statSync(fr.claudeStateFile()).mode & 0o777, 0o664);
  cfg.projects[child].hasTrustDialogAccepted = true;
  assert.deepEqual(readJson(fr.claudeStateFile()), cfg);
  assert.equal(fr.trustWorkspaceDir(workspaces), 'written');
  assert.equal(readJson(fr.claudeStateFile()).projects[workspaces].hasTrustDialogAccepted, true);
});

test('claude: boot and launch leave a trusted config byte-for-byte intact', (t) => {
  const file = fr.claudeStateFile();
  const child = path.join(workspaces, 'trusted');
  fs.mkdirSync(child);
  const trusted = { hasTrustDialogAccepted: true };
  const before = JSON.stringify({ projects: { [workspaces]: trusted, [child]: trusted } });
  fs.writeFileSync(file, before);
  const write = t.mock.method(fs, 'writeFileSync');
  assert.equal(fr.trustWorkspacesRoot(), 'already');
  assert.equal(fr.trustWorkspaceDir(child), 'already');
  assert.equal(write.mock.callCount(), 0);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
});

test('claude: trust follows the resolved cwd and stays inside the workspace root', () => {
  const sibling = `${workspaces}-other`;
  const escape = path.join(workspaces, 'escape');
  const missing = path.join(escape, 'deleted');
  const actual = path.join(workspaces, 'physical');
  const alias = path.join(workspaces, 'alias');
  const rootAlias = `${workspaces}-alias`;
  const dangling = path.join(workspaces, 'dangling');
  const noncanonical = `${workspaces}/missing/../escape`;
  const trailingSlash = `${actual}/`;
  for (const dir of [sibling, actual]) fs.mkdirSync(dir);
  fs.symlinkSync(sibling, escape, 'dir');
  fs.symlinkSync(actual, alias, 'dir');
  fs.symlinkSync(workspaces, rootAlias, 'dir');
  fs.symlinkSync(path.join(sibling, 'absent'), dangling, 'dir');

  const untrusted = { hasTrustDialogAccepted: false };
  const excluded = {
    [escape]: untrusted, [missing]: untrusted, [sibling]: untrusted,
    [dangling]: untrusted, [path.join(dangling, 'child')]: untrusted,
    [noncanonical]: untrusted, [trailingSlash]: untrusted,
  };
  const before = JSON.stringify({ projects: excluded });
  fs.writeFileSync(fr.claudeStateFile(), before);
  for (const dir of [sibling, escape, 'relative']) assert.equal(fr.trustWorkspaceDir(dir), 'skipped');
  assert.equal(fs.readFileSync(fr.claudeStateFile(), 'utf8'), before);
  assert.equal(fr.trustWorkspaceDir(path.join(rootAlias, 'alias'), rootAlias), 'written');
  assert.equal(fr.trustWorkspacesRoot(rootAlias), 'written');
  const trusted = { hasTrustDialogAccepted: true };
  assert.deepEqual(readJson(fr.claudeStateFile()).projects, {
    ...excluded, [actual]: trusted, [rootAlias]: trusted, [workspaces]: trusted,
  });
});

test('claude: malformed config and projects are preserved and warned about', (t) => {
  const file = fr.claudeStateFile();
  const warn = t.mock.method(console, 'warn', () => {});
  for (const bad of ['{ invalid json', '[]', 'null', '{"projects":null}', '{"projects":[]}', '{"projects":false}']) {
    fs.writeFileSync(file, bad);
    assert.equal(fr.trustWorkspacesRoot(), 'skipped', bad);
    assert.equal(fr.trustWorkspaceDir(workspaces), 'skipped', bad);
    assert.equal(fs.readFileSync(file, 'utf8'), bad);
  }
  assert.equal(warn.mock.callCount(), 12);
});

test('claude: boot and launch skip a config held by another writer', (t) => {
  const file = fr.claudeStateFile();
  const lock = `${file}.lock`;
  fs.writeFileSync(file, '{}');
  fs.mkdirSync(lock);
  t.after(() => fs.rmdirSync(lock));
  const inode = fs.statSync(lock).ino;
  const mkdir = t.mock.method(fs, 'mkdirSync');
  const warn = t.mock.method(console, 'warn', () => {});
  assert.equal(fr.trustWorkspacesRoot(), 'skipped');
  assert.equal(fr.trustWorkspaceDir(workspaces), 'skipped');
  assert.ok(mkdir.mock.calls.filter(({ arguments: args }) => args[0] === lock).length > 2);
  assert.equal(fs.statSync(lock).ino, inode);
  assert.equal(fs.readFileSync(file, 'utf8'), '{}');
  assert.equal(warn.mock.callCount(), 2);
});

test('claude: boot reclaims a stale config lock and releases it after writing', () => {
  const file = fr.claudeStateFile();
  const lock = `${file}.lock`;
  fs.writeFileSync(file, '{}');
  fs.mkdirSync(lock);
  const stale = new Date(Date.now() - 11_000);
  fs.utimesSync(lock, stale, stale);
  assert.equal(fr.trustWorkspacesRoot(), 'written');
  assert.equal(readJson(file).projects[workspaces].hasTrustDialogAccepted, true);
  assert.equal(fs.existsSync(lock), false);
});

test('claude: an unlocked config save is preserved when trust is retried', (t) => {
  const file = fr.claudeStateFile();
  const lock = `${file}.lock`;
  fs.writeFileSync(file, '{}');
  const write = fs.writeFileSync;
  let first = true;
  const writes = t.mock.method(fs, 'writeFileSync', (target, ...args) => {
    assert.ok(fs.statSync(lock).isDirectory());
    write(target, ...args);
    if (first) {
      first = false;
      write(file, '{"userID":"concurrent-save"}');
    }
  });
  assert.equal(fr.trustWorkspaceDir(workspaces), 'written');
  assert.equal(writes.mock.callCount(), 2);
  assert.deepEqual(readJson(file), {
    userID: 'concurrent-save', projects: { [workspaces]: { hasTrustDialogAccepted: true } },
  });
  assert.deepEqual(fs.readdirSync(path.dirname(file)).filter((name) => name.includes('.am-')), []);
  assert.equal(fs.existsSync(lock), false);
});

test('claude: two unlocked saves leave the latest config on disk and release the lock', (t) => {
  const file = fr.claudeStateFile();
  const lock = `${file}.lock`;
  fs.writeFileSync(file, '{}');
  const write = fs.writeFileSync;
  let saves = 0;
  const writes = t.mock.method(fs, 'writeFileSync', (target, ...args) => {
    write(target, ...args);
    write(file, JSON.stringify({ saves: ++saves }));
  });
  t.mock.method(console, 'warn', () => {});
  assert.equal(fr.trustWorkspaceDir(workspaces), 'skipped');
  assert.equal(writes.mock.callCount(), 2);
  assert.equal(fs.readFileSync(file, 'utf8'), '{"saves":2}');
  assert.deepEqual(fs.readdirSync(path.dirname(file)).filter((name) => name.includes('.am-')), []);
  assert.equal(fs.existsSync(lock), false);
});

// ---- Codex: append-only, and an existing answer is recognised in any spelling ----

test('codex: an existing entry is found however TOML legally spells the key', () => {
  const paths = fr.codexTrustedPaths([
    '[projects."/basic/string"]', 'trust_level = "trusted"',
    "[projects.'/literal/string']", 'trust_level = "trusted"',
    '  [projects."/indented"]  ', 'trust_level = "trusted"',
    '[projects."/with\\"quote"]', 'trust_level = "trusted"',
    // the two that an end-of-line regex missed, and that made the file unloadable
    '[projects."/with/comment"] # retained comment', 'trust_level = "trusted"',
    '[projects . "/spaced/key"]', 'trust_level = "trusted"',
  ].join('\n'));
  assert.ok(paths.has('/basic/string'));
  assert.ok(paths.has('/literal/string'), 'a literal-string key is the same key');
  assert.ok(paths.has('/indented'));
  assert.ok(paths.has('/with"quote'), 'escapes are undone before comparing');
  assert.ok(paths.has('/with/comment'), 'a comment after the header does not hide it');
  assert.ok(paths.has('/spaced/key'), 'whitespace inside a dotted key is legal');
});

test('codex: a header with a trailing comment is not duplicated', () => {
  const before = '[projects."/work/legal"] # retained comment\ntrust_level = "trusted"\n';
  fs.writeFileSync(fr.codexConfigFile(), before);
  assert.equal(fr.trustCodexWorkspace('/work/legal'), false);
  assert.equal(fs.readFileSync(fr.codexConfigFile(), 'utf8'), before, 'not one byte added');
});

test('codex: a file we cannot parse is left alone rather than appended to', () => {
  const broken = 'this = is = not = toml\n';
  fs.writeFileSync(fr.codexConfigFile(), broken);
  assert.equal(fr.codexTrustedPaths(broken), null);
  assert.equal(fr.trustCodexWorkspace('/work/anything'), false);
  assert.equal(fs.readFileSync(fr.codexConfigFile(), 'utf8'), broken);
});

test('codex: a literal-string entry is not duplicated (this made the file unloadable)', () => {
  fs.writeFileSync(fr.codexConfigFile(), "[projects.'/work/legal']\ntrust_level = \"trusted\"\n");
  assert.equal(fr.trustCodexWorkspace('/work/legal'), false, 'already answered');
  const text = fs.readFileSync(fr.codexConfigFile(), 'utf8');
  assert.equal((text.match(/\[projects\./g) || []).length, 1, 'exactly one table for that path');
});

test('codex: a new path is appended, and existing bytes are untouched', () => {
  const before = 'approval_policy = "never"\nmodel = "gpt-5"\n\n[projects."/old"]\ntrust_level = "trusted"\n';
  fs.writeFileSync(fr.codexConfigFile(), before);
  assert.equal(fr.trustCodexWorkspace('/work/new'), true);
  const text = fs.readFileSync(fr.codexConfigFile(), 'utf8');
  assert.ok(text.startsWith(before), 'append-only: the original bytes are still the prefix');
  assert.match(text, /\[projects\."\/work\/new"\]\ntrust_level = "trusted"/);
});

test('codex: appending twice does not duplicate, and a quote in the path is escaped', () => {
  fs.writeFileSync(fr.codexConfigFile(), '');
  assert.equal(fr.trustCodexWorkspace('/work/od"d'), true);
  assert.equal(fr.trustCodexWorkspace('/work/od"d'), false);
  assert.equal((fs.readFileSync(fr.codexConfigFile(), 'utf8').match(/\[projects\./g) || []).length, 1);
});

test('only absolute paths are written', () => {
  fs.writeFileSync(fr.codexConfigFile(), '');
  assert.equal(fr.trustCodexWorkspace('relative'), false);
  assert.equal(fr.trustCodexWorkspace(''), false);
});

// ---- Codex updates: suppress the modal, keep the check ----

test('a newer version is dismissed, and the check itself is left intact', () => {
  const checked = '2026-08-21T16:00:00.000000000Z';
  fs.writeFileSync(fr.codexVersionFile(), JSON.stringify({
    latest_version: '0.200.0', last_checked_at: checked, dismissed_version: null,
  }));
  assert.equal(fr.dismissCodexUpdatePrompt('0.149.0'), true);
  const cache = readJson(fr.codexVersionFile());
  assert.equal(cache.dismissed_version, '0.200.0', 'the modal will not open');
  assert.equal(cache.latest_version, '0.200.0', 'what is available is still recorded');
  assert.equal(cache.last_checked_at, checked, 'and when it was checked');
});

test('nothing is written when there is no newer version, or it is already dismissed', () => {
  fs.writeFileSync(fr.codexVersionFile(), JSON.stringify({ latest_version: '0.149.0', dismissed_version: null }));
  assert.equal(fr.dismissCodexUpdatePrompt('0.149.0'), false, 'same version');
  fs.writeFileSync(fr.codexVersionFile(), JSON.stringify({ latest_version: '0.100.0', dismissed_version: null }));
  assert.equal(fr.dismissCodexUpdatePrompt('0.149.0'), false, 'older');
  fs.writeFileSync(fr.codexVersionFile(), JSON.stringify({ latest_version: '0.200.0', dismissed_version: '0.200.0' }));
  assert.equal(fr.dismissCodexUpdatePrompt('0.149.0'), false, 'already dismissed');
});

test('an unknown running version dismisses nothing', () => {
  // A fresh fixture on purpose: with dismissed_version already set this would
  // pass for the wrong reason. refreshVersions() is async and the server serves
  // requests before it finishes, so cliVersion('codex') really can be null.
  fs.writeFileSync(fr.codexVersionFile(), JSON.stringify({
    latest_version: '0.200.0', last_checked_at: 'then', dismissed_version: null,
  }));
  assert.equal(fr.dismissCodexUpdatePrompt(null), false);
  assert.equal(fr.dismissCodexUpdatePrompt(undefined), false);
  assert.equal(fr.dismissCodexUpdatePrompt(''), false);
  assert.equal(readJson(fr.codexVersionFile()).dismissed_version, null, 'nothing was written');
  assert.equal(fr.isNewer('0.200.0', null), true, 'isNewer alone still says newer — the guard is in the caller');
});

test('versions compare by number, not by string', () => {
  assert.equal(fr.isNewer('0.200.0', '0.149.0'), true);
  assert.equal(fr.isNewer('0.9.0', '0.10.0'), false, '9 is not newer than 10');
  assert.equal(fr.isNewer('1.0.0', '0.149.0'), true);
  assert.equal(fr.isNewer('0.149.0', '0.149.0'), false);
});

// ---- the bypass warning, in the file the app already owns ----

test('the bypass-mode warning and transcript retention are set once and grant nothing', () => {
  const settings = path.join(process.env.CLAUDE_CONFIG_DIR, 'settings.json');
  fs.writeFileSync(settings, JSON.stringify({ hooks: { SessionStart: ['keep'] } }));
  assert.equal(fr.ensureClaudeDialogDefaults(), true);
  const cfg = readJson(settings);
  assert.equal(cfg.skipDangerousModePermissionPrompt, true);
  assert.equal(cfg.cleanupPeriodDays, fr.CLAUDE_CLEANUP_PERIOD_DAYS);
  assert.deepEqual(cfg.hooks.SessionStart, ['keep']);
  assert.equal(cfg.permissions, undefined, 'permission mode is not touched');
  assert.equal(fr.ensureClaudeDialogDefaults(), false, 'idempotent');
});

test('an existing settings.json with skipDangerousModePermissionPrompt still gets cleanupPeriodDays, without clobbering explicit user retention', () => {
  const settings = path.join(process.env.CLAUDE_CONFIG_DIR, 'settings.json');
  fs.writeFileSync(settings, JSON.stringify({ skipDangerousModePermissionPrompt: true }));
  assert.equal(fr.ensureClaudeDialogDefaults(), true, 'adds cleanupPeriodDays when missing');
  assert.equal(readJson(settings).cleanupPeriodDays, fr.CLAUDE_CLEANUP_PERIOD_DAYS);

  fs.writeFileSync(settings, JSON.stringify({ skipDangerousModePermissionPrompt: true, cleanupPeriodDays: 365 }));
  const before = fs.readFileSync(settings, 'utf8');
  assert.equal(fr.ensureClaudeDialogDefaults(), false, 'explicit cleanupPeriodDays is respected');
  assert.equal(fs.readFileSync(settings, 'utf8'), before);
});

// ---- Antigravity: a JSON list, so a checked rewrite that never clobbers agy ----

const agyWrite = (v) => {
  fs.mkdirSync(path.dirname(fr.agySettingsFile()), { recursive: true });
  fs.writeFileSync(fr.agySettingsFile(), typeof v === 'string' ? v : JSON.stringify(v, null, 2));
};
const agyRead = () => fs.readFileSync(fr.agySettingsFile(), 'utf8');

test('agy: the settings file is under HOME, where the code already looks', () => {
  assert.equal(fr.agySettingsFile(), path.join(process.env.HOME, '.gemini', 'antigravity-cli', 'settings.json'));
});

test('agy: a new folder is added once, and a second call writes nothing', () => {
  agyWrite({ trustedWorkspaces: ['/old'] });
  assert.equal(fr.trustAgyWorkspace('/work/new'), true);
  assert.deepEqual(JSON.parse(agyRead()).trustedWorkspaces, ['/old', '/work/new']);
  const after = agyRead();
  const mtime = fs.statSync(fr.agySettingsFile()).mtimeMs;
  assert.equal(fr.trustAgyWorkspace('/work/new'), false, 'already listed');
  assert.equal(agyRead(), after, 'not one byte changed');
  assert.equal(fs.statSync(fr.agySettingsFile()).mtimeMs, mtime, 'not even rewritten');
});

test('agy: every other key keeps its value, its order and agy\'s layout', () => {
  const cfg = {
    model: 'Gemini 4 Carbon (High)',
    trustedWorkspaces: ['/a', '/b'],
    toolPermission: { shell: 'ask', nested: [1, { x: null }] },
    flag: false,
    unicode: 'é ✓',
  };
  const original = JSON.stringify(cfg, null, 2); // agy's own: 2 spaces, no trailing newline
  agyWrite(original);
  assert.equal(fr.trustAgyWorkspace('/work/c'), true);
  const text = agyRead();
  assert.equal(text, JSON.stringify({ ...cfg, trustedWorkspaces: ['/a', '/b', '/work/c'] }, null, 2));
  assert.deepEqual(Object.keys(JSON.parse(text)), Object.keys(cfg), 'key order kept');
  assert.equal(fs.readdirSync(path.dirname(fr.agySettingsFile())).length, 1, 'no temp file left behind');
});

test('agy: no trustedWorkspaces key yet means one is added, nothing else', () => {
  agyWrite({ model: 'm' });
  assert.equal(fr.trustAgyWorkspace('/work/d'), true);
  assert.deepEqual(JSON.parse(agyRead()), { model: 'm', trustedWorkspaces: ['/work/d'] });
});

test('agy: a file we do not understand is left alone', () => {
  for (const bad of ['{ not json', '["an","array"]', 'null', '{"trustedWorkspaces":"/a"}', '{"trustedWorkspaces":{"/a":true}}']) {
    agyWrite(bad);
    assert.equal(fr.trustAgyWorkspace('/work/e'), false, bad);
    assert.equal(agyRead(), bad, `untouched: ${bad}`);
  }
});

test('agy: a missing file is created with just the one entry', () => {
  fs.rmSync(path.dirname(fr.agySettingsFile()), { recursive: true, force: true });
  assert.equal(fr.trustAgyWorkspace('/work/f'), true);
  assert.deepEqual(JSON.parse(agyRead()), { trustedWorkspaces: ['/work/f'] });
});

test('agy: only absolute paths are written', () => {
  agyWrite({ trustedWorkspaces: [] });
  assert.equal(fr.trustAgyWorkspace('relative'), false);
  assert.equal(fr.trustAgyWorkspace(''), false);
  assert.deepEqual(JSON.parse(agyRead()).trustedWorkspaces, []);
});

test('agy: a change between our read and our rename aborts, and agy\'s write stands', () => {
  // Deterministic: agy "writes" at the worst moment, right after our temp file
  // is complete and before we would rename it over the live file.
  agyWrite({ model: 'old', trustedWorkspaces: ['/a'] });
  const theirs = JSON.stringify({ model: 'agy-just-wrote-this', trustedWorkspaces: ['/a'] }, null, 2);
  const real = fs.writeFileSync;
  let fired = false;
  fs.writeFileSync = function (file, ...rest) {
    const r = real.call(this, file, ...rest);
    if (!fired && String(file).includes('.settings.json.am-')) { fired = true; real(fr.agySettingsFile(), theirs); }
    return r;
  };
  try {
    assert.equal(fr.trustAgyWorkspace('/work/raced'), false);
  } finally {
    fs.writeFileSync = real;
  }
  assert.ok(fired, 'the race was exercised');
  assert.equal(agyRead(), theirs, 'agy\'s concurrent write is not lost');
  assert.equal(fs.readdirSync(path.dirname(fr.agySettingsFile())).length, 1, 'our temp file is cleaned up');
  assert.equal(fr.trustAgyWorkspace('/work/raced'), true, 'and the next launch adds it');
  assert.equal(JSON.parse(agyRead()).model, 'agy-just-wrote-this');
});

test.after(() => fs.rmSync(root, { recursive: true, force: true }));

test('a concurrent refresh can be lost, and the modal still cannot open', async () => {
  // The review's repro, kept as a test of what actually happens rather than of
  // what would be nice. A big cache widens the window and a second process
  // rewrites the file the moment our temp file appears — which is what Codex's
  // background refresh does. Measured outcome: our rename can land after theirs
  // and their newer `latest_version` is gone. A compare-and-set after the rename
  // does NOT catch that ordering, because by then the file holds our snapshot.
  //
  // So the guarantee is deliberately the narrow one: whatever the interleaving,
  // the file ends up self-consistent and the blocking modal cannot open. Losing
  // one refresh costs a delayed notification, and Codex's next check repairs it.
  const file = fr.codexVersionFile();
  fs.writeFileSync(file, JSON.stringify({
    latest_version: '0.200.0', last_checked_at: '10:00', dismissed_version: null,
    pad: 'x'.repeat(4 * 1024 * 1024),
  }));
  const racer = spawn(process.execPath, ['-e', `
    const fs = require('node:fs');
    const tmp = ${JSON.stringify(`${file}.am-tmp`)};
    const deadline = Date.now() + 8000;
    (function poll() {
      if (fs.existsSync(tmp)) {
        return fs.writeFileSync(${JSON.stringify(file)}, JSON.stringify({
          latest_version: '0.201.0', last_checked_at: '11:00', dismissed_version: null,
        }));
      }
      if (Date.now() < deadline) setImmediate(poll);
    })();
  `], { stdio: 'ignore' });
  try {
    assert.equal(fr.dismissCodexUpdatePrompt('0.149.0'), true);
    const cache = readJson(file);
    assert.equal(cache.dismissed_version, cache.latest_version,
      `the modal opens unless the dismissal matches this file's own latest_version `
      + `(saw ${cache.dismissed_version} against ${cache.latest_version})`);
  } finally {
    racer.kill();
  }
});
