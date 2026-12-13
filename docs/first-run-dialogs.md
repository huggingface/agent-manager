# First-run dialogs on a new session

A new Claude Code or Codex session could stop at a dialog before running the
task it was launched with. Nobody is watching a pane the manager or another
agent just opened, and a freshly booted CLI reports `idle`, so a coordinator
polling the session saw "finished" while the work had not started.

The dialog checks used Claude Code 2.1.232 and Codex 0.149.0. The Git workspace
trust and config lock behavior below was measured on Claude Code 2.1.341.

## What a new session hits

| CLI | dialog | when | keyed on | recorded in |
|---|---|---|---|---|
| both | do you trust this folder? | any new folder | absolute path | Claude: `projects[<path>].hasTrustDialogAccepted` in `.claude.json`. Codex: `[projects."<path>"] trust_level` in `config.toml` |
| Codex | **Update available! → Update now / Skip / Skip until next version** | a launch **with no prompt**, when the cache holds a newer version | the version cache | `dismissed_version` in `version.json` |
| Claude | managed settings / telemetry approval | when the managed settings change | a hash of those settings | `remote-settings-consent.json` |
| Claude | "running in Bypass Permissions mode" | until answered | global | `skipDangerousModePermissionPrompt` in `settings.json` |

### Trust inheritance differs per CLI — do not generalise

- **Claude Code 2.1.341 inherits trust in plain folders.** A `false` entry for a
  plain child leaves the ancestor's trust in effect. In a Git repository,
  Claude records and checks trust at the Git root. A linked worktree uses the
  main checkout's root, which can be outside `WORKSPACES_DIR`. A `false` entry
  there can trigger the dialog even for a new workspace. A `true` entry for the
  exact, resolved working directory takes precedence.
- **Codex 0.149.0 does not.** The same shape — parent trusted, child new —
  showed the trust dialog. Codex needs the exact path.

### The Codex update screen is real, and an earlier version of this document ruled it out

It does not appear when a task is passed on the command line, which is how every
run in the first investigation was done — so the first pass concluded, wrongly,
that the operator's "do you want to update now" must have been one of the trust
dialogs. It is its own dialog. Launch `codex` with **no prompt** against a cache
holding a newer version and it blocks before the session:

```
✨ Update available! 0.149.0 -> 999.0.0
› 1. Update now (runs `npm install -g @openai/codex`)
  2. Skip
  3. Skip until next version
  Press enter to continue
```

That is exactly a session created without a task — the operator clicks "new
agent", types the first prompt, and it goes into the dialog. `DISABLE_AUTOUPDATER`
does not suppress it and there is no CLI flag or env switch for it.

## What happens to a prompt while a dialog is up

- **A launch argument survives.** It is queued and runs once the dialog is
  answered, on both CLIs.
- **A prompt sent while the dialog is showing is partly eaten.** The dialog's
  key handler consumes the leading characters and the trailing Enter dismisses
  it, releasing the queued launch prompt. `reply with exactly SECOND` arrived as
  `with exactly SECOND`.
- **`waitForInputReady` cannot help.** It waits for the screen to go quiet, and
  a dialog is a quiet screen.

So the answer has to be that the question was already answered.

## The fix, and why each part is where it is

Every Claude launch checks the exact working directory and writes `.claude.json`
when that entry needs trust. This replaces boot-only writes because a worktree's
main checkout can be outside the scope of the boot repair.

| what | where | why there |
|---|---|---|
| Claude folder trust | **boot** and **per launch** | boot trusts the root and repairs restored entries within it. Every launch checks trust for its exact, resolved working directory |
| Claude bypass warning | **boot**, `settings.json` | that file is already written by the app's hooks installer, so it is not CLI-owned state |
| Codex folder trust | **per launch**, appended to `config.toml` | Codex neither inherits nor honours a `-c` override for trust, so the answer must be in the file — but it is **appended**, never rewritten, and an existing entry is found by parsing the TOML rather than matching text |
| a session whose path escapes the root | **refused at launch** | a symlink can pass the lexical check when recorded. Resolve the session directory and enforce the workspace boundary before trusting it or spawning a PTY |
| Codex update prompt | **per launch**, `dismissed_version` | the cache is refreshed in the background hours after boot, so once at boot is not enough |

### Appends and checked rewrites

An append preserves the current contents of `config.toml`. A later Codex rewrite
can still discard the new entry, in which case the dialog may appear again.

Agent Manager and Claude Code use the same `.claude.json.lock` directory. Agent
Manager holds it from the config read through the atomic rename at boot and
launch, and releases it even on error. It waits up to 250 ms for a busy lock,
can reclaim an empty lock older than 10 seconds, and skips the update when the
lock stays busy.

Claude Code 2.1.341 can fall back to an unlocked save after about 1.5 seconds.
Agent Manager rechecks the live text before renaming and retries once from fresh
contents if it changed. A second change skips the update. An unlocked save can
still race the rename if its change lands after the final check or its own
snapshot predates Agent Manager's replacement.

Codex's update dismissal rewrites `version.json`, a separate JSON cache. In
the concurrent-refresh test, the dismissal rename lands after the refresh and
the newer `latest_version` can be lost. A check after the rename sees the
snapshot Agent Manager just wrote.

That is accepted here because of what the file is: a cache Codex rewrites on its
own schedule. Losing one refresh means the operator learns about an update at the
next background check rather than this one, and the modal may appear once. The
guarantee the code and its test actually make is the narrow one — the file ends
up self-consistent, so the blocking modal cannot open.

`codexTrustedPaths()` decodes every `[projects.KEY]` header — basic strings,
literal strings (`[projects.'/path']`), and bare keys — because appending a
second table for a path that already has one under a different legal spelling
produces a file Codex refuses to load ("declared twice").

### Suppressing a prompt is not the same as never updating

`dismissCodexUpdatePrompt()` changes **only** `dismissed_version`: it never
disables the check, never edits `latest_version` or `last_checked_at` itself, and
`codex update` still does its job. The version found is logged at boot and
before the launch that dismissed it:

```
[first-run] codex 999.0.0 is available (running 0.149.0); its update prompt is
dismissed so it cannot block a session — run `codex update` or rebuild the image
```

Nothing here disables update *checking*, and nothing changes what an agent is
allowed to do: `permissions.defaultMode` and Codex's `approval_policy` /
`sandbox_mode` are left as found.

## Durability

Both config trees are already carried by `scripts/agent-state.sh`:
`CLAUDE_CONFIG_DIR` ⇄ `$DATA_DIR/state/claude` and `CODEX_HOME`
⇄ `$DATA_DIR/state/codex`. The bridge restores the live `.claude.json` before
Agent Manager repairs workspace trust. Only the newest
`AGENT_STATE_KEEP_CLAUDE_BACKUPS` `.claude.json.backup.*` files (five by default)
are restored into `backups/`.
