// Pre-answering the dialogs a new agent session would otherwise stop at, and
// keeping Claude Code from aging out restored transcripts.
//
// Claude Code can consult the main Git checkout's trust entry even when the
// session starts in a worktree. Trust the exact cwd using Claude's config lock
// and recheck the snapshot before replacing it. Antigravity also checks its
// JSON snapshot. Codex appends to its TOML config and records update prompt
// dismissals in its version cache.
// See docs/first-run-dialogs.md.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parse as tomlParse } from 'smol-toml';
import { WORKSPACES_DIR } from './config.js';
import { agyHome } from './antigravity.js';

const homeDir = () => process.env.HOME || os.homedir();

export const claudeStateFile = () =>
  path.join(process.env.CLAUDE_CONFIG_DIR || homeDir(), '.claude.json');
export const codexConfigFile = () =>
  path.join(process.env.CODEX_HOME || path.join(homeDir(), '.codex'), 'config.toml');
export const codexVersionFile = () =>
  path.join(process.env.CODEX_HOME || path.join(homeDir(), '.codex'), 'version.json');

function writeAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.am-tmp`;
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

// Recheck after staging to detect saves by writers operating without the lock.
function writeIfUnchanged(file, text, unchanged, { mode, defaultMode }) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let tmp = path.join(path.dirname(file), `.${path.basename(file)}.am-${process.pid}-${crypto.randomUUID()}`);
  try {
    fs.writeFileSync(tmp, text, { mode: mode ?? defaultMode, flag: 'wx' });
    // Creation applies the umask. Restore any masked bits of an existing mode.
    if (mode !== undefined && (mode & process.umask()) !== 0) fs.chmodSync(tmp, mode);
    if (!unchanged()) return false;
    fs.renameSync(tmp, file);
    tmp = null;
    return true;
  } finally {
    if (tmp) try { fs.unlinkSync(tmp); } catch { /* already gone */ }
  }
}

const claudeLockSleep = new Int32Array(new SharedArrayBuffer(4));

// Claude Code 2.1.341 uses this mkdir lock around its config read and save.
// Keep the wait short on the synchronous PTY start path. A writer can fall
// back to an unlocked save after about 1.5 seconds of contention.
function acquireClaudeConfigLock(lock) {
  const deadline = performance.now() + 250;
  for (;;) {
    try {
      fs.mkdirSync(lock);
      return true;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }

    const stat = fs.lstatSync(lock, { throwIfNoEntry: false });
    if (stat?.isDirectory() && Date.now() - stat.mtimeMs > 10_000) {
      try { fs.rmdirSync(lock); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    }

    const remaining = deadline - performance.now();
    if (remaining <= 0) return false;
    Atomics.wait(claudeLockSleep, 0, 0, Math.min(5, remaining));
  }
}

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
}

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/** Read JSON, using an empty object for a missing file. */
function readObject(file) {
  const parsed = JSON.parse(readText(file) ?? '{}');
  return isObject(parsed) ? parsed : null;
}

function withinRoot(dir, root) {
  const relative = path.relative(root, dir);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

// Claude retains project entries for deleted folders. Resolve the existing
// prefix of those paths too, and reject a dangling symlink anywhere in it.
function realProjectPath(dir) {
  try {
    return fs.realpathSync.native(dir);
  } catch (e) {
    const parent = path.dirname(dir);
    if (e.code !== 'ENOENT' || parent === dir || fs.lstatSync(dir, { throwIfNoEntry: false })) throw e;
    return path.join(realProjectPath(parent), path.basename(dir));
  }
}

function isWorkspaceProject(dir, root, realRoot) {
  if (path.resolve(dir) !== dir || (!withinRoot(dir, root) && !withinRoot(dir, realRoot))) return false;
  try {
    const resolved = realProjectPath(dir);
    return resolved !== realRoot && withinRoot(resolved, realRoot);
  } catch {
    return false;
  }
}

/** Returns 'already' | 'written' | 'skipped'. */
function updateClaudeTrust(dir, root, includeProjects) {
  if (typeof dir !== 'string' || typeof root !== 'string' || !path.isAbsolute(dir) || !path.isAbsolute(root)) return 'skipped';
  const file = claudeStateFile();
  const lock = `${file}.lock`;
  let locked = false;
  try {
    const realRoot = realProjectPath(root);
    if (!withinRoot(dir, root) && !withinRoot(dir, realRoot)) return 'skipped';
    const realDir = includeProjects ? realRoot : fs.realpathSync.native(dir);
    if (!withinRoot(realDir, realRoot)) return 'skipped';

    fs.mkdirSync(path.dirname(file), { recursive: true });
    locked = acquireClaudeConfigLock(lock);
    if (!locked) throw new Error(`${lock} is busy`);

    // Retry once if an unlocked save changed the config, then leave it intact.
    for (let attempt = 0; attempt < 2; attempt++) {
      const before = readText(file);
      const cfg = JSON.parse(before ?? '{}');
      if (!isObject(cfg)) throw new Error(`${file} is not an object`);
      if (cfg.projects !== undefined && !isObject(cfg.projects)) {
        throw new Error(`${file} has a projects field that is not an object`);
      }
      const projects = cfg.projects ?? {};
      const targets = includeProjects ? new Set([dir, realDir]) : new Set([realDir]);
      if (includeProjects) {
        for (const [key, project] of Object.entries(projects)) {
          if (project?.hasTrustDialogAccepted !== true && isWorkspaceProject(key, root, realRoot)) targets.add(key);
        }
      }

      let changed = false;
      for (const key of targets) {
        const project = projects[key];
        if (project?.hasTrustDialogAccepted === true) continue;
        projects[key] = { ...(isObject(project) ? project : {}), hasTrustDialogAccepted: true };
        changed = true;
      }
      if (!changed) return 'already';
      cfg.projects = projects;
      const text = `${JSON.stringify(cfg, null, 2)}\n`;
      const mode = before === null ? undefined : fs.statSync(file).mode & 0o777;
      if (writeIfUnchanged(file, text, () => readText(file) === before, { mode, defaultMode: 0o600 })) return 'written';
    }
    throw new Error(`${file} kept changing during the update`);
  } catch (e) {
    console.warn(`[first-run] could not trust ${dir} for claude: ${e && e.message}`);
    return 'skipped';
  } finally {
    if (locked) {
      try { fs.rmdirSync(lock); } catch (e) {
        if (e.code !== 'ENOENT') console.warn(`[first-run] could not release ${lock}: ${e.message}`);
      }
    }
  }
}

/** Trust the root and repair existing workspace entries before sessions start. */
export function trustWorkspacesRoot(dir = WORKSPACES_DIR) {
  return updateClaudeTrust(dir, dir, true);
}

/** Trust the exact, resolved working directory before Claude starts. */
export function trustWorkspaceDir(dir, root = WORKSPACES_DIR) {
  return updateClaudeTrust(dir, root, false);
}

// Claude Code's built-in default `cleanupPeriodDays` is 30: at startup it
// unlinks every transcript under `$CLAUDE_CONFIG_DIR/projects` whose mtime is
// older than 30 days. `agent-state.sh restore` preserves original bucket mtimes
// (`SET_MTIMES`), so every cold boot + Claude launch silently deletes every
// conversation older than 30 days from local disk — and resuming that session
// then starts a fresh `--session-id <uuid>` file that overwrites the durable
// bucket copy on the next checkpoint. Keep transcripts unless the operator has
// explicitly configured `cleanupPeriodDays` in settings.json.
export const CLAUDE_CLEANUP_PERIOD_DAYS = 99999;

/**
 * The bypass-permissions warning, whose default button is "No, exit" — a blind
 * Enter on it quits the session, so it can never be answered by typing — plus
 * `cleanupPeriodDays` so Claude Code does not delete conversations older than
 * 30 days after `agent-state.sh` restores their original mtimes. Both live in
 * settings.json, which the app already writes (the hooks installer), so it is
 * not CLI-owned state.
 */
export function ensureClaudeDialogDefaults() {
  const dir = process.env.CLAUDE_CONFIG_DIR;
  if (!dir) return false;
  const file = path.join(dir, 'settings.json');
  try {
    const cfg = readObject(file);
    if (cfg === null) { console.warn(`[first-run] ${file} is not an object; leaving it alone`); return false; }
    const needSkip = cfg.skipDangerousModePermissionPrompt !== true;
    const needRetention = cfg.cleanupPeriodDays === undefined;
    if (!needSkip && !needRetention) return false;
    if (needSkip) cfg.skipDangerousModePermissionPrompt = true;
    if (needRetention) cfg.cleanupPeriodDays = CLAUDE_CLEANUP_PERIOD_DAYS;
    writeAtomic(file, `${JSON.stringify(cfg, null, 2)}\n`);
    return true;
  } catch (e) {
    console.warn(`[first-run] could not write ${file}: ${e && e.message}`);
    return false;
  }
}

/** Numeric compare of dotted versions; non-numeric parts sort as 0. */
export function isNewer(candidate, current) {
  const part = (v) => String(v || '').split('.').map((n) => Number.parseInt(n, 10) || 0);
  const a = part(candidate);
  const b = part(current);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) > (b[i] || 0);
  }
  return false;
}

/**
 * Codex's update screen blocks a session before it starts — on a launch with no
 * prompt, which is exactly how a session created without a task starts. Mark
 * the known version as dismissed so the screen does not open.
 *
 * This deliberately does NOT stop Codex checking. `latest_version` and
 * `last_checked_at` are left exactly as Codex wrote them, so the cache still
 * records what is available and `codex update` still works; the only thing
 * suppressed is the modal. The version found is logged, so "we are behind" is
 * something the operator can read rather than something we quietly swallowed.
 *
 * Writes at most one small file, and only when a newer version is present and
 * not already dismissed.
 */
export function dismissCodexUpdatePrompt(currentVersion) {
  // Without knowing what we are running, "newer" has no meaning: isNewer(x,
  // null) is true, which would dismiss an update on a startup that has not yet
  // resolved its versions (refreshVersions() is async and the server serves
  // requests before it finishes). Do nothing; a later launch will have it.
  if (!currentVersion) return false;
  const file = codexVersionFile();
  try {
    const cache = readObject(file);
    if (cache === null || !cache.latest_version) return false;
    if (!isNewer(cache.latest_version, currentVersion)) return false;
    if (cache.dismissed_version === cache.latest_version) return false;
    writeAtomic(file, `${JSON.stringify({ ...cache, dismissed_version: cache.latest_version })}\n`);
    console.log(`[first-run] codex ${cache.latest_version} is available (running ${currentVersion}); `
      + 'its update prompt is dismissed so it cannot block a session — run `codex update` or rebuild the image to take it');
    return true;
  } catch (e) {
    console.warn(`[first-run] could not read/write ${file}: ${e && e.message}`);
    return false;
  }
}

/**
 * Which paths this config already trusts.
 *
 * Parsed, not matched. An earlier version looked for a `[projects."<dir>"]`
 * header with a regex anchored at end-of-line, which missed legal spellings — a
 * trailing comment (`[projects."/p"] # note`) and whitespace inside the dotted
 * key (`[projects . "/p"]`) among them. Appending a second table for a path that
 * is already there produces a file Codex refuses to load ("declared twice"), so
 * getting this wrong corrupts the operator's config rather than merely showing a
 * dialog. TOML has a grammar; use it.
 *
 * Returns null when the file cannot be parsed — the caller must then leave it
 * alone, because appending to a file we do not understand is how a broken config
 * becomes a broken config with our text in it.
 */
export function codexTrustedPaths(text) {
  let parsed;
  try {
    parsed = tomlParse(text);
  } catch {
    return null;
  }
  const projects = parsed && typeof parsed === 'object' ? parsed.projects : null;
  if (!projects || typeof projects !== 'object' || Array.isArray(projects)) return new Set();
  return new Set(Object.keys(projects));
}

/**
 * Trust one workspace for Codex.
 *
 * APPEND-ONLY, and that is the point. The version of this a review rejected read
 * all of `.claude.json`, edited it, and renamed the result over the live file —
 * silently discarding whatever the CLI had written in between. An append never
 * writes another process's bytes: at worst our own few are lost if Codex
 * rewrites the file at that instant, and the only consequence is the dialog
 * appearing once more.
 */
export function trustCodexWorkspace(dir) {
  if (!dir || !path.isAbsolute(dir)) return false;
  const file = codexConfigFile();
  try {
    let text = '';
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
    const trusted = codexTrustedPaths(text);
    if (trusted === null) {
      console.warn(`[first-run] ${file} is not valid TOML; leaving it alone (codex will ask about ${dir})`);
      return false;
    }
    if (trusted.has(dir)) return false;
    const key = dir.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${text.length && !text.endsWith('\n') ? '\n' : ''}\n[projects."${key}"]\ntrust_level = "trusted"\n`);
    return true;
  } catch (e) {
    console.warn(`[first-run] could not trust ${dir} for codex: ${e && e.message}`);
    return false;
  }
}

export const agySettingsFile = () => path.join(agyHome(), 'settings.json');

/**
 * Trust one workspace for Antigravity (`agy`).
 *
 * agy, like Codex, does not inherit trust: it keeps an exact-path list,
 * `trustedWorkspaces`, in its own settings.json, and asks "Trust this folder?"
 * for anything not on it. Unlike Codex's TOML this file is JSON, so it cannot
 * be appended to — the answer has to be a rewrite of a file agy also writes
 * (`model`, `toolPermission`, …). That is exactly what the header warns about,
 * so the rewrite is kept as small and as checked as a rewrite can be:
 *
 *   - already listed → nothing is written, so a steady state never writes;
 *   - otherwise one entry is added and every other key keeps its value and
 *     order (JSON.parse/stringify round-trip, agy's own 2-space layout and
 *     trailing-newline choice kept);
 *   - written to a unique temp file beside it and renamed over it, so agy never
 *     reads a torn file;
 *   - the file is read again right before the rename, and if anything changed
 *     since the first read we abort and leave agy's write standing. The cost of
 *     losing that race is the dialog appearing once, never agy's settings.
 *
 * The re-read narrows the window to the gap between it and the rename; it does
 * not close it, because there is no lock agy honours. It is the same trade the
 * Codex version makes: our few bytes may be lost, theirs should not be.
 *
 * A file that is not JSON, not an object, or whose `trustedWorkspaces` is not
 * an array is left alone. A missing file is created with just the one entry.
 */
export function trustAgyWorkspace(dir) {
  if (!dir || !path.isAbsolute(dir)) return false;
  const file = agySettingsFile();
  const snapshot = () => {
    try {
      const text = fs.readFileSync(file, 'utf8');
      const st = fs.statSync(file);
      return { text, size: st.size, mtimeMs: st.mtimeMs, mode: st.mode & 0o777 };
    } catch (e) {
      if (e.code === 'ENOENT') return null;
      throw e;
    }
  };
  const same = (a, b) => (a === null || b === null)
    ? a === b
    : a.text === b.text && a.size === b.size && a.mtimeMs === b.mtimeMs;
  try {
    const before = snapshot();
    let cfg = {};
    if (before !== null) {
      try {
        cfg = JSON.parse(before.text);
      } catch {
        console.warn(`[first-run] ${file} is not valid JSON; leaving it alone (agy will ask about ${dir})`);
        return false;
      }
      if (typeof cfg !== 'object' || cfg === null || Array.isArray(cfg)) {
        console.warn(`[first-run] ${file} is not an object; leaving it alone (agy will ask about ${dir})`);
        return false;
      }
    }
    if (cfg.trustedWorkspaces !== undefined && !Array.isArray(cfg.trustedWorkspaces)) {
      console.warn(`[first-run] ${file} has a trustedWorkspaces that is not an array; leaving it alone`);
      return false;
    }
    if ((cfg.trustedWorkspaces || []).includes(dir)) return false;
    cfg.trustedWorkspaces = [...(cfg.trustedWorkspaces || []), dir];
    const newline = before === null || before.text.endsWith('\n') ? '\n' : '';
    const text = `${JSON.stringify(cfg, null, 2)}${newline}`;

    if (!writeIfUnchanged(file, text, () => same(before, snapshot()), { mode: before?.mode, defaultMode: 0o644 })) {
      console.warn(`[first-run] ${file} changed while trusting ${dir}; leaving agy's write standing (it may ask once)`);
      return false;
    }
    return true;
  } catch (e) {
    console.warn(`[first-run] could not trust ${dir} for agy: ${e && e.message}`);
    return false;
  }
}
