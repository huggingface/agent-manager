// Live HOME on local POSIX storage ($AM_LOCAL/home) with durable backing at
// $AM_DURABLE_HOME ($DATA_DIR/home).
//
// Verifies:
//   1. Full entrypoint.sh boot places HOME at $AM_LOCAL/home (off $DATA_DIR),
//      creates all 5 harness symlinks on local POSIX disk, and removes/avoids
//      any symlinks on $DATA_DIR/home.
//   2. Legacy real directories left on $DATA_DIR/home (including an Antigravity
//      conversation database whose rows exist only in its WAL, plus a pre-existing
//      .pre-agent-state rollback directory) migrate into $DATA_DIR/state/*,
//      keep rollback copies on $DATA_DIR/home, and restore into local trees
//      reachable through local $HOME.
//   3. User dotfiles and skills in $DATA_DIR/home restore into local $HOME at
//      boot, edits in local $HOME checkpoint back to $DATA_DIR/home, hot
//      restarts preserve newer local dotfiles, bucket-API sync covers `home`,
//      and harness symlinks, rollback/bucket folders, locks, WAL/SHM sidecars
//      and ephemeral caches never cross to $DATA_DIR/home.
//   4. Managed-skills manifest records pointing at $DATA_DIR/home/.agents/skills
//      are repointed to local $HOME/.agents/skills after restore.
//   5. NON_SECRET in server/src/index.js covers every entrypoint.sh export.
//   6. Toolchains, browser profiles and package caches that tools keep in $HOME
//      (HOME_EXCLUDED in scripts/agent-state.sh) stay out of the restore, the
//      bucket download and the checkpoint, while the config beside them and
//      anything merely named like them is saved; the prune deletes the
//      regenerable ones from the bucket and nothing else, never from the live
//      home, and lets a timed checkpoint in between its batches.
//   7. A fresh container is not taken for a populated one because of files the
//      adapter never saves: its first checkpoint sends nothing again.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSkillsService, generatedSkill, retiredSkillTargetDirs, skillTargetDirs } from '../src/skills.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../..');
const entrypoint = path.join(repoRoot, 'entrypoint.sh');
const stateScript = path.join(repoRoot, 'scripts/agent-state.sh');
const fakeHfPath = path.resolve(here, '../fixtures/fake-hf.py');

// Allowlist only: never inherit live Space env vars.
const baseEnv = () => Object.fromEntries(
  ['PATH', 'LANG', 'LC_ALL', 'TZ']
    .filter((k) => process.env[k] !== undefined)
    .map((k) => [k, process.env[k]]),
);

const put = (file, body) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
};
const read = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null);
const sql = (db, q) => execFileSync('sqlite3', [db, q], { encoding: 'utf8' }).trim();
const sqlMain = (db, q) => sql(`file:${db}?immutable=1`, q);
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

// Create a WAL-mode SQLite database whose committed rows live only in its -wal.
async function crashedWalDb(db, rows) {
  fs.mkdirSync(path.dirname(db), { recursive: true });
  const w = spawn('sqlite3', [db], { stdio: ['pipe', 'pipe', 'pipe'] });
  let out = '';
  w.stdout.on('data', (c) => { out += c; });
  w.stdin.write(
    'PRAGMA journal_mode=WAL;\n'
    + 'CREATE TABLE IF NOT EXISTS steps(idx INTEGER PRIMARY KEY, body TEXT);\n'
    + 'PRAGMA wal_checkpoint(TRUNCATE);\n'
    + 'PRAGMA wal_autocheckpoint=0;\n',
  );
  for (const r of rows) w.stdin.write(`INSERT INTO steps(body) VALUES ('${r}');\n`);
  w.stdin.write('.print wal-ready\n');
  for (const end = Date.now() + 5000; !out.includes('wal-ready') && Date.now() < end;) {
    await pause(20);
  }
  w.kill('SIGKILL');
  await new Promise((r) => w.once('exit', r));
}

function makeSandbox(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'am-local-home-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const data = path.join(root, 'durable');
  const local = path.join(root, 'local');
  const bootHome = path.join(root, 'image-home');
  const tmpDir = path.join(root, 'tmp');
  const stubBin = path.join(root, 'stub-bin');
  fs.mkdirSync(bootHome, { recursive: true });
  fs.mkdirSync(tmpDir, { recursive: true });
  fs.mkdirSync(stubBin, { recursive: true });

  // Intercept `node /app/server/src/index.js` so full entrypoint.sh runs top-to-bottom
  // (migrations -> restore -> skills manifest migration -> install.sh -> app -> checkpoint-final)
  // without starting the real HTTP server or touching /app.
  const serverHook = path.join(root, 'server-hook.sh');
  put(serverHook, '#!/bin/sh\nexit 0\n');
  fs.chmodSync(serverHook, 0o755);
  const nodeShim = path.join(stubBin, 'node');
  put(nodeShim, [
    '#!/bin/sh',
    'if [ "${1:-}" = "/app/server/src/index.js" ]; then',
    `  exec sh "${serverHook}"`,
    'fi',
    `exec "${process.execPath}" "$@"`,
  ].join('\n') + '\n');
  fs.chmodSync(nodeShim, 0o755);

  const inherited = baseEnv();
  const env = {
    ...inherited,
    PATH: `${stubBin}:${inherited.PATH}`,
    HOME: bootHome,
    TMPDIR: tmpDir,
    DATA_DIR: data,
    AM_LOCAL: local,
    AGENT_STATE_SCRIPT: stateScript,
    AGENT_STATE_BUDGET: '120',
    AGENT_STATE_CHECKPOINT_SECONDS: '1',
  };
  return { root, data, local, bootHome, tmpDir, stubBin, serverHook, env };
}

test('entrypoint.sh syntax and NON_SECRET export coverage', () => {
  execFileSync('sh', ['-n', entrypoint]);
  execFileSync('sh', ['-n', stateScript]);

  const ep = fs.readFileSync(entrypoint, 'utf8');
  const idx = fs.readFileSync(path.join(repoRoot, 'server/src/index.js'), 'utf8');
  const blockStart = idx.indexOf('const NON_SECRET = new Set([');
  const blockEnd = idx.indexOf(']);', blockStart);
  const catalog = new Set([...idx.slice(blockStart, blockEnd).matchAll(/'([A-Z_]+)'/g)].map((m) => m[1]));
  const prefixes = [...idx.slice(idx.indexOf('const NON_SECRET_PREFIX = ['), idx.indexOf('];', idx.indexOf('const NON_SECRET_PREFIX = [')))
    .matchAll(/'([A-Z_]+)'/g)].map((m) => m[1]);

  assert.ok(catalog.has('AM_DURABLE_HOME'), 'AM_DURABLE_HOME listed in NON_SECRET');
  assert.ok(catalog.has('AM_LIVE_HOME'), 'AM_LIVE_HOME listed in NON_SECRET');

  const exported = [...ep.matchAll(/^\s*export ([A-Z_]+)/gm)]
    .map((m) => m[1])
    .filter((k) => k !== 'PATH');
  const uncovered = exported.filter((k) => !catalog.has(k) && !prefixes.some((p) => k.startsWith(p)));
  assert.deepEqual(uncovered, [], `uncovered entrypoint exports: ${uncovered.join(', ')}`);
});

test('full entrypoint boot moves HOME to local disk, migrates legacy bucket dirs + WAL DBs, and round-trips dotfiles', async (t) => {
  const sb = makeSandbox(t);
  const durableHome = path.join(sb.data, 'home');
  const liveHome = path.join(sb.local, 'home');

  // 1. Seed ordinary user dotfiles & skills in $DATA_DIR/home.
  put(path.join(durableHome, '.gitconfig'), '[user]\n\tname = Ada\n');
  put(path.join(durableHome, '.bashrc'), 'alias ll="ls -la"\n');
  put(path.join(durableHome, '.profile'), 'export EDITOR=vim\n');
  put(path.join(durableHome, '.agents/skills/my-skill/SKILL.md'), '---\nname: my-skill\ndescription: "demo"\n---\n\n# Demo\n');
  put(path.join(durableHome, '.config/gh/hosts.yml'), 'github.com:\n    oauth_token: gho_test\n');
  put(path.join(durableHome, '.ssh/known_hosts'), 'github.com ssh-ed25519 AAAA\n');
  put(path.join(durableHome, '.local/share/custom-tool/prefs.json'), '{"ok":true}\n');

  // 2. Seed excluded junk/caches/rollback/bucket-backup paths on $DATA_DIR/home:
  //    none of these may be copied into live $HOME.
  put(path.join(durableHome, '.cache/pip/wheel.whl'), 'cached');
  put(path.join(durableHome, '.npm/_cacache/index'), 'cached');
  put(path.join(durableHome, '.local/share/uv/python/bin'), 'cached');
  put(path.join(durableHome, '.gemini/config.bucket-20261124-1749/old.json'), '{"old":true}\n');
  put(path.join(durableHome, 'stale.lock'), '1234\n');
  put(path.join(durableHome, 'orphan.db-wal'), 'walbytes');
  put(path.join(durableHome, 'orphan.db-shm'), 'shmbytes');
  // A pre-existing .pre-agent-state rollback directory (as on a Space where hf-mount
  // later dropped the symlink and agy created a new real folder on the bucket).
  put(path.join(durableHome, '.gemini/antigravity-cli.pre-agent-state/marker.txt'), 'first-migration\n');
  // A stale symlink left on $DATA_DIR/home by an older version.
  fs.mkdirSync(durableHome, { recursive: true });
  fs.symlinkSync('/nonexistent/old-fx', path.join(durableHome, '.fx'));

  // 3. Seed legacy real harness directories on $DATA_DIR/home, including an
  //    Antigravity conversation DB whose rows exist ONLY in its WAL.
  const convId = '11111111-2222-4333-8444-555555555555';
  const legacyAgyDb = path.join(durableHome, `.gemini/antigravity-cli/conversations/${convId}.db`);
  await crashedWalDb(legacyAgyDb, ['turn-one-in-wal', 'turn-two-in-wal']);
  assert.equal(sqlMain(legacyAgyDb, 'SELECT count(*) FROM steps;'), '0', 'fixture rows live only in WAL');
  put(path.join(durableHome, '.gemini/antigravity-cli/settings.json'), '{"trustedWorkspaces":["/data/workspaces/a"]}\n');
  for (const rel of ['presence/lock.lock', 'log/cli.log', 'crashes/1.dmp', 'updater/u.lock', 'bin/webm_encoder']) {
    put(path.join(durableHome, '.gemini/antigravity-cli', rel), 'ephemeral');
  }
  put(path.join(durableHome, '.gemini/config/projects/proj.json'), '{"id":"proj"}\n');
  put(path.join(durableHome, '.gemini/settings.json'), '{"geminiCli":true}\n');
  put(path.join(durableHome, '.openclaw/openclaw.json'), '{"claw":1}\n');
  put(path.join(durableHome, '.hermes/config.yaml'), 'provider: anthropic\n');
  put(path.join(durableHome, '.local/share/opencode/setup.json'), '{"opencode":1}\n');

  // 4. Seed a managed-skills ownership manifest recorded when HOME was /data/home.
  const skillBody = '# Shared Rule\nKeep commits small.\n';
  const renderedSkill = generatedSkill('shared-rule.md', skillBody);
  const sourceSkills = path.join(sb.data, 'workspaces/skills');
  const stateSkills = path.join(sb.data, 'state/skills');
  put(path.join(sourceSkills, 'shared-rule.md'), skillBody);
  // Seed initial managed skill against legacy durableHome as HOME and retired Gemini CLI target.
  fs.mkdirSync(path.join(sb.local, 'hermes'), { recursive: true });
  fs.symlinkSync(path.join(sb.local, 'hermes'), path.join(durableHome, '.hermes-tmp'));
  // Use createSkillsService with legacy durableHome/.agents/skills + retired gemini-home target to write skills-v1.json.
  fs.rmSync(path.join(durableHome, '.hermes-tmp'));
  {
    const legacyTargets = [
      path.join(durableHome, '.agents/skills'),
      path.join(sb.local, 'agent-state/claude/skills'),
      path.join(sb.local, 'hermes/skills'),
      path.join(sb.local, 'agent-state/gemini-home/.agents/skills'),
      path.join(sb.local, 'oc-home/.agents/skills'),
    ];
    fs.unlinkSync(path.join(sourceSkills, 'shared-rule.md'));
    const preUpgradeSkills = createSkillsService({
      sourceRoot: sourceSkills,
      stateRoot: stateSkills,
      targetRoots: legacyTargets,
      generated: ['environment.md'],
    });
    assert.equal((await preUpgradeSkills.create('shared-rule.md', skillBody)).ok, true);
    assert.equal((await preUpgradeSkills.generate('environment.md', '# Old Env\n')).ok, true);
    // Wipe local targets to simulate a fresh container replacement (only $DATA_DIR survives).
    fs.rmSync(sb.local, { recursive: true, force: true });
    // Restore durable copies that checkpointing had saved before container replacement.
    put(path.join(sb.data, 'state/claude/skills/shared-rule/SKILL.md'), renderedSkill);
    put(path.join(sb.data, 'state/claude/skills/environment/SKILL.md'), generatedSkill('environment.md', '# Old Env\n'));
    put(path.join(sb.data, 'state/hermes/skills/shared-rule/SKILL.md'), renderedSkill);
    put(path.join(sb.data, 'state/hermes/skills/environment/SKILL.md'), generatedSkill('environment.md', '# Old Env\n'));
    // Keep the retired gemini-home target in the pre-upgrade manifest to verify
    // entrypoint.sh prunes it cleanly (filter only oc-home, whose local tree was wiped).
    const mPath = path.join(stateSkills, 'skills-v1.json');
    const m = JSON.parse(fs.readFileSync(mPath, 'utf8'));
    for (const r of Object.values(m.skills)) {
      r.targets = r.targets.filter((tgt) => [
        fs.realpathSync(path.join(durableHome, '.agents/skills')),
        path.join(sb.local, 'agent-state/claude/skills'),
        path.join(sb.local, 'hermes/skills'),
        path.join(sb.local, 'agent-state/gemini-home/.agents/skills'),
      ].includes(tgt.root));
    }
    fs.writeFileSync(mPath, JSON.stringify(m, null, 2) + '\n');
  }

  // 5. While "server" runs inside entrypoint.sh, record its env, verify restored
  //    dotfiles + migrated WAL DB via $HOME, mutate dotfiles, and create local
  //    caches/locks/symlinks that must NEVER reach $DATA_DIR/home on shutdown.
  const observedEnvFile = path.join(sb.root, 'observed-env.json');
  put(sb.serverHook, [
    '#!/bin/sh',
    'set -eu',
    `"${process.execPath}" -e '`,
    '  const fs = require("fs");',
    '  const keys = ["HOME", "AM_DURABLE_HOME", "AM_LIVE_HOME", "DATA_DIR", "AM_LOCAL", "ANTIGRAVITY_LIVE", "HERMES_LIVE", "FX_LIVE", "OPENCODE_LIVE"];',
    `  fs.writeFileSync(${JSON.stringify(observedEnvFile)}, JSON.stringify(Object.fromEntries(keys.map(k => [k, process.env[k] || null]))));`,
    "'",
    // Edit an existing dotfile and add a new user dotfile + skill in live $HOME.
    'printf "\\n[core]\\n\\teditor = nvim\\n" >> "$HOME/.gitconfig"',
    'mkdir -p "$HOME/.config/fish" "$HOME/.cache/huggingface" "$HOME/.npm/_logs" "$HOME/.local/share/uv/wheels"',
    'printf "set -g fish_greeting\\n" > "$HOME/.config/fish/config.fish"',
    'printf "cached-hf" > "$HOME/.cache/huggingface/blob"',
    'printf "cached-npm" > "$HOME/.npm/_logs/debug.log"',
    'printf "cached-uv" > "$HOME/.local/share/uv/wheels/pkg.whl"',
    'printf "pid" > "$HOME/runtime.lock"',
    'printf "wal" > "$HOME/scratch.db-wal"',
    'ln -s /tmp "$HOME/user-local-symlink"',
  ].join('\n') + '\n');
  fs.chmodSync(sb.serverHook, 0o755);

  const bootRun = spawnSync('sh', [entrypoint], { env: sb.env, encoding: 'utf8', timeout: 60_000 });
  assert.equal(bootRun.status, 0, `entrypoint failed:\nSTDOUT:\n${bootRun.stdout}\nSTDERR:\n${bootRun.stderr}`);

  const observed = JSON.parse(fs.readFileSync(observedEnvFile, 'utf8'));
  assert.equal(observed.HOME, liveHome, 'live HOME is $AM_LOCAL/home');
  assert.equal(observed.AM_LIVE_HOME, liveHome);
  assert.equal(observed.AM_DURABLE_HOME, durableHome, 'durable HOME is $DATA_DIR/home');
  assert.ok(!observed.HOME.startsWith(sb.data), 'live HOME is off $DATA_DIR');

  // All 5 harness links inside live $HOME are symlinks pointing to local POSIX dirs.
  const expectedLinks = [
    ['.local/share/opencode', path.join(sb.local, 'opencode-share')],
    ['.hermes', path.join(sb.local, 'hermes')],
    ['.fx', path.join(sb.local, 'fx-home')],
    ['.gemini/antigravity-cli', path.join(sb.local, 'antigravity-home/antigravity-cli')],
    ['.gemini/config', path.join(sb.local, 'antigravity-home/config')],
  ];
  for (const [rel, target] of expectedLinks) {
    const lnk = path.join(liveHome, rel);
    assert.ok(fs.lstatSync(lnk).isSymbolicLink(), `${rel} in live HOME is a symlink`);
    assert.equal(fs.readlinkSync(lnk), target, `${rel} points to ${target}`);
    assert.ok(fs.realpathSync(lnk).startsWith(sb.local + path.sep), `${rel} resolves under $AM_LOCAL`);
  }

  // Zero symlinks exist anywhere under $DATA_DIR/home (stale .fx symlink was cleaned,
  // and neither harness symlinks nor user-local-symlink were checkpointed back).
  const durableLinks = execFileSync('find', [durableHome, '-type', 'l'], { encoding: 'utf8' }).trim();
  assert.equal(durableLinks, '', `expected zero symlinks in $DATA_DIR/home, found: ${durableLinks}`);

  // Legacy Antigravity WAL database migrated through SQLite .backup (WAL rows intact!)
  // and restored into $ANTIGRAVITY_LIVE, accessible through local $HOME/.gemini/antigravity-cli.
  const durableMigratedDb = path.join(sb.data, `state/antigravity/antigravity-cli/conversations/${convId}.db`);
  assert.ok(fs.existsSync(durableMigratedDb), 'migrated DB exists in $ANTIGRAVITY_DURABLE');
  assert.ok(!fs.existsSync(`${durableMigratedDb}-wal`) && !fs.existsSync(`${durableMigratedDb}-shm`), 'no WAL/SHM in durable store');
  assert.equal(sqlMain(durableMigratedDb, 'PRAGMA quick_check;'), 'ok');
  assert.equal(sqlMain(durableMigratedDb, 'SELECT count(*) FROM steps;'), '2');

  const liveRestoredDb = path.join(liveHome, `.gemini/antigravity-cli/conversations/${convId}.db`);
  assert.equal(sql(liveRestoredDb, 'SELECT group_concat(body, ",") FROM steps ORDER BY idx;'), 'turn-one-in-wal,turn-two-in-wal');
  assert.ok(read(path.join(liveHome, '.gemini/antigravity-cli/settings.json')).includes('trustedWorkspaces'));
  assert.equal(read(path.join(liveHome, '.gemini/config/projects/proj.json')), '{"id":"proj"}\n');

  // Ephemeral Antigravity files stayed out of $ANTIGRAVITY_DURABLE.
  for (const rel of ['presence/lock.lock', 'log/cli.log', 'crashes/1.dmp', 'updater/u.lock', 'bin/webm_encoder']) {
    assert.ok(!fs.existsSync(path.join(sb.data, 'state/antigravity/antigravity-cli', rel)), `${rel} excluded`);
  }

  // Rollback copies were retained on $DATA_DIR/home (timestamped when .pre-agent-state already existed).
  assert.equal(read(path.join(durableHome, '.gemini/antigravity-cli.pre-agent-state/marker.txt')), 'first-migration\n');
  const geminiEntries = fs.readdirSync(path.join(durableHome, '.gemini'));
  const secondRollback = geminiEntries.find((n) => n.startsWith('antigravity-cli.pre-agent-state.'));
  assert.ok(secondRollback, `timestamped rollback copy retained in ${geminiEntries.join(', ')}`);
  assert.ok(fs.existsSync(path.join(durableHome, '.gemini', secondRollback, `conversations/${convId}.db-wal`)));
  assert.ok(fs.existsSync(path.join(durableHome, '.gemini/config.pre-agent-state/projects/proj.json')));
  assert.ok(fs.existsSync(path.join(durableHome, '.hermes.pre-agent-state/config.yaml')));
  assert.ok(fs.existsSync(path.join(durableHome, '.local/share/opencode.pre-agent-state/setup.json')));

  // Other legacy harnesses migrated and restored cleanly.
  assert.equal(read(path.join(sb.data, 'state/openclaw-backup/openclaw.json')), '{"claw":1}\n');
  assert.equal(read(path.join(liveHome, '.hermes/config.yaml')), 'provider: anthropic\n');
  assert.equal(read(path.join(liveHome, '.local/share/opencode/setup.json')), '{"opencode":1}\n');

  // Ordinary dotfiles & skills restored into live $HOME (and OpenClaw got .gitconfig).
  assert.equal(read(path.join(liveHome, '.bashrc')), 'alias ll="ls -la"\n');
  assert.equal(read(path.join(liveHome, '.profile')), 'export EDITOR=vim\n');
  assert.equal(read(path.join(liveHome, '.config/gh/hosts.yml')), 'github.com:\n    oauth_token: gho_test\n');
  assert.equal(read(path.join(liveHome, '.ssh/known_hosts')), 'github.com ssh-ed25519 AAAA\n');
  assert.equal(read(path.join(liveHome, '.local/share/custom-tool/prefs.json')), '{"ok":true}\n');
  assert.ok(read(path.join(liveHome, '.agents/skills/my-skill/SKILL.md')).includes('# Demo'));
  assert.ok(read(path.join(sb.local, 'oc-home/.gitconfig')).includes('name = Ada'));

  // Excluded junk from $DATA_DIR/home was NOT restored into live $HOME.
  assert.ok(!fs.existsSync(path.join(liveHome, '.cache/pip/wheel.whl')));
  assert.ok(!fs.existsSync(path.join(liveHome, '.npm/_cacache/index')));
  assert.ok(!fs.existsSync(path.join(liveHome, '.local/share/uv/python/bin')));
  assert.ok(!fs.existsSync(path.join(liveHome, '.gemini/config.bucket-20261124-1749')));
  assert.ok(!fs.existsSync(path.join(liveHome, '.gemini/settings.json')), 'legacy Gemini CLI root file excluded from home adapter');
  assert.ok(!fs.existsSync(path.join(liveHome, '.openclaw')), 'OpenClaw dir excluded from home adapter');
  assert.ok(!fs.existsSync(path.join(liveHome, 'stale.lock')));
  assert.ok(!fs.existsSync(path.join(liveHome, 'orphan.db-wal')));
  assert.ok(!fs.existsSync(path.join(liveHome, 'orphan.db-shm')));
  assert.ok(!fs.readdirSync(liveHome).some((n) => n.includes('.pre-agent-state')));

  // Edits & new dotfiles in live $HOME checkpointed back to $DATA_DIR/home on shutdown!
  assert.match(read(path.join(durableHome, '.gitconfig')), /editor = nvim/);
  assert.equal(read(path.join(durableHome, '.config/fish/config.fish')), 'set -g fish_greeting\n');

  // Local caches, locks, WALs and symlinks created in live $HOME were NEVER copied to $DATA_DIR/home.
  assert.ok(!fs.existsSync(path.join(durableHome, '.cache/huggingface/blob')));
  assert.ok(!fs.existsSync(path.join(durableHome, '.npm/_logs/debug.log')));
  assert.ok(!fs.existsSync(path.join(durableHome, '.local/share/uv/wheels/pkg.whl')));
  assert.ok(!fs.existsSync(path.join(durableHome, 'runtime.lock')));
  assert.ok(!fs.existsSync(path.join(durableHome, 'scratch.db-wal')));
  assert.ok(!fs.existsSync(path.join(durableHome, 'user-local-symlink')));
  // And none of the 5 harness paths exist as live copies on $DATA_DIR/home.
  for (const rel of ['.local/share/opencode', '.hermes', '.fx', '.gemini/antigravity-cli', '.gemini/config']) {
    assert.ok(!fs.existsSync(path.join(durableHome, rel)), `${rel} not recreated on $DATA_DIR/home`);
  }

  // Managed-skills ownership manifest was repointed to live $HOME/.agents/skills
  // and pruned of the retired gemini-home target, so createSkillsService
  // redistributes and regenerates environment.md cleanly!
  const migratedManifest = JSON.parse(read(path.join(stateSkills, 'skills-v1.json')));
  for (const r of Object.values(migratedManifest.skills)) {
    assert.ok(!r.targets.some((tgt) => tgt.root.includes('gemini-home')), 'entrypoint pruned retired gemini-home target');
  }
  const postUpgradeEnv = {
    HOME: liveHome,
    AM_LOCAL: sb.local,
    CLAUDE_CONFIG_DIR: path.join(sb.local, 'agent-state/claude'),
    OPENCLAW_HOME: path.join(sb.local, 'oc-home'),
    AM_DISTRIBUTE_SKILLS: '1',
  };
  const postUpgradeSkills = createSkillsService({
    sourceRoot: sourceSkills,
    stateRoot: stateSkills,
    targetRoots: skillTargetDirs(postUpgradeEnv),
    retiredRoots: retiredSkillTargetDirs(postUpgradeEnv),
    generated: ['environment.md'],
  });
  const redist = await postUpgradeSkills.redistribute();
  assert.equal(redist.ok, true, `skills redistribute after HOME migration failed: ${JSON.stringify(redist)}`);
  const regen = await postUpgradeSkills.generate('environment.md', '# Updated Local Home Env\n');
  assert.equal(regen.ok, true, `environment.md regenerate failed: ${JSON.stringify(regen)}`);
  assert.match(read(path.join(liveHome, '.agents/skills/environment/SKILL.md')), /Updated Local Home Env/);
});

test('home adapter preserves newer local dotfiles on hot restart, re-ensures broken links, and syncs via bucket API', (t) => {
  const sb = makeSandbox(t);
  const durableHome = path.join(sb.data, 'home');
  const liveHome = path.join(sb.local, 'home');
  const binDir = path.join(sb.root, 'hf-bin');
  fs.mkdirSync(binDir, { recursive: true });
  fs.copyFileSync(fakeHfPath, path.join(binDir, 'hf'));
  fs.chmodSync(path.join(binDir, 'hf'), 0o755);
  const hfLog = path.join(sb.root, 'hf.log');

  put(path.join(durableHome, '.gitconfig'), '[user]\n\tname = OldBucket\n');
  put(path.join(durableHome, '.vimrc'), 'set number\n');
  put(path.join(durableHome, '.cache/ignored/file'), 'ignore-me');
  put(path.join(durableHome, '.gemini/antigravity-cli.bucket-20261124/x.db'), 'ignore-bucket-backup');

  put(path.join(liveHome, '.gitconfig'), '[user]\n\tname = NewerLocal\n');
  const nowSec = Date.now() / 1000;
  fs.utimesSync(path.join(durableHome, '.gitconfig'), nowSec - 120, nowSec - 120);
  fs.utimesSync(path.join(liveHome, '.gitconfig'), nowSec, nowSec);

  // Simulate a missing link and an unexpected real directory at a harness link path in live $HOME.
  put(path.join(liveHome, '.fx/unexpected.txt'), 'unexpected');

  const stateEnv = {
    ...sb.env,
    PATH: `${binDir}:${sb.env.PATH}`,
    HOME: liveHome,
    AM_LIVE_HOME: liveHome,
    AM_DURABLE_HOME: durableHome,
    AGENT_STATE_BUCKET: 'test/bucket',
    FAKE_BUCKET_ROOT: sb.data,
    FAKE_HF_LOG: hfLog,
  };

  const r = spawnSync('sh', [stateScript, 'restore'], { env: stateEnv, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr + r.stdout);

  // Bucket API synced all 9 adapters (8 harnesses + home), excluding caches & .bucket-* at download time.
  const log = fs.readFileSync(hfLog, 'utf8');
  assert.equal((log.match(/ --plan /g) || []).length, 9, log);
  assert.match(log, /hf buckets sync hf:\/\/buckets\/test\/bucket\/home /);
  assert.doesNotMatch(log, /download \.cache\//);
  assert.doesNotMatch(log, /download .*\.bucket-/);

  // Hot restart kept newer local .gitconfig while bringing in .vimrc from durable home.
  assert.equal(read(path.join(liveHome, '.gitconfig')), '[user]\n\tname = NewerLocal\n');
  assert.equal(read(path.join(liveHome, '.vimrc')), 'set number\n');

  // restore_home re-ensured all 5 local harness symlinks and moved the unexpected real .fx dir aside.
  assert.ok(fs.lstatSync(path.join(liveHome, '.fx')).isSymbolicLink());
  assert.ok(fs.readdirSync(liveHome).some((n) => n.startsWith('.fx.pre-home-link.')));

  // First checkpoint after hot restart publishes the newer local .gitconfig to durable home.
  const c = spawnSync('sh', [stateScript, 'checkpoint'], { env: stateEnv, encoding: 'utf8' });
  assert.equal(c.status, 0, c.stderr + c.stdout);
  assert.equal(read(path.join(durableHome, '.gitconfig')), '[user]\n\tname = NewerLocal\n');
});

// ---------------------------------------------------------------------------
// What the home adapter leaves alone.
//
// 2026-12-30, after a restart: "Agent sessions are not being saved." The eight
// harness adapters were done in 40 seconds; the home adapter then held the
// checkpoint lock for ten minutes over 29,922 files, all but some 1,640 of
// them a Lean toolchain, two Chrome for Testing profile folders and opencode's
// node_modules. They were listed at all because the restore's own `hf` calls
// had left three files in ~/.cache/huggingface, and the restore took those for
// local state that still had to be saved.
// ---------------------------------------------------------------------------

// The three lists of scripts/agent-state.sh, each tree with a file found in it.
const HOME_TREES = {
  HOME_MANAGED: {
    '.gemini': 'settings.json',
    '.openclaw': 'openclaw.json',
    '.openclaw.pre-symlink': 'openclaw.json',
    '.local/share/opencode': 'auth.json',
    '.hermes': 'config.yaml',
    '.fx': 'state.json',
  },
  HOME_CACHES: {
    '.cache': 'huggingface/hub/models--org--name/blobs/abc',
    '.npm': '_cacache/index-v5/aa/bb/entry',
    '.local/share/uv': 'python/cpython-3.12/lib/libpython3.12.so',
  },
  HOME_REGENERABLE: {
    '.elan/bin': 'elan',
    '.elan/tmp': 'download-1/lean-4.30.0-linux.tar.zst',
    '.elan/toolchains': 'leanprover--lean4---v4.30.0/lib/lean/Init.olean',
    '.bun/install': 'cache/left-pad@1.3.0/index.js',
    '.config/google-chrome-for-testing': 'Crash Reports/pending/a.dmp',
    '.config/google-chrome-for-testing-headless': 'scoped_dir1234_5678/Default/Preferences',
    '.config/opencode/node_modules': '@opencode-ai/plugin/dist/index.js',
  },
};
const leftAlone = Object.values(HOME_TREES).flatMap((trees) => Object.entries(trees));
// A user's own files: right beside those trees, named like them, or under the
// same name further down. All of them are saved.
const HOME_KEPT = [
  '.config/opencode/opencode.json',
  '.config/opencode/package.json',
  '.config/gh/hosts.yml',
  '.config/google-chrome/Local State',
  '.agents/skills/my-skill/SKILL.md',
  '.agents/skills/my-skill/node_modules/dep/index.js',
  '.bun/bin/bun',
  '.npmrc',
  '.elan/settings.toml',
  '.elan.toml',
  'projects/app/.cache/keep.txt',
  'projects/app/.elan/keep.txt',
  'projects/app/node_modules/dep/index.js',
];
const escapeRe = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const old = (file) => { const then = Date.now() / 1000 - 3600; fs.utimesSync(file, then, then); };
// Every regular file under dir, links not followed, as paths relative to it.
const filesUnder = (dir, rel = '') => fs.readdirSync(path.join(dir, rel), { withFileTypes: true }).flatMap((e) => {
  const sub = path.join(rel, e.name);
  return e.isDirectory() ? filesUnder(dir, sub) : e.isFile() ? [sub] : [];
});

// agent-state.sh on its own, with HOME on local disk as entrypoint.sh sets it.
// `api` puts the bucket behind the fake `hf`, so the restore downloads a mirror.
function homeWorld(t, { api = false, hf = null } = {}) {
  const sb = makeSandbox(t);
  const durableHome = path.join(sb.data, 'home');
  const liveHome = path.join(sb.local, 'home');
  const env = { ...sb.env, HOME: liveHome, AM_LIVE_HOME: liveHome, AM_DURABLE_HOME: durableHome };
  const hfLog = path.join(sb.root, 'hf.log');
  if (api) {
    const binDir = path.join(sb.root, 'hf-bin');
    fs.mkdirSync(binDir, { recursive: true });
    fs.copyFileSync(fakeHfPath, path.join(binDir, 'fake-hf'));
    fs.chmodSync(path.join(binDir, 'fake-hf'), 0o755);
    put(path.join(binDir, 'hf'), `#!/bin/sh\n${hf || ''}\nexec "${path.join(binDir, 'fake-hf')}" "$@"\n`);
    fs.chmodSync(path.join(binDir, 'hf'), 0o755);
    Object.assign(env, {
      PATH: `${binDir}:${env.PATH}`,
      AGENT_STATE_BUCKET: 'test/bucket',
      FAKE_BUCKET_ROOT: sb.data,
      FAKE_HF_LOG: hfLog,
    });
  }
  const run = (mode) => {
    const r = spawnSync('sh', [stateScript, mode], { env, encoding: 'utf8' });
    assert.equal(r.status, 0, `${mode} failed:\n${r.stdout}\n${r.stderr}`);
    return r.stdout + r.stderr;
  };
  const stamp = path.join(sb.local, 'agent-state-stamps/home');
  return { sb, durableHome, liveHome, env, hfLog, run, stamp };
}

test('the suite covers every tree the home adapter is told to leave alone', () => {
  const src = fs.readFileSync(stateScript, 'utf8');
  for (const [list, trees] of Object.entries(HOME_TREES)) {
    const m = src.match(new RegExp(`^${list}='([^']*)'$`, 'm'));
    assert.ok(m, `${list} is a single-quoted list in scripts/agent-state.sh`);
    assert.deepEqual(m[1].split(' ').sort(), Object.keys(trees).sort(),
      `${list} changed: give the tree a file in HOME_TREES, so the tests below cover it`);
  }
});

for (const api of [false, true]) {
  const route = api ? 'downloaded over the bucket API' : 'read from the mount';
  test(`toolchains, browser profiles and caches in $HOME are neither restored nor saved (${route}); the config beside them is`, (t) => {
    const w = homeWorld(t, { api });
    for (const [tree, file] of leftAlone) put(path.join(w.durableHome, tree, file), 'in the bucket\n');
    for (const rel of HOME_KEPT) put(path.join(w.durableHome, rel), `bucket ${rel}\n`);

    w.run('restore');
    for (const [tree, file] of leftAlone) {
      assert.ok(!fs.existsSync(path.join(w.liveHome, tree, file)), `${tree} is not restored`);
    }
    // Nor anywhere else: a tree that came down at a harness link path would be
    // moved aside by the restore, and its files would still be in $HOME.
    assert.deepEqual(filesUnder(w.liveHome).filter((rel) => read(path.join(w.liveHome, rel)) === 'in the bucket\n'), []);
    for (const rel of HOME_KEPT) {
      assert.equal(read(path.join(w.liveHome, rel)), `bucket ${rel}\n`, `${rel} is restored`);
    }
    if (api) {
      // Not even downloaded: the filters of the mirror name the same trees.
      const log = fs.readFileSync(w.hfLog, 'utf8');
      assert.match(log, /hf buckets sync hf:\/\/buckets\/test\/bucket\/home /);
      for (const [tree] of leftAlone) {
        assert.doesNotMatch(log, new RegExp(`^download ${escapeRe(tree)}/`, 'm'), `${tree} is not downloaded`);
      }
      for (const rel of HOME_KEPT) {
        assert.match(log, new RegExp(`^download ${escapeRe(rel)}$`, 'm'), `${rel} is downloaded`);
      }
    }

    // The tools fill their trees again, and the user edits their files. Even a
    // pass that lists all of $HOME (no stamp) leaves the trees where they are:
    // also a real directory where the restore had put a harness link.
    for (const [tree, file] of leftAlone) {
      const dir = path.join(w.liveHome, tree);
      if (fs.lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink()) fs.unlinkSync(dir);
      put(path.join(dir, `${file}.local`), 'made here\n');
    }
    for (const rel of HOME_KEPT) put(path.join(w.liveHome, rel), `local ${rel}\n`);
    fs.rmSync(w.stamp);
    w.run('checkpoint');
    for (const [tree, file] of leftAlone) {
      assert.ok(!fs.existsSync(path.join(w.durableHome, tree, `${file}.local`)), `${tree} is not checkpointed`);
      assert.equal(read(path.join(w.durableHome, tree, file)), 'in the bucket\n');
    }
    for (const rel of HOME_KEPT) {
      assert.equal(read(path.join(w.durableHome, rel)), `local ${rel}\n`, `${rel} is checkpointed`);
    }
  });
}

test('the prune deletes the regenerable trees from the bucket home, and only those', (t) => {
  const w = homeWorld(t);
  for (const [tree, file] of leftAlone) put(path.join(w.durableHome, tree, file), 'in the bucket\n');
  for (const rel of HOME_KEPT) put(path.join(w.durableHome, rel), `bucket ${rel}\n`);
  put(path.join(w.durableHome, '.elan/toolchains/leanprover--lean4---v4.30.tmp/.~tmp~/half'), 'partial');
  put(path.join(w.durableHome, '.hermes.pre-agent-state/config.yaml'), 'rollback\n');
  // Temporaries of an rsync that died: beside real config they are removed;
  // where no checkpoint writes, the listing does not even go.
  const staleBesideConfig = ['.~tmp~/.gitconfig', '.config/relay/.~tmp~/lock', '.agents/skills/my-skill/.~tmp~/SKILL.md', '.elan/.~tmp~/settings.toml'];
  const notWalked = [
    ...[...Object.keys(HOME_TREES.HOME_MANAGED), ...Object.keys(HOME_TREES.HOME_CACHES)].map((tree) => `${tree}/deep/.~tmp~/x`),
    '.hermes.pre-agent-state/.~tmp~/x', 'projects.bucket-1/app/.~tmp~/x',
  ];
  for (const rel of [...staleBesideConfig, ...notWalked]) put(path.join(w.durableHome, rel), 'partial');
  put(path.join(w.durableHome, '.config/relay/lock'), '');

  const out = w.run('prune');
  for (const tree of Object.keys(HOME_TREES.HOME_REGENERABLE)) {
    assert.ok(!fs.existsSync(path.join(w.durableHome, tree)), `${tree} is gone from the bucket`);
    assert.match(out, new RegExp(`prune: home/${escapeRe(tree)}: removed \\d+ files`));
  }
  assert.deepEqual(fs.readdirSync(path.join(w.durableHome, '.elan')), ['settings.toml'], 'what elan keeps beside its toolchains stays');
  for (const [tree, file] of [...Object.entries(HOME_TREES.HOME_MANAGED), ...Object.entries(HOME_TREES.HOME_CACHES)]) {
    assert.equal(read(path.join(w.durableHome, tree, file)), 'in the bucket\n', `${tree} is not the prune's to delete`);
  }
  for (const rel of HOME_KEPT) assert.equal(read(path.join(w.durableHome, rel)), `bucket ${rel}\n`, `${rel} is kept`);
  assert.equal(read(path.join(w.durableHome, '.hermes.pre-agent-state/config.yaml')), 'rollback\n');
  assert.equal(read(path.join(w.durableHome, '.config/relay/lock')), '');

  for (const rel of staleBesideConfig) {
    assert.ok(!fs.existsSync(path.join(w.durableHome, path.dirname(rel))), `${path.dirname(rel)} is removed`);
  }
  assert.match(out, /prune: home: removed 4 stale \.~tmp~ directories/);
  for (const rel of notWalked) assert.equal(read(path.join(w.durableHome, rel)), 'partial', `${path.dirname(rel)} is not walked`);
  assert.doesNotMatch(read(path.join(w.sb.data, 'state/agent-state.log')) || '', /did not finish/);

  // Nothing is left to do the second time.
  assert.doesNotMatch(w.run('prune'), /removed/);
});

test('the prune of the bucket home follows no symlink', (t) => {
  const w = homeWorld(t);
  const outside = path.join(w.sb.root, 'outside');
  put(path.join(outside, 'elan/toolchains/lean'), 'not in the bucket home\n');
  put(path.join(outside, 'opencode/node_modules/dep/index.js'), 'not in the bucket home\n');
  put(path.join(outside, 'opencode/opencode.json'), '{}\n');
  fs.mkdirSync(path.join(w.durableHome, '.config'), { recursive: true });
  fs.symlinkSync(path.join(outside, 'elan'), path.join(w.durableHome, '.elan'));
  fs.symlinkSync(path.join(outside, 'opencode'), path.join(w.durableHome, '.config/opencode'));
  put(path.join(w.durableHome, '.bun/install/cache/dep/index.js'), 'in the bucket\n');

  const out = w.run('prune');
  assert.match(out, /prune: left home\/\.elan\/toolchains alone \(a symlink\)/);
  assert.match(out, /prune: left home\/\.config\/opencode\/node_modules alone \(a symlink\)/);
  assert.equal(read(path.join(outside, 'elan/toolchains/lean')), 'not in the bucket home\n');
  assert.equal(read(path.join(outside, 'opencode/node_modules/dep/index.js')), 'not in the bucket home\n');
  assert.ok(fs.lstatSync(path.join(w.durableHome, '.elan')).isSymbolicLink());
  assert.ok(!fs.existsSync(path.join(w.durableHome, '.bun/install')), 'a real tree beside the links is still pruned');
});

test('the prune deletes nothing where the bucket home is the live home, however the path is spelled', (t) => {
  // HOME left on the bucket: there is no second tree, the adapter is off, and
  // these are the toolchains the tools are using.
  const w = homeWorld(t);
  const inUse = ['.elan/toolchains/lean', '.elan/bin/elan', '.bun/install/cache/dep/index.js', '.config/opencode/node_modules/dep/index.js'];
  for (const rel of inUse) put(path.join(w.liveHome, rel), 'in use\n');
  const link = path.join(w.sb.root, 'home-link');
  fs.symlinkSync(w.liveHome, link);
  for (const spelling of [w.liveHome, `${w.liveHome}/`, `${w.sb.local}/./home`, link]) {
    const r = spawnSync('sh', [stateScript, 'prune'], { env: { ...w.env, AM_DURABLE_HOME: spelling }, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr + r.stdout);
    for (const rel of inUse) assert.equal(read(path.join(w.liveHome, rel)), 'in use\n', `${rel} survives AM_DURABLE_HOME=${spelling}`);
  }
});

test('the prune lets a timed checkpoint in between its batches', async (t) => {
  // A timed checkpoint skips its pass when the lock is taken. Back to back, the
  // batches of one large tree would make every pass skip until it is deleted.
  const w = homeWorld(t);
  const files = ['a', 'b', 'c', 'd'].map((name) => path.join(w.durableHome, '.elan/toolchains', name));
  for (const file of files) put(file, 'in the bucket\n');
  // One file per batch, and a bucket where a deletion takes a second.
  const slowBin = path.join(w.sb.root, 'slow-bin');
  const rm = execFileSync('sh', ['-c', 'command -v rm'], { encoding: 'utf8' }).trim();
  put(path.join(slowBin, 'rm'), `#!/bin/sh\ncase "$*" in *"${w.durableHome}/"*) sleep 1.1 ;; esac\nexec "${rm}" "$@"\n`);
  fs.chmodSync(path.join(slowBin, 'rm'), 0o755);
  const env = { ...w.env, PATH: `${slowBin}:${w.env.PATH}`, AGENT_STATE_PRUNE_BATCH: '1' };
  const pass = path.join(w.sb.local, 'agent-state-status/_pass');
  const passEnded = () => fs.statSync(pass, { throwIfNoEntry: false })?.mtimeMs ?? 0;
  const left = () => files.filter((file) => fs.existsSync(file)).length;

  const prune = spawn('sh', [stateScript, 'prune'], { env, stdio: 'ignore' });
  let pruneExit = null;
  prune.once('close', (code) => { pruneExit = code; });
  let between = 0;
  while (pruneExit === null) {
    const before = passEnded();
    const cp = spawn('sh', [stateScript, 'checkpoint'], { env, stdio: 'ignore' });
    assert.equal(await new Promise((r) => cp.once('close', r)), 0);
    // A pass that ended with some of the files gone and some still there ran
    // between two batches: a batch holds the lock until its file is deleted.
    if (passEnded() !== before && left() > 0 && left() < files.length) between += 1;
    await pause(50);
  }
  assert.equal(pruneExit, 0);
  assert.equal(left(), 0, 'the tree is deleted');
  assert.ok(between > 0, 'no checkpoint pass ran between two batches of the prune');
});

for (const api of [false, true]) {
  const route = api ? 'downloaded over the bucket API' : 'read from the mount';
  test(`a file that only has the name of such a tree is an ordinary file (${route})`, (t) => {
    const w = homeWorld(t, { api });
    const named = ['.npm', '.bun/install', '.elan/tmp', '.config/opencode/node_modules'];
    for (const rel of named) put(path.join(w.durableHome, rel), `bucket ${rel}\n`);

    w.run('restore');
    for (const rel of named) assert.equal(read(path.join(w.liveHome, rel)), `bucket ${rel}\n`, `${rel} is restored`);
    for (const rel of named) put(path.join(w.liveHome, rel), `local ${rel}\n`);
    w.run('checkpoint');
    for (const rel of named) assert.equal(read(path.join(w.durableHome, rel)), `local ${rel}\n`, `${rel} is checkpointed`);
    assert.doesNotMatch(w.run('prune'), /removed/);
    for (const rel of named) assert.equal(read(path.join(w.durableHome, rel)), `local ${rel}\n`, `${rel} is not pruned`);

    // And it is local state: found before a restore that has no stamp, it
    // forces the full checkpoint like any other file the adapter saves.
    fs.rmSync(w.stamp);
    w.run('restore');
    assert.ok(fs.statSync(w.stamp).mtimeMs < 2 * 86_400_000, 'a populated $HOME without a stamp is checkpointed in full');
  });
}

test('a fresh container is not taken for a populated one: only files the adapter saves count as local state', (t) => {
  // The real `hf` leaves its update-check markers in ~/.cache/huggingface on
  // every call, and the restore calls it before it copies anything into $HOME.
  const markers = ['.agent_harnesses.json', '.check_for_update_done', '.check_for_skill_update_done'];
  const w = homeWorld(t, {
    api: true,
    hf: `mkdir -p "$HOME/.cache/huggingface"\n${markers.map((m) => `: >> "$HOME/.cache/huggingface/${m}"`).join('\n')}`,
  });
  const started = Date.now();
  for (const rel of ['.gitconfig', '.vimrc', '.config/gh/hosts.yml']) {
    put(path.join(w.durableHome, rel), `bucket ${rel}\n`);
    old(path.join(w.durableHome, rel));
  }

  w.run('restore');
  for (const m of markers) assert.ok(fs.existsSync(path.join(w.liveHome, '.cache/huggingface', m)), `hf left ${m} in $HOME`);
  assert.equal(read(path.join(w.liveHome, '.vimrc')), 'bucket .vimrc\n');
  assert.ok(fs.statSync(w.stamp).mtimeMs > started - 5000,
    `every saved byte in $HOME came from the restore, so the first checkpoint starts from now, not from ${fs.statSync(w.stamp).mtime.toISOString()}`);

  // Nothing is sent again: a file that left the bucket since is not put back.
  fs.rmSync(path.join(w.durableHome, '.vimrc'));
  w.run('checkpoint');
  assert.ok(!fs.existsSync(path.join(w.durableHome, '.vimrc')), 'the first checkpoint does not send the restored tree again');
  // What changes from here on is saved as usual.
  put(path.join(w.liveHome, '.config/fish/config.fish'), 'set -g fish_greeting\n');
  w.run('checkpoint');
  assert.equal(read(path.join(w.durableHome, '.config/fish/config.fish')), 'set -g fish_greeting\n');
  assert.ok(!fs.existsSync(path.join(w.durableHome, '.cache')), 'the markers themselves stay local');

  // The same holds for anything else the adapter never saves…
  fs.rmSync(w.stamp);
  for (const rel of ['.npm/_logs/debug.log', '.elan/toolchains/lean', '.bun/install/cache/dep/index.js', 'session.lock', 'history.db-wal']) {
    put(path.join(w.liveHome, rel), 'made here\n');
  }
  fs.rmSync(path.join(w.liveHome, '.gitconfig'));
  fs.rmSync(path.join(w.liveHome, '.vimrc'));
  fs.rmSync(path.join(w.liveHome, '.config'), { recursive: true });
  w.run('restore');
  assert.ok(fs.statSync(w.stamp).mtimeMs > started - 5000, 'caches, toolchains, locks and WAL files are not local state');

  // …while one file it does save, found before a restore that has no stamp,
  // still forces the full checkpoint: it may be newer than the bucket's copy.
  fs.rmSync(w.stamp);
  put(path.join(w.liveHome, '.gitconfig'), 'newer here\n');
  w.run('restore');
  assert.ok(fs.statSync(w.stamp).mtimeMs < 2 * 86_400_000, 'a populated $HOME without a stamp is checkpointed in full');
  assert.equal(read(path.join(w.liveHome, '.gitconfig')), 'newer here\n');
  fs.rmSync(path.join(w.durableHome, '.config/gh/hosts.yml'));
  w.run('checkpoint');
  assert.equal(read(path.join(w.durableHome, '.gitconfig')), 'newer here\n');
  assert.equal(read(path.join(w.durableHome, '.config/gh/hosts.yml')), 'bucket .config/gh/hosts.yml\n', 'the full pass sends everything again');
});
